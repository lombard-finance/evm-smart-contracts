import { task } from 'hardhat/config';
import * as fs from 'fs';
import { SmartAccountsRegistry } from '../../typechain-types';
import { testHelpers } from './helpers';

/**
 * Stores the tranches of a bsa-cli account file against the registry, so the
 * oracle verifies a lock built by the real Bitcoin tooling instead of canned
 * test values. The lock ends CollateralPending: this task does not mint, and
 * the Ledger's LockConfirmed message is what would take it further. Balance
 * cases want mint-deposit instead, which goes all the way but with synthetic
 * lock data no arbiter key can verify.
 *
 * The account file carries everything but the on-chain shapes, so this task
 * derives them:
 *   - the tweak, as the protobuf the oracle parses (AddressTweakInfo). The
 *     arbiter keys go in ascending order: the tweak hashes them as a
 *     concatenation and the protocol sorts them, while the file lists them in
 *     the order they were passed to `bsa init`.
 *   - the three constrainer signatures, read out of the signed PSBTs. Only the
 *     token operator's signatures are stored; the depositor's are not.
 *   - the depositor's unlock scriptPubKey, taken from the cooperative unlock
 *     transaction rather than assumed.
 *
 * Two ways in, both ending CollateralPending with the outpoint unbound, so
 * verify-* must be called with --defi-address:
 *
 *   default      the operator stores data and signatures in one call
 *                (verifyAndStoreLockData).
 *   --two-step   the depositor pre-registers the data and escrows the
 *                registration fee (storeLockData, SignaturesPending), then the
 *                operator attaches the signatures (completeLockData).
 *                --no-complete stops after the first half and leaves the lock
 *                in SignaturesPending, which is not mintable.
 *
 * The PSBTs must have been built with the fee the registry will record for the
 * UTXO (`SarConfig.getCurrentFee`), or every signature verifies false:
 *   bsa calculate-psbts <label> <utxo> --miner-fee <fee>
 *
 * Usage:
 *   npx hardhat store-lock --lock-file localnet/account-localnet-1.json --network localhost
 *   npx hardhat store-lock --lock-file localnet/acc.json --vouts 1,2 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';

// Protobuf field numbers of AddressTweakInfo, from the oracle's
// common/protos/address_tweak_info.proto.
const FIELD = {
  arbiterPks: 1,
  depositorPk: 2,
  tokenOperatorPk: 3,
  unlockingTimelock: 4,
  unlockingChallengeTimelock: 5,
  rebalanceTimelock: 6,
  challengeConstrainer: 7,
  nonce: 8
};

const PSBT_GLOBAL_UNSIGNED_TX = 0x00;
const EMPTY_SIG: [string, string] = ['0x' + '00'.repeat(32), '0x' + '00'.repeat(32)];
const PSBT_IN_TAP_SCRIPT_SIG = 0x14;

function varint(value: number): Buffer {
  const out: number[] = [];
  let n = value;
  do {
    const byte = n & 0x7f;
    n >>>= 7;
    out.push(n ? byte | 0x80 : byte);
  } while (n);
  return Buffer.from(out);
}

function lengthDelimited(field: number, payload: Buffer): Buffer {
  return Buffer.concat([varint((field << 3) | 2), varint(payload.length), payload]);
}

function uint32Field(field: number, value: number): Buffer {
  return Buffer.concat([varint(field << 3), varint(value)]);
}

function xOnly(compressed: string): Buffer {
  // The account file stores 33-byte compressed keys; the tweak carries x-only.
  return Buffer.from(compressed.replace(/^0x/, ''), 'hex').subarray(1);
}

/** The part of a bsa-cli account file this task reads. */
interface Lock {
  amount: number;
  unlocking_psbt?: string;
  cooperative_unlock_psbt?: string;
  challenge?: { resolve_psbt?: string };
  rebalance?: { resolve_psbt?: string };
}

interface Account {
  arbiters: string[];
  depositor: string;
  token_operator: string;
  locks: Record<string, Lock>;
  params: {
    defi_address: string;
    unlocking_time_blocks: number;
    unlocking_challenge_time_blocks: number;
    rebalance_challenge_time_blocks: number;
    challenge_constrainer: number;
    nonce: number;
  };
}

