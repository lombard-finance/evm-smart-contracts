// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IHub, ISpoke} from "../interfaces/IAAVE.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev One Aave v4 hub + one spoke reserve per adapter.
///
///      Aave v4 `Spoke.supply` only allows callers that are a **position manager** for `onBehalfOf`.
///      Here `onBehalfOf` is the BSA account (`owner_` passed from SmartAccountsRegistry, the user’s
///      defi address). So before any lock can be deposited into this reserve, that user must
///      authorize **this adapter contract address** on the same `spoke` they configured for the
///      adapter: `ISpoke.setUserPositionManager(address(this_adapter), true)`.
///
///      That is separate from ERC-20 approvals: SAR mints/pulls the same asset as this reserve’s
///      `underlying` (exposed as `token`). The position-manager step is per-user on the Spoke and
///      must succeed or `supply` reverts (unauthorized).
contract AAVEv4ProtocolAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error ZeroAddress();

    IHub public immutable hub;
    ISpoke public immutable spoke;
    /// @dev Spoke reserve identifier (see `ISpoke.addReserve`); not the same as hub `assetId` in general.
    uint256 public immutable reserveId;
    /// @dev Hub asset id for `previewRemoveByShares`, from `spoke.getReserve(reserveId).assetId`.
    uint256 public immutable assetId;
    string public name;
    address public immutable token;

    constructor(ISpoke spoke_, uint256 reserveId_, string memory name_) {
        if (address(spoke_) == address(0)) {
            revert ZeroAddress();
        }
        spoke = spoke_;
        reserveId = reserveId_;
        name = name_;

        ISpoke.Reserve memory reserve = spoke_.getReserve(reserveId_);
        hub = reserve.hub;
        if (address(hub) == address(0) || reserve.underlying == address(0)) {
            revert ZeroAddress();
        }
        token = reserve.underlying;
        assetId = uint256(reserve.assetId);
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        ISpoke.UserPosition memory position = spoke.getUserPosition(
            reserveId,
            depositor
        );
        return hub.previewRemoveByShares(assetId, position.suppliedShares);
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @return ABI-encoded `(suppliedShares, suppliedAmount)` from `spoke.supply` (decode with
    ///         `abi.decode(ret, (uint256,uint256))`).
    /// @dev Pulls underlying from `msg.sender` (SAR approves this adapter), then `spoke.supply`.
    ///      `owner_` must have set this adapter as a Spoke position manager.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        t.safeTransferFrom(msg.sender, address(this), amount);
        // TODO: think if it's save to approve uint256.max in constructor
        t.forceApprove(address(spoke), amount);
        (uint256 suppliedShares, uint256 suppliedAmount) = spoke.supply(
            reserveId,
            amount,
            owner_
        );
        t.forceApprove(address(spoke), 0);
        return abi.encode(suppliedShares, suppliedAmount);
    }
}
