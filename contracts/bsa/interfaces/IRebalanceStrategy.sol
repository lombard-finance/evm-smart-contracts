// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "./ISmartAccountsRegistry.sol";

interface IRebalanceStrategy {
    function rebalance(
        ISmartAccountRegistry.UTXO[] memory utxos_,
        uint256 amount_,
        uint256 limit_
    )
        external
        view
        returns (uint256[] memory spentUtxos_, uint256 newExpectedBalance_);
}