function encodeTweak(account: Account): string {
  const params = account.params;
  const arbiters = account.arbiters.map((pk: string) => xOnly(pk)).sort((a: Buffer, b: Buffer) => Buffer.compare(a, b));
  const parts = arbiters.map((pk: Buffer) => lengthDelimited(FIELD.arbiterPks, pk));
  parts.push(lengthDelimited(FIELD.depositorPk, xOnly(account.depositor)));
  parts.push(lengthDelimited(FIELD.tokenOperatorPk, xOnly(account.token_operator)));
  parts.push(uint32Field(FIELD.unlockingTimelock, params.unlocking_time_blocks));
  parts.push(uint32Field(FIELD.unlockingChallengeTimelock, params.unlocking_challenge_time_blocks));
  parts.push(uint32Field(FIELD.rebalanceTimelock, params.rebalance_challenge_time_blocks));
  parts.push(uint32Field(FIELD.challengeConstrainer, params.challenge_constrainer));
  parts.push(uint32Field(FIELD.nonce, params.nonce));
  return '0x' + Buffer.concat(parts).toString('hex');
}

/** Bitcoin compact size, which is what PSBT lengths use. */
function compactSize(buf: Buffer, offset: number): [number, number] {
  const first = buf[offset];
  if (first < 0xfd) return [first, offset + 1];
  if (first === 0xfd) return [buf.readUInt16LE(offset + 1), offset + 3];
  if (first === 0xfe) return [buf.readUInt32LE(offset + 1), offset + 5];
  return [Number(buf.readBigUInt64LE(offset + 1)), offset + 9];
}

function psbtEntries(base64: string): { key: Buffer; value: Buffer }[] {
  const buf = Buffer.from(base64, 'base64');
  const entries: { key: Buffer; value: Buffer }[] = [];
  let i = 5; // magic: "psbt" + 0xff
  while (i < buf.length) {
    let keyLength: number;
    [keyLength, i] = compactSize(buf, i);
    if (keyLength === 0) continue; // map separator
    const key = buf.subarray(i, i + keyLength);
    i += keyLength;
    let valueLength: number;
    [valueLength, i] = compactSize(buf, i);
    entries.push({ key, value: buf.subarray(i, i + valueLength) });
    i += valueLength;
  }
  return entries;
}

/** The operator's taproot script-path signature, as the registry's bytes32[2]. */
function constrainerSignature(psbt: string | undefined, operator: Buffer, label: string): [string, string] {
  if (!psbt) {
    throw new Error(`${label} has no PSBT; run calculate-psbts and the sign steps for this tranche`);
  }
  for (const { key, value } of psbtEntries(psbt)) {
    if (key[0] !== PSBT_IN_TAP_SCRIPT_SIG) continue;
    if (!key.subarray(1, 33).equals(operator)) continue;
    // 65 bytes when a non-default sighash is appended; the registry takes 64.
    const sig = value.subarray(0, 64);
    return ['0x' + sig.subarray(0, 32).toString('hex'), '0x' + sig.subarray(32).toString('hex')];
  }
  throw new Error(`${label} carries no token operator signature; run the token-operator sign-* step`);
}

/** First output script of a PSBT's unsigned transaction. */
function firstOutputScript(psbt: string): string {
  for (const { key, value } of psbtEntries(psbt)) {
    if (key.length !== 1 || key[0] !== PSBT_GLOBAL_UNSIGNED_TX) continue;
    let i = 4; // version
    if (value[i] === 0x00 && value[i + 1] === 0x01) i += 2; // segwit marker
    let count: number;
    [count, i] = compactSize(value, i);
    for (let n = 0; n < count; n++) {
      i += 36; // outpoint
      let scriptLength: number;
      [scriptLength, i] = compactSize(value, i);
      i += scriptLength + 4; // script + sequence
    }
    [count, i] = compactSize(value, i);
    i += 8; // value
    let scriptLength: number;
    [scriptLength, i] = compactSize(value, i);
    return '0x' + value.subarray(i, i + scriptLength).toString('hex');
  }
  throw new Error('cooperative unlock PSBT carries no unsigned transaction');
}

