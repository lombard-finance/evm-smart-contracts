// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../gmp/libs/GMPUtils.sol";

library BsaAssets {
    /// @dev Error thrown when payload length is too big
    error BsaAssets_InvalidPayloadSize(uint256 expected, uint256 actual);

    error BsaAssets_ZeroAmount();
    error BsaAssets_ZeroAddress();
    error BsaAssets_ZeroTxId();
    error BsaAssets_InvalidSelector(bytes4 expected, bytes4 actual);
    error BsaAssets_ZeroTimestamp();
    error BsaAssets_EmptyScriptPubKey();

    struct BondPendingMsg {
        bytes32 txId;
        uint32 vout;
        uint256 amount;
        address dstAddress;
        bytes tweak;
        bytes unbondingChallengeResolutionSig;
        bytes rebalanceChallengeResolutionSig;
        bytes operatorUnboundSig;
        bytes32 tweakKey;
        uint64 timestamp;
        bytes returnScriptPubKey;
    }

    struct BondConfirmedMsg {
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
    }

    // bytes4(keccak256("BondPending(bytes32,uint256,uint256,bytes32,bytes,bytes,bytes)"))
    //                                 txid  out|timestamp amount dstAddress tweak signatures returnScriptPubKey
    bytes4 internal constant BOND_PENDING_MSG_SELECTOR = 0x5666cf66;
    // bytes4(keccak256("BondConfirmed(bytes32,uint32)"))
    //                                   txid   vout
    bytes4 internal constant BOND_CONFIRMED_MSG_SELECTOR = 0x814b223f;
    // bytes4(keccak256("BondDiscarded(bytes32,uint32,uint8)"))
    //                                   txid   vout  status
    bytes4 internal constant BOND_DISCARDED_MSG_SELECTOR = 0x720ddbef;
    // bytes4(keccak256("ArbiterVersion(bytes,uint256,bytes)"))
    //                                   pcr0 expiration signature
    bytes4 internal constant ARBITER_VERSION_MSG_SELECTOR = 0x4c86f081;
    // bytes4(keccak256("FeeUpdated(uint256)"))
    //                            fee|timestamp
    bytes4 internal constant FEE_UPDATED_MSG_SELECTOR = 0x8c4d35e5;

    uint256 internal constant VOUT_SHIFT = 256 - 32;
    uint256 internal constant VOUT_MASK = 0xFFFFFFFF << VOUT_SHIFT;

    uint256 internal constant TIMESTAMP_SHIFT = 256 - 32 - 64;
    uint256 internal constant TIMESTAMP_MASK =
        0xFFFFFFFFFFFFFFFF << TIMESTAMP_SHIFT;

    uint256 internal constant FEE_SHIFT = 256 - 32;
    uint256 internal constant FEE_MASK = 0xFFFFFFFF << FEE_SHIFT;

    /// @dev A constant representing the number of bytes for a slot of information in a payload.
    uint256 internal constant ABI_SLOT_SIZE = 32;
    uint256 internal constant SIG_SIZE = 64;
    uint256 internal constant SIG_SECTION_LENGTH = SIG_SIZE * 3;
    uint256 internal constant DEPOSIT_PENDING_MSG_MIN_LEN_WO_SIG =
        4 + 9 * ABI_SLOT_SIZE;
    uint256 internal constant DEPOSIT_PENDING_MSG_MIN_LENGTH =
        DEPOSIT_PENDING_MSG_MIN_LEN_WO_SIG +
            SIG_SECTION_LENGTH +
            2 *
            ABI_SLOT_SIZE;
    uint256 internal constant DEPOSIT_CONFIRMED_MSG_LENGTH =
        4 + 2 * ABI_SLOT_SIZE;

    bytes32 public constant BSA_MODULE_ADDRESS =
        bytes32(uint256(0x006bf72bb3e220adb954fbe4ccc93aa70dbb58a57a));
    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    function decodeBondPendingMsg(
        bytes memory rawPayload
    ) internal pure returns (BondPendingMsg memory bondPendingMsg) {
        if (rawPayload.length < DEPOSIT_PENDING_MSG_MIN_LENGTH) {
            revert BsaAssets_InvalidPayloadSize(
                DEPOSIT_PENDING_MSG_MIN_LENGTH,
                rawPayload.length
            );
        }
        bytes4 selector;
        bytes memory sigArray;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != BOND_PENDING_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                BOND_PENDING_MSG_SELECTOR,
                selector
            );
        }

        bytes32 rawDstAddress;
        uint256 voutAndTimestamp;
        (
            bondPendingMsg.txId,
            voutAndTimestamp,
            bondPendingMsg.amount,
            rawDstAddress,
            bondPendingMsg.tweak,
            sigArray,
            bondPendingMsg.returnScriptPubKey
        ) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint256, uint256, bytes32, bytes, bytes, bytes)
        );
        if (bondPendingMsg.amount == 0) {
            revert BsaAssets_ZeroAmount();
        }
        if (bondPendingMsg.txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        bondPendingMsg.dstAddress = GMPUtils.bytes32ToAddress(rawDstAddress);
        if (bondPendingMsg.dstAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        bondPendingMsg.vout = uint32(
            (voutAndTimestamp & VOUT_MASK) >> VOUT_SHIFT
        );
        bondPendingMsg.timestamp = uint64(
            (voutAndTimestamp & TIMESTAMP_MASK) >> TIMESTAMP_SHIFT
        );
        if (bondPendingMsg.timestamp == 0) {
            revert BsaAssets_ZeroTimestamp();
        }
        if (bondPendingMsg.returnScriptPubKey.length == 0) {
            revert BsaAssets_EmptyScriptPubKey();
        }

        bytes memory sig1 = new bytes(SIG_SIZE);
        bytes memory sig2 = new bytes(SIG_SIZE);
        bytes memory sig3 = new bytes(SIG_SIZE);
        assembly {
            let src := add(sigArray, 0x20)
            let end := add(src, SIG_SIZE)
            let dst := sig1
            for {} lt(src, end) {} {
                dst := add(dst, 0x20)
                mstore(dst, mload(src))
                src := add(src, 0x20)
            }
            end := add(end, SIG_SIZE)
            dst := sig2
            for {} lt(src, end) {} {
                dst := add(dst, 0x20)
                mstore(dst, mload(src))
                src := add(src, 0x20)
            }
            end := add(end, SIG_SIZE)
            dst := sig3
            for {} lt(src, end) {} {
                dst := add(dst, 0x20)
                mstore(dst, mload(src))
                src := add(src, 0x20)
            }
        }
        bondPendingMsg.unbondingChallengeResolutionSig = sig1;
        bondPendingMsg.rebalanceChallengeResolutionSig = sig2;
        bondPendingMsg.operatorUnboundSig = sig3;
        bondPendingMsg.tweakKey = keccak256(bondPendingMsg.tweak);
    }

    function decodeBondConfirmedMsg(
        bytes memory rawPayload
    ) internal pure returns (BondConfirmedMsg memory bondConfirmedMsg) {
        if (rawPayload.length != DEPOSIT_CONFIRMED_MSG_LENGTH) {
            revert BsaAssets_InvalidPayloadSize(
                DEPOSIT_CONFIRMED_MSG_LENGTH,
                rawPayload.length
            );
        }
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != BOND_CONFIRMED_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                BOND_PENDING_MSG_SELECTOR,
                selector
            );
        }
        (bondConfirmedMsg.txId, bondConfirmedMsg.vout) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint32)
        );
    }

    function decodeArbiterVersionMsg(
        bytes memory rawPayload
    ) internal pure returns (ArbiterVersionMsg memory arbiterVersionMsg) {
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
    ) internal pure returns (FeeUpdatedMsg memory feeUpdatedMsg) {
        bytes4 selector;
        bytes memory rawPayloadShifted;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawPayloadShifted := add(rawPayload, 0x04)
        }

        if (selector != FEE_UPDATED_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(
                FEE_UPDATED_MSG_SELECTOR,
                selector
            );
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
    }

    function encodeDepositDiscarded(
        bytes32 txId,
        uint32 vout,
        uint8 status
    ) internal pure returns (bytes memory) {
        if (txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        return
            abi.encodeWithSelector(
                BOND_DISCARDED_MSG_SELECTOR,
                txId,
                vout,
                status
            );
    }
}
