// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {ISarConfig} from "./interfaces/ISarConfig.sol";

/// @title SarConfig
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
/// @custom:oz-upgrades-unsafe-allow external-library-linking
contract SarConfig is ISarConfig, AccessControlDefaultAdminRulesUpgradeable {
    error SarConfig_ZeroAddress();
    error SarConfig_NotInitialFee();
    error SarConfig_FeeNotSet();
    error SarConfig_FeeNotLatest();
    error SarConfig_FeeAlreadyApplicable();
    error SarConfig_ArbiterVersionExpirationWrong();
    error SarConfig_ArbiterPcr0Malformed();
    error SarConfig_FeeUpdateNonceOutOfOrder(uint16 expected, uint16 actual);
    error SarConfig_InvalidSignature();
    error SarConfig_FeeTimestampTooSoon();

    event SarConfig_ApproverChanged(
        address indexed prevVal,
        address indexed newVal
    );

    /// @custom:storage-location erc7201:lombardfinance.storage.SarConfig
    struct SarConfigStorage {
        /// @custom:oz-renamed-from consortium
        address __reserved;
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

    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");

    uint32 private constant MAX_TIME_TILL_EXPIRATION = 31536000; // 1 year

    /// @dev Minimum lead time for a scheduled fee: {addNewFee} refuses a timestamp
    ///      closer than this, so a change is visible on-chain for at least this long
    ///      before it applies (and stays removable for as long). {setInitialFee} is
    ///      exempt — the first fee may be back-dated.
    uint256 public constant FEE_MIN_TIMESTAMP_OFFSET = 12 minutes;

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address initialOwner_,
        uint48 initialOwnerDelay_,
        address approver_
    ) external initializer {
        __AccessControlDefaultAdminRules_init(
            initialOwnerDelay_,
            initialOwner_
        );
        __SarConfig_init(approver_);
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
        uint32 anchorValue_,
        uint16 nonce_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        SarConfigStorage storage $ = _getSarConfigStorage();
        if ($.feeList.length != 0) {
            revert SarConfig_NotInitialFee();
        }
        _addNewFee($, timestamp_, fee_, anchorValue_, nonce_);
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

    /**
     * @inheritdoc ISarConfig
     */
    function addNewFee(
        uint64 timestamp,
        uint32 fee,
        uint32 anchorValue,
        uint16 nonce
    ) external override onlyRole(FEE_MANAGER_ROLE) {
        if (timestamp < block.timestamp + FEE_MIN_TIMESTAMP_OFFSET) {
            revert SarConfig_FeeTimestampTooSoon();
        }
        SarConfigStorage storage $ = _getSarConfigStorage();
        _addNewFee($, timestamp, fee, anchorValue, nonce);
    }

    /**
     * @inheritdoc ISarConfig
     */
    function removeScheduledFee(
        uint16 nonce
    ) external override onlyRole(FEE_MANAGER_ROLE) {
        SarConfigStorage storage $ = _getSarConfigStorage();
        _removeScheduledFee($, nonce);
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

    function __SarConfig_init(address approver_) internal onlyInitializing {
        _changeApprover(approver_);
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
        // No entry predates `timestamp`: degrade to an empty fee, not a revert, so
        // a missing fee epoch never makes a UTXO view unavailable. See bsa/README.md.
        return Fee(0, 0, 0, 0);
    }

    function _addNewFee(
        SarConfigStorage storage $,
        uint64 timestamp,
        uint32 fee,
        uint32 anchorValue,
        uint16 nonce
    ) internal {
        if (
            $.feeList.length > 0 &&
            $.feeList[$.feeList.length - 1].timestamp >= timestamp
        ) {
            revert SarConfig_FeeNotLatest();
        }
        if ($.feeList.length > 0) {
            // Wraps 65535 -> 0 so the sequence never dead-ends on overflow.
            uint16 expectedNonce;
            unchecked {
                expectedNonce = $.feeList[$.feeList.length - 1].nonce + 1;
            }
            if (expectedNonce != nonce) {
                revert SarConfig_FeeUpdateNonceOutOfOrder(expectedNonce, nonce);
            }
        }
        $.feeList.push(Fee(timestamp, fee, nonce, anchorValue));
        emit SarConfig_NewFeeAdded(timestamp, fee, nonce);
    }

    function _removeScheduledFee(
        SarConfigStorage storage $,
        uint16 nonce
    ) internal {
        uint256 len = $.feeList.length;
        if (len == 0) {
            revert SarConfig_FeeNotSet();
        }
        Fee storage scheduled = $.feeList[len - 1];
        // Only a fee nobody could have used yet may be dropped. Once it applies, the
        // Ledger may already have built transactions against it, so what was charged
        // stays on record and a change is a new fee instead.
        if (scheduled.timestamp <= block.timestamp) {
            revert SarConfig_FeeAlreadyApplicable();
        }
        // Naming the nonce makes the caller state which scheduled fee they mean, so
        // a removal cannot take a different entry than the one they read.
        if (scheduled.nonce != nonce) {
            revert SarConfig_FeeUpdateNonceOutOfOrder(scheduled.nonce, nonce);
        }

        uint64 timestamp = scheduled.timestamp;
        uint32 fee = scheduled.fee;
        $.feeList.pop();

        emit SarConfig_ScheduledFeeRemoved(timestamp, fee, nonce);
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
