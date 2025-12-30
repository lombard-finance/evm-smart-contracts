// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../gmp/libs/GMPUtils.sol";

library BsaAssets {
    /// @dev Error thrown when payload length is too big
    error BsaAssets_InvalidPayloadSize(uint256 expected, uint256 actual);

    error BsaAssets_ZeroAmount();
    error BsaAssets_ZeroAddress();
    error BsaAssets_ZeroPubKey();
    error BsaAssets_ZeroTxId();
    error BsaAssets_InvalidSelector(bytes4 expected, bytes4 actual);

    struct DepositedMsg {
        bytes32 txId;
        uint32 vout;
        bytes32 pubKey;
        address dstAddress;
        uint256 amount;
        bytes depositorUnboundChallengeSig;
        bytes depositorRebalanceSig;
        bytes operatorUnboundChallengeResolutionSig;
        bytes oparatorRebalanceChallengeResolutionSig;
        bytes operatorUnboundSig;
    }

    // bytes4(keccak256("Deposited(bytes32,uint32,bytes32,bytes32,uint256,bytes)"))
    bytes4 internal constant DEPOSITED_MSG_SELECTOR = 0xee0e288c;
    // bytes4(keccak256("Discarded(bytes32,uint32,bytes32,uint8)"))
    bytes4 internal constant DISCARDED_MSG_SELECTOR = 0xee0e288c; //ToDO: put correct value here

    /// @dev A constant representing the number of bytes for a slot of information in a payload.
    uint256 internal constant ABI_SLOT_SIZE = 32;
    uint256 internal constant SIG_SIZE = 64;
    uint256 internal constant SIG_SECTION_LENGTH = SIG_SIZE * 5;
    uint256 internal constant DEPOSITED_MSG_LEN_WO_SIG = 4 + 5 * ABI_SLOT_SIZE;
    uint256 internal constant DEPOSITED_MSG_LENGTH =
        DEPOSITED_MSG_LEN_WO_SIG + SIG_SECTION_LENGTH + 2 * ABI_SLOT_SIZE;

    bytes32 public constant BSA_MODULE_ADDRESS =
        bytes32(uint256(0x007b5fe22b5446f7c62ea27b8bd71cef94e03f3df2)); // ToDO: put correct address here
    bytes32 public constant LEDGER_CALLER = bytes32(uint256(0x0));

    function decodeDepositedMsg(
        bytes memory rawPayload
    ) internal pure returns (DepositedMsg memory) {
        if (rawPayload.length != DEPOSITED_MSG_LENGTH) {
            revert BsaAssets_InvalidPayloadSize(
                DEPOSITED_MSG_LENGTH,
                rawPayload.length
            );
        }

        bytes4 selector;
        bytes32 rawTxId;
        uint32 vout;
        bytes32 pubKey;
        bytes32 rawDstAddress;
        uint256 amount;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
            rawTxId := mload(add(rawPayload, 0x24)) // bytes 4..36
            vout := mload(add(rawPayload, 0x44)) // bytes 37..68
            pubKey := mload(add(rawPayload, 0x64)) // bytes 37..68
            rawDstAddress := mload(add(rawPayload, 0x84)) // bytes 69..100
            amount := mload(add(rawPayload, 0xa4)) // bytes 101..132
        }

        if (selector != DEPOSITED_MSG_SELECTOR) {
            revert BsaAssets_InvalidSelector(DEPOSITED_MSG_SELECTOR, selector);
        }
        if (amount == 0) {
            revert BsaAssets_ZeroAmount();
        }
        address dstAddress = GMPUtils.bytes32ToAddress(rawDstAddress);
        if (dstAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        if (rawTxId == bytes32(0)) {
            revert BsaAssets_ZeroTxId();
        }
        if (pubKey == bytes32(0)) {
            revert BsaAssets_ZeroPubKey();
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

        return (
            DepositedMsg(
                rawTxId,
                vout,
                pubKey,
                dstAddress,
                amount,
                sig1,
                sig2,
                sig3,
                sig4,
                sig5
            )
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
                DISCARDED_MSG_SELECTOR,
                txId,
                vout,
                dstAddress,
                status
            );
    }
}
