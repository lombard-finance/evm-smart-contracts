# Smart Bitcoin Accounts (BSA) — design notes

Rationale behind non-obvious decisions in `contracts/bsa/`. Code comments state
*what*; the *why* lives here so NatSpec stays short. Code references are to the
current implementation; if they drift, this file loses.

## Naming

Three names for the same EVM address, telling where the value came from:

- `account` — the registry's own state, events and getters (the default).
- `defiAddress` — only on input structs mirroring the Ledger's
  `lockPendingMsgArgs`; keeps the off-chain field name.
- `recipient` — only the LockConfirmed message field: the account as the Ledger
  reports it. Once read, it becomes an `account` like any other.

## UTXO registration

Two flows register lock data for a Bitcoin outpoint:

- **Single-step** (`verifyAndStoreLockData`, OPERATOR_ROLE): stores the data with
  the three operator signatures under the named account (`CollateralPending` in
  `utxoStatusByAccount`), leaving the outpoint **unbound**. No fee. It does *not*
  write `utxoRefs`: binding from operator calldata would let the operator
  misdirect an outpoint another depositor funded (finding 1) — only the Ledger's
  tweak-derived confirmation binds.
- **Two-step** (`storeLockData` + `completeLockData`): the depositor stores the
  same data minus signatures (`SignaturesPending`, not mintable) and escrows
  `utxoRegistrationFee` per UTXO; the operator later attaches signatures
  (`CollateralPending` in `utxoStatusByAccount`). The outpoint stays **unbound**
  until the Ledger confirms it.

Key decisions:

- **Lock data is stored per account** (`utxoData[account][utxoId]`), never in a
  global list. Registering an outpoint claims nothing: several accounts may
  register the same one, and the recipient named by the Ledger in LockConfirmed
  decides who is minted to. This is what makes front-running a pre-registration
  pointless.
- **Both paths refuse identically** through one checker
  (`getStoreLockDataBlocker`), so `canStoreLockData` predicts both: outpoint
  already bound, own pre-registration exists, or own rejection.
- **Other accounts' pre-registrations are never consulted.** A deposit address
  derives from `(token, account, tweak)`, so an outpoint pays exactly one
  account; scanning others would also let anyone block registration,
  `storeLockData` being permissionless.
- **Invariants**: `txId != 0`, `value > 0`. The UTXO timestamp comes from the
  block so nobody picks their fee epoch. An empty operator set is accepted; it
  registers nothing but persists the set's tweak data (a one-element set would
  write the same, so refusing empty sets buys nothing).
- `completeLockData` leaves the outpoint unbound: completing a bogus
  registration cannot misdirect a mint (signatures are tweak-specific anyway). It
  **refuses an outpoint already bound** (`utxoRefs != Unknown`): such a lock can
  never be minted from a stored reg, so completing it would only flip the caller's
  unsigned pre-registration into a no-refund `CollateralPending` (L-01).

## Minting (LockConfirmed → `verifyAndMint`)

- **The account is always `lockMsg.recipient`** — the Ledger's tweak-derived
  truth, never operator-supplied state. The outpoint must be `Unknown` (unbound)
  on arrival; any other status means it was already processed. The recipient's
  *completed* pre-registration is taken over (`SignaturesPending` reverts — the
  message is redelivered once completed; the Mailbox intentionally has no replay
  protection). The escrowed fee is credited to the operator before the value
  check, compensating their work whether the outcome is mint or rejection.
- **Refusal is terminal**: a stored value disagreeing with the message writes
  `utxoRefs = (account, Rejected)` and sends `LockDiscarded(Rejected)`; no later
  delivery is accepted. The recipient can no longer mismatch — the account *is*
  the recipient. Recovery is on the Bitcoin side, stranded escrow via
  `releaseStrandedRegistrationFees`.
