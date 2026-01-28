// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "./ValueRebalanceStrategy.sol";

contract HighestValueRebalanceStrategy is ValueRebalanceStrategy {
    constructor() ValueRebalanceStrategy(true) {}
}
