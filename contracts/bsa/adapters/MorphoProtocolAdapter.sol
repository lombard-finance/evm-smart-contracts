// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {Id, IMorphoStaticTyping, MarketParams, Position} from "@morpho-org/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "@morpho-org/morpho-blue/src/libraries/MarketParamsLib.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";

contract MorphoProtocolAdapter is IDeFiProtocolAdapter, Ownable {
    using MarketParamsLib for MarketParams;

    error MarketParamsAlreadyPresent();

    IMorphoStaticTyping public morpho;
    mapping(address => MarketParams[]) markets;

    constructor(address owner_, address morpho_) Ownable(owner_) {
        morpho = IMorphoStaticTyping(morpho_);
    }

    function addMarketParams(MarketParams calldata params_) external onlyOwner {
        MarketParams[] storage tokenMarkets = markets[params_.collateralToken];
        bytes32 id = Id.unwrap(params_.id());
        for (uint256 i; i < tokenMarkets.length; i++) {
            if (id == Id.unwrap(tokenMarkets[i].id())) {
                revert MarketParamsAlreadyPresent();
            }
        }
        tokenMarkets.push(params_);
    }

    function removeMarketParams(
        MarketParams calldata params_
    ) external onlyOwner {
        MarketParams[] storage tokenMarkets = markets[params_.collateralToken];
        bytes32 id = Id.unwrap(params_.id());
        for (uint256 i; i < tokenMarkets.length; i++) {
            if (id == Id.unwrap(tokenMarkets[i].id())) {
                tokenMarkets[i] = tokenMarkets[tokenMarkets.length - 1];
                tokenMarkets.pop();
                break;
            }
        }
        if (tokenMarkets.length == 0) {
            delete markets[params_.collateralToken];
        }
    }

    function getMarketParams(
        address token
    ) public view returns (MarketParams[] memory) {
        return markets[token];
    }

    function deposited(
        address token,
        address depositor
    ) external view override returns (uint256) {
        uint256 totalAmt = 0;
        MarketParams[] storage tokenMarkets = markets[token];
        for (uint256 i; i < tokenMarkets.length; i++) {
            (, , uint128 collateral) = morpho.position(
                tokenMarkets[i].id(),
                depositor
            );
            totalAmt += collateral;
        }
        return totalAmt;
    }

    function deposit(
        address,
        uint256,
        bytes calldata
    ) external returns (bytes memory) {
        revert("MorphoProtocolAdapter: deposit not implemented");
    }
}
