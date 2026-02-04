// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IDeFiVault} from "../../interfaces/IDeFiVault.sol";

contract MorphoProtocolAdapter is IDeFiProtocolAdapter {
    IDeFiVault public immutable defiVault;

    error UnexpectedToken();

    constructor(IDeFiVault defiVault_) {
        defiVault = defiVault_;
    }

    function deposited(
        address token,
        address depositor
    ) external view override returns (uint256) {
        if (address(defiVault.btcb()) != token) {
            revert UnexpectedToken();
        }
        return defiVault.getDepositedBtcbBalance(depositor);
    }
}
