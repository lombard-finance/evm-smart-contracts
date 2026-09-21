// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title ISarConfig
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
interface ISarConfig {
    struct ArbiterVersion {
        bytes32 semver; // semantic version of the arbiter major (2 bytes) || minor (2 bytes) || patch (2 bytes) || bytes4(sha256(prereleasetag)) || bytes4(sha256(buildtag)) || 00...00 (18 bytes)
        bytes pcr0; // the version identifier
        uint256 expiration; // UTC Unix time in seconds at which arbiter version will terminate its operations
        bytes signature; // consortium signature
    }

    struct Fee {
        uint64 timestamp; // timestamp when fee is becomes applicable
        uint32 fee; // The fee amount in satoshis
        uint16 nonce; // The fee update nonce
        uint32 anchorValue; // The value of the anchor output in satoshis
    }

    event SarConfig_ArbiterVersionSet(
        bytes32 indexed semver,
        bytes32 indexed key,
        bytes pcr0,
        uint256 expiration
    );

    event SarConfig_NewFeeAdded(uint64 timestamp, uint32 fee, uint16 nonce);

    event SarConfig_ScheduledFeeRemoved(
        uint64 timestamp,
        uint32 fee,
        uint16 nonce
    );

    event SarConfig_CooperativeUnlockFeeChanged(
        uint256 constantFee,
        uint256 perDepositFee
    );

    /**
     * Returns fee history
     *
     * @return fees the array with historical fee data
     */
    function getFeeHistory() external view returns (Fee[] memory fees);

    /**
     * Returns currently applicable fee
     *
     * @return fee the current fee
     */
    function getCurrentFee() external view returns (Fee memory fee);

    /**
     * Returns applicable fee for provided timestamp
     *
     * @param timestamp the timestamp in seconds
     * @return fee the current fee
     */
    function getFee(uint64 timestamp) external view returns (Fee memory fee);

    /**
     * Returns information about a particular Arbiter version.
     *
     * @param pcr0_ the Arbiter version key
     * @return version the struct containing information about Arbiter version
     */
    function getArbiterVersion(
        bytes calldata pcr0_
    ) external view returns (ArbiterVersion memory version);

    /**
     * Sets information about a particular Arbiter version
     * (can be called by anyone, relies on verification of signature found in ArbiterVersion).
     * The signature must be a plain ECDSA signature by the approver key over
     * `keccak256(abi.encodePacked(semver, expiration, pcr0))`; ERC-1271 is
     * deliberately not consulted, so a contract can never stand in for the key.
     *
     * @param version_ the struct containing information about Arbiter version
     */
    function setArbiterVersion(ArbiterVersion calldata version_) external;

    /**
     * Sets the cooperative unlock fee parameters.
     * (can be used ONLY by account with FEE_MANAGER_ROLE role granted)
     *
     * @param newConstantFee The constant fee component (in wei).
     * @param newPerDepositFee The per-utxo fee component (in wei).
     */
    function changeCooperativeUnlockFee(
        uint256 newConstantFee,
        uint256 newPerDepositFee
    ) external;

    /**
     * @param utxoCount_ The number of utxos to unlock.
     * @return cooperativeUnlockFee The cooperative unlock fee.
     */
    function getCooperativeUnlockFee(
        uint256 utxoCount_
    ) external view returns (uint256);

    /**
     * Set new miner fee applicable from the timestamp. The anchor output value is also provided
     * in case Child Pays For Parent fee mechanism is required because of network conditions.
     * (can be used ONLY by account with FEE_MANAGER_ROLE role granted)
     *
     * @param timestamp The moment the fee becomes applicable. Must be at least
     *        `FEE_MIN_TIMESTAMP_OFFSET` (12 minutes) ahead of `block.timestamp`;
     *        otherwise reverts `SarConfig_FeeTimestampTooSoon`.
     * @param fee The fee amount.
     * @param anchorValue The anchor output value for CPFP fee bumping
     * @param nonce The nonce should be exactly the nonce of the latest fee + 1
     */
    function addNewFee(
        uint64 timestamp,
        uint32 fee,
        uint32 anchorValue,
        uint16 nonce
    ) external;

    /**
     * Drops the most recently added fee, provided it has not come into effect yet.
     * The fee list must stay strictly ordered by timestamp, so a mistyped
     * `timestamp` — `type(uint64).max` being the worst case — would otherwise
     * leave the schedule frozen: no later fee could ever be added, and the bad
     * entry would never take effect. Removing it restores the previous fee as the
     * latest, and {addNewFee} then reschedules under the same nonce.
     * (can be used ONLY by account with FEE_MANAGER_ROLE role granted)
     *
     * @param nonce The nonce of the scheduled fee, naming the entry to remove.
     */
    function removeScheduledFee(uint16 nonce) external;
}
