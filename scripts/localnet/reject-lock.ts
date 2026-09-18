import { task } from 'hardhat/config';
import * as fs from 'fs';
import { SmartAccountsRegistry } from '../../typechain-types';

/**
 * Rejects locks an account does not want, leaving them Rejected: the mint that
 * a LockConfirmed would have performed never happens, and the outpoint can
 * never be registered for this account again.
 *
 * The account itself is the caller, so its key must be one the node holds.
 *
 * Usage:
 *   npx hardhat reject-lock --account 0x... --txid 0x... --vouts 0 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';

task('reject-lock', 'Rejects locks for an account (ends Rejected)')
  .addParam('account', 'The account the locks were registered for')
  .addParam('txid', 'Bitcoin txid of the lock, as the registry stores it')
  .addParam('vouts', 'Comma-separated output indices to reject')
  .setAction(async (taskArgs, hre) => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));
    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;

    const signers = await hre.ethers.getSigners();
    const holder = signers.find(s => s.address.toLowerCase() === taskArgs.account.toLowerCase());
    if (!holder) {
      throw new Error(`the node holds no key for ${taskArgs.account}, which must be the caller`);
    }

    const txId = taskArgs.txid.startsWith('0x') ? taskArgs.txid : '0x' + taskArgs.txid;
    const utxos = taskArgs.vouts.split(',').map((v: string) => ({ txId, vout: Number(v.trim()) }));

    console.log(`Rejecting ${utxos.length} lock(s) for ${taskArgs.account}`);
    const tx = await sar.connect(holder).reject(utxos);
    const receipt = await tx.wait();
    console.log(`  confirmed in ${receipt?.hash}`);

    for (const utxo of utxos) {
      const details = await sar.getUTXODetails(taskArgs.account, txId, utxo.vout);
      console.log(`  vout ${utxo.vout}: status ${details.status}`);
    }
  });
