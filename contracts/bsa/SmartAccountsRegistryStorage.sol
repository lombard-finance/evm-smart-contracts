// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBSABascule} from "../bascule/interfaces/IBSABascule.sol";
import {ISarConfig} from "./interfaces/ISarConfig.sol";
import {ISmartAccountsRegistry} from "./interfaces/ISmartAccountsRegistry.sol";

/// @title Smart Accounts Registry
/// @author Lombard.Finance
/// @notice ERC-7201 namespaced storage for `SmartAccountsRegistry`, hoisted to a
/// free struct so linked libraries (`BsaAssets`) can take it as a parameter.
/// @dev Free file-level type: the OZ upgrades plugin synthesizes a state variable,
/// which interfaces disallow. Field order is on-chain layout — do not reorder.
/// The `@custom:storage-location` below is deliberately file-level: per ERC-7201 it
/// is therefore not attributed to a contract namespace, and the layout is instead
/// pinned by `SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION` in `SmartAccountsRegistry`.
/// @custom:storage-location erc7201:lombardfinance.storage.SmartAccountsRegistry
/// @custom:security-contact security@lombard.finance
/// @custom:oz-upgrades-unsafe-allow external-library-linking
struct SmartAccountsRegistryStorage {
    IMailbox mailbox;
    address token;
    mapping(address => ISmartAccountsRegistry.AccountInfo) accountInfo;
    /// @dev Outpoint => bound account + lifecycle status; `Unknown` until bound.
    mapping(bytes32 => ISmartAccountsRegistry.UtxoRef) utxoRefs;
    EnumerableSet.AddressSet defiProtocols;
    bytes32 ledgerChainId;
    mapping(bytes32 => ISmartAccountsRegistry.TweakData) tweakData;
    /// @dev Lock data, per account — its only home; confirmation binds via
    /// `utxoRefs`, never moves the record. See bsa/README.md, "UTXO registration".
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UTXO)) utxoData;
    ISarConfig config;
    IBSABascule bascule;
    address payable treasury;
    uint256 rebalanceThreshold;
    /// @dev The account's own status for an outpoint: `SignaturesPending` →
    /// `CollateralPending` before confirmation, or the terminal `Rejected`.
    /// From confirmation on, `utxoRefs` tracks the lifecycle.
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)) utxoStatusByAccount;
    /// @dev Escrowed fee per depositor pre-registered UTXO, keyed like `utxoData`;
    /// the record is deleted when the fee is credited to the operator or refunded.
    mapping(address => mapping(bytes32 => ISmartAccountsRegistry.UtxoRegistrationFee)) utxoRegistrationFees;
    /// @dev Accrued protocol fees claimable by the Token Operator: registration
    /// escrow of locks that reached `CollateralActive`, plus cooperative-unlock fees.
    uint256 claimableFees;
    /// @dev Wei per UTXO escrowed by `storeLockData`. The three params below get
    /// a slot each: global singletons, packing buys nothing and costs code.
    uint256 utxoRegistrationFee;
    /// @dev Blocks after `storeLockData` during which rejecting forfeits the whole
    /// escrow; refunds apply only from then on. Snapshotted into each escrow
    /// record, so changing this leaves outstanding registrations alone.
    uint256 utxoRegistrationRefundDelay;
    /// @dev Wei refunded per UTXO on rejecting a *completed* registration; the
    /// rest pays the operator. Unsigned ones refund in full. See bsa/README.md.
    uint256 utxoRegistrationRefund;
}
