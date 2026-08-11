// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IFluidVaultFactory, IFluidVaultResolver, IFluidVaultT3} from "../interfaces/IFluid.sol";
import {FluidProtocolBaseAdapter} from "./FluidProtocolBaseAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title Fluid T3 ProtocolAdapter
/// @author Lombard.Finance
/// @dev `IFluidVaultResolver` is Fluids `Resolver` used to access NFT factory, calculate balance
///      and do sanity checks on the vault.
///      This adapter is Fluid Vault T3 adapter
/// @custom:security-contact security@lombard.finance
contract FluidProtocolT3Adapter is FluidProtocolBaseAdapter {
    using SafeERC20 for IERC20;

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

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls underlying from `msg.sender` (SAR), then `pool.supply` credits `owner_` with aTokens.
    /// @return ABI-encoded `amount` supplied (decode with `abi.decode(ret, (uint256))`), for indexing.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        t.safeTransferFrom(msg.sender, address(this), amount);
        t.forceApprove(address(vault), amount);

        // ONLY difference vs T1: debt is a pair → pass 0,0,0 for (token0, token1, shares)
        uint256 existingId = _positionForDeposit(owner_);
        (uint256 positionId, , ) = IFluidVaultT3(vault).operate(
            existingId, // zero opens a new position; otherwise top up the one they hold
            int256(amount),
            0, // newDebtToken0 = 0 for pure collateral deposit, no borrow
            0, // newDebtToken1 = 0 for pure collateral deposit, no borrow
            0, // debtSharesMinMax = 0  for pure collateral deposit, no borrow
            address(0) // `to` field is irrelevant for pure collateral deposit
        );

        if (existingId == 0) {
            // A NEW position mints the NFT to THIS contract → hand it to the user.
            // Sent with the receiver check: the NFT *is* control of the position, so
            // a recipient that cannot take delivery of it could never withdraw the
            // collateral either. Reverting here rolls the deposit back and leaves
            // the registry to fall back to transferring the tokens directly.
            factory.safeTransferFrom(address(this), owner_, positionId);
        }

        t.forceApprove(address(vault), 0);

        // `operate` reports the collateral it actually applied, which may be less
        // than asked, and this adapter holds no balance of its own and cannot be
        // upgraded to recover one. Rather than trust that figure's units, return
        // whatever is left here to the caller — the registry — which forwards it to
        // the account, where it still counts towards the balance. Doubles as a sweep
        // for anything sent here by accident.
        uint256 unspent = t.balanceOf(address(this));
        if (unspent > 0) {
            t.safeTransfer(msg.sender, unspent);
        }
        return "";
    }
}
