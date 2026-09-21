// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/IERC721Enumerable.sol";

/// @title  IFluidVaultFactory
/// @notice Minimal interface to the Fluid Vault Factory, the ERC-721 contract that mints and
///         tracks vault position NFTs. Each NFT id uniquely identifies one collateral/debt
///         position across all Fluid vaults.
/// @dev    Only the subset needed to reassign and inspect ownership is declared. `operate` on a
///         Fluid vault mints new-position NFTs to `msg.sender`, so an integrator that opens a
///         position on a user's behalf uses `transferFrom` to hand the NFT to the end user.
interface IFluidVaultFactory is IERC721Enumerable {}

/// @title  IFluidVaultResolver
/// @notice Minimal read-only interface to Fluid's periphery VaultResolver, which decodes vault
///         and position state from the core contracts. A SINGLE resolver instance serves every
///         Fluid vault on the network — it is not per-token or per-vault — so vault and position
///         identity are always passed in as arguments (vault address or NFT id).
/// @dev    This is a trimmed subset of the deployed resolver. In particular `positionByNftId`
///         is declared to return ONLY `UserPosition`, whereas the deployed function returns
///         `(UserPosition, VaultEntireData)`. Because `UserPosition` contains only value types
///         it is a fully static (fixed-size) struct that occupies the front of the ABI-encoded
///         return data; decoding just the leading struct is therefore correct and lets callers
///         avoid vendoring the large, deeply-nested `VaultEntireData`. This holds only while
///         `UserPosition` stays fully static — if Fluid adds a dynamic field, import their real
///         `structs.sol` instead.
interface IFluidVaultResolver {
    /// @notice A single vault position, decoded from core storage.
    /// @dev    Fully static (all value types). `supply` and `borrow` are the fields most callers
    ///         need; the remaining fields describe liquidation state and the position's tick.
    /// @param  nftId            The position NFT id.
    /// @param  owner            Current owner of the position NFT.
    /// @param  isLiquidated     True if the position has been (partially or fully) liquidated.
    /// @param  isSupplyPosition True if the position holds only collateral and no debt.
    /// @param  tick             The position's liquidation tick (collateral/debt ratio bucket).
    /// @param  tickId           Id of the position within its tick.
    /// @param  beforeSupply     Collateral before the latest exchange-price update (raw/internal).
    /// @param  beforeBorrow     Debt before the latest exchange-price update (raw/internal).
    /// @param  beforeDustBorrow Dust debt before the latest exchange-price update (raw/internal).
    /// @param  supply           Current collateral, including accrued yield, net of withdrawals,
    ///                          in the collateral token's decimals for a T1 vault (BTC.b = 8).
    /// @param  borrow           Current debt, including accrued interest, in the debt token's decimals.
    /// @param  dustBorrow       Negligible "dust" debt tracked by the protocol.
    struct UserPosition {
        uint256 nftId;
        address owner;
        bool isLiquidated;
        bool isSupplyPosition;
        int256 tick;
        uint256 tickId;
        uint256 beforeSupply;
        uint256 beforeBorrow;
        uint256 beforeDustBorrow;
        uint256 supply;
        uint256 borrow;
        uint256 dustBorrow;
    }

    /// @notice Returns the Vault Factory (position-NFT ERC-721) that this resolver reads from.
    /// @dev    Lets integrators derive the factory from the resolver instead of injecting or
    ///         hard-coding it. Verified on mainnet to return the canonical VaultFactory.
    /// @return factory The FluidVaultFactory contract that mints and owns all position NFTs.
    function FACTORY() external view returns (IFluidVaultFactory factory);

    /// @notice Returns the addresses of all deployed Fluid vaults.
    /// @dev    Each vault corresponds to one collateral/debt pair, so a single collateral token
    ///         may appear in several vaults. Enumerate this list and inspect each vault's
    ///         collateral token to map a collateral asset to its vault(s). Intended for off-chain
    ///         use — the list can be large (100+ vaults).
    /// @return vaults_ Array of vault contract addresses.
    function getAllVaultsAddresses()
        external
        view
        returns (address[] memory vaults_);

    /// @notice Returns every position NFT id currently owned by `user_`.
    /// @dev    The resolver enumerates the Vault Factory (ERC-721) internally, so ids reflect NFT
    ///         ownership: positions opened on a user's behalf appear here only once the NFT has
    ///         been transferred to them. Ids span all vaults; use `vaultByNftId` to filter.
    /// @param  user_   The account whose positions to enumerate.
    /// @return nftIds_ Array of position NFT ids owned by `user_` (empty if none).
    function positionsNftIdOfUser(
        address user_
    ) external view returns (uint256[] memory nftIds_);

    /// @notice Returns the vault contract a given position belongs to.
    /// @dev    Each NFT id maps to exactly one vault. Useful to filter a user's positions down to
    ///         a specific market (e.g. the BTC.b vault) without decoding full vault data.
    /// @param  nftId_ The position NFT id to look up.
    /// @return vault_ Address of the vault holding the position (zero address if `nftId_` is unknown).
    function vaultByNftId(
        uint256 nftId_
    ) external view returns (address vault_);

