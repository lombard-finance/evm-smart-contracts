// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IMorpho, IMorphoStaticTyping, MarketParams} from "@morpho-org/morpho-blue/src/interfaces/IMorpho.sol";
import {IMorphoSupplyCallback, IMorphoSupplyCollateralCallback} from "@morpho-org/morpho-blue/src/interfaces/IMorphoCallbacks.sol";
import {MarketParamsLib} from "@morpho-org/morpho-blue/src/libraries/MarketParamsLib.sol";
import {MorphoBalancesLib} from "@morpho-org/morpho-blue/src/libraries/periphery/MorphoBalancesLib.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";

/// @title Morpho Protocol adapter
/// @author Lombard.Finance
/// @dev One Morpho Blue market per adapter instance. Collateral asset is `market.collateralToken`;
///      SAR should use the same asset when minting / approving this adapter.
/// @custom:security-contact security@lombard.finance
contract MorphoProtocolAdapter is
    IDeFiProtocolAdapter,
    IMorphoSupplyCallback,
    IMorphoSupplyCollateralCallback
{
    using MarketParamsLib for MarketParams;
    using SafeERC20 for IERC20;

    error ZeroAddress();
    error ZeroCollateralToken();

    IMorphoStaticTyping public immutable morpho;
    /// @dev Human-readable label (e.g. market / network). Not `immutable`: Solidity allows
    ///      `immutable` only for value types; `string` is stored once at deploy and is not writable after.
    string public name;
    /// @dev The only Morpho market this adapter uses (`collateralToken` is the ERC-20 pulled on `deposit`).
    MarketParams public market;
    address public immutable token;
    bool public isCollateralSide;

    constructor(
        ISmartAccountsRegistry smartAccountsRegistry_,
        IMorphoStaticTyping morpho_,
        string memory name_,
        MarketParams memory marketParams_
    ) {
        if (address(morpho_) == address(0)) {
            revert ZeroAddress();
        }
        morpho = morpho_;
        name = name_;
        if (marketParams_.collateralToken == address(0)) {
            revert ZeroCollateralToken();
        }
        market = marketParams_;
        token = smartAccountsRegistry_.token();
        if (token == market.collateralToken) {
            isCollateralSide = true;
        } else if (token == market.loanToken) {
            isCollateralSide = false;
        } else {
            revert UnexpectedToken();
        }
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        if (isCollateralSide) {
            // `position` returns (supplyShares, borrowShares, collateral); a raw
            // collateral quantity does not move with accrual.
            (, , uint128 collateral) = morpho.position(market.id(), depositor);
            return collateral;
        }
        // Price shares against virtually accrued totals: Morpho's stored totals
        // refresh only on state-changing calls, so they understate between them.
        return
            MorphoBalancesLib.expectedSupplyAssets(
                IMorpho(address(morpho)),
                market,
                depositor
            );
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls collateral from `msg.sender` (pulls LBTC from SAR via `transferFrom`).
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata data
    ) external override returns (bytes memory) {
        MarketParams memory mp = market;
        IERC20 assetErc20 = IERC20(token);
        assetErc20.safeTransferFrom(msg.sender, address(this), amount);

        assetErc20.forceApprove(address(morpho), amount);
        if (isCollateralSide) {
            morpho.supplyCollateral(mp, amount, owner_, data);
        } else {
            morpho.supply(mp, amount, 0, owner_, data);
        }
        assetErc20.forceApprove(address(morpho), 0);
        return "";
    }

    /// @notice Callback called when a supply occurs.
    /// @dev The callback is called only if data is not empty.
    /// @param assets The amount of supplied assets.
    /// @param data Arbitrary data passed to the `supply` function.
    function onMorphoSupply(uint256 assets, bytes calldata data) external {
        // Do nothing for now
    }

    /// @notice Callback called when a supply of collateral occurs.
    /// @dev The callback is called only if data is not empty.
    /// @param assets The amount of supplied collateral.
    /// @param data Arbitrary data passed to the `supplyCollateral` function.
    function onMorphoSupplyCollateral(
        uint256 assets,
        bytes calldata data
    ) external {
        // Do nothing for now
    }
}
