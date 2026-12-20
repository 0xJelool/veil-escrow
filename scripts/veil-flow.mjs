// VeilEscrow live proof on BSC testnet: deploy -> create+fund 10 -> release,
// create+fund 1 (short deadline) -> refund after deadline, with authorized
// decryption of balances before/after. Resume-safe via veil-result.json.
// Keys come from PRIVATE_KEY / WORKER_PRIVATE_KEY env vars at runtime; never printed or committed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, defineChain, encodeAbiParameters, keccak256, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createFhevmClient, setFhevmRuntimeConfig } from '@fhevm/sdk/viem';
setFhevmRuntimeConfig({ singleThread: true });
import { bscTestnet, sepolia } from '@fhevm/sdk/chains';

const RPC = 'https://data-seed-prebsc-1-s1.bnbchain.org:8545';
const RPC2 = 'https://bsc-testnet-dataseed.bnbchain.org';
const CUSDC = '0xbD875FBC6048461f703691793049Da082CeF9e78';
const WORKER = '0x15c3d5baB8521a26C06d745330F7E6ca978D3C52'; // batch-100 #0, penerima saja
const chain = defineChain({ id: 97, name: 'BSC Testnet', nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

let pk = (process.env.PRIVATE_KEY || '').trim();
if (!pk) throw new Error('Set PRIVATE_KEY (testnet payer key) in the environment');
if (!pk.startsWith('0x')) pk = '0x' + pk;
const account = privateKeyToAccount(pk);
const pub = createPublicClient({ chain, transport: http(RPC, { timeout: 20000 }) });
const pub2 = createPublicClient({ chain, transport: http(RPC2, { timeout: 20000 }) });
const wallet = createWalletClient({ account, chain, transport: http(RPC, { timeout: 20000 }) });
const gasPrice = await pub.getGasPrice();
const bal0 = await pub.getBalance({ address: account.address });
console.log('sender', account.address, 'gasPrice', gasPrice.toString(), 'tBNBwei', bal0.toString(), 'gasBudget', (bal0 / gasPrice).toString());

const resultUrl = new URL('./veil-result.json', import.meta.url);
let out = existsSync(resultUrl) ? JSON.parse(readFileSync(resultUrl, 'utf8')) : { sender: account.address, worker: WORKER, steps: {} };
// REDEPLOY=1: archive the previous (buggy v1) deployment and start fresh.
if (process.env.REDEPLOY && out.veilEscrow) {
  out = { sender: account.address, worker: WORKER, steps: {}, previousDeployment: { veilEscrow: out.veilEscrow, steps: out.steps } };
}
const save = () => writeFileSync(resultUrl, JSON.stringify(out, null, 2));

async function send(label, req) {
  if (out.steps[label]?.status === 'success') { console.log(label, 'already done', out.steps[label].hash); return out.steps[label]; }
  const est = await pub.estimateContractGas({ ...req, account: account.address }).catch((e) => { throw new Error(`${label} estimate reverted, NOT sent: ${(e.details || e.shortMessage || e.message).slice(0, 300)}`); });
  const bal = await pub.getBalance({ address: account.address });
  console.log(label, 'estGas', est?.toString(), 'gasBudgetLeft', (bal / gasPrice).toString());
  if (est && est * gasPrice > bal) throw new Error(`INSUFFICIENT_GAS for ${label}: need ${est} gas, budget ${bal / gasPrice}`);
  const hash = await wallet.writeContract({ ...req, gasPrice });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120000 });
  const rc2 = await pub2.getTransactionReceipt({ hash }).catch(() => null);
  console.log(label, hash, 'status', rc.status, 'block', rc.blockNumber.toString(), 'gasUsed', rc.gasUsed.toString(), 'rpc2', rc2?.status);
  out.steps[label] = { hash, status: rc.status, block: rc.blockNumber.toString(), gasUsed: rc.gasUsed.toString(), contractAddress: rc.contractAddress ?? null, verifiedRpc2: rc2?.status ?? null };
  save();
  if (rc.status !== 'success') throw new Error(`${label} reverted`);
  return out.steps[label];
}

const artifact = JSON.parse(readFileSync(new URL('../artifacts/contracts/VeilEscrow.sol/VeilEscrow.json', import.meta.url), 'utf8'));
const escrowAbi = artifact.abi;
const tokenAbi = parseAbi([
  'function confidentialTransferAndCall(address,bytes32,bytes,bytes) returns (bytes32)',
  'function confidentialBalanceOf(address) view returns (bytes32)',
]);

// 1. Deploy
if (!out.veilEscrow) {
  const est = await pub.estimateGas({ account: account.address, data: artifact.bytecode + '000000000000000000000000' + CUSDC.slice(2).toLowerCase() });
  console.log('deploy estGas', est.toString(), 'gasBudget', (bal0 / gasPrice).toString());
  const hash = await wallet.deployContract({ abi: escrowAbi, bytecode: artifact.bytecode, args: [CUSDC], gasPrice });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120000 });
  const rc2 = await pub2.getTransactionReceipt({ hash }).catch(() => null);
  console.log('deploy', hash, rc.status, rc.contractAddress, 'block', rc.blockNumber.toString(), 'gasUsed', rc.gasUsed.toString(), 'rpc2', rc2?.status);
  if (rc.status !== 'success') throw new Error('deploy reverted');
  out.veilEscrow = rc.contractAddress;
  out.steps.deploy = { hash, status: rc.status, block: rc.blockNumber.toString(), gasUsed: rc.gasUsed.toString(), verifiedRpc2: rc2?.status ?? null };
  save();
}
const ESCROW = out.veilEscrow;
const code = await pub.getCode({ address: ESCROW });
console.log('escrow', ESCROW, 'codeBytes', (code.length - 2) / 2);
out.codeBytes = (code.length - 2) / 2; save();

