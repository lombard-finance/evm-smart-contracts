// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Arrays} from "@openzeppelin/contracts/utils/Arrays.sol";
import {Comparators} from "@openzeppelin/contracts/utils/Comparators.sol";
import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {IERC165} from "@openzeppelin/contracts-upgradeable/utils/introspection/ERC165Upgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IHandler, GMPUtils} from "../gmp/IHandler.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBaseLBTC} from "../LBTC/interfaces/IBaseLBTC.sol";
import "./interfaces/IDeFiProtocolAdapter.sol";
import "./interfaces/ISmartAccountsRegistry.sol";
import "./interfaces/IRebalanceStrategy.sol";
import "./BsaAssets.sol";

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

    event MailboxChanged(address indexed prevVal, address indexed newVal);
    event LedgerChainIdChanged(bytes32 indexed prevVal, bytes32 indexed newVal);

    struct AccountInfo {
        uint256 expectedBalance;
        UTXO[] utxos;
        IRebalanceStrategy rebalanceStrategy;
    }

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
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.SmartAccountsRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION =
        0x07d96eb36877928c5d8c5acc3dacb65d83cc3eafe87f24247b9f5d23f0955e00;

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
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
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
     * @param newVal The new address.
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
     * @param newVal The new address.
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
    function setRebalanceStrategy(
        IRebalanceStrategy strategy_
    ) external override {
        // TODO: whitelist allowed rebalance strategies
        _getSmartAccountsRegistryStorage()
            .accountInfo[msg.sender]
            .rebalanceStrategy = strategy_;
    }

    function acceptBond(
        bytes calldata rawPayload,
        bytes calldata proof
    ) external override nonReentrant {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        (, bool success, bytes memory result) = $.mailbox.deliverAndHandle(
            rawPayload,
            proof
        );
        if (!success) {
            revert GmpMessageProcessingError(result);
        }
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
        BsaAssets.DepositedMsg memory decodedMsg = BsaAssets.decodeDepositedMsg(
            payload.msgBody
        );
        bool shouldMint = _verifyAndStoreDepositData(
            $,
            payload.msgNonce,
            decodedMsg
        );

        if (shouldMint) {
            IBaseLBTC($.token).mint(decodedMsg.dstAddress, decodedMsg.amount);
        }
        return new bytes(0);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function reject(UTXO[] calldata utxos_) external override {
        _reject(msg.sender, utxos_);
    }

    /**
     * @inheritdoc ISmartAccountRegistry
     */
    function rebalance(address account_) external override {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        AccountInfo storage accountInfo_ = $.accountInfo[account_];
        uint256 expectedBalance_ = accountInfo_.expectedBalance;
        uint256 currentBalance_ = _currentBalance(account_);

        if (expectedBalance_ <= currentBalance_) {
            revert NoImbalance();
        }

        IRebalanceStrategy rebalanceStrategy_ = accountInfo_.rebalanceStrategy;
        if (address(rebalanceStrategy_) == address(0)) {
            rebalanceStrategy_ = $.defaultRebalanceStrategy;
        }

        (
            uint256[] memory spentUtxos_,
            uint256 newExpectedBalance_
        ) = rebalanceStrategy_.rebalance(
                accountInfo_.utxos,
                expectedBalance_ - currentBalance_
            );
        // TODO: check strategy returned consistent values

        Arrays.sort(spentUtxos_, Comparators.gt);
        if (spentUtxos_[0] >= accountInfo_.utxos.length) {
            // Shold never happen
            revert UnexpectedSpentUtxoList();
        }
        for (uint256 i = 0; i < spentUtxos_.length; ) {
            UTXO storage spentUtxo = accountInfo_.utxos[spentUtxos_[i]];
            $.utxoStatus[
                _utxoIdentifier(spentUtxo.txId, spentUtxo.vout)
            ] = UTXOStatus.SpentOnRebalance;
            emit SpentOnRebalance(
                account_,
                spentUtxo.txId,
                spentUtxo.vout,
                spentUtxo.value
            );
            accountInfo_.utxos[spentUtxos_[i]] = accountInfo_.utxos[
                accountInfo_.utxos.length - 1
            ];
            accountInfo_.utxos.pop();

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
    function withdraw(uint256[] calldata utxoIndexes_) external override {
        _withdraw(msg.sender, utxoIndexes_);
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

    function _verifyAndStoreDepositData(
        SmartAccountsRegistryStorage storage $,
        uint256,
        BsaAssets.DepositedMsg memory depositedMsg
    ) internal returns (bool shouldMint) {
        AccountInfo storage accountInfo_ = $.accountInfo[
            depositedMsg.dstAddress
        ];

        // we use a single bytes32 to identify the utxo by shifting the txId to the left and adding the vout
        bytes32 utxoIdentifier_ = _utxoIdentifier(
            depositedMsg.txId,
            depositedMsg.vout
        );
        if (_isRejected(depositedMsg.dstAddress, utxoIdentifier_, $)) {
            // revert UTXORejected();
            bytes memory rawPayload = BsaAssets.encodeDepositDiscarded(
                depositedMsg.txId,
                depositedMsg.vout,
                depositedMsg.dstAddress,
                0
            );

            $.mailbox.send(
                $.ledgerChainId,
                BsaAssets.BSA_MODULE_ADDRESS,
                BsaAssets.LEDGER_CALLER,
                rawPayload
            );
            return false;
        }

        if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.Unknown) {
            revert UTXOAlreadyUsed();
        }

        accountInfo_.utxos.push(
            UTXO(depositedMsg.amount, depositedMsg.txId, depositedMsg.vout)
        );
        $.utxoStatus[utxoIdentifier_] = UTXOStatus.CollateralActive;
        accountInfo_.expectedBalance += depositedMsg.amount;

        emit BondAccepted(
            depositedMsg.dstAddress,
            depositedMsg.txId,
            depositedMsg.vout,
            depositedMsg.amount,
            depositedMsg.pubKey,
            depositedMsg.depositorUnboundChallengeSig,
            depositedMsg.depositorRebalanceSig,
            depositedMsg.operatorUnboundChallengeResolutionSig,
            depositedMsg.oparatorRebalanceChallengeResolutionSig,
            depositedMsg.operatorUnboundSig
        );
        return true;
    }

    function _reject(address account_, UTXO[] memory utxos_) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        for (uint256 i = 0; i < utxos_.length; ) {
            UTXO memory utxo_ = utxos_[i];
            bytes32 utxoIdentifier_ = _utxoIdentifier(utxo_.txId, utxo_.vout);
            if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.Unknown) {
                revert UTXOAlreadyUsed();
            }
            if (_isRejected(account_, utxoIdentifier_, $)) {
                revert UTXORejected();
            }
            $.rejectedUtxos[account_][utxoIdentifier_] = true;
            unchecked {
                i++;
            }
            emit DepositRejected(account_, utxo_.txId, utxo_.vout, utxo_.value);
        }
    }

    function _withdraw(
        address account_,
        uint256[] calldata utxoIndexes_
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

        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        AccountInfo storage accountInfo_ = $.accountInfo[account_];
        if (utxoIndexes_.length > accountInfo_.utxos.length) {
            revert InvalidIndex();
        }

        UTXO[] storage utxos_ = accountInfo_.utxos;

        // check that the last index is valid, so all of them are
        if (utxoIndexes_[utxoIndexes_.length - 1] >= utxos_.length) {
            revert InvalidIndex();
        }

        uint256 withdrawnAmount_ = 0;
        for (uint256 i = utxoIndexes_.length - 1; i < type(uint256).max; ) {
            UTXO memory utxo_ = utxos_[utxoIndexes_[i]];
            bytes32 utxoIdentifier_ = _utxoIdentifier(utxo_.txId, utxo_.vout);
            if ($.utxoStatus[utxoIdentifier_] != UTXOStatus.CollateralActive) {
                revert UTXONotCollateral();
            }

            $.utxoStatus[utxoIdentifier_] = UTXOStatus.Withdrawn;
            withdrawnAmount_ += utxo_.value;

            utxos_[utxoIndexes_[i]] = utxos_[utxos_.length - 1];
            utxos_.pop();

            emit Withdrawn(account_, utxo_.txId, utxo_.vout, utxo_.value);
            unchecked {
                i--;
            }
        }

        // update expected balance
        accountInfo_.expectedBalance -= withdrawnAmount_;

        // burn btc token
        // TODO: with the current BTC.b implementation we either give this contract minter role
        // or we handle such logic in the asset router

        emit NewAccountBalance(account_, accountInfo_.expectedBalance);
    }

    function _isRejected(
        address account_,
        bytes32 utxoIdentifier_,
        SmartAccountsRegistryStorage storage $
    ) internal view returns (bool) {
        return $.rejectedUtxos[account_][utxoIdentifier_];
    }

    function _utxoIdentifier(
        bytes32 txId_,
        uint32 vout_
    ) internal pure returns (bytes32) {
        return bytes32((uint256(txId_) << 32) | vout_);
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
