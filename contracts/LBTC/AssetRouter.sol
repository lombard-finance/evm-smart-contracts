// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControlDefaultAdminRulesUpgradeable} from "@openzeppelin/contracts-upgradeable/access/extensions/AccessControlDefaultAdminRulesUpgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";
import {ERC165Upgradeable, IERC165} from "@openzeppelin/contracts-upgradeable/utils/introspection/ERC165Upgradeable.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";
import {IGMPBascule} from "../bascule/interfaces/IGMPBascule.sol";
import {IAssetRouter} from "./interfaces/IAssetRouter.sol";
import {IAssetOperation} from "./interfaces/IAssetOperation.sol";
import {IOracle} from "./interfaces/IOracle.sol";
import {IHandler, GMPUtils} from "../gmp/IHandler.sol";
import {IMailbox} from "../gmp/IMailbox.sol";
import {IBaseLBTC} from "./interfaces/IBaseLBTC.sol";
import {Actions} from "../libs/Actions.sol";
import {BitcoinUtils} from "../libs/BitcoinUtils.sol";
import {LChainId} from "../libs/LChainId.sol";
import {Assert} from "./libraries/Assert.sol";
import {Assets} from "./libraries/Assets.sol";
import {Validation} from "./libraries/Validation.sol";

/**
 * @title Router to store xxxLBTC Staking paths and token's name.
 * @author Lombard.Finance
 * @notice This contract is part of the Lombard.Finance protocol
 * @dev Fee collection on redeem and StakedLBTC deposit paths uses burn-then-mint to treasury
 *      (not a user transfer) so callers do not need a separate fee approval. Those treasury
 *      mints go through the token's `MINTER_ROLE` entrypoint and consume the {AssetRouter}
 *      minter rate-limit bucket; burns do not release bucket capacity.
 *
 *      The fixed per-token `depositFee` is different: it is split off the release mint
 *      itself (`amount - fee` to the recipient, `fee` to treasury), so it needs no approval
 *      and adds nothing to bucket consumption beyond the release `amount`.
 *
 *      For `StakedLBTC` there is no separate per-token proof-mint bucket: ordinary release/proof
 *      claims also reach `StakedLBTC.mint(address,uint256)` with `msg.sender == AssetRouter`
 *      (via `handlePayload`), so release claims, redeem-fee mints, and `mintWithFee` fee legs all
 *      share the single `minterRateLimits[AssetRouter]` bucket. This single AssetRouter-wide quota
 *      is intended: the limit must be sized for aggregate throughput across all of these flows, and
 *      short-window cross-user contention (one user's fee or release traffic temporarily reducing
 *      another user's available capacity, up to a transient `RateLimitExceeded`) is expected.
 *
 *      Lombard acknowledges the following expected behaviour when the AssetRouter bucket is
 *      tight or exhausted:
 *      - `redeem` / `redeemForBtc` may revert on the fee mint even though the operation is
 *        net supply-reducing (user burns `amount + fee`).
 *      - `mintWithFee` (StakedLBTC) counts both the deposit mint and the fee mint against the
 *        same bucket (`amount + fee` consumed; net supply increase is only `amount`). A deposit
 *        with `amount == remainingCapacity` can revert on the fee step.
 *      - An inbound StakedLBTC release claim can revert with `RateLimitExceeded` if unrelated
 *        fee/release traffic has exhausted the shared bucket within the window, and vice-versa.
 *
 *      NativeLBTC and BridgeTokenAdapter proof mints instead consume their own `address(this)`
 *      bucket, and NativeLBTC proof mints with fee use `_transfer` for the commission, so they are
 *      not subject to this double-count or to StakedLBTC release/fee contention on the AssetRouter
 *      bucket. Operators sizing the AssetRouter limit should budget for fee mints on redeem and
 *      StakedLBTC deposit paths plus StakedLBTC release-claim throughput; see
 *      `docs/operator-rate-limits.md`.
 * @custom:security-contact security@lombard.finance
 */
