// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "../interfaces/IRebalanceStrategy.sol";
import {GenericRebalanceStrategy} from "./GenericRebalanceStrategy.sol";
import {UtxoArrays} from "../libraries/Arrays.sol";

/// A rebalancing strategy base on UTXO value ordering
contract ValueRebalanceStrategy is GenericRebalanceStrategy {
    constructor(bool desc) {
        if (desc) {
            _comparator = gt;
        } else {
            _comparator = lt;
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
