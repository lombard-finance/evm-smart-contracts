// SPDX-License-Identifier: MIT
// Compatible with OpenZeppelin Contracts ^5.0.0
pragma solidity 0.8.24;

import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IBSABascule} from "./interfaces/IBSABascule.sol";

/// Bascule for Smart Bitcoin Accounts (BSA): on-chain guard against bridge-style mint abuse.
/// The off-chain side watches chains, applies policy (e.g. wasm), and signs mint payloads.
/// The mint reporter submits those mints here; `validateMint` lets the AssetRouter confirm
/// a mint was reported before executing it.
///
/// @custom:security-contact legal@lombard.finance
contract BSABasculeV1 is IBSABascule, Pausable, AccessControlDefaultAdminRules {
    // Describes the state of a mint in the mintHistory.
    enum MintState {
        UNREPORTED, // unreported must be '0'
        REPORTED,
        MINTED
    }

    // Role that can pause mint reporting
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
    // Role that can report mint to the history
    bytes32 public constant MINT_REPORTER_ROLE =
        keccak256("MINT_REPORTER_ROLE");
    // Role that can validate mints
    bytes32 public constant MINT_VALIDATOR_ROLE =
        keccak256("MINT_VALIDATOR_ROLE");
    // Role required to call `updateValidateThreshold` (see that function for caveats).
    bytes32 public constant VALIDATION_GUARDIAN_ROLE =
        keccak256("VALIDATION_GUARDIAN_ROLE");

    // The bascule validates all mints whose amounts are greater than or
    // equal to this threshold; amounts below it may proceed without a prior
    // REPORTED entry (see `validateMint`). `MintNotValidated` is emitted for those.
    // Updates go through `updateValidateThreshold` (validation guardian role).
    //
    // When the threshold is zero (the default), the bascule validates all
    // mints.
    //
    // NOTE: Raising this threshold should be done with extreme caution.  In
    // particular, you MUST make sure that validateMint is called with a
    // correct mint amount.
    uint256 public validateThreshold;

    // Maximum number of batch mints it's possible to make at once
    uint256 public maxMints;

    // Mapping that tracks deposits on a different chain that can be used to
    // mint the corresponding funds on this chain.
    //
    // NOTE: The deposit identifier should be a hash with enough information to
    // uniquely identify the deposit transaction on the source chain and the
    // recipient, amount, and chain-id on this chain.
    // See README for more.
    mapping(bytes32 mintID => MintState state) public mintHistory;

    // Signatures in `reportMints` must recover to this address (over each `mintID`).
    address public trustedSigner;

    /// @dev Create a new BSABasculeV1.
    /// @param aDefaultAdmin Address of the admin. This address should be controlled by a multisig.
    /// @param aPauser Address of the account that may pause.
    /// @param aMintReporter Address of the account that may report mints (`reportMints`).
    /// @param aMintValidator Address of the account that may validate mints (`validateMint`).
    /// @param aMaxMints Maximum number of mints that can be reported in one `reportMints` call.
    /// @param aTrustedSigner Address whose ECDSA signatures must match proofs in `reportMints`.
    constructor(
        address aDefaultAdmin,
        address aPauser,
        address aMintReporter,
        address aMintValidator,
        uint256 aMaxMints,
        address aTrustedSigner
    ) AccessControlDefaultAdminRules(3 days, aDefaultAdmin) {
        _grantRole(PAUSER_ROLE, aPauser);
        _grantRole(MINT_REPORTER_ROLE, aMintReporter);
        _grantRole(MINT_VALIDATOR_ROLE, aMintValidator);
        maxMints = aMaxMints;
        // By default, the bascule validates all mints and does not grant
        // anyone the guardian role.
        //
        // Initialize explicitly for readability/maintainability
        validateThreshold = 0; // validate all
        trustedSigner = aTrustedSigner;
    }

    /// ACCESS CONTROL FUNCTIONS ///

    /**
     * Pause deposit reporting and mint validation.
     */
    function pause() public onlyRole(PAUSER_ROLE) {
        _pause();
    }

    /**
     * Unpause deposit reporting and mint validation.
     */
    function unpause() public onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /**
     * Update the validation threshold. Callable only by `VALIDATION_GUARDIAN_ROLE`
     * and only while not paused.
     *
     * Reverts with {SameValidationThreshold} if `newThreshold` equals the current value.
     *
     * NOTE: Changing this threshold is risky: callers of `validateMint` must supply the
     * true mint amount, especially when allowing mints below the threshold without a
     * prior `reportMints` entry.
     *
     * Emits {UpdateValidateThreshold}.
     */
    function updateValidateThreshold(
        uint256 newThreshold
    ) public onlyRole(VALIDATION_GUARDIAN_ROLE) whenNotPaused {
        // Same as legacy Bascule: no-op threshold is an error for off-chain compatibility.
        if (newThreshold == validateThreshold) {
            revert SameValidationThreshold();
        }
        // Actually update the threshold
        _updateValidateThreshold(newThreshold);
    }

    /**
     * Set the maximum number of mints that can be reported at once.
     * May only be invoked by the contract admin.
     *
     * @param aMaxMints New maximum number of mints that can be reported at once.
     */
    function setMaxMints(
        uint256 aMaxMints
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        maxMints = aMaxMints;
        emit MaxMintsUpdated(aMaxMints);
    }

    /**
     * Set the new trusted signer address.
     * May only be invoked by the contract admin.
     *
     * @param aTrustedSigner New trusted signer.
     */
    function setTrustedSigner(
        address aTrustedSigner
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (aTrustedSigner == address(0)) {
            revert ZeroTrustedAddress();
        }
        trustedSigner = aTrustedSigner;
        emit TrustedSignerUpdated(aTrustedSigner);
    }

    /**
     * Report mints that are expected on this chain. For each mint with
     * `mintHistory[mintID] == UNREPORTED`, verifies `proofs[i]` recovers to `trustedSigner`
     * over `mintID`, then sets state to REPORTED. Duplicate mint IDs emit a warning only.
     *
     * May only be invoked by the mint reporter.
     *
     * @param reportId Unique identifier corresponding to the report.
     * @param mints Mint payloads (one `Message` per index).
     * @param proofs ECDSA signatures over each `mintID` (see `_mintID`), same length as `mints`.
     *
     * Emits {MintsReported}. May emit {MintAlreadyReportedOrProcessed} per duplicate `mintID`.
     */
    function reportMints(
        bytes32 reportId,
        Message[] calldata mints,
        bytes[] calldata proofs
    ) public whenNotPaused onlyRole(MINT_REPORTER_ROLE) {
        // Make sure that the input arrays conform to length requirements
        uint256 numMints = mints.length;
        if (numMints > maxMints) {
            revert BadMintReport();
        }

        if (numMints != proofs.length) {
            revert BadMintProofsSize();
        }

        // NOTE: Cache for gas — one SLOAD per batch instead of one per mint in _checkProof.
        address expectedSigner = trustedSigner;

        // Vet each set of mintID and add to history
        for (uint256 i; i < numMints; ) {
            // Calldata slice `mints[i]` avoids copying `Message` to memory before `_mintID`.
            bytes32 mintID = _mintID(mints[i]);

            if (mintHistory[mintID] == MintState.UNREPORTED) {
                if (!_checkProof(mintID, proofs[i], expectedSigner)) {
                    revert BadProof(i, mintID, proofs[i]);
                }

                mintHistory[mintID] = MintState.REPORTED;
            } else {
                // Only warn instead of reverting, unlike old contract
                emit MintAlreadyReportedOrProcessed(mintID);
            }

            unchecked {
                ++i;
            }
        }
        emit MintsReported(reportId, numMints);
    }

    /**
     * Validate a mint before the AssetRouter executes it.
     *
     * If `mintHistory[mintID]` is REPORTED, marks it MINTED and emits {MintValidated}.
     * If already MINTED, reverts {AlreadyMinted}.
     * If UNREPORTED and `amount >= validateThreshold`, reverts {MintFailedValidation}.
     * If UNREPORTED and `amount < validateThreshold`, records MINTED and emits {MintNotValidated}.
     *
     * @param mintMsg The mint message to validate.
     */
    function validateMint(
        Message calldata mintMsg
    ) external override whenNotPaused onlyRole(MINT_VALIDATOR_ROLE) {
        bytes32 mintID = _mintID(mintMsg);
        MintState state = mintHistory[mintID];
        // Reported and not yet minted on this chain
        if (state == MintState.REPORTED) {
            mintHistory[mintID] = MintState.MINTED;
            emit MintValidated(mintID, mintMsg.amount);
            return;
        }
        // Already validated / minted
        if (state == MintState.MINTED) {
            revert AlreadyMinted(mintID, mintMsg.amount);
        }
        // UNREPORTED: require prior report if at or above threshold
        if (mintMsg.amount >= validateThreshold) {
            revert MintFailedValidation(mintID, mintMsg.amount);
        }
        // Below threshold: allow without a REPORTED entry; record as MINTED so it cannot be reused.
        mintHistory[mintID] = MintState.MINTED;
        emit MintNotValidated(mintID, mintMsg.amount);
    }

    /// PRIVATE FUNCTIONS ///
    /**
     * Update the validate threshold.
     * @param newThreshold New threshold.
     *
     * Emits {UpdateValidateThreshold}.
     */
    function _updateValidateThreshold(uint256 newThreshold) internal {
        emit UpdateValidateThreshold(validateThreshold, newThreshold);
        validateThreshold = newThreshold;
    }

    /**
     * Verifies `sig` is a valid ECDSA signature by `expectedSigner` over `data` (the `mintID` bytes32).
     * @param data Hash that was signed (here, `mintID`).
     * @param sig Encoded signature passed through to {ECDSA-tryRecover}.
     * @param expectedSigner Must match the recovered signer (e.g. cached `trustedSigner` in `reportMints`).
     * @return True if recovery succeeds and the signer matches.
     */
    function _checkProof(
        bytes32 data,
        bytes memory sig,
        address expectedSigner
    ) internal pure returns (bool) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(
            data,
            sig
        );
        // ignore if bad signature
        if (err != ECDSA.RecoverError.NoError) {
            return false;
        }
        // if signer doesn't match consider data invalid
        if (signer != expectedSigner) {
            return false;
        }
        return true;
    }

    /// @dev Commitment over this chain id and the message fields (see {IBSABascule.Message}).
    function _mintID(Message calldata self) internal view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    block.chainid,
                    address(this),
                    self.nonce,
                    self.recipient,
                    self.toToken,
                    self.amount,
                    self.txId,
                    self.vout
                )
            );
    }
}
