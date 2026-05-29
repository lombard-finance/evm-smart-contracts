// SPDX-License-Identifier: LGPL-3.0
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {NitroValidator} from "../../../dependencies/nitro-validator/src/NitroValidator.sol";
import {CborDecode} from "../../../dependencies/nitro-validator/src/CborDecode.sol";
import {CertManager} from "../../../dependencies/nitro-validator/src/CertManager.sol";
import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ITeeControlledAdapter} from "../interfaces/ITeeControlledAdapter.sol";
import {ISmartAccountRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IDeFiVault} from "../../interfaces/IDeFiVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

contract TeeControlledAdapter is IDeFiProtocolAdapter, ITeeControlledAdapter, NitroValidator {
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;
    using CborDecode for bytes;

    string public name;
    address public immutable token;
    EnumerableSet.AddressSet defiAccounts;
    mapping(address => address) parentDefiAccounts;
    mapping(address => AuthorizationConfig) configs;
    mapping(address => AuthorizedReport) reports;
    mapping(address => EnumerableSet.AddressSet) accountPerimeter;

    error NotImplemented();
    error ZeroAddressSmartAccountsRegistry();
    error UnknownDeFiAddress();
    error Unauthorized();
    error InvalidReport();
    error InvalidProof();

    uint256 public constant PROOF_TIMESTAMP_VALIDITY_THRESHOLD = 10 minutes;
    uint256 public constant BALANCE_VALIDITY_TIMEFRAME = 600 minutes;

    // ToDo: decide what to do with these values
    uint256 public constant MAX_AGE = 60 minutes;
    bytes32 public constant PCR0 = keccak256("some PCR0 value");

    constructor(
        ISmartAccountRegistry smartAccountsRegistry_,
        string memory name_,
        CertManager certManager_
    ) NitroValidator(certManager_) {
        if (address(smartAccountsRegistry_) == address(0)) {
            revert ZeroAddressSmartAccountsRegistry();
        }
        name = name_;
        token = smartAccountsRegistry_.token();
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        if (!defiAccounts.contains(depositor)) {
            return 0;
        }
        AuthorizedReport storage report = reports[depositor];
        AuthorizationConfig storage config = configs[depositor];
        if (config.reporter == address(0)) {
            return 0;
        }
        if (block.timestamp < report.reportedTimestamp) {
            revert InvalidReport();
        }
        if (
            (block.timestamp - report.reportedTimestamp) >
            config.reportValidityTimeframe
        ) {
            return 0;
        }
        return report.reportedBalance;
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev This function is not implemented for this type of adapter.
    ///      It is job of defiAddress owner to do manually something with BTC.b minted
    function deposit(
        address,
        uint256,
        bytes calldata /* payload */
    ) external pure override returns (bytes memory) {
        revert NotImplemented();
    }

    /// @inheritdoc ITeeControlledAdapter
    function authorizedReporter(
        address defiAddress
    ) external view returns (address) {
        if (!defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return configs[defiAddress].reporter;
    }

    /// @inheritdoc ITeeControlledAdapter
    function reportValidityTimeframe(
        address defiAddress
    ) external view returns (uint256) {
        if (!defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return configs[defiAddress].reportValidityTimeframe;
    }

    /// @inheritdoc ITeeControlledAdapter
    function addAccountToPerimeter(
        address defiAddress,
        address subAccount,
        uint256 timestamp,
        bytes calldata proof
    ) external {
        if (!defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        if (msg.sender != configs[defiAddress].reporter) {
            revert Unauthorized();
        }
        if (
            (block.timestamp < timestamp) ||
            ((block.timestamp - timestamp) > PROOF_TIMESTAMP_VALIDITY_THRESHOLD)
        ) {
            revert InvalidProof();
        }
        bytes32 data = keccak256(
            abi.encode(block.chainid, address(this), timestamp, defiAddress)
        );
        if (!_checkProof(data, subAccount, proof)) {
            revert InvalidProof();
        }

        address oldParent = parentDefiAccounts[subAccount];
        accountPerimeter[oldParent].remove(subAccount);
        accountPerimeter[defiAddress].add(subAccount);
        parentDefiAccounts[subAccount] = defiAddress;
        emit SubAccountAdded(subAccount, defiAddress, oldParent);
    }

    /// @inheritdoc ITeeControlledAdapter
    function updateBalance(
        address defiAddress,
        uint256 balance,
        uint256 timestamp,
        bytes calldata proof
    ) external {
        if (!defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        AuthorizedReport storage report = reports[defiAddress];
        if (
            report.reportedTimestamp > timestamp || block.timestamp < timestamp
        ) {
            revert InvalidReport();
        }
        bytes32 data = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                timestamp,
                defiAddress,
                balance
            )
        );
        if (!_checkProof(data, configs[defiAddress].reporter, proof)) {
            revert Unauthorized();
        }

        report.reportedBalance = balance;
        report.reportedTimestamp = timestamp;
        emit BalanceUpdated(defiAddress, balance, timestamp);
    }

    /// @inheritdoc ITeeControlledAdapter
    function subAccounts(
        address defiAddress,
        uint256 start,
        uint256 end
    ) external view returns (address[] memory) {
        if (!defiAccounts.contains(defiAddress)) {
            revert UnknownDeFiAddress();
        }
        return accountPerimeter[defiAddress].values(start, end);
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
        bytes calldata sig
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

    function registerSigner(bytes calldata attestationTbs, bytes calldata signature) external {
        Ptrs memory ptrs = validateAttestation(attestationTbs, signature);
        bytes32 pcr0 = attestationTbs.keccak(ptrs.pcrs[0]);
        require(pcr0 == PCR0, "invalid pcr0 in attestation");
        require(ptrs.timestamp + MAX_AGE > block.timestamp, "attestation too old");

        // bytes memory publicKey = attestationTbs.slice(ptrs.publicKey);
        
        bytes memory userData = attestationTbs.slice(ptrs.userData);
        (address reporter, address defiAddress) = abi.decode(userData, (address, address));
        defiAccounts.add(defiAddress);
        configs[defiAddress] = AuthorizationConfig(reporter, BALANCE_VALIDITY_TIMEFRAME);
        emit PerimeterConfigUpdated(defiAddress, configs[defiAddress].reporter, configs[defiAddress].reportValidityTimeframe);
    }
}
