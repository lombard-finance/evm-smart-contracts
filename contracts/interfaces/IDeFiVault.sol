// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IDeFiVault {
    function getDepositedBtcbBalance(
        address depositor
    ) external view returns (uint256);

    function btcb() external view returns (IERC20);

    /**
     * @notice Deposit function interface.
     * @param owner The address of the user who will receive the shares
     * @param depositPayload Optional ABI encoded parameters needed for a deposit call
     * @return Number of shares minted for deposit
     */
    function deposit(
        address owner,
        uint256 depositAmount,
        bytes calldata depositPayload // TODO: consider removing this parameter
    ) external returns (bytes memory);
}
