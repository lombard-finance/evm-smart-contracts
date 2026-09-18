// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../../gmp/libs/GMPUtils.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {SmartAccountsRegistryStorage} from "../SmartAccountsRegistryStorage.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IBaseLBTC} from "../../LBTC/interfaces/IBaseLBTC.sol";
import {IBSABascule} from "../../bascule/interfaces/IBSABascule.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {BytesArrays} from "./Arrays.sol";
import {Assets} from "../../LBTC/libraries/Assets.sol";

/// @title BsaAssets
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
library BsaAssets {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;
    /// @dev Error thrown when payload length is too big
    error BsaAssets_InvalidPayloadSize(uint256 expected, uint256 actual);

    error BsaAssets_ZeroAmount();
    error BsaAssets_ZeroAddress();
    error BsaAssets_ZeroTxId();
    error BsaAssets_InvalidSelector(bytes4 expected, bytes4 actual);

    /// @dev `recipient` is the destination account the Ledger resolved from the
    /// tweak that received the deposit. It — not any on-chain registration — is
    /// what decides who the LBTC is minted to. The Ledger sends it as a bytes32 so
    /// the message shape also fits non-EVM destinations; {decodeLockConfirmedMsg}
    /// narrows it to an address, which reverts unless the upper 12 bytes are zero.
    struct LockConfirmedMsg {
        bytes32 txId;
        uint256 value;
        uint32 vout;
        address recipient;
    }

    // bytes4(keccak256("LockConfirmed(bytes32,uint32,uint256,bytes32)"))
    //                                  txid    vout  amount  recipient
    bytes4 internal constant LOCK_CONFIRMED_MSG_SELECTOR = 0x48df208b;
    // bytes4(keccak256("LockDiscarded(bytes32,uint32,uint256,uint8)"))
    //                                   txid   vout  amount  status
    bytes4 internal constant LOCK_DISCARDED_MSG_SELECTOR = 0x1a0d0068;

    /// @dev A constant representing the number of bytes for a slot of information in a payload.
    uint256 internal constant ABI_SLOT_SIZE = 32;
    uint256 internal constant LOCK_CONFIRMED_MSG_LENGTH = 4 + 4 * ABI_SLOT_SIZE;

    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    function decodeLockConfirmedMsg(
        bytes memory rawPayload
    ) public pure returns (LockConfirmedMsg memory lockConfirmedMsg) {
        if (rawPayload.length != LOCK_CONFIRMED_MSG_LENGTH) {
            revert BsaAssets_InvalidPayloadSize(
                LOCK_CONFIRMED_MSG_LENGTH,
                rawPayload.length
            );
        }
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != LOCK_CONFIRMED_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                LOCK_CONFIRMED_MSG_SELECTOR,
                selector
            );
        }
        bytes32 rawRecipient;
        (
            lockConfirmedMsg.txId,
            lockConfirmedMsg.vout,
            lockConfirmedMsg.value,
            rawRecipient
        ) = abi.decode(rawPayloadShifted, (bytes32, uint32, uint256, bytes32));
        // Carried as bytes32 so the same message shape can address non-EVM
        // chains; on this one it must fit an address, and anything wider is
        // refused rather than truncated.
        lockConfirmedMsg.recipient = GMPUtils.bytes32ToAddress(rawRecipient);
        if (lockConfirmedMsg.recipient == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
    }

    function encodeLockDiscarded(
        bytes32 txId,
        uint32 vout,
        uint256 value,
        uint8 status
    ) public pure returns (bytes memory) {
        if (txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        return
            abi.encodeWithSelector(
                LOCK_DISCARDED_MSG_SELECTOR,
                txId,
                vout,
                value,
                status
            );
    }

    /// @dev Registers (or checks) the tweak data shared by every UTXO of a lock
    /// set and returns its key. Common first step of both the single-step and
    /// the depositor-paid registration flows.
    function _checkAndStoreTweakData(
        SmartAccountsRegistryStorage storage $,
        address defiAddress,
        bytes memory tweak,
        bytes memory unlockAddressScript
    ) private returns (bytes32 tweakKey) {
        tweakKey = keccak256(abi.encodePacked($.token, defiAddress, tweak));
        // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
        // skip re-hashing the mapping slot.
        ISmartAccountsRegistry.TweakData storage td = $.tweakData[tweakKey];
        if (td.unlockAddressScript.length == 0) {
            td.unlockAddressScript = unlockAddressScript;
        } else if (
            !BytesArrays.Same(td.unlockAddressScript, unlockAddressScript)
        ) {
            revert ISmartAccountsRegistry.WrongUnlockScriptAddress();
        }

        if (td.tweak.length == 0) {
            td.tweak = tweak;
        }
    }

    /// @dev Id of a Bitcoin outpoint. Kept `private` so it stays inside the linked
    /// library rather than being copied into the registry, which has its own
    /// `_utxoIdentifier`.
    function _utxoId(bytes32 txId, uint32 vout) private pure returns (bytes32) {
        return keccak256(abi.encode(txId, vout));
    }

    /// @dev What stands in the way of {storeLockData} accepting a utxo for an
    /// account, or `None` if nothing does. The single source of truth for that
    /// question, so the registry's `canStoreLockData` cannot drift from what the
    /// write path enforces. Named after the errors they map onto.
    enum StoreLockDataBlocker {
        None,
        UtxoAlreadyUsed,
        UtxoRejected
    }

    /// @dev `UtxoAlreadyUsed` covers both an outpoint already bound to somebody and
    /// a pre-registration this account already holds; the caller maps blockers onto
    /// errors. Public so the registry's `canStoreLockData` is a thin stub rather than
    /// a second copy of these reads.
    function getStoreLockDataBlocker(
        SmartAccountsRegistryStorage storage $,
        address account,
        bytes32 utxoId
    ) public view returns (StoreLockDataBlocker) {
        if (
            $.utxoRefs[utxoId].status !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            return StoreLockDataBlocker.UtxoAlreadyUsed;
        }
        // Refusing a deposit is final, so there is no point escrowing another fee
        // for it: a mint could only ever take the rejected path. The depositor's
        // remedy after rejecting is on the Bitcoin side, not here.
        if (
            $.utxoStatusByAccount[account][utxoId] ==
            ISmartAccountsRegistry.UTXOStatus.Rejected
        ) {
            return StoreLockDataBlocker.UtxoRejected;
        }
        if (
            $.utxoStatusByAccount[account][utxoId] !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            return StoreLockDataBlocker.UtxoAlreadyUsed;
        }
        return StoreLockDataBlocker.None;
    }

    /// @dev Stores a not-yet-known UTXO under `account` and returns its id. The
    /// status is left untouched: each caller sets its own.
    /// Refuses exactly what {storeLockData} refuses, through the same checker, so
    /// {getStoreLockDataBlocker} — and the registry's `canStoreLockData` — predicts
    /// both registration paths. In particular an existing pre-registration by this
    /// account is not overwritten: that record lives at the very same key, and
    /// {completeLockData} is the tool for it.
    function _checkAndStoreUtxo(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXO memory utxo
    ) private returns (bytes32 utxoId) {
        if (utxo.value == 0) {
            revert BsaAssets_ZeroAmount();
        }
        utxoId = _utxoId(utxo.txId, utxo.vout);
        StoreLockDataBlocker blocker = getStoreLockDataBlocker(
            $,
            account,
            utxoId
        );
        if (blocker == StoreLockDataBlocker.UtxoRejected) {
            revert ISmartAccountsRegistry.UTXORejected();
        }
        if (blocker != StoreLockDataBlocker.None) {
            revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
        }
        $.utxoData[account][utxoId] = utxo;
    }

    /// @notice Single-step (operator) registration of a set of UTXOs for one
    /// `defiAddress`: {storeLockData} and {completeLockData} in one call. A single
    /// UTXO is a one-element set.
    /// @dev Every UTXO is stored with its signatures and set `CollateralPending`
    /// per-account, but the outpoint is left UNBOUND — only the Ledger's
    /// confirmation binds it. No fee is escrowed. See bsa/README.md.
    function verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        ISmartAccountsRegistry.LockPendingSet memory lockSet
    ) external {
        // `utxoRefs[utxoId].owner == address(0)` is what marks an outpoint as
        // unbound, so a record must never be filed under the zero address.
        // The depositor-paid path cannot hit this: there the account is the caller.
        if (lockSet.defiAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        if (lockSet.txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        bytes32 tweakKey = _checkAndStoreTweakData(
            $,
            lockSet.defiAddress,
            lockSet.tweak,
            lockSet.unlockAddressScript
        );
        // Registers `CollateralPending` per-account; the outpoint is left UNBOUND
        // (`utxoRefs` untouched) — only the Ledger's confirmation binds it, from
        // the tweak-derived recipient. See bsa/README.md, "UTXO registration".
        mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)
            storage accountStatus = $.utxoStatusByAccount[lockSet.defiAddress];

        for (uint256 i; i < lockSet.elements.length; i++) {
            ISmartAccountsRegistry.LockPendingElement memory element = lockSet
                .elements[i];
            bytes32 utxoId = _checkAndStoreUtxo(
                $,
                lockSet.defiAddress,
                ISmartAccountsRegistry.UTXO(
                    element.value,
                    lockSet.txId,
                    element.vout,
                    uint64(block.timestamp),
                    lockSet.defiAdapterAddress,
                    tweakKey,
                    element.unlockingChallengeResolutionSig,
                    element.rebalanceChallengeResolutionSig,
                    element.operatorUnlockSig
                )
            );
            accountStatus[utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .CollateralPending;
            emit ISmartAccountsRegistry.LockPending(
                lockSet.defiAddress,
                lockSet.txId,
                element.vout,
                element.value,
                lockSet.defiAdapterAddress
            );
        }
    }

    /// @notice Depositor half of the two-step flow: stores lock data minus the
    /// operator signatures (`SignaturesPending`, not mintable) and escrows the fee.
    /// @dev Permissionless; records go under the caller and the outpoint stays
    /// unbound — claiming grants nothing. See bsa/README.md, "UTXO registration".
    function storeLockData(
        SmartAccountsRegistryStorage storage $,
        ISmartAccountsRegistry.DepositorLockPendingSet memory lockSet
    ) external {
        if (lockSet.txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        bytes32 tweakKey = _checkAndStoreTweakData(
            $,
            lockSet.defiAddress,
            lockSet.tweak,
            lockSet.unlockAddressScript
        );

        mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)
            storage accountStatus = $.utxoStatusByAccount[lockSet.defiAddress];
        bytes32[2] memory emptySig;
        // Fee and refund are bounded to uint96 by `changeUtxoRegistrationParams`.
        uint96 feePerUtxo = uint96($.utxoRegistrationFee);
        uint96 refundPerUtxo = uint96($.utxoRegistrationRefund);
        // Checked cast: the setter bounds the time limit short, but a truncated
        // deadline would strand or unlock the escrow, so never rely on it silently.
        uint64 refundableAfterBlock = SafeCast.toUint64(
            block.number + $.utxoRegistrationRefundDelay
        );
        for (uint256 i; i < lockSet.elements.length; i++) {
            ISmartAccountsRegistry.DepositorLockPendingElement
                memory element = lockSet.elements[i];
            // Refuses used and rejected outpoints alike, so no fee is ever
            // escrowed for a registration that could not be minted.
            bytes32 utxoId = _checkAndStoreUtxo(
                $,
                lockSet.defiAddress,
                ISmartAccountsRegistry.UTXO(
                    element.value,
                    lockSet.txId,
                    element.vout,
                    uint64(block.timestamp),
                    lockSet.defiAdapterAddress,
                    tweakKey,
                    emptySig,
                    emptySig,
                    emptySig
                )
            );
            accountStatus[utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .SignaturesPending;
            // Snapshot fee, refund and reject-from block, so later param changes
            // leave outstanding escrows alone.
            $.utxoRegistrationFees[lockSet.defiAddress][
                utxoId
            ] = ISmartAccountsRegistry.UtxoRegistrationFee(
                feePerUtxo,
                refundPerUtxo,
                refundableAfterBlock
            );

            emit ISmartAccountsRegistry.LockDataStored(
                lockSet.defiAddress,
                lockSet.txId,
                element.vout,
                element.value,
                lockSet.defiAdapterAddress
            );
        }
    }

    /// @notice Operator half of the two-step flow: attaches the three signatures
    /// and marks the pre-registrations `CollateralPending`.
    /// @dev The outpoint stays unbound — completing a bogus registration cannot
    /// misdirect a mint.
    function completeLockData(
        SmartAccountsRegistryStorage storage $,
        ISmartAccountsRegistry.LockCompletionSet memory completionSet
    ) external {
        mapping(bytes32 => ISmartAccountsRegistry.UTXO) storage accountUtxos = $
            .utxoData[completionSet.defiAddress];
        mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)
            storage accountStatus = $.utxoStatusByAccount[
                completionSet.defiAddress
            ];
        for (uint256 i; i < completionSet.elements.length; i++) {
            ISmartAccountsRegistry.LockCompletionElement
                memory element = completionSet.elements[i];
            bytes32 utxoId = _utxoId(completionSet.txId, element.vout);
            // An outpoint bound elsewhere can never be minted from a stored reg;
            // completing it only strands the caller's escrow. See bsa/README.md.
            if (
                $.utxoRefs[utxoId].status !=
                ISmartAccountsRegistry.UTXOStatus.Unknown
            ) {
                revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
            }
            if (
                accountStatus[utxoId] !=
                ISmartAccountsRegistry.UTXOStatus.SignaturesPending
            ) {
                revert ISmartAccountsRegistry.WrongUtxoStatus();
            }

            ISmartAccountsRegistry.UTXO storage utxo = accountUtxos[utxoId];
            utxo.operatorUnlockSig = element.operatorUnlockSig;
            utxo.unlockingChallengeResolutionSig = element
                .unlockingChallengeResolutionSig;
            utxo.rebalanceChallengeResolutionSig = element
                .rebalanceChallengeResolutionSig;
            accountStatus[utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .CollateralPending;

            emit ISmartAccountsRegistry.LockPending(
                completionSet.defiAddress,
                completionSet.txId,
                element.vout,
                utxo.value,
                utxo.defiAdapterAddress
            );
        }
    }

    /// @dev Settles the escrow for {reject}; returns what is owed to `account`.
    /// Before `refundableAfterBlock` the whole escrow is forfeited to the operator;
    /// from then on, signed registrations refund only `utxoRegistrationRefund`,
    /// unsigned in full. See bsa/README.md, "Rejection".
    function _settleRegistrationEscrow(
        SmartAccountsRegistryStorage storage $,
        address account,
        bytes32 utxoId,
        bytes32 txId,
        uint32 vout
    ) private returns (uint256 refund) {
        ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
            .utxoRegistrationFees[account][utxoId];
        if (feeRecord.refundableAfterBlock == 0) {
            return 0;
        }
        delete $.utxoRegistrationFees[account][utxoId];
        if (feeRecord.amount == 0) {
            return 0;
        }

        refund = feeRecord.amount;
        if (block.number < feeRecord.refundableAfterBlock) {
            refund = 0;
        } else {
            if (
                $.utxoStatusByAccount[account][utxoId] ==
                ISmartAccountsRegistry.UTXOStatus.CollateralPending
            ) {
                // A completed registration refunds only the snapshotted refund; the
                // rest pays the operator's signing gas. Snapshotted at payment, so a
                // later param change cannot reprice an outstanding escrow.
                if (feeRecord.refund < refund) {
                    refund = feeRecord.refund;
                }
            }
        }
        uint256 retained = feeRecord.amount - refund;
        if (retained > 0) {
            $.claimableFees += retained;
        }
        emit ISmartAccountsRegistry.UtxoRegistrationFeeSettled(
            account,
            txId,
            vout,
            refund,
            retained
        );
    }

    /// @notice Permanently rejects the UTXOs for `account`; a later LockConfirmed
    /// refuses the mint and reports it. Returns the refund owed.
    /// @dev Final — nothing clears the flag. See bsa/README.md, "Rejection".
    function reject(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXOshort[] memory utxos
    ) external returns (uint256 refund) {
        for (uint256 i = 0; i < utxos.length; ) {
            bytes32 utxoId = _utxoId(utxos[i].txId, utxos[i].vout);
            // Rejection is only meaningful before the UTXO becomes collateral —
            // unless the caller holds an unsigned pre-registration here, whose
            // escrow is theirs to reclaim from the point refundableAfterBlock on, 
            // the operator having spent nothing on it. A signed one stranded the 
            // same way is the operator's instead,
            // via {releaseStrandedRegistrationFees}.
            if (
                $.utxoStatusByAccount[account][utxoId] ==
                ISmartAccountsRegistry.UTXOStatus.Rejected
            ) {
                revert ISmartAccountsRegistry.UTXORejected();
            }
            if (
                $.utxoStatusByAccount[account][utxoId] !=
                ISmartAccountsRegistry.UTXOStatus.SignaturesPending &&
                $.utxoRefs[utxoId].status >
                ISmartAccountsRegistry.UTXOStatus.CollateralPending
            ) {
                revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
            }
            refund += _settleRegistrationEscrow(
                $,
                account,
                utxoId,
                utxos[i].txId,
                utxos[i].vout
            );
            // Keep the record (its signatures live nowhere else, read by the
            // arbitration path); set status to Rejected. See bsa/README.md.
            $.utxoStatusByAccount[account][utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .Rejected;
            emit ISmartAccountsRegistry.LockRejected(
                account,
                utxos[i].txId,
                utxos[i].vout
            );
            unchecked {
                i++;
            }
        }
    }

    /// @notice Releases to the operator the escrow of registrations killed by the
    /// Ledger confirming the outpoint to a different account.
    /// @dev Unsigned ones stay the depositor's. See bsa/README.md, "Fee escrow".
    function releaseStrandedRegistrationFees(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXOshort[] memory utxos
    ) external {
        for (uint256 i; i < utxos.length; i++) {
            bytes32 utxoId = _utxoId(utxos[i].txId, utxos[i].vout);
            ISmartAccountsRegistry.UtxoRef memory ref = $.utxoRefs[utxoId];
            // Only a Ledger confirmation proves the outpoint is somebody else's.
            // `CollateralPending` is the operator's own claim, naming an account
            // they choose, so trusting it would let them take this escrow.
            if (
                ref.status <=
                ISmartAccountsRegistry.UTXOStatus.CollateralPending ||
                ref.owner == account
            ) {
                revert ISmartAccountsRegistry.UtxoNotStranded();
            }
            // Check if the operator actually did the work this escrow pays for.
            if (
                $.utxoStatusByAccount[account][utxoId] !=
                ISmartAccountsRegistry.UTXOStatus.CollateralPending
            ) {
                revert ISmartAccountsRegistry.WrongUtxoStatus();
            }

            ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
                .utxoRegistrationFees[account][utxoId];
            delete $.utxoRegistrationFees[account][utxoId];
            delete $.utxoData[account][utxoId];
            delete $.utxoStatusByAccount[account][utxoId];

            if (feeRecord.amount > 0) {
                $.claimableFees += feeRecord.amount;
            }
            emit ISmartAccountsRegistry.StrandedRegistrationFeeReleased(
                account,
                utxos[i].txId,
                utxos[i].vout,
                feeRecord.amount
            );
        }
    }

    /// @notice Search-and-sort half of the UTXOshort-based unlock, lifted here to
    /// keep the registry under the bytecode size limit. Resolves each UTXO to its
    /// index in the account's list and returns the indexes sorted ascending, as
    /// required by the index-based unlock.
    function findAndSortUtxoIndexes(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXOshort[] memory utxos
    ) external view returns (uint256[] memory utxoIndexes) {
        utxoIndexes = new uint256[](utxos.length);
        bytes32[] storage utxoIds = $.accountInfo[account].utxoIds;
        bool found;
        for (uint256 i; i < utxos.length; i++) {
            found = false;
            bytes32 utxoId = keccak256(
                abi.encode(utxos[i].txId, utxos[i].vout)
            );
            for (uint256 j; j < utxoIds.length; j++) {
                if (utxoIds[j] == utxoId) {
                    utxoIndexes[i] = j;
                    found = true;
                    break;
                }
            }
            if (!found) {
                revert ISmartAccountsRegistry.UTXOUnknown(
                    utxos[i].txId,
                    utxos[i].vout
                );
            }
        }
        // Insertion sort ascending — smaller bytecode than Arrays.sort, fine for
        // typical unlock batch sizes.
        for (uint256 i = 1; i < utxoIndexes.length; i++) {
            uint256 v = utxoIndexes[i];
            uint256 j = i;
            while (j > 0 && utxoIndexes[j - 1] > v) {
                utxoIndexes[j] = utxoIndexes[j - 1];
                unchecked {
                    j--;
                }
            }
            utxoIndexes[j] = v;
        }
    }

    /// @notice Body of SmartAccountsRegistry._setPreferredRebalanceOrder, lifted
    /// here to keep the registry under the bytecode size limit. Moves the given
    /// UTXOs to the tail of the account's list (rebalance consumes from the end),
    /// first listed first to be rebalanced.
    function setPreferredRebalanceOrder(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXOshort[] memory utxos
    ) external {
        bool found;
        bytes32[] storage utxoIds = $.accountInfo[account].utxoIds;
        if (utxos.length > utxoIds.length) {
            revert ISmartAccountsRegistry.UnexpectedUtxoList();
        }
        for (uint256 i; i < utxos.length; i++) {
            found = false;
            bytes32 utxoId = keccak256(
                abi.encode(utxos[i].txId, utxos[i].vout)
            );
            uint256 targetPosition = utxoIds.length - 1 - i;
            for (uint256 j = targetPosition; j < type(uint256).max; ) {
                if (utxoIds[j] == utxoId) {
                    if (j < targetPosition) {
                        utxoIds[j] = utxoIds[targetPosition];
                        utxoIds[targetPosition] = utxoId;
                    }
                    found = true;
                    break;
                }
                unchecked {
                    j--;
                }
            }
            if (!found) {
                revert ISmartAccountsRegistry.UTXOUnknown(
                    utxos[i].txId,
                    utxos[i].vout
                );
            }
        }
    }

    /// @dev Takes over a *completed* pre-registration (reverts on
    /// `SignaturesPending` — the message is redelivered later) and credits the
    /// escrow to the operator, mint or reject alike. See bsa/README.md, "Minting".
    function _takePendingUtxo(
        SmartAccountsRegistryStorage storage $,
        bytes32 utxoId,
        address account
    ) private {
        if (
            $.utxoStatusByAccount[account][utxoId] !=
            ISmartAccountsRegistry.UTXOStatus.CollateralPending
        ) {
            revert ISmartAccountsRegistry.WrongUtxoStatus();
        }
        delete $.utxoStatusByAccount[account][utxoId];

        ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
            .utxoRegistrationFees[account][utxoId];
        if (feeRecord.refundableAfterBlock != 0) {
            delete $.utxoRegistrationFees[account][utxoId];
            if (feeRecord.amount > 0) {
                $.claimableFees += feeRecord.amount;
            }
        }
    }

    /// @notice Body of SmartAccountsRegistry._verifyAndMint, lifted here for
    /// contract size. Events emitted via DELEGATECALL look like the registry's.
    function verifyAndMint(
        SmartAccountsRegistryStorage storage $,
        LockConfirmedMsg memory lockMsg,
        uint256 msgNonce
    ) external {
        bytes32 utxoId = _utxoId(lockMsg.txId, lockMsg.vout);
        // Must be unbound; the account comes from the message (tweak-derived),
        // never operator state. See bsa/README.md, "Minting".
        if (
            $.utxoRefs[utxoId].status !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            revert ISmartAccountsRegistry.WrongUtxoStatus();
        }
        address account = lockMsg.recipient;
        bool rejected = $.utxoStatusByAccount[account][utxoId] ==
            ISmartAccountsRegistry.UTXOStatus.Rejected;
        // A rejected outpoint may have no record left; report from the message
        // alone rather than reverting for want of one.
        if (!rejected) {
            _takePendingUtxo($, utxoId, account);
        }
        ISmartAccountsRegistry.UTXO storage utxo = $.utxoData[account][utxoId];
        // A stored value disagreeing with the Ledger is refused, terminally.
        if (!rejected && utxo.value != lockMsg.value) {
            $.utxoStatusByAccount[account][utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .Rejected;
            rejected = true;
            // A value mismatch rejects the lock; emit the same event {reject} emits.
            emit ISmartAccountsRegistry.LockRejected(
                account,
                lockMsg.txId,
                lockMsg.vout
            );
        }

        if (rejected) {
            // `utxoStatusByAccount` reads `Rejected` on both paths: {reject} set it, or
            // the value-mismatch branch above did, after {_takePendingUtxo} cleared it.
            bytes memory rejPayload = encodeLockDiscarded(
                lockMsg.txId,
                lockMsg.vout,
                lockMsg.value,
                uint8(ISmartAccountsRegistry.LockDiscardedAction.Rejected)
            );
            $.mailbox.send(
                $.ledgerChainId,
                Assets.ASSETS_MODULE_ADDRESS,
                LEDGER_CALLER,
                rejPayload
            );
            $.utxoRefs[utxoId] = ISmartAccountsRegistry.UtxoRef(
                account,
                ISmartAccountsRegistry.UTXOStatus.Rejected
            );
            emit ISmartAccountsRegistry.MintRejected(
                account,
                lockMsg.txId,
                lockMsg.vout
            );
            return;
        }

        uint256 amount = utxo.value;

        // Bascule drawbridge: must match a reported mint (registry needs MINT_VALIDATOR_ROLE).
        // utxo.txId/vout match lockMsg.txId/vout by construction (the utxoId is keccak of
        // those values), so use the cheaper memory reads.
        if ($.bascule != IBSABascule(address(0))) {
            $.bascule.validateMint(
                IBSABascule.Message({
                    nonce: msgNonce,
                    recipient: account,
                    toToken: $.token,
                    amount: amount,
                    txId: lockMsg.txId,
                    vout: lockMsg.vout
                })
            );
        }

        ISmartAccountsRegistry.AccountInfo storage info = $.accountInfo[
            account
        ];
        info.utxoIds.push(utxoId);
        $.utxoRefs[utxoId] = ISmartAccountsRegistry.UtxoRef(
            account,
            ISmartAccountsRegistry.UTXOStatus.CollateralActive
        );
        info.expectedBalance += amount;

        // Mint LBTC; if a whitelisted defi adapter is set, mint to the registry and forward
        // via the adapter, falling back to a direct transfer on adapter revert.
        address adapter = utxo.defiAdapterAddress;
        address token = $.token;
        if (adapter != address(0) && $.defiProtocols.contains(adapter)) {
            uint256 balanceBefore = IERC20(token).balanceOf(address(this));
            IBaseLBTC(token).mint(address(this), amount);
            try
                IDeFiProtocolAdapter(adapter).deposit(account, amount, "")
            returns (bytes memory depositResult) {
                uint256 balanceAfter = IERC20(token).balanceOf(address(this));
                if (balanceBefore < balanceAfter) {
                    IERC20(token).safeTransfer(
                        account,
                        balanceAfter - balanceBefore
                    );
                }
                emit ISmartAccountsRegistry.LockActivatedDeposited(
                    account,
                    adapter,
                    amount,
                    depositResult
                );
            } catch (bytes memory revertData) {
                IERC20(token).safeTransfer(account, amount);
                emit ISmartAccountsRegistry.LockActivatedDepositSkipped(
                    account,
                    adapter,
                    amount,
                    revertData
                );
            }
        } else {
            IBaseLBTC(token).mint(account, amount);
            if (adapter != address(0)) {
                emit ISmartAccountsRegistry.LockActivatedDepositSkipped(
                    account,
                    adapter,
                    amount,
                    hex"01"
                );
            }
        }

        emit ISmartAccountsRegistry.LockActivated(
            account,
            lockMsg.txId,
            lockMsg.vout,
            amount
        );
    }

    /// @dev Resolves a utxo to the account holding its lock data and its status.
    function _resolveUtxo(
        SmartAccountsRegistryStorage storage $,
        address account_,
        bytes32 utxoId
    )
        private
        view
        returns (address account, ISmartAccountsRegistry.UTXOStatus status)
    {
        ISmartAccountsRegistry.UtxoRef memory ref = $.utxoRefs[utxoId];
        if (account_ == address(0) || ref.owner == account_) {
            return (ref.owner, ref.status);
        }
        status = $.utxoStatusByAccount[account_][utxoId];
        if (status != ISmartAccountsRegistry.UTXOStatus.Unknown) {
            return (account_, status);
        }
        return (address(0), ISmartAccountsRegistry.UTXOStatus.Unknown);
    }

    /// @dev Decorates a stored UTXO with its status and the fee at its timestamp.
    function _extendUtxo(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXO storage utxo,
        ISmartAccountsRegistry.UTXOStatus status
    ) private view returns (ISmartAccountsRegistry.UTXOExtended memory) {
        return
            ISmartAccountsRegistry.UTXOExtended(
                utxo,
                $.config.getFee(utxo.timestamp).fee,
                status,
                account
            );
    }

    /// @notice UTXO getters, kept in the library so the registry stays under the
    /// 24,576-byte contract size limit. Registry-side wrappers are thin stubs.
    function getUTXODetails(
        SmartAccountsRegistryStorage storage $,
        address account_,
        bytes32 txId,
        uint32 vout
    ) external view returns (ISmartAccountsRegistry.UTXOExtended memory) {
        bytes32 utxoId = _utxoId(txId, vout);
        (
            address account,
            ISmartAccountsRegistry.UTXOStatus status
        ) = _resolveUtxo($, account_, utxoId);
        return _extendUtxo($, account, $.utxoData[account][utxoId], status);
    }

    function getUTXODetailsWithTweak(
        SmartAccountsRegistryStorage storage $,
        address account_,
        bytes32 txId,
        uint32 vout
    )
        external
        view
        returns (
            ISmartAccountsRegistry.UTXOExtended memory,
            bytes memory,
            bytes memory
        )
    {
        bytes32 utxoId = _utxoId(txId, vout);
        (
            address account,
            ISmartAccountsRegistry.UTXOStatus status
        ) = _resolveUtxo($, account_, utxoId);
        ISmartAccountsRegistry.UTXO storage utxo_ = $.utxoData[account][utxoId];
        return (
            _extendUtxo($, account, utxo_, status),
            $.tweakData[utxo_.tweakKey].tweak,
            $.tweakData[utxo_.tweakKey].unlockAddressScript
        );
    }

    function getUTXOsForAccount(
        SmartAccountsRegistryStorage storage $,
        address account_,
        uint256 start,
        uint256 end
    )
        external
        view
        returns (ISmartAccountsRegistry.UTXOExtended[] memory utxos)
    {
        uint256 len = $.accountInfo[account_].utxoIds.length;
        if (end > len) {
            end = len;
        }
        if (start > end) {
            revert ISmartAccountsRegistry.WrongArrayStartIndex();
        }
        utxos = new ISmartAccountsRegistry.UTXOExtended[](end - start);
        for (uint256 i = start; i < end; ) {
            bytes32 utxoId = $.accountInfo[account_].utxoIds[i];
            utxos[i - start] = _extendUtxo(
                $,
                account_,
                $.utxoData[account_][utxoId],
                $.utxoRefs[utxoId].status
            );
            unchecked {
                i++;
            }
        }
    }

    /// @notice Controlled balance of `account`: its token balance plus every
    /// adapter's reported collateral. A `type(uint256).max` from any adapter means
    /// "unknown" — reverts with `revertOnError_`, else propagates the sentinel.
    function currentBalance(
        SmartAccountsRegistryStorage storage $,
        address account_,
        bool revertOnError_
    ) public view returns (uint256 balance_) {
        uint256 controlledAmount_ = IERC20($.token).balanceOf(account_);
        uint256 len = $.defiProtocols.length();
        for (uint256 i; i < len; ) {
            uint256 bal = IDeFiProtocolAdapter($.defiProtocols.at(i)).deposited(
                account_
            );
            if (bal == type(uint256).max) {
                if (revertOnError_) {
                    revert ISmartAccountsRegistry.WrongDeFiBalance();
                }
                return type(uint256).max;
            }
            controlledAmount_ += bal;
            unchecked {
                ++i;
            }
        }
        return controlledAmount_;
    }

    /// @notice Signed imbalance (expected − controlled) per account; positive means
    /// underbacked, `type(int256).max` means unknown or a surplus past the int range.
    function getImbalances(
        SmartAccountsRegistryStorage storage $,
        address[] calldata accounts
    ) external view returns (int256[] memory result) {
        result = new int256[](accounts.length);
        for (uint256 i; i < accounts.length; i++) {
            uint256 expectedBalance = $
                .accountInfo[accounts[i]]
                .expectedBalance;
            uint256 actualBalance = currentBalance($, accounts[i], false);
            if (actualBalance == type(uint256).max) {
                result[i] = type(int256).max;
            } else if (expectedBalance > actualBalance) {
                result[i] = int256(expectedBalance - actualBalance);
            } else if (
                actualBalance - expectedBalance > type(uint256).max / 2
            ) {
                result[i] = type(int256).max;
            } else {
                result[i] = int256(actualBalance - expectedBalance) * -1;
            }
        }
    }
}
