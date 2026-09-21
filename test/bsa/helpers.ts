import { ethers } from 'hardhat';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  BSA_LOCK_CONFIRMED_SELECTOR,
  CHAIN_ID,
  encode,
  getGMPPayload,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  randomBigInt,
  randomHex,
  Signer,
  signPayload
} from '../helpers';
import { Mailbox, SmartAccountsRegistry } from '../../typechain-types';
import { ContractTransactionResponse } from 'ethers';

// Custom-error selectors (first 4 bytes of keccak256 of the signature), used to
// assert on `MessageHandleError`/revert reasons surfaced through the mailbox.
export const WRONG_UTXO_STATUS_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoStatus()')).substring(0, 10);
export const UTXO_ALREADY_USED_ERROR = ethers.keccak256(ethers.toUtf8Bytes('UTXOAlreadyUsed()')).substring(0, 10);
export const BSA_UNEXPECTED_SIG_ARRAY_LENGTH_ERROR = ethers
  .keccak256(ethers.toUtf8Bytes('BsaAssets_UnexpectedSigArrayLength()'))
  .substring(0, 10);

// Mirrors ISmartAccountsRegistry.LockDiscardedAction (no TypeChain runtime enum exists)
export enum LockDiscardedAction {
  Unknown = 0,
  SpentOnRebalance = 1,
  UnlockedCooperative = 2,
  UnlockedUnilateral = 3,
  Rejected = 4
}

// Shared BSA lock-data fixtures. Signatures/tweak are dummy values: they are stored by the
// registry at lock time but only verified later during unlock/rebalance challenges.
export const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';

export const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; // TxId in reversed byte order
export const txId2 = '0x77b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e';
export const vout = 0;
export const amount = 12345;
export const dstAddress = RECIPIENT_ADDRESS;
export const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
export const tweak =
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef';
export const signature1: [string, string] = [randomHex(32), randomHex(32)];
export const signature2: [string, string] = [randomHex(32), randomHex(32)];
export const signature3: [string, string] = [randomHex(32), randomHex(32)];
export const signatures3 = [signature1, signature2, signature3];
export const signatures1 = [signature1];
export const unlockAddressScript = '0x0014dc8d2f99752a7fc3eb0d630afb3b44bf0f671ab3';
export const unlockAddressScript1 = '0x001482fdc2096f676b2110b4b8443b74a1acc3669f93';

/**
 * Adapts the legacy single-UTXO lock message shape to the canonical
 * `LockPendingSet` accepted by `verifyAndStoreLockData`: the per-UTXO fields
 * (vout, value, signatures) move into a one-element `elements` array.
 */
export function toLockPendingSet(msg: {
  txId: string;
  vout: number | bigint;
  value: number | bigint;
  defiAddress: string;
  defiAdapterAddress: string;
  tweak: string;
  operatorUnlockSig: [string, string];
  unlockingChallengeResolutionSig: [string, string];
  rebalanceChallengeResolutionSig: [string, string];
  unlockAddressScript: string;
}) {
  const { vout, value, operatorUnlockSig, unlockingChallengeResolutionSig, rebalanceChallengeResolutionSig, ...set } =
    msg;
  return {
    ...set,
    elements: [{ vout, value, operatorUnlockSig, unlockingChallengeResolutionSig, rebalanceChallengeResolutionSig }]
  };
}

/**
 * Encodes a LockConfirmed GMP message body (selector + abi-encoded
 * txId/vout/amount/recipient). `recipient` is the destination account the Ledger
 * resolved from the tweak that received the deposit: it decides who is minted to,
 * and which account's pre-registered lock data is bound to the outpoint. It is
 * carried as bytes32 so the message shape also fits non-EVM destinations, and
 * accepts either an address (left-padded here) or a raw 32-byte value.
 */
export function buildLockConfirmedPayload(
  txid: string,
  vout: number | bigint,
  amount: number | bigint,
  recipient: string
): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint32', 'uint256', 'bytes32'],
    [txid, vout, amount, ethers.zeroPadValue(recipient, 32)]
  );
  return BSA_LOCK_CONFIRMED_SELECTOR + encoded.substring(2);
}

/**
 * Drives a deposit through the BSA flow: stores the pending lock on the registry, then delivers
 * the consortium-signed LockConfirmed message via the mailbox (which mints LBTC to the registry
 * and, when a whitelisted `defiAdapterAddress` is set, forwards it into the adapter).
 * Returns the `deliverAndHandle` transaction so callers can assert on emitted events.
 */
