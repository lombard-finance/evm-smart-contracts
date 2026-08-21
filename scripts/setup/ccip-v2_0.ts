import { task } from 'hardhat/config';
import {
  AdvancedPoolHooks,
  AuthorizedCallers,
  BaseVerifier,
  IVersionedVerifierResolver,
  LombardVerifier,
  TokenPool
} from '../../typechain-types';
import { ethers } from 'ethers';
import { LombardTokenPool } from '../../typechain-types/contracts/bridge/ccip_2_0';

const VERIFIER_CONTRACT = `contracts/bridge/ccip_2_0/LombardVerifier.sol:LombardVerifier`;
const HOOKS_CONTRACT = `contracts/bridge/ccip_2_0/AdvancedPoolHooks.sol:AdvancedPoolHooks`;
const POOL_CONTRACT = `contracts/bridge/ccip_2_0/LombardTokenPool.sol:LombardTokenPool`;
const RESOLVER_INTERFACE = `IVersionedVerifierResolver`;

task('ccip-v2_0-verifier-add-supported-tokens', "Calls LombardVerifier's updateSupportedTokens function")
  .addPositionalParam('verifier', 'The address of LombardVerifier smart-contract')
  .addParam('tokens', 'The comma-separated list of tokens to be supported')
  .addParam('adapters', 'The comma-separated list of token adapters', '')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const { verifier: verifierAddr, tokens: tokensStr, adapters: adaptersStr, populate } = taskArgs;

    const tokens = tokensStr.split(',');
    const adapters = adaptersStr.length > 0 ? adaptersStr.split(',') : [];
    if (adapters.length != 0 && adapters.length != tokens.length) {
      throw new Error('list of adapters malformed');
    }

    const verifier = await ethers.getContractAt(VERIFIER_CONTRACT, verifierAddr);

    const tokensToAdd: LombardVerifier.SupportedTokenArgsStruct[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const adapter = adapters.length == 0 ? ethers.ZeroAddress : adapters[i];
      tokensToAdd.push({
        localToken: tokens[i],
        localAdapter: adapter
      });
    }

    if (populate) {
      const txData = await verifier.updateSupportedTokens.populateTransaction([], tokensToAdd);
      console.log(`updateSupportedTokens: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await verifier.updateSupportedTokens([], tokensToAdd);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-verifier-apply-chain-configs', 'Adds or updates remote chain configs')
  .addPositionalParam('verifier', 'The address of LombardVerifier smart-contract')
  .addParam('chainSelectors', 'The comma-separated list of chain selectors')
  .addParam('routers', 'The comma-separated list of local routers to be used')
  .addParam('fees', 'The comma-separated list of fees in USD cents')
  .addParam('gasForVerification', 'The comma-separated list of gas limits')
  .addParam('payloadSize', 'The comma-separated list of payload size limits in bytes')
  .addParam('allowListEnabled', 'The comma-separated list of allowListEnabled flags', '')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;

    const {
      verifier: verifierAddr,
      chainSelectors: chainSelectorsStr,
      routers: routersStr,
      fees: feesStr,
      gasForVerification: gasForVerificationStr,
      payloadSize: payloadSizeStr,
      allowListEnabled: allowListEnabledStr,
      populate
    } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const routers = routersStr.split(',');
    const fees = feesStr.split(',');
    const gasForVerification = gasForVerificationStr.split(',');
    const payloadSize = payloadSizeStr.split(',');
    const allowListEnabled = allowListEnabledStr.length > 0 ? allowListEnabledStr.split(',') : [];

    if (chainSelectors.length != routers.length) {
      throw new Error('list of routers malformed');
    }
    if (chainSelectors.length != fees.length) {
      throw new Error('list of fees malformed');
    }
    if (chainSelectors.length != gasForVerification.length) {
      throw new Error('list of gasForVerification malformed');
    }
    if (chainSelectors.length != payloadSize.length) {
      throw new Error('list of payloadSize malformed');
    }
    if (allowListEnabled.length > 0 && chainSelectors.length != allowListEnabled.length) {
      throw new Error('list of allowListEnabled malformed');
    }

    const verifier = await ethers.getContractAt(VERIFIER_CONTRACT, verifierAddr);

    const remoteChainConfigs: BaseVerifier.RemoteChainConfigArgsStruct[] = [];

    for (let i = 0; i < chainSelectors.length; i++) {
      remoteChainConfigs.push({
        remoteChainSelector: chainSelectors[i],
        router: routers[i],
        allowlistEnabled: allowListEnabled[i]?.toLowerCase() === 'true',
        feeUSDCents: fees[i],
        gasForVerification: gasForVerification[i],
        payloadSizeBytes: payloadSize[i]
      });
    }

    if (populate) {
      const txData = await verifier.applyRemoteChainConfigUpdates.populateTransaction(remoteChainConfigs);
      console.log(`applyRemoteChainConfigs: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await verifier.applyRemoteChainConfigUpdates(remoteChainConfigs);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-verifier-set-path', 'Sets path in LombardVerifier')
  .addPositionalParam('verifier', 'The address of LombardVerifier smart-contract')
  .addParam('chainSelector', 'The remote chain selectors')
  .addParam('chainId', 'The remote chain ID')
  .addParam('allowedCaller', 'The allowed caller')
  .addParam('remoteBridgeSender', 'The remote sender (bridge)')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { verifier: verifierAddr, chainSelector, chainId, allowedCaller, remoteBridgeSender, populate } = taskArgs;

    const allowedCallerBytes =
      allowedCaller.length != 42 ? allowedCaller : encoder.encode(['address'], [allowedCaller]);

    const remoteBridgeSenderBytes =
      remoteBridgeSender.length != 42 ? remoteBridgeSender : encoder.encode(['address'], [remoteBridgeSender]);

    const verifier = await ethers.getContractAt(VERIFIER_CONTRACT, verifierAddr);

    if (populate) {
      const txData = await verifier.setPath.populateTransaction(
        chainSelector,
        chainId,
        allowedCallerBytes,
        remoteBridgeSenderBytes
      );
      console.log(`setPath: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await verifier.setPath(chainSelector, chainId, allowedCallerBytes, remoteBridgeSenderBytes);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-verifier-set-remote-adapters', 'Set remote adapters in LombardVerifier')
  .addPositionalParam('verifier', 'The address of LombardVerifier smart-contract')
  .addParam('chainSelectors', 'The remote chain selectors')
  .addParam('localTokensOrAdapters', 'The comma-separated list of local tokens or their adapters')
  .addParam('remoteAdapters', 'The comma-separated list of remote token adapters', '')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const {
      verifier: verifierAddr,
      chainSelectors: chainSelectorsStr,
      localTokensOrAdapters: localTokensOrAdaptersStr,
      remoteAdapters: remoteAdaptersStr,
      populate
    } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const localTokensOrAdapters = localTokensOrAdaptersStr.split(',');
    const remoteAdapters = remoteAdaptersStr.split(',');

    if (chainSelectors.length != localTokensOrAdapters.length) {
      throw new Error('list of localTokensOrAdapters malformed');
    }
    if (chainSelectors.length != remoteAdapters.length) {
      throw new Error('list of remoteAdapters malformed');
    }

    const remoteAdaptersArg: LombardVerifier.RemoteAdapterArgsStruct[] = [];
    for (let i = 0; i < chainSelectors.length; i++) {
      remoteAdaptersArg.push({
        remoteChainSelector: chainSelectors[i],
        token: localTokensOrAdapters[i],
        remoteAdapter:
          remoteAdapters[i].length != 42 ? remoteAdapters[i] : encoder.encode(['address'], [remoteAdapters[i]])
      });
    }

    const verifier = await ethers.getContractAt(VERIFIER_CONTRACT, verifierAddr);

    if (populate) {
      const txData = await verifier.setRemoteAdapters.populateTransaction(remoteAdaptersArg);
      console.log(`setPath: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await verifier.setRemoteAdapters(remoteAdaptersArg);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-resolver-set-outbound-implementations', 'Set outbound implemenations in VersionedVerifierResolver')
  .addPositionalParam('resolver', 'The address of VersionedVerifierResolver smart-contract')
  .addParam('chainSelectors', 'The remote chain selectors')
  .addParam('verifiers', 'The comma-separated list of verifiers')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { resolver: resolverAddr, chainSelectors: chainSelectorsStr, verifiers: verifiersStr, populate } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const verifiers = verifiersStr.split(',');

    if (chainSelectors.length != verifiers.length) {
      throw new Error('list of localTokensOrAdapters malformed');
    }

    const resolver = await ethers.getContractAt(RESOLVER_INTERFACE, resolverAddr);

    const implementationsArg: IVersionedVerifierResolver.OutboundImplementationArgsStruct[] = [];
    for (let i = 0; i < chainSelectors.length; i++) {
      implementationsArg.push({
        destChainSelector: chainSelectors[i],
        verifier: verifiers[i]
      });
    }
    if (populate) {
      const txData = await resolver.applyOutboundImplementationUpdates.populateTransaction(implementationsArg);
      console.log(`applyOutboundImplementationUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await resolver.applyOutboundImplementationUpdates(implementationsArg);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-resolver-set-inbound-implementations', 'Set inbound implemenations in VersionedVerifierResolver')
  .addPositionalParam('resolver', 'The address of VersionedVerifierResolver smart-contract')
  .addParam('versionTags', 'The list of local verifiers version tags')
  .addParam('verifiers', 'The comma-separated list of verifiers')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { resolver: resolverAddr, versionTags: versionTagsStr, verifiers: verifiersStr, populate } = taskArgs;

    const versionTags = versionTagsStr.split(',');
    const verifiers = verifiersStr.split(',');

    if (versionTags.length != verifiers.length) {
      throw new Error('list of verifiers malformed');
    }

    const resolver = await ethers.getContractAt(RESOLVER_INTERFACE, resolverAddr);

    const implementationsArg: IVersionedVerifierResolver.InboundImplementationArgsStruct[] = [];
    for (let i = 0; i < versionTags.length; i++) {
      implementationsArg.push({
        version: versionTags[i],
        verifier: verifiers[i]
      });
    }
    if (populate) {
      const txData = await resolver.applyInboundImplementationUpdates.populateTransaction(implementationsArg);
      console.log(`applyInboundImplementationUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await resolver.applyInboundImplementationUpdates(implementationsArg);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-hooks-authorize-caller', 'Authorizes caller in AdvancePoolHooks')
  .addPositionalParam('hooks', 'The address of AdvancedPoolHooks smart-contract')
  .addParam('authorizedCallers', 'The list of authorized callers')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { hooks: hooksAddr, authorizedCallers: authorizedCallersStr, populate } = taskArgs;

    const authorizedCallers = authorizedCallersStr.split(',');

    const hooks = await ethers.getContractAt(HOOKS_CONTRACT, hooksAddr);

    const callerArgs: AuthorizedCallers.AuthorizedCallerArgsStruct = {
      removedCallers: [],
      addedCallers: []
    };

    for (let i = 0; i < authorizedCallers.length; i++) {
      callerArgs.addedCallers.push(authorizedCallers[i]);
    }
    if (populate) {
      const txData = await hooks.applyAuthorizedCallerUpdates.populateTransaction(callerArgs);
      console.log(`applyAuthorizedCallerUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await hooks.applyAuthorizedCallerUpdates(callerArgs);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-hooks-update-ccv-configs', 'Applies CCV config updates')
  .addPositionalParam('hooks', 'The address of AdvancedPoolHooks smart-contract')
  .addParam('resolver', 'The resolver address')
  .addParam('chainSelectors', 'The remote chain selectors')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { hooks: hooksAddr, resolver: resolverAddr, chainSelectors: chainSelectorsStr, populate } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const requiredCCVs: string[] = [resolverAddr, ethers.ZeroAddress];

    const hooks = await ethers.getContractAt(HOOKS_CONTRACT, hooksAddr);

    const ccvConfigs: AdvancedPoolHooks.CCVConfigArgStruct[] = [];

    for (let i = 0; i < chainSelectors.length; i++) {
      // ccvConfigs.push({
      //   remoteChainSelector: chainSelectors[i],
      //   outboundCCVs: requiredCCVs,
      //   thresholdOutboundCCVs: [],
      //   inboundCCVs: [],
      //   thresholdInboundCCVs: []
      // });
      // ccvConfigs.push({
      //   remoteChainSelector: chainSelectors[i],
      //   outboundCCVs: [],
      //   thresholdOutboundCCVs: [],
      //   inboundCCVs: requiredCCVs,
      //   thresholdInboundCCVs: []
      // });
      ccvConfigs.push({
        remoteChainSelector: chainSelectors[i],
        outboundCCVs: requiredCCVs,
        thresholdOutboundCCVs: [],
        inboundCCVs: requiredCCVs,
        thresholdInboundCCVs: []
      });
    }
    if (populate) {
      const txData = await hooks.applyCCVConfigUpdates.populateTransaction(ccvConfigs);
      console.log(`applyCCVConfigUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await hooks.applyCCVConfigUpdates(ccvConfigs);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-pool-apply-chain-updates', 'Applies token pool chain updates')
  .addPositionalParam('pool', 'The address of LombardTokenPool smart-contract')
  .addParam('chainSelectors', 'The remote chain selectors')
  .addParam('remoteTokens', 'The list of remote token addresses')
  .addParam('remotePools', 'The list of remote pool addresses')
  .addFlag('overwrite', 'Old cahin configs for the same chain selectors will be deleted if true')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const {
      pool: poolAddr,
      chainSelectors: chainSelectorsStr,
      remoteTokens: remoteTokensStr,
      remotePools: remotePoolsStr,
      overwrite,
      populate
    } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const remoteTokens = remoteTokensStr.split(',');
    const remotePools = remotePoolsStr.split(',');
    const toDelete = overwrite ? chainSelectors : [];

    if (chainSelectors.length != remoteTokens.length) {
      throw new Error('list of remoteTokens malformed');
    }
    if (chainSelectors.length != remotePools.length) {
      throw new Error('list of remotePools malformed');
    }

    const pool = await ethers.getContractAt(POOL_CONTRACT, poolAddr);

    const chainUpdates: TokenPool.ChainUpdateStruct[] = [];

    for (let i = 0; i < chainSelectors.length; i++) {
      const rpbs: string[] = remotePools[i].split('|');
      rpbs.forEach((element: string, i) => {
        rpbs[i] = element.length != 42 ? element : encoder.encode(['address'], [element]);
      });
      chainUpdates.push({
        remoteChainSelector: chainSelectors[i],
        remotePoolAddresses: rpbs,
        remoteTokenAddress:
          remoteTokens[i].length != 42 ? remoteTokens[i] : encoder.encode(['address'], [remoteTokens[i]]),
        outboundRateLimiterConfig: {
          isEnabled: false,
          capacity: 0,
          rate: 0
        },
        inboundRateLimiterConfig: {
          isEnabled: false,
          capacity: 0,
          rate: 0
        }
      });
    }
    if (populate) {
      const txData = await pool.applyChainUpdates.populateTransaction(toDelete, chainUpdates);
      console.log(`applyChainUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await pool.applyChainUpdates(toDelete, chainUpdates);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-pool-set-path', 'Sets path in the token pool')
  .addPositionalParam('pool', 'The address of LombardTokenPool smart-contract')
  .addParam('remoteSelector', 'The remote chain selector')
  .addParam('remoteChain', 'The remote chain ID')
  .addParam('remotePool', 'The remote pool address')
  .addParam('remoteAdapter', 'The remopte adapter address', ethers.ZeroAddress)
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const { pool: poolAddr, remoteSelector, remoteChain, remotePool, remoteAdapter, populate } = taskArgs;

    const remotePoolBytes = remotePool.length != 42 ? remotePool : encoder.encode(['address'], [remotePool]);
    const remoteAdapterBytes =
      remoteAdapter.length != 42 ? remoteAdapter : encoder.encode(['address'], [remoteAdapter]);

    const pool = await ethers.getContractAt(POOL_CONTRACT, poolAddr);
    const setPathArgs = [remoteSelector, remoteChain, remotePoolBytes, remoteAdapterBytes];

    if (populate) {
      const txData = await pool.setPath.populateTransaction(...setPathArgs);
      console.log(`setPath: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await pool.setPath(...setPathArgs);
      await tx.wait(2);
    }

    console.log('DONE');
  });

task('ccip-v2_0-pool-set-ttfc', 'Sets or updates Token Transfer Fee Config')
  .addPositionalParam('pool', 'The address of LombardTokenPool smart-contract')
  .addParam('chainSelectors', 'The remote chain selectors')
  .addParam('finalityFees', 'The list of V2 finality fee in cents')
  .addParam('fastFinalityFees', 'The list of V2 fast fionality fees in cents')
  .addParam('finalityBps', 'The list of V2 finality fee BPS')
  .addParam('fastFinalityBps', 'The list of V2 fast finality fee BPS')
  .addParam('dstGasOverhead', 'The list of destination gas overheads')
  .addParam('dstBytesOverhead', 'The list of destination bytes overheads')
  .addFlag('populate', 'Show transaction data and do not broadcast')
  .setAction(async (taskArgs, hre, network) => {
    const { ethers } = hre;
    const encoder = ethers.AbiCoder.defaultAbiCoder();

    const {
      pool: poolAddr,
      chainSelectors: chainSelectorsStr,
      finalityFees: finalityFeesStr,
      fastFinalityFees: fastFinalityFeesStr,
      finalityBps: finalityBpsStr,
      fastFinalityBps: fastFinalityBpsStr,
      dstGasOverhead: dstGasOverheadStr,
      dstBytesOverhead: dstBytesOverheadStr,
      populate
    } = taskArgs;

    const chainSelectors = chainSelectorsStr.split(',');
    const finalityFees = finalityFeesStr.split(',');
    const fastFinalityFees = fastFinalityFeesStr.split(',');
    const finalityBps = finalityBpsStr.split(',');
    const fastFinalityBps = fastFinalityBpsStr.split(',');
    const dstGasOverhead = dstGasOverheadStr.split(',');
    const dstBytesOverhead = dstBytesOverheadStr.split(',');

    if (chainSelectors.length != finalityFees.length) {
      throw new Error('list of finatiltyFees malformed');
    }
    if (chainSelectors.length != fastFinalityFees.length) {
      throw new Error('list of fastFinalityFees malformed');
    }
    if (chainSelectors.length != finalityBps.length) {
      throw new Error('list of finalityBps malformed');
    }
    if (chainSelectors.length != fastFinalityBps.length) {
      throw new Error('list of fastFinalityBps malformed');
    }
    if (chainSelectors.length != dstGasOverhead.length) {
      throw new Error('list of dstGasOverhead malformed');
    }
    if (chainSelectors.length != dstBytesOverhead.length) {
      throw new Error('list of dstBytesOverhead malformed');
    }

    const pool = await ethers.getContractAt(POOL_CONTRACT, poolAddr);
    const ttfcArgs: TokenPool.TokenTransferFeeConfigArgsStruct[] = [];
    for (let i = 0; i < chainSelectors.length; i++) {
      ttfcArgs.push({
        destChainSelector: chainSelectors[i],
        tokenTransferFeeConfig: {
          destGasOverhead: dstGasOverhead[i], //   ──────────╮ Gas charged to execute the token transfer on the destination chain.
          destBytesOverhead: dstBytesOverhead[i], //         │ Data availability bytes.
          finalityFeeUSDCents: finalityFees[i], //           │ Fee to charge for token transfer with default (wait-for-finality) finality, multiples of 0.01 USD.
          fastFinalityFeeUSDCents: fastFinalityFees[i], //   │ Fee to charge for token transfer with fast finality (FTF), multiples of 0.01 USD.
          //                                                 │ The following two fee is deducted from the transferred asset, not added on top.
          finalityTransferFeeBps: finalityBps[i], //         │ Fee in basis points for default finality transfers [0-10_000].
          fastFinalityTransferFeeBps: fastFinalityBps[i], // │ Fee in basis points for custom finality transfers [0-10_000].
          isEnabled: true //               ──────────────────╯ Whether this config is enabled.
        }
      });
    }

    if (populate) {
      const txData = await pool.applyTokenTransferFeeConfigUpdates.populateTransaction(ttfcArgs, []);
      console.log(`applyTokenTransferFeeConfigUpdates: ${JSON.stringify(txData, null, 2)}`);
    } else {
      const tx = await pool.applyTokenTransferFeeConfigUpdates(ttfcArgs, []);
      await tx.wait(2);
    }

    console.log('DONE');
  });
