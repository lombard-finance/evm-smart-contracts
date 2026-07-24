// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../../gmp/libs/GMPUtils.sol";
import {IMailbox} from "../../gmp/IMailbox.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {SmartAccountsRegistryStorage} from "../SmartAccountsRegistryStorage.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {IBaseLBTC} from "../../LBTC/interfaces/IBaseLBTC.sol";
import {IBSABascule} from "../../bascule/interfaces/IBSABascule.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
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
    error BsaAssets_ZeroTimestamp();
    error BsaAssets_EmptyAddressScript();
    error BsaAssets_UnexpectedSigArrayLength();
    error BsaAssets_SliceOutOfBounds(uint256 available, uint256 requested);

    /// @dev Matches Ledger lockPendingMsgArgs order: txid, vout|timestamp, value, defi, defiAdapter, tweak, signatures (3×64), unlockAddressScript.
    struct LockPendingMsg {
        bytes32 txId;
        uint32 vout;
        uint64 timestamp;
        uint256 value;
        address defiAddress;
        /// @dev Not part of tweak data; lock-related only (zero if not set).
        address defiAdapterAddress;
        bytes tweak;
        bytes32[2] operatorUnlockSig;
        bytes32[2] unlockingChallengeResolutionSig;
        bytes32[2] rebalanceChallengeResolutionSig;
        bytes unlockAddressScript;
    }

    struct LockPendingSet {
        bytes32 txId;
        uint64 timestamp;
        address defiAddress;
        /// @dev Not part of tweak data; lock-related only (zero if not set).
        address defiAdapterAddress;
        bytes tweak;
        LockPendingElement[] elements;
        bytes unlockAddressScript;
    }

    struct LockPendingElement {
        uint32 vout;
        uint256 value;
        bytes32[2] operatorUnlockSig;
        bytes32[2] unlockingChallengeResolutionSig;
        bytes32[2] rebalanceChallengeResolutionSig;
    }

    /// @notice Depositor-supplied variant of {LockPendingSet}: carries the same
    /// registration data except the three operator signatures, which the Token
    /// Operator adds later via {completeLockData}.
    struct DepositorLockPendingSet {
        bytes32 txId;
        uint64 timestamp;
        address defiAddress;
        /// @dev Not part of tweak data; lock-related only (zero if not set).
        address defiAdapterAddress;
        bytes tweak;
        DepositorLockPendingElement[] elements;
        bytes unlockAddressScript;
    }

    struct DepositorLockPendingElement {
        uint32 vout;
        uint256 value;
    }

    /// @notice Operator-supplied completion of a depositor-registered set:
    /// only the signatures missing from {DepositorLockPendingSet}.
    struct LockCompletionSet {
        bytes32 txId;
        LockCompletionElement[] elements;
    }

    struct LockCompletionElement {
        uint32 vout;
        bytes32[2] operatorUnlockSig;
        bytes32[2] unlockingChallengeResolutionSig;
        bytes32[2] rebalanceChallengeResolutionSig;
    }

    struct LockConfirmedMsg {
        bytes32 txId;
        uint256 value;
        uint32 vout;
    }

    struct ArbiterVersionMsg {
        bytes pcr0; // the version identifier
        uint256 expiration; // UTC Unix time in seconds at which arbiter version will terminate its operations
        bytes signature; // consortium signature
    }

    struct FeeUpdatedMsg {
        uint64 timestamp; // timestamp when fee is becomes applicable
        uint32 fee; // The fee amount in satoshis
        uint16 nonce; // The fee update nonce
    }

    // bytes4(keccak256("LockConfirmed(bytes32,uint32,uint256)"))
    //                                  txid    vout  amount
    bytes4 internal constant LOCK_CONFIRMED_MSG_SELECTOR = 0x54b3e688;
    // bytes4(keccak256("LockDiscarded(bytes32,uint32,uint256,uint8)"))
    //                                   txid   vout  amount  status
    bytes4 internal constant LOCK_DISCARDED_MSG_SELECTOR = 0x1a0d0068;
    // bytes4(keccak256("ArbiterVersion(bytes,uint256,bytes)"))
    //                                   pcr0 expiration signature
    bytes4 internal constant ARBITER_VERSION_MSG_SELECTOR = 0x4c86f081;
    // bytes4(keccak256("FeeUpdated(uint256)"))
    //                            fee|timestamp
    bytes4 internal constant FEE_UPDATED_MSG_SELECTOR = 0x8c4d35e5;
    // bytes4(keccak256("MinerFeeUpdate(uint256)"))
    //                          fee uint32 | timestamp uint64
    bytes4 internal constant MINER_FEE_UPDATE_MSG_SELECTOR = 0xf3169da4;

    uint256 internal constant TIMESTAMP_SHIFT = 256 - 32 - 64;
    uint256 internal constant TIMESTAMP_MASK =
        0xFFFFFFFFFFFFFFFF << TIMESTAMP_SHIFT;

    uint256 internal constant FEE_SHIFT = 256 - 32;
    uint256 internal constant FEE_MASK = 0xFFFFFFFF << FEE_SHIFT;

    uint256 internal constant FEE_NONCE_SHIFT = 256 - 32 - 64 - 16;
    uint256 internal constant FEE_NONCE_MASK = 0xFFFF << FEE_NONCE_SHIFT;

    /// @dev A constant representing the number of bytes for a slot of information in a payload.
    uint256 internal constant ABI_SLOT_SIZE = 32;
    uint256 internal constant SIG_SIZE = 64;
    uint256 internal constant LOCK_CONFIRMED_MSG_LENGTH = 4 + 3 * ABI_SLOT_SIZE;

    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    /// @dev Memory copy: full 32-byte words via mload/mstore, tail merged with a single
    /// masked mstore (cheaper than per-byte mstore8 for non-word-aligned tails).
    function _sliceBytes(
        bytes memory b,
        uint256 start,
        uint256 length
    ) internal pure returns (bytes memory out) {
        // Reformulated to avoid Solidity's checked-add for `start + length`: under the
        // first guard `length <= b.length`, computing `b.length - length` cannot underflow.
        uint256 bLen = b.length;
        if (length > bLen || start > bLen - length) {
            revert BsaAssets_SliceOutOfBounds(bLen, start + length);
        }
        out = new bytes(length);
        assembly {
            let src := add(add(b, 0x20), start)
            let dst := add(out, 0x20)
            let wholeWords := and(length, not(0x1f))
            let chunkEnd := add(dst, wholeWords)
            for {} lt(dst, chunkEnd) {} {
                mstore(dst, mload(src))
                dst := add(dst, 0x20)
                src := add(src, 0x20)
            }
            // Tail: write the remaining `length & 0x1f` high bytes of mload(src) in one mstore.
            // Low (32 - tailLen) bytes are masked to zero; that region of `out` was already
            // zeroed by `new bytes(length)`, so no neighbour data is disturbed.
            let tailLen := and(length, 0x1f)
            if tailLen {
                let highMask := not(sub(shl(mul(8, sub(32, tailLen)), 1), 1))
                mstore(dst, and(mload(src), highMask))
            }
        }
    }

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
        (
            lockConfirmedMsg.txId,
            lockConfirmedMsg.vout,
            lockConfirmedMsg.value
        ) = abi.decode(rawPayloadShifted, (bytes32, uint32, uint256));
    }

    function decodeArbiterVersionMsg(
        bytes memory rawPayload
    ) public pure returns (ArbiterVersionMsg memory arbiterVersionMsg) {
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != ARBITER_VERSION_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                ARBITER_VERSION_MSG_SELECTOR,
                selector
            );
        }
        (
            arbiterVersionMsg.pcr0,
            arbiterVersionMsg.expiration,
            arbiterVersionMsg.signature
        ) = abi.decode(rawPayloadShifted, (bytes, uint256, bytes));
    }

    function decodeFeeUpdatedMsg(
        bytes memory rawPayload
    ) public pure returns (FeeUpdatedMsg memory feeUpdatedMsg) {
        return _decodeFeeUpdateMsg(FEE_UPDATED_MSG_SELECTOR, rawPayload);
    }

    function decodeMinerFeeUpdateMsg(
        bytes memory rawPayload
    ) public pure returns (FeeUpdatedMsg memory feeUpdatedMsg) {
        return _decodeFeeUpdateMsg(MINER_FEE_UPDATE_MSG_SELECTOR, rawPayload);
    }

    function _decodeFeeUpdateMsg(
        bytes4 expectedSelector,
        bytes memory rawPayload
    ) internal pure returns (FeeUpdatedMsg memory feeUpdatedMsg) {
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != expectedSelector) {
            revert BsaAssets_InvalidSelector(expectedSelector, selector);
        }
        uint256 feeAndTimestamp;
        (feeAndTimestamp) = abi.decode(rawPayloadShifted, (uint256));
        feeUpdatedMsg.fee = uint32((feeAndTimestamp & FEE_MASK) >> FEE_SHIFT);
        feeUpdatedMsg.timestamp = uint64(
            (feeAndTimestamp & TIMESTAMP_MASK) >> TIMESTAMP_SHIFT
        );
        if (feeUpdatedMsg.timestamp == 0) {
            revert BsaAssets_ZeroTimestamp();
        }
        feeUpdatedMsg.nonce = uint16(
            (feeAndTimestamp & FEE_NONCE_MASK) >> FEE_NONCE_SHIFT
        );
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

    /// @notice Body of SmartAccountsRegistry._verifyAndStoreLockData, lifted to a linked
    /// external library function so the entire ~60-line body lives outside the registry's
    /// 24,576-byte contract code. One DELEGATECALL stub replaces the full inline body.
    /// @dev Takes the registry's namespaced storage as a single ref `$`; field accesses like
    /// `$.utxoStatus[id]` are slot-offset arithmetic. The rejection-check and lock-discarded
    /// send paths are inlined here to avoid a second DELEGATECALL hop through a separate helper.
    function verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        LockPendingMsg memory lockMsg
    ) external {
        bytes32 utxoId = keccak256(abi.encode(lockMsg.txId, lockMsg.vout));
        if ($.utxoStatus[utxoId] != ISmartAccountRegistry.UTXOStatus.Unknown) {
            revert ISmartAccountRegistry.UTXOAlreadyUsed(utxoId);
        }

        bytes32 tweakKey = keccak256(
            abi.encodePacked($.token, lockMsg.defiAddress, lockMsg.tweak)
        );
        // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
        // skip re-hashing the mapping slot.
        ISmartAccountRegistry.TweakData storage td = $.tweakData[tweakKey];
        if (td.unlockAddressScript.length == 0) {
            td.unlockAddressScript = lockMsg.unlockAddressScript;
        } else if (
            !BytesArrays.Same(
                td.unlockAddressScript,
                lockMsg.unlockAddressScript
            )
        ) {
            revert ISmartAccountRegistry.WrongUnlockScriptAddress();
        }

        if (td.tweak.length == 0) {
            td.tweak = lockMsg.tweak;
        }

        $.utxos[utxoId] = ISmartAccountRegistry.UTXO(
            lockMsg.value,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.timestamp,
            lockMsg.defiAddress,
            tweakKey,
            lockMsg.unlockingChallengeResolutionSig,
            lockMsg.rebalanceChallengeResolutionSig,
            lockMsg.operatorUnlockSig,
            lockMsg.defiAdapterAddress
        );
        $.utxoStatus[utxoId] = ISmartAccountRegistry
            .UTXOStatus
            .CollateralPending;

        emit ISmartAccountRegistry.LockPending(
            lockMsg.defiAddress,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.value,
            lockMsg.defiAdapterAddress
        );
    }

    /// @notice This is a variant of verifyAndStoreLockData that can process
    /// a set of UTXOs for the same defiAddress (the same depositor).
    /// This function presumes that all UTXO in the set should be handled the same way.
    function verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        LockPendingSet memory lockSet
    ) external {
        bytes32 tweakKey = keccak256(
            abi.encodePacked($.token, lockSet.defiAddress, lockSet.tweak)
        );
        // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
        // skip re-hashing the mapping slot.
        ISmartAccountRegistry.TweakData storage td = $.tweakData[tweakKey];
        if (td.unlockAddressScript.length == 0) {
            td.unlockAddressScript = lockSet.unlockAddressScript;
        } else if (
            !BytesArrays.Same(
                td.unlockAddressScript,
                lockSet.unlockAddressScript
            )
        ) {
            revert ISmartAccountRegistry.WrongUnlockScriptAddress();
        }

        if (td.tweak.length == 0) {
            td.tweak = lockSet.tweak;
        }

        for (uint256 i; i < lockSet.elements.length; i++) {
            bytes32 utxoId = keccak256(
                abi.encode(lockSet.txId, lockSet.elements[i].vout)
            );
            if (
                $.utxoStatus[utxoId] != ISmartAccountRegistry.UTXOStatus.Unknown
            ) {
                revert ISmartAccountRegistry.UTXOAlreadyUsed(utxoId);
            }

            $.utxos[utxoId] = ISmartAccountRegistry.UTXO(
                lockSet.elements[i].value,
                lockSet.txId,
                lockSet.elements[i].vout,
                lockSet.timestamp,
                lockSet.defiAddress,
                tweakKey,
                lockSet.elements[i].unlockingChallengeResolutionSig,
                lockSet.elements[i].rebalanceChallengeResolutionSig,
                lockSet.elements[i].operatorUnlockSig,
                lockSet.defiAdapterAddress
            );
            $.utxoStatus[utxoId] = ISmartAccountRegistry
                .UTXOStatus
                .CollateralPending;

            emit ISmartAccountRegistry.LockPending(
                lockSet.defiAddress,
                lockSet.txId,
                lockSet.elements[i].vout,
                lockSet.elements[i].value,
                lockSet.defiAdapterAddress
            );
        }
    }

    /// @notice Depositor half of the two-step registration flow (paid variant of
    /// {verifyAndStoreLockData}). Stores everything the single-step batch version
    /// does except the three operator signatures, and parks the UTXOs in
    /// `SignaturesPending` — not mintable — until the Token Operator finalizes
    /// them via {completeLockData}. The per-UTXO fee is escrowed in the registry:
    /// it becomes claimable by the operator once the lock reaches
    /// `CollateralActive`, or is refunded to the depositor on discard/reject
    /// after the registration time limit. Fee amount validation and caller
    /// authorization are enforced by the registry wrapper.
    function storeLockData(
        SmartAccountsRegistryStorage storage $,
        DepositorLockPendingSet memory lockSet
    ) external {
        bytes32 tweakKey = keccak256(
            abi.encodePacked($.token, lockSet.defiAddress, lockSet.tweak)
        );
        // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
        // skip re-hashing the mapping slot.
        ISmartAccountRegistry.TweakData storage td = $.tweakData[tweakKey];
        if (td.unlockAddressScript.length == 0) {
            td.unlockAddressScript = lockSet.unlockAddressScript;
        } else if (
            !BytesArrays.Same(
                td.unlockAddressScript,
                lockSet.unlockAddressScript
            )
        ) {
            revert ISmartAccountRegistry.WrongUnlockScriptAddress();
        }

        if (td.tweak.length == 0) {
            td.tweak = lockSet.tweak;
        }

        bytes32[2] memory emptySig;
        uint192 feePerUtxo = uint192($.utxoRegistrationFee);
        for (uint256 i; i < lockSet.elements.length; i++) {
            bytes32 utxoId = keccak256(
                abi.encode(lockSet.txId, lockSet.elements[i].vout)
            );
            if (
                $.utxoStatus[utxoId] != ISmartAccountRegistry.UTXOStatus.Unknown
            ) {
                revert ISmartAccountRegistry.UTXOAlreadyUsed(utxoId);
            }

            $.utxos[utxoId] = ISmartAccountRegistry.UTXO(
                lockSet.elements[i].value,
                lockSet.txId,
                lockSet.elements[i].vout,
                lockSet.timestamp,
                lockSet.defiAddress,
                tweakKey,
                emptySig,
                emptySig,
                emptySig,
                lockSet.defiAdapterAddress
            );
            $.utxoStatus[utxoId] = ISmartAccountRegistry
                .UTXOStatus
                .SignaturesPending;
            // Escrow the fee paid for this UTXO. The record also timestamps the
            // registration for the discard/reject time limit.
            $.utxoRegistrationFees[utxoId] = ISmartAccountRegistry
                .UtxoRegistrationFee(feePerUtxo, uint64(block.number));

            emit ISmartAccountRegistry.LockDataStored(
                lockSet.defiAddress,
                lockSet.txId,
                lockSet.elements[i].vout,
                lockSet.elements[i].value,
                lockSet.defiAdapterAddress
            );
        }
    }

    /// @notice Operator half of the two-step registration flow: attaches the three
    /// signatures to UTXOs pre-registered by the depositor via {storeLockData} and
    /// promotes them to `CollateralPending`, emitting the same {LockPending} event
    /// the single-step registration emits so downstream consumers observe an
    /// identical lifecycle from this point on.
    function completeLockData(
        SmartAccountsRegistryStorage storage $,
        LockCompletionSet memory completionSet
    ) external {
        for (uint256 i; i < completionSet.elements.length; i++) {
            LockCompletionElement memory element = completionSet.elements[i];
            bytes32 utxoId = keccak256(
                abi.encode(completionSet.txId, element.vout)
            );
            if (
                $.utxoStatus[utxoId] !=
                ISmartAccountRegistry.UTXOStatus.SignaturesPending
            ) {
                revert ISmartAccountRegistry.WrongUtxoStatus();
            }

            ISmartAccountRegistry.UTXO storage utxo = $.utxos[utxoId];
            utxo.operatorUnlockSig = element.operatorUnlockSig;
            utxo.unlockingChallengeResolutionSig = element
                .unlockingChallengeResolutionSig;
            utxo.rebalanceChallengeResolutionSig = element
                .rebalanceChallengeResolutionSig;

            $.utxoStatus[utxoId] = ISmartAccountRegistry
                .UTXOStatus
                .CollateralPending;

            emit ISmartAccountRegistry.LockPending(
                utxo.dstAddress,
                completionSet.txId,
                element.vout,
                utxo.value,
                utxo.defiAdapterAddress
            );
        }
    }

    /// @notice Body of SmartAccountsRegistry._reject, lifted here to keep the
    /// registry under the bytecode size limit. Marks the UTXOs as rejected by
    /// `account` so a later LockConfirmed refuses the mint. When `account` is
    /// the depositor of a fee-paid pre-registered UTXO, the escrowed fee is
    /// refunded — but only after the registration time limit, giving the operator
    /// time to complete and mint first. The accumulated refund is returned for
    /// the registry wrapper to transfer.
    function reject(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountRegistry.UTXOshort[] memory utxos
    ) external returns (uint256 refund) {
        for (uint256 i = 0; i < utxos.length; ) {
            bytes32 utxoId = keccak256(
                abi.encode(utxos[i].txId, utxos[i].vout)
            );
            ISmartAccountRegistry.UTXOStatus status = $.utxoStatus[utxoId];
            // Rejection is only meaningful before the UTXO becomes collateral:
            // Unknown, CollateralPending or depositor-registered SignaturesPending.
            if (
                status > ISmartAccountRegistry.UTXOStatus.CollateralPending &&
                status != ISmartAccountRegistry.UTXOStatus.SignaturesPending
            ) {
                revert ISmartAccountRegistry.UTXOAlreadyUsed(utxoId);
            }
            if ($.rejectedUtxos[account][utxoId]) {
                revert ISmartAccountRegistry.UTXORejected();
            }
            if ($.utxos[utxoId].dstAddress == account) {
                ISmartAccountRegistry.UtxoRegistrationFee memory feeRecord = $
                    .utxoRegistrationFees[utxoId];
                if (feeRecord.storedAtBlock != 0) {
                    if (
                        block.number <
                        feeRecord.storedAtBlock + $.utxoRegistrationTimeLimit
                    ) {
                        revert ISmartAccountRegistry.TimeLimitNotExpired();
                    }
                    delete $.utxoRegistrationFees[utxoId];
                    if (feeRecord.amount > 0) {
                        refund += feeRecord.amount;
                        emit ISmartAccountRegistry.UtxoRegistrationFeeRefunded(
                            account,
                            utxos[i].txId,
                            utxos[i].vout,
                            feeRecord.amount
                        );
                    }
                }
            }
            $.rejectedUtxos[account][utxoId] = true;
            emit ISmartAccountRegistry.LockRejected(
                account,
                utxos[i].txId,
                utxos[i].vout
            );
            unchecked {
                i++;
            }
        }
    }

    /// @notice Lets the depositor delete their own pre-registered UTXOs that the
    /// Token Operator has not completed within the registration time limit,
    /// returning their ids to `Unknown` so they can be registered again. The
    /// escrowed registration fee is refunded; the accumulated refund is returned
    /// for the registry wrapper to transfer.
    function discardLockData(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountRegistry.UTXOshort[] memory utxos
    ) external returns (uint256 refund) {
        uint256 timeLimit = $.utxoRegistrationTimeLimit;
        for (uint256 i; i < utxos.length; i++) {
            bytes32 utxoId = keccak256(
                abi.encode(utxos[i].txId, utxos[i].vout)
            );
            if (
                $.utxoStatus[utxoId] !=
                ISmartAccountRegistry.UTXOStatus.SignaturesPending
            ) {
                revert ISmartAccountRegistry.WrongUtxoStatus();
            }
            if ($.utxos[utxoId].dstAddress != account) {
                revert ISmartAccountRegistry.Unauthorized();
            }
            ISmartAccountRegistry.UtxoRegistrationFee memory feeRecord = $
                .utxoRegistrationFees[utxoId];
            if (block.number < feeRecord.storedAtBlock + timeLimit) {
                revert ISmartAccountRegistry.TimeLimitNotExpired();
            }

            delete $.utxoRegistrationFees[utxoId];
            delete $.utxos[utxoId];
            delete $.utxoStatus[utxoId];

            emit ISmartAccountRegistry.LockDataDiscarded(
                utxos[i].txId,
                utxos[i].vout
            );
            if (feeRecord.amount > 0) {
                refund += feeRecord.amount;
                emit ISmartAccountRegistry.UtxoRegistrationFeeRefunded(
                    account,
                    utxos[i].txId,
                    utxos[i].vout,
                    feeRecord.amount
                );
            }
        }
    }

    /// @notice Search-and-sort half of the UTXOshort-based unlock, lifted here to
    /// keep the registry under the bytecode size limit. Resolves each UTXO to its
    /// index in the account's list and returns the indexes sorted ascending, as
    /// required by the index-based unlock.
    function findAndSortUtxoIndexes(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountRegistry.UTXOshort[] memory utxos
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
                revert ISmartAccountRegistry.UTXOUnknown(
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
        ISmartAccountRegistry.UTXOshort[] memory utxos
    ) external {
        bool found;
        bytes32[] storage utxoIds = $.accountInfo[account].utxoIds;
        if (utxos.length > utxoIds.length) {
            revert ISmartAccountRegistry.UnexpectedUtxoList();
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
                revert ISmartAccountRegistry.UTXOUnknown(
                    utxos[i].txId,
                    utxos[i].vout
                );
            }
        }
    }

    /// @notice Body of SmartAccountsRegistry._verifyAndMint, lifted to a linked external
    /// library function for the same reason as verifyAndStoreLockData. The rejection-check
    /// path is inlined to avoid a second DELEGATECALL hop. Emits ISmartAccountRegistry events
    /// via qualified syntax — DELEGATECALL preserves the calling contract's address, so logs
    /// look identical to off-chain consumers.
    function verifyAndMint(
        SmartAccountsRegistryStorage storage $,
        LockConfirmedMsg memory lockMsg,
        uint256 msgNonce
    ) external {
        bytes32 utxoId = keccak256(abi.encode(lockMsg.txId, lockMsg.vout));
        if (
            $.utxoStatus[utxoId] !=
            ISmartAccountRegistry.UTXOStatus.CollateralPending
        ) {
            revert ISmartAccountRegistry.WrongUtxoStatus();
        }
        ISmartAccountRegistry.UTXO storage utxo = $.utxos[utxoId];
        // Cache repeated storage fields. dstAddress is read 3× on the happy path
        // (rejected check, bascule call, accountInfo lookup).
        address dstAddress = utxo.dstAddress;
        // Settle any registration fee escrowed by the depositor for this UTXO.
        // It is credited to the operator on both branches: LockConfirmed comes
        // from the consortium we rely upon, so a value mismatch means the
        // depositor stored (or sent) a wrong amount — the fee is forfeited,
        // not refunded, and still compensates the operator's processing costs.
        ISmartAccountRegistry.UtxoRegistrationFee memory feeRecord = $
            .utxoRegistrationFees[utxoId];
        if (feeRecord.storedAtBlock != 0) {
            delete $.utxoRegistrationFees[utxoId];
            if (feeRecord.amount > 0) {
                $.claimableUtxoRegistrationFees += feeRecord.amount;
            }
        }
        if (utxo.value != lockMsg.value) {
            $.rejectedUtxos[dstAddress][utxoId] = true;
        }

        if ($.rejectedUtxos[dstAddress][utxoId]) {
            bytes memory rejPayload = encodeLockDiscarded(
                lockMsg.txId,
                lockMsg.vout,
                lockMsg.value,
                uint8(ISmartAccountRegistry.LockDiscardedAction.Rejected)
            );
            $.mailbox.send(
                $.ledgerChainId,
                Assets.ASSETS_MODULE_ADDRESS,
                LEDGER_CALLER,
                rejPayload
            );
            $.utxoStatus[utxoId] = ISmartAccountRegistry.UTXOStatus.Rejected;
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
                    recipient: dstAddress,
                    toToken: $.token,
                    amount: amount,
                    txId: lockMsg.txId,
                    vout: lockMsg.vout
                })
            );
        }

        ISmartAccountRegistry.AccountInfo storage acct = $.accountInfo[
            dstAddress
        ];
        acct.utxoIds.push(utxoId);
        $.utxoStatus[utxoId] = ISmartAccountRegistry
            .UTXOStatus
            .CollateralActive;
        acct.expectedBalance += amount;

        // Mint LBTC; if a whitelisted defi adapter is set, mint to the registry and forward
        // via the adapter, falling back to a direct transfer on adapter revert.
        address adapter = utxo.defiAdapterAddress;
        address token = $.token;
        if (adapter != address(0) && $.defiProtocols.contains(adapter)) {
            IBaseLBTC(token).mint(address(this), amount);
            try
                IDeFiProtocolAdapter(adapter).deposit(dstAddress, amount, "")
            returns (bytes memory depositResult) {
                emit ISmartAccountRegistry.LockActivatedDeposited(
                    dstAddress,
                    adapter,
                    amount,
                    depositResult
                );
            } catch (bytes memory revertData) {
                IERC20(token).safeTransfer(dstAddress, amount);
                emit ISmartAccountRegistry.LockActivatedDepositSkipped(
                    dstAddress,
                    adapter,
                    amount,
                    revertData
                );
            }
        } else {
            IBaseLBTC(token).mint(dstAddress, amount);
            if (adapter != address(0)) {
                emit ISmartAccountRegistry.LockActivatedDepositSkipped(
                    dstAddress,
                    adapter,
                    amount,
                    hex"01"
                );
            }
        }

        emit ISmartAccountRegistry.LockActivated(
            dstAddress,
            lockMsg.txId,
            lockMsg.vout,
            amount
        );
    }
}
