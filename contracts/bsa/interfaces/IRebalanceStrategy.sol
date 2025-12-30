// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "./ISmartAccountsRegistry.sol";

interface IRebalanceStrategy {
    function rebalance(
        ISmartAccountRegistry.UTXO[] memory utxos_,
        uint256 amount_
    )
        external
        view
        returns (
            ISmartAccountRegistry.UTXO[] memory leftoverUtxos_,
            ISmartAccountRegistry.UTXO[] memory spentUtxos_,
            uint32 newExpectedBalance_
        );
}
