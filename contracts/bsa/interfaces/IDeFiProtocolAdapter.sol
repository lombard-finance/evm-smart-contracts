// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

interface IDeFiProtocolAdapter {
    function deposited(
        address token,
        address depositor
    ) external view returns (uint256);
}
