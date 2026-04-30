// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Stub guard: every `canCall` check passes with no delay.
contract AccessManagerStub {
    function canCall(
        address /* caller */,
        address /* target */,
        bytes4 /* selector */
    ) external pure returns (bool allowed, uint32 delay) {
        return (true, 0);
    }
}
