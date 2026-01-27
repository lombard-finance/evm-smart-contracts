// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Arrays} from "@openzeppelin/contracts/utils/Arrays.sol";
import "../interfaces/IRebalanceStrategy.sol";

/// A simple rebalancing strategy, it is primitive FIFO
/// without any optimizations
contract ValueRebalanceStrategy is IRebalanceStrategy {
    string public constant typeAndVersion = "LombardTokenPoolV2 1.6.1";
    function(
        ISmartAccountRegistry.UTXO memory,
        ISmartAccountRegistry.UTXO memory
    ) internal pure returns (bool)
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
        pure
        override
        returns (uint256[] memory spentUtxos_, uint256 newExpectedBalance_)
    {
        uint256[] memory utxoIndexes = new uint256[](utxos_.length);
        for (uint256 i; i < utxos_.length; ) {
            utxoIndexes[i] = i;
            unchecked {
                i++;
            }
        }
        spentUtxos_ = new uint256[](utxos_.length);
        newExpectedBalance_ = 0;
        uint256 actualLength = 0;
        // Arrays.sort(utxoIndexes, (a, b) => {return true});

        // }) {

        // });
        for (uint256 i = 0; i < utxos_.length; ) {
            if (amount_ > 0) {
                spentUtxos_[actualLength] = i;
                if (amount_ > utxos_[i].value) {
                    amount_ -= utxos_[i].value;
                } else {
                    amount_ = 0;
                }
                actualLength++;
            } else {
                newExpectedBalance_ += utxos_[i].value;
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
