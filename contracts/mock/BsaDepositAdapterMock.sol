// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDeFiProtocolAdapter} from "../bsa/interfaces/IDeFiProtocolAdapter.sol";

/// @notice Mock BSA deposit adapter for tests. Pulls token from msg.sender, tracks cumulative
///         deposits per `owner`, and exposes permissionless `withdraw` for test scenarios.
contract BsaDepositAdapterMock is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    error InsufficientDeposited(uint256 have, uint256 want);
    error InsufficientBalance(uint256 have, uint256 want);
    error CapacityExceeded(uint256 balanceAfter, uint256 capacity_);

    address public immutable token;
    string public name;

    address public lastDepositOwner;
    uint256 public lastDepositAmount;

    mapping(address => uint256) private _deposited;

    /// @dev 0 means unlimited; if set > 0, balance after deposit must be strictly less than this value.
    uint256 public capacity;

    /// @dev Portion of `amount` this adapter leaves with the caller instead of
    ///      pulling, in basis points. 0 (the default) pulls the whole amount.
    uint256 public skippedPullBps;

    event Deposited(
        address indexed depositor,
        uint256 amount,
        uint256 totalDeposited
    );
    event Withdrawn(
        address indexed depositor,
        uint256 amount,
        address indexed to,
        uint256 remainingDeposited
    );

    constructor(IERC20 token_, string memory name_) {
        token = address(token_);
        name = name_;
    }

    /// @notice Sets max token balance for this contract; 0 disables the limit (test mock, permissionless).
    function setCapacity(uint256 newCapacity) external {
        capacity = newCapacity;
    }

    /// @notice Makes `deposit` pull only part of `amount`, so the caller is left
    ///         holding the remainder (test mock, permissionless).
    function setSkippedPullBps(uint256 bps) external {
        skippedPullBps = bps;
    }

    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata
    ) external override returns (bytes memory) {
        uint256 cap = capacity;
        if (cap > 0) {
            uint256 bal = IERC20(token).balanceOf(address(this));
            uint256 nextBal = bal + amount;
            if (nextBal >= cap) {
                revert CapacityExceeded(nextBal, cap);
            }
        }
        uint256 pulled = amount - (amount * skippedPullBps) / 10_000;
        lastDepositOwner = owner_;
        lastDepositAmount = pulled;
        IERC20(token).safeTransferFrom(msg.sender, address(this), pulled);
        _deposited[owner_] += pulled;
        emit Deposited(owner_, pulled, _deposited[owner_]);
        return "";
    }

    function deposited(
        address depositor
    ) external view override returns (uint256) {
        return _deposited[depositor];
    }

    /// @notice Send tokens out and reduce tracked deposits for `depositor` (permissionless; test mock).
    function withdraw(address depositor, uint256 amount, address to) external {
        uint256 recorded = _deposited[depositor];
        if (amount > recorded) {
            revert InsufficientDeposited(recorded, amount);
        }
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (amount > bal) {
            revert InsufficientBalance(bal, amount);
        }
        _deposited[depositor] = recorded - amount;
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(depositor, amount, to, _deposited[depositor]);
    }
}
