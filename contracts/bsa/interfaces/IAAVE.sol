// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IPool} from "@aave-dao/aave-v3-origin/src/contracts/interfaces/IPool.sol";
import {IPoolDataProvider} from "@aave-dao/aave-v3-origin/src/contracts/interfaces/IPoolDataProvider.sol";

/// @title IAAVEPool
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface IAAVEPool is IPool {}

/// @title IHub
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface IHub {
    /// @notice Asset position and configuration data.
    /// @dev liquidity The liquidity available to be accessed, expressed in asset units.
    /// @dev realizedFees The amount of fees realized but not yet minted, expressed in asset units.
    /// @dev decimals The number of decimals of the underlying asset.
    /// @dev addedShares The total shares added across all spokes.
    /// @dev swept The outstanding liquidity which has been invested by the reinvestment controller, expressed in asset units.
    /// @dev premiumOffsetRay The total premium offset across all spokes, used to calculate the premium, expressed in asset units and scaled by RAY.
    /// @dev drawnShares The total drawn shares across all spokes.
    /// @dev premiumShares The total premium shares across all spokes.
    /// @dev liquidityFee The protocol fee charged on drawn and premium liquidity growth, expressed in BPS.
    /// @dev drawnIndex The drawn index which monotonically increases according to the drawn rate, expressed in RAY.
    /// @dev drawnRate The rate at which drawn assets grows, expressed in RAY.
    /// @dev lastUpdateTimestamp The timestamp of the last accrual.
    /// @dev underlying The address of the underlying asset.
    /// @dev irStrategy The address of the interest rate strategy.
    /// @dev reinvestmentController The address of the reinvestment controller.
    /// @dev feeReceiver The address of the fee receiver spoke.
    /// @dev deficitRay The amount of outstanding bad debt across all spokes, expressed in asset units and scaled by RAY.
    struct Asset {
        uint120 liquidity;
        uint120 realizedFees;
        uint8 decimals;
        //
        uint120 addedShares;
        uint120 swept;
        //
        int200 premiumOffsetRay;
        //
        uint120 drawnShares;
        uint120 premiumShares;
        uint16 liquidityFee;
        //
        uint120 drawnIndex;
        uint96 drawnRate;
        uint40 lastUpdateTimestamp;
        //
        address underlying;
        //
        address irStrategy;
        //
        address reinvestmentController;
        //
        address feeReceiver;
        //
        uint200 deficitRay;
    }

    /// @notice Returns information regarding the specified asset.
    /// @dev `drawnIndex`, `drawnRate` and `lastUpdateTimestamp` can be outdated due to passage of time.
    /// @param assetId The identifier of the asset.
    /// @return The asset struct.
    function getAsset(uint256 assetId) external view returns (Asset memory);

    /// @notice Returns the number of spokes listed for the specified asset.
    /// @param assetId The identifier of the asset.
    /// @return The number of spokes.
    function getSpokeCount(uint256 assetId) external view returns (uint256);

    /// @notice Returns the address of the spoke for an asset at the given index.
    /// @param assetId The identifier of the asset.
    /// @param index The index of the spoke.
    /// @return The address of the spoke.
    function getSpokeAddress(
        uint256 assetId,
        uint256 index
    ) external view returns (address);

    /// @notice Returns whether the underlying is listed as an asset.
    /// @param underlying The address of the underlying asset.
    /// @return True if the underlying asset is listed.
    function isUnderlyingListed(
        address underlying
    ) external view returns (bool);

    /// @notice Returns the number of listed assets.
    /// @return The number of listed assets.
    function getAssetCount() external view returns (uint256);

    /// @notice Converts the specified amount of shares to assets amount removed upon a `remove` action.
    /// @dev Rounds down to the nearest assets amount.
    /// @param assetId The identifier of the asset.
    /// @param shares The amount of shares to convert to assets amount.
    /// @return The amount of assets converted from shares amount.
    function previewRemoveByShares(
        uint256 assetId,
        uint256 shares
    ) external view returns (uint256);
}

type ReserveFlags is uint8;

