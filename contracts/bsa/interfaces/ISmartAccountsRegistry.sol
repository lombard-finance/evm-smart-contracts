// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISarConfig} from "./ISarConfig.sol";
import {IDeFiProtocolAdapter} from "./IDeFiProtocolAdapter.sol";
import {IBSABascule} from "../../bascule/interfaces/IBSABascule.sol";

/// @title ISmartAccountsRegistry
/// @author Lombard.Finance
/// @notice Naming convention for the destination of a lock — all three names below
/// mean the same EVM address, and which one is used says where the value came from:
/// - `account`: the registry's own state, events and getters. Lock data, balances
///   and rejections are all keyed by account, so this is the default name.
/// - `defiAddress`: only on the input structs that mirror the Ledger's
///   `lockPendingMsgArgs`, where it keeps the field name the off-chain side uses
///   (see {BsaAssets.LockPendingSet} and friends).
/// - `recipient`: only the LockConfirmed message field, i.e. the account as the
///   Ledger reports it. Once read it becomes an `account` like any other.
/// @custom:security-contact security@lombard.finance
interface ISmartAccountsRegistry {
    error Unauthorized();
    error NoImbalance();
    error InvalidIndex();
    error UTXOAlreadyUsed(bytes32 id);
    error WrongUtxoStatus();
    error WrongUtxoValue();
    error WrongUnlockScriptAddress();
    error UTXONotCollateral();
    error UTXORejected();
    error ZeroAddress();
    error WrongTotalUnlockAmount();
    error UTXOUnknown(bytes32 txId, uint32 vout);
    error IncorrectFee();
    error TimeLimitNotExpired();
    error IncorrectTimeLimit();
    error UnexpectedUtxoList();
    error UtxoNotStranded();

    event AddedDefiProtocol(address protocol);
    event RemovedDefiProtocol(address protocol);
    event AccountBalanceUpdated(address indexed account, uint256 newBalance);
    event SpentOnRebalance(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value
    );
    event Unlocked(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value
    );
    event LockPending(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value,
        address defiAdapter
    );
    event LockActivated(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value
    );
    /// @dev Emitted when LockConfirmed mints to SAR and deposits via a whitelisted defi adapter.
    /// @param depositResult ABI-encoded return data from `IDeFiProtocolAdapter.deposit` (may be empty).
    event LockActivatedDeposited(
        address indexed account,
        address indexed adapter,
        uint256 value,
        bytes depositResult
    );
    /// @dev Emitted when LockConfirmed had a defi adapter set but deposit was skipped (not whitelisted or
    ///      `deposit` reverted); user received minted tokens directly or via transfer from SAR.
    /// @param reason Full revert data from a failed `deposit`, or `hex"01"` when adapter was set but not whitelisted.
    event LockActivatedDepositSkipped(
        address indexed account,
        address indexed adapter,
        uint256 value,
        bytes reason
    );

    event LockRejected(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout
    );

    /// @dev Emitted when a depositor pre-registers UTXO lock data that is
    ///      waiting for the Token Operator signatures (`SignaturesPending`).
    ///      Pre-registrations are namespaced per `account`, so the same
    ///      (txId, vout) may legitimately be reported for several accounts; only
    ///      the one the Ledger names in LockConfirmed is ever minted.
    event LockDataStored(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value,
        address defiAdapter
    );

    /// @dev Emitted when an escrowed registration fee is settled, the depositor
    ///      having rejected the registration after the registration time limit.
    ///      `retained` is the part of the escrow kept back and credited to the
    ///      Token Operator, non-zero only when the rejected pre-registration had
    ///      already been completed with the operator signatures.
    event UtxoRegistrationFeeRefunded(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 amount,
        uint256 retained
    );

    /// @dev Emitted when the escrow of a pre-registration that can never be minted
    ///      — its outpoint having been bound to another account — is released to the
    ///      Token Operator instead of the depositor, who claimed an outpoint that
    ///      was not theirs. `amount` joins {claimableUtxoRegistrationFees}.
    event StrandedRegistrationFeeReleased(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 amount
    );

    event BasculeChanged(
        IBSABascule indexed prevVal,
        IBSABascule indexed newVal
    );

    event TreasuryChanged(address indexed prevVal, address indexed newVal);