- **Two events, two conditions.** `LockRejected` marks the *act* of rejecting a
  lock — the account's own `reject`, or the registry's on a value mismatch — and
  fires exactly once per rejection. `MintRejected` marks a *refused mint*: every
  LockConfirmed that lands on a rejected outpoint emits it as it writes the
  terminal status. So a mismatch delivery emits both, while a delivery refused for
  a prior `reject` emits only `MintRejected` — an indexer never sees a rejection
  act announced twice, and never sees a terminal status written silently.
- **A prior rejection is reported from the message alone** — no record needs to
  survive to bind. A record may never have existed (nothing was pre-registered);
  where one does, `reject` retains it and marks its `utxoStatusByAccount`
  `Rejected`. The rejection branch reads that same status — set by `reject`, or
  by the value-mismatch path just above.
- **Source-chain check**: `payload.msgSender` is a protocol-wide constant, equal
  in every environment, so it says nothing about origin. Only the inbound path
  resolving to `ledgerChainId` may mint (the mailbox can have several paths
  enabled). Same pattern as BridgeV2.

## Rejection (`reject` / `rejectTo`)

- **Permanent** per (account, outpoint). Nothing clears that status; neither
  registration path accepts the outpoint for that account again. The remedy is
  reclaiming the deposit on the Bitcoin side.
- The caller's own record is **retained**; only its `utxoStatusByAccount` changes,
  to `Rejected`. That status *is* the rejection, so the record's
  challenge-resolution signatures stay readable per-account for the arbitration
  path, even while the Ledger is down, and no confirmation is needed to make the
  rejection resolvable. A per-account read surfaces the retained record as
  `Rejected`.
