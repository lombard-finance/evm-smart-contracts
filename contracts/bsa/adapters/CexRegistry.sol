// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {EIP1271SignatureUtils} from "../../libs/EIP1271SignatureUtils.sol";
import {IOffchainControlledRegistry} from "../interfaces/IOffchainControlledRegistry.sol";
import {ICexRegistry} from "../interfaces/ICexRegistry.sol";
import {ISarConfig} from "../interfaces/ISarConfig.sol";

/// @title CEX Registry
/// @author Lombard.Finance
/// @dev Registry that keeps track of CEX master account and their perimeters
/// @custom:security-contact security@lombard.finance
contract CexRegistry is
    IOffchainControlledRegistry,
    ICexRegistry,
    AccessControlDefaultAdminRulesUpgradeable
{
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @custom:storage-location erc7201:lombardfinance.storage.CexRegistry
    struct CexRegistryStorage {
        EnumerableSet.AddressSet defiAccounts;
        mapping(address => address) parentDefiAccounts;
        mapping(address => AuthorizationConfig) configs;
        mapping(address => AuthorizedReport) reports;
        mapping(address => EnumerableSet.AddressSet) accountPerimeter;
        /// @dev Zero means unset: {getTimingParams} falls back to the
        ///      corresponding constant. Same for the two fields below.
        uint256 reportDeliveryTimeframe;
        uint256 proofValidityThreshold;
        uint256 balanceValidityTimeframe;
        /// @dev Last accepted perimeter proof timestamp per sub-account. Each new
        ///      proof must be strictly newer, so an earlier one cannot be replayed
        ///      to pull the member back against later consent.
        mapping(address => uint256) lastPerimeterProofTimestamp;
    }

    error UnknownDeFiAddress();
    error Unauthorized();
    error InvalidProof();
    error DataTooOld();
    error NothingToDo();
    error WrongAddressType();
    error NotSubAccount();
    error InvalidTimeframe();

    /// @dev Defaults and *lower* bounds for the timing parameters — each is an
    ///      assurance to the CEX depositor, so the admin may loosen them in the
    ///      depositor's favour but never tighten below these: a signed proof
    ///      stays usable for at least this long...
    uint256 public constant PROOF_TIMESTAMP_VALIDITY_THRESHOLD = 10 minutes;
    /// @dev ...a balance report backs the account for at least this long...
    uint256 public constant BALANCE_VALIDITY_TIMEFRAME = 600 minutes;
    /// @dev ...and a requested report has at least this long to arrive before
    ///      the account becomes enforceable.
    uint256 public constant REPORT_DELIVERY_EXPECTED_TIMEFRAME =
        REPORT_DELIVERY_MAX_DELAY + 5 hours + 30 minutes;
    /// @dev Max age of a balance report's signed timestamp when it is published:
    ///      a report must be fresh on arrival, not merely still inside its validity
    ///      window, so it cannot land already about to expire. Not admin-tunable.
    ///      The delivery window above is deliberately built on top of it.
    uint256 public constant REPORT_DELIVERY_MAX_DELAY = 30 minutes;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant REPORTER_SETTER_ROLE =
        keccak256("REPORTER_SETTER_ROLE");
    bytes32 public constant REPORTER_ADMIN_ROLE =
        keccak256("REPORTER_ADMIN_ROLE");

    /// @dev Action discriminators for signed proofs — without them one signature
    ///      could satisfy two functions. Public for off-chain signers.
    ///      See bsa/README.md, "CexRegistry".
    bytes32 public constant REGISTER_REPORTER_ACTION =
        keccak256("CexRegistry.registerReporter");
    bytes32 public constant ADD_ACCOUNT_TO_PERIMETER_ACTION =
        keccak256("CexRegistry.addAccountToPerimeter");
    bytes32 public constant UPDATE_BALANCE_ACTION =
        keccak256("CexRegistry.updateBalance");

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.CexRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant CEX_REGISTRY_STORAGE_LOCATION =
        0x27891fae0dbf771e9cc92afc268818e2dd79f22d2d012bd39ae9ff1b6dd85d00;

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// INITIALIZERS ///
    function initialize(
        address defaultAdmin_,
        uint48 initialOwnerDelay_,
        address lombardOperator_,
        address reporterSetter_,
        address reporterAdmin_
    ) external initializer {
        __AccessControl_init();
        __AccessControlDefaultAdminRules_init(
            initialOwnerDelay_,
            defaultAdmin_
        );
        _grantRole(OPERATOR_ROLE, lombardOperator_);
        _grantRole(REPORTER_SETTER_ROLE, reporterSetter_);
        _grantRole(REPORTER_ADMIN_ROLE, reporterAdmin_);
    }

    /// @inheritdoc IOffchainControlledRegistry
    function authorizedReporter(
        address defiAddress
    ) external view returns (address) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.configs[defiAddress].reporter;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function reportValidityTimeframe(
        address defiAddress
    ) external view returns (uint256) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.configs[defiAddress].reportValidityTimeframe;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function balanceStatus(
        address defiAddress
    ) external view returns (AuthorizedReport memory) {
        return _getCexRegistryStorage().reports[defiAddress];
    }

    /// @inheritdoc IOffchainControlledRegistry
    function reporterConfig(
        address defiAddress
    ) external view returns (AuthorizationConfig memory) {
        return _getCexRegistryStorage().configs[defiAddress];
    }

    /// @inheritdoc IOffchainControlledRegistry
    function setOperator(address operator_) external {
        address defiAddress = msg.sender;
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        AuthorizationConfig storage config = $.configs[defiAddress];
        emit OperatorChanged(defiAddress, operator_, config.operator);
        config.operator = operator_;
    }

    /// @inheritdoc ICexRegistry
    function addAccountToPerimeter(
        address defiAddress,
        address subAccount,
        uint256 timestamp,
        bytes calldata proof
    ) external {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        if (
            msg.sender != $.configs[defiAddress].operator &&
            msg.sender != defiAddress
        ) {
            revert Unauthorized();
        }
        if ($.defiAccounts.contains(subAccount)) {
            revert WrongAddressType();
        }
        if (
            (block.timestamp < timestamp) ||
            ((block.timestamp - timestamp) > _proofValidityThreshold($)) ||
            // Strictly monotonic per sub-account, as {updateBalance} is: an
            // earlier-signed proof cannot be replayed over later consent.
            ($.lastPerimeterProofTimestamp[subAccount] >= timestamp)
        ) {
            revert DataTooOld();
        }
        address oldParent = $.parentDefiAccounts[subAccount];
        if (oldParent == defiAddress) {
            revert NothingToDo();
        }
        bytes32 data = keccak256(
            abi.encode(
                ADD_ACCOUNT_TO_PERIMETER_ACTION,
                block.chainid,
                address(this),
                timestamp,
                defiAddress
            )
        );
        if (!_checkProof(data, subAccount, proof)) {
            revert InvalidProof();
        }

        $.lastPerimeterProofTimestamp[subAccount] = timestamp;
        $.accountPerimeter[defiAddress].add(subAccount);
        $.parentDefiAccounts[subAccount] = defiAddress;
        emit SubAccountAdded(subAccount, defiAddress, oldParent);
        if (oldParent != address(0)) {
            $.accountPerimeter[oldParent].remove(subAccount);
            _invalidateReport($, oldParent);
        }
    }

    /// @inheritdoc ICexRegistry
    function removeAccountFromPerimeter(
        address defiAddress,
        address subAccount
    ) external {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        if (
            msg.sender != $.configs[defiAddress].operator &&
            msg.sender != defiAddress
        ) {
            revert Unauthorized();
        }
        if ($.parentDefiAccounts[subAccount] != defiAddress) {
            revert NotSubAccount();
        }
        $.accountPerimeter[defiAddress].remove(subAccount);
        delete $.parentDefiAccounts[subAccount];
        emit SubAccountRemoved(subAccount, defiAddress);
        _invalidateReport($, defiAddress);
    }

    /// @dev Perimeter changed under this account, so its report overstates:
    ///      expire it, kill replay of earlier-signed proofs, and give the
    ///      reporter one non-refreshable grace window before the balance reads
    ///      zero and enforcement can proceed. See bsa/README.md, "CexRegistry".
    function _invalidateReport(
        CexRegistryStorage storage $,
        address account
    ) private {
        AuthorizedReport storage report = $.reports[account];
        report.validUntil = 0;
        report.reportedTimestamp = block.timestamp;
        // Never refreshed while one is pending or lapsed unmet — otherwise
        // perimeter churn could defer enforcement forever.
        if (report.expectedUpdateTimestamp == 0) {
            uint256 ts = block.timestamp + _reportDeliveryTimeframe($);
            report.expectedUpdateTimestamp = ts;
            emit BalanceUpdateRequested(account, ts);
        }
    }

    /// @inheritdoc IOffchainControlledRegistry
    function updateBalance(
        address defiAddress,
        uint256 balance,
        uint256 timestamp,
        bytes calldata proof
    ) external {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        bytes32 data = keccak256(
            abi.encode(
                UPDATE_BALANCE_ACTION,
                block.chainid,
                address(this),
                timestamp,
                defiAddress,
                balance
            )
        );
        if (!_checkProof(data, $.configs[defiAddress].reporter, proof)) {
            revert Unauthorized();
        }
        _updateBalance($, defiAddress, balance, timestamp);
    }

    /// @inheritdoc ICexRegistry
    function subAccountsNumber(
        address defiAddress
    ) external view returns (uint256) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.accountPerimeter[defiAddress].length();
    }

    /// @inheritdoc ICexRegistry
    function subAccounts(
        address defiAddress,
        uint256 start,
        uint256 end
    ) external view returns (address[] memory) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.accountPerimeter[defiAddress].values(start, end);
    }

    /// @inheritdoc IOffchainControlledRegistry
    function requestBalanceUpdate(
        address defiAddress
    ) external onlyRole(OPERATOR_ROLE) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        // Start from the later of now and the report's expiry, so the deadline
        // never lapses unseen while the report is still valid. See bsa/README.md.
        uint256 validUntil = $.reports[defiAddress].validUntil;
        uint256 from = validUntil > block.timestamp
            ? validUntil
            : block.timestamp;
        uint256 ts = from + _reportDeliveryTimeframe($);
        $.reports[defiAddress].expectedUpdateTimestamp = ts;
        emit BalanceUpdateRequested(defiAddress, ts);
    }

    /// @inheritdoc ICexRegistry
    function getTimingParams()
        external
        view
        returns (
            uint256 proofValidityThreshold,
            uint256 balanceValidityTimeframe,
            uint256 reportDeliveryTimeframe
        )
    {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        return (
            _proofValidityThreshold($),
            _balanceValidityTimeframe($),
            _reportDeliveryTimeframe($)
        );
    }

    /// @inheritdoc ICexRegistry
    function setTimingParams(
        uint256 proofValidityThreshold,
        uint256 balanceValidityTimeframe,
        uint256 reportDeliveryTimeframe
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (
            proofValidityThreshold < PROOF_TIMESTAMP_VALIDITY_THRESHOLD ||
            balanceValidityTimeframe < BALANCE_VALIDITY_TIMEFRAME ||
            reportDeliveryTimeframe < REPORT_DELIVERY_EXPECTED_TIMEFRAME
        ) {
            revert InvalidTimeframe();
        }
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        emit TimingParamsChanged(
            _proofValidityThreshold($),
            proofValidityThreshold,
            _balanceValidityTimeframe($),
            balanceValidityTimeframe,
            _reportDeliveryTimeframe($),
            reportDeliveryTimeframe
        );
        $.proofValidityThreshold = proofValidityThreshold;
        $.balanceValidityTimeframe = balanceValidityTimeframe;
        $.reportDeliveryTimeframe = reportDeliveryTimeframe;
    }

    function _proofValidityThreshold(
        CexRegistryStorage storage $
    ) private view returns (uint256) {
        uint256 val = $.proofValidityThreshold;
        return val == 0 ? PROOF_TIMESTAMP_VALIDITY_THRESHOLD : val;
    }

    function _balanceValidityTimeframe(
        CexRegistryStorage storage $
    ) private view returns (uint256) {
        uint256 val = $.balanceValidityTimeframe;
        return val == 0 ? BALANCE_VALIDITY_TIMEFRAME : val;
    }

    function _reportDeliveryTimeframe(
        CexRegistryStorage storage $
    ) private view returns (uint256) {
        uint256 val = $.reportDeliveryTimeframe;
        return val == 0 ? REPORT_DELIVERY_EXPECTED_TIMEFRAME : val;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function registerReporter(
        address defiAddress,
        address reporter,
        uint256 timestamp,
        bytes calldata proof
    ) external onlyRole(REPORTER_SETTER_ROLE) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (
            (block.timestamp < timestamp) ||
            ((block.timestamp - timestamp) > _proofValidityThreshold($))
        ) {
            revert DataTooOld();
        }
        if ($.parentDefiAccounts[defiAddress] != address(0)) {
            revert WrongAddressType();
        }
        bytes32 data = keccak256(
            abi.encode(
                REGISTER_REPORTER_ACTION,
                block.chainid,
                address(this),
                timestamp,
                reporter
            )
        );
        if (!_checkProof(data, defiAddress, proof)) {
            revert Unauthorized();
        }
        $.defiAccounts.add(defiAddress);
        $.configs[defiAddress].reporter = reporter;
        $
            .configs[defiAddress]
            .reportValidityTimeframe = _balanceValidityTimeframe($);
        emit ReporterConfigUpdated(
            defiAddress,
            $.configs[defiAddress].reporter,
            $.configs[defiAddress].reportValidityTimeframe
        );
    }

    /// @inheritdoc IOffchainControlledRegistry
    function unregisterReporter(
        address defiAddress
    ) external onlyRole(REPORTER_ADMIN_ROLE) {
        CexRegistryStorage storage $ = _getCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        $.configs[defiAddress].reporter = address(0);
        emit ReporterConfigUpdated(
            defiAddress,
            $.configs[defiAddress].reporter,
            $.configs[defiAddress].reportValidityTimeframe
        );
    }

    /**
     * Checks the proof provided for addin sub account.
     * @param data The data signed by authority
     * @param authority the account who provided the sig
     * @param sig signatire.
     * @return Boolean value with result of the check: true - successful (the transaction should be allowed),
     *         false - failed (the transaction should be reverted)
     */
    function _checkProof(
        bytes32 data,
        address authority,
        bytes memory sig
    ) internal view returns (bool) {
        return EIP1271SignatureUtils.checkSignature(authority, data, sig);
    }

    function _updateBalance(
        CexRegistryStorage storage $,
        address defiAddress,
        uint256 balance,
        uint256 timestamp
    ) internal {
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        AuthorizedReport storage report = $.reports[defiAddress];
        AuthorizationConfig storage config = $.configs[defiAddress];
        if (
            report.reportedTimestamp >= timestamp ||
            block.timestamp < timestamp ||
            (block.timestamp - timestamp) > REPORT_DELIVERY_MAX_DELAY
        ) {
            revert DataTooOld();
        }

        report.reportedBalance = balance;
        report.reportedTimestamp = timestamp;
        report.validUntil = timestamp + config.reportValidityTimeframe;
        report.expectedUpdateTimestamp = 0;
        emit BalanceUpdated(defiAddress, balance, timestamp);
    }

    function _getCexRegistryStorage()
        private
        pure
        returns (CexRegistryStorage storage $)
    {
        assembly {
            $.slot := CEX_REGISTRY_STORAGE_LOCATION
        }
    }
}
