// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Proof of Reserve with BSA vault support
/// @notice Lists reserve addresses with a proof of ownership: a signed
/// message for keys Lombard holds, or the tweak that derives a BSA vault
/// from a listed operator pubkey.
/// @custom:security-contact security@lombard.finance
interface IPoRwithBSA {
    /// @notice How ownership of a PoR address is proven.
    enum ProofType {
        /// @dev never stored; marks a missing entry in getters
        Unknown,
        /// @dev `proof` is a signature of `message` by the address key
        Signature,
        /// @dev `proof` is the tweak deriving the vault from an operator key
        TweakData
    }

    struct AddressData {
        string addressStr;
        /// @dev position in the operator list; only set for `TweakData`
        uint32 operatorIndex;
        ProofType proofType;
        /// @dev signed message for `Signature`, empty for `TweakData`
        string message;
        /// @dev signature or tweak, see {ProofType}
        bytes proof;
    }

    struct OperatorPubkeyData {
        /// @dev uncompressed (65-byte) pubkey; empty once deleted
        bytes pubkey;
        /// @notice Number of vault addresses derived from this pubkey.
        uint256 derivedAddressesCount;
    }

    /// @notice Error thrown when the lengths of the arrays do not match.
    error ArrayLengthMismatch();

    /// @notice Error thrown when the address already exists.
    error AddressAlreadyExists(string addressStr);

    /// @notice Error thrown when the address does not exist.
    error AddressDoesNotExist(string addressStr);

    /// @notice Error thrown when the proof type is `Unknown`.
    error InvalidProofType();

    /// @notice Error thrown when a `Signature` message is empty or a
    /// `TweakData` message is not.
    error InvalidMessage(string addressStr, string message);

    /// @notice Error thrown when the proof is empty.
    error InvalidProof(string addressStr, bytes proof);

    /// @notice Error thrown when an operator pubkey id is given for
    /// `Signature` proofs or missing for `TweakData` proofs.
    error ProofTypeOperatorMismatch(ProofType proofType, bytes32 operatorPkId);

    /// @notice Error thrown when the operator pubkey is invalid.
    error InvalidOperatorPubkey();

    /// @notice Error thrown when the operator pubkey id is unknown.
    error InvalidOperatorPubkeyId(bytes32 id);

    /// @notice Error thrown when the operator pubkey already exists.
    error OperatorPubkeyAlreadyExists(bytes pubkey);

    /// @notice Error thrown when the operator pubkey does not exist.
    error OperatorPubkeyDoesNotExist(bytes pubkey);

    /// @notice Error thrown when the operator pubkey still derives
    /// addresses.
    error OperatorPubkeyCannotBeDeleted();

    /// @notice Emitted when an operator pubkey is added.
    event OperatorPubkeyAdded(bytes32 indexed id, uint256 index, bytes pubkey);

    /// @notice Emitted when an operator pubkey is deleted.
    event OperatorPubkeyDeleted(
        bytes32 indexed id,
        uint256 index,
        bytes pubkey
    );

    /// @notice Emitted when an address is added to the PoR.
    event AddressAdded(
        string addressStr,
        bytes32 indexed operatorPkId,
        ProofType proofType,
        string message,
        bytes proof
    );

    /// @notice Emitted when an address is deleted from the PoR.
    event AddressDeleted(string addressStr);

    /// @notice Emitted when message and proof of an address are replaced.
    event ProofUpdated(string addressStr, string message, bytes proof);

    /// OPERATOR FUNCTIONS ///

    /// @notice Adds multiple addresses sharing one proof type and operator.
    /// @param _addresses Array of addresses in string format.
    /// @param _operatorPkId Zero for `Signature`, a listed id for `TweakData`.
    /// @param _proofType Proof type shared by the batch.
    /// @param _messages Signed message per address; empty for `TweakData`.
    /// @param _proofs Signature or tweak per address; must not be empty.
    function addAddresses(
        string[] calldata _addresses,
        bytes32 _operatorPkId,
        ProofType _proofType,
        string[] calldata _messages,
        bytes[] calldata _proofs
    ) external;

    /// @notice Replaces message and proof of existing addresses; the proof
    /// type and operator pubkey stay as registered.
    /// @param _addresses Array of addresses to update.
    /// @param _messages New signed message per address; empty for `TweakData`.
    /// @param _proofs New signature or tweak per address; must not be empty.
    function updateProofs(
        string[] calldata _addresses,
        string[] calldata _messages,
        bytes[] calldata _proofs
    ) external;

    /// GETTERS ///

    /// @notice Returns the number of addresses in the Proof of Reserve (PoR).
    function getPoRAddressListLength() external view returns (uint256);

    /// @notice Returns data for a given set of addresses.
    /// @dev Unknown addresses yield an empty entry with `Unknown` type.
    /// @param _addresses Array of addresses to get data for.
    function getPoRAddressesData(
        string[] calldata _addresses
    ) external view returns (AddressData[] memory);

    /// @notice Returns addresses data in an inclusive index range.
    /// @dev `_end` is clamped to the last index; empty when out of range.
    /// @param _start Start index.
    /// @param _end End index.
    function getPoRAddressesData(
        uint256 _start,
        uint256 _end
    ) external view returns (AddressData[] memory);

    /// @notice Returns all addresses data.
    function getPoRAddressesData() external view returns (AddressData[] memory);

    /// @notice Returns the number of operator slots, deleted ones included.
    function getOperatorPubkeysCount() external view returns (uint256);

    /// @notice Returns the operator record at `_index`; empty pubkey once
    /// deleted.
    function getOperatorPubkeyData(
        uint256 _index
    ) external view returns (OperatorPubkeyData memory);

    /// @notice Returns the operator record for a pubkey id; empty if unknown.
    /// @return index Position in the operator list.
    /// @return data The operator record.
    function getOperatorPubkeyData(
        bytes32 _id
    ) external view returns (uint256 index, OperatorPubkeyData memory data);
}
