// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITeeControlledRegistry {
    struct AuthorizationConfig {
        address reporter;
        uint256 reportValidityTimeframe;
        address operator;
    }

    struct AuthorizedReport {
        uint256 reportedBalance;
        uint256 reportedTimestamp;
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

    event ValidatorUpdated(address indexed newValue, address indexed oldValue);

    /// @dev Returns address whitelisted to update balance for certain defiAddress.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The whitelisted address.
    function authorizedReporter(
        address defiAddress
    ) external view returns (address);

    /// @dev Returns balance report validity timeframe for certain defiAddress.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The validity timeframe.
    function reportValidityTimeframe(
        address defiAddress
    ) external view returns (uint256);

    /// @dev Returns balance report validity timeframe for certain defiAddress.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The validity timeframe.
    function reporterConfig(
        address defiAddress
    ) external view returns (AuthorizationConfig memory);

    /// @dev Returns current balance data for some DeFi account
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @return The balance data.
    function balanceStatus(
        address defiAddress
    ) external view returns (AuthorizedReport memory);

    /// @dev Publishes new balance of certain DeFi account. Callable only by whitelisted reporter.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param balance The new balance of the DeFi account
    /// @param timestamp The timestamp when this balance was calculated
    /// @param proof The proof provided by reporter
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

    /// @dev Returns current validator contract.
    /// @return The balance data.
    function validator() external view returns (address);

    /// @dev Admin funvtion to set new Attestation Validator, cannot be zero
    /// @param validator The address of validator
    function setValidator(address validator) external;
}
