// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {NitroValidator} from "../../dependencies/nitro-validator/src/NitroValidator.sol";
import {CborDecode} from "../../dependencies/nitro-validator/src/CborDecode.sol";
import {CertManager} from "../../dependencies/nitro-validator/src/CertManager.sol";

contract AttestationValidator is NitroValidator {
    using CborDecode for bytes;

    // ToDo: decide what to do with these values
    uint256 public constant MAX_AGE = 60 minutes;

    constructor(CertManager certManager_) NitroValidator(certManager_) {}

    function validateAttestationAndGetUserData(
        bytes calldata attestationTbs,
        bytes calldata signature
    ) external returns (bytes memory pcr0, bytes memory userData) {
        Ptrs memory ptrs = validateAttestation(attestationTbs, signature);
        pcr0 = attestationTbs.slice(ptrs.pcrs[0]);
        require(
            ptrs.timestamp + MAX_AGE > block.timestamp,
            "attestation too old"
        );

        return (pcr0, attestationTbs.slice(ptrs.userData));
    }
}
