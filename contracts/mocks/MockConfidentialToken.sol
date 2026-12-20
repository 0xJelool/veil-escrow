// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

interface IERC7984Receiver {
    function onConfidentialTransferReceived(address operator, address from, euint64 amount, bytes calldata data)
        external
        returns (ebool);
}

/// @notice Minimal ERC-7984 stand-in for LOCAL TESTS ONLY (mock FHE).
/// Mirrors the semantics VeilEscrow relies on: encrypted balances, a transfer
/// that silently caps at the sender balance (transfers 0 on underflow, like
/// the real ERC-7984), and transferAndCall with a receiver hook whose
/// encrypted-false return sends the amount back.
contract MockConfidentialToken is ZamaMultiChainConfig {
    mapping(address => euint64) private _balances;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 amount);

    function mint(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        _credit(to, amount);
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred) {
        transferred = _move(msg.sender, to, amount);
    }

    function confidentialTransferAndCall(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes calldata data
    ) external returns (euint64 transferred) {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        transferred = _move(msg.sender, to, amount);
        if (to.code.length > 0) {
            FHE.allowTransient(transferred, to);
            // In mock FHE we cannot branch on an encrypted bool; tests exercise
            // the accept path here. The real token performs the transfer-back
            // on encrypted false, and reverts ACLNotAllowed if the receiver did
            // not grant the token ACL allowance on the return value — enforce
            // the same rule here so the regression is caught locally.
            ebool accepted =
                IERC7984Receiver(to).onConfidentialTransferReceived(msg.sender, msg.sender, transferred, data);
            require(FHE.isAllowed(accepted, address(this)), "ACLNotAllowed: hook return");
        }
    }

    function _move(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        euint64 fromBalance = _balances[from];
        // ERC-7984 semantics: insufficient balance transfers encrypted zero.
        ebool enough = FHE.le(amount, fromBalance);
        transferred = FHE.select(enough, amount, FHE.asEuint64(0));
        _balances[from] = FHE.sub(fromBalance, transferred);
        FHE.allowThis(_balances[from]);
        FHE.allow(_balances[from], from);
        _credit(to, transferred);
        FHE.allowThis(transferred);
        FHE.allowTransient(transferred, msg.sender);
        emit ConfidentialTransfer(from, to, transferred);
    }

    function _credit(address to, euint64 amount) internal {
        _balances[to] = FHE.add(_balances[to], amount);
        FHE.allowThis(_balances[to]);
        FHE.allow(_balances[to], to);
    }
}
