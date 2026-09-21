// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Id, MarketParams} from "@morpho-org/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "@morpho-org/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SharesMathLib} from "@morpho-org/morpho-blue/src/libraries/SharesMathLib.sol";
import {MorphoStorageLib} from "@morpho-org/morpho-blue/src/libraries/periphery/MorphoStorageLib.sol";
import {IDeFiProtocolAdapter} from "../bsa/interfaces/IDeFiProtocolAdapter.sol";

/// @dev Minimal Morpho Blue stand-in for unit tests: tracks both sides of a
///      position and the market supply totals, with the real share math, so
///      `deposited()` can be exercised on the collateral and the loan side.
contract MockMorphoForAdapter {
    using MarketParamsLib for MarketParams;
    using SharesMathLib for uint256;

    error AssetsExceedUint128Max(uint256 assets);

    struct MockPosition {
        uint256 supplyShares;
        uint128 borrowShares;
        uint128 collateral;
    }

    struct MockMarket {
        uint128 totalSupplyAssets;
        uint128 totalSupplyShares;
        uint128 totalBorrowAssets;
        uint128 totalBorrowShares;
    }

    mapping(bytes32 => mapping(address => MockPosition)) internal positions;
    mapping(bytes32 => MockMarket) internal markets;
    /// @dev Values served by {extSloads}, keyed by the slot Morpho Blue itself
    ///      would use, so `MorphoLib`/`MorphoBalancesLib` reads work unchanged.
    mapping(bytes32 => bytes32) internal slotValues;

    /// @dev Return order mirrors Morpho Blue: supply shares, borrow shares, collateral.
    function position(
        Id id,
        address user
    ) external view returns (uint256, uint128, uint128) {
        MockPosition storage p = positions[Id.unwrap(id)][user];
        return (p.supplyShares, p.borrowShares, p.collateral);
    }

    function market(
        Id id
    )
        external
        view
        returns (uint128, uint128, uint128, uint128, uint128, uint128)
    {
        MockMarket storage m = markets[Id.unwrap(id)];
        return (
            m.totalSupplyAssets,
            m.totalSupplyShares,
            m.totalBorrowAssets,
            m.totalBorrowShares,
            0, // lastUpdate
            0 // fee
        );
    }

    /// @dev Raw slot reads, as Morpho Blue exposes them; backs `MorphoLib.supplyShares`.
    function extSloads(
        bytes32[] calldata slots
    ) external view returns (bytes32[] memory res) {
        res = new bytes32[](slots.length);
        for (uint256 i; i < slots.length; ++i) {
            res[i] = slotValues[slots[i]];
        }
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
        positions[id][onBehalf].collateral += uint128(assets);
    }

    function supply(
        MarketParams memory marketParams,
        uint256 assets,
        uint256,
        address onBehalf,
        bytes memory
    ) external returns (uint256, uint256) {
        if (assets > type(uint128).max) {
            revert AssetsExceedUint128Max(assets);
        }
        bytes32 id = Id.unwrap(marketParams.id());
        MockMarket storage m = markets[id];
        uint256 shares = assets.toSharesDown(
            m.totalSupplyAssets,
            m.totalSupplyShares
        );
        positions[id][onBehalf].supplyShares += shares;
        // Mirror the real position slot so library reads via extSloads see it.
        slotValues[
            MorphoStorageLib.positionSupplySharesSlot(
                marketParams.id(),
                onBehalf
            )
        ] = bytes32(positions[id][onBehalf].supplyShares);
        m.totalSupplyAssets += uint128(assets);
        m.totalSupplyShares += uint128(shares);
        return (assets, shares);
    }

    /// @dev Test hook: gives `user` a borrow-side position, which no supply or
    ///      collateral call can produce here.
    function setBorrowShares(
        MarketParams memory marketParams,
        address user,
        uint128 shares
    ) external {
        bytes32 id = Id.unwrap(marketParams.id());
        positions[id][user].borrowShares = shares;
        markets[id].totalBorrowShares += shares;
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

/// @dev Fixed-price Morpho Blue oracle for fork tests. Morpho only calls
///      `price()`, which a public immutable getter satisfies. `1e36` means one
///      collateral token is worth one loan token when both share decimals.
contract MockMorphoOracle {
    uint256 public immutable price;

    constructor(uint256 price_) {
        price = price_;
    }
}

contract MintableERC20 is ERC20 {
    constructor() ERC20("Test", "TST") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
