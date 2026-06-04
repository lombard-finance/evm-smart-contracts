// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IDeFiProtocolAdapter {
    error UnexpectedToken();

    /// @return Human-readable label for this adapter (e.g. deployment / network context).
    function name() external view returns (string memory);

    /// @dev Collateral token is fixed per adapter (set from SmartAccountsRegistry at deployment).
    function deposited(address depositor) external view returns (uint256);

    /// @dev Pulls tokens from msg.sender. Implementations may restrict `msg.sender` to SmartAccountsRegistry.
    /// @param owner Account that will receive the protocol position (defiAddress)
    /// @param amount Amount of tokens to deposit
    /// @param payload Optional ABI-encoded params (e.g. minMint); use "" if not needed
    function deposit(
        address owner,
        uint256 amount,
        bytes calldata payload
    ) external returns (bytes memory);

    /// @dev Returns underlying token address.
    /// @return token address.
    function token() external view returns (address);
}
