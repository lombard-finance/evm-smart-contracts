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

    event TimingParamsChanged(
        uint256 prevProofValidityThreshold,
        uint256 newProofValidityThreshold,
        uint256 prevBalanceValidityTimeframe,
        uint256 newBalanceValidityTimeframe,
        uint256 prevReportDeliveryTimeframe,
        uint256 newReportDeliveryTimeframe
    );

    /// @dev Add new sub-account to the defiAccount perimeter.
    ///      If sub-accout is in the perimeter of other account, it will be removed from the old
    ///      perimeter automatically.
    /// @param defiAddress The DeFi account that is perimeter owner
    /// @param subAccount the sub-account to be added to the perimeter
    /// @param timestamp the timestamp used to generate the proof
    /// @param proof The proof that caller has ownership over the sub-account: its EOA
    ///        signature, or an ERC-1271 signature when the sub-account is a contract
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

    /// @dev The three timing parameters, in seconds; each falls back to its
    ///      constant while unset.
    /// @return proofValidityThreshold Max age of a signed perimeter/reporter proof.
    /// @return balanceValidityTimeframe How long a balance report stays fresh
    ///         (snapshotted per account at reporter registration).
    /// @return reportDeliveryTimeframe Reporter's deadline after `requestBalanceUpdate`.
    function getTimingParams()
        external
        view
        returns (
            uint256 proofValidityThreshold,
            uint256 balanceValidityTimeframe,
            uint256 reportDeliveryTimeframe
        );

    /// @dev Sets all three timing parameters. Each constant is a lower bound —
    ///      an assurance to the depositor that the admin may loosen but not
    ///      tighten against them.
    /// @param proofValidityThreshold Max proof age, seconds.
    /// @param balanceValidityTimeframe Report freshness window, seconds.
    /// @param reportDeliveryTimeframe Reporter deadline, seconds.
    function setTimingParams(
        uint256 proofValidityThreshold,
        uint256 balanceValidityTimeframe,
        uint256 reportDeliveryTimeframe
    ) external;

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
