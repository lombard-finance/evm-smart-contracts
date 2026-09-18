import { task } from 'hardhat/config';
import * as fs from 'fs';
import { Wallet } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { CexRegistry, SmartAccountsRegistry } from '../../typechain-types';
import { addressable, cexHelpers, chainTimestamp } from './helpers';

/**
 * cex-balance reads the registry and SAR state; cex-report-balance submits a
 * reporter-signed report. Both take the reporter key from
 * localnet/cex-accounts.json.
 *
 * Usage:
 *   npx hardhat cex-balance --network localhost
 *   npx hardhat cex-report-balance --defi-account 0xabc... --amount 100000000 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
const ACCOUNTS_FILE = 'localnet/cex-accounts.json';

interface StoredAccount {
  defiAccount: { address: string; privateKey: string };
  reporter: { address: string; privateKey: string };
  cexRegistry?: string;
  subAccounts: { address: string; privateKey: string }[];
}

function readJson<T>(file: string): T {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(file)) {
    throw new Error(`${file} not found. Run setup-cex first.`);
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

/** With no address given and one account on file, that one is used. */
function storedAccount(defiAddress: string | undefined): StoredAccount {
  const accounts = readJson<Record<string, StoredAccount>>(ACCOUNTS_FILE);
  const keys = Object.keys(accounts);
  if (defiAddress === undefined) {
    if (keys.length !== 1) {
      throw new Error(
        `${ACCOUNTS_FILE} holds ${keys.length} DeFi accounts, so --defi-account is required. ` +
          `Known: ${keys.join(', ')}`
      );
    }
    return accounts[keys[0]];
  }
  const match = keys.find(key => key.toLowerCase() === defiAddress.toLowerCase());
  if (!match) {
    throw new Error(`${defiAddress} is not in ${ACCOUNTS_FILE}. Known: ${keys.join(', ')}`);
  }
  return accounts[match];
}

async function attachRegistry(hre: HardhatRuntimeEnvironment, preferred?: string): Promise<CexRegistry> {
  const address = preferred ?? readJson<Record<string, string>>(ADDRESSES_FILE).cexRegistry;
  if (!address) {
    throw new Error(`cexRegistry address not found in ${ADDRESSES_FILE}. Run setup-cex first.`);
  }
  return (await hre.ethers.getContractAt('CexRegistry', address)) as CexRegistry;
}

/**
 * The proof binds the amount and timestamp but anyone may deliver it, so the
 * node's first account sends it. Exported for setup-cex --balance.
 */
export async function reportBalance(
  hre: HardhatRuntimeEnvironment,
  cexRegistry: CexRegistry,
  defiAddress: string,
  reporter: Wallet,
  amount: bigint
) {
  const { signRegisterCexBalanceProof } = await cexHelpers();
  const registry = addressable(await cexRegistry.getAddress());
  const timestamp = (await chainTimestamp(hre)) - 1;
  const proof = await signRegisterCexBalanceProof(registry, reporter, defiAddress, timestamp, amount);

  const [sender] = await hre.ethers.getSigners();
  console.log(`\nReporting balance ${amount} for ${defiAddress}...`);
  const tx = await cexRegistry.connect(sender).updateBalance(defiAddress, amount, timestamp, proof);
  const receipt = await tx.wait();
  console.log(`  reported at ${timestamp}, tx ${receipt?.hash}`);
}

task('cex-report-balance', 'Submits a reporter-signed balance report to the CexRegistry')
  .addOptionalParam('defiAccount', 'DeFi account address (defaults to the only one on file)')
  .addParam('amount', 'Balance to report, in satoshi')
  .setAction(async (taskArgs, hre) => {
    const stored = storedAccount(taskArgs.defiAccount);
    const cexRegistry = await attachRegistry(hre, stored.cexRegistry);
    const reporter = new Wallet(stored.reporter.privateKey, hre.ethers.provider);

    await reportBalance(hre, cexRegistry, stored.defiAccount.address, reporter, BigInt(taskArgs.amount));
    await printBalance(hre, cexRegistry, stored.defiAccount.address);
  });

/** Prints what the registry and the SAR say about one DeFi account. */
async function printBalance(hre: HardhatRuntimeEnvironment, cexRegistry: CexRegistry, defiAddress: string) {
  const now = await chainTimestamp(hre);
  const report = await cexRegistry.balanceStatus(defiAddress);
  const config = await cexRegistry.reporterConfig(defiAddress);

  console.log(`\n=== ${defiAddress} ===`);
  console.log(`Chain time:          ${now}`);
  console.log(`Reporter:            ${config.reporter}`);
  console.log(`Validity timeframe:  ${config.reportValidityTimeframe}s`);
  console.log(`Reported balance:    ${report.reportedBalance}`);
  console.log(`Reported at:         ${report.reportedTimestamp}`);
  // validUntil == 0 after a report means invalidated (losing a sub-account does
  // that), which reads as unknown rather than stale and blocks rebalancing.
  const validity =
    report.reportedTimestamp === 0n
      ? 'never reported'
      : report.validUntil === 0n
        ? 'invalidated'
        : now > Number(report.validUntil)
          ? `expired ${now - Number(report.validUntil)}s ago`
          : `valid for another ${Number(report.validUntil) - now}s`;
  console.log(`Valid until:         ${report.validUntil} (${validity})`);
  console.log(`Next update due:     ${report.expectedUpdateTimestamp}`);

  const count = await cexRegistry.subAccountsNumber(defiAddress);
  console.log(`Sub-accounts:        ${count}`);
  if (count > 0n) {
    for (const sub of await cexRegistry.subAccounts(defiAddress, 0, count)) {
      console.log(`  ${sub}`);
    }
  }

  // A revert here is the state the oracle would see, not a failure of the task.
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8')) as Record<string, string>;
  if (addresses.smartAccountsRegistry) {
    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;
    try {
      console.log(`SAR currentBalance:  ${await sar.currentBalance(defiAddress)}`);
    } catch (e) {
      const reason = e instanceof Error ? e.message.split('\n')[0] : String(e);
      console.log(`SAR currentBalance:  unavailable (${reason})`);
    }
  }
}

task('cex-balance', 'Reports the CexRegistry and SAR balance state of a DeFi account')
  .addOptionalParam('defiAccount', 'DeFi account address (defaults to the only one on file)')
  .setAction(async (taskArgs, hre) => {
    const stored = storedAccount(taskArgs.defiAccount);
    const cexRegistry = await attachRegistry(hre, stored.cexRegistry);
    await printBalance(hre, cexRegistry, stored.defiAccount.address);
  });
