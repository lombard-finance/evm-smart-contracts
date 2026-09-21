import { task } from 'hardhat/config';
import { create3 } from '../helpers/create3Deployment';
import { sleep } from '../helpers';
import { verify } from '../helpers';

task('deploy-strategy-depositor', 'Deploys the MultiAssetDepositStrategyDepositor contract')
  .addParam('ledgerNetwork', 'The network name of ledger', 'mainnet')
  .addParam('strategy', 'The address of the strategy')
  .addParam('depositAsset', 'The address of the deposit asset contract')
  .addParam('stakeAndBake', 'The address of the StakeAndBake contract')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { ledgerNetwork, strategy, depositAsset, stakeAndBake } = taskArgs;

    const args = [strategy, depositAsset, stakeAndBake];

    const adapter = await hre.ethers.deployContract('MultiAssetDepositStrategyDepositor', args);
    await adapter.waitForDeployment();

    console.log(`Deployment address is ${await adapter.getAddress()}`);
    console.log(`Going to verify...`);

    await sleep(12_000);
    try {
      await verify(hre.run, await adapter.getAddress(), {
        constructorArguments: [strategy, depositAsset, stakeAndBake]
      });
    } catch (e) {
      console.error(`Verification failed: ${e}`);
    }
  });
