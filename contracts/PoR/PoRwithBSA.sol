// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";
import {IPoRwithBSA} from "./IPoRwithBSA.sol";

/// @custom:security-contact security@lombard.finance
contract PoRwithBSA is AccessControlUpgradeable, IPoRwithBSA {
    /// DECLARATIONS ///

    /// @dev Stored form of {AddressData}. `Signing` entries leave the packed
    /// slot and `vaultKey` at zero; vault accounts keep no proof of their own.
    struct AddressRecord {
        string addressStr;
        /// @dev operator position + 1; zero for `Signing`
        uint32 operatorSlot;
        /// @dev {AddressType} of a derived entry; zero for `Signing`
        uint8 derivedType;
        /// @dev `BSAVault` only: number of linked accounts
        uint32 accountsCount;
        /// @dev vault accounts only: key of the vault entry
        bytes32 vaultKey;
        string message;
        bytes proof;
    }

    /// @custom:storage-location erc7201:lombardfinance.storage.PoRwithBSA
    struct PORStorage {
        /// @notice Operator pubkeys; deleted ones stay as empty slots.
        OperatorPubkeyData[] operators;
        /// @notice Operator position + 1 by id (keccak256 of the pubkey).
        mapping(bytes32 => uint256) operatorIndex;
        /// @notice Data associated to each address.
        AddressRecord[] addressData;
        /// @notice Address position + 1 by key (keccak256 of the string).
        mapping(bytes32 => uint256) addressIndex;
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.PoRwithBSA")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 constant POR_STORAGE_LOCATION =
        0xedff3d318cff1b4533f0d8a8e2e3fa20c81fefd4f6c64fe9b29aa862c4098900;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    /// CONSTRUCTOR AND INITIALIZERS ///

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address _owner) public initializer {
        __AccessControl_init();
        _grantRole(DEFAULT_ADMIN_ROLE, _owner);
    }

    /// ADMIN FUNCTIONS ///

    /// @notice Adds an operator pubkey to the Proof of Reserve (PoR).
    /// @param _pubkey Uncompressed (65-byte) operator pubkey.
    function addOperatorPubkey(
        bytes calldata _pubkey
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_pubkey.length != 65) {
            revert InvalidOperatorPubkey();
        }
        PORStorage storage $ = _getPORStorage();
        bytes32 id = keccak256(_pubkey);
        if ($.operatorIndex[id] != 0) {
            revert OperatorPubkeyAlreadyExists(_pubkey);
        }
        $.operators.push(
            OperatorPubkeyData({pubkey: _pubkey, derivedAddressesCount: 0})
        );
        $.operatorIndex[id] = $.operators.length;
        emit OperatorPubkeyAdded(id, $.operators.length - 1, _pubkey);
    }

    /// @notice Deletes an operator pubkey; its list slot is kept empty so
    /// stored operator indexes stay valid.
    /// @param _pubkey Operator pubkey to delete.
    function deleteOperatorPubkey(
        bytes calldata _pubkey
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        PORStorage storage $ = _getPORStorage();
        bytes32 id = keccak256(_pubkey);
        uint256 index = $.operatorIndex[id];
        if (index == 0) {
            revert OperatorPubkeyDoesNotExist(_pubkey);
        }
        if ($.operators[index - 1].derivedAddressesCount != 0) {
            revert OperatorPubkeyCannotBeDeleted();
        }
        delete $.operators[index - 1];
        delete $.operatorIndex[id];
        emit OperatorPubkeyDeleted(id, index - 1, _pubkey);
    }

    /// @notice Deletes multiple addresses of any type, vault accounts
    /// included, from the Proof of Reserve (PoR).
    /// @dev Non-existing addresses are ignored; a vault must have no
    /// linked accounts left, so list them before it or in an earlier call.
    /// @param _addresses Array of addresses to delete from the PoR.
    function deleteAddresses(
        string[] calldata _addresses
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        PORStorage storage $ = _getPORStorage();

        uint256 length = $.addressData.length;
        for (uint256 i; i < _addresses.length; ) {
            string calldata _address = _addresses[i];
            bytes32 key = keccak256(bytes(_address));
            uint256 index = $.addressIndex[key];
            if (index != 0) {
                AddressRecord storage record = $.addressData[index - 1];
                if (record.accountsCount != 0) {
                    revert VaultHasAccounts(_address);
                }
                if (record.vaultKey != bytes32(0)) {
                    $
                        .addressData[$.addressIndex[record.vaultKey] - 1]
                        .accountsCount--;
                }
                if (record.operatorSlot != 0) {
                    $
                        .operators[record.operatorSlot - 1]
                        .derivedAddressesCount--;
                }
                if (index != length) {
                    // move the last entry into the freed slot
                    record = $.addressData[length - 1];
                    $.addressData[index - 1] = record;
                    $.addressIndex[keccak256(bytes(record.addressStr))] = index;
                }
                $.addressData.pop();
                delete $.addressIndex[key];
                emit AddressDeleted(_address);

                unchecked {
                    length--;
                }
            }
            unchecked {
                ++i;
            }
        }
    }

    /// OPERATOR FUNCTIONS ///

    /// @inheritdoc IPoRwithBSA
    function addAddresses(
        string[] calldata _addresses,
        bytes32 _operatorPkId,
        AddressType[] calldata _types,
        string[] calldata _messages,
        bytes[] calldata _proofs
    ) external onlyRole(OPERATOR_ROLE) {
        if (
            _addresses.length != _types.length ||
            _addresses.length != _messages.length ||
            _addresses.length != _proofs.length
        ) {
            revert ArrayLengthMismatch();
        }

        PORStorage storage $ = _getPORStorage();
        uint32 operatorSlot = _operatorSlotOf($, _operatorPkId);

        for (uint256 i; i < _addresses.length; ) {
            _addAddress(
                $,
                _addresses[i],
                _operatorPkId,
                operatorSlot,
                _types[i],
                _messages[i],
                _proofs[i]
            );
            unchecked {
                ++i;
            }
        }
        if (operatorSlot != 0) {
            $.operators[operatorSlot - 1].derivedAddressesCount += _addresses
                .length;
        }
    }

    /// @inheritdoc IPoRwithBSA
    function addVaultAccounts(
        string calldata _vault,
        string[] calldata _addresses,
        AddressType[] calldata _types
    ) external onlyRole(OPERATOR_ROLE) {
        if (_addresses.length != _types.length) {
            revert ArrayLengthMismatch();
        }

        PORStorage storage $ = _getPORStorage();
        bytes32 vaultKey = keccak256(bytes(_vault));
        uint256 vaultIndex = $.addressIndex[vaultKey];
        if (vaultIndex == 0) {
            revert AddressDoesNotExist(_vault);
        }
        AddressRecord storage vault = $.addressData[vaultIndex - 1];
        if (vault.derivedType != uint8(AddressType.BSAVault)) {
            revert InvalidAddressType(_vault, _addressTypeOf(vault));
        }

        for (uint256 i; i < _addresses.length; ) {
            _addVaultAccount(
                $,
                _vault,
                vaultKey,
                vault.operatorSlot,
                _addresses[i],
                _types[i]
            );
            unchecked {
                ++i;
            }
        }
        vault.accountsCount += SafeCast.toUint32(_addresses.length);
        $.operators[vault.operatorSlot - 1].derivedAddressesCount += _addresses
            .length;
    }

    /// @inheritdoc IPoRwithBSA
    function updateProofs(
        string[] calldata _addresses,
        string[] calldata _messages,
        bytes[] calldata _proofs
    ) external onlyRole(OPERATOR_ROLE) {
        if (
            _addresses.length != _messages.length ||
            _addresses.length != _proofs.length
        ) {
            revert ArrayLengthMismatch();
        }

        PORStorage storage $ = _getPORStorage();

        for (uint256 i; i < _addresses.length; ) {
            uint256 index = $.addressIndex[keccak256(bytes(_addresses[i]))];
            if (index == 0) {
                revert AddressDoesNotExist(_addresses[i]);
            }
            AddressRecord storage record = $.addressData[index - 1];
            if (record.vaultKey != bytes32(0)) {
                revert VaultAccountNotUpdatable(_addresses[i]);
            }
            _checkMessageAndProof(
                _addresses[i],
                _addressTypeOf(record),
                _messages[i],
                _proofs[i]
            );
            record.message = _messages[i];
            record.proof = _proofs[i];
            emit ProofUpdated(_addresses[i], _messages[i], _proofs[i]);
            unchecked {
                ++i;
            }
        }
    }

    /// GETTERS ///

    /// @inheritdoc IPoRwithBSA
    function getPoRAddressListLength() external view returns (uint256) {
        return _getPORStorage().addressData.length;
    }

    /// @inheritdoc IPoRwithBSA
    function getPoRAddressesData(
        string[] calldata _addresses
    ) external view returns (AddressData[] memory) {
        PORStorage storage $ = _getPORStorage();

        AddressData[] memory data = new AddressData[](_addresses.length);
        for (uint256 i; i < _addresses.length; ) {
            uint256 index = $.addressIndex[keccak256(bytes(_addresses[i]))];
            if (index != 0) {
                data[i] = _toAddressData($, $.addressData[index - 1]);
            }
            unchecked {
                ++i;
            }
        }
        return data;
    }

    /// @inheritdoc IPoRwithBSA
    function getPoRAddressesData(
        uint256 _start,
        uint256 _end
    ) external view returns (AddressData[] memory) {
        PORStorage storage $ = _getPORStorage();

        if (_end >= $.addressData.length) {
            // underflows to max on an empty list, caught below
            unchecked {
                _end = $.addressData.length - 1;
            }
        }
        if (_start > _end || $.addressData.length == 0) {
            return new AddressData[](0);
        }

        AddressData[] memory data = new AddressData[](_end - _start + 1);
        for (uint256 i; _start <= _end; ) {
            data[i] = _toAddressData($, $.addressData[_start]);
            unchecked {
                ++i;
                ++_start;
            }
        }
        return data;
    }

    /// @inheritdoc IPoRwithBSA
    function getPoRAddressesData()
        external
        view
        returns (AddressData[] memory)
    {
        PORStorage storage $ = _getPORStorage();

        AddressData[] memory data = new AddressData[]($.addressData.length);
        for (uint256 i; i < data.length; ) {
            data[i] = _toAddressData($, $.addressData[i]);
            unchecked {
                ++i;
            }
        }
        return data;
    }

    /// @inheritdoc IPoRwithBSA
    function getOperatorPubkeysCount() external view returns (uint256) {
        return _getPORStorage().operators.length;
    }

    /// @inheritdoc IPoRwithBSA
    function getOperatorPubkeyData(
        uint256 _index
    ) external view returns (OperatorPubkeyData memory) {
        return _getPORStorage().operators[_index];
    }

    /// @inheritdoc IPoRwithBSA
    function getOperatorPubkeyData(
        bytes32 _id
    ) external view returns (uint256 index, OperatorPubkeyData memory data) {
        PORStorage storage $ = _getPORStorage();
        index = $.operatorIndex[_id];
        if (index != 0) {
            index -= 1;
            data = $.operators[index];
        }
    }

    /// INTERNAL FUNCTIONS ///

    /// @dev Resolves an operator id to its position + 1; zero id gives
    /// zero, unknown id reverts.
    function _operatorSlotOf(
        PORStorage storage $,
        bytes32 _operatorPkId
    ) internal view returns (uint32) {
        if (_operatorPkId == bytes32(0)) {
            return 0;
        }
        uint256 slot = $.operatorIndex[_operatorPkId];
        if (slot == 0) {
            revert InvalidOperatorPubkeyId(_operatorPkId);
        }
        return uint32(slot);
    }

    /// @dev Validates and stores one `Signing` or `BSAVault` entry.
    function _addAddress(
        PORStorage storage $,
        string calldata _addressStr,
        bytes32 _operatorPkId,
        uint32 _operatorSlot,
        AddressType _type,
        string calldata _message,
        bytes calldata _proof
    ) internal {
        bytes32 key = keccak256(bytes(_addressStr));
        if ($.addressIndex[key] != 0) {
            revert AddressAlreadyExists(_addressStr);
        }
        if (_type != AddressType.Signing && _type != AddressType.BSAVault) {
            revert InvalidAddressType(_addressStr, _type);
        }
        if ((_type == AddressType.Signing) != (_operatorSlot == 0)) {
            revert AddressTypeOperatorMismatch(
                _addressStr,
                _type,
                _operatorPkId
            );
        }
        _checkMessageAndProof(_addressStr, _type, _message, _proof);

        $.addressData.push(
            AddressRecord({
                addressStr: _addressStr,
                operatorSlot: _operatorSlot,
                derivedType: _operatorSlot == 0 ? 0 : uint8(_type),
                accountsCount: 0,
                vaultKey: bytes32(0),
                message: _message,
                proof: _proof
            })
        );
        $.addressIndex[key] = $.addressData.length; // index + 1
        emit AddressAdded(_addressStr, _operatorPkId, _type, _message, _proof);
    }

    /// @dev Validates and stores one vault account entry.
    function _addVaultAccount(
        PORStorage storage $,
        string calldata _vault,
        bytes32 _vaultKey,
        uint32 _operatorSlot,
        string calldata _addressStr,
        AddressType _type
    ) internal {
        bytes32 key = keccak256(bytes(_addressStr));
        if ($.addressIndex[key] != 0) {
            revert AddressAlreadyExists(_addressStr);
        }
        if (
            _type != AddressType.BSARebalanceChallenge &&
            _type != AddressType.BSAUnlockingTimelock &&
            _type != AddressType.BSAUnlockingChallenge
        ) {
            revert InvalidAddressType(_addressStr, _type);
        }

        $.addressData.push(
            AddressRecord({
                addressStr: _addressStr,
                operatorSlot: _operatorSlot,
                derivedType: uint8(_type),
                accountsCount: 0,
                vaultKey: _vaultKey,
                message: "",
                proof: ""
            })
        );
        $.addressIndex[key] = $.addressData.length; // index + 1
        emit VaultAccountAdded(_addressStr, _vault, _type);
    }

    /// @dev `Signing` needs a message, derived entries must have none;
    /// the proof is never empty.
    function _checkMessageAndProof(
        string calldata _addressStr,
        AddressType _type,
        string calldata _message,
        bytes calldata _proof
    ) internal pure {
        bool hasMessage = bytes(_message).length != 0;
        if (hasMessage != (_type == AddressType.Signing)) {
            revert InvalidMessage(_addressStr, _message);
        }
        if (_proof.length == 0) {
            revert InvalidProof(_addressStr, _proof);
        }
    }

    /// @dev Address type of a stored record, see {AddressRecord}.
    function _addressTypeOf(
        AddressRecord storage _record
    ) internal view returns (AddressType) {
        return
            _record.operatorSlot == 0
                ? AddressType.Signing
                : AddressType(_record.derivedType);
    }

    /// @dev Builds the external view of a stored record; vault accounts
    /// borrow the vault's position and tweak.
    function _toAddressData(
        PORStorage storage $,
        AddressRecord storage _record
    ) internal view returns (AddressData memory data) {
        data.addressStr = _record.addressStr;
        data.addressType = _addressTypeOf(_record);
        if (_record.operatorSlot != 0) {
            data.operatorIndex = _record.operatorSlot - 1;
        }
        data.message = _record.message;
        if (_record.vaultKey != bytes32(0)) {
            uint256 vaultIndex = $.addressIndex[_record.vaultKey] - 1;
            data.vaultIndex = uint32(vaultIndex);
            data.proof = $.addressData[vaultIndex].proof;
        } else {
            data.proof = _record.proof;
        }
    }

    /// @dev Returns the storage reference.
    function _getPORStorage() internal pure returns (PORStorage storage $) {
        assembly {
            $.slot := POR_STORAGE_LOCATION
        }
    }
}
