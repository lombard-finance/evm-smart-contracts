// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IDeFiVault} from "../../interfaces/IDeFiVault.sol";

contract DeFiVaultAdapter is IDeFiProtocolAdapter {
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

    function deposit(
        address,
        uint256,
        bytes calldata
    ) external returns (bytes memory) {
        revert("MorphoProtocolAdapter: deposit not implemented");
    }
}