    /// @dev Stored per destination account, so the account is the map key rather
    /// than a field here — keeping a copy would be a second source of truth for the
    /// same fact, and one that code could let diverge from the key. Getters report
    /// it as {UTXOExtended.account}.
    /// `vout`, `timestamp` and `defiAdapterAddress` share one slot (4 + 8 + 20
    /// bytes), which is why the adapter sits among the small fields.
    struct UTXO {
        uint256 value;
        bytes32 txId;
        uint32 vout;
        uint64 timestamp;
        /// @dev When non-zero and whitelisted, LockConfirmed mints to SAR and deposits via this adapter on behalf of the account.
        address defiAdapterAddress;
        bytes32 tweakKey;
        bytes32[2] unlockingChallengeResolutionSig;
        bytes32[2] rebalanceChallengeResolutionSig;
        bytes32[2] operatorUnlockSig;
    }

    struct UTXOshort {
        bytes32 txId;
        uint32 vout;
    }

    /// @dev `account` is the account the lock data is stored under, i.e. the
    /// destination the tokens are (or would be) minted to. Zero when the queried
    /// account holds nothing for the utxo.
    struct UTXOExtended {
        UTXO utxo;
        uint32 fee;
        UTXOStatus status;
        address account;
    }

    struct TweakData {
        bytes tweak;
        bytes unlockAddressScript;
    }

    /// @dev Registration fee escrowed for a depositor pre-registered UTXO, packed
    /// into a single slot. Both fields are snapshots taken when the fee was paid, so
    /// later changes to {getUtxoRegistrationFee} or {getUtxoRegistrationTimeLimit}
    /// leave outstanding escrows alone: `canRejectAfterBlock` is the block from which
    /// the depositor may reject the registration and have this settled, rejecting
    /// being their only unwind path. It is also what marks the record as existing —
    /// being a future block number it is never zero — i.e. the fee has been neither
    /// claimed nor refunded yet.
    struct UtxoRegistrationFee {
        uint192 amount;
        uint64 canRejectAfterBlock;
    }

    /// @dev Per-account state. Stored as `mapping(address => AccountInfo)` in the registry's
    /// namespaced storage. Hoisted to the interface so external libraries linked into the
    /// registry can declare storage-ref parameters typed against this struct.
    struct AccountInfo {
        uint256 expectedBalance;
        bytes32[] utxoIds;
    }

    /// @dev Outpoint-level record: the account a Bitcoin outpoint is bound to,
    ///      plus its lifecycle status. Lock data itself is stored per account, so
    ///      `owner` is what resolves an outpoint to its data. It is set when the
    ///      Token Operator registers the outpoint in one step, or when the Ledger
    ///      confirms a depositor pre-registration and names the recipient.
    ///      `owner` and `status` share a slot (20 + 1 bytes), so binding an
    ///      outpoint costs nothing on top of the status write.
    struct UtxoRef {
        address owner;
        UTXOStatus status;
    }

    /**
     * The status of a utxo in the registry.
     */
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

    enum UTXOStatus {
        // the utxo is not known to the registry
        Unknown,
        // the utxo is waiting to become collateral for the account
        CollateralPending,
        // the utxo is collateral for the account
        CollateralActive,
        // the utxo has been spent to rebalance the account
        SpentOnRebalance,
        // the utxo has been unlocked from the account
        Unlocked,
        // the token mint was rejected for this utxo
        Rejected,
        // the utxo data was pre-registered by the depositor and is waiting for the Token Operator to provide the signatures
        SignaturesPending
    }

    /**
     * The action that caused the lock to be discarded.
     */
    enum LockDiscardedAction {
        Unknown,
        // the utxo has been spent to rebalance the account
        SpentOnRebalance,
        // the utxo has been unlocked from the account for the Token Operator to execute the unlock on the Bitcoin side
        UnlockedCooperative,
        // the utxo has been unlocked from the account to be pulled from Bitcoin vault by depositor
        UnlockedUnilateral,
        // the token mint was rejected for this utxo
        Rejected
    }

    /**
     * Adds a new defi protocol to the registry in order to
     * count the deposited collateral as funds under user control.
     *
     * @param protocol the defi protocol to add
     */
    function addDefiProtocol(address protocol) external;

    /**
     * Removes a defi protocol from the registry.
     *
     * @dev ATTENTION: this function will potentially lower the controlled amount of all
     * accounts, potentially triggering rebalance for all of them. For that reason it is
     * restricted to the default admin, which production deployments hold behind a
     * timelock — the contract itself imposes no delay on the call.
     *
     * @param protocol address of the defi protocol adapter to remove
     */
    function removeDefiProtocol(address protocol) external;

