// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Arrays} from "@openzeppelin/contracts/utils/Arrays.sol";
import {Comparators} from "@openzeppelin/contracts/utils/Comparators.sol";
import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC165} from "@openzeppelin/contracts-upgradeable/utils/introspection/ERC165Upgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IHandler, GMPUtils} from "../gmp/IHandler.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBaseLBTC} from "../LBTC/interfaces/IBaseLBTC.sol";
import "./interfaces/IDeFiProtocolAdapter.sol";
import "./interfaces/ISmartAccountsRegistry.sol";
import "./interfaces/IRebalanceStrategy.sol";
import "./libraries/BsaAssets.sol";
import {BytesArrays} from "./libraries/Arrays.sol";

/// @custom:oz-upgrades-unsafe-allow external-library-linking
contract SmartAccountsRegistry is
    ISmartAccountRegistry,
    IHandler,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable
{
    error MailboxExpected();
    error WrongSender();
    error GmpMessageProcessingError(bytes res);
    error ZeroValue();
    error UnexpectedSpentUtxoList();
    error UnknownMesageType(bytes4 selector);
    error WrongUtxoStatus();
    error ArbiterPcr0Malformed();
    error FeeNotLatest();
    error WrondArrayStartIndex();
    error NotInitialFee();
    error FeeNotSet();

    event MailboxChanged(address indexed prevVal, address indexed newVal);
    event LedgerChainIdChanged(bytes32 indexed prevVal, bytes32 indexed newVal);
    event NewFeeAdded(uint64 timestamp, uint32 fee);

    struct AccountInfo {
        uint256 expectedBalance;
        bytes32[] utxoIds;
        IRebalanceStrategy rebalanceStrategy;
        bytes unlockAddressScript;
    }

    uint32 private constant MAX_TIME_TILL_EXPIRATION = 31536000; // 1 year
    uint32 private constant MIN_TIME_TILL_EXPIRATION = 2592000; // 1 month

    /// @custom:storage-location erc7201:lombardfinance.storage.SmartAccountsRegistry
    struct SmartAccountsRegistryStorage {
        IMailbox mailbox;
        // the token balances are expressed in
        address token;
        // the default rebalance strategy for all accounts
        IRebalanceStrategy defaultRebalanceStrategy;
        // the minimum balance each registered account is always supposed to control
        mapping(address => AccountInfo) accountInfo;
        mapping(bytes32 => UTXOStatus) utxoStatus;
        mapping(address => mapping(bytes32 => bool)) rejectedUtxos;
        // supported defi protocols for which deposited collateral is counted as funds under user control
        IDeFiProtocolAdapter[] defiProtocols;
        bytes32 ledgerChainId;
        mapping(bytes32 => bytes) tweaks;
        mapping(bytes32 => UTXO) utxos;
        mapping(bytes32 => ArbiterVersionValidity) arbiterVersions;
        IRebalanceStrategy[] rebalanceStrategies;
        Fee[] feeList;
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.SmartAccountsRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION =
        0x07d96eb36877928c5d8c5acc3dacb65d83cc3eafe87f24247b9f5d23f0955e00;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// INTIALIZERS ///

    function initialize(
        address initialOwner_,
        uint48 initialOwnerDelay_,
        address mailbox_,
        address token_,
        bytes32 ledgerChainId_,
        IRebalanceStrategy defaultRebalanceStrategy_
    ) external initializer {
        __AccessControlDefaultAdminRules_init(
            initialOwnerDelay_,
            initialOwner_
        );
        __ReentrancyGuard_init();

        __SmartAccountsRegistry_init(
            ledgerChainId_,
            mailbox_,
            token_,
            defaultRebalanceStrategy_
        );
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
        IDeFiProtocolAdapter protocol_
    ) external onlyRole(OPERATOR_ROLE) {
        _getSmartAccountsRegistryStorage().defiProtocols.push(protocol_);

        emit AddedDefiProtocol(address(protocol_));
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function removeDefiProtocol(
        uint256 index_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (index_ >= $.defiProtocols.length) {
            revert InvalidIndex();
        }

        address removedProtocol_ = address($.defiProtocols[index_]);
        $.defiProtocols[index_] = $.defiProtocols[$.defiProtocols.length - 1];
        $.defiProtocols.pop();

        emit RemovedDefiProtocol(removedProtocol_);
    }

    function getDefiProtocol(
        uint256 index_
    ) external view returns (IDeFiProtocolAdapter) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (index_ >= $.defiProtocols.length) {
            revert InvalidIndex();
        }

        return $.defiProtocols[index_];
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
     * Change the address of the Mailbox contract.
     * Setting the address to 0 is not allowed.
     * @param newVal the new address.
     *
     * Emits a {MailboxChanged} event.
     */
    function changeLedgerChainId(
        bytes32 newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeLedgerChainID(newVal);
    }

    function ledgerChainId() external view returns (bytes32) {
        return _getSmartAccountsRegistryStorage().ledgerChainId;
    }

    function token() external view returns (address) {
        return _getSmartAccountsRegistryStorage().token;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function setDefaultRebalanceStrategy(
        IRebalanceStrategy strategy
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setDefaultRebalanceStrategy(strategy);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getDefaultRebalanceStrategy()
        external
        view
        returns (IRebalanceStrategy strategy)
    {
        return _getSmartAccountsRegistryStorage().defaultRebalanceStrategy;
    }

    /**
     * Adds or updates information about Arbiter version.
     * Empty pcr0_ is not allowed.
     * @param validity_ the struct containing information about Arbiter version
     *
     * Emits a {ArbiterVersionSet} event.
     */
    function setArbiterVersionValidity(
        ArbiterVersionValidity calldata validity_
    ) external onlyRole(OPERATOR_ROLE) {
        _setArbiterVersionValidity(
            _getSmartAccountsRegistryStorage(),
            validity_
        );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getArbiterVersionValidity(
        bytes calldata pcr0_
    ) external view returns (ArbiterVersionValidity memory validity) {
        return
            _getSmartAccountsRegistryStorage().arbiterVersions[
                keccak256(pcr0_)
            ];
    }

    /**
     * Sets initial fee.
     * @param timestamp_ the timestamp when this fee becomes applicable.
     * @param fee_ the fee.
     *
     */
    function setInitialFee(
        uint64 timestamp_,
        uint32 fee_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if ($.feeList.length != 0) {
            revert NotInitialFee();
        }
        _addNewFee($, timestamp_, fee_);
    }

    /**
     * Adds rebalance strategy to the whitelist
     *
     * @param strategy_ the address of rebalance strategy contract
     *
     * Emits a {RebalanceStrategyAdded} event.
     */
    function addRebalanceStrategy(
        IRebalanceStrategy strategy_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _addRebalanceStrategy(strategy_);
    }

    /**
     * Removes rebalance strategy to the whitelist
     *
     * @param strategy_ the address of rebalance strategy contract
     *
     * Emits a {RebalanceStrategyRemoved} event.
     */
    function removeRebalanceStrategy(
        IRebalanceStrategy strategy_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _removeRebalanceStrategy(strategy_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function setRebalanceStrategy(
        IRebalanceStrategy strategy_
    ) external override {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (!_isRebalanceStrategyWhitelisted($, strategy_)) {
            revert RebalanceStargegyUnknown();
        }
        $.accountInfo[msg.sender].rebalanceStrategy = strategy_;
    }

    function handlePayload(
        GMPUtils.Payload memory payload
    ) external override returns (bytes memory) {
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
            _verifyAndMint($, decodedMsg);
        } else if (selector == BsaAssets.ARBITER_VERSION_MSG_SELECTOR) {
            BsaAssets.ArbiterVersionMsg memory decodedMsg = BsaAssets
                .decodeArbiterVersionMsg(rawPayload);
            _setArbiterVersionValidity(
                $,
                ArbiterVersionValidity(
                    decodedMsg.pcr0,
                    decodedMsg.expiration,
                    decodedMsg.signature
                )
            );
        } else if (selector == BsaAssets.FEE_UPDATED_MSG_SELECTOR) {
            BsaAssets.FeeUpdatedMsg memory decodedMsg = BsaAssets
                .decodeFeeUpdatedMsg(rawPayload);
            _addNewFee($, decodedMsg.timestamp, decodedMsg.fee);
        } else {
            revert UnknownMesageType(selector);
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

        IRebalanceStrategy rebalanceStrategy_ = accountInfo_.rebalanceStrategy;
        if (
            address(rebalanceStrategy_) == address(0) ||
            !_isRebalanceStrategyWhitelisted($, rebalanceStrategy_)
        ) {
            rebalanceStrategy_ = $.defaultRebalanceStrategy;
        }

        UTXO[] memory utxos = new UTXO[](accountInfo_.utxoIds.length);
        for (uint256 i; i < accountInfo_.utxoIds.length; ) {
            utxos[i] = $.utxos[accountInfo_.utxoIds[i]];
            unchecked {
                i++;
            }
        }

        (
            uint256[] memory spentUtxos_,
            uint256 newExpectedBalance_
        ) = rebalanceStrategy_.rebalance(
                utxos,
                expectedBalance_ - currentBalance_,
                utxoLimit_
            );
        // TODO: check strategy returned consistent values

        Arrays.sort(spentUtxos_, Comparators.gt);
        if (spentUtxos_[0] >= accountInfo_.utxoIds.length) {
            // Shold never happen
            revert UnexpectedSpentUtxoList();
        }
        for (uint256 i = 0; i < spentUtxos_.length; ) {
            bytes32 utxoId = accountInfo_.utxoIds[spentUtxos_[i]];
            UTXO storage spentUtxo = $.utxos[utxoId];
            $.utxoStatus[utxoId] = UTXOStatus.SpentOnRebalance;
            emit SpentOnRebalance(
                account_,
                spentUtxo.txId,
                spentUtxo.vout,
                spentUtxo.value
            );

            bytes memory rawPayload = BsaAssets.encodeLockDiscarded(
                spentUtxo.txId,
                spentUtxo.vout,
                uint8(UTXOStatus.SpentOnRebalance)
            );
            $.mailbox.send(
                $.ledgerChainId,
                BsaAssets.BSA_MODULE_ADDRESS,
                BsaAssets.LEDGER_CALLER,
                rawPayload
            );

            accountInfo_.utxoIds[spentUtxos_[i]] = accountInfo_.utxoIds[
                accountInfo_.utxoIds.length - 1
            ];
            accountInfo_.utxoIds.pop(); // ToDO: Change logic to delete this UTXO later
            // delete $.utxos[utxoId]; // ToDO: Change logic to delete this UTXO later

            unchecked {
                i++;
            }
        }
        accountInfo_.expectedBalance = newExpectedBalance_;

        emit NewAccountBalance(account_, newExpectedBalance_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function unlock(
        uint256[] calldata utxoIndexes_,
        uint256 amount_
    ) external override {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _unlock($, msg.sender, utxoIndexes_, amount_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function unlock(UTXOshort[] calldata utxos_) external override {
        _unlock(msg.sender, utxos_);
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
    ) external view override returns (UTXOWithStatus memory) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIndentifier = _utxoIdentifier(txId_, vout_);
        return
            UTXOWithStatus(
                $.utxos[utxoIndentifier],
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
        returns (UTXOWithStatus memory, bytes memory, bytes memory)
    {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIndentifier = _utxoIdentifier(txId_, vout_);
        return (
            UTXOWithStatus(
                $.utxos[utxoIndentifier],
                $.utxoStatus[utxoIndentifier]
            ),
            $.tweaks[$.utxos[utxoIndentifier].tweakKey],
            $
                .accountInfo[$.utxos[utxoIndentifier].dstAddress]
                .unlockAddressScript
        );
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXOsForAccount(
        address account_
    ) external view returns (UTXOWithStatus[] memory utxos) {
        return _getUTXOsForAccount(account_, 0, type(uint256).max);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getUTXOsForAccount(
        address account_,
        uint256 start,
        uint256 end
    ) external view returns (UTXOWithStatus[] memory utxos) {
        return _getUTXOsForAccount(account_, start, end);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getTweakByKey(
        bytes32 key_
    ) external view returns (bytes memory tweak) {
        return _getSmartAccountsRegistryStorage().tweaks[key_];
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getFeeHistory() external view returns (Fee[] memory) {
        return _getSmartAccountsRegistryStorage().feeList;
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function getCurrentFee() external view returns (Fee memory) {
        return
            _getFee(
                _getSmartAccountsRegistryStorage(),
                uint64(block.timestamp)
            );
    }

    /* internal functions */

    function __SmartAccountsRegistry_init(
        bytes32 ledgerChainId_,
        address mailbox_,
        address token_,
        IRebalanceStrategy defaultRebalanceStrategy_
    ) internal onlyInitializing {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        $.ledgerChainId = ledgerChainId_;
        $.mailbox = IMailbox(mailbox_);
        $.token = token_;
        $.defaultRebalanceStrategy = defaultRebalanceStrategy_;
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
        for (uint256 i = 0; i < $.defiProtocols.length; ) {
            controlledAmount_ += $.defiProtocols[i].deposited(
                constrainedToken_,
                account_
            );
            unchecked {
                i++;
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
        bytes storage unlockAddressScript = $
            .accountInfo[lockMsg.dstAddress]
            .unlockAddressScript;
        if (unlockAddressScript.length == 0) {
            $.accountInfo[lockMsg.dstAddress].unlockAddressScript = lockMsg
                .unlockAddressScript;
        } else if (
            !BytesArrays.Same(unlockAddressScript, lockMsg.unlockAddressScript)
        ) {
            $.rejectedUtxos[lockMsg.dstAddress][utxoIdentifier_] = true;
        }

        if (
            _checkAndNotifyIfRejected(
                lockMsg.dstAddress,
                utxoIdentifier_,
                lockMsg.txId,
                lockMsg.vout,
                $
            )
        ) {
            return;
        }

        if ($.tweaks[lockMsg.tweakKey].length == 0) {
            $.tweaks[lockMsg.tweakKey] = lockMsg.tweak;
        }
        // console.logString("Here!!!");
        Fee memory fee = _getFee($, lockMsg.timestamp);

        $.utxos[utxoIdentifier_] = UTXO(
            lockMsg.amount,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.timestamp,
            fee.fee,
            lockMsg.tweakKey,
            lockMsg.dstAddress,
            lockMsg.unlockingChallengeResolutionSig,
            lockMsg.rebalanceChallengeResolutionSig,
            lockMsg.operatorUnlockSig
        );
        $.utxoStatus[utxoIdentifier_] = UTXOStatus.CollateralPending;

        emit LockPending(
            lockMsg.dstAddress,
            lockMsg.txId,
            lockMsg.vout,
            lockMsg.amount
        );
        return;
    }

    function _verifyAndMint(
        SmartAccountsRegistryStorage storage $,
        BsaAssets.LockConfirmedMsg memory lockMsg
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

        AccountInfo storage accountInfo_ = $.accountInfo[utxo.dstAddress];

        accountInfo_.utxoIds.push(utxoIdentifier_);
        $.utxoStatus[utxoIdentifier_] = UTXOStatus.CollateralActive;
        accountInfo_.expectedBalance += utxo.value;
        IBaseLBTC($.token).mint(utxo.dstAddress, utxo.value);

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
        uint256 amount_
    ) internal {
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

            bytes memory rawPayload = BsaAssets.encodeLockDiscarded(
                utxo_.txId,
                utxo_.vout,
                uint8(UTXOStatus.Unlocked)
            );

            $.mailbox.send(
                $.ledgerChainId,
                BsaAssets.BSA_MODULE_ADDRESS,
                BsaAssets.LEDGER_CALLER,
                rawPayload
            );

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

        emit NewAccountBalance(account_, accountInfo_.expectedBalance);
    }

    function _unlock(address account_, UTXOshort[] calldata utxos_) internal {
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
        _unlock($, account_, utxoIndexes, uint256(0));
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
            bytes memory rawPayload = BsaAssets.encodeLockDiscarded(
                txId_,
                vout_,
                uint8(UTXOStatus.Rejected)
            );

            $.mailbox.send(
                $.ledgerChainId,
                BsaAssets.BSA_MODULE_ADDRESS,
                BsaAssets.LEDGER_CALLER,
                rawPayload
            );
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

    function _changeMailbox(address newVal) internal {
        if (address(newVal) == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit MailboxChanged(address($.mailbox), newVal);
        $.mailbox = IMailbox(newVal);
    }

    function _changeLedgerChainID(bytes32 newVal) internal {
        if (newVal == bytes32(0)) revert ZeroValue();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit LedgerChainIdChanged($.ledgerChainId, newVal);
        $.ledgerChainId = newVal;
    }

    function _setArbiterVersionValidity(
        SmartAccountsRegistryStorage storage $,
        ArbiterVersionValidity memory validity_
    ) internal {
        if (validity_.pcr0.length != 48) {
            revert ArbiterPcr0Malformed();
        }
        bytes32 key = keccak256(validity_.pcr0);
        if (
            validity_.expiration != 0 &&
            (block.timestamp + MAX_TIME_TILL_EXPIRATION <
                validity_.expiration ||
                block.timestamp + MIN_TIME_TILL_EXPIRATION >
                validity_.expiration)
        ) {
            revert ArbiterVersionExpirationWrong();
        }
        $.arbiterVersions[key] = validity_;
        emit ArbiterVersionSet(key, validity_.pcr0, validity_.expiration);
    }

    function _setDefaultRebalanceStrategy(IRebalanceStrategy newVal) internal {
        if (address(newVal) == address(0)) {
            revert ZeroAddress();
        }
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        IRebalanceStrategy oldVal = $.defaultRebalanceStrategy;
        $.defaultRebalanceStrategy = newVal;
        emit DefaultRebalanceStrategyChanged(oldVal, newVal);
    }

    function _isRebalanceStrategyWhitelisted(
        SmartAccountsRegistryStorage storage $,
        IRebalanceStrategy strategy
    ) internal view returns (bool) {
        bool found = false;
        for (uint256 i; i < $.rebalanceStrategies.length; i++) {
            if ($.rebalanceStrategies[i] == strategy) {
                found = true;
                break;
            }
        }
        return found;
    }

    function _addRebalanceStrategy(IRebalanceStrategy strategy_) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (_isRebalanceStrategyWhitelisted($, strategy_)) {
            revert RebalanceStargegyAlreadyKnown();
        }
        $.rebalanceStrategies.push(strategy_);
        emit RebalanceStrategyAdded(strategy_);
    }

    function _removeRebalanceStrategy(IRebalanceStrategy strategy_) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        for (uint256 i; i < $.rebalanceStrategies.length; i++) {
            if ($.rebalanceStrategies[i] == strategy_) {
                $.rebalanceStrategies[i] = $.rebalanceStrategies[
                    $.rebalanceStrategies.length - 1
                ];
                $.rebalanceStrategies.pop();
                emit RebalanceStrategyRemoved(strategy_);
                return;
            }
        }
        revert RebalanceStargegyUnknown();
    }

    function _getFee(
        SmartAccountsRegistryStorage storage $,
        uint64 timestamp
    ) internal view returns (Fee memory) {
        if ($.feeList.length == 0) {
            revert FeeNotSet();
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
        revert FeeNotSet();
    }

    function _addNewFee(
        SmartAccountsRegistryStorage storage $,
        uint64 timestamp,
        uint32 fee
    ) internal {
        if (
            $.feeList.length > 0 &&
            $.feeList[$.feeList.length - 1].timestamp > timestamp
        ) {
            revert FeeNotLatest();
        }
        $.feeList.push(Fee(timestamp, fee));
        emit NewFeeAdded(timestamp, fee);
    }

    function _getUTXOsForAccount(
        address account_,
        uint256 start,
        uint256 end
    ) internal view returns (UTXOWithStatus[] memory utxos) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        end = Math.min($.accountInfo[account_].utxoIds.length, end);
        if (start > end) {
            revert WrondArrayStartIndex();
        }
        utxos = new UTXOWithStatus[](end - start);
        for (uint256 i = start; i < end; ) {
            bytes32 utxoId = $.accountInfo[account_].utxoIds[i];
            UTXO memory utxo = $.utxos[utxoId];
            utxos[i - start] = UTXOWithStatus(utxo, $.utxoStatus[utxoId]);
            unchecked {
                i++;
            }
        }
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