/// @title ISpoke
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface ISpoke {
    /// @notice Reserve level data.
    /// @dev underlying The address of the underlying asset.
    /// @dev hub The address of the associated Hub.
    /// @dev assetId The identifier of the asset in the Hub.
    /// @dev decimals The number of decimals of the underlying asset.
    /// @dev dynamicConfigKey The key of the last reserve dynamic config.
    /// @dev collateralRisk The risk associated with a collateral asset, expressed in BPS.
    /// @dev flags The packed boolean flags of the reserve (a wrapped uint8).
    struct Reserve {
        address underlying;
        //
        IHub hub;
        uint16 assetId;
        uint8 decimals;
        uint24 dynamicConfigKey;
        uint24 collateralRisk;
        ReserveFlags flags;
    }

    /// @notice User position data per reserve.
    /// @dev drawnShares The drawn shares of the user position.
    /// @dev premiumShares The premium shares of the user position.
    /// @dev premiumOffsetRay The premium offset of the user position, used to calculate the premium, expressed in asset units and scaled by RAY.
    /// @dev suppliedShares The supplied shares of the user position.
    /// @dev dynamicConfigKey The key of the user position dynamic config.
    struct UserPosition {
        uint120 drawnShares;
        uint120 premiumShares;
        //
        int200 premiumOffsetRay;
        //
        uint120 suppliedShares;
        uint24 dynamicConfigKey;
    }

    /// @notice Returns the reserve struct data in storage.
    /// @dev It reverts if the reserve associated with the given reserve identifier is not listed.
    /// @param reserveId The identifier of the reserve.
    /// @return The reserve struct.
    function getReserve(
        uint256 reserveId
    ) external view returns (Reserve memory);

    /// @notice Returns the user position struct in storage.
    /// @dev It reverts if the reserve associated with the given reserve identifier is not listed.
    /// @param reserveId The identifier of the reserve.
    /// @param user The address of the user.
    /// @return The user position struct.
    function getUserPosition(
        uint256 reserveId,
        address user
    ) external view returns (UserPosition memory);

    /// @notice Returns the amount of assets supplied by a specific user for a given reserve.
    /// @dev It reverts if the reserve associated with the given reserve identifier is not listed.
    /// @param reserveId The identifier of the reserve.
    /// @param user The address of the user.
    /// @return The amount of assets supplied by the user.
    function getUserSuppliedAssets(
        uint256 reserveId,
        address user
    ) external view returns (uint256);

    /// @notice Supplies an amount of underlying asset of the specified reserve.
    /// @dev It reverts if the reserve associated with the given reserve identifier is not listed.
    /// @dev The Spoke pulls the underlying asset from the caller, so prior token approval is required.
    /// @dev Caller must be `onBehalfOf` or an authorized position manager for `onBehalfOf`.
    /// @param reserveId The reserve identifier.
    /// @param amount The amount of asset to supply.
    /// @param onBehalfOf The owner of the position to add supply shares to.
    /// @return The amount of shares supplied.
    /// @return The amount of assets supplied.
    function supply(
        uint256 reserveId,
        uint256 amount,
        address onBehalfOf
    ) external returns (uint256, uint256);

    /// @notice Allows an approved caller (admin) to toggle the active status of position manager.
    /// @param positionManager The address of the position manager.
    /// @param active True if positionManager is to be set as active.
    function updatePositionManager(
        address positionManager,
        bool active
    ) external;

    /// @notice Enables a user to grant or revoke approval for a position manager.
    /// @dev Allows approving inactive position managers.
    /// @param positionManager The address of the position manager.
    /// @param approve True to approve the position manager, false to revoke approval.
    function setUserPositionManager(
        address positionManager,
        bool approve
    ) external;

    /// @notice Returns whether positionManager is active and approved by user.
    /// @param user The address of the user.
    /// @param positionManager The address of the position manager.
    /// @return True if positionManager is active and approved by user.
    function isPositionManager(
        address user,
        address positionManager
    ) external view returns (bool);

    function getReserveCount() external view returns (uint256);
}

/// @title ISpokeConfig
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface ISpokeConfig {
    /// @notice Updates the active flag of a spoke's position manager.
    /// @param spoke The address of the Spoke.
    /// @param positionManager The address of the position manager.
    /// @param active The new active flag.
    function updatePositionManager(
        address spoke,
        address positionManager,
        bool active
    ) external;

    /**
     * @dev Returns the current authority.
     */
    function authority() external view returns (address);

    /**
     * @dev Transfers control to a new authority. The caller must be the current authority.
     */
    function setAuthority(address) external;
}
