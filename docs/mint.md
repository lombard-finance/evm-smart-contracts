# Mint LBTC

This action mints deposited `BTC` in `LBTC` tokens.

## Prerequisites

Before performing the following steps, the offchain part of the protocol must be executed:
1. Generate deposit bitcoin address.
2. Send `BTC` to deposit bitcoin address.
3. Wait for required block confirmations on bitcoin network.
4. Receive notarization result of your deposit (includes special payload and array of notaries signatures)

## Send mint tx

### Function: `mint(bytes calldata payload, bytes calldata proof)`
Mints `LBTC` by proving a notarized `DEPOSIT_BTC_ACTION` as payload.

**Example:**

```typescript
await lbtc['mint(bytes,bytes)'](payload, proof)
```

[Prod tx](https://etherscan.io/tx/0xc70e0593bf8e52d238a2a812ee8a3f97d14f0dbb5c2dda60d8f221c56bf82633)

## Misc

There are different methods to mint LBTC.

### Function: `mint(address to, uint256 amount)`
> **IMPORTANT**: Only allowed for whitelisted minters such as PMM modules.

Mint LBTC to the specified address without proof and payload.

**Example:**

```typescript
await lbtc.mint[address,amount](toAddress, amount)
```

### Function: `batchMint(address[] calldata to,uint256[] calldata amount)`
Batched `mint(address to, uint256 amount)`

### Function: `batchMint(bytes[] calldata payload, bytes[] calldata proof)`

Batched `mint(bytes calldata payload, bytes calldata proof)`

### Deposit fee

Every proof mint — `mint` / `batchMint` / `mintWithFee` on `StakedLBTC` (through the
`AssetRouter` release path), `mintV1` / `batchMintV1` / `mintV1WithFee` on `NativeLBTC`, and
`mintV1` / `batchMintV1` on `BridgeTokenAdapter` (which passes the fee through the bridge
token's own fee leg of `mint`) — deducts a **fixed per-token deposit fee**, independent of the
amount:

- the recipient is minted `amount - depositFee`, and `depositFee` is minted to the token's
  treasury in the same transaction, so no approval or permit from the depositor is involved;
- a deposit with `amount <= depositFee` is not refused: the whole `amount` is minted to the
  treasury, the recipient gets nothing, the payload is consumed, and the fee event reports
  `amount` as the fee charged;
- the `mintWithFee` / `mintV1WithFee` commission is charged on top, out of what the recipient
  actually received, and must stay below it; when the recipient received nothing, no
  commission is charged and the call succeeds, so such a deposit does not break a claimer batch;
- StakeAndBake mints go through the same paths, so the claimer must stake at most
  `amount - depositFee` (that is all the depositor holds after the mint); a deposit at or below
  the fee mints nothing to the depositor, so the claimer must skip stake-and-bake for it.
  Stake-and-bake does not check the minted amount: it pulls `data.amount` from the depositor's
  whole balance and reverts only when no other approved balance covers it (or when
  `data.amount` does not exceed the stake-and-bake fee). After a revert the payload stays
  claimable by a plain mint;
- rate limits are unaffected: the two mints together consume exactly `amount`.

The release path cannot tell a BTC deposit from any other Release, and by design it does not
try to: **every Release pays the destination token's deposit fee**, because every one of them
triggers a move of BTC to or between custodies. So a NativeLBTC →
StakedLBTC swap (`deposit`) pays StakedLBTC's fee on claim, and a StakedLBTC → NativeLBTC
redeem (`redeem`) pays NativeLBTC's fee on claim on top of `redeemFee`. To keep burned funds
from ending up in a Release that the fee takes whole, two rules work together:

- every deposit fee stays within half of `minRequestAmount`: `changeDepositFee` refuses a fee
  above that, and `changeMinRequestAmount` refuses a minimum below twice `maxDepositFee()`, the
  highest fee currently configured on any token of the router (the minimum is router-wide, so
  it needs no native token and works on LBTC-only chains);
- a `deposit` or `redeem` whose amount (after `redeemFee`) is below `minRequestAmount` is
  refused before anything is burned.

The amount is in the burned token's units and the destination's fee is unknown to the sending
router (token addresses differ per chain, and the destination may not be an EVM chain). The
other tokens are LBTC-like and presumed to charge the same fee; the half of the minimum not
taken by the fee is margin for their exchange rate, so an amount at or above the minimum
covers any destination's fee, on this chain or another. Redeems for BTC produce no Release and
are not checked.

The fee lives in the `AssetRouter` token config and is set with `changeDepositFee(token, fee)`.
`OPERATOR_ROLE` may only move it within the fixed, token-independent range
`[DEPOSIT_FEE_OPERATOR_MIN, DEPOSIT_FEE_OPERATOR_MAX]` (100 to 1000 sats); any other value,
including `0` to disable the fee, is reserved to `DEFAULT_ADMIN_ROLE` and so goes through the
timelock. Read it via `AssetRouter.depositFee(token)` or the token's own `getDepositFee()`.
Each charge is reported by an event on the contract that split the mint:
`AssetRouter_DepositFeeCharged(token, recipient, fee)` on the release path, and
`DepositFeeCharged(recipient, fee)` on `NativeLBTC` and `BridgeTokenAdapter` (the token is the
emitter there, so it is not repeated in the event).

Rollout notes: on each chain upgrade the `AssetRouter` **before** `NativeLBTC` /
`BridgeTokenAdapter`, since their proof mints call `depositFee(token)` on the router and would
revert against an old implementation; then set `minRequestAmount` (the fee setter refuses any
non-zero fee while the minimum is `0`), and only then the fees. The upgrade renames
`depositMinAmount` / `changeDepositMinAmount` / `AssetRouter_DepositMinAmountChanged` to the
`minRequestAmount` names, so off-chain callers must follow. The stored value carries over through
the rename and, from the first post-upgrade block, gates every non-BTC redeem as well as
deposits, even with every fee at `0`, so review the inherited minimum on each chain before
upgrading. The checks above hold at send time only: raising the minimum and then a fee to or
above what a Release already in flight carries sends that whole Release to the treasury on
claim, so raise fees when nothing is pending.

### Function: `mintWithFee(bytes calldata mintPayload, bytes calldata proof, bytes calldata feePayload, bytes calldata userSignature)`
> **IMPORTANT**: Only allowed for whitelisted claimers.

Grants ability to special `claimer` to mint `LBTC` using a notarized `DEPOSIT_BTC_ACTION` and charge fees for that.
The possible fee is set in two places (inside smart-contract and typed message), the smart-contract choose the lowest of them.

**Example:**

```typescript
const [fields, domainName, version, chainId, verifyingContract, salt, extensions] = await lbtc.eip712Domain();

export async function signFeeTypedMessage(
  signer: HardhatEthersSigner,
  fee: BigNumberish,
  expiry: BigNumberish,
) {
  const domain = {
    name: domainName,
    version: version,
    chainId: chainId,
    verifyingContract: verifyingContract,
  };
  const types = {
    feeApproval: [
      { name: 'chainId', type: 'uint256' },
      { name: 'fee', type: 'uint256' },
      { name: 'expiry', type: 'uint256' },
    ],
  };
  const message = { chainId, fee, expiry };

  return signer.signTypedData(domain, types, message);
};

await lbtc.mintWithFee(actionPayload, proof, feePayload,
  await signFeeTypedMessage(
    defaultArgs.mintRecipient(),
    await lbtc.getAddress(),
    snapshotTimestamp
  )
);
```
### Function: `batchMintWithFee(bytes[] calldata mintPayload, bytes[] calldata proof, bytes[] calldata feePayload, bytes[] calldata userSignature)`

Batched `mintWithFee(bytes calldata mintPayload, bytes calldata proof, bytes calldata feePayload, bytes calldata userSignature)`

## Operator runbook: proof-mint rate limit (`address(this)` bucket)

> **Operators must read this before sizing mint rate limits.**

Permissionless proof mints are rate-limited by a **single, protocol-wide leaky-bucket** keyed by
`address(this)` — not per-recipient or per-caller. It is configured with
`setMinterLimit(address(this), { limit, window })` and applies to:

- `NativeLBTC`: `mintV1`, `batchMintV1`, and the `CLAIMER_ROLE` fee paths `mintV1WithFee` /
  `batchMintV1WithFee` (the fee leg uses `_transfer`, so only the deposit `amount` is charged, but
  every proof flow still draws from this one quota).
- `BridgeTokenAdapter`: `mintV1`, `batchMintV1`.

Consequences and sizing guidance:

- **All users share one quota.** Heavy but fully legitimate proof-mint activity from one user can
  temporarily exhaust the bucket, causing other users' unrelated, consortium-approved proof mints to
  revert with `RateLimitExceeded` until the bucket decays. This is **intended behavior**.
- **Size `limit` for aggregate throughput**, not for a single user — base it on expected total
  proof-mint volume across the whole `window`, with headroom for bursts.
- **Expect short-window contention.** During spikes near the cap, some valid mints will revert and
  must be retried after partial decay; this is not a failure of the mint itself.
- The bucket is keyed by address, so revoking/regranting roles does not reset it; reconfigure via
  `setMinterLimit` (`MANAGER_ROLE`). Setting `limit = 0` deletes the entry and **blocks all proof
  mints** until reconfigured. For a practically unlimited cap, use a large `limit` (e.g. `type(uint96).max`)
  with a short `window`.

> Note: This is distinct from the `{AssetRouter}` bucket used by `StakedLBTC` release/redeem-fee
> /`mintWithFee` traffic, which is keyed by the AssetRouter address and shared across those flows.
