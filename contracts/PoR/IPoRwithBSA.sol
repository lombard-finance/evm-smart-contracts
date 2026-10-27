// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title Proof of Reserve with BSA vault support
/// @notice Lists reserve addresses with a proof of ownership: a signed
/// message for keys Lombard holds, or the tweak that derives a BSA vault
/// and its accounts from a listed operator pubkey.
/// @dev Address strings are stored and matched byte for byte. Bech32
/// addresses are case-insensitive, so the operator must not list one that
/// differs from a listed address only in letter case.
/// @custom:security-contact security@lombard.finance
interface IPoRwithBSA {
    /// @notice Kind of a PoR address; tells how ownership is proven and,
    /// for BSA accounts, which derivation applies to the tweak.
    enum AddressType {
        /// @dev never stored; marks a missing entry in getters
        Unknown,
        /// @dev `proof` is a signature of `message` by the address key
        Signing,
        /// @dev vault address derived from an operator key and `proof`
        BSAVault,
        /// @dev rebalance challenge account of a vault; shares its operator
        /// key and tweak
        BSARebalanceChallenge,
        /// @dev unlocking timelock account of a vault; shares its operator
        /// key and tweak
        BSAUnlockingTimelock,
        /// @dev unlocking challenge account of a vault; shares its operator
        /// key and tweak
        BSAUnlockingChallenge
    }

    struct AddressData {
        string addressStr;
        AddressType addressType;
        /// @dev position in the operator list; zero for `Signing`
        uint32 operatorIndex;
        /// @dev list position of the vault for vault accounts
        uint32 vaultIndex;
        /// @dev signed message for `Signing`, empty otherwise
        string message;
        /// @dev signature or tweak; vault accounts show the vault's tweak
        bytes proof;
    }

    struct OperatorPubkeyData {
        /// @dev uncompressed (65-byte) pubkey; empty once deleted
        bytes pubkey;
        /// @notice Number of addresses derived from this pubkey.
        uint256 derivedAddressesCount;
    }

    /// @notice Error thrown when the lengths of the arrays do not match.
    error ArrayLengthMismatch();

    /// @notice Error thrown when the address already exists.
    error AddressAlreadyExists(string addressStr);

    /// @notice Error thrown when the address does not exist.
    error AddressDoesNotExist(string addressStr);

    /// @notice Error thrown when the address type is not allowed in the
    /// call, or the target of {addVaultAccounts} is not a `BSAVault`.
    error InvalidAddressType(string addressStr, AddressType addressType);

    /// @notice Error thrown when a `Signing` address comes with an operator
    /// pubkey id, or a `BSAVault` without.
    error AddressTypeOperatorMismatch(
        string addressStr,
        AddressType addressType,
        bytes32 operatorPkId
    );

    /// @notice Error thrown when a `Signing` message is empty or a derived
    /// address carries one.
    error InvalidMessage(string addressStr, string message);

    /// @notice Error thrown when the proof is empty.
    error InvalidProof(string addressStr, bytes proof);

    /// @notice Error thrown when a vault still has linked accounts.
    error VaultHasAccounts(string addressStr);

    /// @notice Error thrown when updating a vault account, whose proof is
    /// the vault's.
    error VaultAccountNotUpdatable(string addressStr);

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
        AddressType addressType,
        string message,
        bytes proof
    );

    /// @notice Emitted when a vault account is added to the PoR.
    event VaultAccountAdded(
        string addressStr,
        string vaultAddress,
        AddressType addressType
    );

    /// @notice Emitted when an address is deleted from the PoR.
    event AddressDeleted(string addressStr);

    /// @notice Emitted when message and proof of an address are replaced.
    event ProofUpdated(string addressStr, string message, bytes proof);

    /// OPERATOR FUNCTIONS ///

    /// @notice Adds multiple `Signing` addresses, or `BSAVault` addresses
    /// derived from one operator pubkey.
    /// @dev Duplicates are detected by exact string only; the caller must
    /// not re-add a listed address in a different letter case.
    /// @param _addresses Array of addresses in string format.
    /// @param _operatorPkId Zero for `Signing`, a listed id for `BSAVault`.
    /// @param _types Address type per address.
    /// @param _messages Signed message per address; empty for `BSAVault`.
    /// @param _proofs Signature or tweak per address; must not be empty.
    function addAddresses(
        string[] calldata _addresses,
        bytes32 _operatorPkId,
        AddressType[] calldata _types,
        string[] calldata _messages,
        bytes[] calldata _proofs
    ) external;

    /// @notice Adds `BSARebalanceChallenge`, `BSAUnlockingTimelock` or
    /// `BSAUnlockingChallenge` accounts of a listed vault; they
    /// share its operator pubkey and tweak.
    /// @dev Duplicates are detected by exact string only; the caller must
    /// not re-add a listed address in a different letter case.
    /// @param _vault Address of a listed `BSAVault`, exactly as it was stored.
    /// @param _addresses Array of account addresses in string format.
    /// @param _types Account type per address.
    function addVaultAccounts(
        string calldata _vault,
        string[] calldata _addresses,
        AddressType[] calldata _types
    ) external;

    /// @notice Replaces message and proof of `Signing` or `BSAVault` addresses;
    /// the type and operator pubkey stay as registered.
    /// @param _addresses Array of addresses to update.
    /// @param _messages New signed message per address; empty for `BSAVault`.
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