    /**
     * ERC-20 token (e.g. LBTC) whose balances and DeFi positions are tracked by this registry.
     */
    function token() external view returns (address);

    /**
     * @return treasury The treasury address.
     */
    function treasury() external view returns (address);

    /**
     * Rebalances the expected balance of an account according to the controlled funds choosing UTXOs
     * based on the rebalance strategy. Can be called by anyone.
     * This function allows current balance to be less that expected balance by amount of rebalance
     * threshold configured by contract admin.
     *
     * @param account the account to rebalance
     * @param utxoLimit the max number of UTXO to be the target for rebalance
     */
    function rebalance(address account, uint256 utxoLimit) external;

    /**
     * @dev Unlocks the specified UTXOs from the account, paying a fee in ETH (if any) to the Token
     * Operator to execute the unlock on the Bitcoin side in a cooperative manner.
     *
     * @param utxoIndexes the indexes of the UTXOs to withdraw
     * @param amount the total amount of BTC caller is willing to unlock
     */
    function unlock(
        uint256[] calldata utxoIndexes,
        uint256 amount
    ) external payable;

    /**
     * @dev Unlocks the specified UTXOs from the account, paying a fee in ETH (if any) to the Token
     * Operator to execute the unlock on the Bitcoin side in a cooperative manner.
     *
     * @param utxos the UTXOs to withdraw
     */
    function unlock(UTXOshort[] calldata utxos) external payable;

    /**
     * @dev unlocks the specified UTXOs from the account, without any involvement from the
     * Token Operator. The depositor is responsible for both spending native unbond transactions
     * and claiming funds from their UTA address, after timelock, on Bitcoin L1.
     *
     * @param utxoIndexes the indexes of the UTXOs to withdraw
     * @param amount the total amount of BTC caller is willing to unlock
     */
    function unilateralUnlock(
        uint256[] calldata utxoIndexes,
        uint256 amount
    ) external;

    /**
     * @dev unlocks the specified UTXOs from the account, without any involvement from the
     * Token Operator. The depositor is responsible for both spending native unbond transactions
     * and claiming funds from their UTA address, after timelock, on Bitcoin L1.
     *
     * @param utxos the UTXOs to withdraw
     */
    function unilateralUnlock(UTXOshort[] calldata utxos) external;

    /**
     * Allows a user to reject a list of UTXOs to prevent them for being used for topups and withdraw them on
     * the BTC side before they reach the registry.
     * @dev Refusing a deposit for good. The rejection is recorded per caller, so a
     *      LockConfirmed naming them refuses the mint and reports the outcome back to
     *      the Ledger — for which no record need survive, so the caller's
     *      pre-registration is deleted. Its escrow is settled per
     *      {getUtxoRegistrationRefund} once the registration time limit has passed,
     *      in full if it was never signed, and the refund is sent to the caller.
     *      Reverts if the caller has already rejected the utxo, or if it has become
     *      collateral for somebody — unless the caller holds an unsigned
     *      pre-registration for it, whose escrow stays theirs either way.
     *      Final: nothing clears the rejection, and neither registration path will
     *      accept the utxo for this account again. From here the depositor reclaims
     *      the deposit on the Bitcoin side.
     *
     * @param utxos the UTXOs to reject
     */
    function reject(UTXOshort[] calldata utxos) external;

    /**
     * {reject} sending the refund to `refundRecipient` instead of the caller.
     * @dev For an account that cannot take ETH: a contract may well pay the
     *      registration fee and still have no payable receive, and {reject} pushes
     *      the refund to the caller, so it would revert and leave that account
     *      unable to refuse a deposit at all. Naming a recipient it can use avoids
     *      that. The push is still a push — a `refundRecipient` that cannot take ETH
     *      reverts too, this time by the caller's own choice.
     *      A separate name rather than an overload of {reject}: clients cannot tell
     *      a two-argument `reject` from `reject(utxos, overrides)`.
     *
     * @param utxos the UTXOs to reject
     * @param refundRecipient where to send the settled escrow
     */
    function rejectTo(
        UTXOshort[] calldata utxos,
        address refundRecipient
    ) external;

    /**
     * Returns the balance of an account according to controlled funds in supported defi protocols.
     *
     * @param account the account to get the balance of
     * @return balance the current balance of the account
     */
    function currentBalance(
        address account
    ) external view returns (uint256 balance);

