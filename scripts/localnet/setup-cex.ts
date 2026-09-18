import { task } from 'hardhat/config';
import * as fs from 'fs';
import * as path from 'path';
import { HDNodeWallet, Wallet } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { CexRegistry, OffchainAdapter, SmartAccountsRegistry } from '../../typechain-types';
import { addressable, cexHelpers, chainTimestamp } from './helpers';

/**
 * Sets up a CexRegistry perimeter: a DeFi account with a registered reporter and
 * a chosen number of sub-accounts. Keys are written to
 * localnet/cex-accounts.json, since the sub-account keys exist nowhere else.
 *
 * Usage:
 *   npx hardhat setup-cex --network localhost
 *   npx hardhat setup-cex --defi-account 0xabc... --subaccounts 3 --balance 100000000 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
const ACCOUNTS_FILE = 'localnet/cex-accounts.json';

// These accounts sign raw digests, which a JSON-RPC signer cannot do.
const HARDHAT_MNEMONIC = 'test test test test test test test test test test test junk';

// Past deploy-sar's role accounts (0-8), so nothing is shared.
const DEFAULT_DEFI_INDEX = 9;
const DEFAULT_REPORTER_INDEX = 10;

const FUND_AMOUNT = 10n ** 18n;

const PROXY_OPTS = {
  initializer: 'initialize',
  unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order']
};

type Addresses = Record<string, string | undefined>;

function readJson<T>(file: string, fallback: T): T {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as T) : fallback;
}

function writeJson(file: string, value: unknown) {
  const dir = path.dirname(file);
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  if (!fs.existsSync(dir)) {
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    fs.mkdirSync(dir, { recursive: true });
  }
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function fromMnemonic(index: number): HDNodeWallet {
  return HDNodeWallet.fromPhrase(HARDHAT_MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`);
}

/** A 0x key is used as-is, a bare number selects that mnemonic account. */
function resolveWallet(hre: HardhatRuntimeEnvironment, value: string | undefined, fallbackIndex: number): Wallet {
  const key = value === undefined ? fromMnemonic(fallbackIndex).privateKey : resolveKey(value, fallbackIndex);
  return new Wallet(key, hre.ethers.provider);
}

function resolveKey(value: string, fallbackIndex: number): string {
  if (value.startsWith('0x') && value.length === 66) {
    return value;
  }
  if (/^\d+$/.test(value)) {
    return fromMnemonic(Number(value)).privateKey;
  }
  if (value.startsWith('0x')) {
    throw new Error(
      `'${value}' looks like an address. This task needs to sign proofs as the account, ` +
        `so pass its private key or an account index of the default mnemonic (default ${fallbackIndex}).`
    );
  }
  throw new Error(`Cannot read '${value}' as a private key or an account index`);
}

async function fund(hre: HardhatRuntimeEnvironment, address: string) {
  if ((await hre.ethers.provider.getBalance(address)) >= FUND_AMOUNT / 2n) {
    return;
  }
  const [owner] = await hre.ethers.getSigners();
  const tx = await owner.sendTransaction({ to: address, value: FUND_AMOUNT });
  await tx.wait();
  console.log(`  funded ${address}`);
}

/**
 * Found rather than assumed, so an externally deployed registry still works.
 * Answers with undefined rather than rejecting, so the caller decides what a
 * missing role means where it can say what it was trying to do.
 */
async function findSignerWithRole(hre: HardhatRuntimeEnvironment, registry: CexRegistry, role: string) {
  for (const signer of await hre.ethers.getSigners()) {
    if (await registry.hasRole(role, signer.address)) {
      return signer;
    }
  }
  return undefined;
}

/** Deploys CexRegistry and its OffchainAdapter unless addresses.json has them. */
async function ensureRegistry(hre: HardhatRuntimeEnvironment, addresses: Addresses) {
  if (addresses.cexRegistry && addresses.offchainAdapter) {
    console.log(`Reusing CexRegistry at ${addresses.cexRegistry}`);
    return {
      cexRegistry: (await hre.ethers.getContractAt('CexRegistry', addresses.cexRegistry)) as CexRegistry,
      offchainAdapter: (await hre.ethers.getContractAt('OffchainAdapter', addresses.offchainAdapter)) as OffchainAdapter
    };
  }

  if (!addresses.smartAccountsRegistry) {
    throw new Error(`smartAccountsRegistry address not found in ${ADDRESSES_FILE}. Run deploy-sar first.`);
  }

  const signers = await hre.ethers.getSigners();
  const [owner] = signers;
  const operator = signers[2];
  const defiAdmin = signers[8];

  console.log('Deploying CexRegistry (proxy)...');
  const registryFactory = await hre.ethers.getContractFactory('CexRegistry');
  // Owner takes reporterSetter and reporterAdmin: no extra role accounts needed.
  const proxy = await hre.upgrades.deployProxy(
    registryFactory,
    [owner.address, 0n, operator.address, owner.address, owner.address],
    PROXY_OPTS as never
  );
  await proxy.waitForDeployment();
  const cexRegistry = registryFactory.attach(proxy.target) as CexRegistry;
  addresses.cexRegistry = await proxy.getAddress();
  console.log(`  CexRegistry: ${addresses.cexRegistry}`);

  console.log('Deploying OffchainAdapter...');
  const adapterFactory = await hre.ethers.getContractFactory('OffchainAdapter');
  const adapter = await adapterFactory.deploy(addresses.smartAccountsRegistry, 'cex', addresses.cexRegistry);
  await adapter.waitForDeployment();
  const offchainAdapter = adapter as OffchainAdapter;
  addresses.offchainAdapter = await adapter.getAddress();
  console.log(`  OffchainAdapter: ${addresses.offchainAdapter}`);

  const sar = (await hre.ethers.getContractAt(
    'SmartAccountsRegistry',
    addresses.smartAccountsRegistry
  )) as SmartAccountsRegistry;
  const tx = await sar.connect(defiAdmin).addDefiProtocol(addresses.offchainAdapter);
  await tx.wait();
  console.log('  registered as a DeFi protocol on the SAR');

  writeJson(ADDRESSES_FILE, addresses);
  console.log(`  addresses updated in ${ADDRESSES_FILE}`);

  return { cexRegistry, offchainAdapter };
}

