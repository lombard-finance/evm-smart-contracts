// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IHub, ISpoke} from "../interfaces/IAAVE.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";

contract AAVEv4ProtocolAdapter is IDeFiProtocolAdapter {
    IHub[] public aaveV4Hubs;

    // mapping(address hub => mapping(address asset => uint256 asetId)) internal assetIds;

    constructor(IHub[] memory aaveV4Hubs_) {
        aaveV4Hubs = aaveV4Hubs_;
    }

    function deposited(
        address token,
        address depositor
    ) external view override returns (uint256) {
        uint256 total = 0;
        for (uint256 i = 0; i < aaveV4Hubs.length; i++) {
            total += _depositedInHub(aaveV4Hubs[i], token, depositor);
        }
        return total;
    }

    function _depositedInHub(
        IHub hub,
        address token,
        address depositor
    ) internal view returns (uint256) {
        if (!hub.isUnderlyingListed(token)) {
            return 0;
        }
        uint256 assetId = 0;
        for (; assetId < hub.getAssetCount(); assetId++) {
            IHub.Asset memory asset = hub.getAsset(assetId);
            if (asset.underlying == token) {
                break;
            }
        }
        uint256 result = 0;
        for (uint256 i = 0; i < hub.getSpokeCount(assetId); i++) {
            address spoke = hub.getSpokeAddress(assetId, i);
            if (spoke == address(0)) {
                continue;
            }
            result += _depositedWithSpoke(ISpoke(spoke), assetId, depositor);
        }
        return result;
    }

    function _depositedWithSpoke(
        ISpoke spoke,
        uint256 assetId,
        address depositor
    ) internal view returns (uint256) {
        ISpoke.UserPosition memory position = spoke.getUserPosition(
            assetId,
            depositor
        );
        return
            spoke.getReserve(assetId).hub.previewRemoveByShares(
                assetId,
                position.suppliedShares
            );
    }

    function deposit(
        address,
        uint256,
        bytes calldata
    ) external returns (bytes memory) {
        revert("MorphoProtocolAdapter: deposit not implemented");
    }
}
