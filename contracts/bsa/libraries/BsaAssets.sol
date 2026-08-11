// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {GMPUtils} from "../../gmp/libs/GMPUtils.sol";
import {IMailbox} from "../../gmp/IMailbox.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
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

    /// @dev Carries the per-set fields of the Ledger lockPendingMsgArgs (txid, defi,
    /// defiAdapter, tweak, unlockAddressScript); the per-UTXO fields (vout, value,
    /// signatures (3×64)) live in `elements`. A single UTXO is registered as a
    /// one-element set. The UTXO's timestamp is not among them: it is taken from the
    /// block, so nobody can choose which fee epoch their lock data falls into.
    /// `defiAddress` is the destination account. It keeps the Ledger's field name
    /// here, and in the structs below, because these mirror its message shape; the
    /// registry's own state, events and getters call the same thing `account` — see
    /// the convention note on {ISmartAccountsRegistry}.
    struct LockPendingSet {
        bytes32 txId;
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
    /// @dev `defiAddress` selects the depositor whose pre-registered records are
    /// completed. Depositor-registered data is namespaced per destination
    /// account, so the operator must name the account alongside the txid — the
    /// same set that was stored, minus the per-UTXO values.
    struct LockCompletionSet {
        bytes32 txId;
        address defiAddress;
        LockCompletionElement[] elements;
    }

    struct LockCompletionElement {
        uint32 vout;
        bytes32[2] operatorUnlockSig;
        bytes32[2] unlockingChallengeResolutionSig;
        bytes32[2] rebalanceChallengeResolutionSig;
    }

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

    // bytes4(keccak256("LockConfirmed(bytes32,uint32,uint256,bytes32)"))
    //                                  txid    vout  amount  recipient
    bytes4 internal constant LOCK_CONFIRMED_MSG_SELECTOR = 0x48df208b;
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
    uint256 internal constant LOCK_CONFIRMED_MSG_LENGTH = 4 + 4 * ABI_SLOT_SIZE;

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

    /// @dev See {StoreLockDataBlocker}. `UtxoAlreadyUsed` covers both an outpoint
    /// already bound to somebody and a pre-registration this account already holds;
    /// the caller maps the blockers onto errors.
    /// Exposed as a linked-library entry point so the registry's `canStoreLockData`
    /// is a thin stub rather than a second inlined copy of these reads; the registry
    /// is the contract short of code space, and one DELEGATECALL costs an `eth_call`
    /// nothing. Calls from inside this library stay internal.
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
        if ($.rejectedUtxos[account][utxoId]) {
            return StoreLockDataBlocker.UtxoRejected;
        }
        if (
            $.pendingUtxoStatus[account][utxoId] !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            return StoreLockDataBlocker.UtxoAlreadyUsed;
        }
        return StoreLockDataBlocker.None;
    }

    /// @dev Reverts unless the outpoint is still unbound. Both registration paths
    /// start here: once the Ledger has bound an outpoint to an account, no further
    /// lock data may be registered for it.
    function _checkUtxoUnbound(
        SmartAccountsRegistryStorage storage $,
        bytes32 utxoId
    ) private view {
        if (
            $.utxoRefs[utxoId].status !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
        }
    }

    /// @dev Stores a not-yet-known UTXO under `defiAddress` and returns its id.
    /// The status is left untouched: the caller sets `CollateralPending`.
    function _checkAndStoreUtxo(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXO memory utxo
    ) private returns (bytes32 utxoId) {
        utxoId = _utxoId(utxo.txId, utxo.vout);
        _checkUtxoUnbound($, utxoId);
        // The destination account may have pre-registered this outpoint itself.
        // That record lives at the very same key, so overwriting it would strand
        // the escrowed fee and leave a pre-registration status behind that lets
        // the depositor later reject it — and so delete — live collateral data. The
        // operator's tool for an existing pre-registration is completeLockData.
        //
        // A rejection by that account is deliberately *not* refused here, unlike in
        // {storeLockData}: registering is what gives a later LockConfirmed something
        // to bind, and binding is what sends the Ledger the LockDiscarded(Rejected)
        // message it relies on to learn the deposit was refused. The asymmetry is the
        // point — the operator registers so the refusal can be reported, while the
        // depositor cannot register their way out of it.
        if (
            $.pendingUtxoStatus[account][utxoId] !=
            ISmartAccountsRegistry.UTXOStatus.Unknown
        ) {
            revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
        }
        $.utxos[account][utxoId] = utxo;
    }

    /// @dev Binds a fully registered UTXO to its account as `CollateralPending`
    /// and emits the {LockPending} event. Last step of the single-step
    /// registration; {completeLockData} reaches the same state for a
    /// pre-registration, but leaves the outpoint unbound until the Ledger
    /// confirms it.
    function _markLockPending(
        SmartAccountsRegistryStorage storage $,
        bytes32 utxoId,
        address defiAddress,
        bytes32 txId,
        uint32 vout,
        uint256 value,
        address defiAdapterAddress
    ) private {
        $.utxoRefs[utxoId] = ISmartAccountsRegistry.UtxoRef(
            defiAddress,
            ISmartAccountsRegistry.UTXOStatus.CollateralPending
        );

        emit ISmartAccountsRegistry.LockPending(
            defiAddress,
            txId,
            vout,
            value,
            defiAdapterAddress
        );
    }

    /// @notice Body of SmartAccountsRegistry.verifyAndStoreLockData, lifted to a linked
    /// external library function so the body lives outside the registry's
    /// 24,576-byte contract code. One DELEGATECALL stub replaces the full inline body.
    /// Processes a set of UTXOs for the same defiAddress (the same depositor);
    /// all UTXOs in the set are handled the same way — a single UTXO is simply
    /// a one-element set.
    /// @dev Single-step (operator) registration: the depositor-paid store and
    /// the operator completion composed in one call — every UTXO is stored with
    /// its signatures and immediately promoted to `CollateralPending`. No fee
    /// is escrowed: the operator carries the costs of this flow themselves.
    function verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        LockPendingSet memory lockSet
    ) external {
        // `utxoRefs[utxoId].owner == address(0)` is what marks an outpoint as
        // unbound, so a record must never be filed under the zero address.
        // The depositor-paid path cannot hit this: there the account is the caller.
        if (lockSet.defiAddress == address(0)) {
            revert BsaAssets_ZeroAddress();
        }
        bytes32 tweakKey = _checkAndStoreTweakData(
            $,
            lockSet.defiAddress,
            lockSet.tweak,
            lockSet.unlockAddressScript
        );

        for (uint256 i; i < lockSet.elements.length; i++) {
            LockPendingElement memory element = lockSet.elements[i];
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
            _markLockPending(
                $,
                utxoId,
                lockSet.defiAddress,
                lockSet.txId,
                element.vout,
                element.value,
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
    /// `CollateralActive`, or is refunded to the depositor when they {reject} it
    /// after the registration time limit. Fee amount validation and caller
    /// authorization are enforced by the registry wrapper.
    /// @dev Because this entry point is open to anyone, the records are written
    /// under the caller's own account (`utxos[defiAddress]`) and the outpoint is
    /// left unbound. Claiming an outpoint here grants nothing: it neither blocks
    /// another account from registering the same outpoint nor influences who the
    /// mint goes to, which the Ledger decides in {verifyAndMint}.
    function storeLockData(
        SmartAccountsRegistryStorage storage $,
        DepositorLockPendingSet memory lockSet
    ) external {
        bytes32 tweakKey = _checkAndStoreTweakData(
            $,
            lockSet.defiAddress,
            lockSet.tweak,
            lockSet.unlockAddressScript
        );

        mapping(bytes32 => ISmartAccountsRegistry.UTXO) storage accountUtxos = $
            .utxos[lockSet.defiAddress];
        mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)
            storage accountStatus = $.pendingUtxoStatus[lockSet.defiAddress];
        bytes32[2] memory emptySig;
        uint192 feePerUtxo = uint192($.utxoRegistrationFee);
        // Bounded to uint64 by `changeUtxoRegistrationParams`, so the cast is safe.
        uint64 canRejectAfterBlock = uint64(
            block.number + $.utxoRegistrationTimeLimit
        );
        for (uint256 i; i < lockSet.elements.length; i++) {
            DepositorLockPendingElement memory element = lockSet.elements[i];
            bytes32 utxoId = _utxoId(lockSet.txId, element.vout);
            StoreLockDataBlocker blocker = getStoreLockDataBlocker(
                $,
                lockSet.defiAddress,
                utxoId
            );
            if (blocker == StoreLockDataBlocker.UtxoRejected) {
                revert ISmartAccountsRegistry.UTXORejected();
            }
            if (blocker != StoreLockDataBlocker.None) {
                // An outpoint already bound to somebody, or one this account has
                // pre-registered already: either way no fee is escrowed for a
                // registration that could not be minted.
                revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
            }

            accountUtxos[utxoId] = ISmartAccountsRegistry.UTXO(
                element.value,
                lockSet.txId,
                element.vout,
                uint64(block.timestamp),
                lockSet.defiAdapterAddress,
                tweakKey,
                emptySig,
                emptySig,
                emptySig
            );
            accountStatus[utxoId] = ISmartAccountsRegistry
                .UTXOStatus
                .SignaturesPending;
            // Escrow the fee paid for this UTXO, along with the block from which the
            // depositor may reject it and have the escrow settled. The deadline is
            // fixed here rather than derived at settlement time, so that changing
            // the time limit later leaves outstanding registrations alone.
            $.utxoRegistrationFees[lockSet.defiAddress][
                utxoId
            ] = ISmartAccountsRegistry.UtxoRegistrationFee(
                feePerUtxo,
                canRejectAfterBlock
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

    /// @notice Operator half of the two-step registration flow: attaches the three
    /// signatures to UTXOs pre-registered by `completionSet.defiAddress` via
    /// {storeLockData} and marks them `CollateralPending`, ready for the Ledger
    /// to confirm.
    /// @dev The outpoint stays unbound: completing a registration is not a
    /// statement about who owns it, so an operator that completes a bogus
    /// registration by mistake cannot misdirect a mint. The signatures are
    /// account-specific anyway — they are produced for this account's tweak.
    function completeLockData(
        SmartAccountsRegistryStorage storage $,
        LockCompletionSet memory completionSet
    ) external {
        mapping(bytes32 => ISmartAccountsRegistry.UTXO) storage accountUtxos = $
            .utxos[completionSet.defiAddress];
        mapping(bytes32 => ISmartAccountsRegistry.UTXOStatus)
            storage accountStatus = $.pendingUtxoStatus[
                completionSet.defiAddress
            ];
        for (uint256 i; i < completionSet.elements.length; i++) {
            LockCompletionElement memory element = completionSet.elements[i];
            bytes32 utxoId = _utxoId(completionSet.txId, element.vout);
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

    /// @dev Settles the escrow of `account`'s pre-registration for {reject}, kept
    /// apart from the state changes around it so each reads on its own. Nothing is
    /// released before the block the escrow recorded as its deadline, which is the
    /// Token Operator's window to act first. A registration the
    /// operator has signed refunds only `utxoRegistrationRefund`, the rest being
    /// credited to them for the gas they spent on it; one they never signed cost
    /// them nothing and comes back in full. Returns what is owed to `account`, for
    /// the registry wrapper to transfer.
    function _settleRegistrationEscrow(
        SmartAccountsRegistryStorage storage $,
        address account,
        bytes32 utxoId,
        bytes32 txId,
        uint32 vout
    ) private returns (uint256 refund) {
        ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
            .utxoRegistrationFees[account][utxoId];
        if (feeRecord.canRejectAfterBlock == 0) {
            return 0;
        }
        if (block.number < feeRecord.canRejectAfterBlock) {
            revert ISmartAccountsRegistry.TimeLimitNotExpired();
        }
        delete $.utxoRegistrationFees[account][utxoId];
        if (feeRecord.amount == 0) {
            return 0;
        }

        refund = feeRecord.amount;
        if (
            $.pendingUtxoStatus[account][utxoId] ==
            ISmartAccountsRegistry.UTXOStatus.CollateralPending
        ) {
            // Capped by the escrow, which was taken at the fee in force back then
            // and may be smaller than the refund configured now.
            uint256 configured = $.utxoRegistrationRefund;
            if (configured < refund) {
                refund = configured;
            }
        }
        uint256 retained = feeRecord.amount - refund;
        if (retained > 0) {
            $.claimableUtxoRegistrationFees += retained;
        }
        emit ISmartAccountsRegistry.UtxoRegistrationFeeRefunded(
            account,
            txId,
            vout,
            refund,
            retained
        );
    }

    /// @notice Marks the UTXOs as rejected by `account`, so a later LockConfirmed
    /// naming them refuses the mint and reports the outcome back to the Ledger. The
    /// accumulated refund is returned for the registry wrapper to transfer.
    /// @dev A pre-registration the operator has signed is kept: a LockConfirmed
    /// naming this account can then still bind it and take the rejected path, so the
    /// Ledger learns where the deposit ended up instead of retrying forever. An
    /// unsigned one is deleted, nothing being able to bind it anyway.
    /// Refusing is final: nothing clears the flag, and {storeLockData} will not
    /// register the outpoint for this account again. From here the depositor reclaims
    /// the deposit on the Bitcoin side.
    /// An outpoint already collateral for somebody is refused, save when the caller
    /// holds an unsigned pre-registration for it — see the guard below.
    function reject(
        SmartAccountsRegistryStorage storage $,
        address account,
        ISmartAccountsRegistry.UTXOshort[] memory utxos
    ) external returns (uint256 refund) {
        for (uint256 i = 0; i < utxos.length; ) {
            bytes32 utxoId = _utxoId(utxos[i].txId, utxos[i].vout);
            // Rejection is only meaningful before the UTXO becomes collateral —
            // unless the caller holds an unsigned pre-registration here, whose
            // escrow stays theirs whatever became of the outpoint, the operator
            // having spent nothing on it. A signed one stranded the same way is the
            // operator's instead, via {releaseStrandedRegistrationFees}.
            if (
                $.pendingUtxoStatus[account][utxoId] !=
                ISmartAccountsRegistry.UTXOStatus.SignaturesPending &&
                $.utxoRefs[utxoId].status >
                ISmartAccountsRegistry.UTXOStatus.CollateralPending
            ) {
                revert ISmartAccountsRegistry.UTXOAlreadyUsed(utxoId);
            }
            if ($.rejectedUtxos[account][utxoId]) {
                revert ISmartAccountsRegistry.UTXORejected();
            }
            refund += _settleRegistrationEscrow(
                $,
                account,
                utxoId,
                utxos[i].txId,
                utxos[i].vout
            );
            // Keep only what a later LockConfirmed can actually use. A signed
            // registration it can bind, and so report this rejection through; an
            // unsigned one it cannot bind at all, making the record dead data.
            // Settled first, above, so the escrow is still read as unsigned.
            if (
                $.pendingUtxoStatus[account][utxoId] ==
                ISmartAccountsRegistry.UTXOStatus.SignaturesPending
            ) {
                delete $.utxos[account][utxoId];
                delete $.pendingUtxoStatus[account][utxoId];
            }
            $.rejectedUtxos[account][utxoId] = true;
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

    /// @notice Releases the escrow of pre-registrations that can never be minted,
    /// crediting it to the Token Operator. Reached only once the Ledger has
    /// confirmed the outpoint to a *different* account, which makes the registration
    /// permanently dead: `utxoRefs` only ever moves forward, so the binding never
    /// comes undone.
    /// @dev This is the fee of a depositor who claimed an outpoint that turned out
    /// to be somebody else's — a mistake, or an attempt to front-run the real
    /// depositor. It is not refunded, because the operator already spent the gas
    /// posting the signatures that the fee exists to compensate. A registration the
    /// operator never signed is left alone: it cost the operator nothing and stays
    /// the depositor's to reclaim via {reject}, whatever happened to the outpoint.
    /// The dead lock data is deleted along the way, since nothing can ever read it
    /// again.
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
                $.pendingUtxoStatus[account][utxoId] !=
                ISmartAccountsRegistry.UTXOStatus.CollateralPending
            ) {
                revert ISmartAccountsRegistry.WrongUtxoStatus();
            }

            ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
                .utxoRegistrationFees[account][utxoId];
            delete $.utxoRegistrationFees[account][utxoId];
            delete $.utxos[account][utxoId];
            delete $.pendingUtxoStatus[account][utxoId];

            if (feeRecord.amount > 0) {
                $.claimableUtxoRegistrationFees += feeRecord.amount;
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

    /// @dev Hands a depositor pre-registration over to the outpoint-level
    /// lifecycle and settles its escrowed fee. Reverts unless the recipient holds
    /// a completed registration for this outpoint — a `SignaturesPending` record
    /// is not mintable, and the incoming message can simply be redelivered once
    /// the operator has completed it.
    /// The lock data is not moved: it already sits under `recipient`, which is
    /// where every later read looks for it, so all this costs is clearing the
    /// pre-registration status. The caller binds the outpoint by writing
    /// `utxoRefs[utxoId]`.
    /// The fee is credited to the operator here, before the value/recipient check
    /// below decides between minting and rejecting: it compensates the operator's
    /// processing costs either way, so a depositor who stored wrong data forfeits
    /// it rather than getting a refund.
    function _takePendingUtxo(
        SmartAccountsRegistryStorage storage $,
        bytes32 utxoId,
        address account
    ) private {
        if (
            $.pendingUtxoStatus[account][utxoId] !=
            ISmartAccountsRegistry.UTXOStatus.CollateralPending
        ) {
            revert ISmartAccountsRegistry.WrongUtxoStatus();
        }
        delete $.pendingUtxoStatus[account][utxoId];

        ISmartAccountsRegistry.UtxoRegistrationFee memory feeRecord = $
            .utxoRegistrationFees[account][utxoId];
        if (feeRecord.canRejectAfterBlock != 0) {
            delete $.utxoRegistrationFees[account][utxoId];
            if (feeRecord.amount > 0) {
                $.claimableUtxoRegistrationFees += feeRecord.amount;
            }
        }
    }

    /// @notice Body of SmartAccountsRegistry._verifyAndMint, lifted to a linked external
    /// library function for the same reason as verifyAndStoreLockData. The rejection-check
    /// path is inlined to avoid a second DELEGATECALL hop. Emits ISmartAccountsRegistry events
    /// via qualified syntax — DELEGATECALL preserves the calling contract's address, so logs
    /// look identical to off-chain consumers.
    function verifyAndMint(
        SmartAccountsRegistryStorage storage $,
        LockConfirmedMsg memory lockMsg,
        uint256 msgNonce
    ) external {
        bytes32 utxoId = _utxoId(lockMsg.txId, lockMsg.vout);
        ISmartAccountsRegistry.UtxoRef memory ref = $.utxoRefs[utxoId];
        // Cache the account the utxo belongs to: read 3× on the happy path
        // (rejected check, bascule call, accountInfo lookup).
        address account;
        if (ref.status == ISmartAccountsRegistry.UTXOStatus.Unknown) {
            // Two-step flow: the outpoint is still unbound. The Ledger resolved
            // the recipient from the tweak that received the deposit, so it — and
            // only it — says whose pre-registration is the real one. Records other
            // accounts may hold for the same outpoint are simply never read.
            account = lockMsg.recipient;
            _takePendingUtxo($, utxoId, account);
        } else if (
            ref.status != ISmartAccountsRegistry.UTXOStatus.CollateralPending
        ) {
            revert ISmartAccountsRegistry.WrongUtxoStatus();
        } else {
            // Single-step flow: the operator bound the outpoint at registration.
            account = ref.owner;
        }
        ISmartAccountsRegistry.UTXO storage utxo = $.utxos[account][utxoId];
        // The Ledger is authoritative on both the value and the recipient, so a
        // stored record disagreeing with it is refused rather than minted. For a
        // pre-registration the recipient matches by construction; for the
        // single-step flow this catches an operator that stored the wrong
        // destination. A value mismatch means the depositor stored (or sent) a
        // wrong amount.
        if (utxo.value != lockMsg.value || account != lockMsg.recipient) {
            $.rejectedUtxos[account][utxoId] = true;
        }

        if ($.rejectedUtxos[account][utxoId]) {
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
            IBaseLBTC(token).mint(address(this), amount);
            try
                IDeFiProtocolAdapter(adapter).deposit(account, amount, "")
            returns (bytes memory depositResult) {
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
}
