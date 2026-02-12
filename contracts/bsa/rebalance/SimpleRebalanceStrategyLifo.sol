// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../interfaces/IRebalanceStrategy.sol";

/// A simple rebalancing strategy, it is primitive FIFO
/// without any optimizations
contract SimpleRebalanceStrategyLifo is IRebalanceStrategy {
    function rebalance(
        ISmartAccountRegistry.UTXO[] memory utxos_,
        uint256 amount_,
        uint256 limit_
    )
        external
        pure
        override
        returns (uint256[] memory spentUtxos_, uint256 newExpectedBalance_)
    {
        spentUtxos_ = new uint256[](utxos_.length);
        newExpectedBalance_ = 0;
        uint256 actualLength = 0;
        for (uint256 i = utxos_.length - 1; i < type(uint256).max; ) {
            if (amount_ > 0 && limit_ > 0) {
                spentUtxos_[actualLength] = i;
                if (amount_ > utxos_[i].value) {
                    amount_ -= utxos_[i].value;
                } else {
                    amount_ = 0;
                }
                actualLength++;
                limit_--;
            } else {
                newExpectedBalance_ += utxos_[i].value;
            }

            unchecked {
                i--;
            }
        }
        assembly {
            mstore(spentUtxos_, actualLength)
        }
    }
}
