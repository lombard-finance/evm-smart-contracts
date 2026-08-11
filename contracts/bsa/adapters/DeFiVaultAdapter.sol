// SPDX-License-Identifier: LGPL-3.0
pragma solidity 0.8.24;

import {IDeFiProtocolAdapter} from "../interfaces/IDeFiProtocolAdapter.sol";
import {ISmartAccountsRegistry} from "../interfaces/ISmartAccountsRegistry.sol";
import {IDeFiVault} from "../../interfaces/IDeFiVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/// @title DeFi vault adapter
/// @author Lombard.Finance
/// @dev Adapter to check user balance on DeFiVaultWrapper
/// @custom:security-contact security@lombard.finance
contract DeFiVaultAdapter is IDeFiProtocolAdapter {
    using SafeERC20 for IERC20;

    /// @dev Basis points (10_000 = 100%). Applied to `previewDeposit` shares for `minimumMint`.
    uint256 public immutable slippageBps;

    /// @dev Smallest `minimumMint` a deposit may go out with, in shares. A floor of
    ///      zero would be no floor at all: the vault could take the tokens and mint
    ///      nothing while the deposit still reported success. The registry counts the
    ///      amount as deposited regardless, so the account would read as underbacked
    ///      and have UTXOs spent on a rebalance it never needed. Hence at least one,
    ///      and higher where dust deposits are not worth routing here.
    uint256 public immutable minMintLimit;

    uint256 internal constant BPS_DENOMINATOR = 10_000;

    IDeFiVault public immutable defiVault;
    string public name;
    address public immutable token;

    error SlippageTooHigh();
    error ZeroAddressDeFiVault();
    error ZeroAddressSmartAccountsRegistry();
    error ZeroMinMintLimit();
    error MinimumMintTooLow(uint256 minimumMint, uint256 limit);

    constructor(
        IDeFiVault defiVault_,
        ISmartAccountsRegistry smartAccountsRegistry_,
        uint256 slippageBps_,
        string memory name_,
        uint256 minMintLimit_
    ) {
        if (address(defiVault_) == address(0)) {
            revert ZeroAddressDeFiVault();
        }
        if (address(smartAccountsRegistry_) == address(0)) {
            revert ZeroAddressSmartAccountsRegistry();
        }
        if (slippageBps_ > BPS_DENOMINATOR) {
            revert SlippageTooHigh();
        }
        if (minMintLimit_ == 0) {
            revert ZeroMinMintLimit();
        }
        minMintLimit = minMintLimit_;
        name = name_;
        defiVault = defiVault_;
        slippageBps = slippageBps_;
        token = smartAccountsRegistry_.token();
        if (address(defiVault.btcb()) != token) {
            revert UnexpectedToken();
        }
    }

    /// @inheritdoc IDeFiProtocolAdapter
    function deposited(
        address depositor
    ) external view override returns (uint256) {
        return defiVault.getDepositedBtcbBalance(depositor);
    }

    /// @inheritdoc IDeFiProtocolAdapter
    /// @dev Pulls underlying from `msg.sender` (SAR), then `IDeFiVault.deposit` (vault pulls from this adapter).
    ///      Ignores `payload` from SAR; `minimumMint` is derived from `IERC4626.previewDeposit(amount)` and
    ///      `slippageBps`. The vault must whitelist this adapter via `addStakeAndBake(adapter, token)`.
    ///      Resets vault allowance to 0 after a successful deposit.
    function deposit(
        address owner_,
        uint256 amount,
        bytes calldata /* payload */
    ) external override returns (bytes memory) {
        IERC20 t = IERC20(token);
        t.safeTransferFrom(msg.sender, address(this), amount);
        uint256 expectedShares = IERC4626(address(defiVault)).previewDeposit(
            amount
        );
        uint256 minMint = Math.mulDiv(
            expectedShares,
            BPS_DENOMINATOR - slippageBps,
            BPS_DENOMINATOR
        );
        // Reachable when `previewDeposit` rounds the amount down to too few shares,
        // or when `slippageBps` leaves too little of them. Refusing lets the registry
        // fall back to handing the tokens to the account, where they still count
        // towards its balance.
        if (minMint < minMintLimit) {
            revert MinimumMintTooLow(minMint, minMintLimit);
        }
        address vault = address(defiVault);
        t.forceApprove(vault, amount);
        bytes memory result = defiVault.deposit(
            owner_,
            amount,
            abi.encode(minMint)
        );
        t.forceApprove(vault, 0);
        return result;
    }
}
