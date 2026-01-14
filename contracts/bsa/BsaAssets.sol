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
        bytes depositorUnboundChallengeSig;
        bytes depositorRebalanceSig;
        bytes operatorUnboundChallengeResolutionSig;
        bytes oparatorRebalanceChallengeResolutionSig;
        bytes operatorUnboundSig;
        bytes32 tweakKey;
    }

    struct BondConfirmedMsg {
        bytes32 txId;
        uint32 vout;
    }

    // bytes4(keccak256("BondPending(bytes32,uint32,uint256,bytes,bytes)"))
    //                                 txid   vout   amount tweak signatures
    bytes4 internal constant BOND_PENDING_MSG_SELECTOR = 0xf5ad3f59;
    // bytes4(keccak256("BondConfirmed(bytes32,uint32)"))
    //                                   txid   vout
    bytes4 internal constant BOND_CONFIRMED_MSG_SELECTOR = 0x814b223f;
    // bytes4(keccak256("BondDiscarded(bytes32,uint32,bytes32,uint8)"))
    //                                   txid   vout  dstAddr status
    bytes4 internal constant BOND_DISCARDED_MSG_SELECTOR = 0xc9e9845e;

    /// @dev A constant representing the number of bytes for a slot of information in a payload.
    uint256 internal constant ABI_SLOT_SIZE = 32;
    uint256 internal constant SIG_SIZE = 64;
    uint256 internal constant SIG_SECTION_LENGTH = SIG_SIZE * 5;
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
        bytes32(uint256(0x007b5fe22b5446f7c62ea27b8bd71cef94e03f3df2)); // ToDO: put correct address here
    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    function decodeDepositPendingMsg(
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

        (
            bondPendingMsg.txId,
            bondPendingMsg.vout,
            bondPendingMsg.amount,
            tweakArray,
            sigArray
        ) = abi.decode(
            rawPayloadShifted,
            (bytes32, uint32, uint256, bytes, bytes)
        );
        if (bondPendingMsg.amount == 0) {
            revert BsaAssets_ZeroAmount();
        }
        if (bondPendingMsg.txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        bytes32 rawDstAddress;
        assembly {
            rawDstAddress := mload(add(tweakArray, 0x20))
        }
        bondPendingMsg.dstAddress = GMPUtils.bytes32ToAddress(rawDstAddress);
        if (bondPendingMsg.dstAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }

        bytes memory sig1 = new bytes(SIG_SIZE);
        bytes memory sig2 = new bytes(SIG_SIZE);
        bytes memory sig3 = new bytes(SIG_SIZE);
        bytes memory sig4 = new bytes(SIG_SIZE);
        bytes memory sig5 = new bytes(SIG_SIZE);
        assembly {
            let offset := mload(add(rawPayload, 0xc4)) // bytes 133..164
            let src := add(rawPayload, offset)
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
            end := add(end, SIG_SIZE)
            dst := sig4
            for {} lt(src, end) {} {
                dst := add(dst, 0x20)
                mstore(dst, mload(src))
                src := add(src, 0x20)
            }
            end := add(end, SIG_SIZE)
            dst := sig5
            for {} lt(src, end) {} {
                dst := add(dst, 0x20)
                mstore(dst, mload(src))
                src := add(src, 0x20)
            }
        }
        bondPendingMsg.tweak = tweakArray;
        bondPendingMsg.depositorUnboundChallengeSig = sig1;
        bondPendingMsg.depositorRebalanceSig = sig2;
        bondPendingMsg.operatorUnboundChallengeResolutionSig = sig3;
        bondPendingMsg.oparatorRebalanceChallengeResolutionSig = sig4;
        bondPendingMsg.operatorUnboundSig = sig5;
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

    function encodeDepositDiscarded(
        bytes32 txId,
        uint256 vout,
        address dstAddress,
        uint8 status
    ) internal pure returns (bytes memory) {
        if (txId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        if (dstAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        return
            abi.encodeWithSelector(
                BOND_DISCARDED_MSG_SELECTOR,
                txId,
                vout,
                dstAddress,
                status
            );
    }
}
