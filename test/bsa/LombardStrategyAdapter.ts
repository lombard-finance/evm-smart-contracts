import { ethers, network, upgrades } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { anyValue } from '@nomicfoundation/hardhat-chai-matchers/withArgs';
import {
  Addressable,
  calculateStorageSlot,
  deployContract,
  deployContractWithExternalLibs,
  encode,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  impersonateWithEth,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  NEW_VALSET,
  randomBigInt,
  Signer,
  UNLIMITED_MINTER_CONFIG
} from '../helpers';
import {
  deliverUtxoData,
  dstAddress,
  RECIPIENT_ADDRESS,
  signatures3,
  tweak,
  txId,
  unlockAddressScript,
  vout
} from './helpers';
import {
  BsaAssets,
  ChainlinkFeedMock,
  Consortium,
  DirectConverter,
  LombardStrategyAdapter,
  Mailbox,
  MultiAssetWithAsyncRedemptionStrategy,
  NativeLBTC,
  SarConfig,
  SmartAccountsRegistry
} from '../../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';

const SLIPPAGE_BPS = 0n;
const ADAPTER_NAME = 'Lombard Strategy';

// Moderate fees configured on the strategy (basis points).
const DEPOSIT_FEE_BPS = 50; // 0.5%
const MANAGEMENT_FEE_BPS = 200; // 2%
const PERFORMANCE_FEE_BPS = 1000; // 10%
const REDEEM_FEE_BPS = 50; // 0.5%

