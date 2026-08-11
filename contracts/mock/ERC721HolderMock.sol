// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC721Holder} from "@openzeppelin/contracts/token/ERC721/utils/ERC721Holder.sol";

/// @notice Contract recipient that accepts ERC-721 transfers, for tests that
///         check an adapter hands a position NFT over safely. A plain contract
///         without the hook (any ERC-20, say) serves as the rejecting case.
contract ERC721HolderMock is ERC721Holder {}
