// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// BSA Bascule — records reported mints and lets the AssetRouter validate before minting LBTC.
/// Implementations include {BSABasculeV1}.
interface IBSABascule {
    /**
     * Event emitted when the maximum number of mints is changed.
     * @param numMints New maximum number of mints.
     */
    event MaxMintsUpdated(uint256 numMints);

    /**
     * Event emitted when the trusted signer is changed.
     * @param trustedSigner New trusted signer.
     */
    event TrustedSignerUpdated(address trustedSigner);

    /**
     * Event emitted when a batch of mints is reported.
     * @param reportId The report identifier. This is a convenience to make off-chain state management easier.
     * @param numMints The number of mints reported.
     */
    event MintsReported(bytes32 indexed reportId, uint256 numMints);

    /**
     * Warning: `reportMints` saw a `mintID` that was already REPORTED or MINTED (no state change).
     * @param mintID The duplicate identifier.
     */
    event MintAlreadyReportedOrProcessed(bytes32 indexed mintID);

    /**
     * A prior `reportMints` entry was validated and consumed; the mint may proceed on this chain.
     * @param mintID Unique mint identifier.
     * @param mintAmount Mint amount from the message.
     */
    event MintValidated(bytes32 mintID, uint256 mintAmount);

    /**
     * Mint allowed without a prior REPORTED entry because `amount` is below `validateThreshold`.
     * The implementation records the `mintID` as spent so it cannot be reused.
     * @param mintID Unique mint identifier.
     * @param mintAmount Mint amount from the message.
     */
    event MintNotValidated(bytes32 mintID, uint256 mintAmount);

    /**
     * Event emitted when the validation threshold is updated.
     * @param oldThreshold The old threshold.
     * @param newThreshold The new threshold.
     */
    event UpdateValidateThreshold(uint256 oldThreshold, uint256 newThreshold);

    /// @dev Error when trusted address is zero
    error ZeroTrustedAddress();

    /**
     * No REPORTED entry for this `mintID` while `amount >= validateThreshold` (must be reported first).
     * @param mintID Unique mint identifier.
     * @param mintAmount Amount that failed the check.
     */
    error MintFailedValidation(bytes32 mintID, uint256 mintAmount);

    /**
     * Error when trying to change the validation threshold to the same value.
     */
    error SameValidationThreshold();

    /**
     * `mintID` was already consumed (MINTED).
     * @param mintID Unique mint identifier.
     * @param mintAmount Amount from the validate call.
     */
    error AlreadyMinted(bytes32 mintID, uint256 mintAmount);

    /// @dev Reserved; not reverted by {BSABasculeV1} (kept for ABI compatibility).
    /// @param mintID Mint identifier.
    error NotReported(bytes32 mintID);

    /**
     * `reportMints` batch exceeds `maxMints` or is otherwise invalid.
     */
    error BadMintReport();

    /**
     * `mints.length != proofs.length` in `reportMints`.
     */
    error BadMintProofsSize();

    /**
     * ECDSA proof for `mintID` does not recover to `trustedSigner`.
     */
    error BadProof(uint256 index, bytes32 mintID, bytes proof);

    /// @dev Hashed with `block.chainid` to form `mintID` (destination chain is implicit).
    struct Message {
        /// Nonce unique per logical send (if multiple sources exist, include source id in the scheme off-chain).
        uint256 nonce;
        /// Recipient of the minted tokens on this chain.
        address recipient;
        /// Token to mint (e.g. LBTC).
        address toToken;
        /// Mint amount.
        uint256 amount;
        /// Bitcoin deposit output reference (tx id).
        bytes32 txId;
        /// Bitcoin deposit output index.
        uint32 vout;
    }

    /**
     * @notice Gate before minting: ensures a reported mint is consumed, or a sub-threshold mint is recorded once.
     * @dev Typical caller: AssetRouter with `MINT_VALIDATOR_ROLE`.
     *
     * - If state is REPORTED: sets MINTED, emits {MintValidated}.
     * - If state is MINTED: reverts {AlreadyMinted}.
     * - If UNREPORTED and `amount >= validateThreshold`: reverts {MintFailedValidation}.
     * - If UNREPORTED and `amount < validateThreshold`: sets MINTED, emits {MintNotValidated}.
     *
     * @param mintMsg Must match the message used to derive `mintID` for `reportMints`.
     */
    function validateMint(Message calldata mintMsg) external;
}
