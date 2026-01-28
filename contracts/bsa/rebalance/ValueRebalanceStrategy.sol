// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../interfaces/IRebalanceStrategy.sol";
import {UtxoArrays} from "../libraries/Arrays.sol";

/// A rebalancing strategy base on UTXO value ordering
contract ValueRebalanceStrategy is IRebalanceStrategy {
    string public constant typeAndVersion = "LombardTokenPoolV2 1.6.1";
    function(
        ISmartAccountRegistry.UTXO memory,
        ISmartAccountRegistry.UTXO memory
    ) internal view returns (bool)
        private _comparator;

    constructor(bool desc) {
        if (desc) {
            _comparator = gt;
        } else {
            _comparator = lt;
        }
    }

    function rebalance(
        ISmartAccountRegistry.UTXO[] memory utxos_,
        uint256 amount_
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
            if (amount_ > 0) {
                spentUtxos_[actualLength] = utxoIndexes[i];
                if (amount_ > utxos_[utxoIndexes[i]].value) {
                    amount_ -= utxos_[utxoIndexes[i]].value;
                } else {
                    amount_ = 0;
                }
                actualLength++;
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

    function gt(
        ISmartAccountRegistry.UTXO memory a,
        ISmartAccountRegistry.UTXO memory b
    ) internal pure returns (bool) {
        return a.value > b.value;
    }

    function lt(
        ISmartAccountRegistry.UTXO memory a,
        ISmartAccountRegistry.UTXO memory b
    ) internal pure returns (bool) {
        return a.value < b.value;
    }
}
