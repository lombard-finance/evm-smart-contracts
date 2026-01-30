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

    // bytes4(keccak256("BondPending(bytes32,uint32,uint256,bytes,bytes)"))
    //                                 txid   vout   amount tweak signatures
    bytes4 internal constant BOND_PENDING_MSG_SELECTOR = 0xf5ad3f59;
    // bytes4(keccak256("BondConfirmed(bytes32,uint32)"))
    //                                   txid   vout
    bytes4 internal constant BOND_CONFIRMED_MSG_SELECTOR = 0x814b223f;
    // bytes4(keccak256("BondDiscarded(bytes32,uint32,uint8)"))
    //                                   txid   vout  status
    bytes4 internal constant BOND_DISCARDED_MSG_SELECTOR = 0x720ddbef;
    // bytes4(keccak256("ArbiterVersion(bytes,uint256,bytes)"))
    //                                          pcr0  xpiration signature
    bytes4 internal constant ARBITER_VERSION_MSG_SELECTOR = 0x4c86f081;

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
        bytes memory tweakArray;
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
        (
            bondPendingMsg.txId,
            bondPendingMsg.vout,
            bondPendingMsg.amount,
            rawDstAddress,
            tweakArray,
            sigArray
        ) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint32, uint256, bytes32, bytes, bytes)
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
        bondPendingMsg.tweak = tweakArray;
        bondPendingMsg.unbondingChallengeResolutionSig = sig1;
        bondPendingMsg.rebalanceChallengeResolutionSig = sig2;
        bondPendingMsg.operatorUnboundSig = sig3;
        bondPendingMsg.tweakKey = keccak256(tweakArray);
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
