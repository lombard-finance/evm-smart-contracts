import { task } from 'hardhat/config';
import * as fs from 'fs';
import { SmartAccountsRegistry } from '../../typechain-types';

/**
 * Spends an account's last lock on a rebalance, which is the only way to reach
 * the SpentOnRebalance status.
 *
 * rebalance() reverts with NoImbalance unless expectedBalance exceeds the
 * current balance by more than the threshold, so by default this first moves
 * the lock's value out of the account - tokens sent away are exactly what makes
 * the registry see a deficit. Pass --keep-balance when the account is already
 * short and the transfer would only deepen it.
 *
 * REBALANCE_ADMIN_ROLE gates the call, which deploy-sar grants to the operator
 * (signers[2]); the transfer is made by the account itself, whose key the node
 * must hold.
 *
 * Usage:
 *   npx hardhat rebalance-account --account 0x... --network localhost
 *   npx hardhat rebalance-account --account 0x... --keep-balance --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
// LBTC refuses transfers to the zero address, so tokens go here to leave the
// account's control.
const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD';

task('rebalance-account', "Rebalances an account's last lock (ends SpentOnRebalance)")
  .addParam('account', 'The account to rebalance')
  .addOptionalParam('burnTo', 'Where to move the tokens', BURN_ADDRESS)
  .addOptionalParam('utxoLimit', 'How many locks rebalance may consume', '1')
  .addFlag('keepBalance', 'Skip the transfer; the account is already in deficit')
  .setAction(async (taskArgs, hre) => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));
    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;
    const signers = await hre.ethers.getSigners();

    const utxos = await sar['getUTXOsForAccount(address)'](taskArgs.account);
    if (utxos.length === 0) {
      throw new Error(`${taskArgs.account} holds no locks`);
    }
    const last = utxos[utxos.length - 1];
    console.log(`Last lock: ${last.utxo.txId}:${last.utxo.vout}, ${last.utxo.value} sat, status ${last.status}`);

    if (!taskArgs.keepBalance) {
      const holder = signers.find(s => s.address.toLowerCase() === taskArgs.account.toLowerCase());
      if (!holder) {
        throw new Error(`the node holds no key for ${taskArgs.account}; use --keep-balance if it is already short`);
      }
      const token = await hre.ethers.getContractAt('NativeLBTC', addresses.nativeLBTC);
      const balance = await token.balanceOf(taskArgs.account);
      if (balance < last.utxo.value) {
        throw new Error(
          `${taskArgs.account} holds ${balance} but the lock is ${last.utxo.value}: ` +
            `nothing left to move, so the deficit already exists - use --keep-balance`
        );
      }
      const tx = await token.connect(holder).transfer(taskArgs.burnTo, last.utxo.value);
      await tx.wait();
      console.log(`  moved ${last.utxo.value} to ${taskArgs.burnTo}`);
    }

    const [imbalance] = await sar.getImbalances([taskArgs.account]);
    console.log(`  imbalance now ${imbalance}`);

    // signers[2] is the operator, which deploy-sar grants REBALANCE_ADMIN_ROLE.
    const tx = await sar.connect(signers[2]).rebalance(taskArgs.account, Number(taskArgs.utxoLimit));
    const receipt = await tx.wait();
    console.log(`  rebalance confirmed in ${receipt?.hash}`);

    const details = await sar.getUTXODetails(taskArgs.account, last.utxo.txId, last.utxo.vout);
    console.log(`  ${last.utxo.txId}:${last.utxo.vout} status ${details.status}`);
  });
