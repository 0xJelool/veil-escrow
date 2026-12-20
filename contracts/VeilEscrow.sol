// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Minimal ERC-7984 surface VeilEscrow needs.
/// Amounts are encrypted euint64 handles; the token never reveals them.
interface IERC7984 {
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
    function confidentialBalanceOf(address account) external view returns (euint64);
}

/// @title VeilEscrow — confidential milestone escrow on Zama FHEVM (ERC-7984)
/// @notice A payer locks an encrypted amount of a confidential token (e.g. cUSDCMock
/// on BSC testnet) for a worker. The amount and every balance stay encrypted
/// on-chain; only the parties, the deadline and a hash of the milestone terms
/// are public. The payer or the arbiter can release to the worker; the payer
/// can refund only after the deadline. An auditor can be granted decryption
/// rights for one escrow's amount handle (selective disclosure) without any
/// ability to move funds.
///
/// Funding needs NO ERC-7984 operator approval: the payer calls
/// `token.confidentialTransferAndCall(veilEscrow, encryptedAmount, inputProof, abi.encode(escrowId))`
/// and the token invokes `onConfidentialTransferReceived` here with the actual
/// transferred amount. There is therefore no operator window at all — nobody
/// can pull funds out of the payer, and this contract can only pay out the
/// exact handle that was locked for a given escrow, exactly once.
contract VeilEscrow is ZamaMultiChainConfig {
    enum Status {
        Created, // terms registered, not yet funded
        Funded, // encrypted amount locked
        Released, // paid to worker (terminal)
        Refunded // returned to payer after deadline (terminal)
    }

    struct Escrow {
        address payer;
        address worker;
        address arbiter;
        uint64 deadline;
        bytes32 termsHash;
        Status status;
        euint64 amount; // encrypted; zero handle until funded
    }

    IERC7984 public immutable token;
    Escrow[] private _escrows;

    event EscrowCreated(
        uint256 indexed id, address indexed payer, address indexed worker, address arbiter, uint64 deadline, bytes32 termsHash
    );
    event EscrowFunded(uint256 indexed id, address indexed payer);
    event EscrowReleased(uint256 indexed id, address indexed worker, address indexed releasedBy);
    event EscrowRefunded(uint256 indexed id, address indexed payer);
    event AuditorGranted(uint256 indexed id, address indexed auditor, address indexed grantedBy);

    error InvalidParty();
    error InvalidDeadline();
    error NotFound();
    error WrongStatus();
    error NotPayer();
    error NotPayerOrArbiter();
    error DeadlineNotReached();
    error OnlyToken();
    error BadFundData();

    constructor(address token_) {
        if (token_ == address(0)) revert InvalidParty();
        token = IERC7984(token_);
    }

    /// @notice Register milestone terms. Funding is a separate step so the
    /// encrypted amount never appears in the same call as the terms.
    /// @param worker Recipient on release.
    /// @param arbiter May release (or be the payer for a two-party escrow).
    /// @param deadline Unix time after which the payer may refund.
    /// @param termsHash SHA-256 (or any hash) of the off-chain milestone terms.
    function create(address worker, address arbiter, uint64 deadline, bytes32 termsHash) external returns (uint256 id) {
        if (worker == address(0) || arbiter == address(0) || worker == msg.sender) revert InvalidParty();
        if (deadline <= block.timestamp) revert InvalidDeadline();
        id = _escrows.length;
        _escrows.push(
            Escrow({
                payer: msg.sender,
                worker: worker,
                arbiter: arbiter,
                deadline: deadline,
                termsHash: termsHash,
                status: Status.Created,
                amount: euint64.wrap(bytes32(0))
            })
        );
        emit EscrowCreated(id, msg.sender, worker, arbiter, deadline, termsHash);
    }

    /// @notice ERC-7984 receiver hook — the funding path.
    /// Called by the token after `confidentialTransferAndCall` moved the
    /// encrypted amount into this contract. `data` must be abi.encode(escrowId)
    /// and `from` must be that escrow's payer. Returning an encrypted false
    /// makes the token transfer the amount back to the payer, so a mismatched
    /// or duplicate funding can never get stuck or double-fund an escrow.
    function onConfidentialTransferReceived(address, address from, euint64 amount, bytes calldata data)
        external
        returns (ebool)
    {
        if (msg.sender != address(token)) revert OnlyToken();
        if (data.length != 32) revert BadFundData();
        uint256 id = abi.decode(data, (uint256));
        if (id >= _escrows.length) return _reply(false);
        Escrow storage e = _escrows[id];
        if (e.status != Status.Created || from != e.payer) return _reply(false);

        e.amount = amount;
        e.status = Status.Funded;
        // This contract must be able to pay the handle out later; payer and
        // worker may decrypt the locked amount (they already know it off-chain,
        // this makes it auditable by them on-chain). Nobody else can.
        FHE.allowThis(amount);
        FHE.allow(amount, e.payer);
        FHE.allow(amount, e.worker);
        emit EscrowFunded(id, from);
        return _reply(true);
    }

    /// @notice Pay the locked amount to the worker. Payer or arbiter only.
    function release(uint256 id) external {
        Escrow storage e = _get(id);
        if (msg.sender != e.payer && msg.sender != e.arbiter) revert NotPayerOrArbiter();
        if (e.status != Status.Funded) revert WrongStatus();
        e.status = Status.Released; // effects before interaction: no double-exit
        FHE.allowTransient(e.amount, address(token));
        token.confidentialTransfer(e.worker, e.amount);
        emit EscrowReleased(id, e.worker, msg.sender);
    }

    /// @notice Return the locked amount to the payer, only after the deadline.
    function refund(uint256 id) external {
        Escrow storage e = _get(id);
        if (msg.sender != e.payer) revert NotPayer();
        if (e.status != Status.Funded) revert WrongStatus();
        if (block.timestamp < e.deadline) revert DeadlineNotReached();
        e.status = Status.Refunded;
        FHE.allowTransient(e.amount, address(token));
        token.confidentialTransfer(e.payer, e.amount);
        emit EscrowRefunded(id, e.payer);
    }

    /// @notice Selective disclosure: let an auditor decrypt this escrow's
    /// amount handle. Grants read access only — the auditor gets no operator
    /// rights and cannot move funds. Payer or arbiter only, funded escrows only.
    function grantAuditor(uint256 id, address auditor) external {
        Escrow storage e = _get(id);
        if (msg.sender != e.payer && msg.sender != e.arbiter) revert NotPayerOrArbiter();
        if (e.status == Status.Created) revert WrongStatus();
        if (auditor == address(0)) revert InvalidParty();
        FHE.allow(e.amount, auditor);
        emit AuditorGranted(id, auditor, msg.sender);
    }

    function count() external view returns (uint256) {
        return _escrows.length;
    }

    /// @notice Public terms + status. The amount is returned as an encrypted
    /// handle; only addresses granted ACL rights can decrypt it.
    function get(uint256 id)
        external
        view
        returns (
            address payer,
            address worker,
            address arbiter,
            uint64 deadline,
            bytes32 termsHash,
            Status status,
            euint64 amount
        )
    {
        Escrow storage e = _get(id);
        return (e.payer, e.worker, e.arbiter, e.deadline, e.termsHash, e.status, e.amount);
    }

    /// @dev ERC-7984: the token must be granted ACL allowance to read the
    /// hook's encrypted return value, otherwise the transfer reverts with
    /// ACLNotAllowed(handle, token). Grant it transiently to the caller.
    function _reply(bool ok) internal returns (ebool) {
        ebool result = FHE.asEbool(ok);
        FHE.allowTransient(result, msg.sender);
        return result;
    }

    function _get(uint256 id) internal view returns (Escrow storage e) {
        if (id >= _escrows.length) revert NotFound();
        e = _escrows[id];
    }
}
