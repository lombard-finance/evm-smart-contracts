import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import {
  Addressable,
  deployContract,
  deployContractWithExternalLibs,
  getSignersWithPrivateKeys,
  impersonateWithEth,
  LEDGER_CHAIN_ID,
  Signer
} from '../helpers';
import {
  AAVEv3ProtocolAdapter,
  AAVEv4ProtocolAdapter,
  AccessManagerStub,
  BsaAssets,
  FluidProtocolT1Adapter,
  FluidProtocolT3Adapter,
  IMorpho,
  IPoolAddressesProvider,
  IPoolDataProvider,
  ISpoke,
  ISpokeConfig,
  MintableERC20,
  MorphoProtocolAdapter,
  SarConfig,
  SmartAccountsRegistry
} from '../../typechain-types';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';

/**
 * Tested on mainnet fork at block 24977300
 */

// === Assets
const wrappedBtcAddress = '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599';
const coinbaseWrappedBtcAddress = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
const usdtAddress = '0xdAC17F958D2ee523a2206206994597C13D831ec7';

// === AAVEv3
// https://aave.com/docs/resources/addresses
//AaveProtocolDataProvider
const aaveV3Address = '0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD';

// === AAVEv4
// https://aave.com/docs/resources/addresses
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

// === Morpho blue
// https://docs.morpho.org/get-started/resources/addresses#morpho-blue
const morphoAddress = '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb';
const wbtcMarketId = '0xa921ef34e2fc7a27ccc50ae7e4b154e16c9799d3387076c421423ef52ac4df99';

// === SparkLend
// https://github.com/sparkdotfi/spark-address-registry/blob/master/src/Ethereum.sol
// SparklendProtocolDataProvider (fork of AaveProtocolDataProvider)
const sparkLendAddress = '0x02C3eA4e34C0cBd694D2adFa2c690EECbC1793eE';

// === Fluid
// https://github.com/instadapp/fluid-contracts-public/blob/main/deployments/deployments.md
const fluidResolverAddress = '0xA5C3E16523eeeDDcC34706b0E6bE88b4c6EA95cC';
const fluidVaultT1Address = '0x6f72895cf6904489bcd862c941c3d02a3ee4f03e';
const fluidVaultT3Address = '0x59fa2f51f5c8fffceb538180ec47a869ec3dbd4a';

const wbtcSpokes = [
  { name: 'main', address: '0x94e7A5dCbE816e498b89aB752661904E2F56c485', id: 3n },
  { name: 'bluechip', address: '0x973a023A77420ba610f06b3858aD991Df6d85A08', id: 1n },
  { name: 'lombard', address: '0x7EC68b5695e803e98a21a9A05d744F28b0a7753D', id: 1n }
];

