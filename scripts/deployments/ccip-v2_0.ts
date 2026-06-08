import { task } from 'hardhat/config';
import { deploy } from '../helpers/simpleDeployment';
import { ethers, ZeroAddress } from 'ethers';
import { LombardVerifier } from '../../typechain-types';

/*
 * After deployment:
 * 1. Set destinations
 */

task('ccip-v2_0-deploy-token-pool', 'Deploys the CCIPv2.0 version of `LombardTokenPool` contract')
  .addParam('bridge', 'The BridgeV2 contrat address')
  .addParam('token', 'The bridgeable token')
  .addParam('resolver', 'The VerifierResolver address')
  .addParam('rmn', 'CCIP RMN contract address')
  .addParam('router', 'CCIP Router contract address')
  .addParam('tokenAdapter', 'The token adapter if presented', ethers.ZeroAddress)
  .addParam('hooks', 'The AdvancedPoolHooks address')
  .addOptionalParam('fallbackDecimals', 'fallback decimals', '8')
  .addOptionalParam('admin', 'The owner of the contract')
  .setAction(async (taskArgs, hre) => {
    const { bridge, token, resolver, rmn, router, tokenAdapter, hooks, fallbackDecimals, admin } = taskArgs;
    const { ethers } = hre;

    const contract = `contracts/bridge/ccip_2_0/LombardTokenPool.sol:LombardTokenPool`;

    const { contractAddress: tokenPoolAddr } = await deploy(
      contract,
      [token, resolver, bridge, tokenAdapter, hooks, rmn, router, fallbackDecimals],
      contract,
      hre
    );

    console.log(`LombardTokenPool deployed at ${tokenPoolAddr}`);

    if (!admin) {
      console.log('Admin not provided. Do not transfer ownership.');
      return;
    }

    const tokenPool = await ethers.getContractAt(contract, tokenPoolAddr);
    console.log(`Transferring ownership to ${admin}`);
    const tx = await tokenPool.transferOwnership(admin);
    await tx.wait(2);
    console.log(`Ownership transferred to ${admin}: ${tx.hash}`);
  });

task('ccip-v2_0-deploy-verifier', 'Deploys the CCIPv2.0 LombardVerifier contract')
  .addParam('bridge', 'The BridgeV2 contrat address')
  .addParam('feeAggregator', 'The fee aggregator address')
  .addParam('rmn', 'CCIP RMN contract address')
  .addParam('versionTag', `Verifier's 4 bytes version tag`)
  .addOptionalParam('admin', 'The owner of the contract')
  .setAction(async (taskArgs, hre) => {
    const { bridge, feeAggregator, rmn, versionTag, admin } = taskArgs;
    const { ethers } = hre;

    const contract = `contracts/bridge/ccip_2_0/LombardVerifier.sol:LombardVerifier`;

    const config: LombardVerifier.DynamicConfigStruct = {
      feeAggregator: feeAggregator
    };

    const { contractAddress: verifierAddr } = await deploy(
      contract,
      [config, bridge, [], rmn, versionTag],
      contract,
      hre
    );

    console.log(`LombardVerifier deployed at ${verifierAddr}`);

    if (!admin) {
      console.log('Admin not provided. Do not transfer ownership.');
      return;
    }

    const verifier = await ethers.getContractAt(contract, verifierAddr);
    console.log(`Transferring ownership to ${admin}`);
    const tx = await verifier.transferOwnership(admin);
    await tx.wait(2);
    console.log(`Ownership transferred to ${admin}: ${tx.hash}`);
  });

task('ccip-v2_0-deploy-hooks', 'Deploys the CCIPv2.0 AdvancedPoolHooks contract')
  .addOptionalParam('admin', 'The owner of the contract')
  .setAction(async (taskArgs, hre) => {
    const { admin } = taskArgs;
    const { ethers } = hre;

    const contract = `contracts/bridge/ccip_2_0/AdvancedPoolHooks.sol:AdvancedPoolHooks`;

    const { contractAddress: verifierAddr } = await deploy(contract, [[], 0, ethers.ZeroAddress, []], contract, hre);

    console.log(`AdvancedPoolHooks deployed at ${verifierAddr}`);

    if (!admin) {
      console.log('Admin not provided. Do not transfer ownership.');
      return;
    }

    const tokenPool = await ethers.getContractAt(contract, verifierAddr);
    console.log(`Transferring ownership to ${admin}`);
    const tx = await tokenPool.transferOwnership(admin);
    await tx.wait(2);
    console.log(`Ownership transferred to ${admin}: ${tx.hash}`);
  });
