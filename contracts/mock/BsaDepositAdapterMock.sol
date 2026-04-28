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

    IERC20 public immutable token;
    string public name;

    address public lastDepositOwner;
    uint256 public lastDepositAmount;

    mapping(address => uint256) private _deposited;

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
        token = token_;
        name = name_;
    }

    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata
    ) external override returns (bytes memory) {
        lastDepositOwner = owner_;
        lastDepositAmount = amount;
        token.safeTransferFrom(msg.sender, address(this), amount);
        _deposited[owner_] += amount;
        emit Deposited(owner_, amount, _deposited[owner_]);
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
        uint256 bal = token.balanceOf(address(this));
        if (amount > bal) {
            revert InsufficientBalance(bal, amount);
        }
        _deposited[depositor] = recorded - amount;
        token.safeTransfer(to, amount);
        emit Withdrawn(depositor, amount, to, _deposited[depositor]);
    }
}
