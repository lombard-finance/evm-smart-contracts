// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Id, MarketParams} from "@morpho-org/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "@morpho-org/morpho-blue/src/libraries/MarketParamsLib.sol";
import {IDeFiProtocolAdapter} from "../../bsa/interfaces/IDeFiProtocolAdapter.sol";

/// @dev Minimal Morpho Blue stand-in for unit tests (only `position` + `supplyCollateral`).
contract MockMorphoForAdapter {
    using MarketParamsLib for MarketParams;

    error AssetsExceedUint128Max(uint256 assets);

    mapping(bytes32 => mapping(address => uint128)) internal collateral;

    function position(
        Id id,
        address user
    ) external view returns (uint256, uint128, uint128) {
        return (0, 0, collateral[Id.unwrap(id)][user]);
    }

    function supplyCollateral(
        MarketParams memory marketParams,
        uint256 assets,
        address onBehalf,
        bytes memory
    ) external {
        if (assets > type(uint128).max) {
            revert AssetsExceedUint128Max(assets);
        }
        bytes32 id = Id.unwrap(marketParams.id());
        collateral[id][onBehalf] += uint128(assets);
    }
}

/// @dev Returns a fixed token address for `MorphoProtocolAdapter` tests.
contract MockSmartAccountRegistry {
    using SafeERC20 for IERC20;

    address public immutable tokenAddr;

    constructor(address token_) {
        tokenAddr = token_;
    }

    function token() external view returns (address) {
        return tokenAddr;
    }

    /// @dev Pulls `asset` from `msg.sender`, approves `adapter`, calls `deposit` (msg.sender to adapter = this).
    function relayDeposit(
        IERC20 asset,
        IDeFiProtocolAdapter adapter,
        address owner_,
        uint256 amount,
        bytes calldata payload
    ) external {
        asset.safeTransferFrom(msg.sender, address(this), amount);
        asset.forceApprove(address(adapter), amount);
        adapter.deposit(owner_, amount, payload);
    }
}

contract MintableERC20 is ERC20 {
    constructor() ERC20("Test", "TST") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
