import { task } from 'hardhat/config';
import { DEFAULT_PROXY_FACTORY } from '../helpers/constants';
import { create3 } from '../helpers/create3Deployment';
import { getOwnersOrDefault } from '../helpers';
import { deploy } from '../helpers/simpleDeployment';
import { ethers } from 'ethers';

/*
 * After deployment:
 * 1. ...
 */

task('deploy-defi-adapter', 'Deploys the DeFi contract')
  .addParam('adapter', 'The contract contract name')
  .addParam('args', 'The list of args to be provided to the contract constructor')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { adapter, args } = taskArgs;

    let argsList = args && JSON.parse(args);

    const { contractAddress: adapterAddr } = await deploy(
      adapter,
      [argsList],
      `contracts/bsa/adapters/${adapter}.sol:${adapter}`,
      hre
    );

    console.log(`DeFi adapter ${adapter} deployed at ${adapterAddr}`);
  });

task('deploy-cex-registry', 'Deploys the CexRegistry contract')
  .addParam('ledgerNetwork', 'The network name of ledger', 'mainnet')
  .addParam('owner', 'The owner of the proxy')
  .addOptionalParam('ownerDelay', 'The delay of admin role change', '0')
  .addParam('upgradeAdmin', 'The address of the owner', 'self')
  .addParam('lombardOperator', 'The address of operator')
  .addParam('reporterSetter', 'The address of operator')
  .addParam('reporterAdmin', 'The address of operator')
  .addParam('proxyFactoryAddr', 'The ProxyFactory address', DEFAULT_PROXY_FACTORY)
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const {
      ledgerNetwork,
      owner,
      ownerDelay,
      upgradeAdmin,
      lombardOperator,
      reporterSetter,
      reporterAdmin,
      proxyFactoryAddr
    } = taskArgs;

    let libs = {};

    const { owner: ownerAddr, upgradeAdmin: upgradeOwner } = await getOwnersOrDefault(hre, owner, upgradeAdmin);

    await create3(
      'CexRegistry',
      [ownerAddr, ownerDelay, lombardOperator, reporterSetter, reporterAdmin],
      proxyFactoryAddr,
      ledgerNetwork,
      upgradeOwner,
      hre
    );
  });
