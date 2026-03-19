// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IPoolDataProvider} from "../interfaces/IAAVE.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";

contract AAVEv3ProtocolAdapter is IDeFiProtocolAdapter {
    uint256 internal constant RAY = 1e27;

    address public immutable aaveLendingPool;

    constructor(address aaveLendingPool_) {
        aaveLendingPool = aaveLendingPool_;
    }

    function deposited(
        address token,
        address depositor
    ) external view override returns (uint256) {
        (
            uint256 currentATokenBalance,
            ,
            ,
            ,
            ,
            ,
            uint256 liquidityRate,
            ,

        ) = IPoolDataProvider(aaveLendingPool).getUserReserveData(
                token,
                depositor
            );
        return (currentATokenBalance * liquidityRate) / RAY;
    }

    function deposit(
        address,
        uint256,
        bytes calldata
    ) external returns (bytes memory) {
        revert("MorphoProtocolAdapter: deposit not implemented");
    }
}