task('store-lock', 'Stores a bsa-cli lock as CollateralPending (no mint)')
  .addParam('lockFile', 'Path to the bsa-cli account-<label>.json')
  .addOptionalParam('vouts', 'Comma-separated tranches to register (default: all signed)')
  .addOptionalParam('adapter', 'DeFi adapter to forward into (default: none)')
  .addFlag('twoStep', 'Pre-register as the depositor, then complete as the operator')
  .addFlag('noComplete', 'With --two-step, stop at SignaturesPending')
  .setAction(async (taskArgs, hre) => {
    const { getSignersWithPrivateKeys } = await testHelpers();
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const account = JSON.parse(fs.readFileSync(taskArgs.lockFile, 'utf8')) as Account;
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));
    const operator = xOnly(account.token_operator);

    const wanted: number[] | null = taskArgs.vouts
      ? taskArgs.vouts.split(',').map((v: string) => Number(v.trim()))
      : null;

    const txIds = new Set(Object.keys(account.locks).map(outpoint => outpoint.split(':')[0]));
    if (txIds.size !== 1) {
      throw new Error(`expected one lock transaction, found ${txIds.size}`);
    }
    const txId = [...txIds][0];

    // Without the operator half there is nothing to sign, so an unsigned tranche
    // is registrable - that is the point of stopping at SignaturesPending.
    const needSignatures = !(taskArgs.twoStep && taskArgs.noComplete);
    const elements = [];
    for (const [outpoint, lock] of Object.entries(account.locks)) {
      const vout = Number(outpoint.split(':')[1]);
      if (wanted && !wanted.includes(vout)) continue;
      try {
        elements.push({
          vout,
          value: lock.amount,
          operatorUnlockSig: needSignatures
            ? constrainerSignature(lock.unlocking_psbt, operator, `vout ${vout} unlocking`)
            : EMPTY_SIG,
          unlockingChallengeResolutionSig: needSignatures
            ? constrainerSignature(lock.challenge?.resolve_psbt, operator, `vout ${vout} unlocking challenge`)
            : EMPTY_SIG,
          rebalanceChallengeResolutionSig: needSignatures
            ? constrainerSignature(lock.rebalance?.resolve_psbt, operator, `vout ${vout} rebalance challenge`)
            : EMPTY_SIG
        });
      } catch (e) {
        if (wanted) throw e;
        console.log(`  skipping vout ${vout}: ${(e as Error).message}`);
      }
    }
    if (elements.length === 0) {
      throw new Error('no tranche carries the three token operator signatures');
    }

    // One unlocking address per account, so any tranche that has been through
    // calculate-psbts carries it - including ones not being registered here.
    const withPsbt = Object.values(account.locks).find(l => l.cooperative_unlock_psbt);
    if (!withPsbt) {
      throw new Error('no tranche has a cooperative unlock PSBT to read the unlock script from');
    }
    const unlockAddressScript = firstOutputScript(withPsbt.cooperative_unlock_psbt as string);

    const signers = await getSignersWithPrivateKeys();
    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;

    const defiAddress = account.params.defi_address;
    const adapter = taskArgs.adapter ?? hre.ethers.ZeroAddress;
    const tweak = encodeTweak(account);
    console.log(`Storing ${elements.length} tranche(s) of ${txId}`);
    console.log(`  account ${defiAddress}, arbiters ${account.arbiters.length}`);

    if (!taskArgs.twoStep) {
      // verifyAndStoreLockData is OPERATOR_ROLE, which deploy-sar grants to signers[2].
      const tx = await sar.connect(signers[2]).verifyAndStoreLockData({
        txId: '0x' + txId,
        defiAddress,
        defiAdapterAddress: adapter,
        tweak,
        unlockAddressScript,
        elements
      });
      console.log(`  stored in ${(await tx.wait())?.hash}`);
    } else {
      const depositor = signers.find(signer => signer.address.toLowerCase() === defiAddress.toLowerCase());
      if (!depositor) {
        throw new Error(`the node holds no key for ${defiAddress}, which pre-registers the lock`);
      }
      // storeLockData escrows utxoRegistrationFee per tranche, refunded when the
      // lock is confirmed or released once the registration window closes.
      const fee = await sar.getUtxoRegistrationFee();
      const stored = await sar.connect(depositor).storeLockData(
        {
          txId: '0x' + txId,
          defiAddress,
          defiAdapterAddress: adapter,
          tweak,
          unlockAddressScript,
          elements: elements.map(e => ({ vout: e.vout, value: e.value }))
        },
        { value: fee * BigInt(elements.length) }
      );
      console.log(`  pre-registered in ${(await stored.wait())?.hash}, fee ${fee} per tranche`);

      if (taskArgs.noComplete) {
        console.log('  left at SignaturesPending: the operator has not attached the signatures');
      } else {
        const completed = await sar.connect(signers[2]).completeLockData({
          txId: '0x' + txId,
          defiAddress,
          elements: elements.map(e => ({
            vout: e.vout,
            operatorUnlockSig: e.operatorUnlockSig,
            unlockingChallengeResolutionSig: e.unlockingChallengeResolutionSig,
            rebalanceChallengeResolutionSig: e.rebalanceChallengeResolutionSig
          }))
        });
        console.log(`  completed in ${(await completed.wait())?.hash}`);
      }
    }

    for (const element of elements) {
      const details = await sar.getUTXODetails(account.params.defi_address, '0x' + txId, element.vout);
      console.log(`  vout ${element.vout}: ${element.value} sat, status ${details.status}`);
    }
    return { txId, vouts: elements.map(e => e.vout) };
  });
