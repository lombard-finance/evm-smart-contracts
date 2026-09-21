// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IFluidVaultResolver, IFluidVaultT1} from "../interfaces/IFluid.sol";
import {FluidProtocolBaseAdapter} from "./FluidProtocolBaseAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";

/// @title Fluid T1 ProtocolAdapter
/// @author Lombard.Finance
/// @dev `IFluidVaultResolver` is Fluids `Resolver` used to access NFT factory, calculate balance
///      and do sanity checks on the vault.
///      This adapter is Fluid Vault T1 adapter
/// @custom:security-contact security@lombard.finance
contract FluidProtocolT1Adapter is FluidProtocolBaseAdapter {
    error WrongVault();

    constructor(
        ISmartAccountsRegistry smartAccountsRegistry_,
        IFluidVaultResolver resolver_,
        address vault_,
        string memory name_,
        uint256 maxPositions_
    )
        FluidProtocolBaseAdapter(
            smartAccountsRegistry_,
            resolver_,
            vault_,
            name_,
            maxPositions_
        )
    {
        if (IFluidVaultT1(vault_).constantsView().supplyToken != token) {
            revert WrongVault();
        }
    }

    /// @inheritdoc FluidProtocolBaseAdapter
    /// @dev Depositing collateral into an existing position is permissionless.
    function _operate(
        uint256 nftId,
        uint256 amount
    ) internal override returns (uint256 positionId) {
        (positionId, , ) = IFluidVaultT1(vault).operate(
            nftId, // zero opens a new position
            int256(amount),
            0, // newDebt = 0: pure collateral deposit, no borrow
            address(0) // `to` is irrelevant for a pure collateral deposit
        );
    }
}
