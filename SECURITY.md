# Security

## Reporting

Report vulnerabilities through the bug bounty at https://immunefi.com/bug-bounty/lombard-finance/information or by email to security@lombard.finance.

## Threat model

- An attacker can reach the permissionless mint entry points with forged, replayed, or cross-chain payloads: `mintV1` and `batchMintV1` on `NativeLBTC` and `BridgeTokenAdapter`, `AssetRouter` through `Mailbox.deliverAndHandle`, and `BridgeV2` withdrawals; they must never mint BTC.b or LBTC that is not backed by BTC (INV-2) or beyond the rate limits (INV-3).
- An attacker can reach the bridge message handlers from other chains (CCIP, LayerZero OFT, GMP); they must never mint or release any bridged token (BTC.b, LBTC, or another token pair registered on `BridgeV2`) on the destination chain without a matching burn or lock on the source chain.

## Invariants

- INV-1: In an upgradeable contract whose proxy is listed in an address file (`mainnet.json`, `gastald.json`, `devnet*.json`), storage is append-only: never reorder, remove, retype, or insert fields in an existing storage struct. A contract with no deployed proxy may change its storage freely. Breaking this corrupts the live proxy's state.
- INV-2: On permissionless mint paths (proof mints on `NativeLBTC` and `BridgeTokenAdapter`, `AssetRouter`, `BridgeV2`), BTC.b, LBTC, and bridged tokens are minted only against a payload whose proof met the Consortium epoch's `weightThreshold` when it was verified, and each payload mints once (`usedPayloads`, `payloadSpent`). `Mailbox` verifies a payload once, so an `AssetRouter` or `BridgeV2` retry after a failed handler can mint after an epoch change without a new proof check. `MINTER_ROLE` mints take no proof; role grants and the rate limits (INV-3) bound them. Breaking this mints BTC.b or LBTC that is not backed by BTC.
- INV-3: Every mint consumes a rate-limit bucket: the `RateLimitsV2` minter bucket of the `MINTER_ROLE` caller, of the token contract itself for proof mints, or of `AssetRouter` for routed mints, or `BridgeV2`'s per-chain, per-token limit. A limit of 0 blocks minting. Breaking this removes the cap on loss during a compromise.
