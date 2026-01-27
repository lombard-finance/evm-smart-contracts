import { task } from 'hardhat/config';
import { DEFAULT_PROXY_FACTORY } from '../helpers/constants';
import { create3 } from '../helpers/create3Deployment';
import { deploy } from '../helpers/simpleDeployment';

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
  .addParam('defaultStrategy', 'The address of default rebalance strategy contract')
  .addParam('proxyFactoryAddr', 'The ProxyFactory address', DEFAULT_PROXY_FACTORY)
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { ledgerNetwork, owner, ownerDelay, mailbox, token, defaultStrategy, proxyFactoryAddr } = taskArgs;

    await create3(
      'SmartAccountsRegistry',
      [owner, ownerDelay, mailbox, token, defaultStrategy],
      proxyFactoryAddr,
      ledgerNetwork,
      owner,
      hre
    );
  });

task('deploy-rebalance-strategy', 'Deploys the RebalanceStrategy contract')
  .addParam('ledgerNetwork', 'The network name of ledger', 'mainnet')
  .addParam('strategy', 'The contract name of rebalance strategy')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { ledgerNetwork, strategy } = taskArgs;

    const { contractAddress: strategyAddr } = await deploy(
      strategy,
      [],
      `contracts/bsa/rebalance/${strategy}.sol:${strategy}`,
      hre
    );

    console.log(`TokenPool deployed at ${strategyAddr}`);
  });
