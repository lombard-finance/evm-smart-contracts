import { task } from 'hardhat/config';
import { CustomRuntimeEnvironment } from '../cre';
import { populateSchedule, schedule } from '../helpers';
import { Libraries } from '@nomicfoundation/hardhat-ethers/types';

task('upgrade-proxy', 'Upgrades proxy contract')
  .addParam('proxy', 'The address of the proxy contract')
  .addPositionalParam('contractName', 'The name of the contract')
  .addOptionalParam('timelock', 'The address of timelock contract')
  .addOptionalParam('timelockDelay', 'The timelock delay in seconds')
  .addOptionalParam('timelockSalt', 'The salt to use for the upgrade')
  .addParam('calldata', 'The calldata to execute during upgrade', '0x')
  .addOptionalParam('externalLibs', 'The external libs to be linked to the contract')
  .addFlag('populate', 'Show tx data to execute later')
  .setAction(async (taskArgs, hre) => {
    const {
      proxy,
      contractName,
      calldata,
      populate,
      timelock: timelockArg,
      timelockDelay: timelockDelayArg,
      timelockSalt: timelockSaltArg,
      externalLibs
    } = taskArgs;

    const cre = new CustomRuntimeEnvironment(hre);

    const proxyAdmin = await cre.getProxyAdmin(proxy);

    let extLibs = undefined;
    if (externalLibs != undefined) {
      extLibs = JSON.parse(externalLibs);
    }

    const impl = await cre.deployImplementation(contractName, extLibs);

    if (!populate && !timelockArg) {
      const upgradeTx = await proxyAdmin.upgradeAndCall(proxy, impl, calldata);
      await upgradeTx.wait(1);

      console.log(`Contract ${contractName} at ${proxy} successfully upgraded in ${upgradeTx.hash}`);

      return;
    }

    const upgradeTx = await proxyAdmin.upgradeAndCall.populateTransaction(proxy, impl, calldata);

    if (populate && !timelockArg) {
      console.log(`Upgrade tx data:\n${JSON.stringify(upgradeTx, null, 2)}`);

      return;
    }

    const timelock = await cre.getTimelock(timelockArg);

    if (populate) {
      const timelockTx = await populateSchedule(hre, timelock, upgradeTx, timelockDelayArg);
      console.log(`Upgrade via timelock tx data:\n${JSON.stringify(timelockTx, null, 2)}`);

      return;
    }

    const timelockTx = await schedule(
      hre,
      timelock,
      upgradeTx,
      hre.ethers.ZeroHash,
      timelockSaltArg || hre.ethers.ZeroHash,
      timelockDelayArg
    );

    await timelockTx.wait(1);

    console.log(`Scheduled upgrade for ${contractName} contract at ${proxy} in ${timelockTx.hash}`);
  });
