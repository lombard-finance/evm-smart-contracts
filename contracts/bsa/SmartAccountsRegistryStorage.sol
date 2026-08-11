// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBSABascule} from "../bascule/interfaces/IBSABascule.sol";
import {ISarConfig} from "./interfaces/ISarConfig.sol";
import {ISmartAccountsRegistry} from "./interfaces/ISmartAccountsRegistry.sol";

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
    mapping(address => ISmartAccountsRegistry.AccountInfo) accountInfo;
    /// @dev Per Bitcoin outpoint: the account it is bound to and its lifecycle
    /// status. An entry appears when the Token Operator registers the outpoint in
    /// one step, or when the Ledger confirms a depositor pre-registration; until
    /// then the outpoint is unbound and its status is `Unknown`.
    mapping(bytes32 => ISmartAccountsRegistry.UtxoRef) utxoRefs;
    mapping(address => mapping(bytes32 => bool)) rejectedUtxos;
    EnumerableSet.AddressSet defiProtocols;
    bytes32 ledgerChainId;
    mapping(bytes32 => ISmartAccountsRegistry.TweakData) tweakData;
    /// @dev Lock data, namespaced by destination account. This is the only home
    /// the data ever has: a depositor pre-registration writes it here, and
    /// confirmation binds the outpoint by setting `utxoRefs[utxoId].owner` rather
    /// than moving the record. Two accounts claiming the same outpoint therefore
    /// get two independent records and registering is not a race — the Ledger
    /// decides which of them is real.
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UTXO)) utxos;
    ISarConfig config;
    IBSABascule bascule;
    address payable treasury;
    uint256 rebalanceThreshold;
    /// @dev Status of a depositor pre-registration that the Ledger has not
    /// confirmed yet: `SignaturesPending` until the Token Operator completes it,
    /// then `CollateralPending`. Never holds any later status — from confirmation
    /// on, the lifecycle is tracked by `utxoRefs`.
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)) pendingUtxoStatus;
    /// @dev Escrowed fee per depositor pre-registered UTXO, keyed like `utxos`;
    /// the record is deleted when the fee is credited to the operator or refunded.
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UtxoRegistrationFee)) utxoRegistrationFees;
    /// @dev Escrowed fees whose locks reached `CollateralActive`, claimable by
    /// the Token Operator.
    uint256 claimableUtxoRegistrationFees;
    /// @dev Fee in wei per UTXO paid by a depositor pre-registering lock data via
    /// `storeLockData`. Each of the three parameters below gets its own slot: they
    /// are single global values, so packing them would save storage that costs
    /// nothing to leave empty while adding shift/mask code at every access — and
    /// the getters and setter that access them live in the registry, which is the
    /// contract short of code space.
    uint256 utxoRegistrationFee;
    /// @dev Blocks after `storeLockData` before the depositor may reject the
    /// pre-registration and have its escrow settled. Snapshotted into each escrow
    /// record, so changing this leaves outstanding registrations alone.
    uint256 utxoRegistrationTimeLimit;
    /// @dev Amount in wei refunded per UTXO when the depositor rejects a
    /// pre-registration the Token Operator has already completed, capped by what
    /// that UTXO escrowed. Posting the signatures cost the operator gas, so the
    /// remainder of the escrow is kept and credited to them. A registration still
    /// awaiting signatures cost the operator nothing and is refunded in full.
    uint256 utxoRegistrationRefund;
}
