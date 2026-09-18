import { task } from 'hardhat/config';
import type { DeployProxyOptions } from '@openzeppelin/hardhat-upgrades/dist/utils/options';
import { BaseContract, ContractTransactionResponse, HDNodeWallet, keccak256, solidityPacked } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import {
  CexRegistry,
  Consortium,
  Mailbox,
  NativeLBTC,
  OffchainAdapter,
  ProxyFactory,
  SarConfig,
  SmartAccountsRegistry
} from '../../typechain-types';
import { getProxySalt } from '../helpers';
import { chainTimestamp } from './helpers';
import { getContractFactoryWithLibraries, LinkedLibraries } from '../helpers/linkedLibraries';
import { Addressable, deployContract, Signer, signRegisterCexReporterProof } from '../../test/helpers';
import { time } from '@nomicfoundation/hardhat-toolbox/network-helpers';

/**
 * Local Hardhat deployment task for SmartAccountsRegistry and dependencies.
 * This script is a part of Localnet environment preparation suite for e2e testing.
 * Mirrors the deployment done in test/bsa/SmartAccountsRegistry.ts.
 *
 * Usage:
 *   npx hardhat deploy-sar --network localhost
 */

const LEDGER_CHAIN_ID = '0x0324069f98b643cca26a28699129fe5b82b9b8c87caddc1b4eabe3916eb86902'; // localnet-1
const LEDGER_MAILBOX = '0x000000000000000000000000cc0bbbee7c9dd4f3f30e01c7f1fcbeb839f30c47';

const UNLIMITED_MINTER_CONFIG = {
  limit: (1n << 96n) - 1n,
  window: 1n
};

// Signs arbiter version records. Must equal the consortium address the oracle is
// compiled with, since both sides recover the same signature. Hardhat account 0.
const ARBITER_VERSION_APPROVER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

// ProxyFactory deploys via CREATE3, so a proxy's address depends only on
// (factory, salt) — not on the implementation, its args or the deploy order.
// The factory is the owner's first transaction, which pins it too, so these
// addresses are permanent and computable offline. The arbitration oracle
// compiles them in; see its deployments.json 'localnet' entry.
const SALT_NETWORK = 'localnet';

const EXPECTED_ADDRESSES: Record<string, string> = {
  SarConfig: '0x7c9C02A130Ce3CcAAF922Ee2679E959e75B31dAe',
  SmartAccountsRegistry: '0x2b557bFAAB1dA6A2519f0359693F3Be87B725280',
  CexRegistry: '0x36d03476cc56Ec7A5D1D71a2Da2c4c0dAC34Ca9f'
};

// The oracle fetches this during init-ethereum, keyed by keccak256(pcr0), and
// refuses to start without it. Debug-mode enclaves report all-zero PCRs.
const ARBITER_PCR0 = '0x' + '00'.repeat(48);
const ARBITER_SEMVER = { major: 0, minor: 1, patch: 0 };
const ARBITER_VERSION_VALIDITY_S = 180 * 24 * 3600;

// Initial fee record of SarConfig
// An account is only rebalanceable once it is short by more than this.
const REBALANCE_THRESHOLD = 100n;

const INITIAL_FEE = 1000;
const INITIAL_ANCHOR_VALUE = 330;
const INITIAL_FEE_NONCE = 1;

const PROXY_OPTS: DeployProxyOptions = {
  initializer: 'initialize',
  unsafeAllow: [
    'constructor',
    'external-library-linking',
    'missing-initializer',
    'missing-initializer-call',
    'incorrect-initializer-order'
  ]
};

// Role accounts derived from Hardhat default mnemonic
interface Accounts {
  owner: HardhatEthersSigner;
  treasury: HardhatEthersSigner;
  operator: HardhatEthersSigner;
  pauser: HardhatEthersSigner;
  signer: HardhatEthersSigner;
  minter: HardhatEthersSigner;
  claimer: HardhatEthersSigner;
  rebalancer: HardhatEthersSigner;
  defiAdmin: HardhatEthersSigner;
}

// Deployed addresses
interface DeployedAddresses {
  consortium?: string;
  nativeLBTC?: string;
  mailbox?: string;
  bsaAssets?: string;
  sarConfig?: string;
  smartAccountsRegistry?: string;
  defiAdapterMock?: string;
  cexRegistry?: string;
  offchainAdapter?: string;
  proxyFactory?: string;
  ledgerChainId?: string;
  ledgerMailbox?: string;
}

