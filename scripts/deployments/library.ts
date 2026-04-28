import { task } from 'hardhat/config';
import { deploy } from '../helpers/simpleDeployment';
const path = require('path');

task('deploy-library', 'Deploys the library')
  .addPositionalParam('libraryPath', 'The library path')
  .setAction(async (taskArgs, hre) => {
    const { libraryPath } = taskArgs;

    const filename = path.basename(libraryPath);
    const libraryName = filename.endsWith('.sol') ? filename.slice(0, -4) : filename;

    console.log(`Deploying ${libraryName} from ${libraryPath}`);

    const res = await deploy(libraryName, [], `${libraryPath}:${libraryName}`, hre);
    console.log(`${libraryName} deployed: ${res.contractAddress}`);
  });
