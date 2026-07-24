// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBSABascule} from "../bascule/interfaces/IBSABascule.sol";
import {ISarConfig} from "./interfaces/ISarConfig.sol";
import {ISmartAccountRegistry} from "./interfaces/ISmartAccountsRegistry.sol";

/// @title Smart Accounts Registry
/// @author Lombard.Finance
/// @notice ERC-7201 namespaced storage for `SmartAccountsRegistry`, hoisted to a free
/// struct so externally-linked libraries (e.g. `BsaAssets`) can take a single
/// `SmartAccountsRegistryStorage storage $` parameter and access fields via slot offsets.
/// @dev The struct is defined as a free file-level type rather than inside the interface
/// because the OpenZeppelin upgrades plugin synthesizes a state variable for layout
/// verification, which Solidity disallows in interfaces. Field order is part of the
/// on-chain storage layout and MUST NOT change without bumping the namespace string.
/// @custom:storage-location erc7201:lombardfinance.storage.SmartAccountsRegistry
/// @custom:security-contact security@lombard.finance
/// @custom:oz-upgrades-unsafe-allow external-library-linking
struct SmartAccountsRegistryStorage {
    IMailbox mailbox;
    address token;
    mapping(address => ISmartAccountRegistry.AccountInfo) accountInfo;
    mapping(bytes32 => ISmartAccountRegistry.UTXOStatus) utxoStatus;
    mapping(address => mapping(bytes32 => bool)) rejectedUtxos;
    EnumerableSet.AddressSet defiProtocols;
    bytes32 ledgerChainId;
    mapping(bytes32 => ISmartAccountRegistry.TweakData) tweakData;
    mapping(bytes32 => ISmartAccountRegistry.UTXO) utxos;
    ISarConfig config;
    IBSABascule bascule;
    address payable treasury;
    uint256 rebalanceThreshold;
    /// @dev Fee in wei per UTXO paid by a depositor pre-registering lock data
    /// via `storeLockDataBatch`; fields below are appended to preserve the layout.
    uint256 utxoRegistrationFee;
    /// @dev Blocks after `storeLockDataBatch` before the depositor can discard
    /// or reject a pre-registered UTXO (and be refunded the escrowed fee).
    uint256 utxoRegistrationTimeLimit;
    /// @dev Escrowed fee per depositor pre-registered UTXO id; the record is
    /// deleted when the fee is credited to the operator or refunded.
    mapping(bytes32 => ISmartAccountRegistry.UtxoRegistrationFee) utxoRegistrationFees;
    /// @dev Escrowed fees whose locks reached `CollateralActive`, claimable by
    /// the Token Operator.
    uint256 claimableUtxoRegistrationFees;
}