    /**
     * Checks if the account is imbalanced.
     *
     * @param account the account to check the balance of
     * @return isImbalanced true if the account is imbalanced, false otherwise
     */
    function isImbalanced(address account) external view returns (bool);

    /**
     * Checks imbalance amount for each of addresses in the list.
     * int256.MAX returned in case some problem occurs with an address
     *
     * @param accounts the list of accounts to check the balance of
     * @return the list on imbalanced amounts
     */
    function getImbalances(
        address[] calldata accounts
    ) external view returns (int256[] memory);

    /**
     * Checks if a utxo has been rejected by the user.
     *
     * @param account the account to check the utxo of
     * @param txId the txId of the utxo
     * @param vout the vout of the utxo
     * @return isRejected true if the utxo has been rejected, false otherwise
     */
    function isUTXORejected(
        address account,
        bytes32 txId,
        uint32 vout
    ) external view returns (bool isRejected);

    /**
     * Returns the lock data of a utxo as seen by one account: the confirmed data
     * once the Ledger has bound this utxo to that account, and the data the
     * account pre-registered via `storeLockData` until then.
     * @dev Pre-registrations are namespaced per account — the same (txId, vout)
     *      may be pre-registered by several accounts, and only the one the Ledger
     *      names in LockConfirmed is ever minted — so this lookup is scoped to an
     *      account. The status walks `SignaturesPending` (awaiting the Token
     *      Operator signatures) → `CollateralPending` (awaiting the Ledger) →
     *      `CollateralActive`.
     *      The answer comes strictly from `account`: the status is `Unknown` when
     *      that account holds nothing for this utxo, even if the utxo is bound to
     *      somebody else. Pass the zero address to ask across accounts instead —
     *      "whose is this outpoint?" — which returns the bound account's data, with
     *      `utxo.account` naming it. That zero-address form is also how to read a
     *      utxo's outpoint-wide status, this being the only getter reporting it.
     *
     * @param account the destination account to look the utxo up for, or the zero
     *        address for whichever account the utxo is bound to
     * @param txId the txId of the utxo
     * @param vout the vout of the utxo
     * @return utxo the utxo details
     */
    function getUTXODetails(
        address account,
        bytes32 txId,
        uint32 vout
    ) external view returns (UTXOExtended memory utxo);

    /**
     * Tells whether `account` can pre-register this utxo via `storeLockData`, so a
     * caller can check instead of simulating the call.
     * @dev Covers the three per-utxo conditions `storeLockData` enforces. It is
     *      false once the utxo is bound to an account — because the Token Operator
     *      registered it in one step, or because the Ledger confirmed it and the
     *      tokens were minted — and false if `account` has pre-registered it
     *      already. It stays true when another account has pre-registered the same
     *      utxo: those records are independent, and the Ledger decides which one
     *      is real.
     *      It is also false once `account` has rejected the utxo, `storeLockData`
     *      refusing to register a deposit that account has already refused.
     *      The remaining reverts of `storeLockData` are not covered here, as they
     *      do not depend on (account, txId, vout): the caller must be the
     *      destination account, `msg.value` must equal
     *      {getUtxoRegistrationFee} × the number of utxos, and the tweak must
     *      carry the unlock script already registered for it, if any.
     *
     * @param account the destination account that would pre-register the utxo
     * @param txId the txId of the utxo
     * @param vout the vout of the utxo
     * @return canStore true if `storeLockData` would accept this utxo
     */
    function canStoreLockData(
        address account,
        bytes32 txId,
        uint32 vout
    ) external view returns (bool canStore);

    /**
     * Restricted method to register UTXO lock data on chain by the Token Operator. It is up to
     * the Depositor to check submitted data are valid and deposit only if verification passes.
     * A single UTXO is registered as a one-element set.
     * (can be used ONLY by account with OPERATOR_ROLE role granted)
     *
     * @param lockPendingSet information about a set of UTXOs
     */
    function verifyAndStoreLockData(
        LockPendingSet calldata lockPendingSet
    ) external;

