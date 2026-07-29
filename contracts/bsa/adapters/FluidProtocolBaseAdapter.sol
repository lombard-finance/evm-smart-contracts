// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IFluidVaultFactory, IFluidVaultResolver} from "../interfaces/IFluid.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title AAVE v3 ProtocolAdapter
/// @author Lombard.Finance
/// @dev `aaveLendingPool` is Aave’s `IPoolDataProvider` (same address used for `getUserReserveData`).
///      The actual `IPool` used for `supply` is read once from `POOL()`.
///      This adapter is compatible with both AAVEv3.1+ and pre-v3.1 AAVEv3 forks like SparkLend
/// @custom:security-contact security@lombard.finance
abstract contract FluidProtocolBaseAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();

    /// @dev Vault address, can be T1 or T3 vault
    address public immutable vault; // the BTC.b/<debt> vault
    /// @dev Vault factory
    IFluidVaultFactory public immutable factory; // Fluid position-NFT factory
    /// @dev Vault resolver
    IFluidVaultResolver public immutable resolver; // FluidVaultResolver
    string public name;
    address public immutable token;
    address public immutable spToken;

    constructor(
        ISmartAccountRegistry smartAccountsRegistry_,
        IFluidVaultResolver resolver_,
        address vault_,
        string memory name_
    ) {
        if (address(resolver_) == address(0) || address(vault_) == address(0)) {
            revert ZeroAddress();
        }
        token = smartAccountsRegistry_.token();
        name = name_;
        resolver = resolver_;
        factory = resolver.FACTORY();
        vault = vault_;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256 total) {
        uint256[] memory ids = resolver.positionsNftIdOfUser(depositor);
        for (uint256 i; i < ids.length; ++i) {
            if (resolver.vaultByNftId(ids[i]) == address(vault)) {
                total += resolver.positionByNftId(ids[i]).supply;
            }
        }
    }
}
