// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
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

    struct TeeCexRegistryStorage {
        EnumerableSet.AddressSet defiAccounts;
        mapping(address => address) parentDefiAccounts;
        mapping(address => AuthorizationConfig) configs;
        mapping(address => AuthorizedReport) reports;
        mapping(address => EnumerableSet.AddressSet) accountPerimeter;
    }

    error ZeroAddress();
    error UnknownDeFiAddress();
    error Unauthorized();
    error InvalidProof();
    error DataTooOld();
    error NothingToDo();
    error WrongAddressType();
    error NotSubAccount();

    uint256 public constant PROOF_TIMESTAMP_VALIDITY_THRESHOLD = 10 minutes;
    uint256 public constant BALANCE_VALIDITY_TIMEFRAME = 600 minutes;
    uint256 public constant REPORT_DELIVERY_EXPECTED_TIMEFRAME = 3600 minutes;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant REPORTER_SETTER_ROLE =
        keccak256("REPORTER_SETTER_ROLE");
    bytes32 public constant REPORTER_ADMIN_ROLE =
        keccak256("REPORTER_ADMIN_ROLE");

    /// @dev Signed proofs name the action they authorize. Without it the digests of
    ///      {registerReporter} and {addAccountToPerimeter} are the same four fields,
    ///      and one signature satisfies both whenever the addresses line up: a
    ///      depositor naming `R` as its reporter would also be authorizing `R` to
    ///      take it into `R`'s own perimeter. `block.chainid` and `address(this)`
    ///      already separate chains and deployments; these separate the actions.
    ///      Exposed so off-chain signers derive the same digest the contract checks.
    bytes32 public constant REGISTER_REPORTER_ACTION =
        keccak256("CexRegistry.registerReporter");
    bytes32 public constant ADD_ACCOUNT_TO_PERIMETER_ACTION =
        keccak256("CexRegistry.addAccountToPerimeter");
    bytes32 public constant UPDATE_BALANCE_ACTION =
        keccak256("CexRegistry.updateBalance");

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.TeeCexRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant TEE_CEX_REGISTRY_STORAGE_LOCATION =
        0x831903e6580fec54f387f74549e5756946aa2209f26b2929168049e37fcdad00;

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
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.configs[defiAddress].reporter;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function reportValidityTimeframe(
        address defiAddress
    ) external view returns (uint256) {
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.configs[defiAddress].reportValidityTimeframe;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function balanceStatus(
        address defiAddress
    ) external view returns (AuthorizedReport memory) {
        return _getTeeCexRegistryStorage().reports[defiAddress];
    }

    /// @inheritdoc IOffchainControlledRegistry
    function reporterConfig(
        address defiAddress
    ) external view returns (AuthorizationConfig memory) {
        return _getTeeCexRegistryStorage().configs[defiAddress];
    }

    /// @inheritdoc IOffchainControlledRegistry
    function setOperator(address operator_) external {
        address defiAddress = msg.sender;
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
            ((block.timestamp - timestamp) > PROOF_TIMESTAMP_VALIDITY_THRESHOLD)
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

        $.accountPerimeter[defiAddress].add(subAccount);
        $.parentDefiAccounts[subAccount] = defiAddress;
        emit SubAccountAdded(subAccount, defiAddress, oldParent);
        if (oldParent != address(0)) {
            $.accountPerimeter[oldParent].remove(subAccount);
            // Invalidate the old parent's balance report: it covered the moved
            // sub-account's funds and now overstates. Advancing reportedTimestamp
            // to now is what makes the invalidation stick — updateBalance accepts
            // only strictly newer reports, so every proof signed before this
            // moment (the overstated one included) is dead, not replayable.
            $.reports[oldParent].validUntil = 0;
            $.reports[oldParent].reportedTimestamp = block.timestamp;
        }
    }

    /// @inheritdoc ICexRegistry
    function removeAccountFromPerimeter(
        address defiAddress,
        address subAccount
    ) external {
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
        // The standing report covered the sub-account's funds, so it now
        // overstates what this account controls. Invalidate it, advancing
        // reportedTimestamp so no earlier-signed proof can be replayed to
        // restore it — see the same pattern in addAccountToPerimeter.
        $.reports[defiAddress].validUntil = 0;
        $.reports[defiAddress].reportedTimestamp = block.timestamp;
    }

    /// @inheritdoc IOffchainControlledRegistry
    function updateBalance(
        address defiAddress,
        uint256 balance,
        uint256 timestamp,
        bytes calldata proof
    ) external {
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return $.accountPerimeter[defiAddress].values(start, end);
    }

    /// @inheritdoc IOffchainControlledRegistry
    function requestBalanceUpdate(
        address defiAddress
    ) external onlyRole(OPERATOR_ROLE) {
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
        if (!$.defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        uint256 ts = block.timestamp + REPORT_DELIVERY_EXPECTED_TIMEFRAME;
        $.reports[defiAddress].expectedUpdateTimestamp = ts;
        emit BalanceUpdateRequested(defiAddress, ts);
    }

    /// @inheritdoc IOffchainControlledRegistry
    function registerReporter(
        address defiAddress,
        address reporter,
        uint256 timestamp,
        bytes calldata proof
    ) external onlyRole(REPORTER_SETTER_ROLE) {
        if (
            (block.timestamp < timestamp) ||
            ((block.timestamp - timestamp) > PROOF_TIMESTAMP_VALIDITY_THRESHOLD)
        ) {
            revert DataTooOld();
        }
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
            .reportValidityTimeframe = BALANCE_VALIDITY_TIMEFRAME;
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
        TeeCexRegistryStorage storage $ = _getTeeCexRegistryStorage();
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
    ) internal pure returns (bool) {
        (address signer, ECDSA.RecoverError err, ) = ECDSA.tryRecover(
            data,
            sig
        );
        // ignore if bad signature
        if (err != ECDSA.RecoverError.NoError) {
            return false;
        }
        // if signer doesn't match consider data invalid
        if (signer != authority) {
            return false;
        }
        return true;
    }

    function _updateBalance(
        TeeCexRegistryStorage storage $,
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
            (block.timestamp - timestamp) > config.reportValidityTimeframe
        ) {
            revert DataTooOld();
        }

        report.reportedBalance = balance;
        report.reportedTimestamp = timestamp;
        report.validUntil = timestamp + config.reportValidityTimeframe;
        report.expectedUpdateTimestamp = 0;
        emit BalanceUpdated(defiAddress, balance, timestamp);
    }

    function _getTeeCexRegistryStorage()
        private
        pure
        returns (TeeCexRegistryStorage storage $)
    {
        assembly {
            $.slot := TEE_CEX_REGISTRY_STORAGE_LOCATION
        }
    }
}
