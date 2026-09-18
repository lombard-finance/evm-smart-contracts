// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IFluidVaultFactory, IFluidVaultResolver} from "../bsa/interfaces/IFluid.sol";

/// @notice Test double wrapping a real FluidVaultResolver: forwards the lookup and
///         raw-storage views but makes `positionByNftId` revert, standing in for the
///         resolver's oracle failing. Lets the fork tests drive the adapter's
///         oracle-free fallback against real vault storage.
contract FluidResolverRevertingMock {
    IFluidVaultResolver public immutable real;

    constructor(IFluidVaultResolver real_) {
        real = real_;
    }

    function FACTORY() external view returns (IFluidVaultFactory) {
        return real.FACTORY();
    }

    function vaultByNftId(uint256 nftId_) external view returns (address) {
        return real.vaultByNftId(nftId_);
    }

    function positionByNftId(
        uint256
    ) external pure returns (IFluidVaultResolver.UserPosition memory) {
        revert("oracle unavailable");
    }

    function getPositionDataRaw(
        address vault_,
        uint256 positionId_
    ) external view returns (uint256) {
        return real.getPositionDataRaw(vault_, positionId_);
    }

    function getTickDataRaw(
        address vault_,
        int256 tick_
    ) external view returns (uint256) {
        return real.getTickDataRaw(vault_, tick_);
    }

    function getVaultVariables2Raw(
        address vault_
    ) external view returns (uint256) {
        return real.getVaultVariables2Raw(vault_);
    }
}
