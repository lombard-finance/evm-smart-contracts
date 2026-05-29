// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ITeeControlledAdapter {
    struct AuthorizationConfig {
        address reporter;
        uint256 reportValidityTimeframe;
    }

    struct AuthorizedReport {
        uint256 reportedBalance;
        uint256 reportedTimestamp;
    }

    event BalanceUpdated(
        address indexed defiAddress,
        uint256 newBalance,
        uint256 timetsamp
    );

    event SubAccountAdded(
        address indexed subAccount,
        address indexed newParent,
        address indexed oldParent
    );

    event PerimeterConfigUpdated(
        address indexed defiAddress,
        address indexed reporter,
        uint256 reportValidityTimeframe
    );

    /// @dev Returns address whitelisted to update balance for certain defiAddress.
    /// @return The whitelisted address.
    function authorizedReporter(
        address defiAddress
    ) external view returns (address);

    /// @dev Returns balance report validity timeframe for certain defiAddress.
    /// @return The validity timeframe.
    function reportValidityTimeframe(
        address depositor
    ) external view returns (uint256);

    /// @dev Add new sub-account to the defiAccount perimeter.
    ///      If sub-accout is in the perimeter of other account, it will be removed from the old
    ///      perimeter automatically.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param subAccount the sub-account to be added to the perimeter
    /// @param timestamp the timestamp used to generate the proof
    /// @param proof The proof that caller has ownership over the sub-account
    function addAccountToPerimeter(
        address defiAddress,
        address subAccount,
        uint256 timestamp,
        bytes calldata proof
    ) external;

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

    /// @dev Returns a slice of sub-accounts list for some DeFi account.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param start The index of the first sub-account to include into the slice
    /// @param end The index of the sub-account following the last one included into the slice
    function subAccounts(
        address defiAddress,
        uint256 start,
        uint256 end
    ) external view returns (address[] memory);
}
