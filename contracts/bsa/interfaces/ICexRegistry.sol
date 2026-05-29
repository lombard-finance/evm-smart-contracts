// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface ICexRegistry {
    event SubAccountAdded(
        address indexed subAccount,
        address indexed newParent,
        address indexed oldParent
    );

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
