// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../../gmp/libs/GMPUtils.sol";

library BsaAssets {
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
    // bytes4(keccak256("LockConfirmed(bytes32,uint32)"))
    //                                   txid   vout
    bytes4 internal constant LOCK_CONFIRMED_MSG_SELECTOR = 0xdb9ee7d1;
    // bytes4(keccak256("LockDiscarded(bytes32,uint32,uint8)"))
    //                                   txid   vout  status
    bytes4 internal constant LOCK_DISCARDED_MSG_SELECTOR = 0xac9a33fd;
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
    uint256 internal constant LOCK_CONFIRMED_MSG_LENGTH = 4 + 2 * ABI_SLOT_SIZE;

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

    /// @dev Memory copy: full 32-byte words via mload/mstore, tail byte-by-byte (cheaper than Solidity loop).
    function _sliceBytes(
        bytes memory b,
        uint256 start,
        uint256 length
    ) internal pure returns (bytes memory out) {
        if (start + length > b.length) {
            revert BsaAssets_SliceOutOfBounds(b.length, start + length);
        }
        out = new bytes(length);
        assembly {
            let src := add(add(b, 0x20), start)
            let dst := add(out, 0x20)
            let chunkEnd := add(dst, and(length, not(0x1f)))
            for {} lt(dst, chunkEnd) {} {
                mstore(dst, mload(src))
                dst := add(dst, 0x20)
                src := add(src, 0x20)
            }
            let tailEnd := add(add(out, 0x20), length)
            for {} lt(dst, tailEnd) {} {
                // first byte at `src` is MSB of the loaded word
                mstore8(dst, shr(0xf8, mload(src)))
                dst := add(dst, 1)
                src := add(src, 1)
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
        (lockConfirmedMsg.txId, lockConfirmedMsg.vout) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint32)
        );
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
                status
            );
    }
}
