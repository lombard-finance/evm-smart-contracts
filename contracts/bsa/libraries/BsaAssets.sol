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
        bytes operatorUnlockSig;
        bytes unlockingChallengeResolutionSig;
        bytes rebalanceChallengeResolutionSig;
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
    }

    struct LockPendingElement {
        uint32 vout;
        uint256 value;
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
            revert ISmartAccountRegistry.UTXOAlreadyUsed();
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

    /// @notice This is a variant of verifyAndStoreLockData that can process
    /// a set of UTXOs for the same defiAddress (the same depositor).
    /// This function presumes that all UTXO in the set should be handled the same way.
    function verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        LockPendingSet memory lockSet
    ) external {
        for (uint256 i; i < lockSet.elements.length; i++) {
            bytes32 utxoId = keccak256(
                abi.encode(lockSet.txId, lockSet.elements[i].vout)
            );
            if (
                $.utxoStatus[utxoId] != ISmartAccountRegistry.UTXOStatus.Unknown
            ) {
                revert ISmartAccountRegistry.UTXOAlreadyUsed();
            }

            bytes32 tweakKey = keccak256(
                abi.encodePacked($.token, lockSet.defiAddress, lockSet.tweak)
            );
            // Cache the storage pointer so subsequent .unlockAddressScript / .tweak accesses
            // skip re-hashing the mapping slot.
            ISmartAccountRegistry.TweakData storage td = $.tweakData[tweakKey];
            if (td.unlockAddressScript.length == 0) {
                td.unlockAddressScript = lockSet
                    .elements[i]
                    .unlockAddressScript;
            } else if (
                !BytesArrays.Same(
                    td.unlockAddressScript,
                    lockSet.elements[i].unlockAddressScript
                )
            ) {
                revert ISmartAccountRegistry.WrongUnlockScriptAddress();
            }

            if (td.tweak.length == 0) {
                td.tweak = lockSet.tweak;
            }

            $.utxos[utxoId] = ISmartAccountRegistry.UTXO(
                lockSet.elements[i].value,
                lockSet.txId,
                lockSet.elements[i].vout,
                lockSet.timestamp,
                tweakKey,
                lockSet.defiAddress,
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
