// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ICexRegistry
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface ICexRegistry {
    event SubAccountAdded(
        address indexed subAccount,
        address indexed newParent,
        address indexed oldParent
    );

    event SubAccountRemoved(address indexed subAccount, address indexed parent);

    event ReportDeliveryTimeframeChanged(uint256 prevVal, uint256 newVal);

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

    /// @dev Removes existing sub-account from the defiAccount perimeter.
    ///      Reverts is sub-account is not a part of perimeter.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param subAccount the sub-account to be removed from the perimeter
    function removeAccountFromPerimeter(
        address defiAddress,
        address subAccount
    ) external;

    /// @dev Seconds a reporter has to deliver a fresh report after
    ///      `requestBalanceUpdate`; `REPORT_DELIVERY_EXPECTED_TIMEFRAME` when unset.
    /// @return The timeframe in seconds.
    function reportDeliveryTimeframe() external view returns (uint256);

    /// @dev Sets the report delivery timeframe; at least
    ///      `REPORT_DELIVERY_EXPECTED_TIMEFRAME`.
    /// @param newVal The new timeframe in seconds.
    function setReportDeliveryTimeframe(uint256 newVal) external;

    /// @dev Returns the number of sub-accounts for some DeFi account.
    /// @param defiAddress The DeFi account whose perimeter is counted.
    /// @return The number of sub-accounts.
    function subAccountsNumber(
        address defiAddress
    ) external view returns (uint256);

    /// @dev Returns a slice of sub-accounts list for some DeFi account.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param start The index of the first sub-account to include into the slice
    /// @param end The index of the sub-account following the last one included into the slice
    /// @return The list of sub-accounts.
    function subAccounts(
        address defiAddress,
        uint256 start,
        uint256 end
    ) external view returns (address[] memory);
}
