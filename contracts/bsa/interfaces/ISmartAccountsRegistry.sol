// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISarConfig} from "./ISarConfig.sol";
import {IDeFiProtocolAdapter} from "./IDeFiProtocolAdapter.sol";
import {IBSABascule} from "../../bascule/interfaces/IBSABascule.sol";

/// @title ISmartAccountsRegistry
/// @author Lombard.Finance
/// @notice `account`, `defiAddress` and `recipient` all name the destination of a
/// lock; which one is used says where the value came from. See bsa/README.md,
/// "Naming".
/// @custom:security-contact security@lombard.finance
interface ISmartAccountsRegistry {
    error Unauthorized();
    error NoImbalance();
    error InvalidIndex();
    error UTXOAlreadyUsed(bytes32 id);
    error WrongUtxoStatus();
    error WrongUnlockScriptAddress();
    error UTXONotCollateral();
    error UTXORejected();
    error ZeroAddress();
    error WrongTotalUnlockAmount();
    error UTXOUnknown(bytes32 txId, uint32 vout);
    error IncorrectFee();
    error RebalanceThresholdTooLow(uint256 min, uint256 provided);
    error IncorrectRefundDelay();
    error UnexpectedUtxoList();
    error UtxoNotStranded();
    error WrongArrayStartIndex();
    error WrongDeFiBalance();