export async function deliverUtxoData(
  sar: SmartAccountsRegistry & Addressable,
  operator: Signer,
  mailbox: Mailbox & Addressable,
  txId: string,
  vout: number | bigint,
  amount: number | bigint,
  dstAddress: string,
  defiAdapterAddress: string,
  tweak: string,
  signatures: string[][],
  unlockAddressScript: string,
  sarBytes: string,
  notaries: Signer[],
  sigFlags: boolean[],
  signer: Signer,
  /**
   * Chain identifiers to build the GMP message with. They default to the
   * constants the test suite runs on, so existing callers are unaffected; a
   * localnet on another chain id, or with a different ledger path enabled,
   * passes its own.
   */
  chain: { dstChainId?: string; ledgerChainId?: string; ledgerMailbox?: string } = {}
): Promise<ContractTransactionResponse> {
  const nonce = Number(randomBigInt(8));
  const payloadDC = getGMPPayload(
    chain.ledgerMailbox ?? LEDGER_MAILBOX,
    chain.ledgerChainId ?? LEDGER_CHAIN_ID,
    chain.dstChainId ?? CHAIN_ID,
    nonce,
    ASSETS_MODULE_ADDRESS,
    sarBytes,
    encode(['address'], [ethers.ZeroAddress]),
    buildLockConfirmedPayload(txId, vout, amount, dstAddress)
  );
  const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);

  if (signatures.length < 3 || signatures[0].length != 2 || signatures[1].length != 2 || signatures[2].length != 2) {
    throw new Error('wrong signature array');
  }

  await sar.connect(operator).verifyAndStoreLockData(
    toLockPendingSet({
      txId,
      vout,
      value: amount,
      defiAddress: dstAddress,
      defiAdapterAddress,
      tweak,
      operatorUnlockSig: signatures[0] as [string, string],
      unlockingChallengeResolutionSig: signatures[1] as [string, string],
      rebalanceChallengeResolutionSig: signatures[2] as [string, string],
      unlockAddressScript
    })
  );
  return mailbox.connect(signer).deliverAndHandle(payloadDC, proofDC);
}

/**
 * Bundles the contracts/signers needed to build (and optionally store) BSA lock
 * messages, so tests can call `kit.prepareDepositMsgs(...)` without threading
 * `sar`/`operator`/notaries/`sarBytes` through every call. Create one per suite
 * via {@link createBsaDepositKit} after the stack is deployed.
 */
export interface BsaDepositKit {
  prepareDepositMsgs(
    txId: string,
    vout: number | bigint,
    amount: number | bigint,
    dstAddress: string,
    tweak: string,
    signatures: string[][],
    unlockAddressScript: string,
    defiAdapterAddress?: string,
    sendLockPending?: boolean,
    /**
     * Recipient carried by the LockConfirmed message, i.e. the account the Ledger
     * says the deposit belongs to. Defaults to `dstAddress`; override it to build
     * a message that disagrees with the stored lock data.
     */
    recipient?: string
  ): Promise<{ payloadDC: string; payloadDChash: string; proofDC: string }>;
}

export function createBsaDepositKit(ctx: {
  sar: SmartAccountsRegistry & Addressable;
  operator: Signer;
  notaries: Signer[];
  sarBytes: string;
  // Destination (local) chain id of the GMP message. Defaults to the shared
  // CHAIN_ID; the E2E suites running against a live node override it.
  chainId?: string;
}): BsaDepositKit {
  const { sar, operator, notaries, sarBytes, chainId = CHAIN_ID } = ctx;
  return {
    async prepareDepositMsgs(
      txId,
      vout,
      amount,
      dstAddress,
      tweak,
      signatures,
      unlockAddressScript,
      defiAdapterAddress = ethers.ZeroAddress,
      sendLockPending = false,
      recipient = dstAddress
    ) {
      const nonce = Number(randomBigInt(8));
      const bodyDC = buildLockConfirmedPayload(txId, vout, amount, recipient);
      const payloadDC = getGMPPayload(
        LEDGER_MAILBOX,
        LEDGER_CHAIN_ID,
        chainId,
        nonce,
        ASSETS_MODULE_ADDRESS,
        sarBytes,
        encode(['address'], [ethers.ZeroAddress]),
        bodyDC
      );
      const { payloadHash: payloadDChash, proof: proofDC } = await signPayload(
        notaries,
        notaries.map(() => true),
        payloadDC
      );

      if (sendLockPending) {
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress,
            tweak,
            operatorUnlockSig: signatures[0] as [string, string],
            unlockingChallengeResolutionSig: signatures[1] as [string, string],
            rebalanceChallengeResolutionSig: signatures[2] as [string, string],
            unlockAddressScript
          })
        );
      }

      return { payloadDC, payloadDChash, proofDC };
    }
  };
}

/**
 * Computes max, p50 and p95 from an array of bigints and prints them to console.
 */
export function printMaxAndP95(values: Array<bigint>): void {
  if (values.length === 0) {
    console.log('max: N/A (empty array), p50: N/A, p95: N/A');
    return;
  }
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const max = sorted[sorted.length - 1];
  const p50Index = Math.ceil(0.5 * sorted.length) - 1;
  const p50 = sorted[Math.max(0, p50Index)];
  const p95Index = Math.ceil(0.95 * sorted.length) - 1;
  const p95 = sorted[Math.max(0, p95Index)];
  // console.log('max:', max.toString(), 'p50:', p50.toString(), 'p95:', p95.toString());
  console.log(`${p50.toString()}\t${p95.toString()}\t${max.toString()}`);
}
