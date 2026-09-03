// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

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
import {SmartAccountsRegistryStorage} from "./SmartAccountsRegistryStorage.sol";
import "./libraries/BsaAssets.sol";
import {BytesArrays} from "./libraries/Arrays.sol";
import {IBSABascule} from "../bascule/interfaces/IBSABascule.sol";
import {SafeTransferLib} from "solady/src/utils/SafeTransferLib.sol";
import {Assets} from "../LBTC/libraries/Assets.sol";
import {LChainId} from "../libs/LChainId.sol";

/// @title Smart Accounts Registry
/// @author Lombard.Finance
/// @custom:security-contact security@lombard.finance
/// @custom:oz-upgrades-unsafe-allow external-library-linking
contract SmartAccountsRegistry is
    ISmartAccountsRegistry,
    IHandler,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable
{
    using SafeERC20 for IERC20;
    using EnumerableSet for EnumerableSet.AddressSet;

    error MailboxExpected();
    error WrongSender();
    error WrongSourceChain(bytes32 chainId);
    error GmpMessageProcessingError(bytes res);
    error ZeroValue();
    error UnknownMessageType(bytes4 selector);
    error WrongArrayStartIndex();
    error DefiProtocolAlreadyAdded();
    error DefiProtocolNotFound();
    error UnexpectedDefiProtocolToken();
    error EmptyArray();
    error WrongDeFiBalance();
    error MalformedMessage();

    event MailboxChanged(address indexed prevVal, address indexed newVal);
    event SarConfigChanged(address indexed prevVal, address indexed newVal);
    event LedgerChainIdChanged(bytes32 indexed prevVal, bytes32 indexed newVal);
    event RebalanceThresholdChanged(uint256 prevVal, uint256 newVal);
    event UtxoRegistrationParamsChanged(
        uint256 prevFee,
        uint256 newFee,
        uint256 prevTimeLimit,
        uint256 newTimeLimit,
        uint256 prevRefund,
        uint256 newRefund
    );
    event UtxoRegistrationFeesClaimed(address indexed to, uint256 amount);

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.SmartAccountsRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SMART_ACCOUNTS_REGISTRY_STORAGE_LOCATION =
        0x07d96eb36877928c5d8c5acc3dacb65d83cc3eafe87f24247b9f5d23f0955e00;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant REBALANCE_ADMIN_ROLE =
        keccak256("REBALANCE_ADMIN_ROLE");
    bytes32 public constant DEFI_ADMIN_ROLE = keccak256("DEFI_ADMIN_ROLE");
    bytes32 public constant TREASURER_ROLE = keccak256("TREASURER_ROLE");

    /// @dev Lower bound on the rebalance tolerance (100 sats; LBTC has 8 decimals,
    /// so 1 unit = 1 sat). Zero would let a share-based adapter's ≤1-unit rounding
    /// read a fully backed account as imbalanced and seizable.
    uint256 public constant MIN_REBALANCE_THRESHOLD = 100;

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
        address treasury_,
        uint256 rebalanceThreshold_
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
            config_,
            treasury_,
            rebalanceThreshold_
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
     * @inheritdoc ISmartAccountsRegistry
     */
    function addDefiProtocol(
        address protocol_
    ) external onlyRole(DEFI_ADMIN_ROLE) {
        if (protocol_ == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (IDeFiProtocolAdapter(protocol_).token() != $.token) {
            revert UnexpectedDefiProtocolToken();
        }
        if (!$.defiProtocols.add(protocol_)) revert DefiProtocolAlreadyAdded();
        IERC20($.token).forceApprove(protocol_, type(uint256).max);
        emit AddedDefiProtocol(protocol_);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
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

    function ledgerChainId() external view returns (bytes32) {
        return _getSmartAccountsRegistryStorage().ledgerChainId;
    }

    /// @inheritdoc ISmartAccountsRegistry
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

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function sarConfig() external view override returns (ISarConfig) {
        return _getSmartAccountsRegistryStorage().config;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function bascule() external view override returns (IBSABascule) {
        return _getSmartAccountsRegistryStorage().bascule;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function changeBascule(
        IBSABascule bascule_
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeBascule(bascule_);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function changeTreasury(
        address newTreasury
    ) external override onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeTreasury(newTreasury);
    }

    /// @inheritdoc ISmartAccountsRegistry
    function treasury() external view override returns (address) {
        return _getSmartAccountsRegistryStorage().treasury;
    }

    /**
     * Change the rebalance threshold.
     * This threshold is maximum allowed deviation about user's actual balance
     * vs expected balance.
     * @param newVal the new rebalance threshold in wei.
     *
     * Emits a {RebalanceThresholdChanged} event.
     */
    function changeRebalanceThreshold(
        uint256 newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeRebalanceThreshold(newVal);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function rebalanceThreshold() external view returns (uint256) {
        return _getSmartAccountsRegistryStorage().rebalanceThreshold;
    }

    /**
     * Change the depositor UTXO pre-registration parameters:
     * - the fee (in wei per UTXO) a depositor pays on {storeLockData};
     *   it is escrowed in the registry and compensates the future costs of
     *   the Token Operator completing the registration and executing the mint;
     * - the time limit (in blocks) after `storeLockData` during which a
     *   pre-registered UTXO cannot be rejected by the depositor, giving the Token
     *   Operator time to complete the registration before the depositor can pull
     *   the escrowed fee back. Each registration records its own deadline, so
     *   changing this leaves outstanding ones alone.
     * - the amount (in wei per UTXO) refunded when a depositor rejects a
     *   pre-registration the Token Operator has already completed: posting the
     *   signatures cost the operator gas, so the rest of the escrow is kept and
     *   credited to them. Registrations still awaiting signatures are always
     *   refunded in full.
     * @param fee_ the new fee in wei per UTXO.
     * @param timeLimit_ the new time limit in blocks.
     * @param refund_ the new refund in wei per UTXO, at most `fee_`.
     *
     * Emits a {UtxoRegistrationParamsChanged} event.
     */
    function changeUtxoRegistrationParams(
        uint256 fee_,
        uint256 timeLimit_,
        uint256 refund_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        // The per-UTXO escrow record holds the fee as uint192.
        if (fee_ > type(uint192).max || refund_ > fee_) revert IncorrectFee();
        // ...and the `canRejectAfterBlock` it snapshots as uint64, which the escrow
        // computes as `block.number + timeLimit_`.
        if (timeLimit_ > type(uint64).max - block.number) {
            revert IncorrectTimeLimit();
        }
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit UtxoRegistrationParamsChanged(
            $.utxoRegistrationFee,
            fee_,
            $.utxoRegistrationTimeLimit,
            timeLimit_,
            $.utxoRegistrationRefund,
            refund_
        );
        $.utxoRegistrationFee = fee_;
        $.utxoRegistrationTimeLimit = timeLimit_;
        $.utxoRegistrationRefund = refund_;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUtxoRegistrationFee() external view returns (uint256) {
        return _getSmartAccountsRegistryStorage().utxoRegistrationFee;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUtxoRegistrationTimeLimit() external view returns (uint256) {
        return _getSmartAccountsRegistryStorage().utxoRegistrationTimeLimit;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUtxoRegistrationRefund() external view returns (uint256) {
        return _getSmartAccountsRegistryStorage().utxoRegistrationRefund;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function claimableUtxoRegistrationFees() external view returns (uint256) {
        return _getSmartAccountsRegistryStorage().claimableUtxoRegistrationFees;
    }

    /**
     * Restricted method to withdraw the escrowed registration fees of UTXOs
     * whose locks reached `CollateralActive` with the mint. Fees of UTXOs
     * still awaiting completion or mint are not claimable.
     * @param to_ the recipient of the fees
     *
     * Emits a {UtxoRegistrationFeesClaimed} event.
     */
    function claimUtxoRegistrationFees(
        address to_
    ) external onlyRole(TREASURER_ROLE) nonReentrant {
        if (to_ == address(0)) revert ZeroAddress();
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        uint256 amount = $.claimableUtxoRegistrationFees;
        if (amount == 0) revert ZeroValue();
        $.claimableUtxoRegistrationFees = 0;
        SafeTransferLib.safeTransferETH(to_, amount);
        emit UtxoRegistrationFeesClaimed(to_, amount);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function releaseStrandedRegistrationFees(
        address account_,
        UTXOshort[] calldata utxos_
    ) external onlyRole(TREASURER_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        BsaAssets.releaseStrandedRegistrationFees($, account_, utxos_);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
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
        if (payload.msgSender != Assets.ASSETS_MODULE_ADDRESS) {
            revert WrongSender();
        }
        // The sender is a protocol-wide constant; only the inbound path reaching
        // our Ledger may mint. See bsa/README.md, "Minting".
        bytes32 sourceChainId = $.mailbox.getInboundMessagePath(
            payload.msgPath
        );
        if (sourceChainId != $.ledgerChainId) {
            revert WrongSourceChain(sourceChainId);
        }
        bytes memory rawPayload = payload.msgBody;
        if (rawPayload.length < 4) {
            revert MalformedMessage();
        }
        bytes4 selector;
        assembly {
            selector := mload(add(rawPayload, 0x20)) // first 4 bytes
        }
        if (selector == BsaAssets.LOCK_CONFIRMED_MSG_SELECTOR) {
            BsaAssets.LockConfirmedMsg memory decodedMsg = BsaAssets
                .decodeLockConfirmedMsg(rawPayload);
            BsaAssets.verifyAndMint($, decodedMsg, payload.msgNonce);
        } else {
            revert UnknownMessageType(selector);
        }
        return new bytes(0);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function reject(
        UTXOshort[] calldata utxos_
    ) external override nonReentrant {
        _reject(msg.sender, utxos_, msg.sender);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function rejectTo(
        UTXOshort[] calldata utxos_,
        address refundRecipient_
    ) external override nonReentrant {
        if (refundRecipient_ == address(0)) revert ZeroAddress();
        _reject(msg.sender, utxos_, refundRecipient_);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function rebalance(
        address account_,
        uint256 utxoLimit_
    ) external override onlyRole(REBALANCE_ADMIN_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        AccountInfo storage accountInfo_ = $.accountInfo[account_];
        uint256 expectedBalance_ = accountInfo_.expectedBalance;
        uint256 currentBalance_ = _currentBalance(account_, true);

        if (expectedBalance_ <= currentBalance_ + $.rebalanceThreshold) {
            revert NoImbalance();
        }

        if (accountInfo_.utxoIds.length == 0) {
            revert EmptyArray();
        }

        uint256 spentAmount_ = 0;
        uint256 deficit_ = expectedBalance_ - currentBalance_;
        // Spend from the tail, stop at either bound; survivors are never read
        // (expectedBalance == sum of utxoIds values). O(utxoLimit_) — see
        // bsa/README.md, "Rebalance".
        uint256 i = accountInfo_.utxoIds.length;
        // Floor index instead of counting utxoLimit_ down: at most utxoLimit_
        // entries off the tail.
        uint256 floor_ = i > utxoLimit_ ? i - utxoLimit_ : 0;
        while (i > floor_ && deficit_ > spentAmount_) {
            unchecked {
                --i;
            }
            bytes32 utxoId = accountInfo_.utxoIds[i];
            UTXO storage utxo = $.utxos[account_][utxoId];
            uint256 value_ = utxo.value;

            $.utxoRefs[utxoId].status = UTXOStatus.SpentOnRebalance;
            emit SpentOnRebalance(account_, utxo.txId, utxo.vout, value_);

            // Operator-gated path: the Mailbox fee (if any) is the operator's to
            // handle via fee exemption, not funded here.
            _sendLockDiscarded(
                $,
                utxo.txId,
                utxo.vout,
                value_,
                LockDiscardedAction.SpentOnRebalance,
                0
            );

            accountInfo_.utxoIds.pop();
            // delete $.utxos[account_][utxoId]; // ToDO: Change logic to delete this UTXO later

            spentAmount_ += value_;
        }

        uint256 newExpectedBalance_ = expectedBalance_ - spentAmount_;
        accountInfo_.expectedBalance = newExpectedBalance_;

        emit AccountBalanceUpdated(account_, newExpectedBalance_);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function unlock(
        uint256[] calldata utxoIndexes_,
        uint256 amount_
    ) external payable override nonReentrant {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _unlock(
            $,
            msg.sender,
            utxoIndexes_,
            amount_,
            LockDiscardedAction.UnlockedCooperative
        );
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function unlock(
        UTXOshort[] calldata utxos_
    ) external payable override nonReentrant {
        _unlock(msg.sender, utxos_, LockDiscardedAction.UnlockedCooperative);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function unilateralUnlock(
        uint256[] calldata utxoIndexes_,
        uint256 amount_
    ) external payable override nonReentrant {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        _unlock(
            $,
            msg.sender,
            utxoIndexes_,
            amount_,
            LockDiscardedAction.UnlockedUnilateral
        );
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function unilateralUnlock(
        UTXOshort[] calldata utxos_
    ) external payable override nonReentrant {
        _unlock(msg.sender, utxos_, LockDiscardedAction.UnlockedUnilateral);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function setPreferredRebalanceOrder(
        UTXOshort[] calldata utxos_
    ) external override {
        _setPreferredRebalanceOrder(msg.sender, utxos_);
    }

    /* getters */

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function currentBalance(
        address account_
    ) external view override returns (uint256 balance) {
        return _currentBalance(account_, true);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function isImbalanced(
        address account_
    ) external view override returns (bool) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        return
            $.accountInfo[account_].expectedBalance >
            _currentBalance(account_, true) + $.rebalanceThreshold;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getImbalances(
        address[] calldata accounts
    ) external view returns (int256[] memory) {
        int256[] memory result = new int256[](accounts.length);
        for (uint256 i; i < accounts.length; i++) {
            uint256 expectedBalance = _getSmartAccountsRegistryStorage()
                .accountInfo[accounts[i]]
                .expectedBalance;

            uint256 actualBalance = _currentBalance(accounts[i], false);
            if (actualBalance == type(uint256).max) {
                result[i] = type(int256).max;
            } else if (expectedBalance > actualBalance) {
                result[i] = int256(expectedBalance - actualBalance);
            } else if (
                actualBalance - expectedBalance > type(uint256).max / 2
            ) {
                result[i] = type(int256).max;
            } else {
                result[i] = int256(actualBalance - expectedBalance) * -1;
            }
        }
        return result;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function isUTXORejected(
        address account_,
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (bool isRejected) {
        return
            _isRejected(
                account_,
                _utxoIdentifier(txId_, vout_),
                _getSmartAccountsRegistryStorage()
            );
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUTXODetails(
        address account_,
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (UTXOExtended memory utxo) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIndentifier = _utxoIdentifier(txId_, vout_);
        (address account, UTXOStatus status) = _resolveUtxo(
            $,
            account_,
            utxoIndentifier
        );
        return
            _extendUtxo($, account, $.utxos[account][utxoIndentifier], status);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function canStoreLockData(
        address account_,
        bytes32 txId_,
        uint32 vout_
    ) external view override returns (bool canStore) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        // One checker shared with the write paths, so this cannot drift from them.
        return
            BsaAssets.getStoreLockDataBlocker(
                $,
                account_,
                _utxoIdentifier(txId_, vout_)
            ) == BsaAssets.StoreLockDataBlocker.None;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUTXODetailsWithTweak(
        address account_,
        bytes32 txId_,
        uint32 vout_
    )
        external
        view
        override
        returns (
            UTXOExtended memory utxo,
            bytes memory tweak,
            bytes memory unlockAddressScript
        )
    {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        bytes32 utxoIdentifier = _utxoIdentifier(txId_, vout_);
        (address account, UTXOStatus status) = _resolveUtxo(
            $,
            account_,
            utxoIdentifier
        );
        UTXO storage utxo_ = $.utxos[account][utxoIdentifier];
        return (
            _extendUtxo($, account, utxo_, status),
            $.tweakData[utxo_.tweakKey].tweak,
            $.tweakData[utxo_.tweakKey].unlockAddressScript
        );
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUTXOsForAccount(
        address account_
    ) external view returns (UTXOExtended[] memory utxos) {
        return _getUTXOsForAccount(account_, 0, type(uint256).max);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getUTXOsForAccount(
        address account_,
        uint256 start,
        uint256 end
    ) external view returns (UTXOExtended[] memory utxos) {
        return _getUTXOsForAccount(account_, start, end);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getTweakByKey(
        bytes32 key_
    ) external view returns (bytes memory tweak) {
        return _getSmartAccountsRegistryStorage().tweakData[key_].tweak;
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getFeeHistory()
        external
        view
        returns (ISarConfig.Fee[] memory fees)
    {
        return _getSmartAccountsRegistryStorage().config.getFeeHistory();
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function getCurrentFee() external view returns (ISarConfig.Fee memory fee) {
        return
            _getSmartAccountsRegistryStorage().config.getFee(
                uint64(block.timestamp)
            );
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function defiChainId() external view returns (bytes32) {
        return LChainId.get();
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function verifyAndStoreLockData(
        LockPendingSet calldata lockPendingSet
    ) external override onlyRole(OPERATOR_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        BsaAssets.verifyAndStoreLockData($, lockPendingSet);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function storeLockData(
        DepositorLockPendingSet calldata lockPendingSet
    ) external payable override nonReentrant {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (lockPendingSet.defiAddress != _msgSender()) revert Unauthorized();
        if (lockPendingSet.elements.length == 0) revert EmptyArray();
        if (
            msg.value != $.utxoRegistrationFee * lockPendingSet.elements.length
        ) {
            revert IncorrectFee();
        }
        BsaAssets.storeLockData($, lockPendingSet);
    }

    /**
     * @inheritdoc ISmartAccountsRegistry
     */
    function completeLockData(
        LockCompletionSet calldata lockCompletionSet
    ) external override onlyRole(OPERATOR_ROLE) {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        BsaAssets.completeLockData($, lockCompletionSet);
    }

    /**
     * @notice Rescue ERC20 tokens locked up in this contract.
     * @dev Only TREASURER_ROLE
     * @param tokenContract ERC20 token contract address
     * @param to Recipient address
     * @param amount Amount to withdraw
     */
    function rescueERC20(
        IERC20 tokenContract,
        address to,
        uint256 amount
    ) external onlyRole(TREASURER_ROLE) {
        SafeERC20.safeTransfer(tokenContract, to, amount);
    }

    /* internal functions */

    function __SmartAccountsRegistry_init(
        bytes32 ledgerChainId_,
        address mailbox_,
        address token_,
        address config_,
        address treasury_,
        uint256 rebalanceThreshold_
    ) internal onlyInitializing {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        if (token_ == address(0)) revert ZeroAddress();
        $.token = token_;

        _changeMailbox(mailbox_);
        _changeSarConfig(config_);
        _changeLedgerChainID(ledgerChainId_);
        _changeTreasury(treasury_);
        _changeRebalanceThreshold(rebalanceThreshold_);
    }

    /**
     * Returns the balance of an account according to controlled funds in supported defi protocols.
     *
     * @param account_ the account to get the balance of
     * @param revertOnError_ this function revert in case of error if set
     * @return balance_ the current balance of the account
     */
    function _currentBalance(
        address account_,
        bool revertOnError_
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
            uint256 bal = IDeFiProtocolAdapter($.defiProtocols.at(i)).deposited(
                account_
            );
            if (bal == type(uint256).max) {
                if (revertOnError_) {
                    revert WrongDeFiBalance();
                }
                return type(uint256).max;
            }
            controlledAmount_ += bal;
            unchecked {
                ++i;
            }
        }

        return controlledAmount_;
    }

    function _reject(
        address account_,
        UTXOshort[] calldata utxos_,
        address refundRecipient_
    ) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        uint256 refund_ = BsaAssets.reject($, account_, utxos_);
        if (refund_ > 0) {
            SafeTransferLib.safeTransferETH(refundRecipient_, refund_);
        }
    }

    function _unlock(
        SmartAccountsRegistryStorage storage $,
        address account_,
        uint256[] memory utxoIndexes_,
        uint256 amount_,
        LockDiscardedAction action_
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

        // Depositor funds the exit: one Mailbox fee per discarded UTXO, plus the
        // cooperative fee if cooperative. See bsa/README.md, "Unlock".
        uint256 msgFee = _lockDiscardedMsgFee($);
        uint256 count = utxoIndexes_.length;
        uint256 coopFee = action_ == LockDiscardedAction.UnlockedCooperative
            ? $.config.getCooperativeUnlockFee(count)
            : 0;
        uint256 requiredValue = msgFee * count + coopFee;
        if (msg.value < requiredValue) {
            revert IncorrectFee();
        }

        uint256 withdrawnAmount_ = 0;
        for (uint256 i = utxoIndexes_.length - 1; i < type(uint256).max; ) {
            bytes32 utxoIdentifier_ = utxoIds_[utxoIndexes_[i]];
            UTXO memory utxo_ = $.utxos[account_][utxoIdentifier_];
            if (
                $.utxoRefs[utxoIdentifier_].status !=
                UTXOStatus.CollateralActive
            ) {
                revert UTXONotCollateral();
            }

            $.utxoRefs[utxoIdentifier_].status = UTXOStatus.Unlocked;
            withdrawnAmount_ += utxo_.value;

            utxoIds_[utxoIndexes_[i]] = utxoIds_[utxoIds_.length - 1];
            utxoIds_.pop(); // ToDO: Change logic to delete this UTXO later
            // delete $.utxos[account_][utxoIdentifier_]; // ToDO: Change logic to delete this UTXO later

            _sendLockDiscarded(
                $,
                utxo_.txId,
                utxo_.vout,
                utxo_.value,
                action_,
                msgFee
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

        emit AccountBalanceUpdated(account_, accountInfo_.expectedBalance);

        // ETH transfers last: cooperative fee to treasury, overpayment refunded.
        if (coopFee > 0) {
            if ($.treasury == address(0)) revert ZeroAddress();
            SafeTransferLib.safeTransferETH($.treasury, coopFee);
        }
        uint256 refund = msg.value - requiredValue;
        if (refund > 0) {
            SafeTransferLib.safeTransferETH(msg.sender, refund);
        }
    }

    function _unlock(
        address account_,
        UTXOshort[] calldata utxos_,
        LockDiscardedAction action_
    ) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        uint256[] memory utxoIndexes = BsaAssets.findAndSortUtxoIndexes(
            $,
            account_,
            utxos_
        );
        _unlock($, account_, utxoIndexes, uint256(0), action_);
    }

    /// @dev Per-message Mailbox fee for a LockDiscarded send. The fee depends only
    /// on payload length, constant here, so a representative encoding sizes it.
    function _lockDiscardedMsgFee(
        SmartAccountsRegistryStorage storage $
    ) internal view returns (uint256) {
        bytes memory sample = BsaAssets.encodeLockDiscarded(
            bytes32(uint256(1)), // non-zero: encodeLockDiscarded rejects a zero txId
            0,
            0,
            uint8(LockDiscardedAction.UnlockedUnilateral)
        );
        return $.mailbox.getFee(address(this), sample);
    }

    function _setPreferredRebalanceOrder(
        address account_,
        UTXOshort[] calldata utxos_
    ) internal {
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        BsaAssets.setPreferredRebalanceOrder($, account_, utxos_);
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
        uint256 amount_,
        LockDiscardedAction action_,
        uint256 fee_
    ) internal {
        bytes memory rawPayload = BsaAssets.encodeLockDiscarded(
            txId_,
            vout_,
            amount_,
            uint8(action_)
        );
        $.mailbox.send{value: fee_}(
            $.ledgerChainId,
            Assets.ASSETS_MODULE_ADDRESS,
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

    function _changeRebalanceThreshold(uint256 newVal) internal {
        if (newVal < MIN_REBALANCE_THRESHOLD) {
            revert RebalanceThresholdTooLow(MIN_REBALANCE_THRESHOLD, newVal);
        }
        SmartAccountsRegistryStorage
            storage $ = _getSmartAccountsRegistryStorage();
        emit RebalanceThresholdChanged($.rebalanceThreshold, newVal);
        $.rebalanceThreshold = newVal;
    }

    /// @dev Resolves a utxo to the account holding its lock data and its status.
    /// A named account is answered strictly from its own records; the zero
    /// address asks outpoint-wide ("whose is this?"). Nothing can be registered
    /// under the zero address.
    function _resolveUtxo(
        SmartAccountsRegistryStorage storage $,
        address account_,
        bytes32 utxoIdentifier
    ) private view returns (address account, UTXOStatus status) {
        UtxoRef memory ref = $.utxoRefs[utxoIdentifier];
        if (account_ == address(0) || ref.owner == account_) {
            return (ref.owner, ref.status);
        }
        status = $.pendingUtxoStatus[account_][utxoIdentifier];
        if (status != UTXOStatus.Unknown) {
            return (account_, status);
        }
        // A rejection keeps the record but clears the status; surface it under
        // the queried account for the arbitration path. See bsa/README.md.
        if ($.rejectedUtxos[account_][utxoIdentifier]) {
            return (account_, UTXOStatus.Rejected);
        }
        // Empty query returns no account: non-zero `account` means "record exists".
        return (address(0), UTXOStatus.Unknown);
    }

    /// @dev Decorates a stored UTXO with its status and the fee that applied at
    /// its timestamp. Shared by every UTXO getter: the struct encoding is bulky
    /// and the registry is close to the 24,576-byte contract size limit.
    function _extendUtxo(
        SmartAccountsRegistryStorage storage $,
        address account,
        UTXO storage utxo,
        UTXOStatus status
    ) private view returns (UTXOExtended memory) {
        return
            UTXOExtended(
                utxo,
                $.config.getFee(utxo.timestamp).fee,
                status,
                account
            );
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
            utxos[i - start] = _extendUtxo(
                $,
                account_,
                $.utxos[account_][utxoId],
                $.utxoRefs[utxoId].status
            );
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
