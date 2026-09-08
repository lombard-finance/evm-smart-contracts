// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IFluidVaultResolver, IFluidVaultFactory, IFluidVaultT1} from "../bsa/interfaces/IFluid.sol";

/// @notice Combined Fluid resolver + factory mock for exercising the base
///         adapter's balance reads without a fork. It is its own `FACTORY()`.
///         The point of interest: `balanceOf` can report an arbitrary count
///         (an account's NFT list is attacker-inflatable), while
///         `tokenOfOwnerByIndex` reverts past `revertAtIndex` — so a read that
///         stays inside the window never touches an out-of-window id, and one
///         that does not reverts. See test/bsa/FluidProtocolAdapter.ts.
contract MockFluidResolverFactory is IFluidVaultResolver, IFluidVaultFactory {
    uint256 public reportedBalance;
    uint256 public revertAtIndex; // 0 = never revert
    uint256[] internal _ids;
    mapping(uint256 => address) internal _vaultOf;
    mapping(uint256 => uint256) internal _supplyOf;
    mapping(uint256 => uint256) internal _borrowOf;

    error IndexOutOfWindow(uint256 index);

    function addPosition(
        uint256 id,
        address vault,
        uint256 supply,
        uint256 borrow
    ) external {
        _ids.push(id);
        _vaultOf[id] = vault;
        _supplyOf[id] = supply;
        _borrowOf[id] = borrow;
    }

    /// @notice Appends `count` ids that belong to no vault, lengthening the
    ///         enumeration without changing the in-vault total — stands in for an
    ///         attacker gifting dust NFTs.
    function addFiller(uint256 count) external {
        for (uint256 i; i < count; ++i) {
            _ids.push(type(uint256).max);
        }
    }

    function setReportedBalance(uint256 balance) external {
        reportedBalance = balance;
    }

    function setRevertAtIndex(uint256 index) external {
        revertAtIndex = index;
    }

    // --- IFluidVaultResolver ---

    function FACTORY() external view returns (IFluidVaultFactory) {
        return IFluidVaultFactory(address(this));
    }

    function getAllVaultsAddresses() external pure returns (address[] memory) {
        return new address[](0);
    }

    function positionsNftIdOfUser(
        address
    ) external view returns (uint256[] memory) {
        return _ids;
    }

    function vaultByNftId(uint256 nftId) external view returns (address) {
        return _vaultOf[nftId];
    }

    function positionByNftId(
        uint256 nftId
    ) external view returns (UserPosition memory p) {
        p.nftId = nftId;
        p.supply = _supplyOf[nftId];
        p.borrow = _borrowOf[nftId];
    }

    // Raw storage views are only reached by the oracle-free fallback, which the
    // always-succeeding positionByNftId above never triggers here.
    function getPositionDataRaw(
        address,
        uint256
    ) external pure returns (uint256) {
        return 0;
    }

    function getTickDataRaw(address, int256) external pure returns (uint256) {
        return 0;
    }

    function getVaultVariables2Raw(address) external pure returns (uint256) {
        return 0;
    }

    // --- IFluidVaultFactory (IERC721Enumerable) ---

    function balanceOf(address) external view returns (uint256) {
        return reportedBalance;
    }

    function tokenOfOwnerByIndex(
        address,
        uint256 index
    ) external view returns (uint256) {
        if (revertAtIndex != 0 && index >= revertAtIndex) {
            revert IndexOutOfWindow(index);
        }
        return _ids[index];
    }

    // --- unused surface (kept minimal to satisfy the interfaces) ---

    function totalSupply() external view returns (uint256) {
        return _ids.length;
    }

    function tokenByIndex(uint256 index) external view returns (uint256) {
        return _ids[index];
    }

    function ownerOf(uint256) external pure returns (address) {
        return address(0);
    }

    function safeTransferFrom(
        address,
        address,
        uint256,
        bytes memory
    ) external {}

    function safeTransferFrom(address, address, uint256) external {}

    function transferFrom(address, address, uint256) external {}

    function approve(address, uint256) external {}

    function setApprovalForAll(address, bool) external {}

    function getApproved(uint256) external pure returns (address) {
        return address(0);
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    function supportsInterface(bytes4) external pure returns (bool) {
        return true;
    }
}

/// @notice Minimal T1 vault: only `constantsView().supplyToken` is read, at
///         adapter construction.
contract MockFluidVaultT1 is IFluidVaultT1 {
    address internal immutable _supplyToken;

    constructor(address supplyToken_) {
        _supplyToken = supplyToken_;
    }

    function constantsView() external view returns (ConstantViews memory c) {
        c.supplyToken = _supplyToken;
    }

    function operate(
        uint256,
        int256,
        int256,
        address
    ) external payable returns (uint256, int256, int256) {
        return (0, 0, 0);
    }
}
