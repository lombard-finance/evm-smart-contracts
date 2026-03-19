// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDeFiProtocolAdapter {
    function deposited(
        address token,
        address depositor
    ) external view returns (uint256);

    /// @dev Pulls tokens from msg.sender (e.g. SmartAccountsRegistry) and credits the protocol position to owner.
    /// @param owner Account that will receive the protocol position (defiAddress)
    /// @param amount Amount of tokens to deposit
    /// @param payload Optional ABI-encoded params (e.g. minMint); use "" if not needed
    function deposit(
        address owner,
        uint256 amount,
        bytes calldata payload
    ) external returns (bytes memory);
}
