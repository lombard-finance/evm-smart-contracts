// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IFluidVaultResolver, IFluidVaultT3} from "../interfaces/IFluid.sol";
import {FluidProtocolBaseAdapter} from "./FluidProtocolBaseAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";

/// @title Fluid T3 ProtocolAdapter
/// @author Lombard.Finance
/// @dev `IFluidVaultResolver` is Fluids `Resolver` used to access NFT factory, calculate balance
///      and do sanity checks on the vault.
///      This adapter is Fluid Vault T3 adapter
/// @custom:security-contact security@lombard.finance
contract FluidProtocolT3Adapter is FluidProtocolBaseAdapter {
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
        if (IFluidVaultT3(vault_).constantsView().supplyToken != token) {
            revert WrongVault();
        }
    }

    /// @inheritdoc FluidProtocolBaseAdapter
    /// @dev ONLY difference vs T1: debt is a pair, so three zeros for
    ///      (token0, token1, shares).
    function _operate(
        uint256 nftId,
        uint256 amount
    ) internal override returns (uint256 positionId) {
        (positionId, , ) = IFluidVaultT3(vault).operate(
            nftId, // zero opens a new position
            int256(amount),
            0, // newDebtToken0
            0, // newDebtToken1
            0, // debtSharesMinMax
            address(0) // `to` is irrelevant for a pure collateral deposit
        );
    }
}
