# smart-contracts

Lombard Finance EVM contracts: LBTC and BTC.b minted against Consortium-signed BTC deposits, Bascule, CCIP / LayerZero / GMP bridges, strategies, and Smart Bitcoin Accounts. Deployed and configured by the team through Hardhat tasks.
Stack: Solidity 0.8.24 (optimizer `runs: 200`), Hardhat 2.29, OpenZeppelin contracts-upgradeable 5.4.0, Node 22.16.0 in CI, Yarn 1.22.

## Commands

`package.json` scripts and Hardhat tasks (`yarn hardhat --help`; per task, `yarn hardhat upgrade-proxy --help`) are the command list. CI runs `yarn test` and `yarn format:check`. Only what they do not say:

- `yarn install --frozen-lockfile` — the only setup a fresh worktree needs. Its `postinstall` applies `patches/`; without it, OpenZeppelin upgrades validation throws "Bytecode is not a valid hex string".
- `yarn test:fork` — mainnet-fork suites in `fork-tests/`. Needs a mainnet RPC (`MAINNET_RPC` Hardhat var, else a public default); CI does not run it. `describeFork` blocks in `test/` stay pending under `yarn test` unless `HARDHAT_FORK=1` is set.

## Map

- `contracts/LBTC/` — `NativeLBTC`, `StakedLBTC`, shared `BaseLBTC`, and `AssetRouter` (mint, redeem, fees). Read when touching a mint, burn, fee, or redeem flow.
- `contracts/consortium/Consortium.sol` — notary validator sets and `checkProof`. Read before changing any proof-verified path.
- `contracts/bridge/README.md` — `BridgeV2`, CCIP, and LayerZero OFT. Read when touching cross-chain flows.
- `contracts/strategy/README.md` — strategy shares, fees, and price per share. Read before any strategy change.
- `contracts/bsa/README.md` — Smart Bitcoin Accounts registry and adapters. Read before any BSA change.
- `scripts/deployments/`, `scripts/setup/`, `tasks/` — Hardhat tasks; `scripts/deployments/upgrade.ts` holds `upgrade-proxy` and `upgrade-beacon`. Read when adding or changing a task.
- `DEPLOYMENT.md` — per-environment deploy and configuration order, and which address file belongs to which environment. Read before writing a deploy or setup task.
- `mainnet.json`, `gastald.json`, `devnet.json`, `devnet-bft.json`, `devnet-ibc-2.json` — deployed addresses per environment, keyed by network. Read to find whether a contract has a live proxy.
- `docs/audit/README.md` — audit reports and the scope of each. Read before changing audited code.

## Conventions and gotchas

- Treat `docs/spec/` as legacy first-implementation specs — they may be outdated; the code and the subsystem `README.md` win.
- Keep NatSpec short and matching the code; put deeper behavior and math in the subsystem `README.md` — reviewers flag NatSpec that drifts from the implementation.
- Keep `runs: 200` in `hardhat.config.ts` when a contract exceeds the size limit; cut bytecode structurally instead (a linked library as in `contracts/bsa/libraries/BsaAssets.sol`, dedup, `external` getters) — one optimizer setting compiles every contract.
- Add `/// @custom:security-contact security@lombard.finance` to every non-mock contract — it is how researchers reach the team from a verified contract.
- Write git dependencies as `git+https://` URLs, never SSH — the self-hosted CI runner and fresh worktrees have no SSH keys.
- Use only ES2020 APIs in TypeScript — `tsconfig.json` targets `es2020`, so `Object.hasOwn` and other ES2022+ calls fail under ts-node.

## Boundaries

Ask first:

- Running a `yarn hardhat` task with `--network` other than `hardhat` — it signs and broadcasts with `DEPLOYER_SK` or `TESTNET_DEPLOYER_SK` from Hardhat vars.
- Editing `mainnet.json`, `gastald.json`, `devnet.json`, `devnet-bft.json`, or `devnet-ibc-2.json` — humans record deployments there, and tasks and CI checks read them.

## Invariants and security

- INV-1 (append-only storage after deploy) — details in `SECURITY.md`. A human must verify: for a contract with a proxy in an address file, the storage layout diff against the deployed implementation only appends.
- INV-2 (Consortium-backed, single-use mints) — details in `SECURITY.md`. A human must verify: every new permissionless mint path checks the Consortium proof and marks the payload used before minting.
- INV-3 (mint rate limits) — details in `SECURITY.md`. A human must verify: every new mint path consumes a rate-limit bucket, and a limit of 0 still blocks.

## Done means

- `yarn test` passes.
- `yarn format:check` passes — run `yarn format` first; CI fails on unformatted files.

## Skills and docs

- `strategy-ruleset-authoring` — read when writing, reviewing, or debugging a `MerkleAllowlistValidator` ruleset or building an allowlist root.