// Missing linked libraries are deployed on the fly.
async function deployProxy<T extends BaseContract>(
  contractName: string,
  args: unknown[],
  hre: HardhatRuntimeEnvironment,
  libraries: LinkedLibraries = {}
): Promise<T & Addressable> {
  console.log(`Deploying ${contractName} (proxy)...`);
  const { factory } = await getContractFactoryWithLibraries(hre, contractName, libraries);
  const contract = await hre.upgrades.deployProxy(factory, args, PROXY_OPTS);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${contractName}: ${address}`);
  return factory.attach(contract.target) as T & Addressable;
}

// Must be the owner's first transaction, or the factory lands elsewhere and
// every address derived from it moves.
async function deployProxyFactory(hre: HardhatRuntimeEnvironment, owner: HardhatEthersSigner): Promise<ProxyFactory> {
  const nonce = await hre.ethers.provider.getTransactionCount(owner.address);
  if (nonce !== 0) {
    throw new Error(
      `${owner.address} is at nonce ${nonce}; the ProxyFactory must be its first transaction. ` +
        `Restart the node for a clean chain.`
    );
  }

  console.log('Deploying ProxyFactory...');
  const factory = await (
    await hre.ethers.getContractFactory('ProxyFactory', owner)
  ).deploy(owner.address, owner.address);
  await factory.waitForDeployment();
  console.log(`  ProxyFactory: ${await factory.getAddress()}`);
  return factory as unknown as ProxyFactory;
}

// The proxy address comes from the salt rather than the deployer's nonce.
async function deployProxyCreate3<T extends BaseContract>(
  contractName: string,
  args: unknown[],
  proxyFactory: ProxyFactory,
  admin: HardhatEthersSigner,
  hre: HardhatRuntimeEnvironment,
  libraries: LinkedLibraries = {}
): Promise<T & Addressable> {
  console.log(`Deploying ${contractName} (CREATE3 proxy)...`);
  const { factory: implFactory } = await getContractFactoryWithLibraries(hre, contractName, libraries);
  const impl = await implFactory.deploy();
  await impl.waitForDeployment();

  const salt = getProxySalt(hre.ethers, SALT_NETWORK, contractName);
  const data = impl.interface.encodeFunctionData('initialize', args);
  const tx = await proxyFactory
    .connect(admin)
    .createTransparentProxy(await impl.getAddress(), admin.address, data, salt);
  await tx.wait();

  const address = await proxyFactory.getDeployed(salt);
  const expected = EXPECTED_ADDRESSES[contractName];
  if (expected && address !== expected) {
    throw new Error(
      `${contractName} landed at ${address} but ${expected} is pinned. The factory address or ` +
        `the salt changed; update EXPECTED_ADDRESSES here and deployments.json in the oracle.`
    );
  }
  console.log(`  ${contractName}: ${address}`);
  return implFactory.attach(address) as T & Addressable;
}

// major(2 BE) || minor(2 BE) || patch(2 BE) || prerelease(4) || build(4) || 18 zeros.
function packSemver({ major, minor, patch }: typeof ARBITER_SEMVER): string {
  const bytes = new Uint8Array(32);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, major);
  view.setUint16(2, minor);
  view.setUint16(4, patch);
  return '0x' + Buffer.from(bytes).toString('hex');
}

// Account 0's key, taken from hardhat's own accounts config rather than a
// hardcoded mnemonic. Needed because the record is signed over a raw digest,
// which a JSON-RPC signer cannot do.
function ownerWallet(hre: HardhatRuntimeEnvironment): HDNodeWallet {
  const accounts = hre.config.networks.hardhat.accounts;
  if (Array.isArray(accounts) || !('mnemonic' in accounts)) {
    throw new Error('hardhat network is not configured with an HD mnemonic');
  }
  const wallet = HDNodeWallet.fromPhrase(accounts.mnemonic, undefined, "m/44'/60'/0'/0/0");
  if (wallet.address !== ARBITER_VERSION_APPROVER) {
    throw new Error(`Derived ${wallet.address}, expected approver ${ARBITER_VERSION_APPROVER}`);
  }
  return wallet;
}

// setArbiterVersion is permissionless: the signature authorises it, recovered
// from a raw digest with no EIP-191 prefix, and the oracle recovers the same one.
async function setArbiterVersion(
  sarConfig: SarConfig,
  owner: HardhatEthersSigner,
  now: number,
  hre: HardhatRuntimeEnvironment
) {
  const semver = packSemver(ARBITER_SEMVER);
  const expiration = now + ARBITER_VERSION_VALIDITY_S;
  const digest = keccak256(solidityPacked(['bytes32', 'uint256', 'bytes'], [semver, expiration, ARBITER_PCR0]));

  console.log('Registering arbiter version...');
  const tx = await sarConfig.connect(owner).setArbiterVersion({
    semver,
    pcr0: ARBITER_PCR0,
    expiration,
    signature: ownerWallet(hre).signingKey.sign(digest).serialized
  });
  await tx.wait();

  const stored = await sarConfig.getArbiterVersion(ARBITER_PCR0);
  if (stored.expiration !== BigInt(expiration)) {
    throw new Error(`Arbiter version did not store: expiration reads ${stored.expiration}`);
  }
  const { major, minor, patch } = ARBITER_SEMVER;
  console.log(`  v${major}.${minor}.${patch}, pcr0 all-zero, expires ${expiration}`);
}

// Helper to deploy regular (non-proxy) contracts
async function deploy<T extends BaseContract>(
  contractName: string,
  args: unknown[],
  hre: HardhatRuntimeEnvironment
): Promise<T & Addressable> {
  console.log(`Deploying ${contractName}...`);
  const factory = await hre.ethers.getContractFactory(contractName);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${contractName}: ${address}`);
  return contract as T & Addressable;
}