contract AssetRouter is
    IAssetRouter,
    IHandler,
    AccessControlDefaultAdminRulesUpgradeable,
    ReentrancyGuardUpgradeable
{
    using EnumerableSet for EnumerableSet.AddressSet;

    struct TokenConfig {
        uint256 redeemFee;
        uint256 redeemForBtcMinAmount;
        uint256 maximumMintCommission;
        IOracle oracle;
        uint64 toNativeCommission;
        /// @dev Fixed fee taken out of every proof mint, minted to the token's treasury.
        uint256 depositFee;
    }

    /// @custom:storage-location erc7201:lombardfinance.storage.AssetRouter
    struct AssetRouterStorage {
        bytes32 ledgerChainId;
        bytes32 bitcoinChainId;
        mapping(bytes32 => Routes) routes;
        mapping(bytes32 => bool) usedPayloads; // sha256(rawPayload) => used
        IMailbox mailbox;
        IGMPBascule bascule;
        address nativeToken;
        mapping(address => TokenConfig) tokenConfigs;
        /// @custom:oz-renamed-from depositMinAmount
        uint256 minRequestAmount;
        /// @dev Highest `depositFee` currently configured on any token; kept at
        /// most half of `minRequestAmount`. `feeTokens` holds the tokens with a fee.
        uint256 maxDepositFee;
        EnumerableSet.AddressSet feeTokens;
    }

    struct Routes {
        mapping(bytes32 => Route) direction;
    }

    struct Route {
        mapping(bytes32 => RouteType) toTokens;
    }

    // keccak256(abi.encode(uint256(keccak256("lombardfinance.storage.AssetRouter")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ASSETS_ROUTER_STORAGE_LOCATION =
        0x634af38ba2564e2d74d7d4e289db84afe1b0f1c101e1349f6428c2bd44a09b00;

    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");
    bytes32 public constant CALLER_ROLE = keccak256("CALLER_ROLE");
    bytes32 public constant CLAIMER_ROLE = keccak256("CLAIMER_ROLE");

    /// @dev Inclusive bounds (in token units, 1e8 per BTC) within which
    /// `OPERATOR_ROLE` may move a deposit fee; anything outside — including
    /// disabling it — is reserved to the admin, i.e. goes through the timelock.
    uint256 public constant DEPOSIT_FEE_OPERATOR_MIN = 100;
    uint256 public constant DEPOSIT_FEE_OPERATOR_MAX = 1000;

    /// @dev https://docs.openzeppelin.com/upgrades-plugins/1.x/writing-upgradeable#initializing_the_implementation_contract
    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        address owner_,
        uint48 initialOwnerDelay_,
        bytes32 ledgerChainId_,
        bytes32 bitcoinChainId_,
        address mailbox_,
        address bascule_
    ) external initializer {
        __AccessControlDefaultAdminRules_init(initialOwnerDelay_, owner_);
        __ReentrancyGuard_init();
        __AssetRouter_init(ledgerChainId_, bitcoinChainId_, mailbox_, bascule_);
    }

    function __AssetRouter_init(
        bytes32 ledgerChainId_,
        bytes32 bitcoinChainId_,
        address mailbox_,
        address bascule_
    ) internal onlyInitializing {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        _changeMailbox(mailbox_);
        _changeBascule(bascule_);
        $.ledgerChainId = ledgerChainId_;
        $.bitcoinChainId = bitcoinChainId_;
    }

    function setRoute(
        bytes32 fromToken,
        bytes32 fromChainId,
        bytes32 toToken,
        bytes32 toChainId,
        RouteType routeType
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        bytes32 key = keccak256(abi.encode(fromToken, fromChainId));
        Route storage r = $.routes[key].direction[toChainId];
        r.toTokens[toToken] = routeType;
        if (fromChainId == LChainId.get()) {
            _checkAndSetNativeToken($, fromToken);
        }
        if (toChainId == LChainId.get()) {
            _checkAndSetNativeToken($, toToken);
        }
        emit AssetRouter_RouteSet(
            fromToken,
            fromChainId,
            toToken,
            toChainId,
            routeType
        );
    }

    function removeRoute(
        bytes32 fromToken,
        bytes32 fromChainId,
        bytes32 toToken,
        bytes32 toChainId
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        bytes32 key = keccak256(abi.encode(fromToken, fromChainId));
        Route storage r = $.routes[key].direction[toChainId];
        delete r.toTokens[toToken];
        emit AssetRouter_RouteRemoved(
            fromToken,
            fromChainId,
            toToken,
            toChainId
        );
    }

    function changeRedeemFee(uint256 fee) external onlyRole(CALLER_ROLE) {
        _setRedeemFeeForToken(_msgSender(), fee);
    }

    function changeRedeemFee(
        address token,
        uint256 fee
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setRedeemFeeForToken(token, fee);
    }

    function changeRedeemForBtcMinAmount(
        uint256 minAmount
    ) external onlyRole(CALLER_ROLE) {
        _setRedeemForBtcMinAmountForToken(_msgSender(), minAmount);
    }

    function changeRedeemForBtcMinAmount(
        address token,
        uint256 minAmount
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setRedeemForBtcMinAmountForToken(token, minAmount);
    }

    function toggleRedeem() external onlyRole(CALLER_ROLE) {
        _toggleRedeemForToken(_msgSender());
    }

    function changeTokenConfig(
        address token,
        uint256 redeemFee,
        uint256 redeemForBtcMinAmount,
        bool redeemEnabled
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setRedeemFeeForToken(token, redeemFee);
        _setRedeemForBtcMinAmountForToken(token, redeemForBtcMinAmount);
        _setRedeemForToken(token, redeemEnabled);
    }

    function changeTokenConfigExt(
        address token,
        uint256 redeemFee,
        uint256 redeemForBtcMinAmount,
        address oracle_,
        uint256 maximumMintCommission_,
        uint64 toNativeCommission_
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setRedeemFeeForToken(token, redeemFee);
        _setRedeemForBtcMinAmountForToken(token, redeemForBtcMinAmount);
        _changeOracle(token, oracle_);
        _changeToNativeCommission(token, toNativeCommission_);
        _setMaxMintCommission(token, maximumMintCommission_);
    }

    /// @notice Sets the router-wide minimum for a swap or non-BTC redeem.
    /// @dev Reverts below twice `maxDepositFee`.
    ///      See {IAssetRouter-minRequestAmount}.
    function changeMinRequestAmount(
        uint256 _minRequestAmount
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeMinRequestAmount(_minRequestAmount);
    }

    function tokenConfig(
        address token
    )
        external
        view
        returns (
            uint256 redeemFee,
            uint256 redeemForBtcMinAmount,
            bool isRedeemEnabled
        )
    {
        (redeemFee, redeemForBtcMinAmount, isRedeemEnabled) = _getTokenConfig(
            token
        );
    }

    function _checkAndSetNativeToken(
        AssetRouterStorage storage $,
        bytes32 token
    ) internal {
        address tokenAddress = GMPUtils.bytes32ToAddress(token);
        grantRole(CALLER_ROLE, tokenAddress);
        if (IBaseLBTC(tokenAddress).isNative()) {
            if ($.nativeToken != address(0) && $.nativeToken != tokenAddress) {
                revert AssetRouter_WrongNativeToken();
            }
            $.nativeToken = tokenAddress;
        }
    }

    function getRouteType(
        bytes32 fromToken,
        bytes32 fromChainId,
        bytes32 toChainId,
        bytes32 toToken
    ) external view override returns (RouteType) {
        return _getRouteType(fromToken, fromChainId, toChainId, toToken);
    }

    function _getRouteType(
        bytes32 fromToken,
        bytes32 fromChainId,
        bytes32 toChainId,
        bytes32 toToken
    ) internal view returns (RouteType) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        bytes32 key = keccak256(abi.encode(fromToken, fromChainId));
        Route storage r = $.routes[key].direction[toChainId];
        return r.toTokens[toToken];
    }

    function _isAllowedCaller(address caller) internal view returns (bool) {
        return hasRole(CALLER_ROLE, caller);
    }

    function ratio(address token) external view override returns (uint256) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        if (
            IBaseLBTC(token).isNative() &&
            (address($.tokenConfigs[token].oracle) == address(0))
        ) {
            return 1 ether;
        }
        return $.tokenConfigs[token].oracle.ratio();
    }

    function getRate(address token) external view override returns (uint256) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        if (
            IBaseLBTC(token).isNative() &&
            (address($.tokenConfigs[token].oracle) == address(0))
        ) {
            return 1 ether;
        }
        return $.tokenConfigs[token].oracle.getRate();
    }

    function bitcoinChainId() external view override returns (bytes32) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        return $.bitcoinChainId;
    }

    /// @inheritdoc IAssetRouter
    function minRequestAmount() external view override returns (uint256) {
        return _getAssetRouterStorage().minRequestAmount;
    }

    /// @inheritdoc IAssetRouter
    function maxDepositFee() external view override returns (uint256) {
        return _getAssetRouterStorage().maxDepositFee;
    }

    function _getAssetRouterStorage()
        private
        pure
        returns (AssetRouterStorage storage $)
    {
        assembly {
            $.slot := ASSETS_ROUTER_STORAGE_LOCATION
        }
    }

    /**
     * Change the address of the Bascule drawbridge contract.
     * Setting the address to 0 disables the Bascule check.
     * @param newVal The new address.
     *
     * Emits a {BasculeChanged} event.
     */
    function changeBascule(
        address newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeBascule(newVal);
    }

    function bascule() external view override returns (IGMPBascule) {
        return _getAssetRouterStorage().bascule;
    }

    /**
     * Change the address of the Oracle contract.
     * Setting the address to 0 is nor allowed.
     * @param newVal The new address.
     *
     * Emits a {OracleChanged} event.
     */
    function changeOracle(
        address token,
        address newVal
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeOracle(token, newVal);
    }

    function oracle(address token) external view override returns (IOracle) {
        return _getAssetRouterStorage().tokenConfigs[token].oracle;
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

    function mailbox() external view override returns (IMailbox) {
        return _getAssetRouterStorage().mailbox;
    }

    function changeToNativeCommission(
        address token,
        uint64 newValue
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeToNativeCommission(token, newValue);
    }

    /// @dev Zero disables. The old token loses `CALLER_ROLE`; its routes stay
    ///      in force for the other tokens until removed with {removeRoute}.
    ///      Its deposit fee stays too and still counts in `maxDepositFee`;
    ///      clear it with `changeDepositFee(token, 0)` to lower the minimum.
    function changeNativeToken(
        address newValue
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _changeNativeToken(newValue);
    }

    /**
     * @notice Set the contract current fee for mint
     * @param fee New fee value
     * @dev zero allowed to disable fee
     */
    function setMaxMintCommission(
        address token,
        uint256 fee
    ) external onlyRole(OPERATOR_ROLE) {
        _setMaxMintCommission(token, fee);
    }

    /**
     * @notice Sets the fixed fee deducted from every proof mint of `token`.
     * @dev Zero disables the fee. Any caller is limited to at most
     *      `minRequestAmount / 2`; `OPERATOR_ROLE` additionally to the
     *      `DEPOSIT_FEE_OPERATOR_MIN..MAX` range. A non-zero fee needs the
     *      native token or a routed one (`CALLER_ROLE`); zero clears any
     *      token, routed or not. See {IAssetRouter-depositFee}.
     */
    function changeDepositFee(address token, uint256 fee) external {
        if (!hasRole(DEFAULT_ADMIN_ROLE, _msgSender())) {
            _checkRole(OPERATOR_ROLE);
            if (
                fee < DEPOSIT_FEE_OPERATOR_MIN || fee > DEPOSIT_FEE_OPERATOR_MAX
            ) {
                revert AssetRouter_DepositFeeOutOfOperatorRange(fee);
            }
        }
        if (token == address(0)) {
            revert AssetRouter_ZeroAddress();
        }
        // Only tokens this router routes may get a fee, so `feeTokens` cannot
        // be flooded; clearing stays open to drop a token no longer routed.
        if (
            fee != 0 &&
            token != _getAssetRouterStorage().nativeToken &&
            !hasRole(CALLER_ROLE, token)
        ) {
            revert AssertRouter_WrongToken();
        }
        _setDepositFee(token, fee);
    }

    function deposit(
        address fromAddress,
        address toToken,
        uint256 amount
    ) external nonReentrant {
        address sender = address(_msgSender());
        if (sender != fromAddress && sender != toToken) {
            revert AssetRouter_Unauthorized();
        }
        _deposit(
            fromAddress,
            LChainId.get(),
            GMPUtils.addressToBytes32(toToken),
            GMPUtils.addressToBytes32(fromAddress),
            amount
        );
    }

    function deposit(
        bytes32 tolChainId,
        bytes32 toToken,
        bytes32 recipient,
        uint256 amount
    ) external nonReentrant {
        address sender = address(_msgSender());
        _deposit(sender, tolChainId, toToken, recipient, amount);
    }

    function _deposit(
        address fromAddress,
        bytes32 tolChainId,
        bytes32 toToken,
        bytes32 recipient,
        uint256 amount
    ) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        _checkClaimableAfterDepositFee($, amount);
        if (
            _getRouteType(
                GMPUtils.addressToBytes32($.nativeToken),
                LChainId.get(),
                tolChainId,
                toToken
            ) != RouteType.DEPOSIT
        ) {
            revert IAssetOperation.AssetOperation_DepositNotAllowed();
        }

        bytes memory rawPayload = Assets.encodeDepositRequest(
            tolChainId,
            toToken,
            GMPUtils.addressToBytes32(fromAddress),
            recipient,
            amount
        );

        $.mailbox.send(
            $.ledgerChainId,
            Assets.BTC_STAKING_MODULE_ADDRESS,
            Assets.LEDGER_CALLER,
            rawPayload
        );
        IBaseLBTC($.nativeToken).burn(fromAddress, amount);
    }

    function calcUnstakeRequestAmount(
        address token,
        bytes calldata scriptPubkey,
        uint256 amount
    ) external view returns (uint256 amountAfterFee, bool isAboveMinLimit) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        TokenConfig storage tokenCfg = $.tokenConfigs[token];
        if (amount <= tokenCfg.redeemFee) {
            revert AssetRouter_FeeGreaterThanAmount();
        }
        if (IBaseLBTC(token).isNative()) {
            (amountAfterFee, , isAboveMinLimit) = Validation
                .calcFeeAndDustLimit(
                    scriptPubkey,
                    amount - tokenCfg.redeemFee,
                    tokenCfg.toNativeCommission,
                    tokenCfg.redeemForBtcMinAmount
                );
            return (amountAfterFee, isAboveMinLimit);
        }
        (amountAfterFee, , isAboveMinLimit) = Validation.calcFeeAndDustLimit(
            scriptPubkey,
            amount - tokenCfg.redeemFee,
            tokenCfg.toNativeCommission,
            tokenCfg.redeemForBtcMinAmount
        );
        return (amountAfterFee, isAboveMinLimit);
    }

    function redeemForBtc(
        address fromAddress,
        address fromToken,
        bytes calldata recipient,
        uint256 amount
    ) external nonReentrant {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        uint256 amountAfterFee = 0;
        TokenConfig storage tokenCfg = $.tokenConfigs[fromToken];
        if (amount <= tokenCfg.redeemFee) {
            revert AssetRouter_FeeGreaterThanAmount();
        }
        bytes32 gmpRecipient;
        bool isNative = false;
        if (IBaseLBTC(fromToken).isNative()) {
            amountAfterFee = Validation.redeemFee(
                recipient,
                amount - tokenCfg.redeemFee,
                tokenCfg.toNativeCommission,
                tokenCfg.redeemForBtcMinAmount
            );
            gmpRecipient = Assets.ASSETS_MODULE_ADDRESS;
            isNative = true;
        } else {
            amountAfterFee = Validation.redeemFee(
                recipient,
                amount - tokenCfg.redeemFee,
                tokenCfg.toNativeCommission,
                tokenCfg.redeemForBtcMinAmount
            );
            gmpRecipient = Assets.BTC_STAKING_MODULE_ADDRESS;
        }
        _redeem(
            $,
            fromAddress,
            $.bitcoinChainId,
            fromToken,
            Assets.BITCOIN_NATIVE_COIN,
            recipient,
            amountAfterFee,
            amount - amountAfterFee,
            gmpRecipient,
            isNative
        );
    }

    function redeem(
        address fromAddress,
        bytes32 tolChainId,
        address fromToken,
        bytes32 toToken,
        bytes32 recipient,
        uint256 amount
    ) external nonReentrant {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        if (tolChainId == $.bitcoinChainId) {
            revert AssertRouter_WrongRedeemDestinationChain();
        }
        _redeem(
            $,
            fromAddress,
            tolChainId,
            fromToken,
            toToken,
            abi.encodePacked(recipient),
            amount,
            0,
            Assets.BTC_STAKING_MODULE_ADDRESS,
            false
        );
    }

    function redeem(
        address fromAddress,
        address fromToken,
        uint256 amount
    ) external nonReentrant {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        _redeem(
            $,
            fromAddress,
            LChainId.get(),
            fromToken,
            GMPUtils.addressToBytes32($.nativeToken),
            abi.encodePacked(GMPUtils.addressToBytes32(fromAddress)),
            amount,
            0,
            Assets.BTC_STAKING_MODULE_ADDRESS,
            false
        );
    }

    /// @dev Sends the redeem GMP message, mints `fee` to treasury, then burns `amount + fee`
    ///      from `fromAddress`. The fee mint consumes the AssetRouter minter rate-limit bucket.
    ///      If the bucket lacks capacity for `fee`, the whole redeem reverts — expected and
    ///      acknowledged by Lombard.
    function _redeem(
        AssetRouterStorage storage $,
        address fromAddress,
        bytes32 tolChainId,
        address fromToken,
        bytes32 toToken,
        bytes memory recipient,
        uint256 amount,
        uint256 fee,
        bytes32 gmpRecipient,
        bool isNative
    ) internal {
        if (_msgSender() != fromAddress && _msgSender() != fromToken) {
            revert AssetRouter_Unauthorized();
        }
        if (!_isAllowedCaller(fromToken)) {
            revert IAssetOperation.NotStakingToken();
        }
        bytes32 fromTokenBytes = GMPUtils.addressToBytes32(fromToken);
        if (
            _getRouteType(
                fromTokenBytes,
                LChainId.get(),
                tolChainId,
                toToken
            ) != RouteType.REDEEM
        ) {
            revert IAssetOperation.AssetOperation_RedeemNotAllowed();
        }
        IBaseLBTC tokenContract = IBaseLBTC(fromToken);
        // A redeem for BTC arrives with its fee precomputed and produces no
        // Release; any other takes `redeemFee` and is held to the minimum.
        if (tolChainId != $.bitcoinChainId) {
            uint256 redeemFee = $.tokenConfigs[fromToken].redeemFee;
            if (amount <= redeemFee) {
                revert AssetRouter_FeeGreaterThanAmount();
            }
            amount -= redeemFee;
            fee = redeemFee;
            _checkClaimableAfterDepositFee($, amount);
        }
        bytes memory rawPayload;
        if (isNative) {
            rawPayload = Assets.encodeRedeemNativeRequest(
                GMPUtils.addressToBytes32(fromAddress),
                recipient,
                amount
            );
        } else {
            rawPayload = Assets.encodeRedeemRequest(
                tolChainId,
                fromTokenBytes,
                GMPUtils.addressToBytes32(fromAddress),
                recipient,
                amount
            );
        }

        $.mailbox.send(
            $.ledgerChainId,
            gmpRecipient,
            Assets.LEDGER_CALLER,
            rawPayload
        );
        if (fee > 0) {
            tokenContract.mint(tokenContract.getTreasury(), fee);
        }
        tokenContract.burn(fromAddress, amount + fee);
    }

    function mint(
        bytes calldata rawPayload,
        bytes calldata proof
    ) external nonReentrant returns (address) {
        (bool success, address recipient, , ) = _mint(rawPayload, proof);
        if (!success) {
            revert AssetRouter_MintProcessingError();
        }
        return recipient;
    }

    function batchMint(
        bytes[] calldata payload,
        bytes[] calldata proof
    ) external nonReentrant {
        Assert.equalLength(payload.length, proof.length);
        for (uint256 i; i < payload.length; ++i) {
            (bool success, , , ) = _mint(payload[i], proof[i]);
            if (!success) {
                bytes32 payloadHash = sha256(payload[i]);
                emit AssetRouter_BatchMintError(payloadHash, "", "");
            }
        }
    }

    function mintWithFee(
        bytes calldata mintPayload,
        bytes calldata proof,
        bytes calldata feePayload,
        bytes calldata userSignature
    ) external nonReentrant onlyRole(CLAIMER_ROLE) {
        bool success = _mintWithFee(
            mintPayload,
            proof,
            feePayload,
            userSignature
        );
        if (!success) {
            revert AssetRouter_MintProcessingError();
        }
    }

    function batchMintWithFee(
        bytes[] calldata mintPayload,
        bytes[] calldata proof,
        bytes[] calldata feePayload,
        bytes[] calldata userSignature
    ) external nonReentrant onlyRole(CLAIMER_ROLE) {
        Assert.equalLength(mintPayload.length, proof.length);
        Assert.equalLength(mintPayload.length, feePayload.length);
        Assert.equalLength(mintPayload.length, userSignature.length);

        for (uint256 i; i < mintPayload.length; ++i) {
            bool success = _mintWithFee(
                mintPayload[i],
                proof[i],
                feePayload[i],
                userSignature[i]
            );
            if (!success) {
                bytes32 payloadHash = sha256(mintPayload[i]);
                emit AssetRouter_BatchMintError(payloadHash, "", new bytes(0));
            }
        }
    }

    function _mint(
        bytes calldata rawPayload,
        bytes calldata proof
    ) internal returns (bool, address, address, uint256) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        (, bool success, bytes memory result) = $.mailbox.deliverAndHandle(
            rawPayload,
            proof
        );
        if (!success) {
            return (false, address(0), address(0), 0);
        }
        (address recipient, address token, uint256 amount) = abi.decode(
            result,
            (address, address, uint256)
        );
        return (success, recipient, token, amount);
    }

    /// @dev Claims the Release via {_mint}, which mints `amount`, net of the
    ///      deposit fee, to `recipient`; then burns the commission `fee` from
    ///      `recipient` and mints it to treasury. The commission leg adds `fee`
    ///      to the AssetRouter bucket on top of the Release; double-counting is
    ///      expected and acknowledged by Lombard. When the deposit fee took the
    ///      whole Release (`amount == 0`), no commission is charged.
    function _mintWithFee(
        bytes calldata mintPayload,
        bytes calldata proof,
        bytes calldata feePayload,
        bytes calldata userSignature
    ) internal virtual returns (bool) {
        (
            bool success,
            address recipient,
            address token,
            uint256 amount
        ) = _mint(mintPayload, proof);
        if (!success) {
            return false;
        }
        IBaseLBTC tokenContract = IBaseLBTC(token);

        Assert.selector(feePayload, Actions.FEE_APPROVAL_ACTION);
        Actions.FeeApprovalAction memory feeAction = Actions.feeApproval(
            feePayload[4:]
        );

        AssetRouterStorage storage $ = _getAssetRouterStorage();
        address treasury = tokenContract.getTreasury();
        uint256 fee = Math.min(
            $.tokenConfigs[token].maximumMintCommission,
            feeAction.fee
        );

        {
            bytes32 digest = tokenContract.getFeeDigest(
                feeAction.fee,
                feeAction.expiry
            );
            Assert.feeApproval(digest, recipient, userSignature);
        }
        if (amount == 0) {
            // the deposit fee took the whole Release: nothing to charge
            fee = 0;
        } else if (amount <= fee) {
            revert AssetRouter_FeeGreaterThanAmount();
        }
        if (fee > 0) {
            tokenContract.burn(recipient, fee);
            tokenContract.mint(treasury, fee);
        }

        emit AssetRouter_FeeCharged(fee, userSignature);
        return true;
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

    function handlePayload(
        GMPUtils.Payload memory payload
    ) external override returns (bytes memory) {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        if (_msgSender() != address($.mailbox)) {
            revert AssetRouter_MailboxExpected();
        }
        if (payload.msgSender != Assets.BTC_STAKING_MODULE_ADDRESS) {
            revert AssetRouter_WrongSender();
        }
        // spend payload
        if ($.usedPayloads[payload.id]) {
            revert AssetRouter_PayloadAlreadyUsed();
        }
        $.usedPayloads[payload.id] = true;
        (Assets.Release memory receipt, ) = Assets.decodeRelease(
            payload.msgBody
        );
        _confirmMint(
            $,
            payload.msgNonce,
            receipt.recipient,
            receipt.toToken,
            receipt.amount
        );

        // Deposit fee: see the contract-level note on bucket accounting.
        // A Release not above the fee goes to treasury whole.
        uint256 amount = receipt.amount;
        uint256 fee = Math.min(
            $.tokenConfigs[receipt.toToken].depositFee,
            amount
        );
        if (fee > 0) {
            amount -= fee;
            IBaseLBTC(receipt.toToken).mint(
                IBaseLBTC(receipt.toToken).getTreasury(),
                fee
            );
            emit AssetRouter_DepositFeeCharged(
                receipt.toToken,
                receipt.recipient,
                fee
            );
        }
        if (amount > 0) {
            IBaseLBTC(receipt.toToken).mint(receipt.recipient, amount);
        }
        return abi.encode(receipt.recipient, receipt.toToken, amount);
    }

    /**
     * @dev Checks that the mint was validated by the Bascule drawbridge.
     * @param $ LBTC storage.
     */
    function _confirmMint(
        AssetRouterStorage storage $,
        uint256 nonce,
        address recipient,
        address toToken,
        uint256 amount
    ) internal {
        IGMPBascule bascule_ = $.bascule;
        if (address(bascule_) != address(0)) {
            bascule_.validateMint(
                IGMPBascule.Message(nonce, recipient, toToken, amount)
            );
        }
    }

    /// @dev Zero Address allowed to disable bascule check
    function _changeBascule(address newVal) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        emit AssetRouter_BasculeChanged(address($.bascule), newVal);
        $.bascule = IGMPBascule(newVal);
    }

    function _changeOracle(address token, address newVal) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        emit AssetRouter_OracleChanged(
            address($.tokenConfigs[token].oracle),
            newVal
        );
        $.tokenConfigs[token].oracle = IOracle(newVal);
    }

    function _changeMailbox(address newVal) internal {
        if (address(newVal) == address(0)) revert AssetRouter_ZeroAddress();
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        emit AssetRouter_MailboxChanged(address($.mailbox), newVal);
        $.mailbox = IMailbox(newVal);
    }

    /// @dev allow set to zero
    function _changeToNativeCommission(
        address token,
        uint64 newValue
    ) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        TokenConfig storage tokenCfg = $.tokenConfigs[token];
        uint64 prevValue = tokenCfg.toNativeCommission;
        tokenCfg.toNativeCommission = newValue;
        emit AssetRouter_ToNativeCommissionChanged(prevValue, newValue);
    }

    /// @dev allow set to zero; routes stay, see {changeNativeToken}
    function _changeNativeToken(address newValue) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        address prevValue = $.nativeToken;
        $.nativeToken = newValue;
        _revokeRole(CALLER_ROLE, prevValue);
        emit AssetRouter_NativeTokenChanged(prevValue, newValue);
    }

    function _setRedeemFeeForToken(address token, uint256 fee) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        TokenConfig storage tc = $.tokenConfigs[token];
        emit AssetRouter_RedeemFeeChanged(token, tc.redeemFee, fee);
        tc.redeemFee = fee;
    }

    function _setRedeemForBtcMinAmountForToken(
        address token,
        uint256 minAmount
    ) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        TokenConfig storage tc = $.tokenConfigs[token];
        emit AssetRouter_RedeemForBtcMinAmountChanged(
            token,
            tc.redeemForBtcMinAmount,
            minAmount
        );
        tc.redeemForBtcMinAmount = minAmount;
    }

    function _toggleRedeemForToken(address token) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        bytes32 key = keccak256(abi.encode(token, LChainId.get()));
        Route storage btcRoute = $.routes[key].direction[$.bitcoinChainId];
        bool redeemEnabled = false;
        if (
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] == RouteType.UNKNOWN
        ) {
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] = RouteType.REDEEM;
            redeemEnabled = true;
        } else if (
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] == RouteType.REDEEM
        ) {
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] = RouteType.UNKNOWN;
        } else {
            revert AssertRouter_WrongRouteType();
        }
        emit AssetRouter_RedeemEnabled(token, redeemEnabled);
    }

    function _setRedeemForToken(address token, bool enabled) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        bytes32 key = keccak256(abi.encode(token, LChainId.get()));
        Route storage btcRoute = $.routes[key].direction[$.bitcoinChainId];
        if (enabled) {
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] = RouteType.REDEEM;
        } else {
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] = RouteType.UNKNOWN;
        }
        emit AssetRouter_RedeemEnabled(token, enabled);
    }
    function _setMaxMintCommission(address token, uint256 fee) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        uint256 oldFee = $.tokenConfigs[token].maximumMintCommission;
        $.tokenConfigs[token].maximumMintCommission = fee;
        emit AssetRouter_MintFeeChanged(oldFee, fee);
    }

    /// @dev Stores the router-wide request minimum, refusing one below twice
    ///      `maxDepositFee`.
    function _changeMinRequestAmount(uint256 newVal) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        _checkFeeAndMinAmountCompatible($.maxDepositFee, newVal);
        emit AssetRouter_MinRequestAmountChanged($.minRequestAmount, newVal);
        $.minRequestAmount = newVal;
    }

    /// @dev A deposit fee and the request minimum are compatible when the fee is
    ///      at most half the minimum: see {_checkClaimableAfterDepositFee}.
    ///      Checked whichever of the two is being changed.
    function _checkFeeAndMinAmountCompatible(
        uint256 fee,
        uint256 minAmount
    ) private pure {
        if (fee > minAmount / 2) {
            revert AssetRouter_DepositFeeAboveHalfMinAmount(fee, minAmount);
        }
    }

    function _getTokenConfig(
        address token
    )
        internal
        view
        returns (
            uint256 redeemFee,
            uint256 redeemForBtcMinAmount,
            bool isRedeemEnabled
        )
    {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        TokenConfig storage tc = $.tokenConfigs[token];
        bytes32 key = keccak256(abi.encode(token, LChainId.get()));
        Route storage btcRoute = $.routes[key].direction[$.bitcoinChainId];
        return (
            tc.redeemFee,
            tc.redeemForBtcMinAmount,
            btcRoute.toTokens[Assets.BITCOIN_NATIVE_COIN] == RouteType.REDEEM
        );
    }

    function toNativeCommission(
        address token
    ) external view override returns (uint64) {
        return _getAssetRouterStorage().tokenConfigs[token].toNativeCommission;
    }

    function nativeToken() external view override returns (address) {
        return _getAssetRouterStorage().nativeToken;
    }

    function maxMintCommission(
        address token
    ) external view override returns (uint256) {
        return
            _getAssetRouterStorage().tokenConfigs[token].maximumMintCommission;
    }

    /// @inheritdoc IAssetRouter
    function depositFee(
        address token
    ) external view override returns (uint256) {
        return _getAssetRouterStorage().tokenConfigs[token].depositFee;
    }

    /// @dev Every Release pays a deposit fee on claim, and every fee stays
    ///      within half of `minRequestAmount`; the other half covers an LBTC-like
    ///      destination's exchange rate, so a request at the minimum still
    ///      leaves the recipient a non-zero amount.
    function _checkClaimableAfterDepositFee(
        AssetRouterStorage storage $,
        uint256 amount
    ) private view {
        if (amount < $.minRequestAmount) {
            revert AssertRouter_AmountTooSmall();
        }
    }

    /// @dev Stores `token`'s deposit fee after checking it against the request
    ///      minimum; tracks fee-bearing tokens in `feeTokens` and recomputes
    ///      `maxDepositFee` over them.
    function _setDepositFee(address token, uint256 fee) internal {
        AssetRouterStorage storage $ = _getAssetRouterStorage();
        _checkFeeAndMinAmountCompatible(fee, $.minRequestAmount);
        uint256 oldFee = $.tokenConfigs[token].depositFee;
        $.tokenConfigs[token].depositFee = fee;
        if (fee > 0) {
            $.feeTokens.add(token);
        } else {
            $.feeTokens.remove(token);
        }
        // Recomputed over the few fee-bearing tokens so a lowered fee frees the
        // minimum again.
        uint256 maxFee;
        uint256 count = $.feeTokens.length();
        for (uint256 i; i < count; ++i) {
            uint256 tokenFee = $.tokenConfigs[$.feeTokens.at(i)].depositFee;
            if (tokenFee > maxFee) {
                maxFee = tokenFee;
            }
        }
        $.maxDepositFee = maxFee;
        emit AssetRouter_DepositFeeChanged(token, oldFee, fee);
    }
}
