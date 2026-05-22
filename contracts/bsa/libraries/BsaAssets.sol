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
        bytes operatorUnlockSig;
        bytes unlockingChallengeResolutionSig;
        bytes rebalanceChallengeResolutionSig;
        bytes unlockAddressScript;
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

    // bytes4(keccak256("LockPending(bytes32,uint256,uint256,bytes32,bytes32,bytes,bytes,bytes)"))
    // Ledger-aligned: txid, vout|timestamp, value, defiAddress, defiAdapterAddress, tweak, signatures (3×64), unlockAddressScript
    bytes4 internal constant LOCK_PENDING_MSG_SELECTOR = 0xbeeafb41;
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

    uint256 internal constant VOUT_SHIFT = 256 - 32;
    uint256 internal constant VOUT_MASK = 0xFFFFFFFF << VOUT_SHIFT;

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
    uint256 internal constant SIG_SECTION_LENGTH_3_SIGS = SIG_SIZE * 3;
    /// @dev Ledger lockPendingMsgMinLength = abi.SelectorLength + 9*ethcommon.HashLength
    uint256 internal constant LOCK_PENDING_MSG_MIN_LENGTH =
        4 + 9 * ABI_SLOT_SIZE;
    uint256 internal constant LOCK_CONFIRMED_MSG_LENGTH = 4 + 3 * ABI_SLOT_SIZE;

    bytes32 public constant BSA_MODULE_ADDRESS =
        bytes32(uint256(0x006bf72bb3e220adb954fbe4ccc93aa70dbb58a57a));
    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    function decodeLockPendingMsg(
        bytes memory rawPayload
    ) public pure returns (LockPendingMsg memory lockPendingMsg) {
        if (rawPayload.length < LOCK_PENDING_MSG_MIN_LENGTH) {
            revert BsaAssets_InvalidPayloadSize(
                LOCK_PENDING_MSG_MIN_LENGTH,
                rawPayload.length
            );
        }
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != LOCK_PENDING_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                LOCK_PENDING_MSG_SELECTOR,
                selector
            );
        }

        bytes memory sigArray;
        (lockPendingMsg, sigArray) = _decodeLockPendingMsgBody(
            rawPayloadShifted
        );

        if (lockPendingMsg.value == 0) {
            revert BsaAssets_ZeroAmount();
        }
        if (lockPendingMsg.txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        if (lockPendingMsg.defiAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        if (lockPendingMsg.timestamp == 0) {
            revert BsaAssets_ZeroTimestamp();
        }
        if (lockPendingMsg.unlockAddressScript.length == 0) {
            revert BsaAssets_EmptyAddressScript();
        }

        if (sigArray.length != SIG_SECTION_LENGTH_3_SIGS) {
            revert BsaAssets_UnexpectedSigArrayLength();
        }
        lockPendingMsg.operatorUnlockSig = _sliceBytes(sigArray, 0, SIG_SIZE);
        lockPendingMsg.unlockingChallengeResolutionSig = _sliceBytes(
            sigArray,
            SIG_SIZE,
            SIG_SIZE
        );
        lockPendingMsg.rebalanceChallengeResolutionSig = _sliceBytes(
            sigArray,
            SIG_SIZE * 2,
            SIG_SIZE
        );
    }

    /// @dev Splits ABI-decoded body into struct + sig bytes to avoid stack-too-deep.
    function _decodeLockPendingMsgBody(
        bytes memory rawPayloadShifted
    ) internal pure returns (LockPendingMsg memory m, bytes memory sigArray) {
        bytes32 rawDefiAddress;
        bytes32 rawDefiAdapterAddress;
        uint256 voutAndTimestamp;
        (
            m.txId,
            voutAndTimestamp,
            m.value,
            rawDefiAddress,
            rawDefiAdapterAddress,
            m.tweak,
            sigArray,
            m.unlockAddressScript
        ) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint256, uint256, bytes32, bytes32, bytes, bytes, bytes)
        );
        m.defiAddress = GMPUtils.bytes32ToAddress(rawDefiAddress);
        m.defiAdapterAddress = GMPUtils.bytes32ToAddress(rawDefiAdapterAddress);
        m.vout = uint32((voutAndTimestamp & VOUT_MASK) >> VOUT_SHIFT);
        m.timestamp = uint64(
            (voutAndTimestamp & TIMESTAMP_MASK) >> TIMESTAMP_SHIFT
        );
    }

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
            revert ISmartAccountRegistry.UTXOAlreadyUsed();
        }

        bytes32 tweakKey = keccak256(
            abi.encodePacked($.token, lockMsg.defiAddress, lockMsg.tweak)
        );
        // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
        // skip re-hashing the mapping slot.
        ISmartAccountRegistry.TweakData storage td = $.tweakData[tweakKey];
        // Cache rejection state in a local; if we mark it true below, we skip the second SLOAD.
        bool rejected = $.rejectedUtxos[lockMsg.defiAddress][utxoId];
        if (td.unlockAddressScript.length == 0) {
            td.unlockAddressScript = lockMsg.unlockAddressScript;
        } else if (
            !BytesArrays.Same(
                td.unlockAddressScript,
                lockMsg.unlockAddressScript
            )
        ) {
            $.rejectedUtxos[lockMsg.defiAddress][utxoId] = true;
            rejected = true;
        }

        if (rejected) {
            bytes memory rejPayload = encodeLockDiscarded(
                lockMsg.txId,
                lockMsg.vout,
                lockMsg.value,
                uint8(ISmartAccountRegistry.LockDiscardedAction.Rejected)
            );
            $.mailbox.send(
                $.ledgerChainId,
                BSA_MODULE_ADDRESS,
                LEDGER_CALLER,
                rejPayload
            );
            $.utxoStatus[utxoId] = ISmartAccountRegistry.UTXOStatus.Rejected;
            return;
        }

        if (td.tweak.length == 0) {
            td.tweak = lockMsg.tweak;
        }

        $.utxos[utxoId] = ISmartAccountRegistry.UTXO(
            lockMsg.value,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.timestamp,
            tweakKey,
            lockMsg.defiAddress,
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
        if (utxo.value != lockMsg.value) {
            revert ISmartAccountRegistry.WrongUtxoValue();
        }
        // Cache repeated storage fields. dstAddress is read 3× on the happy path
        // (rejected check, bascule call, accountInfo lookup).
        address dstAddress = utxo.dstAddress;

        if ($.rejectedUtxos[dstAddress][utxoId]) {
            bytes memory rejPayload = encodeLockDiscarded(
                lockMsg.txId,
                lockMsg.vout,
                lockMsg.value,
                uint8(ISmartAccountRegistry.LockDiscardedAction.Rejected)
            );
            $.mailbox.send(
                $.ledgerChainId,
                BSA_MODULE_ADDRESS,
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
