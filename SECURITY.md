# Security

## Reporting

Report vulnerabilities through the bug bounty at https://immunefi.com/bug-bounty/lombard-finance/information or by email to security@lombard.finance.

## Threat model

An attacker can reach:

- Permissionless mint entry points with forged, replayed, or cross-chain payloads: `mintV1` and `batchMintV1` on `NativeLBTC` and `BridgeTokenAdapter`, `AssetRouter` through `Mailbox.deliverAndHandle`, and `BridgeV2` withdrawals.
- Bridge messages from other chains: CCIP, LayerZero OFT, and GMP.
- Strategy entry points: `deposit`, `mint`, and `requestRedeem`, including their timing around `postPricePerShare`.

An attacker must not be able to mint LBTC that is not backed by BTC (INV-2) or mint beyond the rate limits (INV-3).

## Invariants

- INV-1: In an upgradeable contract whose proxy is listed in an address file (`mainnet.json`, `gastald.json`, `devnet*.json`), storage is append-only: never reorder, remove, retype, or insert fields in an existing storage struct. A contract with no deployed proxy may change its storage freely. Breaking this corrupts the live proxy's state.
- INV-2: On permissionless mint paths (proof mints on `NativeLBTC` and `BridgeTokenAdapter`, `AssetRouter`, `BridgeV2`), LBTC is minted only against a payload whose proof meets the current Consortium epoch's `weightThreshold`, and each payload mints once (`usedPayloads`, `payloadSpent`). `MINTER_ROLE` mints take no proof; role grants and the rate limits (INV-3) bound them. Breaking this mints LBTC that is not backed 1:1 by BTC.
- INV-3: Every mint consumes a rate-limit bucket: the `RateLimitsV2` minter bucket of the `MINTER_ROLE` caller, of the token contract itself for proof mints, or of `AssetRouter` for routed mints, or `BridgeV2`'s per-chain, per-token limit. A limit of 0 blocks minting. Breaking this removes the cap on loss during a compromise.

## Audit

- Scope and date of each audit: `docs/audit/README.md`.
