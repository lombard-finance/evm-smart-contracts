// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {INotaryConsortium} from "../consortium/INotaryConsortium.sol";
import {ISarConfig} from "./interfaces/ISarConfig.sol";
import "./libraries/BsaAssets.sol";

/// @custom:oz-upgrades-unsafe-allow external-library-linking
contract SarConfig is
    ISarConfig,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable
{
    error SarConfig_ZeroAddress();
    error SarConfig_NotInitialFee();
    error SarConfig_FeeNotSet();
    error SarConfig_FeeNotLatest();
    error SarConfig_ArbiterVersionExpirationWrong();
    error SarConfig_ArbiterPcr0Malformed();
    error SarConfig_FeeUpdateNonceOutOfOrder(uint16 expected, uint16 actual);
    error SarConfig_InvalidSignature();

    event SarConfig_ConsortiumChanged(
        address indexed prevVal,
        address indexed newVal
    );
    event SarConfig_ApproverChanged(
        address indexed prevVal,
        address indexed newVal
    );

    struct SarConfigStorage {
        INotaryConsortium consortium;
        Fee[] feeList;
        mapping(bytes32 => ArbiterVersion) arbiterVersions;
        /// @notice The address that acts as an approver for adding a new arbiter SW version.
        address approver;
        // Cooperative unlock fee parameters: total = constant + perDeposit * utxoCount.
        // Charged in wei by the SmartAccountsRegistry on cooperative unlock paths.
        uint256 cooperativeUnlockConstantFee;
        uint256 cooperativeUnlockPerDepositFee;
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.SarConfig")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SAR_CONFIG_STORAGE_LOCATION =
        0xf30bb10079f5617e6366c996e2f4209d29037d02e36eeac0e204be30dd23e100;

    bytes32 public constant DATA_VERIFIER_ROLE =
        keccak256("DATA_VERIFIER_ROLE");

    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");

    uint32 private constant MAX_TIME_TILL_EXPIRATION = 31536000; // 1 year

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address initialOwner_,
        uint48 initialOwnerDelay_,
        address consortium_,
        address approver_
    ) external initializer {
        __AccessControlDefaultAdminRules_init(
            initialOwnerDelay_,
            initialOwner_
        );
        __ReentrancyGuard_init();
        __SarConfig_init(consortium_, approver_);
    }

    function changeConsortium(
        address newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeConsortium(newVal);
    }

    function consortium() external view returns (INotaryConsortium) {
        return _getSarConfigStorage().consortium;
    }

    /// @notice Change Approver to claim on an arbitrary address
    function changeApprover(
        address newApprover_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeApprover(newApprover_);
    }

    function approver() external view returns (address) {
        return _getSarConfigStorage().approver;
    }

    /**
     * Sets initial fee.
     * @param timestamp_ the timestamp when this fee becomes applicable.
     * @param fee_ the fee.
     *
     */
    function setInitialFee(
        uint64 timestamp_,
        uint32 fee_,
        uint16 nonce_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        SarConfigStorage storage $ = _getSarConfigStorage();
        if ($.feeList.length != 0) {
            revert SarConfig_NotInitialFee();
        }
        _addNewFee($, timestamp_, fee_, nonce_);
    }

    /**
     * @inheritdoc ISarConfig
     */
    function getFeeHistory() external view returns (Fee[] memory) {
        return _getSarConfigStorage().feeList;
    }

    /**
     * @inheritdoc ISarConfig
     */
    function getFee(
        uint64 timestamp
    ) external view override returns (Fee memory fee) {
        return _getFee(_getSarConfigStorage(), timestamp);
    }

    /**
     * @inheritdoc ISarConfig
     */
    function getCurrentFee() external view returns (Fee memory) {
        return _getFee(_getSarConfigStorage(), uint64(block.timestamp));
    }

    function addNewFee(
        bytes calldata rawPayload,
        bytes calldata proof
    ) external {
        return _addNewFee(rawPayload, proof);
    }

    function getArbiterVersion(
        bytes calldata pcr0_
    ) external view returns (ArbiterVersion memory version) {
        return _getSarConfigStorage().arbiterVersions[keccak256(pcr0_)];
    }

    function setArbiterVersion(
        ArbiterVersion calldata version_
    ) external override {
        _verifyArbiterVersion(version_);
        return _setArbiterVersion(_getSarConfigStorage(), version_);
    }

    /// @inheritdoc ISarConfig
    function changeCooperativeUnlockFee(
        uint256 newConstantFee,
        uint256 newPerDepositFee
    ) external override onlyRole(FEE_MANAGER_ROLE) {
        SarConfigStorage storage $ = _getSarConfigStorage();
        $.cooperativeUnlockConstantFee = newConstantFee;
        $.cooperativeUnlockPerDepositFee = newPerDepositFee;
        emit SarConfig_CooperativeUnlockFeeChanged(
            newConstantFee,
            newPerDepositFee
        );
    }

    /// @inheritdoc ISarConfig
    function getCooperativeUnlockFee(
        uint256 utxoCount_
    ) external view override returns (uint256) {
        SarConfigStorage storage $ = _getSarConfigStorage();
        return
            $.cooperativeUnlockConstantFee +
            $.cooperativeUnlockPerDepositFee *
            utxoCount_;
    }

    function __SarConfig_init(
        address consortium_,
        address approver_
    ) internal onlyInitializing {
        _changeConsortium(consortium_);
        _changeApprover(approver_);
    }

    /// @dev not zero
    function _changeConsortium(address newVal) internal {
        if (newVal == address(0)) {
            revert SarConfig_ZeroAddress();
        }
        SarConfigStorage storage $ = _getSarConfigStorage();
        emit SarConfig_ConsortiumChanged(address($.consortium), newVal);
        $.consortium = INotaryConsortium(newVal);
    }

    function _changeApprover(address newVal) internal {
        if (newVal == address(0)) {
            revert SarConfig_ZeroAddress();
        }
        SarConfigStorage storage $ = _getSarConfigStorage();
        emit SarConfig_ApproverChanged(address($.approver), newVal);
        $.approver = newVal;
    }

    function _getFee(
        SarConfigStorage storage $,
        uint64 timestamp
    ) internal view returns (Fee memory) {
        if ($.feeList.length == 0) {
            revert SarConfig_FeeNotSet();
        }
        for (uint256 i = $.feeList.length - 1; i < type(uint256).max; ) {
            Fee storage fee = $.feeList[i];
            if (fee.timestamp <= timestamp) {
                return fee;
            }
            unchecked {
                i--;
            }
        }
        if (timestamp == 0) {
            return Fee(0, 0, 0);
        }
        revert SarConfig_FeeNotSet();
    }

    function _addNewFee(
        SarConfigStorage storage $,
        uint64 timestamp,
        uint32 fee,
        uint16 nonce
    ) internal {
        if (
            $.feeList.length > 0 &&
            $.feeList[$.feeList.length - 1].timestamp >= timestamp
        ) {
            revert SarConfig_FeeNotLatest();
        }
        if (
            $.feeList.length > 0 &&
            $.feeList[$.feeList.length - 1].nonce + 1 != nonce
        ) {
            revert SarConfig_FeeUpdateNonceOutOfOrder(
                $.feeList[$.feeList.length - 1].nonce + 1,
                nonce
            );
        }
        $.feeList.push(Fee(timestamp, fee, nonce));
        emit SarConfig_NewFeeAdded(timestamp, fee, nonce);
    }

    function _addNewFee(
        bytes calldata rawPayload,
        bytes calldata proof
    ) internal {
        BsaAssets.FeeUpdatedMsg memory data = BsaAssets.decodeMinerFeeUpdateMsg(
            rawPayload
        );
        SarConfigStorage storage $ = _getSarConfigStorage();
        bytes32 payloadHash = sha256(rawPayload);
        $.consortium.checkProof(payloadHash, proof);
        _addNewFee($, data.timestamp, data.fee, data.nonce);
    }

    function _setArbiterVersion(
        SarConfigStorage storage $,
        ArbiterVersion memory version_
    ) internal {
        if (version_.pcr0.length != 48) {
            revert SarConfig_ArbiterPcr0Malformed();
        }
        bytes32 key = keccak256(version_.pcr0);
        ArbiterVersion storage oldData = $.arbiterVersions[key];
        if (
            oldData.expiration > version_.expiration ||
            ((block.timestamp + MAX_TIME_TILL_EXPIRATION) < version_.expiration)
        ) {
            revert SarConfig_ArbiterVersionExpirationWrong();
        }
        $.arbiterVersions[key] = version_;
        emit SarConfig_ArbiterVersionSet(
            version_.semver,
            key,
            version_.pcr0,
            version_.expiration
        );
    }

    function _verifyArbiterVersion(
        ArbiterVersion calldata version_
    ) internal view {
        SarConfigStorage storage $ = _getSarConfigStorage();
        bytes32 data = keccak256(
            abi.encodePacked(
                version_.semver,
                version_.expiration,
                version_.pcr0
            )
        );
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(
            data,
            version_.signature
        );
        // ignore if bad signature
        if (err != ECDSA.RecoverError.NoError) {
            revert SarConfig_InvalidSignature();
        }
        // if signer doesn't match consider data invalid
        if (signer != $.approver) {
            revert SarConfig_InvalidSignature();
        }
    }

    function _getSarConfigStorage()
        private
        pure
        returns (SarConfigStorage storage $)
    {
        assembly {
            $.slot := SAR_CONFIG_STORAGE_LOCATION
        }
    }
}
