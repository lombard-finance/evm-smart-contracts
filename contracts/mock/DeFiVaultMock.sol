// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IDeFiVault} from "../interfaces/IDeFiVault.sol";

/// @notice Minimal `IDeFiVault` stand-in for `DeFiVaultAdapter` tests, with the
///         `previewDeposit` an ERC-4626 vault provides. `sharesPerUnit` is settable
///         so a test can make the preview round a deposit down to no shares.
contract DeFiVaultMock is IDeFiVault {
    using SafeERC20 for IERC20;

    error MintedLessThanMinimum(uint256 minted, uint256 minimumMint);

    uint256 private constant UNIT = 1e8;

    IERC20 private immutable _btcb;
    /// @dev Shares minted per `UNIT` of assets, so a small deposit can round to
    ///      nothing the way a real vault's conversion would.
    uint256 public sharesPerUnit = UNIT;
    /// @dev The `minimumMint` the adapter asked for on the last deposit.
    uint256 public lastMinimumMint;

    mapping(address => uint256) private _deposited;

    constructor(IERC20 btcb_) {
        _btcb = btcb_;
    }

    function btcb() external view override returns (IERC20) {
        return _btcb;
    }

    function setSharesPerUnit(uint256 sharesPerUnit_) external {
        sharesPerUnit = sharesPerUnit_;
    }

    function previewDeposit(uint256 assets) public view returns (uint256) {
        return (assets * sharesPerUnit) / UNIT;
    }

    function getDepositedBtcbBalance(
        address depositor
    ) external view override returns (uint256) {
        return _deposited[depositor];
    }

    function deposit(
        address owner,
        uint256 depositAmount,
        bytes calldata depositPayload
    ) external override returns (bytes memory) {
        uint256 minimumMint = abi.decode(depositPayload, (uint256));
        lastMinimumMint = minimumMint;
        uint256 shares = previewDeposit(depositAmount);
        if (shares < minimumMint) {
            revert MintedLessThanMinimum(shares, minimumMint);
        }
        _btcb.safeTransferFrom(msg.sender, address(this), depositAmount);
        _deposited[owner] += depositAmount;
        return abi.encode(shares);
    }
}
