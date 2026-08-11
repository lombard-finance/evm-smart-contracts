// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IAsyncRedemption} from "../../strategy/interfaces/IAsyncRedemption.sol";
import {IMultiAssetDeposit} from "../../strategy/interfaces/IMultiAssetDeposit.sol";
import {IStrategy} from "../../strategy/interfaces/IStrategy.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title Lombard Strategy adapter
/// @author Lombard.Finance
/// @dev Adapter to check user balance on Lombard Strategy
/// @custom:security-contact security@lombard.finance
contract LombardStrategyAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    /// @dev Basis points (10_000 = 100%). Applied to `previewDeposit` shares for `minimumMint`.
    uint256 public immutable slippageBps;

    uint256 internal constant BPS_DENOMINATOR = 10_000;

    address public immutable strategy;
    string public name;
    address public immutable token;

    error SlippageTooHigh();
    error ZeroAddressStrategy();
    error ZeroAddressSmartAccountsRegistry();

    constructor(
        address strategy_,
        ISmartAccountsRegistry smartAccountsRegistry_,
        uint256 slippageBps_,
        string memory name_
    ) {
        if (address(strategy_) == address(0)) {
            revert ZeroAddressStrategy();
        }
        if (address(smartAccountsRegistry_) == address(0)) {
            revert ZeroAddressSmartAccountsRegistry();
        }
        if (slippageBps_ > BPS_DENOMINATOR) {
            revert SlippageTooHigh();
        }
        name = name_;
        strategy = strategy_;
        slippageBps = slippageBps_;
        token = smartAccountsRegistry_.token();
        if (address(IStrategy(strategy_).asset()) != token) {
            revert UnexpectedToken();
        }
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        return
            IMultiAssetDeposit(strategy).convertToAssets(
                token,
                IERC20(strategy).balanceOf(depositor)
            ) + IAsyncRedemption(strategy).pendingAssetsOf(depositor);
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls underlying from `msg.sender` (SAR), then `IMultiAssetDeposit.deposit` (vault pulls from this adapter).
    ///      Ignores `payload` from SAR; `minimumMint` is derived from `IMultiAssetDeposit.previewDeposit(token, amount)`
    ///      and `slippageBps`.
    ///      Resets vault allowance to 0 after a successful deposit.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        t.safeTransferFrom(msg.sender, address(this), amount);
        uint256 expectedShares = IMultiAssetDeposit(strategy).previewDeposit(
            token,
            amount
        );
        uint256 minMint = Math.mulDiv(
            expectedShares,
            BPS_DENOMINATOR - slippageBps,
            BPS_DENOMINATOR
        );
        t.forceApprove(strategy, amount);
        IMultiAssetDeposit(strategy).deposit(token, amount, owner_, minMint);
        t.forceApprove(strategy, 0);
        return "";
    }
}