describe('LombardStrategyAdapter', function () {
  let _: Signer,
    owner: Signer,
    treasury: Signer,
    operator: Signer,
    defiAdmin: Signer,
    relayer: Signer,
    notary1: Signer,
    notary2: Signer;
  let recipient: HardhatEthersSigner;

  let consortium: Consortium & Addressable;
  let nativeLbtc: NativeLBTC & Addressable;
  let mailbox: Mailbox & Addressable;
  let sarConfig: SarConfig & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let converter: DirectConverter & Addressable;
  let strategy: MultiAssetWithAsyncRedemptionStrategy & Addressable;
  let adapter: LombardStrategyAdapter & Addressable;
  let sarBytes: string;
  let snapshot: SnapshotRestorer;

  async function depositThroughBsa(lockTxId: string, amount: bigint, defiAdapter: string = ethers.ZeroAddress) {
    return deliverUtxoData(
      sar,
      operator,
      mailbox,
      lockTxId,
      vout,
      amount,
      dstAddress,
      defiAdapter,
      tweak,
      signatures3,
      unlockAddressScript,
      sarBytes,
      [notary1, notary2],
      [true, true],
      relayer
    );
  }

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [_, owner, treasury, operator, defiAdmin, relayer, notary1, notary2] = await getSignersWithPrivateKeys();
    recipient = await impersonateWithEth(RECIPIENT_ADDRESS);

    consortium = await deployContract<Consortium & Addressable>('Consortium', [owner.address], true, {
      initializer: 'initialize',
      unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order']
    });
    consortium.address = await consortium.getAddress();
    await consortium
      .connect(owner)
      .setInitialValidatorSet(
        getPayloadForAction([1, [notary1.publicKey, notary2.publicKey], [1, 1], 2, 1], NEW_VALSET)
      );

    nativeLbtc = await deployContract<NativeLBTC & Addressable>(
      'NativeLBTC',
      [
        await consortium.getAddress(),
        treasury.address,
        'Native LBTC name',
        'nativeLbtcSymbol',
        owner.address,
        0n //owner delay
      ],
      true,
      true
    );
    nativeLbtc.address = await nativeLbtc.getAddress();

    mailbox = await deployContract<Mailbox & Addressable>(
      'Mailbox',
      [owner.address, consortium.address, 0n, 0n],
      true,
      {
        initializer: 'initialize',
        unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order']
      }
    );
    mailbox.address = await mailbox.getAddress();
    await mailbox.connect(owner).grantRole(await mailbox.TREASURER_ROLE(), treasury);
    await mailbox.connect(owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);

    // SmartAccountsRegistry (+ SarConfig)
    const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
    sarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
      'SarConfig',
      [owner.address, 0n, operator.address],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    sarConfig.address = await sarConfig.getAddress();
    sar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
      'SmartAccountsRegistry',
      [
        owner.address,
        0n,
        mailbox.address,
        nativeLbtc.address,
        LEDGER_CHAIN_ID,
        sarConfig.address,
        treasury.address,
        100n
      ],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MANAGER_ROLE(), owner);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);
    await nativeLbtc.connect(owner).setMinterLimit(sar.address, UNLIMITED_MINTER_CONFIG);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), operator.address);
    await sar.connect(owner).grantRole(await sar.DEFI_ADMIN_ROLE(), defiAdmin.address);
    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), 0, 0, 1);

    // Strategy accounted in LBTC: asset == sar.token(), DirectConverter (1:1) for LBTC deposits.
    const blocklistFactory = await ethers.getContractFactory('BlocklistOracle');
    const blocklistOracle = await upgrades.deployProxy(blocklistFactory, [0, owner.address], {
      initializer: 'initialize',
      unsafeAllow: ['constructor']
    });
    await blocklistOracle.waitForDeployment();
    converter = (await deployContract<DirectConverter>('DirectConverter', [], false)) as DirectConverter & Addressable;
    converter.address = await converter.getAddress();
    strategy = (await deployContract<MultiAssetWithAsyncRedemptionStrategy>('MultiAssetWithAsyncRedemptionStrategy', [
      'Lombard Strategy Shares',
      'lsSTRAT',
      nativeLbtc.address,
      8,
      owner.address,
      0,
      treasury.address,
      await blocklistOracle.getAddress()
    ])) as MultiAssetWithAsyncRedemptionStrategy & Addressable;
    strategy.address = await strategy.getAddress();
    await strategy.connect(owner).grantRole(await strategy.MANAGER_ROLE(), owner.address);
    await strategy.connect(owner).grantRole(await strategy.PAY_REDEMPTIONS_ROLE(), owner.address);
    await strategy.connect(owner).grantRole(await strategy.TRANSFERS_PAUSER_ROLE(), owner.address);
    await strategy.connect(owner).setFeeTreasury(treasury.address);
    // Base state has no fees; each test enables only the fee it exercises.
    await strategy.connect(owner).addDepositAsset(nativeLbtc.address, converter.address, 0);

    // Adapter + registration (registration auto-approves the adapter to pull LBTC from the SAR).
    adapter = (await deployContract<LombardStrategyAdapter>(
      'LombardStrategyAdapter',
      [strategy.address, sar.address, SLIPPAGE_BPS, ADAPTER_NAME],
      false
    )) as LombardStrategyAdapter & Addressable;
    adapter.address = await adapter.getAddress();
    await sar.connect(defiAdmin).addDefiProtocol(adapter.address);

    snapshot = await takeSnapshot();
  });

  describe('Deployment', function () {
    before(async function () {
      await snapshot.restore();
    });

    it('strategy() returns the strategy', async function () {
      expect(await adapter.strategy()).to.be.equal(strategy.address);
    });

    it('token() matches the SAR token', async function () {
      expect(await adapter.token()).to.be.equal(nativeLbtc.address);
      expect(await adapter.token()).to.be.equal(await sar.token());
    });

    it('name() returns the configured name', async function () {
      expect(await adapter.name()).to.be.equal(ADAPTER_NAME);
    });

    it('slippageBps() returns the configured slippage', async function () {
      expect(await adapter.slippageBps()).to.be.equal(SLIPPAGE_BPS);
    });

    it('is registered as a defi protocol on the SAR', async function () {
      expect(await sar.getDefiProtocol(0)).to.be.equal(adapter.address);
    });
  });

  describe('constructor', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    it('reverts on zero strategy', async function () {
      await expect(
        deployContract('LombardStrategyAdapter', [ethers.ZeroAddress, sar.address, SLIPPAGE_BPS, ADAPTER_NAME], false)
      ).to.be.revertedWithCustomError(adapter, 'ZeroAddressStrategy');
    });

    it('reverts on zero smart accounts registry', async function () {
      await expect(
        deployContract(
          'LombardStrategyAdapter',
          [strategy.address, ethers.ZeroAddress, SLIPPAGE_BPS, ADAPTER_NAME],
          false
        )
      ).to.be.revertedWithCustomError(adapter, 'ZeroAddressSmartAccountsRegistry');
    });

    it('reverts when slippage exceeds 100%', async function () {
      await expect(
        deployContract('LombardStrategyAdapter', [strategy.address, sar.address, 10_001n, ADAPTER_NAME], false)
      ).to.be.revertedWithCustomError(adapter, 'SlippageTooHigh');
    });

    it('reverts when strategy asset differs from SAR token', async function () {
      const otherStrategy = await deployContract<MultiAssetWithAsyncRedemptionStrategy>(
        'MultiAssetWithAsyncRedemptionStrategy',
        [
          'Other',
          'OTH',
          await converter.getAddress(), // any non-LBTC address as the strategy asset
          8,
          owner.address,
          0,
          treasury.address,
          await strategy.blocklistOracle()
        ]
      );
      await expect(
        deployContract(
          'LombardStrategyAdapter',
          [await otherStrategy.getAddress(), sar.address, SLIPPAGE_BPS, ADAPTER_NAME],
          false
        )
      ).to.be.revertedWithCustomError(adapter, 'UnexpectedToken');
    });
  });

  describe('Deposited amount through lifecycle', function () {
    // Steps share state and run in order against a single random deposit (no per-test restore).
    let amount: bigint;
    let requestId: bigint;

    before(async function () {
      await snapshot.restore();
      amount = randomBigInt(6);
    });

    it('reports zero deposited before any deposit', async function () {
      expect(await adapter.deposited(recipient.address)).to.be.equal(0n);
      expect(await sar.currentBalance(recipient.address)).to.be.equal(0n);
    });

    it('deposits a random amount through BSA into the strategy', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      await expect(depositThroughBsa(txId, amount, adapter.address))
        .to.emit(sar, 'LockActivatedDeposited')
        .withArgs(recipient.address, adapter.address, amount, anyValue);

      // No fees in the base state: the full amount is forwarded into the strategy.
      expect(await nativeLbtc.totalSupply()).to.be.equal(totalSupplyBefore + amount);
      expect(await nativeLbtc.balanceOf(sar.address)).to.be.equal(0n);
      expect(await nativeLbtc.balanceOf(adapter.address)).to.be.equal(0n);
      expect(await nativeLbtc.balanceOf(strategy.address)).to.be.equal(amount);
      expect(await strategy.balanceOf(recipient.address)).to.be.equal(amount);
      expect(await adapter.deposited(recipient.address)).to.be.equal(amount);
      expect(await sar.isImbalanced(recipient.address)).to.be.false;
    });

    it('requestRedeem() moves the position into pendingAssets, leaving deposited() unchanged', async function () {
      requestId = await strategy.connect(recipient).requestRedeem.staticCall(amount, recipient.address);
      await strategy.connect(recipient).requestRedeem(amount, recipient.address);

      // Shares are burned but the underlying is now owed back, so deposited() still reflects it.
      expect(await strategy.balanceOf(recipient.address)).to.be.equal(0n);
      expect(await strategy.pendingAssetsOf(recipient.address)).to.be.equal(amount);
      expect(await adapter.deposited(recipient.address)).to.be.equal(amount);
      expect(await sar.isImbalanced(recipient.address)).to.be.false;
    });

    it('fulfillRedeemRequests() settles the request and zeroes deposited()', async function () {
      const recipientLbtcBefore = await nativeLbtc.balanceOf(recipient.address);
      await strategy.connect(owner).fulfillRedeemRequests([requestId]);

      // Underlying is paid out to the recipient; nothing remains pending or deposited.
      expect((await nativeLbtc.balanceOf(recipient.address)) - recipientLbtcBefore).to.be.equal(amount);
      expect(await strategy.pendingAssetsOf(recipient.address)).to.be.equal(0n);
      expect(await adapter.deposited(recipient.address)).to.be.equal(0n);
      // The underlying is back in the recipient's wallet, which the SAR still counts as a
      // controlled balance, so the account remains balanced.
      expect(await sar.isImbalanced(recipient.address)).to.be.false;
    });

    it('pausing the strategy does not change deposited()', async function () {
      const depositedBefore = await adapter.deposited(recipient.address);

      await strategy.connect(owner).pause();
      expect(await strategy.paused()).to.be.true;
      expect(await adapter.deposited(recipient.address)).to.be.equal(depositedBefore);
    });
  });

  describe('Imbalance after deposit per fee type', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    const cases: { name: string; enable: () => Promise<unknown>; imbalanced: boolean }[] = [
      {
        name: 'deposit fee',
        enable: () => strategy.connect(owner).setDepositFeeBps(nativeLbtc.address, DEPOSIT_FEE_BPS),
        imbalanced: true
      },
      {
        name: 'management fee',
        enable: () => strategy.connect(owner).setManagementFeeBps(MANAGEMENT_FEE_BPS),
        imbalanced: false
      },
      {
        name: 'performance fee',
        enable: () => strategy.connect(owner).setPerformanceFeeBps(PERFORMANCE_FEE_BPS, treasury.address, false),
        imbalanced: false
      },
      {
        name: 'redeem fee',
        enable: () => strategy.connect(owner).setRedeemFeeBps(REDEEM_FEE_BPS),
        imbalanced: false
      }
    ];

    cases.forEach(({ name, enable, imbalanced }) => {
      it(`isImbalanced() is ${imbalanced} with only a ${name}`, async function () {
        await enable();
        await depositThroughBsa(txId, 100_000n, adapter.address);
        expect(await sar.isImbalanced(recipient.address)).to.be.equal(imbalanced);
      });
    });
  });

  describe('Deposited amount under share-conversion rounding', function () {
    const ONE_SHARE = 10n ** 8n; // 10 ** strategy decimals()
    const amount = ONE_SHARE;
    const ppsValues = [
      ONE_SHARE - 1n, // first
      ONE_SHARE, // 2nd
      ONE_SHARE + 1n,
      ONE_SHARE + 2n,
      ONE_SHARE + 3n,
      ONE_SHARE + 7n,
      111111111n
    ];
    const rows: Record<string, string>[] = [];
    let ppsSlot: string;

    beforeEach(async function () {
      await snapshot.restore();
      await sar.connect(owner).changeRebalanceThreshold(100n);
      const base = calculateStorageSlot('lombardfinance.storage.StrategyBaseUpgradeable');
      ppsSlot = ethers.toBeHex(base + 2n, 32); // pricePerShare slot
    });

    after(function () {
      console.table(rows);
    });

    ppsValues.forEach(pps => {
      it(`pps=${pps} round trips without loss and keeps the account balanced`, async function () {
        // Force the price-per-share directly: postPricePerShare cannot run before any supply exists.
        await network.provider.send('hardhat_setStorageAt', [strategy.address, ppsSlot, ethers.toBeHex(pps, 32)]);
        expect(await strategy.pricePerShare()).to.be.equal(pps);

        await depositThroughBsa(txId, amount, adapter.address);

        const shares = await strategy.balanceOf(recipient.address);
        const deposited = await adapter.deposited(recipient.address);
        const imbalance = (await sar.getImbalances([recipient.address]))[0];
        rows.push({
          pps: pps.toString(),
          assets: amount.toString(),
          shares: shares.toString(),
          deposited: deposited.toString(),
          imbalance: imbalance.toString()
        });

        expect(await sar.isImbalanced(recipient.address)).to.be.false;
      });
    });
  });

  describe('Deposit fallback to direct mint', function () {
    const ONE_SHARE = 10n ** 8n;

    beforeEach(async function () {
      await snapshot.restore();
    });

    it('when deposits are paused', async function () {
      await strategy.connect(owner).grantRole(await strategy.STRATEGY_PAUSER_ROLE(), owner.address);
      await strategy.connect(owner).pauseDeposit();

      const supplyBefore = await nativeLbtc.totalSupply();
      // prettier-ignore
      await expect(depositThroughBsa(txId, ONE_SHARE, adapter.address))
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapter.address, ONE_SHARE, anyValue);

      expect(await nativeLbtc.totalSupply()).to.be.equal(supplyBefore + ONE_SHARE);
      expect(await nativeLbtc.balanceOf(recipient.address)).to.be.equal(ONE_SHARE);
      expect(await strategy.balanceOf(recipient.address)).to.be.equal(0n);
      expect(await adapter.deposited(recipient.address)).to.be.equal(0n);
    });

    it('when recipient is blocklisted', async function () {
      const oracle = await ethers.getContractAt('BlocklistOracle', await strategy.blocklistOracle());
      await oracle.connect(owner).blockAccount([recipient.address]);

      // prettier-ignore
      await expect(depositThroughBsa(txId, ONE_SHARE, adapter.address))
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapter.address, ONE_SHARE, anyValue);
      expect(await nativeLbtc.balanceOf(recipient.address)).to.be.equal(ONE_SHARE);
      expect(await strategy.balanceOf(recipient.address)).to.be.equal(0n);
    });
  });
});