    /// @notice Returns the decoded position for a single NFT id.
    /// @dev    See the interface-level note: the deployed function returns
    ///         `(UserPosition, VaultEntireData)`, but this declaration decodes only the leading
    ///         static `UserPosition`. The function selector is unaffected by the trimmed return,
    ///         so dispatch is correct; the trailing `VaultEntireData` is simply ignored.
    /// @param  nftId_        The position NFT id to read.
    /// @return userPosition_ The decoded position (read `.supply` for collateral, `.borrow` for debt).
    function positionByNftId(
        uint256 nftId_
    ) external view returns (UserPosition memory userPosition_);

    /// @notice Raw packed position word for `positionId_` in `vault_`, read straight
    ///         from vault storage (no snapshot, no oracle). Layout: bit 0 = position
    ///         type (1 = supply-only), bit 1 = tick sign, bits 2-20 = |tick|,
    ///         bits 21-44 = tick id, bits 45-108 = BigMath-compressed supply.
    function getPositionDataRaw(
        address vault_,
        uint256 positionId_
    ) external view returns (uint256);

    /// @notice Raw packed tick word for `tick_` in `vault_` (no snapshot, no oracle).
    ///         Bit 0 = liquidated flag; bits 1-24 = last liquidated tick id.
    function getTickDataRaw(
        address vault_,
        int256 tick_
    ) external view returns (uint256);

    /// @notice Raw `vaultVariables2` storage word of `vault_`; input to the vault's
    ///         oracle-free `updateExchangePrices`.
    function getVaultVariables2Raw(
        address vault_
    ) external view returns (uint256);
}

/// @title  IFluidVault
/// @notice Read shared by every Fluid vault shape: current exchange prices derived
///         from interest accrual in vault storage — no oracle involved.
interface IFluidVault {
    /// @param vaultVariables2_ The vault's raw `vaultVariables2` word (see
    ///        {IFluidVaultResolver.getVaultVariables2Raw}).
    function updateExchangePrices(
        uint256 vaultVariables2_
    )
        external
        view
        returns (
            uint256 liqSupplyExPrice_,
            uint256 liqBorrowExPrice_,
            uint256 vaultSupplyExPrice_,
            uint256 vaultBorrowExPrice_
        );
}

/// @title  IFluidVaultT1
/// @notice Minimal interface to a Fluid T1 (single-token collateral / single-token debt) Vault.
///         Positions are ERC-721 NFTs; all mutations go through `operate`. Adds a read-only
///         `constantsView` used to validate the vault's collateral token at deploy time.
interface IFluidVaultT1 {
    /// @notice Immutable configuration of a T1 vault, as returned by `constantsView`.
    /// @dev    Field order matches the deployed T1 layout (verified on mainnet). For smart
    ///         collateral/debt vaults the layout differs, so this struct is only valid for T1
    ///         vaults — decoding a non-T1 vault yields a mismatching `supplyToken`, which makes
    ///         the constructor check below fail safe rather than accept a wrong vault.
    /// @param  liquidity                The Fluid Liquidity Layer this vault settles through.
    /// @param  factory                  The Vault Factory that minted this vault's position NFTs.
    /// @param  adminImplementation      Vault admin logic implementation.
    /// @param  secondaryImplementation  Vault secondary logic implementation.
    /// @param  supplyToken              The collateral token (what depositors supply).
    /// @param  borrowToken              The debt token (what borrowers draw).
    /// @param  supplyDecimals           Decimals of `supplyToken` (BTC.b = 8).
    /// @param  borrowDecimals           Decimals of `borrowToken`.
    /// @param  vaultId                  This vault's id in the factory.
    /// @param  liquiditySupplyExchangePriceSlot Liquidity Layer storage slot for supply exchange price.
    /// @param  liquidityBorrowExchangePriceSlot Liquidity Layer storage slot for borrow exchange price.
    /// @param  liquidityUserSupplySlot          Liquidity Layer storage slot for this vault's supply.
    /// @param  liquidityUserBorrowSlot          Liquidity Layer storage slot for this vault's borrow.
    struct ConstantViews {
        address liquidity;
        address factory;
        address adminImplementation;
        address secondaryImplementation;
        address supplyToken;
        address borrowToken;
        uint8 supplyDecimals;
        uint8 borrowDecimals;
        uint256 vaultId;
        bytes32 liquiditySupplyExchangePriceSlot;
        bytes32 liquidityBorrowExchangePriceSlot;
        bytes32 liquidityUserSupplySlot;
        bytes32 liquidityUserBorrowSlot;
    }

