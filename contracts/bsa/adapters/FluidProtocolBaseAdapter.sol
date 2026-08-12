// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IFluidVaultFactory, IFluidVaultResolver} from "../interfaces/IFluid.sol";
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

    /// @dev Vault address, can be T1 or T3 vault
    address public immutable vault; // the BTC.b/<debt> vault
    /// @dev Vault factory
    IFluidVaultFactory public immutable factory; // Fluid position-NFT factory
    /// @dev Vault resolver
    IFluidVaultResolver public immutable resolver; // FluidVaultResolver
    string public name;
    address public immutable token;
    address public immutable spToken;
    /// @dev How many of a depositor's Fluid position ids {deposited} reads before
    ///      stopping. Fluid lists a user's positions across every vault, a list
    ///      nothing here can bound: the depositor may open positions themselves and
    ///      anyone may transfer more in. Reading one position of this vault costs on
    ///      the order of 10^5 gas, so an unbounded scan would eventually exceed the
    ///      block gas limit and take the registry's `currentBalance`,
    ///      `isImbalanced` and `rebalance` down with it — precisely when an account
    ///      needs rebalancing. Deposits are confined to the same window (see
    ///      {_positionForDeposit}), so what the limit leaves out is only ever
    ///      collateral this adapter did not place.
    ///      Set per deployment, the cost per position being a property of the
    ///      resolver.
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
    /// @dev Reads at most {maxPositions} of the depositor's position ids.
    function deposited(
        address depositor
    ) external view override returns (uint256 total) {
        uint256[] memory ids = resolver.positionsNftIdOfUser(depositor);
        uint256 len = _window(ids.length);
        for (uint256 i; i < len; ++i) {
            if (resolver.vaultByNftId(ids[i]) == address(vault)) {
                total += resolver.positionByNftId(ids[i]).supply;
            }
        }
    }

    /// @dev The position a deposit for `depositor` must go to: the first of theirs
    ///      in this vault that carries no debt, or zero — what
    ///      {IFluidVaultT1-operate} reads as "open a new position".
    ///      Topping an existing position up rather than opening one every time is
    ///      what keeps a depositor to a single position per vault, so {deposited}
    ///      stays cheap without this adapter holding any storage of its own.
    ///      A position with `borrow > 0` is skipped: Fluid position NFTs are
    ///      transferable, so anyone can open a position, borrow against it, and send
    ///      the NFT to the depositor. Depositing into it would add the fresh
    ///      collateral to somebody else's debt, where it can be seized on
    ///      liquidation — the deposit would be lost. A debt-free position cannot be
    ///      turned against the depositor this way, and a gifted one that later takes
    ///      on debt is simply never reused.
    ///      The search covers exactly the window {deposited} reads, so a deposit can
    ///      only ever land somewhere the registry can see. When the window holds no
    ///      eligible position and is full, a new one would be appended past it and
    ///      never counted, leaving the account permanently understated and its
    ///      UTXOs liable to be spent on a rebalance that is not needed — so the
    ///      deposit is refused instead, and the registry hands the tokens to the
    ///      account, where they do count.
    function _positionForDeposit(
        address depositor
    ) internal view returns (uint256) {
        uint256[] memory ids = resolver.positionsNftIdOfUser(depositor);
        uint256 len = _window(ids.length);
        for (uint256 i; i < len; ++i) {
            if (
                resolver.vaultByNftId(ids[i]) == address(vault) &&
                resolver.positionByNftId(ids[i]).borrow == 0
            ) {
                return ids[i];
            }
        }
        if (ids.length >= maxPositions) {
            revert TooManyPositions(ids.length);
        }
        return 0;
    }

    function _window(uint256 length) private view returns (uint256) {
        return length < maxPositions ? length : maxPositions;
    }
}
