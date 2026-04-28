import { task } from 'hardhat/config';
import { BaseContract, ContractTransactionResponse } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { Consortium, Mailbox, NativeLBTC, SarConfig, SmartAccountsRegistry } from '../../typechain-types';

/**
 * Local Hardhat deployment task for SmartAccountsRegistry and dependencies.
 * This script is a part of Localnet environment preparation suite for e2e testing.
 *
 * Usage:
 *   npx hardhat deploy-sar --network localhost
 */

const LEDGER_CHAIN_ID = '0x0324069f98b643cca26a28699129fe5b82b9b8c87caddc1b4eabe3916eb86902'; // localnet-1
const LEDGER_MAILBOX = '0x000000000000000000000000cc0bbbee7c9dd4f3f30e01c7f1fcbeb839f30c47';

// Role accounts derived from Hardhat default mnemonic
interface Accounts {
  owner: HardhatEthersSigner;
  treasury: HardhatEthersSigner;
  operator: HardhatEthersSigner;
  pauser: HardhatEthersSigner;
  signer: HardhatEthersSigner;
}

// Deployed addresses
interface DeployedAddresses {
  consortium?: string;
  nativeLBTC?: string;
  mailbox?: string;
  simpleRebalanceStrategy?: string;
  sarConfig?: string;
  smartAccountsRegistry?: string;
  defiAdapterMock?: string;
}

// Helper to deploy upgradeable proxy contracts
async function deployProxy<T extends BaseContract>(
  contractName: string,
  args: any[],
  hre: HardhatRuntimeEnvironment
): Promise<T> {
  console.log(`Deploying ${contractName} (proxy)...`);
  const factory = await hre.ethers.getContractFactory(contractName);
  const contract = await hre.upgrades.deployProxy(factory, args);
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

// Helper to deploy upgradeable proxy with linked external libraries
async function deployProxyWithExternalLibs<T extends BaseContract>(
  contractName: string,
  args: any[],
  hre: HardhatRuntimeEnvironment,
  libraries: { [libraryName: string]: string }
): Promise<T> {
  console.log(`Deploying ${contractName} (proxy with external libs)...`);
  const factory = await hre.ethers.getContractFactory(contractName, { libraries });
  const contract = await hre.upgrades.deployProxy(factory, args);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${contractName}: ${address}`);
  return factory.attach(contract.target) as T;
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
      signer: signers[4]
    };

    console.log('\n=== Role Accounts ===');
    console.log(`Owner:    ${accounts.owner.address}`);
    console.log(`Treasury: ${accounts.treasury.address}`);
    console.log(`Operator:   ${accounts.operator.address}`);
    console.log(`Pauser:   ${accounts.pauser.address}`);
    console.log(`Signer:   ${accounts.signer.address}`);

    const addresses: DeployedAddresses = {};

    console.log('\n=== Deploying Contracts ===\n');

    // 1. Consortium
    const consortium = await deployProxy<Consortium>('Consortium', [accounts.owner.address], hre);
    addresses.consortium = await consortium.getAddress();

    // 2. NativeLBTC
    const nativeLBTC = await deployProxy<NativeLBTC>(
      'NativeLBTC',
      [addresses.consortium, accounts.treasury.address, 'Native LBTC', 'BTCb', accounts.owner.address, 0n],
      hre
    );
    addresses.nativeLBTC = await nativeLBTC.getAddress();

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

    // 4. SimpleRebalanceStrategy (non-proxy)
    const simpleRebalanceStrategy = await deploy('FifoRebalanceStrategy', [], hre);
    addresses.simpleRebalanceStrategy = await simpleRebalanceStrategy.getAddress();

    // 5. Stake&Bake defi protocol mock
    const defiAdapterMock = await deploy('BsaDepositAdapterMock', [addresses.nativeLBTC, 'DefiAdapterMock'], hre);
    addresses.defiAdapterMock = await defiAdapterMock.getAddress();

    // 6. BsaLib
    const bsaAssetsLib = await deploy('BsaAssets', [], hre);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();

    // 7. SAR config
    const sarConfig = await deployProxyWithExternalLibs<SarConfig>(
      'SarConfig',
      [accounts.owner.address, 0n, addresses.consortium, accounts.operator.address],
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    addresses.sarConfig = await sarConfig.getAddress();

    // 8. SAR
    const smartAccountsRegistry = await deployProxyWithExternalLibs<SmartAccountsRegistry>(
      'SmartAccountsRegistry',
      [
        accounts.owner.address,
        0n,
        addresses.mailbox,
        addresses.nativeLBTC,
        LEDGER_CHAIN_ID,
        addresses.simpleRebalanceStrategy,
        addresses.sarConfig
      ],
      hre,
      { BsaAssets: bsaAssetLibAddress }
    );
    addresses.smartAccountsRegistry = await smartAccountsRegistry.getAddress();

    // SmartAccountsRegistry setup
    console.log('Setting up SmartAccountsRegistry...');
    tx = await mailbox
      .connect(accounts.owner)
      .setSenderConfig(addresses.smartAccountsRegistry, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await tx.wait();
    tx = await nativeLBTC
      .connect(accounts.owner)
      .grantRole(await nativeLBTC.MINTER_ROLE(), addresses.smartAccountsRegistry);
    await tx.wait();

    const timestamp = Math.round(Date.now() / 1000) - 86400;
    tx = await sarConfig.connect(accounts.owner).setInitialFee(timestamp, 1000);
    await tx.wait();

    const operatorRole = await smartAccountsRegistry.OPERATOR_ROLE();
    tx = await smartAccountsRegistry.connect(accounts.owner).grantRole(operatorRole, accounts.operator.address);
    await tx.wait();
    tx = await smartAccountsRegistry.connect(accounts.operator).addDefiProtocol(addresses.defiAdapterMock);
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
