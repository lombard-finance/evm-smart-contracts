// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title IOffchainControlledRegistry
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface IOffchainControlledRegistry {
    struct AuthorizationConfig {
        address reporter;
        uint256 reportValidityTimeframe;
        address operator;
    }

    struct AuthorizedReport {
        uint256 reportedBalance;
        uint256 reportedTimestamp;
        uint256 validUntil;
        uint256 expectedUpdateTimestamp;
    }

    event BalanceUpdated(
        address indexed defiAddress,
        uint256 newBalance,
        uint256 timetsamp
    );

    event ReporterConfigUpdated(
        address indexed defiAddress,
        address indexed reporter,
        uint256 reportValidityTimeframe
    );

    event OperatorChanged(
        address indexed defiAddress,
        address newOperator,
        address oldOperator
    );

    event BalanceUpdateRequested(
        address indexed defiAddress,
        uint256 timestamp
    );

    /// @dev Returns address whitelisted to update balance for certain defiAddress.
    ///      Reverts `UnknownDeFiAddress` if the account has no reporter registered.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The whitelisted address.
    function authorizedReporter(
        address defiAddress
    ) external view returns (address);

    /// @dev Returns balance report validity timeframe for certain defiAddress.
    ///      Reverts `UnknownDeFiAddress` if the account has no reporter registered.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The validity timeframe.
    function reportValidityTimeframe(
        address defiAddress
    ) external view returns (uint256);

    /// @dev Returns the full authorization config (reporter address and report
    ///      validity timeframe) for certain defiAddress. Unknown accounts return a
    ///      zero-valued struct rather than reverting.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The authorization config.
    function reporterConfig(
        address defiAddress
    ) external view returns (AuthorizationConfig memory);

    /// @dev Returns current balance data for some DeFi account. Unknown accounts
    ///      return a zero-valued struct rather than reverting.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The balance data.
    function balanceStatus(
        address defiAddress
    ) external view returns (AuthorizedReport memory);

    /// @dev Publishes new balance of certain DeFi account. Callable only by whitelisted reporter.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param balance The new balance of the DeFi account
    /// @param timestamp The timestamp when this balance was calculated
    /// @param proof The proof provided by reporter (EOA or ERC-1271 contract signature)
    function updateBalance(
        address defiAddress,
        uint256 balance,
        uint256 timestamp,
        bytes calldata proof
    ) external;

    /// @dev Sets operator address to be used to add sub-accounts to perimeter
    /// @param operator The operator address
    function setOperator(address operator) external;

    /// @dev Register request for balance update.
    /// @param defiAddress The DeFi account that is perimeter owner
    function requestBalanceUpdate(address defiAddress) external;

    /// @dev Registers (or replaces) the reporter for `defiAddress`, also adding the
    ///      account to the registry and recording the current report validity
    ///      timeframe. Only the reporter address is covered by the signed proof;
    ///      the recorded timeframe is the registry's own, not attested by the account.
    ///      Can be used only by caller with REPORTER_SETTER_ROLE.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param reporter The reporter address
    /// @param timestamp The timestamp used to generate the proof
    /// @param proof The proof of ownership over DeFi account: its EOA signature, or an
    ///        ERC-1271 signature when the account is a contract
    function registerReporter(
        address defiAddress,
        address reporter,
        uint256 timestamp,
        bytes calldata proof
    ) external;

    /// @dev Clear reporter for balance update.
    ///      Can be used only by caller with REPORTER_ADMIN_ROLE.
    /// @param defiAddress The DeFi account that is perimeter owner
    function unregisterReporter(address defiAddress) external;
}
