import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { Signer } from 'ethers';
import { Addressable, deployContract, getSignersWithPrivateKeys } from './helpers';
import {
  AAVEv3ProtocolAdapter,
  AAVEv4ProtocolAdapter,
  IDeFiProtocolAdapter,
  IHub,
  IPoolDataProvider
} from '../typechain-types';

// === Assets
const wrappedBtcAddress = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599';
const usdtAddress = '0xdAC17F958D2ee523a2206206994597C13D831ec7';

// === AAVEv3
//AaveProtocolDataProvider
const aaveV3Address = '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD';

// === AAVEv4
const coreHubAddress = '0xCca852Bc40e560adC3b1Cc58CA5b55638ce826c9';
const plusHubAddress = '0x06002e9c4412CB7814a791eA3666D905871E536A';
const primeHubAddress = '0x943827DCA022D0F354a8a8c332dA1e5Eb9f9F931';

describe('BsaDNDAdapters', () => {
  let deployer: Signer;
  before(async function () {
    [deployer] = await getSignersWithPrivateKeys();
    console.log(await ethers.provider.getBlockNumber());
  });

  describe('Aave 3', () => {
    let aave3dataProvider: IPoolDataProvider & Addressable;
    let aave3Adapter: AAVEv3ProtocolAdapter & Addressable;

    before(async function () {
      aave3dataProvider = (await ethers.getContractAt('IPoolDataProvider', aaveV3Address)) as IPoolDataProvider &
        Addressable;
    });

    it('deploy', async () => {
      aave3Adapter = await deployContract<AAVEv3ProtocolAdapter & Addressable>(
        'AAVEv3ProtocolAdapter',
        [aaveV3Address],
        false
      );
      aave3Adapter.address = await aave3Adapter.getAddress();

      console.log('AAVEv3ProtocolAdapter:', aave3Adapter.address);
    });

    it('account with 0 balance', async () => {
      let depositor = '0x70aA713A3E48001a034b19614f4Bc937cAe55346';
      const amount = await aave3Adapter.deposited(wrappedBtcAddress, depositor);
      console.log('amount:', amount);
    });

    it('account with debt', async () => {
      let depositor = '0x03478d788b0083cf1cf86E4b3B4358C54794ffaD';

      console.log(await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor));

      const amount = await aave3Adapter.deposited(wrappedBtcAddress, depositor);
      console.log('amount:', amount);
    });

    it('account with aToken balance', async () => {
      let depositor = '0x32Ec6feBCcd75bC19D00bcB89E3616502A8f177e';

      console.log(await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor));

      const amount = await aave3Adapter.deposited(wrappedBtcAddress, depositor);
      console.log('amount:', amount);
    });
  });

  describe('Aave 4', () => {
    let aave4Adapter: AAVEv4ProtocolAdapter & Addressable;
    let coreHub: IHub & Addressable;
    let plusHub: IHub & Addressable;
    let primeHub: IHub & Addressable;

    before(async function () {
      coreHub = (await ethers.getContractAt('IHub', coreHubAddress)) as IHub & Addressable;
      plusHub = (await ethers.getContractAt('IHub', plusHubAddress)) as IHub & Addressable;
      primeHub = (await ethers.getContractAt('IHub', primeHubAddress)) as IHub & Addressable;
    });

    it('deploy', async () => {
      aave4Adapter = await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [[coreHubAddress, primeHubAddress]],
        false
      );
      aave4Adapter.address = await aave4Adapter.getAddress();
      console.log('AAVEv4ProtocolAdapter:', aave4Adapter.address);

      expect(await aave4Adapter.aaveV4Hubs(0)).to.be.equal(coreHubAddress);
      expect(await aave4Adapter.aaveV4Hubs(1)).to.be.equal(primeHubAddress);
    });

    const args = [
      {
        name: 'Core hub',
        hub: () => coreHub
      },
      {
        name: 'Plus hub',
        hub: () => plusHub
      },
      {
        name: 'Prime hub',
        hub: () => primeHub
      }
    ];

    args.forEach(arg => {
      it(`${arg.name} assetId wbtc`, async function () {
        const hub = arg.hub();
        const isUnderlyingAsset = await hub.isUnderlyingListed(wrappedBtcAddress);
        console.log('isUnderlyingAsset:', isUnderlyingAsset);

        if (!isUnderlyingAsset) {
          return;
        }

        const assetsCount = await hub.getAssetCount();
        console.log('assetsCount:', assetsCount);

        let assetId = -1;
        for (let i = 0; i < assetsCount; i++) {
          const asset = await hub.getAsset(i);
          if (asset.underlying === wrappedBtcAddress) {
            console.log('Asset ID', i);
            assetId = i;
            break;
          }
        }
        expect(assetId).to.be.gte(0);
      });
    });

    it('account with 0 balance', async () => {
      let depositor = '0x70aA713A3E48001a034b19614f4Bc937cAe55346';
      const amount = await aave4Adapter.deposited(wrappedBtcAddress, depositor);
      console.log('amount:', amount);
    });
  });
});
