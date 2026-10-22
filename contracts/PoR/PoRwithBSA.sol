// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {IPoRwithBSA} from "./IPoRwithBSA.sol";

/// @custom:security-contact security@lombard.finance
contract PoRwithBSA is AccessControlUpgradeable, IPoRwithBSA {
    /// DECLARATIONS ///

    /// @dev Stored form of {AddressData}; the proof type is derived from
    /// `operatorSlot` so a `Signature` entry leaves that slot untouched.
    struct AddressRecord {
        string addressStr;
        /// @dev operator position + 1 for `TweakData`, zero for `Signature`
        uint32 operatorSlot;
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
        /// @notice Address position + 1 by address string.
        mapping(string => uint256) addressIndex;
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

    /// @notice Deletes multiple addresses from the Proof of Reserve (PoR).
    /// @dev Non-existing addresses are ignored.
    /// @param _addresses Array of addresses to delete from the PoR.
    function deleteAddresses(
        string[] calldata _addresses
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        PORStorage storage $ = _getPORStorage();

        uint256 length = $.addressData.length;
        for (uint256 i; i < _addresses.length; ) {
            string calldata _address = _addresses[i];
            uint256 index = $.addressIndex[_address];
            if (index != 0) {
                AddressRecord storage record = $.addressData[index - 1];
                if (record.operatorSlot != 0) {
                    $
                        .operators[record.operatorSlot - 1]
                        .derivedAddressesCount--;
                }
                if (index != length) {
                    // move the last entry into the freed slot
                    record = $.addressData[length - 1];
                    $.addressData[index - 1] = record;
                    $.addressIndex[record.addressStr] = index;
                }
                $.addressData.pop();
                delete $.addressIndex[_address];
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
        ProofType _proofType,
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
        uint32 operatorSlot = _checkProofType($, _operatorPkId, _proofType);

        for (uint256 i; i < _addresses.length; ) {
            _addAddress(
                $,
                _addresses[i],
                _operatorPkId,
                operatorSlot,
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
            uint256 index = $.addressIndex[_addresses[i]];
            if (index == 0) {
                revert AddressDoesNotExist(_addresses[i]);
            }
            AddressRecord storage record = $.addressData[index - 1];
            _checkMessageAndProof(
                _addresses[i],
                _proofTypeOf(record),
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
            uint256 index = $.addressIndex[_addresses[i]];
            if (index != 0) {
                data[i] = _toAddressData($.addressData[index - 1]);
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
            data[i] = _toAddressData($.addressData[_start]);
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
            data[i] = _toAddressData($.addressData[i]);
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

    /// @dev Reverts unless the proof type and operator id agree; returns
    /// the operator position + 1 for `TweakData`, zero otherwise.
    function _checkProofType(
        PORStorage storage $,
        bytes32 _operatorPkId,
        ProofType _proofType
    ) internal view returns (uint32) {
        if (_proofType == ProofType.Signature) {
            if (_operatorPkId != bytes32(0)) {
                revert ProofTypeOperatorMismatch(_proofType, _operatorPkId);
            }
            return 0;
        }
        if (_proofType == ProofType.TweakData) {
            if (_operatorPkId == bytes32(0)) {
                revert ProofTypeOperatorMismatch(_proofType, _operatorPkId);
            }
            uint256 slot = $.operatorIndex[_operatorPkId];
            if (slot == 0) {
                revert InvalidOperatorPubkeyId(_operatorPkId);
            }
            return uint32(slot);
        }
        revert InvalidProofType();
    }

    /// @dev Validates and stores one address entry.
    function _addAddress(
        PORStorage storage $,
        string calldata _addressStr,
        bytes32 _operatorPkId,
        uint32 _operatorSlot,
        string calldata _message,
        bytes calldata _proof
    ) internal {
        if ($.addressIndex[_addressStr] != 0) {
            revert AddressAlreadyExists(_addressStr);
        }
        ProofType proofType = _operatorSlot == 0
            ? ProofType.Signature
            : ProofType.TweakData;
        _checkMessageAndProof(_addressStr, proofType, _message, _proof);

        $.addressData.push(
            AddressRecord({
                addressStr: _addressStr,
                operatorSlot: _operatorSlot,
                message: _message,
                proof: _proof
            })
        );
        $.addressIndex[_addressStr] = $.addressData.length; // index + 1
        emit AddressAdded(
            _addressStr,
            _operatorPkId,
            proofType,
            _message,
            _proof
        );
    }

    /// @dev Proof type of a stored record, see {AddressRecord}.
    function _proofTypeOf(
        AddressRecord storage _record
    ) internal view returns (ProofType) {
        return
            _record.operatorSlot == 0
                ? ProofType.Signature
                : ProofType.TweakData;
    }

    /// @dev Builds the external view of a stored record.
    function _toAddressData(
        AddressRecord storage _record
    ) internal view returns (AddressData memory data) {
        data.addressStr = _record.addressStr;
        data.proofType = _proofTypeOf(_record);
        if (_record.operatorSlot != 0) {
            data.operatorIndex = _record.operatorSlot - 1;
        }
        data.message = _record.message;
        data.proof = _record.proof;
    }

    /// @dev `Signature` needs a message, `TweakData` must have none;
    /// the proof is never empty.
    function _checkMessageAndProof(
        string calldata _addressStr,
        ProofType _proofType,
        string calldata _message,
        bytes calldata _proof
    ) internal pure {
        bool hasMessage = bytes(_message).length != 0;
        if (hasMessage != (_proofType == ProofType.Signature)) {
            revert InvalidMessage(_addressStr, _message);
        }
        if (_proof.length == 0) {
            revert InvalidProof(_addressStr, _proof);
        }
    }

    /// @dev Returns the storage reference.
    function _getPORStorage() internal pure returns (PORStorage storage $) {
        assembly {
            $.slot := POR_STORAGE_LOCATION
        }
    }
}
