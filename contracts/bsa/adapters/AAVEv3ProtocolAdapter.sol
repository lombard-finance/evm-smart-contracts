// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IAAVEPool, IPoolDataProvider} from "../interfaces/IAAVE.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title AAVE v3 ProtocolAdapter
/// @author Lombard.Finance
/// @dev The constructor takes Aave’s `IPoolDataProvider` address; the `IPool`
///      used for `supply` is derived once via its `ADDRESSES_PROVIDER().getPool()`.
///      This adapter is compatible with both AAVEv3.1+ and pre-v3.1 AAVEv3 forks like SparkLend
/// @custom:security-contact security@lombard.finance
contract AAVEv3ProtocolAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();

    /// @dev Lending pool used for `supply`, derived from the data provider at construction.
    IAAVEPool public immutable pool;
    string public name;
    address public immutable token;
    address public immutable spToken;

    constructor(
        ISmartAccountsRegistry smartAccountsRegistry_,
        address aaveLendingPool_,
        string memory name_
    ) {
        if (aaveLendingPool_ == address(0)) {
            revert ZeroAddress();
        }
        name = name_;
        // Use getPool() instead of IPoolDataProvider(aaveLendingPool_).POOL()
        // to make this code compatible with pre v3.1 versions of AAVE protocol
        IAAVEPool pool_ = IAAVEPool(
            address(
                IPoolDataProvider(aaveLendingPool_)
                    .ADDRESSES_PROVIDER()
                    .getPool()
            )
        );
        if (address(pool_) == address(0)) {
            revert ZeroAddress();
        }
        pool = pool_;
        token = smartAccountsRegistry_.token();
        // cache spToken using getReserveData() since pool.getReserveAToken(token) is not available in pre-v3.1
        spToken = pool.getReserveData(token).aTokenAddress;
        // Reject an unlisted token: a zero aToken would make deposited() read
        // balanceOf(0) and revert, blinding the whole registry balance loop.
        if (spToken == address(0)) {
            revert ZeroAddress();
        }
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        return IERC20(spToken).balanceOf(depositor);
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls underlying from `msg.sender` (SAR), then `pool.supply` credits `owner_` with aTokens.
    /// @return Empty bytes; this adapter reports nothing worth forwarding.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        t.safeTransferFrom(msg.sender, address(this), amount);
        t.forceApprove(address(pool), amount);
        pool.supply(token, amount, owner_, 0);
        t.forceApprove(address(pool), 0);
        return "";
    }
}