task('setup-cex', 'Sets up a CexRegistry DeFi account with a reporter and sub-accounts')
  .addOptionalParam('defiAccount', 'DeFi account private key, or an account index of the default mnemonic')
  .addOptionalParam('reporter', 'Reporter private key, or an account index of the default mnemonic')
  .addOptionalParam('subaccounts', 'How many sub-accounts to add to the perimeter', '1')
  .addOptionalParam('balance', 'Report this balance once the perimeter is set up')
  .setAction(async (taskArgs, hre) => {
    const subaccountCount = Number(taskArgs.subaccounts);
    if (!Number.isInteger(subaccountCount) || subaccountCount < 0) {
      throw new Error(`--subaccounts must be a non-negative integer, got '${taskArgs.subaccounts}'`);
    }

    const { signRegisterCexAccountProof, signRegisterCexReporterProof } = await cexHelpers();

    const addresses = readJson<Addresses>(ADDRESSES_FILE, {});
    const { cexRegistry } = await ensureRegistry(hre, addresses);
    const registry = addressable(await cexRegistry.getAddress());

    const defiAccount = resolveWallet(hre, taskArgs.defiAccount, DEFAULT_DEFI_INDEX);
    const reporter = resolveWallet(hre, taskArgs.reporter, DEFAULT_REPORTER_INDEX);
    console.log(`\n=== Accounts ===`);
    console.log(`DeFi account: ${defiAccount.address}`);
    console.log(`Reporter:     ${reporter.address}`);

    // The DeFi account sends addAccountToPerimeter itself, so it needs gas.
    await fund(hre, defiAccount.address);

    // Registering the reporter is what makes the address a known DeFi account,
    // so it precedes anything touching the perimeter.
    const reporterSetter = await findSignerWithRole(hre, cexRegistry, await cexRegistry.REPORTER_SETTER_ROLE());
    if (!reporterSetter) {
      throw new Error("None of the node's accounts holds REPORTER_SETTER_ROLE on this CexRegistry");
    }
    console.log(`\nRegistering reporter (sent by ${reporterSetter.address})...`);
    const reporterTs = (await chainTimestamp(hre)) - 1;
    const reporterProof = await signRegisterCexReporterProof(registry, defiAccount, reporter.address, reporterTs);
    let tx = await cexRegistry
      .connect(reporterSetter)
      .registerReporter(defiAccount.address, reporter.address, reporterTs, reporterProof);
    await tx.wait();
    console.log('  reporter registered');

    // Each proof is signed by the joining sub-account, so each is a fresh key.
    const subAccounts: { address: string; privateKey: string }[] = [];
    if (subaccountCount > 0) {
      console.log(`\nAdding ${subaccountCount} sub-account(s)...`);
    }
    for (let i = 0; i < subaccountCount; i++) {
      const sub = Wallet.createRandom();
      const ts = (await chainTimestamp(hre)) - 1;
      const proof = await signRegisterCexAccountProof(registry, sub, defiAccount.address, ts);
      tx = await cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, sub.address, ts, proof);
      await tx.wait();
      subAccounts.push({ address: sub.address, privateKey: sub.privateKey });
      console.log(`  ${i + 1}. ${sub.address}`);
    }

    if (taskArgs.balance !== undefined) {
      const amount = BigInt(taskArgs.balance);
      const { reportBalance } = await import('./cex-balance');
      await reportBalance(hre, cexRegistry, defiAccount.address, reporter, amount);
    }

    const accounts = readJson<Record<string, unknown>>(ACCOUNTS_FILE, {});
    accounts[defiAccount.address] = {
      defiAccount: { address: defiAccount.address, privateKey: defiAccount.privateKey },
      reporter: { address: reporter.address, privateKey: reporter.privateKey },
      cexRegistry: addresses.cexRegistry,
      subAccounts
    };
    writeJson(ACCOUNTS_FILE, accounts);

    console.log(`\n=== Summary ===`);
    console.log(`CexRegistry:      ${addresses.cexRegistry}`);
    console.log(`OffchainAdapter:  ${addresses.offchainAdapter}`);
    console.log(`DeFi account:     ${defiAccount.address}`);
    console.log(`Sub-accounts:     ${await cexRegistry.subAccountsNumber(defiAccount.address)}`);
    console.log(`\nKeys written to ${ACCOUNTS_FILE}`);
    console.log(
      `Read the balance with: npx hardhat cex-balance --defi-account ${defiAccount.address} --network localhost`
    );
  });
