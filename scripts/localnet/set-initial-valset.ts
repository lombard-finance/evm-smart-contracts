import { task } from 'hardhat/config';
import * as fs from 'fs';
import { Consortium } from '../../typechain-types';

/**
 * Task to set initial validator set on Consortium.
 *
 * Usage:
 *   npx hardhat set-initial-valset --payload 0x... --network localhost
 */

task('set-initial-valset', 'Sets initial validator set on Consortium')
  .addParam('payload', 'Initial validator set payload (hex)')
  .setAction(async (taskArgs, hre) => {
    const { payload } = taskArgs;

    // Read deployed addresses
    if (!fs.existsSync('deployments-local.json')) {
      throw new Error('deployments-local.json not found. Run deploy-sar first.');
    }
    const addresses = JSON.parse(fs.readFileSync('deployments-local.json', 'utf8'));

    if (!addresses.consortium) {
      throw new Error('consortium address not found in deployments-local.json');
    }

    // Get owner (signers[0])
    const [owner] = await hre.ethers.getSigners();
    console.log(`Owner: ${owner.address}`);

    // Get Consortium contract
    const consortium = await hre.ethers.getContractAt(
      'Consortium',
      addresses.consortium
    ) as Consortium;

    console.log(`Consortium: ${addresses.consortium}`);
    console.log(`Setting initial validator set...`);

    const tx = await consortium.connect(owner).setInitialValidatorSet(payload);
    const receipt = await tx.wait();

    console.log(`Transaction hash: ${receipt?.hash}`);
    console.log('Initial validator set configured');
  });
