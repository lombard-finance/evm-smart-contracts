# AGENTS.md

This file provides guidance to AI agents when working with code in this repository.

## Project Overview

Lombard Finance EVM smart contracts — a DeFi protocol for liquid Bitcoin (LBTC). Core features:
- 1:1 BTC-backed ERC20 token (LBTC) with cross-chain support via LayerZero and Chainlink CCIP
- Notary consortium for multi-signature validation of BTC deposits/redemptions
- Bascule drawbridge security system preventing bridge hacks
- Smart Bitcoin Accounts (BSA) for DeFi protocol integration with BTC UTXOs

## Commands

```bash
yarn test                  # Run all Hardhat tests
yarn test --grep "MyTest"  # Run a single test by name
yarn hardhat compile       # Compile contracts
yarn format                # Format code with Prettier
yarn format:check          # Check formatting
yarn hardhat               # List all available Hardhat tasks
```

## Architecture

### Contract System

**LBTC Token** (`contracts/LBTC/`): `NativeLBTC.sol` is the main ERC20 token. `StakedLBTC.sol` is a yield-bearing variant. `AssetRouter.sol` routes minting/burning operations. All contracts use OpenZeppelin's upgradeable proxy pattern.

**Consortium** (`contracts/consortium/`): `Consortium.sol` is a notary-based multi-sig — validators sign BTC deposit proofs which the contract verifies to authorize LBTC minting. This is the root trust anchor for the whole system.

**Bascule** (`contracts/bascule/`): Bridge security layer (multiple versions: V1-V3, GMP variants). Validates that deposits are properly recorded before allowing withdrawals — the "drawbridge" metaphor means it blocks withdrawals unless the deposit was seen on the source chain.

**Bridge** (`contracts/bridge/`): Two-factor LBTC cross-chain bridge. `Bridge.sol`/`BridgeV2.sol` for the core logic. Adapters for LayerZero OFT (`bridge/oft/`) and Chainlink CCIP (`bridge/adapters/`).

**Smart Bitcoin Accounts (BSA)** (`contracts/bsa/`): `SmartAccountsRegistry.sol` is the core registry. Protocol adapters in `adapters/` (AAVE v3/v4, Morpho, vault protocols). Rebalancing strategies in `rebalance/` (FIFO, LIFO, value-based).

**Supporting Systems:**
- `contracts/PoR/PoR.sol` — Proof of Reserves
- `contracts/factory/ProxyFactory.sol` — CREATE3 deterministic deployment
- `contracts/ibc/IBCVoucher.sol` — IBC protocol integration
- `contracts/stakeAndBake/` — Combined staking + DeFi vault deposits
- `contracts/gmp/` — General Message Passing

### Upgrade Pattern

All core contracts use OpenZeppelin transparent upgradeable proxies. Use the `upgrade-proxy` Hardhat task — never deploy implementation contracts directly:

```bash
yarn hardhat upgrade-proxy --proxy <addr> <ContractName> --network <network>
yarn hardhat upgrade-proxy --help   # see all options (timelock, calldata, populate, etc.)
```

### Deployment & Tasks

Everything is Hardhat-task based. All tasks are self-documenting:

```bash
yarn hardhat --help              # list all tasks
yarn hardhat <task> --help       # task-specific options
yarn hardhat <task> --network <network>
```

Scripts/tasks are in `scripts/deployments/`, `scripts/setup/`, and `tasks/`. See `DEPLOYMENT.md` for the full deployment flow per environment (devnet, testnet, mainnet, bft, ibc).

### Environment & Addresses

Environment variables use Hardhat's `vars` system (set with `npx hardhat vars set VAR_NAME`). Key vars from `hardhat.config.ts`:
- `DEPLOYER_SK` — mainnet deployer private key
- `TESTNET_DEPLOYER_SK` — testnet deployer private key
- `<NETWORK>_RPC` — per-network RPC URLs (e.g. `MAINNET_RPC`, `HOLESKY_RPC`)
- `ETHERSCAN_API_KEY`, `CMC_API_KEY` — optional, for verification and gas reporting

Deployed contract addresses per environment are tracked in JSON files at the repo root: `mainnet.json`, `devnet.json`, `gastald.json`, `mainnet-external.json`, `devnet-ibc-2.json`. Each file is keyed by network name and contains addresses grouped by subsystem (`lombard`, `chainlink`, `admin`, etc.).

### Testing

Tests are in `test/`, mirroring contract names (e.g., `NativeLBTC.ts` → `NativeLBTC.sol`). Shared helpers in `test/helpers.ts` and `test/helpers/`. Use `@nomicfoundation/hardhat-toolbox` snapshot and time helpers for time-dependent tests.

### Code Style

- Solidity: `^0.8.24`, 80-char line width, 4-space indent (per `.prettierrc` `*.sol` override)
- TypeScript: ES2020, CommonJS, strict mode, 120-char line width
- Prettier enforces all formatting — run `yarn format` before committing

## Learned User Preferences

- Keep on-contract NatSpec short, precise, and aligned with implementation (no phantom APIs or stale params); put deeper behavior and math explanations in `docs/spec/` and `README.md` (if presented)
- Prefer exact equality assertions in unit tests over loose `greaterThan` / `lessThanOrEqual` checks when precise values are knowable
- In exploit / economic sign-off tests, assert exact victim expected vs actual and attacker surplus, and note those exact amounts in comments
- Prefer existing helpers such as `scripts/helpers/proxyDeployment.ts` over the OpenZeppelin upgrades plugin for proxy deploy scripts
- Prefer CREATE3 with the same salt as related strategy deployments when matching addresses across chains
- For new undeployed contracts, prefer `AccessControlDefaultAdminRulesUpgradeable` and roles over Ownable when designing access control
- When intentional protocol behavior is accepted (e.g. rate-limit fee interaction, ≤1 wei PPS differences vs a prior formula, OR pause gating `postPricePerShare`, dust HWM free-roll when fee shares floor to zero, sub-share management-fee time discard on zero-share accrual), or a finding is only docs/spec/tooling drift, align docs and tooling rather than changing Solidity unless asked to redesign
- Prefer HTTPS-resolved git dependencies in yarn over SSH so installs work without SSH keys
- When adding or refining unit tests, leave unrelated existing tests unchanged
- When addressing review findings, verify each against current code; fix only still-valid issues; skip the rest with a brief reason; keep changes minimal
- When reducing contract bytecode size, do not lower Solidity optimizer `runs`; prefer structural cuts (dedup, `external` getters, linked libraries) instead
- Prefer PR description and review-note updates over history rewrite or force-push unless explicitly asked

## Learned Workspace Facts

- Non-mock contracts should set `/// @custom:security-contact security@lombard.finance`
