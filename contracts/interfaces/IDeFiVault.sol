// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IDepositor} from "../stakeAndBake/depositor/IDepositor.sol";

/// @dev Extends `IDepositor` (same `deposit` as `ERC4626VaultWrapper`).
interface IDeFiVault is IDepositor {
    function getDepositedBtcbBalance(
        address depositor
    ) external view returns (uint256);

    function btcb() external view returns (IERC20);
}
