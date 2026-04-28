import { task } from 'hardhat/config';
import { verify } from '../helpers';

task('deploy-bsa-deposit-adapter-mock', 'Deploys BsaDepositAdapterMock (test / staging helper)')
  .addParam('token', 'Constrained token address (e.g. Native LBTC)')
  .addOptionalParam('name', 'Human-readable adapter name', 'BsaDepositAdapterMock')
  .setAction(async (taskArgs, hre) => {
    const { ethers, run } = hre;
    const { token, name } = taskArgs;
    const args = [token, name];

    const deployment = await ethers.deployContract('BsaDepositAdapterMock', args);
    await deployment.waitForDeployment();

    console.log(`BsaDepositAdapterMock: ${await deployment.getAddress()}`);

    await verify(run, await deployment.getAddress(), {
      constructorArguments: args
    });
  });
