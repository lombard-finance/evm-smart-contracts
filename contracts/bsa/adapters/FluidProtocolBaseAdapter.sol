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

    /// @dev First debt-free position of `depositor` in this vault, or zero
    ///      ("open a new one"). Debt positions are skipped (transferable NFTs —
    ///      gifted debt), the search stays inside {deposited}'s window, and a
    ///      full window refuses. See bsa/README.md, "Fluid".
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
