// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface ISarConfig {
    struct ArbiterVersionValidity {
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
     * Returns information about validitiof particular Arbiter version.
     *
     * @param pcr0_ the Arbiter version key
     * @return validity the struct containing information about Arbiter version
     */
    function getArbiterVersionValidity(
        bytes calldata pcr0_
    ) external view returns (ArbiterVersionValidity memory validity);

    /**
     * Sets information about validitiof particular Arbiter version
     * (can be used ONLY by account with DATA_VERIFIER_ROLE role granted)
     *
     * @param validity_ the struct containing information about Arbiter version
     */
    function setArbiterVersionValidity(
        ArbiterVersionValidity calldata validity_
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
