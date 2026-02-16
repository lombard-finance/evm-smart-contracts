// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../interfaces/IRebalanceStrategy.sol";
import {UtxoArrays} from "../libraries/Arrays.sol";

/// A rebalancing strategy base on UTXO value ordering
contract GenericRebalanceStrategy is IRebalanceStrategy {
    string public constant typeAndVersion = "GenericRebalanceStrategy 1.0.0";
    function(
        ISmartAccountRegistry.UTXO memory,
        ISmartAccountRegistry.UTXO memory
    ) internal view returns (bool)
        internal _comparator;

    constructor() {}

    function rebalance(
        ISmartAccountRegistry.UTXO[] memory utxos_,
        uint256 amount_,
        uint256 limit_
    )
        external
        view
        override
        returns (uint256[] memory spentUtxos_, uint256 newExpectedBalance_)
    {
        spentUtxos_ = new uint256[](utxos_.length);
        newExpectedBalance_ = 0;
        uint256 actualLength = 0;
        uint256[] memory utxoIndexes = UtxoArrays.sort(utxos_, _comparator);
        for (uint256 i = 0; i < utxoIndexes.length; ) {
            if (amount_ > 0 && limit_ > 0) {
                spentUtxos_[actualLength] = utxoIndexes[i];
                if (amount_ > utxos_[utxoIndexes[i]].value) {
                    amount_ -= utxos_[utxoIndexes[i]].value;
                } else {
                    amount_ = 0;
                }
                actualLength++;
                limit_--;
            } else {
                newExpectedBalance_ += utxos_[utxoIndexes[i]].value;
            }

            unchecked {
                i++;
            }
        }
        assembly {
            mstore(spentUtxos_, actualLength)
        }
    }
}
