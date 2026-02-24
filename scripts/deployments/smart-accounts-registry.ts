import { task } from 'hardhat/config';
import { DEFAULT_PROXY_FACTORY } from '../helpers/constants';
import { create3 } from '../helpers/create3Deployment';
import { deploy } from '../helpers/simpleDeployment';
import { ethers } from 'ethers';

/*
 * After deployment:
 * 1. Add StakeAndBake contracts
 */

task('deploy-smart-accounts-registry', 'Deploys the SmartAccountsRegistry contract')
  .addParam('ledgerNetwork', 'The network name of ledger', 'mainnet')
  .addParam('owner', 'The owner of the proxy')
  .addOptionalParam('ownerDelay', 'The delay of admin role change', '0')
  .addParam('mailbox', 'The address of mailbox')
  .addParam('token', 'The address of asset token')
  .addParam('ledgerChainId', 'The Ledger chain Id')
  .addParam('defaultStrategy', 'The address of default rebalance strategy contract')
  .addParam('bsaAssetLib', 'The address of BsaAsset library if no need to deploy new one', ethers.ZeroAddress)
  .addParam('sarConfig', 'The address of SAR config contract')
  .addParam('proxyFactoryAddr', 'The ProxyFactory address', DEFAULT_PROXY_FACTORY)
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const {
      ledgerNetwork,
      owner,
      ownerDelay,
      mailbox,
      token,
      ledgerChainId,
      defaultStrategy,
      bsaAssetLib,
      sarConfig,
      proxyFactoryAddr
    } = taskArgs;

    let libs = {};
    if (bsaAssetLib == ethers.ZeroAddress) {
      const { contractAddress: bsaAssetLibAddr } = await deploy(
        'BsaAssets',
        [],
        `contracts/bsa/BsaAssets.sol:BsaAssets`,
        hre
      );
      libs = { BsaAssets: bsaAssetLibAddr };
      console.log(`'BsaAssets' deployed, address: ${bsaAssetLibAddr}`);
    } else {
      libs = { BsaAssets: bsaAssetLib };
    }

    await create3(
      'SmartAccountsRegistry',
      [owner, ownerDelay, mailbox, token, ledgerChainId, defaultStrategy, sarConfig],
      proxyFactoryAddr,
      ledgerNetwork,
      owner,
      hre,
      'SmartAccountsRegistry',
      libs
    );
  });

task('deploy-rebalance-strategy', 'Deploys the RebalanceStrategy contract')
  .addParam('strategy', 'The contract name of rebalance strategy')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { strategy } = taskArgs;

    const { contractAddress: strategyAddr } = await deploy(
      strategy,
      [],
      `contracts/bsa/rebalance/${strategy}.sol:${strategy}`,
      hre
    );

    console.log(`TokenPool deployed at ${strategyAddr}`);
  });

task('deploy-bsa-asset-library', 'Deploys the SmartAccountsRegistry contract').setAction(
  async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { contractAddress: bsaAssetLibAddr } = await deploy(
      'BsaAssets',
      [],
      `contracts/bsa/libraries/BsaAssets.sol:BsaAssets`,
      hre
    );
    console.log(`'BsaAssets' deployed, address: ${bsaAssetLibAddr}`);
  }
);

task('deploy-sar-config', 'Deploys the SmartAccountsRegistry contract')
  .addParam('ledgerNetwork', 'The network name of ledger', 'mainnet')
  .addParam('owner', 'The owner of the proxy')
  .addOptionalParam('ownerDelay', 'The delay of admin role change', '0')
  .addParam('consortium', 'The address of consortium')
  .addParam('approver', 'The address of approver signing Arbiter version validty data', ethers.ZeroAddress)
  .addParam('bsaAssetLib', 'The address of BsaAsset library if no need to deploy new one', ethers.ZeroAddress)
  .addParam('proxyFactoryAddr', 'The ProxyFactory address', DEFAULT_PROXY_FACTORY)
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { ledgerNetwork, owner, ownerDelay, consortium, approver, bsaAssetLib, proxyFactoryAddr } = taskArgs;

    let libs = {};
    if (bsaAssetLib == ethers.ZeroAddress) {
      const { contractAddress: bsaAssetLibAddr } = await deploy(
        'BsaAssets',
        [],
        `contracts/bsa/BsaAssets.sol:BsaAssets`,
        hre
      );
      libs = { BsaAssets: bsaAssetLibAddr };
      console.log(`'BsaAssets' deployed, address: ${bsaAssetLibAddr}`);
    } else {
      libs = { BsaAssets: bsaAssetLib };
    }

    await create3(
      'SarConfig',
      [owner, ownerDelay, consortium, approver],
      proxyFactoryAddr,
      ledgerNetwork,
      owner,
      hre,
      'SarConfig',
      libs
    );
  });
