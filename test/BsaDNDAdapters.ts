import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Signer,
  Addressable,
  deployContract,
  deployContractWithExternalLibs,
  getSignersWithPrivateKeys,
  LEDGER_CHAIN_ID,
  impersonateWithEth,
  randomBigInt
} from './helpers';
import {
  AAVEv3ProtocolAdapter,
  AAVEv4ProtocolAdapter,
  BsaAssets,
  ERC20,
  IDeFiProtocolAdapter,
  IHub,
  IPoolDataProvider,
  ISpoke,
  MintableERC20,
  SmartAccountsRegistry
} from '../typechain-types';
import { depositor } from '../typechain-types/contracts/stakeAndBake';
import { IERC20 } from '../typechain-types/@openzeppelin/contracts/token/ERC20';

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
const spokeAddresses = [
  '0x94e7A5dCbE816e498b89aB752661904E2F56c485',
  '0x973a023A77420ba610f06b3858aD991Df6d85A08',
  '0x58131E79531caB1d52301228d1f7b842F26B9649',
  '0xba1B3D55D249692b669A164024A838309B7508AF',
  '0xbF10BDfE177dE0336aFD7fcCF80A904E15386219',
  '0xD8B93635b8C6d0fF98CbE90b5988E3F2d1Cd9da1',
  '0x65407b940966954b23dfA3caA5C0702bB42984DC',
  '0x3131FE68C4722e726fe6B2819ED68e514395B9a4',
  '0xe1900480ac69f0B296841Cd01cC37546d92F35Cd',
  '0x7EC68b5695e803e98a21a9A05d744F28b0a7753D'
  // '0xB9B0b8616f6Bf6841972a52058132BE08d723155' -- interface does not match
];

const wbtcSpokes = [
  { name: 'main', address: '0x94e7A5dCbE816e498b89aB752661904E2F56c485', id: 3n },
  { name: 'bluechip', address: '0x973a023A77420ba610f06b3858aD991Df6d85A08', id: 1n },
  { name: 'lombard', address: '0x7EC68b5695e803e98a21a9A05d744F28b0a7753D', id: 1n }
];

