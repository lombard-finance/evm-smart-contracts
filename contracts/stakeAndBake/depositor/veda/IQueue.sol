// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * @title An interface over the TellerWithMultiAssetSupport contract.
 * @author Lombard.Finance
 * @notice This contract is part of the Lombard.Finance protocol
 */
interface IQueue {
    struct AtomicRequest {
        uint64 deadline; // deadline to fulfill request
        uint88 atomicPrice; // In terms of want asset decimals
        uint96 offerAmount; // The amount of offer asset the user wants to sell.
        bool inSolve; // Indicates whether this user is currently having their request fulfilled.
    }

    function updateAtomicRequest(
        IERC20 offer,
        IERC20 want,
        AtomicRequest memory userRequest
    ) external;

    function safeUpdateAtomicRequest(
        IERC20 offer,
        IERC20 want,
        AtomicRequest memory userRequest,
        address accountant,
        uint256 discount
    ) external;

    function getUserAtomicRequest(
        address user,
        IERC20 offer,
        IERC20 want
    ) external view returns (AtomicRequest memory);
}
