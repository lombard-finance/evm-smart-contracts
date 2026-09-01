// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IOffchainControlledRegistry} from "../interfaces/IOffchainControlledRegistry.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IDeFiVault} from "../../interfaces/IDeFiVault.sol";

/// @title Offchain adapter
/// @author Lombard.Finance
/// @dev Adapter to check user balance on CEX and similar registries
///      that are trusted to return correct user balanc ewithout on-chain proof
/// @custom:security-contact security@lombard.finance
contract OffchainAdapter is IDeFiProtocolAdapter {
    string public name;
    address public immutable token;
    IOffchainControlledRegistry public immutable registry;

    error NotImplemented();
    error ZeroAddress();
    error InvalidBalanceData();

    constructor(
        ISmartAccountsRegistry smartAccountsRegistry_,
        string memory name_,
        IOffchainControlledRegistry registry_
    ) {
        if (address(smartAccountsRegistry_) == address(0)) {
            revert ZeroAddress();
        }
        if (address(registry_) == address(0)) {
            revert ZeroAddress();
        }
        name = name_;
        token = smartAccountsRegistry_.token();
        registry = registry_;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        IOffchainControlledRegistry.AuthorizationConfig memory config = registry
            .reporterConfig(depositor);
        IOffchainControlledRegistry.AuthorizedReport memory report = registry
            .balanceStatus(depositor);
        // Outside the program: no reporter and no report ever filed.
        if (config.reporter == address(0) && report.reportedTimestamp == 0) {
            return 0;
        }
        if (block.timestamp < report.reportedTimestamp) {
            revert InvalidBalanceData();
        }
        // A revoked reporter's number is no longer trusted: treat it like an
        // expired report — degrade to "unknown", not instant zero. See bsa/README.md.
        if (
            config.reporter == address(0) || block.timestamp > report.validUntil
        ) {
            if (
                report.expectedUpdateTimestamp > block.timestamp ||
                report.expectedUpdateTimestamp == 0
            ) {
                return type(uint256).max;
            }
            return 0;
        }
        return report.reportedBalance;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev This function is not implemented for this type of adapter.
    ///      It is job of defiAddress owner to do manually something with BTC.b minted
    function deposit(
        address,
        uint256,
        bytes calldata /* payload */
    ) external pure override returns (bytes memory) {
        revert NotImplemented();
    }
}
