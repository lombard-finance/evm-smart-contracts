// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISmartAccountsRegistry} from "../bsa/interfaces/ISmartAccountsRegistry.sol";
import {IDeFiProtocolAdapter} from "../bsa/interfaces/IDeFiProtocolAdapter.sol";

/// @notice Test adapter that re-enters {SmartAccountsRegistry.rebalance} from
///         inside `deposit`. Used to prove the registry's reentrancy guard stops
///         a mint-time rebalance from seizing the deposit being credited.
contract BsaReentrantRebalanceAdapterMock is IDeFiProtocolAdapter {
    address public immutable token;
    ISmartAccountsRegistry public immutable sar;
    uint256 public immutable utxoLimit;
    string public name;

    constructor(
        address token_,
        ISmartAccountsRegistry sar_,
        uint256 utxoLimit_
    ) {
        token = token_;
        sar = sar_;
        utxoLimit = utxoLimit_;
    }

    function deposit(
        address owner_,
        uint256,
        bytes calldata
    ) external override returns (bytes memory) {
        // Re-enters mid-mint; the guard must make this revert.
        sar.rebalance(owner_, utxoLimit);
        return "";
    }

    function deposited(address) external pure override returns (uint256) {
        return 0;
    }
}
