# VeilEscrow — Confidential Milestone Escrow on Zama FHEVM

**BNB Chain Privacy Hackathon · Zama track (Confidential Onchain Finance) · BSC testnet (chain 97)**

Freelancers and AI agents should not have to publish their pay rate to get paid.
VeilEscrow locks an **encrypted** amount of a confidential token (ERC-7984,
e.g. `cUSDCMock` on BSC testnet) for a worker. The amount and every balance
stay encrypted on-chain; only the parties, the deadline, and a hash of the
milestone terms are public. The rules are still fully verifiable: the payer
cannot claw funds back before the deadline, the worker cannot pull early, and
the locked amount can exit exactly once — release to the worker (payer or
arbiter) or refund to the payer (only after the deadline).

## What is encrypted, who can decrypt

| Data | Visibility |
| --- | --- |
| Locked amount (`euint64` handle) | Encrypted. Decryptable by payer, worker, and any auditor the payer/arbiter explicitly grants |
| Token balances (payer / worker / escrow) | Encrypted (ERC-7984); each holder decrypts only their own via EIP-712 user decryption |
| Parties, deadline, status, `termsHash` | Public |
| Events | Public, but carry no amount |

**Selective disclosure:** `grantAuditor(id, auditor)` gives an auditor ACL
rights to decrypt one escrow's amount handle — read-only. The auditor receives
no operator rights and cannot move funds, release, or refund.

## Design: no operator window at all

ERC-7984 operators can move *any* amount until their approval expires, so
VeilEscrow never asks for one. Funding uses the token's callback:

```text
1. payer:  VeilEscrow.create(worker, arbiter, deadline, termsHash)      -> id
2. payer:  cUSDCMock.confidentialTransferAndCall(
             veilEscrow, encryptedAmount, inputProof, abi.encode(id))
           token moves the encrypted amount, then calls
           VeilEscrow.onConfidentialTransferReceived(operator, payer, amount, data)
           hook binds the actual transferred handle to escrow `id`
           (wrong payer / already funded -> encrypted false -> token refunds)
3a. payer or arbiter: VeilEscrow.release(id)   -> worker is paid
3b. payer, after deadline: VeilEscrow.refund(id) -> payer is repaid
```

Status machine `Created -> Funded -> Released | Refunded` is terminal at both
exits (state is updated before the token call), so double-exit is impossible.
The contract can only ever pay out the exact handle locked for an escrow.

> Implementation note: the ERC-7984 hook must grant the token ACL allowance on
> its encrypted `ebool` return value (`FHE.allowTransient(result, msg.sender)`),
> otherwise the transfer reverts with `ACLNotAllowed(handle, token)`. Our first
> testnet deployment missed this; the local mock now enforces the same rule so
> the regression is caught in unit tests.

## Contracts

- `contracts/VeilEscrow.sol` — the escrow (inherits `ZamaMultiChainConfig`, deploys unchanged to any FHEVM network, incl. BSC testnet)
- `contracts/mocks/MockConfidentialToken.sol` — minimal ERC-7984 stand-in for local mock-FHE tests only

## Run it

```bash
npm install
npm test                                   # 7 VeilEscrow tests, mock FHE
npm run build:production                   # optimizer build for deployment
npm run flow:testnet                       # live BSC testnet proof (see below)
```

The testnet flow script (`scripts/veil-flow.mjs`) is resume-safe and refuses to
send any transaction whose gas estimate reverts. It deploys VeilEscrow against
the official `cUSDCMock` (`0xbD875FBC6048461f703691793049Da082CeF9e78`),
funds a 10 cUSDCMock escrow and releases it to the worker, then funds a
1 cUSDCMock escrow with a short deadline and refunds it — decrypting payer and
worker balances (EIP-712 user decryption via the Zama relayer) before and
after each step. Encrypted inputs are produced with `@fhevm/sdk` (preset
`bscTestnet`); note the SDK gotchas: `setFhevmRuntimeConfig({singleThread:true})`,
`keyVerification` against Sepolia for non-Ethereum chains, and decryption
permit durations must be a multiple of 86400 seconds.

## Testnet evidence

Prerequisite spike (wrap → confidential transfer → authorized decryption),
all receipts verified via two independent BSC testnet RPC endpoints:

