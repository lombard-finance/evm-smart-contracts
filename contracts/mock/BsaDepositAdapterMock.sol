// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDeFiProtocolAdapter} from "../bsa/interfaces/IDeFiProtocolAdapter.sol";

/// @notice Mock BSA deposit adapter for tests. Implements defiProtocol + deposit for SAR; pull token from msg.sender and record last deposit.
contract BsaDepositAdapterMock is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    IERC20 public immutable token;

    address public lastDepositOwner;
    uint256 public lastDepositAmount;

    constructor(IERC20 token_) {
        token = token_;
    }

    function deposit(
        address owner,
        uint256 amount,
        bytes calldata
    ) external override returns (bytes memory) {
        lastDepositOwner = owner;
        lastDepositAmount = amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        return "";
    }

    function deposited(
        address token_,
        address depositor
    ) external view override returns (uint256) {
        if (token_ != address(token)) return 0;
        return depositor == lastDepositOwner ? lastDepositAmount : 0;
    }
}