describe('BsaDNDAdapters', () => {
  let deployer: Signer;
  let wbtc: MintableERC20 & Addressable;

  before(async function () {
    [deployer] = await getSignersWithPrivateKeys();
    console.log(await ethers.provider.getBlockNumber());

    wbtc = (await ethers.getContractAt('MintableERC20', wrappedBtcAddress)) as MintableERC20 & Addressable;
  });

  describe('Aave 3', () => {
    let aave3dataProvider: IPoolDataProvider & Addressable;
    let aave3Adapter: AAVEv3ProtocolAdapter & Addressable;
    let sar: SmartAccountsRegistry & Addressable;

    before(async function () {
      aave3dataProvider = (await ethers.getContractAt('IPoolDataProvider', aaveV3Address)) as IPoolDataProvider &
        Addressable;

      const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
      const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
      sar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
        'SmartAccountsRegistry',
        [
          deployer.address,
          0n,
          ethers.Wallet.createRandom().address,
          wrappedBtcAddress,
          LEDGER_CHAIN_ID,
          ethers.Wallet.createRandom().address,
          ethers.Wallet.createRandom().address
        ],
        true,
        { BsaAssets: bsaAssetLibAddress }
      );
      sar.address = await sar.getAddress();
    });

    it('deploy', async () => {
      aave3Adapter = await deployContract<AAVEv3ProtocolAdapter & Addressable>(
        'AAVEv3ProtocolAdapter',
        [aaveV3Address, sar, 'aave3'],
        false
      );
      aave3Adapter.address = await aave3Adapter.getAddress();

      console.log('AAVEv3ProtocolAdapter:', aave3Adapter.address);
    });

    it('account with 0 balance', async () => {
      let depositor = '0x70aA713A3E48001a034b19614f4Bc937cAe55346';
      const amount = await aave3Adapter.deposited(depositor);
      console.log('amount:', amount);
    });

    it('account with debt', async () => {
      let depositor = '0x03478d788b0083cf1cf86E4b3B4358C54794ffaD';

      console.log(await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor));

      const amount = await aave3Adapter.deposited(depositor);
      console.log('amount:', amount);
    });

    it('account with aToken balance', async () => {
      let depositor = '0x32Ec6feBCcd75bC19D00bcB89E3616502A8f177e';

      console.log(await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor));

      const amount = await aave3Adapter.deposited(depositor);
      console.log('amount:', amount);
    });

    it('deposit wbtc', async () => {
      const depositor = await impersonateWithEth('0xB4d3bea9D824C4dD7deD7cCc93E6212E3f0B186a');
      const balance = await wbtc.balanceOf(depositor.address);
      console.log('balance:', balance);

      const amount = 1000n;
      await wbtc.connect(depositor).approve(aave3Adapter.address, amount);
      await aave3Adapter.connect(depositor).deposit(depositor.address, amount, '0x');

      const deposited = await aave3Adapter.deposited(depositor);
      console.log('deposited:', deposited);
    });
  });

  describe('Aave 4', () => {
    const spokes: Array<ISpoke & Addressable> = [];
    let main: AAVEv4ProtocolAdapter & Addressable;
    let bluechip: AAVEv4ProtocolAdapter & Addressable;
    let lombard: AAVEv4ProtocolAdapter & Addressable;

    before(async function () {
      for (const address of spokeAddresses) {
        const spoke = (await ethers.getContractAt('ISpoke', address)) as ISpoke & Addressable;
        spoke.address = await spoke.getAddress();
        spokes.push(spoke);
      }
    });

    it('deploy adapters', async () => {
      main = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      main.address = await main.getAddress();
      bluechip = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      bluechip.address = await bluechip.getAddress();
      lombard = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      lombard.address = await lombard.getAddress();
    });

    const depositors = [
      { address: '0x0104D7A50c942735fD96Ed6AB3423cac7E2db0D7', shares: 1n },
      { address: '0x21dC459fbA0B1Ea037Cd221D35b928Be1C26141a', shares: 15109n },
      { address: '0x6488e012775e028D28ec865B4B8775D6FB6592D3', shares: 0n }
    ];

    depositors.forEach(depositor => {
      it(`get deposited ${depositor.address}`, async () => {
        const amount = await main.deposited(depositor.address);
        console.log('amount:', amount);
      });
    });

    it('setUserPositionManager', async () => {
      const spoke = (await ethers.getContractAt('ISpoke', '0x94e7A5dCbE816e498b89aB752661904E2F56c485')) as ISpoke & Addressable;
      spoke.address = await spoke.getAddress();
      const depositor = await impersonateWithEth('0xB4d3bea9D824C4dD7deD7cCc93E6212E3f0B186a');

      const authority = await impersonateWithEth('0x08aE3BE30958cDd1847ec58fFfd4C451a87fDF01');
      const configurator = await ethers.getContractAt('ISpokeConfig', '0x9bfff48bfb5a7ae70c348d4d4cb97e8defa5389a');
      await configurator.connect(authority).updatePositionManager(spoke.address, main.address, true);
      await spoke.connect(depositor).setUserPositionManager(main.address, true);

      console.log(await spoke.isPositionManager(depositor.address, main.address));
    });

    it('deposit wbtc to main', async () => {
      const depositor = await impersonateWithEth('0xB4d3bea9D824C4dD7deD7cCc93E6212E3f0B186a');
      const balance = await wbtc.balanceOf(depositor.address);
      console.log('balance:', balance);

      const amount = 1000n;
      await wbtc.connect(depositor).approve(main.address, amount);
      await main.connect(depositor).deposit(depositor.address, amount, '0x');
    });

    it.skip('get reserve ids', async () => {
      for (const spoke of spokes) {
        const rcount = await spoke.getReserveCount();
        if (rcount === 0n) {
          break;
        }

        let rid = -1n;
        for (let i = 0n; i < rcount; i++) {
          const reserve = await spoke.getReserve(i);
          if (wrappedBtcAddress === reserve.underlying) {
            rid = i;
            console.log(spoke.address, rcount, rid);
            break;
          }
        }
      }
    });
  });

  describe('Morpho', () => {});
});
