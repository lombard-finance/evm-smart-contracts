import { task } from 'hardhat/config';
import * as fs from 'fs';
import { CexRegistry, NativeLBTC } from '../../typechain-types';

/**
 * Mints NativeLBTC to every sub-account in a perimeter, so each one carries a
 * known excess over its expected balance. The SAR reports that excess as a
 * negative imbalance, which is what the oracle's verify-balance sums.
 *
 * Amounts are i*step by default rather than uniform: a total that only a
 * correct fold produces, so a skipped, repeated or misordered page changes it.
 *
 * Usage:
 *   npx hardhat fund-subaccounts --defi-account 0x... --network localhost
 *   npx hardhat fund-subaccounts --defi-account 0x... --step 1000 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';

task('fund-subaccounts', 'Mints NativeLBTC to each sub-account of a perimeter')
  .addParam('defiAccount', 'DeFi account whose perimeter gets funded')
  .addOptionalParam('step', 'Amount for member i is i*step, in satoshi', '1')
  .addOptionalParam('uniform', 'Mint this amount to every member instead')
  .addOptionalParam('members', 'Fund only the first N members, leaving the rest at zero')
  .setAction(async (taskArgs, hre) => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));
    const registry = (await hre.ethers.getContractAt('CexRegistry', addresses.cexRegistry)) as CexRegistry;
    const token = (await hre.ethers.getContractAt('NativeLBTC', addresses.nativeLBTC)) as NativeLBTC;

    const count = await registry.subAccountsNumber(taskArgs.defiAccount);
    if (count === 0n) {
      throw new Error(`${taskArgs.defiAccount} has no sub-accounts`);
    }
    let subs = [...(await registry.subAccounts(taskArgs.defiAccount, 0, count))];
    if (taskArgs.members !== undefined) {
      subs = subs.slice(0, Number(taskArgs.members));
    }

    const amounts = subs.map((_, i) =>
      taskArgs.uniform !== undefined ? BigInt(taskArgs.uniform) : BigInt(i + 1) * BigInt(taskArgs.step)
    );
    const total = amounts.reduce((a, b) => a + b, 0n);

    // signers[5] is the minter deploy-sar granted MINTER_ROLE to.
    const minter = (await hre.ethers.getSigners())[5];
    console.log(`Minting to ${subs.length} sub-accounts as ${minter.address}...`);
    const tx = await token.connect(minter).batchMint(subs, amounts);
    await tx.wait();

    console.log(`  total minted: ${total}`);
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    fs.writeFileSync(
      `localnet/funded-${taskArgs.defiAccount}.json`,
      JSON.stringify(
        {
          defiAccount: taskArgs.defiAccount,
          count: subs.length,
          total: total.toString(),
          amounts: amounts.map(String)
        },
        null,
        2
      )
    );
    console.log(`  expected verify-balance total: ${total}`);
    return total.toString();
  });