// 2. SDK + decrypt helpers
const sepoliaPub = createPublicClient({ transport: http(process.env.SEPOLIA_RPC || 'https://ethereum-sepolia-rpc.publicnode.com', { timeout: 20000 }) });
const fhevm = createFhevmClient({ publicClient: pub, chain: bscTestnet, options: { keyVerification: { chain: sepolia, client: sepoliaPub } } });

function recipientAccount() {
  let rpk = (process.env.WORKER_PRIVATE_KEY || '').trim();
  if (!rpk) throw new Error('Set WORKER_PRIVATE_KEY (testnet worker key) in the environment');
  if (!rpk.startsWith('0x')) rpk = '0x' + rpk;
  const racc = privateKeyToAccount(rpk);
  if (racc.address.toLowerCase() !== WORKER.toLowerCase()) throw new Error('worker key mismatch');
  return racc;
}
const workerAccount = recipientAccount();

async function decryptBalance(label, who, signer) {
  const handle = await pub.readContract({ address: CUSDC, abi: tokenAbi, functionName: 'confidentialBalanceOf', args: [who] });
  const transportKeyPair = await fhevm.generateTransportKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const signedPermit = await fhevm.signDecryptionPermit({
    contractAddresses: [CUSDC], startTimestamp: now - 60, durationSeconds: 86400,
    signerAddress: who, signer, transportKeyPair,
  });
  const res = await fhevm.decryptValue({ encryptedValue: handle, contractAddress: CUSDC, transportKeyPair, signedPermit });
  console.log(label, who, 'decrypted', String(res.value));
  out.steps[label] = { address: who, handle, decryptedValue: String(res.value) };
  save();
  return BigInt(res.value);
}

async function createEscrow(label, deadline, terms) {
  const before = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'count' });
  await send(label, { address: ESCROW, abi: escrowAbi, functionName: 'create', args: [WORKER, account.address, BigInt(deadline), keccak256(toHex(terms))] });
  const after = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'count' });
  const id = out.steps[label].escrowId !== undefined ? BigInt(out.steps[label].escrowId) : after - 1n;
  out.steps[label].escrowId = id.toString(); save();
  console.log(label, 'escrowId', id.toString(), 'countBefore', before.toString());
  return id;
}

async function fundEscrow(label, id, amount) {
  if (out.steps[label]?.status === 'success') { console.log(label, 'already done'); return; }
  const enc = await fhevm.encryptValue({ value: { type: 'uint64', value: amount }, contractAddress: CUSDC, userAddress: account.address });
  await send(label, {
    address: CUSDC, abi: tokenAbi, functionName: 'confidentialTransferAndCall',
    args: [ESCROW, enc.encryptedValue, enc.inputProof, encodeAbiParameters([{ type: 'uint256' }], [id])],
  });
  const e = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'get', args: [id] });
  console.log(label, 'status after fund', e[5], 'amountHandle', e[6]);
  out.steps[label].statusAfter = Number(e[5]); out.steps[label].amountHandle = e[6]; save();
  if (Number(e[5]) !== 1) throw new Error(`${label}: escrow not Funded (status ${e[5]})`);
}

// 3. Balances before
await decryptBalance('payerBalBefore', account.address, account);
await decryptBalance('workerBalBefore', WORKER, workerAccount);

// 4. Escrow #1: fund 10, release to worker
const nowSec = Math.floor(Date.now() / 1000);
const id1 = out.steps.create1?.escrowId !== undefined ? BigInt(out.steps.create1.escrowId)
  : await createEscrow('create1', nowSec + 7 * 86400, 'VeilEscrow demo milestone 1: release path');
await fundEscrow('fund1', id1, 10_000000n);
await decryptBalance('payerBalAfterFund1', account.address, account);
await send('release1', { address: ESCROW, abi: escrowAbi, functionName: 'release', args: [id1] });
const e1 = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'get', args: [id1] });
console.log('escrow1 status', e1[5]); out.steps.release1.statusAfter = Number(e1[5]); save();
await decryptBalance('workerBalAfterRelease', WORKER, workerAccount);
await decryptBalance('payerBalAfterRelease', account.address, account);

// 5. Escrow #2: fund 1, short deadline, refund
const id2 = out.steps.create2?.escrowId !== undefined ? BigInt(out.steps.create2.escrowId)
  : await createEscrow('create2', Math.floor(Date.now() / 1000) + 90, 'VeilEscrow demo milestone 2: refund path');
await fundEscrow('fund2', id2, 1_000000n);
const e2 = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'get', args: [id2] });
const waitMs = Math.max(0, (Number(e2[3]) - Math.floor(Date.now() / 1000) + 5) * 1000);
console.log('waiting for deadline2 ms', waitMs);
if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
await send('refund2', { address: ESCROW, abi: escrowAbi, functionName: 'refund', args: [id2] });
const e2b = await pub.readContract({ address: ESCROW, abi: escrowAbi, functionName: 'get', args: [id2] });
console.log('escrow2 status', e2b[5]); out.steps.refund2.statusAfter = Number(e2b[5]); save();
await decryptBalance('payerBalAfterRefund', account.address, account);
await decryptBalance('workerBalFinal', WORKER, workerAccount);

out.tBNBafterWei = (await pub.getBalance({ address: account.address })).toString();
out.nonceAfter = await pub.getTransactionCount({ address: account.address });
console.log('tBNB after wei', out.tBNBafterWei, 'nonce', out.nonceAfter);
save();
console.log('DONE');