    /**
     * Depositor-paid registration of UTXO lock data — the first half of the
     * two-step variant of {verifyAndStoreLockData}. The depositor
     * registers the same data except the three operator signatures and pays
     * `utxoRegistrationFee` wei per UTXO to compensate the future costs of
     * the Token Operator, who finalizes the registration via
     * {completeLockData}. Until then the UTXOs stay in
     * `SignaturesPending` status and cannot be minted against.
     * The fee is escrowed in the registry: it becomes claimable by the
     * operator once the lock reaches `CollateralActive` with the mint, and is
     * refunded to the depositor when they reject the UTXO after the registration
     * time limit.
     * Reverts if the caller has already rejected one of the UTXOs: refusing a
     * deposit is final, and a mint for it could only ever take the rejected path, so
     * escrowing another fee would be pointless. The remedy after rejecting is to
     * reclaim the deposit on the Bitcoin side.
     * The caller must be the destination account (`defiAddress`) itself, and the
     * data is stored under that account rather than in the global list of
     * confirmed UTXOs. Registering an outpoint here therefore claims nothing:
     * other accounts may register the same one, and the destination of the mint
     * is decided by the recipient the Ledger reports in LockConfirmed, not by
     * who registered first.
     *
     * @param lockPendingSet information about a set of UTXOs, without signatures
     */
    function storeLockData(
        DepositorLockPendingSet calldata lockPendingSet
    ) external payable;

    /**
     * Restricted method callable by operator completing depositor-registered UTXO lock data with
     * the three operator signatures — the second half of the two-step
     * registration flow. This function does not perform any data validation: depositor
     * will verify signatures off-chain and procede in BTC deposit if verification is successful.
     * `lockCompletionSet.defiAddress` selects whose pre-registered data is
     * completed; the data stays under that account until the Ledger confirms it,
     * so completing a registration never decides who receives the mint.
     * (can be used ONLY by account with OPERATOR_ROLE role granted)
     *
     * @param lockCompletionSet the signatures missing from the stored data
     */
    function completeLockData(
        LockCompletionSet calldata lockCompletionSet
    ) external;

    /**
     * Returns the lock data of a utxo as seen by one account, together with the
     * tweak it was registered under.
     * @dev Scoped to an account for the same reason as {getUTXODetails},
     *      and resolved the same way, including the zero-address form: lock data
     *      lives per account, and until the Ledger binds the utxo there may be a
     *      pre-registration for it under several accounts. This is the call a
     *      depositor makes before sending the BTC — to check the operator
     *      signatures and the unlock script against the tweak they are about to
     *      pay to — and at that point the utxo is not bound to anybody yet.
     *
     * @param account the destination account to look the utxo up for, or the zero
     *        address for whichever account the utxo is bound to
     * @param txId the txId of the utxo
     * @param vout the vout of the utxo
     * @return utxo the utxo details
     * @return tweak the raw tweak data
     * @return unlockAddressScript the bitcoin script pubkey that will receive unlocked BTC
     */
    function getUTXODetailsWithTweak(
        address account,
        bytes32 txId,
        uint32 vout
    )
        external
        view
        returns (
            UTXOExtended memory utxo,
            bytes memory tweak,
            bytes memory unlockAddressScript
        );

    /**
     * Returns the list of all user's utxo.
     *
     * @param account the account owning UTXO
     * @return utxos the list of utxo
     */
    function getUTXOsForAccount(
        address account
    ) external view returns (UTXOExtended[] memory utxos);

    /**
     * Returns the list of all user's utxo. Should be used in case of huge number of UTXOs
     * to deal with limitations on how much can `eth_call` do.
     *
     * @param account the account owning UTXO
     * @param start the start index in UTXO list (included in response)
     * @param end the end index in UTXO list (NOT included in response)
     * @return utxos the list of utxo
     */
    function getUTXOsForAccount(
        address account,
        uint256 start,
        uint256 end
    ) external view returns (UTXOExtended[] memory utxos);

    /**
     * Returns the tweak.
     *
     * @param key the tweak key
     * @return tweak the tweak
     */
    function getTweakByKey(
        bytes32 key
    ) external view returns (bytes memory tweak);

    /**
     * Returns information about validity of particular Arbiter version.
     *
     * @param pcr0 the Arbiter version key
     * @return version the struct containing information about Arbiter version
     */
    function getArbiterVersion(
        bytes calldata pcr0
    ) external view returns (ISarConfig.ArbiterVersion memory version);

    /**
     * Sets UTXO order for rebalance preferred by the UTXO owner
     *
     * @param utxos the list of UTXOs first in the list is the first to be rebalanced
     */
    function setPreferredRebalanceOrder(UTXOshort[] calldata utxos) external;

