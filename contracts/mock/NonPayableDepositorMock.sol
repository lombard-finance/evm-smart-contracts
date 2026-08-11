// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISmartAccountsRegistry} from "../bsa/interfaces/ISmartAccountsRegistry.sol";

/// @notice A depositor that can pay a registration fee but cannot take ETH back:
///         funded at deployment, with no payable receive or fallback. The shape
///         {ISmartAccountsRegistry-reject} with an explicit refund recipient exists
///         for.
contract NonPayableDepositorMock {
    ISmartAccountsRegistry public immutable registry;

    constructor(ISmartAccountsRegistry registry_) payable {
        registry = registry_;
    }

    function storeLockData(
        ISmartAccountsRegistry.DepositorLockPendingSet calldata lockPendingSet,
        uint256 fee
    ) external {
        registry.storeLockData{value: fee}(lockPendingSet);
    }

    /// @notice Refund pushed to this contract, which cannot take it.
    function reject(
        ISmartAccountsRegistry.UTXOshort[] calldata utxos
    ) external {
        registry.reject(utxos);
    }

    function rejectTo(
        ISmartAccountsRegistry.UTXOshort[] calldata utxos,
        address refundRecipient
    ) external {
        registry.rejectTo(utxos, refundRecipient);
    }
}
