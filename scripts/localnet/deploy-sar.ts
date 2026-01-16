import { task } from 'hardhat/config';
import { BaseContract } from 'ethers';
import { HardhatRuntimeEnvironment } from 'hardhat/types';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { Consortium, Mailbox, NativeLBTC } from '../../typechain-types';

/**
 * Local Hardhat deployment task for SmartAccountsRegistry and dependencies.
 *
 * Usage:
 *   npx hardhat deploy-sar --network localhost
 *   npx hardhat deploy-sar --initial-valset 0x... --network localhost
 */

const LEDGER_CHAIN_ID = '0x0324069f98b643cca26a28699129fe5b82b9b8c87caddc1b4eabe3916eb86902';
const LEDGER_MAILBOX = '0x000000000000000000000000cc0bbbee7c9dd4f3f30e01c7f1fcbeb839f30c47';

// Role accounts derived from Hardhat default mnemonic
interface Accounts {
  owner: HardhatEthersSigner;
  treasury: HardhatEthersSigner;
  minter: HardhatEthersSigner;
  claimer: HardhatEthersSigner;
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
  smartAccountsRegistry?: string;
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

task('deploy-sar', 'Deploys SmartAccountsRegistry and dependencies to local Hardhat network')
  .addOptionalParam('initialValset', 'Initial validator set payload (hex)')
  .setAction(async (taskArgs, hre) => {
    const { initialValset } = taskArgs;

    // Derive role accounts from Hardhat default mnemonic
    const signers = await hre.ethers.getSigners();
    const accounts: Accounts = {
      owner: signers[0],
      treasury: signers[1],
      minter: signers[2],
      claimer: signers[3],
      operator: signers[4],
      pauser: signers[5],
      signer: signers[6]
    };

    console.log('\n=== Role Accounts ===');
    console.log(`Owner:    ${accounts.owner.address}`);
    console.log(`Treasury: ${accounts.treasury.address}`);
    console.log(`Minter:   ${accounts.minter.address}`);
    console.log(`Claimer:  ${accounts.claimer.address}`);
    console.log(`Operator: ${accounts.operator.address}`);
    console.log(`Pauser:   ${accounts.pauser.address}`);
    console.log(`Signer:   ${accounts.signer.address}`);

    const addresses: DeployedAddresses = {};

    console.log('\n=== Deploying Contracts ===\n');

    // 1. Consortium
    const consortium = await deployProxy<Consortium>('Consortium', [accounts.owner.address], hre);
    addresses.consortium = await consortium.getAddress();

    // Set initial validator set if provided
    if (initialValset) {
      console.log('Setting initial validator set...');
      await consortium.connect(accounts.owner).setInitialValidatorSet(initialValset);
      console.log('  Validator set configured');
    } else {
      console.log('  Skipping setInitialValidatorSet (no payload provided)');
    }

    // 2. NativeLBTC
    const nativeLBTC = await deployProxy<NativeLBTC>('NativeLBTC', [
      addresses.consortium,
      accounts.treasury.address,
      'Native LBTC',
      'BTCb',
      accounts.owner.address,
      0n
    ], hre);
    addresses.nativeLBTC = await nativeLBTC.getAddress();

    // 3. Mailbox
    const mailbox = await deployProxy<Mailbox>('Mailbox', [
      accounts.owner.address,
      addresses.consortium,
      0n,
      0n
    ], hre);
    addresses.mailbox = await mailbox.getAddress();

    // Mailbox role setup
    console.log('Setting up Mailbox roles...');
    await mailbox.connect(accounts.owner).grantRole(await mailbox.TREASURER_ROLE(), accounts.treasury.address);
    await mailbox.connect(accounts.owner).grantRole(await mailbox.PAUSER_ROLE(), accounts.pauser.address);
    await mailbox.connect(accounts.owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);
    console.log('  Mailbox roles configured');

    // 4. SimpleRebalanceStrategy (non-proxy)
    const simpleRebalanceStrategy = await deploy('SimpleRebalanceStrategy', [], hre);
    addresses.simpleRebalanceStrategy = await simpleRebalanceStrategy.getAddress();

    // 5. SmartAccountsRegistry
    const smartAccountsRegistry = await deployProxy('SmartAccountsRegistry', [
      accounts.owner.address,
      0n,
      addresses.mailbox,
      addresses.nativeLBTC,
      LEDGER_CHAIN_ID,
      addresses.simpleRebalanceStrategy
    ], hre);
    addresses.smartAccountsRegistry = await smartAccountsRegistry.getAddress();

    // SmartAccountsRegistry setup
    console.log('Setting up SmartAccountsRegistry...');
    await mailbox.connect(accounts.owner).setSenderConfig(addresses.smartAccountsRegistry, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLBTC.connect(accounts.owner).grantRole(await nativeLBTC.MINTER_ROLE(), addresses.smartAccountsRegistry);
    console.log('  SmartAccountsRegistry configured');

    // Summary
    console.log('\n=== Deployed Addresses ===');
    console.log(JSON.stringify(addresses, null, 2));

    // Save to file
    const fs = await import('fs');
    fs.writeFileSync('deployments-local.json', JSON.stringify(addresses, null, 2));
    console.log('\nAddresses saved to deployments-local.json');

    return addresses;
  });