    /**
     * Returns fee history
     *
     * @return fees the array with historical fee data
     */
    function getFeeHistory()
        external
        view
        returns (ISarConfig.Fee[] memory fees);

    /**
     * Returns currently applicable fee
     *
     * @return fee the current fee
     */
    function getCurrentFee() external view returns (ISarConfig.Fee memory fee);

    /**
     * BSA Bascule used to validate mints before LBTC mint. Zero address disables the check.
     * @dev The registry address must hold `MINT_VALIDATOR_ROLE` on the bascule.
     */
    function bascule() external view returns (IBSABascule);

    /**
     * @param bascule New bascule, or `address(0)` to disable on-chain validation.
     */
    function changeBascule(IBSABascule bascule) external;

    /**
     * @param newTreasury New treasury.
     */
    function changeTreasury(address newTreasury) external;

    /**
     * Sar config getter.
     * @dev The address of SAR config.
     */
    function sarConfig() external view returns (ISarConfig);

    /**
     * Rebalance threshold getter.
     * @dev This threshold is maximum allowed deviation about user's actual balance
     *      vs expected balance.
     */
    function rebalanceThreshold() external view returns (uint256);

    /**
     * UTXO registration fee getter.
     * @dev The fee in wei charged per UTXO when a depositor pre-registers lock
     *      data via `storeLockData`. It compensates the future costs of
     *      the Token Operator completing the registration. The fee is escrowed
     *      in the registry and becomes claimable by the Token Operator only
     *      once the lock reaches `CollateralActive` with the mint.
     */
    function getUtxoRegistrationFee() external view returns (uint256);

    /**
     * UTXO registration time limit getter.
     * @dev Number of blocks after `storeLockData` during which a depositor
     *      pre-registered UTXO cannot be rejected by its depositor. Once passed,
     *      rejecting it settles the escrowed fee. Each registration snapshots its
     *      own deadline, so changing this leaves outstanding ones alone.
     */
    function getUtxoRegistrationTimeLimit() external view returns (uint256);

    /**
     * UTXO registration refund getter.
     * @dev The amount in wei refunded per UTXO when a depositor rejects a
     *      pre-registration the Token Operator has already completed with the
     *      signatures, capped by what that UTXO escrowed. The remainder of the
     *      escrow is credited to the operator, who spent the gas that the fee
     *      exists to compensate. Pre-registrations still awaiting signatures are
     *      refunded in full.
     */
    function getUtxoRegistrationRefund() external view returns (uint256);

    /**
     * Releases the escrowed fees of `account` pre-registrations that can never be
     * minted, because the Ledger bound the utxo to a different account, and credits
     * them to {claimableUtxoRegistrationFees}.
     * @dev For the depositor who claimed an outpoint that turned out to be somebody
     *      else's — a mistake, or an attempt to front-run the real depositor. The
     *      escrow is not returned to them: the Token Operator already spent the gas
     *      posting the signatures it exists to compensate. The dead lock data is
     *      deleted, so this is not repeatable for the same utxo.
     *      Reverts unless both hold:
     *      - the Ledger has confirmed the utxo to a different account, i.e. its
     *        status is past `CollateralPending`. A utxo the operator has merely
     *        registered does not qualify: the operator names the account there, so
     *        accepting it would let them bind an outpoint to an address of their own
     *        and confiscate a depositor's escrow.
     *      - `account` holds a *completed* pre-registration for it. One the operator
     *        never signed cost the operator nothing and stays the depositor's to
     *        reclaim in full via {reject}.
     *      Until the Ledger confirms, the depositor can still {reject} their own
     *      registration and recover {getUtxoRegistrationRefund} of the escrow.
     *
     * @param account the account whose stranded pre-registrations are released
     * @param utxos the utxos to release
     *
     * Emits a {StrandedRegistrationFeeReleased} event per utxo.
     */
    function releaseStrandedRegistrationFees(
        address account,
        UTXOshort[] calldata utxos
    ) external;

    /**
     * Total escrowed registration fees (in wei) whose locks reached
     * `CollateralActive`, claimable by the Token Operator.
     */
    function claimableUtxoRegistrationFees() external view returns (uint256);

    /**
     * Getter for DeFiChainID
     * @dev  DeFiChainID is 32 bytes representation of chainId in case of EVM chain.
     */
    function defiChainId() external view returns (bytes32);
}
