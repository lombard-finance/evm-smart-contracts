// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IFluidVaultT1, IFluidVaultFactory, IFluidVaultResolver} from "../interfaces/IFluid.sol";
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
contract FluidProtocolT1Adapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error WrongVault();

    /// @dev Lending pool used for `supply` (from `IPoolDataProvider(aaveLendingPool).POOL()`).
    IFluidVaultT1 public immutable vault; // the BTC.b/<debt> vault
    /// @dev Lending pool used for `supply` (from `IPoolDataProvider(aaveLendingPool).POOL()`).
    IFluidVaultFactory public immutable factory; // Fluid position-NFT factory
    /// @dev Lending pool used for `supply` (from `IPoolDataProvider(aaveLendingPool).POOL()`).
    IFluidVaultResolver public immutable resolver; // FluidVaultResolver
    string public name;
    address public immutable token;
    address public immutable spToken;

    constructor(
        ISmartAccountRegistry smartAccountsRegistry_,
        IFluidVaultResolver resolver_,
        IFluidVaultT1 vault_,
        string memory name_
    ) {
        if (address(resolver_) == address(0) || address(vault_) == address(0)) {
            revert ZeroAddress();
        }
        token = smartAccountsRegistry_.token();
        if (vault_.constantsView().supplyToken != token) {
            revert WrongVault();
        }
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

        // deposit collateral only (newDebt = 0). Depositing into an existing position is permissionless.
        (uint256 positionId, , ) = vault.operate(
            0, // This means a new position will be created, ned to pass NFT id somehow to add collateral to existing position
            int256(amount),
            0,
            address(0)
        );
        // a NEW position mints the NFT to THIS contract → hand it to the user
        factory.transferFrom(address(this), owner_, positionId);

        t.forceApprove(address(vault), 0);
        return "";
    }
}