    event AddedDefiProtocol(address protocol);
    event RemovedDefiProtocol(address protocol);
    event AccountBalanceUpdated(address indexed account, uint256 newBalance);
    event SpentOnRebalance(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value
    );
    /// @dev `cooperative` is true for the operator-assisted exit (`unlock`), false
    ///      for the operator-independent `unilateralUnlock`. The stored status is
    ///      `Unlocked` for both; otherwise the distinction rides only on the
    ///      outbound GMP payload, so this field surfaces it on the registry's log.
    event Unlocked(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value,
        bool cooperative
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

    /// @dev A lock was rejected: by the account via {reject}, or by the registry
    ///      when a LockConfirmed value disagrees with the stored one.
    event LockRejected(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout
    );

    /// @dev A LockConfirmed mint was refused because the outpoint is rejected,
    ///      writing the terminal `Rejected` status. Distinct from {LockRejected},
    ///      which marks the rejection act itself and fires once per rejection.
    event MintRejected(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout
    );

    /// @dev Cooperative exit fee accrued to `claimableFees`. Emitted only when the
    ///      configured fee is non-zero; `utxoCount` is the number of unlocked outpoints.
    event CooperativeUnlockFeePaid(
        address indexed account,
        uint256 utxoCount,
        uint256 amount
    );

    /// @dev Depositor pre-registered lock data (`SignaturesPending`). The same
    ///      (txId, vout) may be reported for several accounts.
    event LockDataStored(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 value,
        address defiAdapter
    );

    /// @dev Escrow settled on rejection. `retained` goes to the operator: the
    ///      whole escrow when rejected before `refundableAfterBlock`, otherwise
    ///      the portion withheld from a completed registration.
    event UtxoRegistrationFeeSettled(
        address indexed account,
        bytes32 indexed txId,
        uint32 indexed vout,
        uint256 refund,
        uint256 retained
    );

    /// @dev Escrow of a registration killed by the outpoint binding to another
    ///      account, released to the operator ({claimableFees}).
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

    /// @dev Stored per account (the map key; getters report it as
    /// {UTXOExtended.account}). `vout`+`timestamp`+`defiAdapterAddress` pack one slot.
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

    /// @dev Escrowed registration fee, one slot. The fee `amount`, the `refund`
    /// payable on rejecting a completed registration, and the block from which a
    /// rejection is refunded at all are snapshotted at payment, so later param
    /// changes leave outstanding escrows alone. `refundableAfterBlock` (never zero)
    /// doubles as the existence marker.
    struct UtxoRegistrationFee {
        uint96 amount;
        uint96 refund;
        uint64 refundableAfterBlock;
    }

    /// @dev Per-account state. Stored as `mapping(address => AccountInfo)` in the registry's
    /// namespaced storage. Hoisted to the interface so external libraries linked into the
    /// registry can declare storage-ref parameters typed against this struct.
    struct AccountInfo {
        uint256 expectedBalance;
        bytes32[] utxoIds;
    }

    /// @dev Outpoint => bound account + lifecycle status (one slot). `owner`
    ///      resolves an outpoint to its per-account lock data.
    struct UtxoRef {
        address owner;
        UTXOStatus status;
    }

    /**
     * The status of a utxo in the registry.
     */
    /// @dev Per-set fields of the Ledger lockPendingMsgArgs; per-UTXO fields live
    /// in `elements`. The timestamp comes from the block — nobody picks their fee
    /// epoch. A single UTXO is a one-element set.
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

    /// @notice The signatures missing from a {DepositorLockPendingSet};
    /// `defiAddress` names whose pre-registration is completed.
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
     * @dev Restricted to `DEFI_ADMIN_ROLE`.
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
     * @return The token address.
     */
    function token() external view returns (address);

    /**
     * @return treasury The treasury address.
     */
    function treasury() external view returns (address);

    /**
     * Rebalances the expected balance of an account according to the controlled funds choosing UTXOs
     * based on the rebalance strategy. Restricted to `REBALANCE_ADMIN_ROLE`.
     * This function allows current balance to be less that expected balance by amount of rebalance
     * threshold configured by contract admin.
     *
     * @param account the account to rebalance
     * @param utxoLimit the max number of UTXO to be the target for rebalance
     */
    function rebalance(address account, uint256 utxoLimit) external;

    /**
     * @dev Unlocks the specified UTXOs from the account so the Token Operator executes the unlock on
     * the Bitcoin side cooperatively. Requires `msg.value >= cooperativeFee + N * msgFee`: the
     * per-message `msgFee` funds the Ledger notification, the `cooperativeFee` accrues to the
     * registry's `claimableFees` (withdrawn by `TREASURER_ROLE` via `claimFees`); overpayment is refunded.
     *
     * @param utxoIndexes the indexes of the UTXOs to withdraw
     * @param amount expected total value of the referenced UTXOs; must equal it exactly, or 0 to skip
     * the check (a non-zero mismatch reverts `WrongTotalUnlockAmount`)
     */
    function unlock(
        uint256[] calldata utxoIndexes,
        uint256 amount
    ) external payable;

    /**
     * @dev Unlocks the specified UTXOs from the account so the Token Operator executes the unlock on
     * the Bitcoin side cooperatively. Fees as in the index-based `unlock`; the `cooperativeFee`
     * accrues to `claimableFees`, not paid to the Token Operator.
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
     * @param amount expected total value of the referenced UTXOs; must equal it exactly, or 0 to skip
     * the check (a non-zero mismatch reverts `WrongTotalUnlockAmount`)
     */
    function unilateralUnlock(
        uint256[] calldata utxoIndexes,
        uint256 amount
    ) external payable;

    /**
     * @dev unlocks the specified UTXOs from the account, without any involvement from the
     * Token Operator. The depositor is responsible for both spending native unbond transactions
     * and claiming funds from their UTA address, after timelock, on Bitcoin L1.
     *
     * @param utxos the UTXOs to withdraw
     */
    function unilateralUnlock(UTXOshort[] calldata utxos) external payable;

    /**
     * Permanently rejects the UTXOs for the caller: a later LockConfirmed refuses
     * the mint and reports it to the Ledger. Settles the escrow and sends the
     * refund to the caller; before the registration time limit the whole escrow
     * is forfeited to the operator instead.
     * @dev Final — nothing clears a rejection. See bsa/README.md, "Rejection".
     *
     * @param utxos the UTXOs to reject
     */
    function reject(UTXOshort[] calldata utxos) external;

    /**
     * {reject} sending the refund to `refundRecipient` instead of the caller,
     * for accounts that cannot take ETH themselves.
     * @dev A separate name, not an overload — clients cannot tell a two-argument
     *      `reject` from `reject(utxos, overrides)`. See bsa/README.md, "Rejection".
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
     * Returns the lock data of a utxo as seen by one account (pre-registered or
     * confirmed). Status walks `SignaturesPending` → `CollateralPending` →
     * `CollateralActive`.
     * @dev Answered strictly from `account`'s own records; pass the zero address
     *      to ask "whose is this outpoint?" — the only outpoint-wide status view.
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
     * Tells whether `account` can pre-register this utxo via `storeLockData`:
     * false if the utxo is bound, own-registered, or own-rejected. Another
     * account's pre-registration is no obstacle.
     * @dev Only the (account, txId, vout)-dependent conditions; caller, fee and
     *      tweak checks still apply on the call itself.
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
     * Depositor-paid half of the two-step registration: stores the lock data
     * minus the operator signatures (`SignaturesPending`, not mintable until
     * {completeLockData}) and escrows `utxoRegistrationFee` wei per UTXO.
     * Caller must be `defiAddress`. Registering claims nothing — the Ledger's
     * recipient decides the mint. See bsa/README.md, "UTXO registration".
     *
     * @param lockPendingSet information about a set of UTXOs, without signatures
     */
    function storeLockData(
        DepositorLockPendingSet calldata lockPendingSet
    ) external payable;

    /**
     * Operator half of the two-step registration: attaches the three signatures
     * to `defiAddress`'s pre-registered data. No on-chain validation — the
     * depositor verifies the signatures off-chain before sending BTC. Completing
     * never decides who receives the mint.
     * (can be used ONLY by account with OPERATOR_ROLE role granted)
     *
     * @param lockCompletionSet the signatures missing from the stored data
     */
    function completeLockData(
        LockCompletionSet calldata lockCompletionSet
    ) external;

    /**
     * {getUTXODetails} plus the tweak the utxo was registered under — what a
     * depositor checks before sending BTC.
     * @dev Scoped and resolved exactly like {getUTXODetails}.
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
     * @return The bascule contract.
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
     * @return The SAR config contract.
     */
    function sarConfig() external view returns (ISarConfig);

    /**
     * Rebalance threshold getter.
     * @dev The maximum allowed deviation of an account's actual balance from its
     *      expected balance.
     * @return The threshold.
     */
    function rebalanceThreshold() external view returns (uint256);

    /**
     * Fee in wei escrowed per UTXO by `storeLockData`; operator-claimable once
     * the lock reaches `CollateralActive`. See bsa/README.md, "Fee escrow".
     * @return The fee in wei.
     */
    function getUtxoRegistrationFee() external view returns (uint256);

    /**
     * Blocks after `storeLockData` before a depositor's rejection refunds any of
     * the escrow; rejecting earlier forfeits it all. Snapshotted per registration.
     * @return The time limit in blocks.
     */
    function getUtxoRegistrationRefundDelay() external view returns (uint256);

    /**
     * Wei refunded per UTXO on rejecting a *completed* registration whose outpoint
     * is still unbound (the rest pays the operator's signing gas). Unsigned ones
     * refund in full. A completed registration whose outpoint the Ledger confirmed
     * to a *different* account is instead the operator's entirely, via
     * {releaseStrandedRegistrationFees}. See bsa/README.md, "Registration fee escrow".
     * @return The refund in wei.
     */
    function getUtxoRegistrationRefund() external view returns (uint256);

    /**
     * Releases to {claimableFees} the escrow of `account`
     * pre-registrations killed by the Ledger binding the utxo elsewhere.
     * @dev Requires a Ledger confirmation (past `CollateralPending`) and a
     *      *completed* pre-registration. See bsa/README.md, "Fee escrow".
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
     * Total accrued protocol fees (in wei) claimable by the Token Operator:
     * registration escrow of locks that reached `CollateralActive`, plus
     * cooperative-unlock fees.
     * @return The claimable amount in wei.
     */
    function claimableFees() external view returns (uint256);

    /**
     * Getter for DeFiChainID
     * @dev  DeFiChainID is 32 bytes representation of chainId in case of EVM chain.
     * @return The chain id as bytes32.
     */
    function defiChainId() external view returns (bytes32);
}
