// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IAAVEPool, IPoolDataProvider} from "../interfaces/IAAVE.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev `aaveLendingPool` is Aave’s `IPoolDataProvider` (same address used for `getUserReserveData`).
///      The actual `IPool` used for `supply` is read once from `POOL()`.
contract AAVEv3ProtocolAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();

    uint256 internal constant RAY = 1e27;

    /// @dev Protocol data provider (`getUserReserveData`, etc.).
    address public immutable aaveLendingPool;
    /// @dev Lending pool used for `supply` (from `IPoolDataProvider(aaveLendingPool).POOL()`).
    IAAVEPool public immutable pool;
    string public name;
    address public immutable token;

    constructor(
        address aaveLendingPool_,
        address smartAccountsRegistry_,
        string memory name_
    ) {
        if (aaveLendingPool_ == address(0)) {
            revert ZeroAddress();
        }
        name = name_;
        aaveLendingPool = aaveLendingPool_;
        IAAVEPool pool_ = IAAVEPool(
            address(IPoolDataProvider(aaveLendingPool_).POOL())
        );
        if (address(pool_) == address(0)) {
            revert ZeroAddress();
        }
        pool = pool_;
        token = ISmartAccountRegistry(smartAccountsRegistry_).token();
    }

    function deposited(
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
        t.forceApprove(address(pool), amount);
        pool.supply(token, amount, owner_, 0);
        return abi.encode(amount);
    }
}
