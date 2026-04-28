// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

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
    }

    event SarConfig_ArbiterVersionSet(
        bytes32 indexed semver,
        bytes32 indexed key,
        bytes pcr0,
        uint256 expiration
    );

    event SarConfig_NewFeeAdded(uint64 timestamp, uint32 fee, uint16 nonce);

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
     * Returns applicable fee for provided timetsamp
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
     * (can be used ONLY by account with DATA_VERIFIER_ROLE role granted)
     *
     * @param version_ the struct containing information about Arbiter version
     */
    function setArbiterVersion(
        ArbiterVersion calldata version_
    ) external;

    /**
     * Adds information minter fee applicable from sertain time
     * (can be used ONLY by account with DATA_VERIFIER_ROLE role granted)
     *
     * @param timestamp the timestamp when this fee becomes applicable
     * @param fee the fee amount
     */
    function addNewFee(uint64 timestamp, uint32 fee, uint16 nonce) external;
}
