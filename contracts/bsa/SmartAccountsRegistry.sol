// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Arrays} from "@openzeppelin/contracts/utils/Arrays.sol";
import {Comparators} from "@openzeppelin/contracts/utils/Comparators.sol";
import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC165} from "@openzeppelin/contracts-upgradeable/utils/introspection/ERC165Upgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IHandler, GMPUtils} from "../gmp/IHandler.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBaseLBTC} from "../LBTC/interfaces/IBaseLBTC.sol";
import "./interfaces/IDeFiProtocolAdapter.sol";
import "./interfaces/ISmartAccountsRegistry.sol";
import "./interfaces/IRebalanceStrategy.sol";
import "./libraries/BsaAssets.sol";
import {BytesArrays} from "./libraries/Arrays.sol";
import {IBSABascule} from "../bascule/interfaces/IBSABascule.sol";
import {SafeTransferLib} from "solady/src/utils/SafeTransferLib.sol";

/// @custom:oz-upgrades-unsafe-allow external-library-linking
contract SmartAccountsRegistry is
    ISmartAccountRegistry,
    IHandler,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable
{
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    error MailboxExpected();
    error WrongSender();
    error GmpMessageProcessingError(bytes res);
    error ZeroValue();
    error UnexpectedUtxoList();
    error UnknownMessageType(bytes4 selector);
    error WrongUtxoStatus();
    error WrongArrayStartIndex();
    error DefiProtocolAlreadyAdded();
    error DefiProtocolNotFound();
    error EmptyArray();

    event MailboxChanged(address indexed prevVal, address indexed newVal);
    event SarConfigChanged(address indexed prevVal, address indexed newVal);
    event LedgerChainIdChanged(bytes32 indexed prevVal, bytes32 indexed newVal);

    struct AccountInfo {
        uint256 expectedBalance;
        bytes32[] utxoIds;
        IRebalanceStrategy rebalanceStrategy;
    }

    /// @custom:storage-location erc7201:lombardfinance.storage.SmartAccountsRegistry
    struct SmartAccountsRegistryStorage {
        IMailbox mailbox;
        // the token balances are expressed in
        address token;
        // the minimum balance each registered account is always supposed to control
        mapping(address => AccountInfo) accountInfo;
        mapping(bytes32 => UTXOStatus) utxoStatus;
        mapping(address => mapping(bytes32 => bool)) rejectedUtxos;
        /// @dev Supported defi protocol adapter addresses (deposited collateral counted in _currentBalance; also used for LockConfirmed auto-deposit).
        EnumerableSet.AddressSet defiProtocols;
        bytes32 ledgerChainId;
        mapping(bytes32 => TweakData) tweakData;
        mapping(bytes32 => UTXO) utxos;
        ISarConfig config;
        IBSABascule bascule;
        uint256 cooperativeUnlockConstantFee;
        uint256 cooperativeUnlockPerDepositFee;
        address payable treasury;
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.SmartAccountsRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION =
        0x07d96eb36877928c5d8c5acc3dacb65d83cc3eafe87f24247b9f5d23f0955e00;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant FEE_MANAGER_ROLE = keccak256("FEE_MANAGER_ROLE");

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// INITIALIZERS ///
    function initialize(
        address initialOwner_,
        uint48 initialOwnerDelay_,
        address mailbox_,
        address token_,
        bytes32 ledgerChainId_,
        address config_,
        address treasury_
    ) external initializer {
        __AccessControlDefaultAdminRules_init(
            initialOwnerDelay_,
            initialOwner_
        );
        __ReentrancyGuard_init();

        __SmartAccountsRegistry_init(ledgerChainId_, mailbox_, token_, config_, treasury_);
    }

    function supportsInterface(
        bytes4 interfaceId
    )
        public
        view
        override(AccessControlDefaultAdminRulesUpgradeable, IERC165)
        returns (bool)
    {
        return
            type(IHandler).interfaceId == interfaceId ||
            super.supportsInterface(interfaceId);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function addDefiProtocol(
        address protocol_
    ) external onlyRole(OPERATOR_ROLE) {
        if (protocol_ == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (!$.defiProtocols.add(protocol_)) revert DefiProtocolAlreadyAdded();
        IERC20($.token).forceApprove(protocol_, type(uint256).max);
        emit AddedDefiProtocol(protocol_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function removeDefiProtocol(
        address protocol_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (protocol_ == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (!$.defiProtocols.remove(protocol_)) revert DefiProtocolNotFound();
        IERC20($.token).forceApprove(address(protocol_), 0);
        emit RemovedDefiProtocol(protocol_);
    }

    function getDefiProtocol(
        uint256 index_
    ) external view returns (IDeFiProtocolAdapter) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (index_ >= $.defiProtocols.length()) revert InvalidIndex();
        return IDeFiProtocolAdapter($.defiProtocols.at(index_));
    }

    /**
     * Change the address of the Mailbox contract.
     * Setting the address to 0 is not allowed.
     * @param newVal the new address.
     *
     * Emits a {MailboxChanged} event.
     */
    function changeMailbox(
        address newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeMailbox(newVal);
    }

    function mailbox() external view returns (IMailbox) {
        return _getSmartAccountsRegistryStorage().mailbox;
    }

    /**
     * Change the ledger chain ID.
     * Setting to zero is not allowed.
     * @param newVal the new chain ID.
     *
     * Emits a {LedgerChainIdChanged} event.
     */
    function changeLedgerChainId(
        bytes32 newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeLedgerChainID(newVal);
    }

    function ledgerChainId() external view returns (bytes32) {
        return _getSmartAccountsRegistryStorage().ledgerChainId;
    }

    /// @inheritdoc ISmartAccountRegistry
    function token() external view returns (address) {
        return _getSmartAccountsRegistryStorage().token;
    }

    /**
     * Change the address of the SarConfig contract.
     * Setting the address to 0 is not allowed.
     * @param newVal the new address.
     *
     * Emits a {SarConfigChanged} event.
     */
    function changeSarConfig(
        address newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeSarConfig(newVal);
    }

    function sarConfig() external view returns (ISarConfig) {
        return _getSmartAccountsRegistryStorage().config;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function bascule() external view override returns (IBSABascule) {
        return _getSmartAccountsRegistryStorage().bascule;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function changeBascule(
        IBSABascule bascule_
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeBascule(bascule_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function changeTreasury(
        address newTreasury
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeTreasury(newTreasury);
    }

    /// @inheritdoc ISmartAccountRegistry
    function treasury() external view override returns (address) {
        return _getSmartAccountsRegistryStorage().treasury;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function changeCooperativeUnlockFee(
        uint256 newConstantFee,
        uint256 newPerDepositFee
    ) external override onlyRole(FEE_MANAGER_ROLE) {
        _changeCooperativeUnlockFee(newConstantFee, newPerDepositFee);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getArbiterVersion(
        bytes calldata pcr0_
    ) external view returns (ISarConfig.ArbiterVersion memory version) {
        return
            _getSmartAccountsRegistryStorage().config.getArbiterVersion(pcr0_);
    }

    function handlePayload(
        GMPUtils.Payload memory payload
    ) external override nonReentrant returns (bytes memory) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (_msgSender() != address($.mailbox)) {
            revert MailboxExpected();
        }
        if (payload.msgSender != BsaAssets.BSA_MODULE_ADDRESS) {
            revert WrongSender();
        }
        bytes4 selector;
        bytes memory rawPayload = payload.msgBody;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
        }
        if (selector == BsaAssets.LOCK_PENDING_MSG_SELECTOR) {
            BsaAssets.LockPendingMsg memory decodedMsg = BsaAssets
                .decodeLockPendingMsg(rawPayload);
            _verifyAndStoreLockData($, payload.msgNonce, decodedMsg);
        } else if (selector == BsaAssets.LOCK_CONFIRMED_MSG_SELECTOR) {
            BsaAssets.LockConfirmedMsg memory decodedMsg = BsaAssets
                .decodeLockConfirmedMsg(rawPayload);
            _verifyAndMint($, decodedMsg, payload.msgNonce);
        } else {
            revert UnknownMessageType(selector);
        }
        return new bytes(0);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function reject(UTXOshort[] calldata utxos_) external override {
        _reject(msg.sender, utxos_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function rebalance(address account_, uint256 utxoLimit_) external override {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        AccountInfo storage accountInfo_ = $.accountInfo[account_];
        uint256 expectedBalance_ = accountInfo_.expectedBalance;
        uint256 currentBalance_ = _currentBalance(account_);

        if (expectedBalance_ <= currentBalance_) {
            revert NoImbalance();
        }

        if (accountInfo_.utxoIds.length == 0) {
            revert EmptyArray();
        }

        uint256 newExpectedBalance_ = 0;
        uint256 amount_ = expectedBalance_ - currentBalance_;
        uint256 actualLength = 0;
        for (
            uint256 i = accountInfo_.utxoIds.length - 1;
            i < type(uint256).max;

        ) {
            bytes32 utxoId = accountInfo_.utxoIds[i];
            UTXO storage utxo = $.utxos[utxoId];
            if (amount_ > 0 && utxoLimit_ > 0) {
                $.utxoStatus[utxoId] = UTXOStatus.SpentOnRebalance;
                emit SpentOnRebalance(
                    account_,
                    utxo.txId,
                    utxo.vout,
                    utxo.value
                );

                _sendLockDiscarded(
                    $,
                    utxo.txId,
                    utxo.vout,
                    LockDiscardedAction.SpentOnRebalance
                );

                accountInfo_.utxoIds.pop(); // ToDO: Change logic to delete this UTXO later
                // delete $.utxos[utxoId]; // ToDO: Change logic to delete this UTXO later

                if (amount_ > utxo.value) {
                    amount_ -= utxo.value;
                } else {
                    amount_ = 0;
                }
                actualLength++;
                utxoLimit_--;
            } else {
                newExpectedBalance_ += utxo.value;
            }

            unchecked {
                i--;
            }
        }

        accountInfo_.expectedBalance = newExpectedBalance_;

        emit AccountBalanceUpdated(account_, newExpectedBalance_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function cooperativeUnlock(
        uint256[] calldata utxoIndexes_,
        uint256 amount_
    ) external override nonReentrant payable {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _cooperativeUnlockPreHook($, utxoIndexes_.length);
        _unlock($, msg.sender, utxoIndexes_, amount_, true);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function cooperativeUnlock(
        UTXOshort[] calldata utxos_
    ) external override nonReentrant payable {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _cooperativeUnlockPreHook($, utxos_.length);
        _unlock(msg.sender, utxos_, true);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function unilateralUnlock(
        uint256[] calldata utxoIndexes_,
        uint256 amount_
    ) external override nonReentrant {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _unlock($, msg.sender, utxoIndexes_, amount_, false);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function unilateralUnlock(
        UTXOshort[] calldata utxos_
    ) external override nonReentrant {
        _unlock(msg.sender, utxos_, false);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function setPreferredRebalanceOrder(
        UTXOshort[] calldata utxos_
    ) external override {
        _setPreferredRebalanceOrder(msg.sender, utxos_);
    }

    /* getters */

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function currentBalance(
        address account_
    ) external view override returns (uint256) {
        return _currentBalance(account_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function isImbalanced(
        address account_
    ) external view override returns (bool) {
        return
            _getSmartAccountsRegistryStorage()
                .accountInfo[account_]
                .expectedBalance > _currentBalance(account_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function isUTXORejected(
        address account_,
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (bool isRejected_) {
        return
            _isRejected(
                account_,
                _utxoIdentifier(txId_, vout_),
                _getSmartAccountsRegistryStorage()
            );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXOStatus(
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (UTXOStatus) {
        return
            _getSmartAccountsRegistryStorage().utxoStatus[
                _utxoIdentifier(txId_, vout_)
            ];
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXODetails(
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (UTXOExtended memory) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIndentifier = _utxoIdentifier(txId_, vout_);
        UTXO storage utxo = $.utxos[utxoIndentifier];
        return
            UTXOExtended(
                utxo,
                $.config.getFee(utxo.timestamp).fee,
                $.utxoStatus[utxoIndentifier]
            );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXODetailsWithTweak(
        bytes32 txId_,
        uint32 vout_
    )
        external
        view
        override
        returns (UTXOExtended memory, bytes memory, bytes memory)
    {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIdentifier = _utxoIdentifier(txId_, vout_);
        UTXO storage utxo = $.utxos[utxoIdentifier];
        return (
            UTXOExtended(
                utxo,
                $.config.getFee(utxo.timestamp).fee,
                $.utxoStatus[utxoIdentifier]
            ),
            $.tweakData[$.utxos[utxoIdentifier].tweakKey].tweak,
            $.tweakData[$.utxos[utxoIdentifier].tweakKey].unlockAddressScript
        );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXOsForAccount(
        address account_
    ) external view returns (UTXOExtended[] memory utxos) {
        return _getUTXOsForAccount(account_, 0, type(uint256).max);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXOsForAccount(
        address account_,
        uint256 start,
        uint256 end
    ) external view returns (UTXOExtended[] memory utxos) {
        return _getUTXOsForAccount(account_, start, end);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getTweakByKey(
        bytes32 key_
    ) external view returns (bytes memory tweak) {
        return _getSmartAccountsRegistryStorage().tweakData[key_].tweak;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getFeeHistory() external view returns (ISarConfig.Fee[] memory) {
        return _getSmartAccountsRegistryStorage().config.getFeeHistory();
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getCurrentFee() external view returns (ISarConfig.Fee memory) {
        return
            _getSmartAccountsRegistryStorage().config.getFee(
                uint64(block.timestamp)
            );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getCooperativeUnlockFee(uint256 utxoCount_) external view returns (uint256) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        return _getCooperativeUnlockFee(
            $.cooperativeUnlockConstantFee,
            $.cooperativeUnlockPerDepositFee,
            utxoCount_
        );
    }

    /* internal functions */

    function __SmartAccountsRegistry_init(
        bytes32 ledgerChainId_,
        address mailbox_,
        address token_,
        address config_,
        address treasury_
    ) internal onlyInitializing {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (token_ == address(0)) revert ZeroAddress();
        $.token = token_;

        _changeMailbox(mailbox_);
        _changeSarConfig(config_);
        _changeLedgerChainID(ledgerChainId_);
        _changeTreasury(treasury_);
    }

    /**
     * Returns the balance of an account according to controlled funds in supported defi protocols.
     *
     * @param account_ the account to get the balance of
     * @return balance_ the current balance of the account
     */
    function _currentBalance(
        address account_
    ) internal view returns (uint256 balance_) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        address constrainedToken_ = $.token;
        // the controlled amount is the sum of the current balance
        uint256 controlledAmount_ = IERC20(constrainedToken_).balanceOf(
            account_
        );

        // and collateral deposited in supported defi protocols
        uint256 len = $.defiProtocols.length();
        for (uint256 i; i < len; ) {
            controlledAmount_ += IDeFiProtocolAdapter($.defiProtocols.at(i))
                .deposited(account_);
            unchecked {
                ++i;
            }
        }

        return controlledAmount_;
    }

    function _verifyAndStoreLockData(
        SmartAccountsRegistryStorage storage $,
        uint256,
        BsaAssets.LockPendingMsg memory lockMsg
    ) internal {
        // we use a single bytes32 to identify the utxo by shifting the txId to the left and adding the vout
        bytes32 utxoIdentifier_ = _utxoIdentifier(lockMsg.txId, lockMsg.vout);
        if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.Unknown) {
            revert UTXOAlreadyUsed();
        }
        bytes32 tweakKey = keccak256(
            abi.encodePacked($.token, lockMsg.defiAddress, lockMsg.tweak)
        );
        bytes storage unlockAddressScript = $
            .tweakData[tweakKey]
            .unlockAddressScript;
        if (unlockAddressScript.length == 0) {
            $.tweakData[tweakKey].unlockAddressScript = lockMsg
                .unlockAddressScript;
        } else if (
            !BytesArrays.Same(unlockAddressScript, lockMsg.unlockAddressScript)
        ) {
            $.rejectedUtxos[lockMsg.defiAddress][utxoIdentifier_] = true;
        }

        if (
            _checkAndNotifyIfRejected(
                lockMsg.defiAddress,
                utxoIdentifier_,
                lockMsg.txId,
                lockMsg.vout,
                $
            )
        ) {
            return;
        }

        if ($.tweakData[tweakKey].tweak.length == 0) {
            $.tweakData[tweakKey].tweak = lockMsg.tweak;
        }

        $.utxos[utxoIdentifier_] = UTXO(
            lockMsg.value,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.timestamp,
            tweakKey,
            lockMsg.defiAddress,
            lockMsg.unlockingChallengeResolutionSig,
            lockMsg.rebalanceChallengeResolutionSig,
            lockMsg.operatorUnlockSig,
            lockMsg.defiAdapterAddress
        );
        $.utxoStatus[utxoIdentifier_] = UTXOStatus.CollateralPending;

        emit LockPending(
            lockMsg.defiAddress,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.value,
            lockMsg.defiAdapterAddress
        );
        return;
    }

    function _verifyAndMint(
        SmartAccountsRegistryStorage storage $,
        BsaAssets.LockConfirmedMsg memory lockMsg,
        uint256 msgNonce
    ) internal {
        bytes32 utxoIdentifier_ = _utxoIdentifier(lockMsg.txId, lockMsg.vout);
        if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.CollateralPending) {
            revert WrongUtxoStatus();
        }
        UTXO storage utxo = $.utxos[utxoIdentifier_];
        if (
            _checkAndNotifyIfRejected(
                utxo.dstAddress,
                utxoIdentifier_,
                lockMsg.txId,
                lockMsg.vout,
                $
            )
        ) {
            // delete $.utxos[utxoIdentifier_]; // ToDO: Change logic to delete this UTXO later
            return;
        }

        // Bascule drawbridge: must match a reported mint (this contract needs MINT_VALIDATOR_ROLE on bascule).
        IBSABascule b = $.bascule;
        if (b != IBSABascule(address(0))) {
            b.validateMint(
                IBSABascule.Message({
                    nonce: msgNonce,
                    recipient: utxo.dstAddress,
                    toToken: $.token,
                    amount: utxo.value,
                    txId: utxo.txId,
                    vout: utxo.vout
                })
            );
        }

        AccountInfo storage accountInfo_ = $.accountInfo[utxo.dstAddress];

        accountInfo_.utxoIds.push(utxoIdentifier_);
        $.utxoStatus[utxoIdentifier_] = UTXOStatus.CollateralActive;
        accountInfo_.expectedBalance += utxo.value;

        if (
            utxo.defiAdapterAddress != address(0) &&
            $.defiProtocols.contains(utxo.defiAdapterAddress)
        ) {
            IBaseLBTC($.token).mint(address(this), utxo.value);
            IERC20 t = IERC20($.token);
            address adapter = utxo.defiAdapterAddress;
            try
                IDeFiProtocolAdapter(adapter).deposit(
                    utxo.dstAddress,
                    utxo.value,
                    ""
                )
            returns (bytes memory depositResult) {
                emit LockActivatedDeposited(
                    utxo.dstAddress,
                    adapter,
                    utxo.value,
                    depositResult
                );
            } catch (bytes memory revertData) {
                t.safeTransfer(utxo.dstAddress, utxo.value);
                emit LockActivatedDepositSkipped(
                    utxo.dstAddress,
                    adapter,
                    utxo.value,
                    revertData
                );
            }
        } else {
            IBaseLBTC($.token).mint(utxo.dstAddress, utxo.value);
            if (utxo.defiAdapterAddress != address(0)) {
                emit LockActivatedDepositSkipped(
                    utxo.dstAddress,
                    utxo.defiAdapterAddress,
                    utxo.value,
                    hex"01"
                );
            }
        }

        emit LockActivated(utxo.dstAddress, utxo.txId, utxo.vout, utxo.value);
    }

    function _reject(address account_, UTXOshort[] calldata utxos_) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        for (uint256 i = 0; i < utxos_.length; ) {
            UTXOshort calldata utxo_ = utxos_[i];
            bytes32 utxoIdentifier_ = _utxoIdentifier(utxo_.txId, utxo_.vout);
            if ($.utxoStatus[utxoIdentifier_] > UTXOStatus.CollateralPending) {
                revert UTXOAlreadyUsed();
            }
            if (_isRejected(account_, utxoIdentifier_, $)) {
                revert UTXORejected();
            }
            $.rejectedUtxos[account_][utxoIdentifier_] = true;
            unchecked {
                i++;
            }
            emit LockRejected(account_, utxo_.txId, utxo_.vout);
        }
    }

    function _unlock(
        SmartAccountsRegistryStorage storage $,
        address account_,
        uint256[] memory utxoIndexes_,
        uint256 amount_,
        bool isCooperative_
    ) internal {
        if (utxoIndexes_.length == 0) {
            revert EmptyArray();
        }
        // check that the indexes are sorted
        for (uint256 i = 1; i < utxoIndexes_.length; ) {
            if (utxoIndexes_[i] <= utxoIndexes_[i - 1]) {
                revert InvalidIndex();
            }
            unchecked {
                i++;
            }
        }

        AccountInfo storage accountInfo_ = $.accountInfo[account_];
        if (utxoIndexes_.length > accountInfo_.utxoIds.length) {
            revert InvalidIndex();
        }

        bytes32[] storage utxoIds_ = accountInfo_.utxoIds;

        // check that the last index is valid, so all of them are
        if (utxoIndexes_[utxoIndexes_.length - 1] >= utxoIds_.length) {
            revert InvalidIndex();
        }

        LockDiscardedAction action_ = isCooperative_ ? LockDiscardedAction.UnlockedCooperative : LockDiscardedAction.UnlockedUnilateral;
        uint256 withdrawnAmount_ = 0;
        for (uint256 i = utxoIndexes_.length - 1; i < type(uint256).max; ) {
            bytes32 utxoIdentifier_ = utxoIds_[utxoIndexes_[i]];
            UTXO memory utxo_ = $.utxos[utxoIdentifier_];
            if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.CollateralActive) {
                revert UTXONotCollateral();
            }

            $.utxoStatus[utxoIdentifier_] = UTXOStatus.Unlocked;
            withdrawnAmount_ += utxo_.value;

            utxoIds_[utxoIndexes_[i]] = utxoIds_[utxoIds_.length - 1];
            utxoIds_.pop(); // ToDO: Change logic to delete this UTXO later
            // delete $.utxos[utxoIdentifier_]; // ToDO: Change logic to delete this UTXO later

            _sendLockDiscarded($, utxo_.txId, utxo_.vout, action_);

            emit Unlocked(account_, utxo_.txId, utxo_.vout, utxo_.value);
            unchecked {
                i--;
            }
        }
        if (amount_ != 0 && withdrawnAmount_ != amount_) {
            revert WrongTotalUnlockAmount();
        }

        // update expected balance
        accountInfo_.expectedBalance -= withdrawnAmount_;

        IBaseLBTC($.token).burn(account_, withdrawnAmount_);

        emit AccountBalanceUpdated(account_, accountInfo_.expectedBalance);
    }

    function _unlock(address account_, UTXOshort[] calldata utxos_, bool isCooperative_) internal {
        uint256[] memory utxoIndexes = new uint256[](utxos_.length);
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bool found;
        for (uint256 i; i < utxos_.length; i++) {
            found = false;
            bytes32[] storage utxoIds_ = $.accountInfo[account_].utxoIds;
            bytes32 utxoId = _utxoIdentifier(utxos_[i].txId, utxos_[i].vout);
            for (uint256 j; j < utxoIds_.length; j++) {
                if (utxoIds_[j] == utxoId) {
                    utxoIndexes[i] = j;
                    found = true;
                    break;
                }
            }
            if (!found) {
                revert UTXOUnknown(utxos_[i].txId, utxos_[i].vout);
            }
        }
        Arrays.sort(utxoIndexes, Comparators.lt);
        _unlock($, account_, utxoIndexes, uint256(0), isCooperative_);
    }

    function _cooperativeUnlockPreHook(SmartAccountsRegistryStorage storage $, uint256 utxoCount_) internal {
        uint256 requiredFee = _getCooperativeUnlockFee(
            $.cooperativeUnlockConstantFee,
            $.cooperativeUnlockPerDepositFee,
            utxoCount_
        );
        if (requiredFee > 0) {
            if (msg.value != requiredFee) revert IncorrectFee();
            if ($.treasury == address(0)) revert ZeroAddress();
            // safeTransferETH reverts on failure; the unilateral unlock path is always available as a fallback,
            // and it is the admin's responsibility to ensure the treasury can receive ETH
            SafeTransferLib.safeTransferETH($.treasury, requiredFee);
        }
    }

    function _setPreferredRebalanceOrder(
        address account_,
        UTXOshort[] calldata utxos_
    ) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bool found;
        bytes32[] storage utxoIds_ = $.accountInfo[account_].utxoIds;
        if (utxos_.length > utxoIds_.length) {
            revert UnexpectedUtxoList();
        }
        for (uint256 i; i < utxos_.length; i++) {
            found = false;
            bytes32 utxoId = _utxoIdentifier(utxos_[i].txId, utxos_[i].vout);
            uint256 targetPosition = utxoIds_.length - 1 - i;
            for (uint256 j = targetPosition; j < type(uint256).max; ) {
                if (utxoIds_[j] == utxoId) {
                    if (j < targetPosition) {
                        utxoIds_[j] = utxoIds_[targetPosition];
                        utxoIds_[targetPosition] = utxoId;
                    }
                    found = true;
                    break;
                }
                unchecked {
                    j--;
                }
            }
            if (!found) {
                revert UTXOUnknown(utxos_[i].txId, utxos_[i].vout);
            }
        }
    }

    function _isRejected(
        address account_,
        bytes32 utxoIdentifier_,
        SmartAccountsRegistryStorage storage $
    ) internal view returns (bool) {
        return $.rejectedUtxos[account_][utxoIdentifier_];
    }

    function _checkAndNotifyIfRejected(
        address dstAddress_,
        bytes32 utxoIdentifier_,
        bytes32 txId_,
        uint32 vout_,
        SmartAccountsRegistryStorage storage $
    ) internal returns (bool) {
        if (_isRejected(dstAddress_, utxoIdentifier_, $)) {
            // revert UTXORejected();
            _sendLockDiscarded($, txId_, vout_, LockDiscardedAction.Rejected);
            $.utxoStatus[utxoIdentifier_] = UTXOStatus.Rejected;
            return true;
        }
        return false;
    }

    function _utxoIdentifier(
        bytes32 txId_,
        uint32 vout_
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(txId_, vout_));
    }

    function _changeBascule(IBSABascule newVal) internal {
        // NOTE: address(0) is intentionally allowed to disable bascule validation
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit BasculeChanged($.bascule, newVal);
        $.bascule = newVal;
    }

    function _changeTreasury(address newVal) internal {
        if (address(newVal) == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit TreasuryChanged($.treasury, newVal);
        $.treasury = payable(newVal);
    }

    function _sendLockDiscarded(
        SmartAccountsRegistryStorage storage $,
        bytes32 txId_,
        uint32 vout_,
        LockDiscardedAction action_
    ) internal {
        bytes memory rawPayload = BsaAssets.encodeLockDiscarded(
            txId_,
            vout_,
            uint8(action_)
        );
        $.mailbox.send(
            $.ledgerChainId,
            BsaAssets.BSA_MODULE_ADDRESS,
            BsaAssets.LEDGER_CALLER,
            rawPayload
        );
    }

    function _changeMailbox(address newVal) internal {
        if (address(newVal) == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit MailboxChanged(address($.mailbox), newVal);
        $.mailbox = IMailbox(newVal);
    }

    function _changeSarConfig(address newVal) internal {
        if (address(newVal) == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit SarConfigChanged(address($.config), newVal);
        $.config = ISarConfig(newVal);
    }

    function _changeLedgerChainID(bytes32 newVal) internal {
        if (newVal == bytes32(0)) revert ZeroValue();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit LedgerChainIdChanged($.ledgerChainId, newVal);
        $.ledgerChainId = newVal;
    }

    function _changeCooperativeUnlockFee(uint256 newConstantFee, uint256 newPerDepositFee) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit CooperativeUnlockFeeChanged(newConstantFee, newPerDepositFee);
        $.cooperativeUnlockConstantFee = newConstantFee;
        $.cooperativeUnlockPerDepositFee = newPerDepositFee;
    }

    function _getUTXOsForAccount(
        address account_,
        uint256 start,
        uint256 end
    ) internal view returns (UTXOExtended[] memory utxos) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        end = Math.min($.accountInfo[account_].utxoIds.length, end);
        if (start > end) {
            revert WrongArrayStartIndex();
        }
        utxos = new UTXOExtended[](end - start);
        for (uint256 i = start; i < end; ) {
            bytes32 utxoId = $.accountInfo[account_].utxoIds[i];
            UTXO memory utxo = $.utxos[utxoId];
            utxos[i - start] = UTXOExtended(
                utxo,
                $.config.getFee(utxo.timestamp).fee,
                $.utxoStatus[utxoId]
            );
            unchecked {
                i++;
            }
        }
    }

    function _getCooperativeUnlockFee(uint256 constantFee_, uint256 perDepositFee_, uint256 utxoCount_) internal pure returns (uint256) {
        return constantFee_ + perDepositFee_ * utxoCount_;
    }

    function _getSmartAccountsRegistryStorage()
        private
        pure
        returns (SmartAccountsRegistryStorage storage $)
    {
        assembly {
            $.slot := SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION
        }
    }
}