task('deploy-sar', 'Deploys SmartAccountsRegistry and dependencies to local Hardhat network').setAction(
  async (taskArgs, hre) => {
    let tx: ContractTransactionResponse;

    // Derive role accounts from Hardhat default mnemonic
    const signers = await hre.ethers.getSigners();
    const accounts: Accounts = {
      owner: signers[0],
      treasury: signers[1],
      operator: signers[2],
      pauser: signers[3],
      signer: signers[4],
      minter: signers[5],
      claimer: signers[6],
      rebalancer: signers[7],
      defiAdmin: signers[8]
    };

    console.log('\n=== Role Accounts ===');
    console.log(`Owner:      ${accounts.owner.address}`);
    console.log(`Treasury:   ${accounts.treasury.address}`);
    console.log(`Operator:   ${accounts.operator.address}`);
    console.log(`Pauser:     ${accounts.pauser.address}`);
    console.log(`Signer:     ${accounts.signer.address}`);
    console.log(`Minter:     ${accounts.minter.address}`);
    console.log(`Claimer:    ${accounts.claimer.address}`);
    console.log(`DeFi admin: ${accounts.defiAdmin.address}`);

    // Published so other localnet tasks build GMP payloads for the path this
    // deployment actually enabled, rather than a second copy of the constants.
    const addresses: DeployedAddresses = {
      ledgerChainId: LEDGER_CHAIN_ID,
      ledgerMailbox: LEDGER_MAILBOX
    };

    console.log('\n=== Deploying Contracts ===\n');

    const proxyFactory = await deployProxyFactory(hre, accounts.owner);
    addresses.proxyFactory = await proxyFactory.getAddress();

    // 1. Consortium (initial validator set is applied by the `set-initial-valset` task)
    const consortium = await deployProxy<Consortium>('Consortium', [accounts.owner.address], hre);
    addresses.consortium = await consortium.getAddress();

    // 2. NativeLBTC
    const nativeLBTC = await deployProxy<NativeLBTC>(
      'NativeLBTC',
      [addresses.consortium, accounts.treasury.address, 'Native LBTC', 'BTCb', accounts.owner.address, 0n],
      hre
    );
    addresses.nativeLBTC = await nativeLBTC.getAddress();

    // NativeLBTC role setup
    console.log('Setting up NativeLBTC roles...');
    tx = await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.MANAGER_ROLE(), accounts.owner.address);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.MINTER_ROLE(), accounts.minter.address);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.CLAIMER_ROLE(), accounts.claimer.address);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.PAUSER_ROLE(), accounts.pauser.address);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).setMinterLimit(accounts.minter.address, UNLIMITED_MINTER_CONFIG);
    await tx.wait();
    console.log('  NativeLBTC roles configured');

    // 3. Mailbox
    const mailbox = await deployProxy<Mailbox>('Mailbox', [accounts.owner.address, addresses.consortium, 0n, 0n], hre);
    addresses.mailbox = await mailbox.getAddress();

    // Mailbox role setup
    console.log('Setting up Mailbox roles...');
    tx = await mailbox.connect(accounts.owner).grantRole(await mailbox.TREASURER_ROLE(), accounts.treasury.address);
    await tx.wait();
    tx = await mailbox.connect(accounts.owner).grantRole(await mailbox.PAUSER_ROLE(), accounts.pauser.address);
    await tx.wait();
    tx = await mailbox.connect(accounts.owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);
    await tx.wait();
    console.log('  Mailbox roles configured');

    // 4. Stake&Bake defi protocol mock
    const defiAdapterMock = await deploy('BsaDepositAdapterMock', [addresses.nativeLBTC, 'DefiAdapterMock'], hre);
    addresses.defiAdapterMock = await defiAdapterMock.getAddress();

    // 5. BsaAssets library
    const bsaAssetsLib = await deploy('BsaAssets', [], hre);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
    addresses.bsaAssets = bsaAssetLibAddress;

    // 6. SAR config (owner acts as the approver)
    if (accounts.owner.address !== ARBITER_VERSION_APPROVER) {
      throw new Error(
        `Approver must be ${ARBITER_VERSION_APPROVER} but owner is ${accounts.owner.address}; ` +
          `the node is not on the default mnemonic, or the role accounts were reordered.`
      );
    }
    const sarConfig = await deployProxyCreate3<SarConfig>(
      'SarConfig',
      [accounts.owner.address, 0n, ARBITER_VERSION_APPROVER],
      proxyFactory,
      accounts.owner,
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    addresses.sarConfig = await sarConfig.getAddress();

    // 7. SAR
    const smartAccountsRegistry = await deployProxyCreate3<SmartAccountsRegistry>(
      'SmartAccountsRegistry',
      [
        accounts.owner.address,
        0n,
        addresses.mailbox,
        addresses.nativeLBTC,
        LEDGER_CHAIN_ID,
        addresses.sarConfig,
        accounts.treasury.address
      ],
      proxyFactory,
      accounts.owner,
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    const sarAddress = await smartAccountsRegistry.getAddress();
    addresses.smartAccountsRegistry = sarAddress;

    // SmartAccountsRegistry setup
    console.log('Setting up SmartAccountsRegistry...');
    // The initializer no longer takes it, so the deployment keeps setting the
    // same threshold rather than leaving the registry at zero.
    tx = await smartAccountsRegistry.connect(accounts.owner).changeRebalanceThreshold(REBALANCE_THRESHOLD);
    await tx.wait();
    tx = await mailbox.connect(accounts.owner).setSenderConfig(sarAddress, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.MINTER_ROLE(), sarAddress);
    await tx.wait();
    tx = await nativeLBTC.connect(accounts.owner).setMinterLimit(sarAddress, UNLIMITED_MINTER_CONFIG);
    await tx.wait();

    tx = await smartAccountsRegistry
      .connect(accounts.owner)
      .grantRole(await smartAccountsRegistry.OPERATOR_ROLE(), accounts.operator.address);
    await tx.wait();
    tx = await smartAccountsRegistry
      .connect(accounts.owner)
      .grantRole(await smartAccountsRegistry.DEFI_ADMIN_ROLE(), accounts.defiAdmin.address);
    await tx.wait();
    tx = await smartAccountsRegistry
      .connect(accounts.owner)
      .grantRole(await smartAccountsRegistry.REBALANCE_ADMIN_ROLE(), accounts.operator.address);
    await tx.wait();
    tx = await smartAccountsRegistry
      .connect(accounts.owner)
      .grantRole(await smartAccountsRegistry.TREASURER_ROLE(), accounts.treasury.address);
    await tx.wait();

    // Operator manages the fee history after the initial fee is set by the owner
    tx = await sarConfig
      .connect(accounts.owner)
      .grantRole(await sarConfig.FEE_MANAGER_ROLE(), accounts.operator.address);
    await tx.wait();

    const timestamp = Math.round(Date.now() / 1000) - 86400;
    tx = await sarConfig
      .connect(accounts.owner)
      .setInitialFee(timestamp, INITIAL_FEE, INITIAL_ANCHOR_VALUE, INITIAL_FEE_NONCE);
    await tx.wait();

    tx = await smartAccountsRegistry.connect(accounts.defiAdmin).addDefiProtocol(addresses.defiAdapterMock);
    await tx.wait();

    await setArbiterVersion(sarConfig, accounts.owner, await chainTimestamp(hre), hre);

    // Deploy CexRegistry and OffchainAdapter
    const cexRegistry = await deployProxyCreate3<CexRegistry>(
      'CexRegistry',
      [accounts.owner.address, 0n, accounts.operator.address, accounts.owner.address, accounts.owner.address],
      proxyFactory,
      accounts.owner,
      hre
    );
    addresses.cexRegistry = await cexRegistry.getAddress();

    const offchainAdapter = await deploy<OffchainAdapter>(
      'OffchainAdapter',
      [addresses.smartAccountsRegistry, 'test', addresses.cexRegistry],
      hre
    );
    addresses.offchainAdapter = await offchainAdapter.getAddress();
    tx = await smartAccountsRegistry.connect(accounts.defiAdmin).addDefiProtocol(addresses.offchainAdapter);
    await tx.wait();

    console.log('  SmartAccountsRegistry configured');

    // Summary
    console.log('\n=== Deployed Addresses ===');
    console.log(JSON.stringify(addresses, null, 2));

    // Save to file
    const fs = await import('fs');
    const path = await import('path');
    const deploymentsDir = path.join(process.cwd(), 'localnet');
    if (!fs.existsSync(deploymentsDir)) {
      fs.mkdirSync(deploymentsDir, { recursive: true });
    }
    fs.writeFileSync(path.join(deploymentsDir, 'addresses.json'), JSON.stringify(addresses, null, 2));
    console.log('\nAddresses saved to localnet/addresses.json');

    return addresses;
  }
);