- **Escrow settlement**: rejecting is allowed at any time, but before
  `refundableAfterBlock` (the operator's window to act) the whole escrow is
  forfeited to the operator, signed or not: they may already be at work
  off-chain, and waiting out the window would have refunded it. From that block
  on, a signed registration refunds only `utxoRegistrationRefund`, the rest
  paying for the operator's gas; an unsigned one cost them nothing and refunds
  in full.
- **`rejectTo`** exists because the refund is a push: a contract depositor with
  no payable receive could otherwise never reject at all. It is a separate name,
  not an overload — clients cannot tell a two-argument `reject` from
  `reject(utxos, overrides)`.

## Registration fee escrow

- `UtxoRegistrationFee` snapshots `(amount, refund, refundableAfterBlock)` at
  payment — the fee, the refund a completed registration is owed, and the block
  refunds start from — so later parameter changes cannot reprice an escrow that
  is already outstanding. All three pack one slot (`uint96`/`uint96`/`uint64`);
  `refundableAfterBlock` doubles as the existence marker (a future block, never
  zero), and the time limit is capped (`MAX_UTXO_REGISTRATION_REFUND_DELAY`) so
  `block.number + refundDelay` cannot approach the `uint64` cast's range.
- The fee becomes operator-claimable when the lock reaches `CollateralActive`,
  or via `releaseStrandedRegistrationFees` once the Ledger has confirmed the
  outpoint to a *different* account — only a Ledger confirmation proves the
  registration is dead (`CollateralPending` is the operator's own claim, and
  trusting it would let them take the escrow). Unsigned registrations stay the
  depositor's to reclaim, whatever became of the outpoint.

## Unlock (`unlock` / `unilateralUnlock`)

- Every exit notifies the Ledger with a `LockDiscarded` message per UTXO through
  the Mailbox, which may charge a per-byte fee. **The depositor funds it**: the
  call is `payable` and requires `msg.value >= N * msgFee` (unilateral) or
  `cooperativeFee + N * msgFee` (cooperative). The per-message fee is read from
  `mailbox.getFee` and is constant (fixed payload length); overpayment is
  refunded. This keeps the exit — the unilateral one especially, which must work
  with no operator, backend or consortium — self-sufficient rather than dependent
  on the registry being fee-exempt on a Mailbox it does not own.
- The cooperative fee **accrues to `claimableFees`** (the same pull-claimed pool
  as registration escrow, withdrawn by `claimFees`, TREASURER_ROLE) rather than
  being pushed to the treasury — one fewer transfer, and no push that a
  non-receiving treasury could make revert. Only the caller's overpayment refund
  is pushed, and after all state changes. `rebalance` is operator-gated, not a
  depositor exit, so it does not fund the Mailbox fee here — that is the
  operator's to handle via a sender exemption.

## Rebalance

`expectedBalance` is maintained as the sum of the values behind `utxoIds`
(mint adds, unlock subtracts). `rebalance` therefore only subtracts what it
spends instead of re-summing the survivors: cost is O(`utxoLimit`), not
O(account's UTXO set). It consumes from the tail, which
`setPreferredRebalanceOrder` lets the account arrange, and stops as soon as the
deficit is covered or the limit is reached.

- **`rebalanceThreshold` is the imbalance tolerance** in the only gate
  (`expectedBalance > currentBalance + threshold`). It is set at initialization
  and floored at `MIN_REBALANCE_THRESHOLD` (100 sats) in both the initializer and
  the setter: zero would let a share-based adapter's ≤1-unit rounding read a fully
  backed account as imbalanced, and a single-satoshi shortfall then costs a whole
  outpoint. The floor absorbs that rounding.

- **`rebalance` is `nonReentrant`**, like every other balance-mutating entry
  point. The mint forwards freshly minted collateral into an account's adapter,
  and `currentBalance` cannot see tokens the registry is still holding, so a
  re-entrant `rebalance` during that adapter call would read the in-flight
  deposit as a deficit and spend the outpoint just credited. The shared guard
  makes that re-entry revert.

## Fee schedule (SarConfig)

- `feeList` keeps strictly increasing timestamps and `nonce + 1` ordering. Every
  entry that has come into effect is **immutable** — appended once, never edited
  or removed — so the applied history is a permanent record; only the
  *not-yet-applicable* tail can be popped (see `removeScheduledFee` below).
  `getFee` walks backward from the newest entry, so its cost is the number of
  entries *newer* than the queried timestamp. Nothing bounds how many
  not-yet-applicable (future-dated) entries may be appended, and UTXO views query
  a UTXO's historical `registrationTimestamp`, so the walk grows with the number
  of fee entries added since that outpoint was registered — not O(1). The
  accessor offers no pagination, so keep the schedule short.
- `removeScheduledFee` drops only the not-yet-applicable tail (an applied fee is
  a matter of record — the Ledger may have built transactions against it). It
  exists to rescue a schedule frozen by a mistyped far-future timestamp, which
  nothing could ever follow; re-adding reuses the removed nonce.
- **A scheduled fee needs a lead time**: `addNewFee` refuses a timestamp less
  than `FEE_MIN_TIMESTAMP_OFFSET` (12 minutes) ahead of the block, so a change is
  visible on-chain for at least that long before it applies — and stays removable
  via `removeScheduledFee` for the same window — rather than landing on the very
  transactions being built against the fee in force. `setInitialFee` is exempt:
  the first fee may be back-dated so historical lookups resolve.
- `getFee` returns an **empty fee** (all zeros) when no entry predates the queried
  timestamp — a query older than the earliest entry, not just the zero timestamp.
  UTXO views decorate every outpoint with `getFee(registrationTimestamp).fee`, and
  the status field the arbitration path reads rides on that same struct, so a
  reverting lookup would make the outpoint's status unreadable. Installing a
  replacement config whose earliest entry postdates a live registration therefore
  degrades that registration's reported fee to zero rather than taking its whole
  view (and its dispute outcome) down. Only a genuinely empty `feeList` still
  reverts (`SarConfig_FeeNotSet`) — "not configured", distinct from "before the
  history".

## CexRegistry

- **Proofs name their action**: digests are
  `keccak(action, chainid, address(this), timestamp, …)`. Without the action
  discriminator, `registerReporter` and `addAccountToPerimeter` signed identical
  four-field digests — naming `R` as your reporter also authorized `R` to pull
  you into its own perimeter.
- **Signers may be contract accounts.** `_checkProof` defers to the shared
  `EIP1271SignatureUtils.checkSignature`: an EOA — including an EIP-7702-delegated
  one, judged by its own key — verifies via ECDSA; any other contract via ERC-1271
  `isValidSignature`. That call is a `view`, hence a staticcall, so a contract
  authority cannot reenter the registry from inside the check. The library is
  shared and deliberately left as-is, so an *unparseable* signature surfaces
  ECDSA's own error (`ECDSAInvalidSignatureLength`) rather than the registry's,
  and a contract without ERC-1271 reverts raw; a well-formed signature from the
  wrong key still yields `Unauthorized` / `InvalidProof`.
- **Reports are strictly monotonic** (`reportedTimestamp >= timestamp` refused).
  `updateBalance` is permissionless (the reporter's signature is the
  authorization), so equal timestamps would allow replaying an old proof, and
  every accepted report clears a pending `requestBalanceUpdate` deadline.
- **Reports must be fresh on arrival**: `updateBalance` refuses a report whose
  signed timestamp is more than `REPORT_DELIVERY_MAX_DELAY` (30 minutes) old — a
  fixed protocol constant, not an admin-tunable timeframe. Judging freshness by
  the validity window instead would let a report land already about to expire (a
  9h59m-old report, valid for one more minute). `REPORT_DELIVERY_EXPECTED_TIMEFRAME`
  is built on top of it (`MAX_DELAY + 5h30m`), so a requested report can always be
  produced and published inside its delivery window.
- **Perimeter-join proofs are strictly monotonic per sub-account**
  (`lastPerimeterProofTimestamp[sub] >= timestamp` refused), for the same reason.
  The digest carries no nonce, so without this an earlier-signed consent could be
  replayed to pull a member back into a parent it has since left — a move it
  cannot itself reverse, since removal is the parent's or operator's alone. The
  freshness floor stays a floor: it guarantees the CEX enough time to submit a
  fresh consent, and monotonicity is what stops the old one being reused.
- **Perimeter changes invalidate the losing account's report two ways**:
  `validUntil = 0` (stale immediately) *and* `reportedTimestamp = now`, which is
  what makes it stick — any earlier-signed proof is dead, not replayable. The
  reporter's next report must be signed strictly after the change.
  Invalidation also arms one reporter deadline (as if `requestBalanceUpdate`
  were called), **never refreshed while pending or lapsed unmet**: the balance
  is unknown for at most one grace window, then reads zero and the account is
  enforceable — perimeter churn cannot block `rebalance()` indefinitely.
- **`requestBalanceUpdate` clamps its deadline to `max(now, validUntil) +
  delivery`.** The delivery window is shorter than the validity window by
  default, so a deadline armed from `now` while a report is fresh would expire
  unseen behind that still-valid report; a later invalidation would then find a
  non-zero, already-lapsed deadline, decline to arm a fresh one, and drop the
  balance straight to zero — denying the grace window. Starting the window at the
  report's expiry keeps the deadline from ever lapsing while its report is valid.
- `registerReporter` preserves `config.operator`: the operator is the account's
  own choice via `setOperator`; a reporter rotation must not revoke it.
- `OffchainAdapter.deposited()`: past `validUntil` the balance is *unknown*
  (`type(uint256).max` → `WrongDeFiBalance`, blocking action), unless a
  requested update's deadline has lapsed — then `0`, deliberately allowing
  enforcement against a silent reporter.
- **A revoked reporter reads `0` immediately** — same as a never-registered
  account. `unregisterReporter` clears `config.reporter` (the report is left in
  place but no longer consulted), so `deposited()` returns `0` at once and the
  account is enforceable. This is deliberate: revocation is the protocol's
  seizure lever, and it must override any `expectedUpdateTimestamp` an account
  has armed (see below), so it cannot be treated as a stale report that merely
  blocks. Honest accounts are not exposed by this because `unregisterReporter` is
  `REPORTER_ADMIN_ROLE`, held by a **timelock**: a revocation is delayed and
  visible, so an honest owner can bring LBTC on-chain and `unilateralUnlock`
  before it takes effect.
- **Perimeter churn cannot defer seizure indefinitely.** Removing a member
  invalidates the report and arms one grace window, refreshed only while
  `expectedUpdateTimestamp == 0`; an accepted report clears that flag, so an
  account that controls its own perimeter *and* keeps getting reports signed can
  re-arm the window each cycle. This is not a protocol loss: the reports are
  signed per account, so the reporter simply **declines to sign for that one
  account** — the armed deadline then lapses (≤ the delivery timeframe), the
  balance reads `0`, and seizure proceeds against the true position, with no
  other account affected. `unregisterReporter` is the stronger, immediate lever.

## DeFi adapters

Common contract: `deposited()` returning `type(uint256).max` means "balance
unknown" — the registry refuses to act on the account rather than guess. The
registry counts an account's token balance plus adapter balances; its **own**
balance counts for nothing, so mint leftovers are forwarded to the account
(`_activateLock` sweep), and adapters return anything unspent to their caller.

### Fluid (T1/T3)

- **One debt-free position per depositor.** Deposits top up the depositor's
  first debt-free position in the vault or open a fresh one. Reuse keeps
  `deposited()` bounded (one position costs ~1.4e5 gas to read; one-per-deposit
  would eventually blow the block gas limit through
  `currentBalance`/`rebalance`). No adapter storage — adapters are deliberately
  non-upgradeable, so the position is looked up, not remembered.
- **Positions with `borrow > 0` are skipped**: position NFTs are transferable,
  so an attacker can borrow against a position and gift the NFT; topping it up
  would put fresh collateral behind someone else's debt.
- **`maxPositions` window** (constructor, per deployment): `deposited()` reads at
  most that many ids — Fluid lists positions across *all* vaults and anyone can
  transfer more in. The window must bound the *read*, not just the loop: the
  resolver's `positionsNftIdOfUser` returns the whole list, so decoding it costs
  gas proportional to a length anyone can inflate with dust NFTs — enough to make
  `deposited()`, and so `currentBalance`/`rebalance`, run out of gas and block
  collateral seizure. The adapter instead walks the factory's per-owner ERC-721
  enumeration (`balanceOf` + `tokenOfOwnerByIndex`) up to the cap, so cost is
  O(`maxPositions`) regardless of list length. This relies on standard enumerable
  ordering — new ids append to the tail, removals swap-and-pop so an index never
  grows *while the position is left in place*. The deposit path refuses to open a
  position past the cap (`TooManyPositions`), so **at the moment of deposit** the
  collateral lands where the registry can see it; a full window with no eligible
  position refuses and the registry falls back to a direct transfer, which still
  counts.
- **A funded position must be left where it is.** The read locates it by
  list position, not recorded identity (adapters are storage-free), so nothing
  ties the collateral to the deposit once the NFT moves. A transfer is a removal
  then an append, so the owner moving the funded NFT out and back re-appends it at
  the tail — and with `maxPositions` other Fluid positions ahead of it (reachable:
  Fluid lists across all vaults, dust is cheap), it falls out of the window and
  `deposited()` stops counting it, so a fully collateralized account can read as
  short and be seized. Only the owner can trigger this — appends by anyone else
  land *after* the funded position and never raise its index — so it is a
  self-inflicted foot-gun, not a third-party lever. Leave the funded NFT in place.
- **New position NFTs are handed over with `safeTransferFrom`**: the NFT *is*
  control of the collateral, so a recipient that cannot take delivery could
  never withdraw either. The revert rolls the deposit back into the registry's
  token-transfer fallback.
- **This deposit's unspent portion is returned to the caller** after `operate`
  (Fluid may apply less than asked): the balance *delta*, snapshotted before the
  pull, not the whole balance — so a stray balance sent to the adapter is never
  paid out, and `deposit()` needs no caller gate. `newCol_`'s units are not
  trusted.
- `constantsView()`/`positionByNftId` use truncated prefix decoding; safe while
  the leading fields stay static (resolver and vaults are non-proxy contracts,
  so the layout cannot change under a deployed adapter).
- **`deposited()` never reverts on the resolver.** `positionByNftId` assembles a
  full vault snapshot, and the deployed resolver reads the vault's price oracle
  on the way (only partly inside a `try`), so an oracle that reverts — sequencer
  outage, invalid price — would propagate into the adapter and, since the
  registry's balance loop has no try/catch, blind *every* account's read and the
  rebalance path. The adapter therefore wraps `positionByNftId` in try/catch and,
  on revert, recomputes that position's supply oracle-free from raw vault storage
  (`getPositionDataRaw`, BigMath-decoded, scaled by the vault's interest-only
  `updateExchangePrices`). The fallback matches the resolver exactly for every
  non-liquidated position; a liquidated debt position counts as zero rather than
  its stale pre-liquidation supply, erring toward under- not over-statement. The
  primary path stays authoritative, so behaviour is unchanged unless the oracle
  actually fails.

### Morpho

`position()` returns `(supplyShares, borrowShares, collateral)`. The collateral
side reports `collateral` — a raw quantity that does not move with accrual. The
borrow side is never what this adapter reports.

The loan side converts `supplyShares` to assets against **virtually accrued**
totals (`MorphoBalancesLib.expectedSupplyAssets`), not the totals Morpho holds in
storage. Those stored totals are refreshed only by state-changing calls
(supply, withdraw, borrow, repay, liquidate, `accrueInterest`), so between
interactions they carry neither the elapsed interest nor the matching fee shares,
and the same shares convert to fewer assets than the position is worth. That
understatement cannot make an account look underbacked on its own — the stale
figure never drops below the deposited principal — but it removes headroom: the
unaccrued interest is value the account can withdraw on demand (Morpho accrues
before servicing), so it would absorb a shortfall arising elsewhere in the same
account. Priced against storage, `rebalance` would measure such a shortfall
against the principal and could mark UTXOs spent on an account the interest had
already made whole. The virtual figure matches what Morpho realizes at the next
interaction to the wei (same math, `borrowRateView`), so it is correct at the
moment of the read rather than only once the market has been touched.

### DeFiVaultAdapter

`minMintLimit` (constructor, > 0) floors the slippage-adjusted `minimumMint`. A
zero floor is no floor: the vault could take the tokens and mint nothing while
the deposit still reported success — the registry would count the amount as
deposited and read the account as underbacked.

### Aave v3

The constructor caches the position token from `getReserveData(token)` and
**rejects a zero result**. Aave returns an all-zero struct for an asset it has
not listed rather than reverting, so without the check construction would
succeed with a zero `spToken` and every `deposited()` would call `balanceOf(0)`,
which reverts in the ABI decoder — and because the registry's balance loop
has no try/catch, that blinds *every* account's read (and the rebalance path),
not just depositors using Aave. Registration cannot catch it: the only
venue-facing check compares the adapter's token against the registry's own,
which the constructor read from that same registry. The cached `spToken` is
guaranteed non-zero, so a reserve delisted after deployment still reads the
existing aToken's balance rather than reverting.

### Aave v4

`ISpoke.ReservePrefix` decodes only `underlying` and `hub` — the two fields the
adapter reads. Spokes are upgradeable proxies, so the tail can move beneath a
deployed adapter; the canonical continuation
(`uint16 assetId, uint8 decimals, uint24 collateralRisk, uint8 flags,
uint32 dynamicConfigKey` — verified against the spoke implementation ABI) is
asserted in the fork tests against `getReserveConfig`. Extending the struct
requires re-verifying the layout first.