describe('BsaDefiAdapters', () => {
  if (process.env.HARDHAT_FORK !== '1') {
    console.warn('Forking is required to run the integration tests');
    return;
  }

  let deployer: Signer;
  let wbtc: MintableERC20 & Addressable;
  let cbbtc: MintableERC20 & Addressable;
  let wbtcHolder: HardhatEthersSigner;
  let cbbtcHolder: HardhatEthersSigner;
  let sar: SmartAccountsRegistry & Addressable;
  let sar2: SmartAccountsRegistry & Addressable;

  before(async function () {
    expect(await ethers.provider.getBlockNumber()).to.eq(24977300);
    [deployer] = await getSignersWithPrivateKeys();
    wbtc = (await ethers.getContractAt('MintableERC20', wrappedBtcAddress)) as MintableERC20 & Addressable;
    cbbtc = (await ethers.getContractAt('MintableERC20', coinbaseWrappedBtcAddress)) as MintableERC20 & Addressable;
    wbtcHolder = await impersonateWithEth('0xB4d3bea9D824C4dD7deD7cCc93E6212E3f0B186a');
    cbbtcHolder = await impersonateWithEth('0x698C1f4c8db11629fDC913F54A6dC44a9166F187');

    const balance = await wbtc.balanceOf(wbtcHolder.address);
    console.log('WBTC holder balance:', balance);
    expect(balance).to.be.gt(1000n);

    const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
    const sarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
      'SarConfig',
      [deployer.address, 0n, deployer.address],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    sarConfig.address = await sarConfig.getAddress();
    sar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
      'SmartAccountsRegistry',
      [
        deployer.address,
        0n,
        ethers.Wallet.createRandom().address,
        wrappedBtcAddress,
        LEDGER_CHAIN_ID,
        sarConfig.address,
        deployer.address
      ],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sar2 = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
      'SmartAccountsRegistry',
      [
        deployer.address,
        0n,
        ethers.Wallet.createRandom().address,
        coinbaseWrappedBtcAddress,
        LEDGER_CHAIN_ID,
        sarConfig.address,
        deployer.address
      ],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
      { BsaAssets: bsaAssetLibAddress }
    );
    sar2.address = await sar2.getAddress();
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
        [sar, aaveV3Address, 'aave3'],
        false
      );
      aave3Adapter.address = await aave3Adapter.getAddress();
    });

    it('account with 0 balance', async () => {
      const depositor = ethers.Wallet.createRandom().address;
      const position = await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(0n);
      expect(await aave3Adapter.deposited(depositor)).to.be.eq(0n);
    });

    it('account with debt', async () => {
      let depositor = '0x03478d788b0083cf1cf86E4b3B4358C54794ffaD';
      const position = await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(0n);
      expect(position[2]).to.be.gt(0n);
      expect(await aave3Adapter.deposited(depositor)).to.be.eq(0n);
    });

    it('account with aToken balance', async () => {
      let depositor = '0x32Ec6feBCcd75bC19D00bcB89E3616502A8f177e';
      const position = await aave3dataProvider.getUserReserveData(wrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(16430112n);
      expect(position[2]).to.be.eq(0n);
      expect(await aave3Adapter.deposited(depositor)).to.be.eq(position[0]);
    });

    it('deposit', async () => {
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(aave3Adapter.address, amount);
      await aave3Adapter.connect(wbtcHolder).deposit(wbtcHolder.address, amount, '0x');

      const deposited = await aave3Adapter.deposited(wbtcHolder);
      expect(deposited).to.be.closeTo(amount, 1n);
    });
  });

  describe('Aave 4', () => {
    const spokes: Array<ISpoke & Addressable> = [];
    let mainAdapter: AAVEv4ProtocolAdapter & Addressable;
    let bluechipAdapter: AAVEv4ProtocolAdapter & Addressable;
    let lombardAdapter: AAVEv4ProtocolAdapter & Addressable;

    let accessManagerStub: AccessManagerStub & Addressable;
    let mainSpoke: ISpoke & Addressable;
    let mainSpokeConfig: ISpokeConfig & Addressable;

    before(async function () {
      for (const address of spokeAddresses) {
        const spoke = (await ethers.getContractAt('ISpoke', address)) as ISpoke & Addressable;
        spoke.address = await spoke.getAddress();
        spokes.push(spoke);
      }

      accessManagerStub = await deployContract('AccessManagerStub', [], false);
      accessManagerStub.address = await accessManagerStub.getAddress();

      mainSpoke = (await ethers.getContractAt('ISpoke', '0x94e7A5dCbE816e498b89aB752661904E2F56c485')) as ISpoke &
        Addressable;
      mainSpoke.address = await mainSpoke.getAddress();
      mainSpokeConfig = (await ethers.getContractAt(
        'ISpokeConfig',
        '0x9bfff48bfb5a7ae70c348d4d4cb97e8defa5389a'
      )) as ISpokeConfig & Addressable;
      mainSpokeConfig.address = await mainSpokeConfig.getAddress();
    });

    it('deploy adapters', async () => {
      mainAdapter = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [sar, wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      mainAdapter.address = await mainAdapter.getAddress();
      bluechipAdapter = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [sar, wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      bluechipAdapter.address = await bluechipAdapter.getAddress();
      lombardAdapter = (await deployContract<AAVEv4ProtocolAdapter & Addressable>(
        'AAVEv4ProtocolAdapter',
        [sar, wbtcSpokes[0].address, wbtcSpokes[0].id, wbtcSpokes[0].name],
        false
      )) as AAVEv4ProtocolAdapter & Addressable;
      lombardAdapter.address = await lombardAdapter.getAddress();
    });

    const depositors = [
      { address: '0x0104D7A50c942735fD96Ed6AB3423cac7E2db0D7', shares: 1n },
      { address: '0x21dC459fbA0B1Ea037Cd221D35b928Be1C26141a', shares: 15109n },
      { address: '0x6488e012775e028D28ec865B4B8775D6FB6592D3', shares: 0n }
    ];

    depositors.forEach(depositor => {
      it(`get deposited ${depositor.address}`, async () => {
        expect(await mainAdapter.deposited(depositor.address)).to.be.eq(depositor.shares);
      });
    });

    it('Mock AccessManager for SpokeConfig', async () => {
      const slot = '0x' + (0).toString(16);
      const value = '0x' + accessManagerStub.address.replace('0x', '').padStart(64, '0');
      await network.provider.send('hardhat_setStorageAt', [mainSpokeConfig.address, slot, value]);
      expect(await mainSpokeConfig.authority()).to.be.eq(accessManagerStub.address);
    });

    //After the AccessManager is mocked any account can update (enable) position manager
    it('Enable position manager', async () => {
      await mainSpokeConfig.connect(deployer).updatePositionManager(mainSpoke.address, mainAdapter.address, true);
      await mainSpoke.connect(wbtcHolder).setUserPositionManager(mainAdapter.address, true);
      expect(await mainSpoke.isPositionManager(wbtcHolder.address, mainAdapter.address)).to.be.true;
    });

    it('deposit to main spoke', async () => {
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(mainAdapter.address, amount);
      await mainAdapter.connect(wbtcHolder).deposit(wbtcHolder.address, amount, '0x');

      const deposited = await mainAdapter.deposited(wbtcHolder.address);
      expect(deposited).to.closeTo(amount, 1n);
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

  describe('Morpho', () => {
    let morpho: IMorpho & Addressable;
    let morphoAdapter: MorphoProtocolAdapter & Addressable;

    before(async function () {
      morpho = (await ethers.getContractAt('IMorpho', morphoAddress)) as IMorpho & Addressable;
      morpho.address = await morpho.getAddress();
    });

    it('deploy adapter', async () => {
      const marketParams = [...(await morpho.idToMarketParams(wbtcMarketId))];
      morphoAdapter = (await deployContract<MorphoProtocolAdapter>(
        'MorphoProtocolAdapter',
        [sar, morpho.address, 'morpho adapter', marketParams],
        false
      )) as MorphoProtocolAdapter & Addressable;
      morphoAdapter.address = await morphoAdapter.getAddress();
    });

    it('get deposited when there is nothing in', async () => {
      expect(await morphoAdapter.deposited(wbtcHolder.address)).to.be.eq(0n);
    });

    it('deposit', async () => {
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(morphoAdapter.address, amount);
      await morphoAdapter.connect(wbtcHolder).deposit(wbtcHolder.address, amount, '0x');

      const deposited = await morphoAdapter.deposited(wbtcHolder.address);
      expect(deposited).to.closeTo(amount, 1n);
    });
  });

  describe('Sparklend', () => {
    let sparkLendAddressProvider: IPoolAddressesProvider & Addressable;
    let sparkLendDataProvider: IPoolDataProvider & Addressable;
    let sparkLendAdapter: AAVEv3ProtocolAdapter & Addressable;

    before(async function () {
      sparkLendAddressProvider = (await ethers.getContractAt(
        'IPoolAddressesProvider',
        sparkLendAddress
      )) as IPoolAddressesProvider & Addressable;
      const dataProviderAddress = await sparkLendAddressProvider.getPoolDataProvider();
      sparkLendDataProvider = (await ethers.getContractAt(
        'IPoolDataProvider',
        dataProviderAddress
      )) as IPoolDataProvider & Addressable;
      sparkLendDataProvider.address = dataProviderAddress;
    });

    it('deploy', async () => {
      sparkLendAdapter = await deployContract<AAVEv3ProtocolAdapter & Addressable>(
        'AAVEv3ProtocolAdapter',
        [sar2, sparkLendDataProvider.address, 'aave3'],
        false
      );
      sparkLendAdapter.address = await sparkLendAdapter.getAddress();
    });

    it('account with 0 balance', async () => {
      const depositor = ethers.Wallet.createRandom().address;
      const position = await sparkLendDataProvider.getUserReserveData(coinbaseWrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(0n);
      expect(await sparkLendAdapter.deposited(depositor)).to.be.eq(0n);
    });

    it('account with debt', async () => {
      let depositor = '0x7a759a170c3aea65b3b373299d33bf5221785c48';
      const position = await sparkLendDataProvider.getUserReserveData(coinbaseWrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(0n);
      expect(position[2]).to.be.gt(0n);
      expect(await sparkLendAdapter.deposited(depositor)).to.be.eq(0n);
    });

    it('account with aToken balance', async () => {
      let depositor = '0xee2826453a4fd5afeb7ceffeef3ffa2320081268';
      const position = await sparkLendDataProvider.getUserReserveData(coinbaseWrappedBtcAddress, depositor);
      expect(position[0]).to.be.eq(16500007185n);
      expect(position[2]).to.be.eq(0n);
      expect(await sparkLendAdapter.deposited(depositor)).to.be.eq(position[0]);
    });

    it('deposit', async () => {
      const amount = 10_0000n;
      await cbbtc.connect(cbbtcHolder).approve(sparkLendAdapter.address, amount);
      await sparkLendAdapter.connect(cbbtcHolder).deposit(cbbtcHolder.address, amount, '0x');

      const deposited = await sparkLendAdapter.deposited(cbbtcHolder);
      expect(deposited).to.be.closeTo(amount, 1n);
    });
  });

  describe('Fluid T1', () => {
    // let morpho: IMorpho & Addressable;
    let fluidAdapter: FluidProtocolT1Adapter & Addressable;

    before(async function () {});

    it('deploy adapter', async () => {
      fluidAdapter = (await deployContract<FluidProtocolT1Adapter>(
        'FluidProtocolT1Adapter',
        [sar, fluidResolverAddress, fluidVaultT1Address, 'fluid adapter'],
        false
      )) as FluidProtocolT1Adapter & Addressable;
      fluidAdapter.address = await fluidAdapter.getAddress();
    });

    it('get deposited when there is nothing in', async () => {
      expect(await fluidAdapter.deposited(wbtcHolder.address)).to.be.eq(0n);
    });

    it('deposit', async () => {
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(wbtcHolder.address, amount, '0x');

      const deposited = await fluidAdapter.deposited(wbtcHolder.address);
      expect(deposited).to.closeTo(amount, 1n);
    });
  });

  describe('Fluid T3', () => {
    // let morpho: IMorpho & Addressable;
    let fluidAdapter: FluidProtocolT3Adapter & Addressable;

    before(async function () {
      // morpho = (await ethers.getContractAt('IMorpho', morphoAddress)) as IMorpho & Addressable;
      // morpho.address = await morpho.getAddress();
    });

    it('deploy adapter', async () => {
      fluidAdapter = (await deployContract<FluidProtocolT3Adapter>(
        'FluidProtocolT3Adapter',
        [sar, fluidResolverAddress, fluidVaultT3Address, 'fluid adapter'],
        false
      )) as FluidProtocolT3Adapter & Addressable;
      fluidAdapter.address = await fluidAdapter.getAddress();
    });

    it('get deposited when there is nothing in', async () => {
      expect(await fluidAdapter.deposited(wbtcHolder.address)).to.be.eq(0n);
    });

    it('deposit', async () => {
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(wbtcHolder.address, amount, '0x');

      const deposited = await fluidAdapter.deposited(wbtcHolder.address);
      expect(deposited).to.closeTo(amount, 1n);
    });
  });
});
