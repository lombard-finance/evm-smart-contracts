import { task } from 'hardhat/config';
import * as fs from 'fs';
import { Mailbox, SmartAccountsRegistry } from '../../typechain-types';
import { bsaTestHelpers, testHelpers } from './helpers';

/**
 * Confirms locks the registry already holds, by delivering the consortium-signed
 * LockConfirmed message the Ledger would send. The locks leave CollateralPending
 * for CollateralActive and the matching LBTC is minted.
 *
 * mint-deposit does this for a synthetic lock it registers itself. This one
 * takes the outpoints as they are, so a lock stored by store-lock - real tweak,
 * real arbiter signatures - can reach the states that only a confirmed lock has.
 *
 * Needs set-initial-valset first, or the proof cannot be produced.
 *
 * Usage:
 *   npx hardhat confirm-lock --account 0x... --txid 0x... --vouts 2,3 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
const VALSET_FILE = 'localnet/valset.json';

task('confirm-lock', 'Confirms stored locks (CollateralPending -> CollateralActive)')
  .addParam('account', 'The account the locks are registered for')
  .addParam('txid', 'Bitcoin txid of the lock, as the registry stores it')
  .addParam('vouts', 'Comma-separated output indices to confirm')
  .setAction(async (taskArgs, hre) => {
    const { getSignersWithPrivateKeys, encode, getGMPPayload, signPayload, ASSETS_MODULE_ADDRESS } =
      await testHelpers();
    const { buildLockConfirmedPayload } = await bsaTestHelpers();

    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(VALSET_FILE)) {
      throw new Error(`${VALSET_FILE} not found. Run set-initial-valset first.`);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const valset = JSON.parse(fs.readFileSync(VALSET_FILE, 'utf8'));
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));

    const signers = await getSignersWithPrivateKeys();
    const notaries = valset.notaries.map((i: number) => signers[i]);

    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;
    const mailbox = (await hre.ethers.getContractAt('Mailbox', addresses.mailbox)) as Mailbox;

    const txId = taskArgs.txid.startsWith('0x') ? taskArgs.txid : '0x' + taskArgs.txid;
    const vouts = taskArgs.vouts.split(',').map((v: string) => Number(v.trim()));
    const { chainId } = await hre.ethers.provider.getNetwork();

    for (const vout of vouts) {
      const details = await sar.getUTXODetails(taskArgs.account, txId, vout);
      // Rejected is allowed on purpose: delivering the message for a lock the
      // depositor rejected is the mint attempt that writes the Rejected status
      // onto the outpoint itself, which nothing else does.
      if (details.status !== 1n && details.status !== 5n) {
        throw new Error(
          `vout ${vout} is in status ${details.status}; only CollateralPending (1) or ` +
            `Rejected (5) can be delivered`
        );
      }
      if (details.utxo.value === 0n) {
        throw new Error(
          `vout ${vout} carries no stored lock data, so there is nothing to confirm; ` + `run store-lock for it first`
        );
      }
      // The nonce only has to be unused; the Ledger's own numbering means
      // nothing here, and a repeated one would be rejected as a replay.
      const nonce = Date.now() * 1000 + vout;
      const payload = getGMPPayload(
        addresses.ledgerMailbox,
        addresses.ledgerChainId,
        encode(['uint256'], [chainId]),
        nonce,
        ASSETS_MODULE_ADDRESS,
        encode(['address'], [addresses.smartAccountsRegistry]),
        encode(['address'], [hre.ethers.ZeroAddress]),
        buildLockConfirmedPayload(txId, vout, details.utxo.value, taskArgs.account)
      );
      const { proof } = await signPayload(
        notaries,
        notaries.map(() => true),
        payload
      );

      const tx = await mailbox.connect(signers[0]).deliverAndHandle(payload, proof);
      await tx.wait();
      const after = await sar.getUTXODetails(taskArgs.account, txId, vout);
      console.log(`  vout ${vout}: ${details.utxo.value} sat confirmed, status ${after.status}`);
    }
  });
