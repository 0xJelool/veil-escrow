import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';
import { encodeAbiParameters, keccak256, toHex } from 'viem';

void describe('VeilEscrow', async function () {
  const connection = await network.create();
  const { fhevm, viem } = connection;
  const [payer, worker, arbiter, stranger, auditor] = await viem.getWalletClients();
  const publicClient = await viem.getPublicClient();
  const termsHash = keccak256(toHex('milestone: ship landing page'));

  async function setup() {
    const token = await viem.deployContract('MockConfidentialToken');
    const escrow = await viem.deployContract('VeilEscrow', [token.address]);
    // Payer starts with 100 encrypted units.
    const mint = await fhevm.helpers.encryptUint64({
      value: 100n,
      contractAddress: token.address,
      userAddress: payer.account.address,
    });
    await token.write.mint([payer.account.address, mint.externalEuint64, mint.inputProof]);
    return { token, escrow };
  }

  async function createAndFund(
    escrow: Awaited<ReturnType<typeof setup>>['escrow'],
    token: Awaited<ReturnType<typeof setup>>['token'],
    amount: bigint,
    deadlineSecondsFromNow = 3600,
  ) {
    const now = Number((await publicClient.getBlock()).timestamp);
    await escrow.write.create([
      worker.account.address,
      arbiter.account.address,
      BigInt(now + deadlineSecondsFromNow),
      termsHash,
    ]);
    const id = (await escrow.read.count()) - 1n;
    const enc = await fhevm.helpers.encryptUint64({
      value: amount,
      contractAddress: token.address,
      userAddress: payer.account.address,
    });
    await token.write.confidentialTransferAndCall([
      escrow.address,
      enc.externalEuint64,
      enc.inputProof,
      encodeAbiParameters([{ type: 'uint256' }], [id]),
    ]);
    return id;
  }

  async function balanceOf(
    token: Awaited<ReturnType<typeof setup>>['token'],
    who: typeof payer,
  ): Promise<bigint> {
    const handle = await token.read.confidentialBalanceOf([who.account.address]);
    if (handle === `0x${'00'.repeat(32)}`) return 0n;
    return fhevm.helpers.decryptUint64({
      euint64: handle,
      contractAddress: token.address,
      userAddress: who.account.address,
    });
  }

  void it('funds via transferAndCall and releases to the worker (payer)', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 40n);
    const [, , , , , status] = await escrow.read.get([id]);
    assert.equal(status, 1); // Funded
    assert.equal(await balanceOf(token, payer), 60n);

    await escrow.write.release([id]);
    const [, , , , , statusAfter] = await escrow.read.get([id]);
    assert.equal(statusAfter, 2); // Released
    assert.equal(await balanceOf(token, worker), 40n);
  });

  void it('lets the arbiter release', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 25n);
    await escrow.write.release([id], { account: arbiter.account });
    assert.equal(await balanceOf(token, worker), 25n);
  });

  void it('refunds the payer only after the deadline', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 30n, 60);
    await assert.rejects(escrow.write.refund([id]), /DeadlineNotReached/);
    await connection.provider.request({ method: 'evm_increaseTime', params: [120] });
    await connection.provider.request({ method: 'evm_mine', params: [] });
    await escrow.write.refund([id]);
    const [, , , , , status] = await escrow.read.get([id]);
    assert.equal(status, 3); // Refunded
    assert.equal(await balanceOf(token, payer), 100n);
  });

  void it('prevents double-exit: no release after release, no refund after release', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 10n, 60);
    await escrow.write.release([id]);
    await assert.rejects(escrow.write.release([id]), /WrongStatus/);
    await connection.provider.request({ method: 'evm_increaseTime', params: [120] });
    await connection.provider.request({ method: 'evm_mine', params: [] });
    await assert.rejects(escrow.write.refund([id]), /WrongStatus/);
    assert.equal(await balanceOf(token, worker), 10n);
  });

  void it('strangers and the worker cannot release or refund', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 10n, 60);
    await assert.rejects(escrow.write.release([id], { account: stranger.account }), /NotPayerOrArbiter/);
    await assert.rejects(escrow.write.release([id], { account: worker.account }), /NotPayerOrArbiter/);
    await connection.provider.request({ method: 'evm_increaseTime', params: [120] });
    await connection.provider.request({ method: 'evm_mine', params: [] });
    await assert.rejects(escrow.write.refund([id], { account: stranger.account }), /NotPayer/);
    await assert.rejects(escrow.write.refund([id], { account: arbiter.account }), /NotPayer/);
  });

  void it('grantAuditor gives decryption rights to the amount handle only', async function () {
    const { token, escrow } = await setup();
    const id = await createAndFund(escrow, token, 33n);
    await assert.rejects(
      escrow.write.grantAuditor([id, auditor.account.address], { account: stranger.account }),
      /NotPayerOrArbiter/,
    );
    await escrow.write.grantAuditor([id, auditor.account.address]);
    const [, , , , , , amountHandle] = await escrow.read.get([id]);
    const clear = await fhevm.helpers.decryptUint64({
      euint64: amountHandle,
      contractAddress: escrow.address,
      userAddress: auditor.account.address,
    });
    assert.equal(clear, 33n);
    // Auditor still cannot move funds.
    await assert.rejects(escrow.write.release([id], { account: auditor.account }), /NotPayerOrArbiter/);
  });

  void it('rejects invalid creation terms', async function () {
    const { escrow } = await setup();
    const now = Number((await publicClient.getBlock()).timestamp);
    await assert.rejects(
      escrow.write.create([payer.account.address, arbiter.account.address, BigInt(now + 60), termsHash]),
      /InvalidParty/,
    );
    await assert.rejects(
      escrow.write.create([worker.account.address, arbiter.account.address, BigInt(now - 1), termsHash]),
      /InvalidDeadline/,
    );
  });
});
