import { task } from 'hardhat/config';
import * as fs from 'fs';
import { SmartAccountsRegistry } from '../../typechain-types';

/**
 * Unlocks locks from an account: the tokens are burned, the locks leave
 * collateral as Unlocked and the registry sends a LockDiscarded message.
 *
 * The action on that message is the difference between the two paths -
 * UnlockedCooperative when the token operator is expected to execute the
 * Bitcoin-side unlock, UnlockedUnilateral when the depositor will pull the
 * funds from the vault themselves - and the cooperative path additionally
 * charges SarConfig's cooperative unlock fee for that service.
 *
 * Only CollateralActive locks can be unlocked, so a lock that only went through
 * store-lock is not enough: it has to have been confirmed (mint-deposit).
 *
 * The account itself is the caller, so its key must be one the node holds. The
 * fee is computed and sent automatically; an overpayment is refunded by the
 * registry, so --value is only there to force a wrong amount.
 *
 * Usage:
 *   npx hardhat unlock-lock --account 0x... --txid 0x... --vouts 0 --network localhost
 *   npx hardhat unlock-lock --account 0x... --txid 0x... --vouts 0,1 --unilateral --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
// Mailbox.getFee prices the body by length only, and a LockDiscarded body is
// always a 4-byte selector plus four words.
const LOCK_DISCARDED_BODY = '0x' + '00'.repeat(4 + 32 * 4);

task('unlock-lock', 'Unlocks locks from an account (cooperative by default)')
  .addParam('account', 'The account holding the locks')
  .addParam('txid', 'Bitcoin txid of the lock, as the registry stores it')
  .addParam('vouts', 'Comma-separated output indices to unlock')
  .addFlag('unilateral', 'Record UnlockedUnilateral instead of UnlockedCooperative')
  .addOptionalParam('value', 'Wei to send instead of the computed fee')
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

    const mailbox = await hre.ethers.getContractAt('Mailbox', addresses.mailbox);
    const config = await hre.ethers.getContractAt('SarConfig', addresses.sarConfig);
    const msgFee = await mailbox.getFee(addresses.smartAccountsRegistry, LOCK_DISCARDED_BODY);
    const coopFee = taskArgs.unilateral ? 0n : await config.getCooperativeUnlockFee(utxos.length);
    const value = taskArgs.value !== undefined ? BigInt(taskArgs.value) : msgFee * BigInt(utxos.length) + coopFee;

    const method = taskArgs.unilateral ? 'unilateralUnlock' : 'unlock';
    console.log(`${method} of ${utxos.length} lock(s) for ${taskArgs.account}`);
    console.log(`  fee ${value} wei (${msgFee} per message, ${coopFee} cooperative)`);

    // Named by signature because both take an overload that lists indexes
    // instead of outpoints; getFunction picks it without indexing the contract.
    const call = sar.connect(holder).getFunction(`${method}((bytes32,uint32)[])`);
    const tx = await call(utxos, { value });
    const receipt = await tx.wait();
    console.log(`  confirmed in ${receipt?.hash}`);

    for (const utxo of utxos) {
      const details = await sar.getUTXODetails(taskArgs.account, txId, utxo.vout);
      console.log(`  vout ${utxo.vout}: status ${details.status}`);
    }
  });
