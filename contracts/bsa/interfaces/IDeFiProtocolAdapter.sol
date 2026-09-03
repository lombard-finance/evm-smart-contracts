// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title IDeFiProtocolAdapter
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface IDeFiProtocolAdapter {
    error UnexpectedToken();

    /// @return Human-readable label for this adapter (e.g. deployment / network context).
    function name() external view returns (string memory);

    /// @dev Collateral token is fixed per adapter (set from SmartAccountsRegistry at deployment).
    ///      This function returns the total amount of token if collected (redeemed) from the destination
    ///      right now. In some cases this amount will be less than the amount deposited due to the
    ///      rounding in math calculations. Ex. user deposits token to the vault and gets shares.
    ///      If immediately after deposit user triggers redeem the token amount returned might be
    ///      a bit less because of rounding to floor in converting token amount to shares amount and
    ///      then back to token amount.
    /// @param depositor The account whose protocol balance is reported.
    /// @return The controlled token amount; `type(uint256).max` means "unknown".
    function deposited(address depositor) external view returns (uint256);

    /// @dev Pulls tokens from msg.sender. Implementations may restrict `msg.sender` to SmartAccountsRegistry.
    /// @param owner Account that will receive the protocol position (defiAddress)
    /// @param amount Amount of tokens to deposit
    /// @param payload Optional ABI-encoded params (e.g. minMint); use "" if not needed
    /// @return Implementation-defined result data (may be empty).
    function deposit(
        address owner,
        uint256 amount,
        bytes calldata payload
    ) external returns (bytes memory);

    /// @dev Returns underlying token address.
    /// @return token address.
    function token() external view returns (address);
}
