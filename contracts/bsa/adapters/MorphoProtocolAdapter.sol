// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IMorphoStaticTyping, MarketParams} from "@morpho-org/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "@morpho-org/morpho-blue/src/libraries/MarketParamsLib.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";

/// @dev One Morpho Blue market per adapter instance. Collateral asset is `market.collateralToken`;
///      SAR should use the same asset when minting / approving this adapter.
contract MorphoProtocolAdapter is IDeFiProtocolAdapter {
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

    constructor(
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
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        (, , uint128 collateral) = morpho.position(market.id(), depositor);
        return collateral;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls collateral from `msg.sender` (pulls LBTC from SAR via `transferFrom`).
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata data
    ) external override returns (bytes memory) {
        MarketParams memory mp = market;
        IERC20 assetErc20 = IERC20(mp.collateralToken);
        assetErc20.safeTransferFrom(msg.sender, address(this), amount);

        assetErc20.forceApprove(address(morpho), amount);
        morpho.supplyCollateral(mp, amount, owner_, data);
        assetErc20.forceApprove(address(morpho), 0);
        return "";
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function token() external view override returns (address) {
        return market.collateralToken;
    }
}