| Step | Tx | Block |
| --- | --- | --- |
| Faucet 0.0005 tBNB | `0x8ac17c4287389b01d947930cbbe7686d7cd3afc62bb967cf64a6bfd9410bd9d6` | 149500610 |
| Deploy FHECounter `0x3296769f54b6aedce6bedcefc2ea2eeb21fbf4e3` | `0x5aae653523bdc438881942fe4a0ae6d458de2863630e29b7ea88816f546b128c` | 149506147 |
| Wrap 60 USDCMock → cUSDCMock | `0x104c152cd96d9b096cb3b97bb5594bfeafcebbef0ac544428a522caf725f2f60` | 149506178 |
| confidentialTransfer 25 cUSDCMock | `0xa88e5b1f9084c80a35929a361b0c560ba931dcf44e73da13d5e311bb40a0269b` | 149506397 |
| Authorized decryption | sender 35.000000 · recipient 25.000000 cUSDCMock | off-chain |

VeilEscrow v1 (superseded — missing hook-return ACL grant, see note above):
deployed at `0xca53c923859d264f11cdb17e1e579718328dd755`
(tx `0x0bf9028328cb2d02684516e121ed0aebadf6dc13e0fcd58207ef983eba5961dd`, block 149507694),
escrow #0 created (tx `0x78773c3a12eb43e494a3161884ec00d049298985f00baaf22945ddfe96f14637`, block 149507745).
Funding correctly reverted in gas estimation (`ACLNotAllowed`), so no funds moved.

VeilEscrow v2 (fixed, 7/7 unit tests passing) — live proof completed
20 Dec 2026, all receipts `status 0x1` verified via two independent BSC
testnet RPC endpoints. Contract: `0x0bd273ac0670176807d87ae1a673e57500813142`
(4,156 bytes on-chain).

| Step | Tx | Block | Gas |
| --- | --- | --- | --- |
| Faucet top-up 0.0005 tBNB (Zalalena) | `0xa2eea19d69dcb35ac8e02d17492db8aba0477e9c14adc49f5bd4ae7ad607d858` | 149509961 | 21,000 |
| Deploy VeilEscrow v2 | `0x7eb98db4f0892f2466b1e04a25f1d7580666c7d4781372e0e71b3b4c2000e453` | 149510035 | 1,037,849 |
| Create escrow #0 (release path) | `0x4e5b9e93624fa0e86ddce5282a5447c66bc7c42b78a1fda0328159b45290a533` | 149510087 | 141,491 |
| Fund #0 with 10 cUSDCMock (hook) | `0x31d22955caa4f4b8cf929a4a2ea04fee105e1f6fd7160ebc9d5f0030298f75e9` | 149510141 | 1,034,066 |
| Release #0 to worker | `0xa43bea5bbf73f741bd98724336158b0dc890c504fa039becfb327e518050769a` | 149510164 | 403,379 |
| Create escrow #1 (refund path, short deadline) | `0x4744b0bedb093bda5879470f34f9ef69cca048bb571ca095f22ff1f2a34649af` | 149510192 | 124,391 |
| Fund #1 with 1 cUSDCMock (hook) | `0xce97c06f2aa60ccaba3c7503d9adb0dc284954e74f67edd47115871700932750` | 149510248 | 1,008,689 |
| Refund #1 to payer after deadline | `0x6b5ac5c1db1559f56400233e0bfa7ed96b8b1f6cd099bfa870168c802c70ad71` | 149510436 | 403,111 |

Authorized decryption (EIP-712 user decryption, off-chain) at each step:

| Point | Payer | Worker |
| --- | --- | --- |
| Before funding | 35.000000 | 25.000000 |
| After funding #0 (10 locked) | 25.000000 | 25.000000 |
| After release #0 | 25.000000 | 35.000000 |
| After refund #1 (1 returned) | 25.000000 | 35.000000 |

Escrow #0 ended `Released` (status 2), escrow #1 ended `Refunded`
(status 3). Remaining testnet gas after the proof: 0.0002348962 tBNB.

## Roadmap

- Frontend demo (wallet-connect, create/fund/release/refund, balance decryption)
- Public demo website + 3-minute pitch video + X thread (hackathon submission)
- Mainnet readiness: cUSDT wrapper once Zama ships on BSC mainnet, arbiter
  dispute flow, partial milestone releases
