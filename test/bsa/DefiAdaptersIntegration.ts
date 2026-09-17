import { ethers, network } from 'hardhat';
import { takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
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
  BsaDepositAdapterMock,
  FluidProtocolT1Adapter,
  FluidResolverRevertingMock,
  FluidProtocolT3Adapter,
  IFluidVaultResolver,
  IMorpho,
  IPoolAddressesProvider,
  IPoolDataProvider,
  ISpoke,
  ISpokeConfig,
  MintableERC20,
  MorphoProtocolAdapter,
  SarConfig,
  SmartAccountsRegistry,
  TokenMock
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
// Upper bound on the position ids `deposited()` scans. Generous here so the
// suite exercises normal behaviour; the window tests deploy their own adapters.
const MAX_FLUID_POSITIONS = 32n;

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
        deployer.address,
        100n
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
        deployer.address,
        100n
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

    it('deploy rejects a token Aave has not listed (zero aToken)', async () => {
      // A token deployed on this fork cannot be listed on real Aave, so its
      // reserve data reads back all-zero. The constructor must refuse it rather
      // than cache a zero aToken and blind every balance read via balanceOf(0).
      const unlisted = await deployContract<TokenMock>('TokenMock', ['Unlisted', 'UNL', 8], false);
      // Any contract exposing `token()` stands in for the registry the adapter reads.
      const standIn = await deployContract<BsaDepositAdapterMock>(
        'BsaDepositAdapterMock',
        [await unlisted.getAddress(), 'stand-in'],
        false
      );
      const factory = await ethers.getContractFactory('AAVEv3ProtocolAdapter');
      await expect(factory.deploy(await standIn.getAddress(), aaveV3Address, 'aave3')).to.be.revertedWithCustomError(
        factory,
        'ZeroAddress'
      );
      // ...whereas the listed asset above cached a live aToken
      expect(await aave3Adapter.spToken()).to.not.equal(ethers.ZeroAddress);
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

    it('getReserve() puts underlying and hub where the adapter reads them', async () => {
      // The adapter decodes only the two leading fields, so this pins the shape it
      // depends on: were a spoke to move them, or to return a shorter tuple, the
      // decode would take garbage or revert at deployment. The trailing fields are
      // not decoded by the adapter, but their order is asserted below against
      // getReserveConfig, which reports the same values independently.
      const selector = ethers.id('getReserve(uint256)').slice(0, 10);
      for (const spoke of wbtcSpokes) {
        const raw = await ethers.provider.call({
          to: spoke.address,
          data: selector + ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [spoke.id]).slice(2)
        });
        // one 32-byte word per field: any change here means the layout moved
        expect((raw.length - 2) / 64).to.be.eq(7, `${spoke.name}: unexpected word count`);

        const reserve = await ((await ethers.getContractAt('ISpoke', spoke.address)) as ISpoke).getReserve(spoke.id);
        expect(reserve.underlying).to.be.eq(wrappedBtcAddress, `${spoke.name}: underlying`);
        expect([coreHubAddress, plusHubAddress, primeHubAddress]).to.include(reserve.hub, `${spoke.name}: hub`);

        // The canonical trailing order, as documented on ReservePrefix. getReserveConfig
        // reports collateralRisk and the four booleans separately, so it decides the
        // order independently of any assumption made here.
        const [, , , decimals, collateralRisk, flags] = ethers.AbiCoder.defaultAbiCoder().decode(
          ['address', 'address', 'uint16', 'uint8', 'uint24', 'uint8', 'uint32'],
          raw
        );
        const config = await (
          await ethers.getContractAt(
            [
              'function getReserveConfig(uint256) view returns (tuple(uint24 collateralRisk, bool paused, bool frozen, bool borrowable, bool receiveSharesEnabled))'
            ],
            spoke.address
          )
        ).getReserveConfig(spoke.id);
        expect(decimals).to.be.eq(8n, `${spoke.name}: WBTC decimals`);
        expect(collateralRisk).to.be.eq(config.collateralRisk, `${spoke.name}: collateralRisk`);
        // flags packs those booleans, lowest bit first
        const packed =
          (config.paused ? 1 : 0) |
          (config.frozen ? 2 : 0) |
          (config.borrowable ? 4 : 0) |
          (config.receiveSharesEnabled ? 8 : 0);
        expect(flags).to.be.eq(BigInt(packed), `${spoke.name}: flags`);
      }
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

    // The adapter reports the loan side when the SAR asset is the market's loan
    // token. No mainnet market lends WBTC at the forked block, so one is created
    // here with the same (enabled) IRM and LLTV and a fixed-price oracle.
    describe('loan side', () => {
      const supplied = 10_0000n;
      const collateral = 10_0000n;
      const borrowed = 5_0000n;

      let loanMarket: {
        loanToken: string;
        collateralToken: string;
        oracle: string;
        irm: string;
        lltv: bigint;
      };
      let loanAdapter: MorphoProtocolAdapter & Addressable;
      let loanMarketId: string;
      let entrySnapshot: Awaited<ReturnType<typeof takeSnapshot>>;

      before(async function () {
        // The suites that follow read live positions and assert exact balances,
        // which the blocks mined here would shift. Roll the fork back afterwards.
        entrySnapshot = await takeSnapshot();

        const base = await morpho.idToMarketParams(wbtcMarketId);
        // 1e36 == ORACLE_PRICE_SCALE; cbBTC and WBTC share 8 decimals, so this
        // prices the collateral 1:1 against the loan asset.
        const oracle = await deployContract('MockMorphoOracle', [10n ** 36n], false);
        loanMarket = {
          loanToken: wrappedBtcAddress,
          collateralToken: coinbaseWrappedBtcAddress,
          oracle: await oracle.getAddress(),
          irm: base.irm,
          lltv: base.lltv
        };
        await morpho.connect(deployer).createMarket(loanMarket);
        loanMarketId = ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ['address', 'address', 'address', 'address', 'uint256'],
            [loanMarket.loanToken, loanMarket.collateralToken, loanMarket.oracle, loanMarket.irm, loanMarket.lltv]
          )
        );

        // `sar`'s asset is WBTC, which is this market's loan token
        loanAdapter = (await deployContract<MorphoProtocolAdapter>(
          'MorphoProtocolAdapter',
          [sar, morpho.address, 'morpho loan-side adapter', loanMarket],
          false
        )) as MorphoProtocolAdapter & Addressable;
        loanAdapter.address = await loanAdapter.getAddress();
        expect(await loanAdapter.isCollateralSide()).to.be.false;
      });

      after(async function () {
        await entrySnapshot.restore();
      });

      it('get deposited when there is nothing in', async () => {
        expect(await loanAdapter.deposited(wbtcHolder.address)).to.be.eq(0n);
      });

      it('deposit is reported as supplied assets, not as collateral', async () => {
        await wbtc.connect(wbtcHolder).approve(loanAdapter.address, supplied);
        await loanAdapter.connect(wbtcHolder).deposit(wbtcHolder.address, supplied, '0x');

        const position = await morpho.position(loanMarketId, wbtcHolder.address);
        expect(position.supplyShares).to.be.gt(0n);
        expect(position.collateral).to.be.eq(0n);
        expect(await loanAdapter.deposited(wbtcHolder.address)).to.be.closeTo(supplied, 1n);
      });

      it('a borrower holds no supplied assets', async () => {
        await cbbtc.connect(cbbtcHolder).approve(morpho.address, collateral);
        await morpho.connect(cbbtcHolder).supplyCollateral(loanMarket, collateral, cbbtcHolder.address, '0x');
        await morpho.connect(cbbtcHolder).borrow(loanMarket, borrowed, 0n, cbbtcHolder.address, cbbtcHolder.address);

        const position = await morpho.position(loanMarketId, cbbtcHolder.address);
        expect(position.supplyShares).to.be.eq(0n);
        expect(position.borrowShares).to.be.gt(0n);
        // borrow shares are debt, not a balance the registry controls
        expect(await loanAdapter.deposited(cbbtcHolder.address)).to.be.eq(0n);
      });

      it('deposited() prices shares against virtually accrued totals, exactly as Morpho will realize them', async () => {
        // Morpho's stored totals refresh only on state-changing calls, so between
        // them the same shares convert to fewer assets than the position is worth.
        // Compare, at one timestamp, the read with NO interaction against the read
        // right after Morpho realizes the accrual: they must agree to the wei.
        const at = (await time.latest()) + 30 * 24 * 60 * 60;

        const snap = await takeSnapshot();
        await time.setNextBlockTimestamp(at);
        await morpho.connect(deployer).accrueInterest(loanMarket);
        const realized = await loanAdapter.deposited(wbtcHolder.address);
        // guard against a vacuous 0 == 0: the holder must actually hold a position
        expect(realized).to.be.gt(0n);
        await snap.restore();

        // same timestamp, storage totals still stale — no accrueInterest, no supply/withdraw
        await time.increaseTo(at);
        const live = await loanAdapter.deposited(wbtcHolder.address);
        expect(live).to.be.eq(realized);

        // ...and converting against the stale stored totals would have understated it
        const [supplyShares] = await morpho.position(loanMarketId, wbtcHolder.address);
        const stale = await morpho.market(loanMarketId);
        // Morpho's toAssetsDown: shares * (totalAssets + 1) / (totalShares + 1e6)
        const staleAssets = (supplyShares * (stale.totalSupplyAssets + 1n)) / (stale.totalSupplyShares + 1_000_000n);
        expect(staleAssets).to.be.lt(live);
      });

      it('deposited grows as the market accrues interest', async () => {
        const before = await loanAdapter.deposited(wbtcHolder.address);
        await time.increase(30 * 24 * 60 * 60);
        await morpho.connect(deployer).accrueInterest(loanMarket);

        // the sole supplier earns the whole month of interest on the borrow
        expect(await loanAdapter.deposited(wbtcHolder.address)).to.be.gt(before);
      });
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
        [sar, fluidResolverAddress, fluidVaultT1Address, 'fluid adapter', MAX_FLUID_POSITIONS],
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

    it('deposited() survives a reverting positionByNftId via the oracle-free raw fallback', async () => {
      // positionByNftId assembles a full vault snapshot, including an oracle read
      // that can revert. A resolver double that reverts there but forwards the raw
      // storage views drives the adapter's fallback against real vault storage.
      const revertingResolver = await deployContract<FluidResolverRevertingMock>(
        'FluidResolverRevertingMock',
        [fluidResolverAddress],
        false
      );
      const fallbackAdapter = (await deployContract<FluidProtocolT1Adapter>(
        'FluidProtocolT1Adapter',
        [sar, await revertingResolver.getAddress(), fluidVaultT1Address, 'fluid adapter', MAX_FLUID_POSITIONS],
        false
      )) as FluidProtocolT1Adapter & Addressable;

      // The primary path is unavailable on this resolver...
      await expect(revertingResolver.positionByNftId(1n)).to.be.revertedWith('oracle unavailable');
      // ...yet the read does not blind: the raw BigMath decode scaled by the vault's
      // exchange price reproduces the real resolver's figure exactly.
      const expected = await fluidAdapter.deposited(wbtcHolder.address);
      expect(expected).to.be.gt(0n);
      expect(await fallbackAdapter.deposited(wbtcHolder.address)).to.be.eq(expected);
    });

    it('deposit refuses a recipient that cannot receive the position NFT', async () => {
      // The position NFT *is* control of the collateral: handing it to a contract
      // that cannot take delivery of it would leave the position unmanageable and
      // the deposit silently trapped. Fluid's factory reverts with empty
      // returndata here, hence the untyped assertion.
      const stranger = await deployContract('MintableERC20', [], false); // no ERC-721 hook
      const recipient = await stranger.getAddress();
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);

      await expect(fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x')).to.be.reverted;

      // nothing was opened, so the registry falls back to transferring tokens
      expect(await fluidAdapter.deposited(recipient)).to.be.eq(0n);
      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(0n);
    });

    it('deposit hands the position to a contract that can receive it', async () => {
      const holder = await deployContract('ERC721HolderMock', [], false);
      const recipient = await holder.getAddress();
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);

      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');

      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount, 1n);
    });

    it("deposit returns only this call's leftover, never a pre-existing balance", async () => {
      // The sweep returns the delta this deposit did not apply, not the whole
      // balance — otherwise anyone could call deposit() and pocket tokens sent
      // to the adapter by accident. A stray balance stands in for that.
      const amount = 10_0000n;
      const stray = 777n;
      await wbtc.connect(wbtcHolder).transfer(fluidAdapter.address, stray);
      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(stray);

      const recipient = await (await deployContract('ERC721HolderMock', [], false)).getAddress();
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      // this vault applies the full amount, so nothing comes back; the stray stays put
      await expect(fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x')).to.changeTokenBalance(
        wbtc,
        wbtcHolder,
        -amount
      );

      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(stray);
      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount, 1n);
    });

    it('deposit tops up the existing position instead of opening another', async () => {
      // Reading a position costs ~1.4e5 gas, so one position per deposit would grow
      // `deposited()` without bound and eventually take the registry's
      // currentBalance / isImbalanced / rebalance past the block gas limit with it.
      const resolver = await ethers.getContractAt('IFluidVaultResolver', fluidResolverAddress);
      const holder = await deployContract('ERC721HolderMock', [], false);
      const recipient = await holder.getAddress();
      const amount = 10_0000n;

      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');
      const [firstId, ...extra] = await resolver.positionsNftIdOfUser(recipient);
      expect(extra).to.be.empty;
      const gasWithOnePosition = await fluidAdapter.deposited.estimateGas(recipient);

      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');

      // same NFT, twice the collateral, and reading it costs exactly what it did
      expect([...(await resolver.positionsNftIdOfUser(recipient))]).to.deep.equal([firstId]);
      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount * 2n, 2n);
      expect(await fluidAdapter.deposited.estimateGas(recipient)).to.be.eq(gasWithOnePosition);
    });

    it('deposit opens a fresh position rather than top up one carrying debt', async () => {
      // Fluid position NFTs are transferable, so an attacker can borrow against a
      // position and send it to the depositor; topping that up would add the
      // collateral to someone else's debt. The recipient here is an EOA so it owns
      // the NFT and can draw debt, standing in for such a gifted position.
      const resolver = await ethers.getContractAt('IFluidVaultResolver', fluidResolverAddress);
      const vault = await ethers.getContractAt('IFluidVaultT1', fluidVaultT1Address);
      const recipient = wbtcHolder.address;
      const collateral = 1_000_0000n; // 0.1 WBTC, generous so a small borrow stays healthy

      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, collateral);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, collateral, '0x');
      const [debtPos, ...none] = await resolver.positionsNftIdOfUser(recipient);
      expect(none).to.be.empty;

      // the owner draws debt against its own position
      await vault.connect(wbtcHolder).operate(debtPos, 0, 10_0000n, wbtcHolder.address);
      expect((await resolver.positionByNftId(debtPos)).borrow).to.be.gt(0n);
      const debtPosSupply = (await resolver.positionByNftId(debtPos)).supply;

      // a further deposit must not land in the debt position: a new one is opened
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');

      const ids = await resolver.positionsNftIdOfUser(recipient);
      expect(ids.length).to.be.eq(2, 'a second, debt-free position should have been opened');
      const freshPos = ids.find((id: bigint) => id !== debtPos)!;
      // the debt position was left untouched, the fresh one holds the new collateral
      expect((await resolver.positionByNftId(debtPos)).supply).to.be.eq(debtPosSupply);
      expect((await resolver.positionByNftId(freshPos)).borrow).to.be.eq(0n);
      expect((await resolver.positionByNftId(freshPos)).supply).to.be.closeTo(amount, 1n);
    });
  });

  describe('Fluid position window', () => {
    // Fluid lists a user's positions across every vault, so the list is not
    // something the adapter can bound: the depositor opens positions themselves and
    // anyone may transfer more in. `deposited()` therefore scans at most
    // `maxPositions` ids, and deposits are confined to that same window so the
    // registry can always see the collateral this adapter placed.
    let resolver: IFluidVaultResolver;
    let recipient: string;

    const deployT1 = async (maxPositions: bigint) =>
      (await deployContract<FluidProtocolT1Adapter>(
        'FluidProtocolT1Adapter',
        [sar, fluidResolverAddress, fluidVaultT1Address, 'fluid adapter', maxPositions],
        false
      )) as FluidProtocolT1Adapter & Addressable;

    const depositVia = async (adapter: FluidProtocolT1Adapter & Addressable, to: string, amount: bigint) => {
      await wbtc.connect(wbtcHolder).approve(await adapter.getAddress(), amount);
      return adapter.connect(wbtcHolder).deposit(to, amount, '0x');
    };

    before(async function () {
      resolver = (await ethers.getContractAt('IFluidVaultResolver', fluidResolverAddress)) as IFluidVaultResolver;
      recipient = await (await deployContract('ERC721HolderMock', [], false)).getAddress();
    });

    it('constructor rejects a zero limit', async () => {
      await expect(deployT1(0n)).to.be.revertedWithCustomError(await deployT1(1n), 'ZeroMaxPositions');
    });

    it('counts the position it deposited into even when the window is full', async () => {
      const adapter = await deployT1(1n);
      const amount = 10_0000n;
      await depositVia(adapter, recipient, amount);
      expect([...(await resolver.positionsNftIdOfUser(recipient))]).to.have.length(1);
      expect(await adapter.deposited(recipient)).to.be.closeTo(amount, 1n);

      // a second deposit tops up that same position, which sits at index 0 and so
      // stays inside a window of one
      await depositVia(adapter, recipient, amount);
      expect([...(await resolver.positionsNftIdOfUser(recipient))]).to.have.length(1);
      expect(await adapter.deposited(recipient)).to.be.closeTo(amount * 2n, 2n);
    });

    it('refuses a deposit it could not report, so the registry can fall back', async () => {
      // the recipient already holds one position (from the test above), filling a
      // window of one; a new position in this vault would be appended past it and
      // never counted, which would understate the account for good
      const t3 = (await deployContract<FluidProtocolT3Adapter>(
        'FluidProtocolT3Adapter',
        [sar, fluidResolverAddress, fluidVaultT3Address, 'fluid adapter', 1n],
        false
      )) as FluidProtocolT3Adapter & Addressable;
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(await t3.getAddress(), amount);

      // prettier-ignore
      await expect(t3.connect(wbtcHolder).deposit(recipient, amount, '0x'))
        .to.be.revertedWithCustomError(t3, 'TooManyPositions')
        .withArgs(1n);

      // room for it: the T3 position lands at index 1 and is inside the window
      const roomier = (await deployContract<FluidProtocolT3Adapter>(
        'FluidProtocolT3Adapter',
        [sar, fluidResolverAddress, fluidVaultT3Address, 'fluid adapter', 2n],
        false
      )) as FluidProtocolT3Adapter & Addressable;
      await wbtc.connect(wbtcHolder).approve(await roomier.getAddress(), amount);
      await roomier.connect(wbtcHolder).deposit(recipient, amount, '0x');
      expect([...(await resolver.positionsNftIdOfUser(recipient))]).to.have.length(2);
      expect(await roomier.deposited(recipient)).to.be.closeTo(amount, 1n);
    });

    it('bounds the gas of deposited() by the window', async () => {
      // the recipient now holds two ids: one in each vault
      const wide = await deployT1(32n);
      const narrow = await deployT1(1n);
      expect(await narrow.deposited.estimateGas(recipient)).to.be.lessThan(await wide.deposited.estimateGas(recipient));
      // and the narrow one still reports its own vault's position in full
      expect(await narrow.deposited(recipient)).to.be.eq(await wide.deposited(recipient));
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
        [sar, fluidResolverAddress, fluidVaultT3Address, 'fluid adapter', MAX_FLUID_POSITIONS],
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

    it('deposited() survives a reverting positionByNftId via the oracle-free raw fallback', async () => {
      // Same guarantee as T1: the base adapter's fallback is shared, and the T3
      // vault's position word uses the same layout, so the raw decode must match.
      const revertingResolver = await deployContract<FluidResolverRevertingMock>(
        'FluidResolverRevertingMock',
        [fluidResolverAddress],
        false
      );
      const fallbackAdapter = (await deployContract<FluidProtocolT3Adapter>(
        'FluidProtocolT3Adapter',
        [sar, await revertingResolver.getAddress(), fluidVaultT3Address, 'fluid adapter', MAX_FLUID_POSITIONS],
        false
      )) as FluidProtocolT3Adapter & Addressable;

      await expect(revertingResolver.positionByNftId(1n)).to.be.revertedWith('oracle unavailable');
      const expected = await fluidAdapter.deposited(wbtcHolder.address);
      expect(expected).to.be.gt(0n);
      expect(await fallbackAdapter.deposited(wbtcHolder.address)).to.be.eq(expected);
    });

    it('deposit refuses a recipient that cannot receive the position NFT', async () => {
      // The position NFT *is* control of the collateral: handing it to a contract
      // that cannot take delivery of it would leave the position unmanageable and
      // the deposit silently trapped. Fluid's factory reverts with empty
      // returndata here, hence the untyped assertion.
      const stranger = await deployContract('MintableERC20', [], false); // no ERC-721 hook
      const recipient = await stranger.getAddress();
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);

      await expect(fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x')).to.be.reverted;

      // nothing was opened, so the registry falls back to transferring tokens
      expect(await fluidAdapter.deposited(recipient)).to.be.eq(0n);
      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(0n);
    });

    it('deposit hands the position to a contract that can receive it', async () => {
      const holder = await deployContract('ERC721HolderMock', [], false);
      const recipient = await holder.getAddress();
      const amount = 10_0000n;
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);

      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');

      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount, 1n);
    });

    it("deposit returns only this call's leftover, never a pre-existing balance", async () => {
      // The sweep returns the delta this deposit did not apply, not the whole
      // balance — otherwise anyone could call deposit() and pocket tokens sent
      // to the adapter by accident. A stray balance stands in for that.
      const amount = 10_0000n;
      const stray = 777n;
      await wbtc.connect(wbtcHolder).transfer(fluidAdapter.address, stray);
      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(stray);

      const recipient = await (await deployContract('ERC721HolderMock', [], false)).getAddress();
      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      // this vault applies the full amount, so nothing comes back; the stray stays put
      await expect(fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x')).to.changeTokenBalance(
        wbtc,
        wbtcHolder,
        -amount
      );

      expect(await wbtc.balanceOf(fluidAdapter.address)).to.be.eq(stray);
      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount, 1n);
    });

    it('deposit tops up the existing position instead of opening another', async () => {
      // Reading a position costs ~1.4e5 gas, so one position per deposit would grow
      // `deposited()` without bound and eventually take the registry's
      // currentBalance / isImbalanced / rebalance past the block gas limit with it.
      const resolver = await ethers.getContractAt('IFluidVaultResolver', fluidResolverAddress);
      const holder = await deployContract('ERC721HolderMock', [], false);
      const recipient = await holder.getAddress();
      const amount = 10_0000n;

      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');
      const [firstId, ...extra] = await resolver.positionsNftIdOfUser(recipient);
      expect(extra).to.be.empty;
      const gasWithOnePosition = await fluidAdapter.deposited.estimateGas(recipient);

      await wbtc.connect(wbtcHolder).approve(fluidAdapter.address, amount);
      await fluidAdapter.connect(wbtcHolder).deposit(recipient, amount, '0x');

      // same NFT, twice the collateral, and reading it costs exactly what it did
      expect([...(await resolver.positionsNftIdOfUser(recipient))]).to.deep.equal([firstId]);
      expect(await fluidAdapter.deposited(recipient)).to.be.closeTo(amount * 2n, 2n);
      expect(await fluidAdapter.deposited.estimateGas(recipient)).to.be.eq(gasWithOnePosition);
    });
  });
});