    /// @notice Creates or adjusts a position via signed collateral/debt deltas.
    /// @dev    Depositing collateral (`newCol>0`) / repaying (`newDebt<0`) is permissionless;
    ///         withdrawing / borrowing requires ownership of `nftId`. `nftId==0` mints a new
    ///         position NFT to `msg.sender`. `to` receives outflows (0 => msg.sender).
    /// @param  nftId   Existing position id, or 0 to mint a new one.
    /// @param  newCol  Collateral delta (+deposit / -withdraw).
    /// @param  newDebt Debt delta (+borrow / -repay).
    /// @param  to      Recipient of withdrawn/borrowed tokens.
    /// @return nftId_  The position operated on (new id when `nftId==0`).
    /// @return newCol_ Actual collateral delta applied (collateral decimals).
    /// @return newDebt_ Actual debt delta applied (debt decimals).
    function operate(
        uint256 nftId,
        int256 newCol,
        int256 newDebt,
        address to
    )
        external
        payable
        returns (uint256 nftId_, int256 newCol_, int256 newDebt_);

    /// @notice Returns this vault's immutable configuration.
    /// @dev    Read `supplyToken` to confirm the collateral asset and `supplyDecimals` for scaling.
    /// @return constants_ The vault's `ConstantViews` (T1 layout).
    function constantsView()
        external
        view
        returns (ConstantViews memory constants_);
}

/// @title  IFluidVaultT3
/// @notice Minimal interface to a Fluid T3 vault: NORMAL (single-token) collateral + SMART
///         (DEX-pair) debt. Collateral behaves exactly like T1; only the debt side is a token
///         pair deployed as DEX liquidity. Positions are ERC-721 NFTs; mutations go through
///         `operate` / `operatePerfect`.
interface IFluidVaultT3 {
    /// @notice Leading (static) portion of the T3 `constantsView()` return, up to the collateral
    ///         token. All fields are addresses, so decoding just this prefix is safe (verified on
    ///         mainnet: `supplyToken` is at word index 8). Trailing smart-debt/DEX fields are ignored.
    /// @dev    Field names before `supplyToken` are indicative; only their count/type (address)
    ///         matters for correct decoding. If you prefer a fully layout-agnostic read, use the
    ///         resolver's `getVaultEntireData(vault).constantVariables.supplyToken` instead.
    /// @param  liquidity               The Fluid Liquidity Layer.
    /// @param  factory                 The Vault Factory (position NFTs).
    /// @param  operateImplementation   Vault operate logic implementation.
    /// @param  adminImplementation     Vault admin logic implementation.
    /// @param  secondaryImplementation Vault secondary logic implementation.
    /// @param  deployer                Vault/DEX deployer.
    /// @param  liquiditySlot           Liquidity Layer reference for the collateral side.
    /// @param  borrowDex               The DEX contract backing the smart (paired) debt.
    /// @param  supplyToken             The collateral token (single ERC-20 — what depositors supply).
    struct ConstantViewsPrefix {
        address liquidity;
        address factory;
        address operateImplementation;
        address adminImplementation;
        address secondaryImplementation;
        address deployer;
        address liquiditySlot;
        address borrowDex;
        address supplyToken;
    }

    /// @notice Creates or adjusts a position. Collateral is a single signed delta; DEBT is expressed
    ///         as the two DEX tokens plus a shares slippage bound.
    /// @dev    For a COLLATERAL-ONLY deposit pass `newDebtToken0 = newDebtToken1 = debtSharesMinMax = 0`
    ///         and a positive `newCol`. Depositing collateral is expected to be permissionless (as in
    ///         T1) — verify against the specific T3 vault before relying on on-behalf deposits.
    ///         `nftId == 0` mints a new position NFT to `msg.sender`.
    /// @param  nftId            Existing position id, or 0 to mint a new one.
    /// @param  newCol           Collateral delta (+deposit / -withdraw), single token.
    /// @param  newDebtToken0    Debt delta in DEX token0 (+borrow / -repay); 0 to leave unchanged.
    /// @param  newDebtToken1    Debt delta in DEX token1 (+borrow / -repay); 0 to leave unchanged.
    /// @param  debtSharesMinMax Slippage bound on debt shares (sign follows borrow/repay); 0 when not borrowing.
    /// @param  to               Recipient of withdrawn collateral / borrowed tokens (0 => msg.sender).
    /// @return nftId_   The position operated on (new id when `nftId == 0`).
    /// @return newCol_  Actual collateral delta applied (collateral decimals).
    /// @return newDebt_ Actual net debt delta applied.
    function operate(
        uint256 nftId,
        int256 newCol,
        int256 newDebtToken0,
        int256 newDebtToken1,
        int256 debtSharesMinMax,
        address to
    )
        external
        payable
        returns (uint256 nftId_, int256 newCol_, int256 newDebt_);

    /// @notice This vault's immutable configuration (only the leading prefix is decoded).
    /// @return constants_ The `ConstantViewsPrefix`; read `supplyToken` to confirm the collateral asset.
    function constantsView()
        external
        view
        returns (ConstantViewsPrefix memory constants_);
}
