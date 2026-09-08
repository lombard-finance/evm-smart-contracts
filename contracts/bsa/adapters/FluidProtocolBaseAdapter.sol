// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IFluidVault, IFluidVaultFactory, IFluidVaultResolver} from "../interfaces/IFluid.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title Fuild Base ProtocolAdapter
/// @author Lombard.Finance
/// @dev `IFluidVaultResolver` is Fluids `Resolver` used to access NFT factory, calculate balance
///      and do sanity checks on the vault.
///      This adapter is an abstract class providing common logic for Fluid's T1 and T3 adapters
/// @custom:security-contact security@lombard.finance
abstract contract FluidProtocolBaseAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error ZeroMaxPositions();
    error TooManyPositions(uint256 count);

    /// @dev Bit masks and precision matching Fluid's resolver, for {_rawSupply}.
    uint256 private constant X8 = 0xff;
    uint256 private constant X19 = 0x7ffff;
    uint256 private constant X24 = 0xffffff;
    uint256 private constant X64 = 0xffffffffffffffff;
    uint256 private constant EXCHANGE_PRICES_PRECISION = 1e12;

    /// @dev Vault address, can be T1 or T3 vault
    address public immutable vault; // the BTC.b/<debt> vault
    /// @dev Vault factory
    IFluidVaultFactory public immutable factory; // Fluid position-NFT factory
    /// @dev Vault resolver
    IFluidVaultResolver public immutable resolver; // FluidVaultResolver
    string public name;
    address public immutable token;
    address public immutable spToken;
    /// @dev Cap on position ids {deposited} scans (the list is unbounded and
    ///      partly attacker-controlled). See bsa/README.md, "Fluid".
    uint256 public immutable maxPositions;

    constructor(
        ISmartAccountsRegistry smartAccountsRegistry_,
        IFluidVaultResolver resolver_,
        address vault_,
        string memory name_,
        uint256 maxPositions_
    ) {
        if (address(resolver_) == address(0) || address(vault_) == address(0)) {
            revert ZeroAddress();
        }
        if (maxPositions_ == 0) {
            revert ZeroMaxPositions();
        }
        token = smartAccountsRegistry_.token();
        name = name_;
        resolver = resolver_;
        factory = resolver.FACTORY();
        vault = vault_;
        maxPositions = maxPositions_;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Reads at most {maxPositions} of the depositor's position ids, walking
    ///      the factory's per-owner ERC-721 enumeration directly. The resolver's
    ///      `positionsNftIdOfUser` returns the whole list, whose length anyone can
    ///      inflate by gifting dust NFTs — decoding it would make this read (and so
    ///      `currentBalance`/`rebalance`) run out of gas. See bsa/README.md, "Fluid".
    ///      `positionByNftId` assembles a full vault snapshot whose oracle read can
    ///      revert; such positions fall back to {_rawSupply} so this read never does.
    function deposited(
        address depositor
    ) external view override returns (uint256 total) {
        uint256 len = _window(factory.balanceOf(depositor));
        // Supply of positions the resolver could not report, in raw units.
        uint256 rawTotal;
        for (uint256 i; i < len; ++i) {
            uint256 id = factory.tokenOfOwnerByIndex(depositor, i);
            if (resolver.vaultByNftId(id) != address(vault)) continue;
            try resolver.positionByNftId(id) returns (
                IFluidVaultResolver.UserPosition memory pos
            ) {
                total += pos.supply;
            } catch {
                rawTotal += _rawSupply(id);
            }
        }
        if (rawTotal != 0) {
            // Oracle-free: exchange prices are interest accrual from vault storage.
            (, , uint256 supplyExPrice, ) = IFluidVault(vault)
                .updateExchangePrices(resolver.getVaultVariables2Raw(vault));
            total += (rawTotal * supplyExPrice) / EXCHANGE_PRICES_PRECISION;
        }
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls the token from `msg.sender` (the SAR) and supplies it as
    ///      collateral via the vault-specific {_operate}; `payload` is unused.
    ///      Returns "" — Fluid reports nothing worth forwarding.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        // Return only this deposit's leftover, not any pre-existing balance.
        uint256 balanceBefore = t.balanceOf(address(this));
        t.safeTransferFrom(msg.sender, address(this), amount);
        t.forceApprove(vault, amount);

        uint256 existingId = _positionForDeposit(owner_);
        uint256 positionId = _operate(existingId, amount);
        if (existingId == 0) {
            // A new position mints its NFT here; hand it over with the receiver
            // check — the NFT is control of the collateral. See bsa/README.md.
            factory.safeTransferFrom(address(this), owner_, positionId);
        }

        // Leftover only on a partial apply; a full apply zeroes the allowance itself.
        uint256 balanceAfter = t.balanceOf(address(this));
        if (balanceAfter > balanceBefore) {
            t.forceApprove(vault, 0);
            t.safeTransfer(msg.sender, balanceAfter - balanceBefore);
        }
        return "";
    }

    /// @dev Vault-shape-specific collateral-only `operate` call: deposit `amount`
    ///      into position `nftId` (zero opens a new one) with no debt change.
    /// @return positionId The position operated on (the new id when `nftId` is zero).
    function _operate(
        uint256 nftId,
        uint256 amount
    ) internal virtual returns (uint256 positionId);

    /// @dev First debt-free position of `depositor` in this vault, or zero
    ///      ("open a new one"). Debt positions are skipped (transferable NFTs —
    ///      gifted debt), the search stays inside {deposited}'s window, and a
    ///      full window refuses. See bsa/README.md, "Fluid".
    function _positionForDeposit(
        address depositor
    ) internal view returns (uint256) {
        uint256 count = factory.balanceOf(depositor);
        uint256 len = _window(count);
        for (uint256 i; i < len; ++i) {
            uint256 id = factory.tokenOfOwnerByIndex(depositor, i);
            if (
                resolver.vaultByNftId(id) == address(vault) &&
                resolver.positionByNftId(id).borrow == 0
            ) {
                return id;
            }
        }
        // A full window with no eligible position refuses: opening one past the
        // cap would put collateral where {deposited} can no longer see it.
        if (count >= maxPositions) {
            revert TooManyPositions(count);
        }
        return 0;
    }

    /// @dev Oracle-free supply of position `id` in raw units, decoded from the
    ///      vault's storage word exactly as the resolver does. A liquidated debt
    ///      position counts as zero: its stored supply predates the liquidation and
    ///      would overstate collateral, while the true residual needs the oracle path.
    function _rawSupply(uint256 id) private view returns (uint256 supply) {
        uint256 raw = resolver.getPositionDataRaw(vault, id);
        supply = (raw >> 45) & X64;
        // BigMath: 8-bit exponent, 56-bit coefficient.
        supply = (supply >> 8) << (supply & X8);
        if ((raw & 1) == 0) {
            // Borrow position: zero it if its tick has been liquidated.
            int256 tick = (raw & 2) == 2
                ? int256((raw >> 2) & X19)
                : -int256((raw >> 2) & X19);
            uint256 tickData = resolver.getTickDataRaw(vault, tick);
            if (
                (tickData & 1) == 1 ||
                ((tickData >> 1) & X24) > ((raw >> 21) & X24)
            ) {
                supply = 0;
            }
        }
    }

    function _window(uint256 length) private view returns (uint256) {
        return length < maxPositions ? length : maxPositions;
    }
}
