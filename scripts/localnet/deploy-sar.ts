import { task } from 'hardhat/config';
import type { DeployProxyOptions } from '@openzeppelin/hardhat-upgrades/dist/utils/options';
import { BaseContract, ContractTransactionResponse } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { Consortium, Mailbox, NativeLBTC, SarConfig, SmartAccountsRegistry } from '../../typechain-types';
import { getContractFactoryWithLibraries, LinkedLibraries } from '../helpers/linkedLibraries';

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

// Initial fee record of SarConfig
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
}

// Helper to deploy upgradeable proxy contracts. Libraries the contract links
// are taken from `libraries` and any missing one is deployed on the fly.
async function deployProxy<T extends BaseContract>(
  contractName: string,
  args: any[],
  hre: HardhatRuntimeEnvironment,
  libraries: LinkedLibraries = {}
): Promise<T> {
  console.log(`Deploying ${contractName} (proxy)...`);
  const { factory } = await getContractFactoryWithLibraries(hre, contractName, libraries);
  const contract = await hre.upgrades.deployProxy(factory, args, PROXY_OPTS);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${contractName}: ${address}`);
  return factory.attach(contract.target) as T;
}

// Helper to deploy regular (non-proxy) contracts
async function deploy<T extends BaseContract>(
  contractName: string,
  args: any[],
  hre: HardhatRuntimeEnvironment
): Promise<T> {
  console.log(`Deploying ${contractName}...`);
  const factory = await hre.ethers.getContractFactory(contractName);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${contractName}: ${address}`);
  return contract as T;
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
    console.log(`Rebalancer: ${accounts.rebalancer.address}`);
    console.log(`DeFi admin: ${accounts.defiAdmin.address}`);

    const addresses: DeployedAddresses = {};

    console.log('\n=== Deploying Contracts ===\n');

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

    // 6. SAR config (operator acts as the approver)
    const sarConfig = await deployProxy<SarConfig>(
      'SarConfig',
      [accounts.owner.address, 0n, accounts.operator.address],
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    addresses.sarConfig = await sarConfig.getAddress();

    // 7. SAR
    const smartAccountsRegistry = await deployProxy<SmartAccountsRegistry>(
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
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    const sarAddress = await smartAccountsRegistry.getAddress();
    addresses.smartAccountsRegistry = sarAddress;

    // SmartAccountsRegistry setup
    console.log('Setting up SmartAccountsRegistry...');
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
      .grantRole(await smartAccountsRegistry.REBALANCE_ADMIN_ROLE(), accounts.rebalancer.address);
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
