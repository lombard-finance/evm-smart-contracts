// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ICrossChainVerifierResolver} from "@chainlink/contracts-ccip-2.1.0/contracts/interfaces/ICrossChainVerifierResolver.sol";

interface IVersionedVerifierResolver is ICrossChainVerifierResolver {

    struct InboundImplementationArgs {
        bytes4 version; // ───╮ Verifier version.
        address verifier; // ─╯ Address of the verifier contract.
    }

    struct OutboundImplementationArgs {
        uint64 destChainSelector; // ─╮ Destination chain selector.
        address verifier; // ─────────╯ Address of the verifier contract.
    }

    /// @notice Updates inbound implementations.
    /// @param implementations Verifier versions and their corresponding contracts.
    function applyInboundImplementationUpdates(
        InboundImplementationArgs[] calldata implementations
    ) external;

    /// @notice Updates outbound implementations.
    /// @param implementations Destination chain selectors and their corresponding verifier contracts.
    function applyOutboundImplementationUpdates(
        OutboundImplementationArgs[] calldata implementations
    ) external;
}