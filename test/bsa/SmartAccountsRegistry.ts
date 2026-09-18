import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { mine, takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { anyValue } from '@nomicfoundation/hardhat-chai-matchers/withArgs';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  BSA_LOCK_CONFIRMED_SELECTOR,
  BSA_LOCK_DISCARDED_MSG_SELECTOR,
  BTC_STAKING_MODULE_ADDRESS,
  calcFee,
  CHAIN_ID,
  deployContract,
  deployContractWithExternalLibs,
  e18,
  encode,
  getGMPPayload,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  impersonateWithEth,
  LEDGER_CALLER,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  NEW_VALSET,
  randomBigInt,
  randomHex,
  rawSign,
  Signer,
  signPayload,
  UNLIMITED_MINTER_CONFIG
} from '../helpers';
import {
  BsaAssets,
  BsaDepositAdapterMock,
  BsaReentrantRebalanceAdapterMock,
  Consortium,
  GMPBasculeV2,
  ISmartAccountsRegistry,
  Mailbox,
  NativeLBTC,
  NonPayableDepositorMock,
  RatioFeedMock,
  SarConfig,
  SmartAccountsRegistry
} from '../../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { SpentOnRebalanceEvent } from '../../typechain-types/contracts/bsa/interfaces/ISmartAccountsRegistry';
import { GMPUtils } from '../../typechain-types/contracts/bsa/SmartAccountsRegistry';
import {
  amount,
  BsaDepositKit,
  buildLockConfirmedPayload,
  createBsaDepositKit,
  deliverUtxoData,
  dstAddress,
  LockDiscardedAction,
  printMaxAndP95,
  RECIPIENT_ADDRESS,
  signature1,
  signature2,
  signature3,
  signatures3,
  toLockPendingSet,
  tweak,
  txId,
  txId2,
  unlockAddressScript,
  unlockAddressScript1,
  vout,
  WRONG_UTXO_STATUS_ERROR
} from './helpers';
import { exec } from 'node:child_process';
type LockPendingElementStruct =
  import('../../typechain-types/contracts/bsa/SmartAccountsRegistry').ISmartAccountsRegistry.LockPendingElementStruct;

describe('SmartAccountsRegistry', function () {
  let _: Signer,
    owner: Signer,
    treasury: Signer,
    minter: Signer,
    claimer: Signer,
    operator: Signer,
    pauser: Signer,
    notary1: Signer,
    notary2: Signer,
    signer1: Signer,
    rebalancer: Signer,
    defiAdmin: Signer;
  let recipient: HardhatEthersSigner;
  let nativeLbtc: NativeLBTC & Addressable;
  let snapshot: SnapshotRestorer;
  let consortium: Consortium & Addressable;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  // the linked library, needed to assert on errors it declares
  let bsaAssets: BsaAssets;
  let sarConfig: SarConfig & Addressable;
  let sarBytes: string;
  let depositKit: BsaDepositKit;

  const initialFee = 1234;
  const anchorValue = 330;
  const nonce = 1;

  // A utxo's outpoint-wide status, which `getUTXODetails` reports for the zero
  // address — there is no dedicated status getter.
  const utxoStatus = async (txIdArg: string, voutArg: number | bigint) =>
    (await sar.getUTXODetails(ethers.ZeroAddress, txIdArg, voutArg)).status;

  // Per-account status. Single-step and depositor registrations live here and
  // leave the outpoint unbound; only the Ledger's confirmation binds it.
  const utxoStatusByAccount = async (account: string, txIdArg: string, voutArg: number | bigint) =>
    (await sar.getUTXODetails(account, txIdArg, voutArg)).status;

  const REJECTED = 5; // UTXOStatus.Rejected
  const SIGNATURES_PENDING = 6; // UTXOStatus.SignaturesPending

  // Depositor UTXO registration, shared by every suite that drives the two-step flow.
  // 0.001 ETH per utxo, escrowed by the depositor on storeLockData
  const registrationFee = 10n ** 15n;
  // blocks the depositor must wait before rejecting settles the escrowed fee
  const registrationTimeLimit = 10n;
  // refunded per utxo when rejecting an already-completed pre-registration; the
  // rest of the escrow is kept back for the operator's signature-posting gas
  const registrationRefund = 10n ** 14n;

  const depositorElement = (vout: bigint) => ({ vout, value: amount });
  const completionElement = (vout: bigint) => ({
    vout,
    operatorUnlockSig: [randomHex(32), randomHex(32)] as [string, string],
    unlockingChallengeResolutionSig: [randomHex(32), randomHex(32)] as [string, string],
    rebalanceChallengeResolutionSig: [randomHex(32), randomHex(32)] as [string, string]
  });

  // Depositor-side half of the flow with the shared fixture values; tests vary the
  // vouts, and the sender when somebody registers an outpoint that is not theirs.
  // A registration is always for the caller's own account, so the sender is the
  // destination.
  const storeLockData = (
    vouts: bigint[],
    overrides: { tweak?: string; value?: bigint; sender?: HardhatEthersSigner } = {}
  ) => {
    const sender = overrides.sender ?? recipient;
    return sar.connect(sender).storeLockData(
      {
        txId,
        defiAddress: sender.address,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak: overrides.tweak ?? randomHex(112),
        unlockAddressScript,
        elements: vouts.map(vout => depositorElement(vout))
      },
      { value: overrides.value ?? registrationFee * BigInt(vouts.length) }
    );
  };

  // The operator's half: attaching the signatures to an account's pre-registration.
  const completeFor = (account: string, vout: bigint) =>
    sar.connect(operator).completeLockData({ txId, defiAddress: account, elements: [completionElement(vout)] });

  const setRegistrationParams = (
    fee = registrationFee,
    timeLimit = registrationTimeLimit,
    refund = registrationRefund
  ) => sar.connect(owner).changeUtxoRegistrationParams(fee, timeLimit, refund);

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [_, owner, treasury, minter, claimer, operator, pauser, notary1, notary2, signer1, rebalancer, defiAdmin] =
      await getSignersWithPrivateKeys();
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

    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MANAGER_ROLE(), owner);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), minter);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.CLAIMER_ROLE(), claimer);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.PAUSER_ROLE(), pauser);
    await nativeLbtc.connect(owner).setMinterLimit(minter.address, UNLIMITED_MINTER_CONFIG);

    // Mailbox
    mailbox = await deployContract<Mailbox & Addressable>(
      'Mailbox',
      [owner.address, consortium.address, 0n, 0n],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    mailbox.address = await mailbox.getAddress();
    await mailbox.connect(owner).grantRole(await mailbox.TREASURER_ROLE(), treasury);
    await mailbox.connect(owner).grantRole(await mailbox.PAUSER_ROLE(), pauser);
    await mailbox.connect(owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);

    // Ratio feed
    ratioFeed = (await ethers.deployContract('RatioFeedMock', [])) as RatioFeedMock & Addressable;
    ratioFeed.address = await ratioFeed.getAddress();

    // SmartAccountsRegistry
    bsaAssets = await deployContract<BsaAssets>('BsaAssets', [], false);
    const bsaAssetLibAddress = await bsaAssets.getAddress();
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
    depositKit = createBsaDepositKit({ sar, operator, notaries: [notary1, notary2], sarBytes });

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);
    await nativeLbtc.connect(owner).setMinterLimit(sar.address, UNLIMITED_MINTER_CONFIG);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), operator.address);
    await sar.connect(owner).grantRole(await sar.DEFI_ADMIN_ROLE(), defiAdmin.address);
    await sar.connect(owner).grantRole(await sar.REBALANCE_ADMIN_ROLE(), rebalancer.address);
    await sar.connect(owner).grantRole(await sar.TREASURER_ROLE(), treasury.address);

    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, nonce);

    snapshot = await takeSnapshot();

    // await sar.on(sar.getEvent('SpentOnRebalance'), (account, txId, vout, value) => {
    //   console.log({ account, txId, vout, value });
    // });
    // await mailbox.on(mailbox.getEvent('MessageSent'), (destinationLChainId, msgSender, recipient, payload) => {
    //   console.log({ destinationLChainId, msgSender, recipient, payload });
    // });
  });

  describe('Deployment', function () {
    before(async () => {
      await snapshot.restore();
    });

    it('mailbox()', async function () {
      expect(await sar.mailbox()).to.be.equal(mailbox.address);
    });

    it('token()', async function () {
      expect(await sar.token()).to.be.equal(nativeLbtc.address);
    });

    it('sarConfig()', async function () {
      expect(await sar.sarConfig()).to.be.equal(sarConfig.address);
    });

    it('getDefiProtocol() - not set yet', async function () {
      // prettier-ignore
      await expect(sar.getDefiProtocol(0))
        .to.be.revertedWithCustomError(sar, 'InvalidIndex');
    });

    it('ledgerChainId()', async function () {
      expect(await sar.ledgerChainId()).to.be.equal(LEDGER_CHAIN_ID);
    });

    it('OPERATOR_ROLE()', async function () {
      expect(await sar.OPERATOR_ROLE()).to.be.equal(ethers.keccak256(ethers.toUtf8Bytes('OPERATOR_ROLE')));
    });

    it('DEFI_ADMIN_ROLE()', async function () {
      expect(await sar.DEFI_ADMIN_ROLE()).to.be.equal(ethers.keccak256(ethers.toUtf8Bytes('DEFI_ADMIN_ROLE')));
    });

    it('supportsInterface()', async function () {
      expect(await sar.supportsInterface('0x01ffc9a7')).to.be.true;
      expect(await sar.supportsInterface('0xffffffff')).to.be.false;
    });

    it('getCurrentFee()', async function () {
      const currentFee = await sar.getCurrentFee();
      expect(currentFee).to.deep.equal(await sarConfig.getCurrentFee());
      expect(currentFee.fee).to.be.eq(initialFee);
      expect(currentFee.anchorValue).to.be.eq(anchorValue);
      expect(currentFee.nonce).to.be.eq(nonce);
    });

    it('treasury() - set at initialization', async function () {
      expect(await sar.treasury()).to.be.equal(treasury.address);
    });

    it('getCooperativeUnlockFee() - initially zero', async function () {
      expect(await sarConfig.getCooperativeUnlockFee(5)).to.be.equal(0n);
    });

    it('rebalanceThreshold()', async function () {
      expect(await sar.rebalanceThreshold()).to.be.equal(100n);
    });
  });

  describe('Setters', function () {
    beforeEach(async () => {
      await snapshot.restore();
    });

    describe('Defi protocol', function () {
      it('addDefiProtocol() DeFi admin can', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        await sar.connect(defiAdmin).addDefiProtocol(adapterAddress);
        expect(await sar.getDefiProtocol(0)).to.be.equal(adapterAddress);
      });

      it('addDefiProtocol() rejects when called by not an DeFi admin', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        // prettier-ignore
        await expect(sar.connect(signer1).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFI_ADMIN_ROLE());
      });

      it('addDefiProtocol() rejects when already added', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        await sar.connect(defiAdmin).addDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.connect(defiAdmin).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'DefiProtocolAlreadyAdded');
      });

      it('addDefiProtocol() rejects when set to zero address', async function () {
        const adapterAddress = ethers.ZeroAddress;
        // prettier-ignore
        await expect(sar.connect(defiAdmin).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });

      it('removeDefiProtocol() owner can', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        await sar.connect(defiAdmin).addDefiProtocol(adapterAddress);

        await sar.connect(owner).removeDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.getDefiProtocol(0))
          .to.be.revertedWithCustomError(sar, 'InvalidIndex');
      });

      it('removeDefiProtocol() rejects when called by not an owner', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        await sar.connect(defiAdmin).addDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.connect(signer1).removeDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('removeDefiProtocol() rejects when does not exist', async function () {
        const mockAdapter = await deployContract<BsaDepositAdapterMock>(
          'BsaDepositAdapterMock',
          [await nativeLbtc.getAddress(), 'test'],
          false
        );
        const adapterAddress = await mockAdapter.getAddress();
        // prettier-ignore
        await expect(sar.connect(owner).removeDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'DefiProtocolNotFound');
      });

      it('removeDefiProtocol() rejects when set to zero address', async function () {
        const adapterAddress = ethers.ZeroAddress;
        // prettier-ignore
        await expect(sar.connect(owner).removeDefiProtocol(adapterAddress)).to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });
    });

    describe('Mailbox', function () {
      it('changeMailbox() owner can', async function () {
        const newMailbox = await deployContract<Mailbox & Addressable>(
          'Mailbox',
          [owner.address, consortium.address, 0n, 0n],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        const newMailboxAddress = await newMailbox.getAddress();

        await sar.connect(owner).changeMailbox(newMailboxAddress);
        expect(await sar.mailbox()).to.be.equal(newMailboxAddress);
      });

      it('changeMailbox() rejects when called by not an owner', async function () {
        const newMailboxAddress = ethers.Wallet.createRandom().address;
        // prettier-ignore
        await expect(sar.connect(signer1).changeMailbox(newMailboxAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeMailbox() rejects when set to zero address', async function () {
        // prettier-ignore
        await expect(sar.connect(owner).changeMailbox(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });

      it('changeSarConfig() owner can', async function () {
        const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
        const newSarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
          'SarConfig',
          [owner.address, 0n, operator.address],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        const newSarConfigAddress = await newSarConfig.getAddress();
        await newSarConfig
          .connect(owner)
          .setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, 0);

        await sar.connect(owner).changeSarConfig(newSarConfigAddress);
        expect(await sar.sarConfig()).to.be.equal(newSarConfigAddress);
      });

      it('changeSarConfig() rejects when called by not an owner', async function () {
        const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
        const newSarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
          'SarConfig',
          [owner.address, 0n, operator.address],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        const newSarConfigAddress = await newSarConfig.getAddress();
        await newSarConfig
          .connect(owner)
          .setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, 0);
        // prettier-ignore
        await expect(sar.connect(signer1).changeSarConfig(newSarConfigAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeSarConfig() rejects when set to zero address', async function () {
        // prettier-ignore
        await expect(sar.connect(owner).changeSarConfig(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });
    });

    describe('Bascule', function () {
      it('changeBascule() owner can', async function () {
        const newBascule = ethers.Wallet.createRandom().address;
        await sar.connect(owner).changeBascule(newBascule);
        expect(await sar.bascule()).to.be.equal(newBascule);
      });

      it('changeBascule() rejects when called by not an owner', async function () {
        const newBascule = ethers.Wallet.createRandom().address;
        // prettier-ignore
        await expect(sar.connect(signer1).changeBascule(newBascule))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeBascule() can set to 0 to disable', async function () {
        const newBascule = ethers.ZeroAddress;
        await sar.connect(owner).changeBascule(newBascule);
        expect(await sar.bascule()).to.be.equal(newBascule);
      });
    });

    describe('Treasury', function () {
      it('changeTreasury() owner can', async function () {
        const newTreasury = signer1.address;
        await sar.connect(owner).changeTreasury(newTreasury);
        expect(await sar.treasury()).to.be.equal(newTreasury);
      });

      it('changeTreasury() rejects when called by not an owner', async function () {
        // prettier-ignore
        await expect(sar.connect(signer1).changeTreasury(treasury.address))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeTreasury() rejects when set to zero address', async function () {
        // prettier-ignore
        await expect(sar.connect(owner).changeTreasury(ethers.ZeroAddress))
          .to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });

      it('changeTreasury() emits TreasuryChanged', async function () {
        const newTreasury = signer1.address;
        // prettier-ignore
        await expect(sar.connect(owner).changeTreasury(newTreasury))
          .to.emit(sar, 'TreasuryChanged')
          .withArgs(treasury.address, newTreasury);
      });
    });

    describe('RebalanceThreshold', function () {
      it('changeRebalanceThreshold() owner can', async function () {
        const prevThreshold = await sar.rebalanceThreshold();
        const newThreshold = prevThreshold + 100n;
        // prettier-ignore
        await expect(sar.connect(owner).changeRebalanceThreshold(newThreshold))
          .to.emit(sar, 'RebalanceThresholdChanged')
          .withArgs(prevThreshold, newThreshold);
        expect(await sar.rebalanceThreshold()).to.be.equal(newThreshold);
      });

      it('changeRebalanceThreshold() rejects when called by not an owner', async function () {
        // prettier-ignore
        await expect(sar.connect(signer1).changeRebalanceThreshold(100n))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeRebalanceThreshold() rejects a value below the minimum', async function () {
        const min = await sar.MIN_REBALANCE_THRESHOLD();
        // prettier-ignore
        await expect(sar.connect(owner).changeRebalanceThreshold(min - 1n))
          .to.be.revertedWithCustomError(sar, 'RebalanceThresholdTooLow')
          .withArgs(min, min - 1n);
      });

      it('changeRebalanceThreshold() accepts exactly the minimum', async function () {
        const min = await sar.MIN_REBALANCE_THRESHOLD();
        await sar.connect(owner).changeRebalanceThreshold(min);
        expect(await sar.rebalanceThreshold()).to.be.equal(min);
      });

      it('initialize rejects a rebalance threshold below the minimum', async function () {
        const lib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const min = await sar.MIN_REBALANCE_THRESHOLD();
        await expect(
          deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
            'SmartAccountsRegistry',
            [
              owner.address,
              0n,
              mailbox.address,
              nativeLbtc.address,
              LEDGER_CHAIN_ID,
              sarConfig.address,
              treasury.address,
              min - 1n
            ],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
            { BsaAssets: await lib.getAddress() }
          )
        ).to.be.revertedWithCustomError(sar, 'RebalanceThresholdTooLow');
      });
    });

    describe('CooperativeUnlockFee', function () {
      it('changeCooperativeUnlockFee() fee manager can', async function () {
        await sarConfig.connect(owner).grantRole(await sarConfig.FEE_MANAGER_ROLE(), operator.address);
        await sarConfig.connect(operator).changeCooperativeUnlockFee(100n, 10n);
        expect(await sarConfig.getCooperativeUnlockFee(5)).to.be.equal(150n);
      });

      it('changeCooperativeUnlockFee() rejects when called by not a fee manager', async function () {
        // prettier-ignore
        await expect(sarConfig.connect(signer1).changeCooperativeUnlockFee(100n, 10n))
          .to.be.revertedWithCustomError(sarConfig, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sarConfig.FEE_MANAGER_ROLE());
      });

      it('changeCooperativeUnlockFee() emits SarConfig_CooperativeUnlockFeeChanged', async function () {
        await sarConfig.connect(owner).grantRole(await sarConfig.FEE_MANAGER_ROLE(), operator.address);
        // prettier-ignore
        await expect(sarConfig.connect(operator).changeCooperativeUnlockFee(100n, 10n))
          .to.emit(sarConfig, 'SarConfig_CooperativeUnlockFeeChanged')
          .withArgs(100n, 10n);
      });

      it('getCooperativeUnlockFee() calculates constantFee + perDepositFee * count', async function () {
        await sarConfig.connect(owner).grantRole(await sarConfig.FEE_MANAGER_ROLE(), operator.address);
        await sarConfig.connect(operator).changeCooperativeUnlockFee(100n, 10n);
        expect(await sarConfig.getCooperativeUnlockFee(0)).to.be.equal(100n);
        expect(await sarConfig.getCooperativeUnlockFee(1)).to.be.equal(110n);
        expect(await sarConfig.getCooperativeUnlockFee(10)).to.be.equal(200n);
      });
    });

    describe('Arbiter versions', function () {
      // A version is authorised by the approver's signature over
      // (semver, expiration, pcr0); anyone may submit it. The approver can be an
      // EOA or an ERC-1271 contract. The fixture's approver is `operator`, and the
      // enclosing beforeEach restores the snapshot, so approver changes stay local.
      const semver = ethers.zeroPadBytes('0x000100020003', 32);
      const digest = (expiration: number, pcr0: string) =>
        ethers.keccak256(ethers.solidityPacked(['bytes32', 'uint256', 'bytes'], [semver, expiration, pcr0]));
      const versionSignedBy = (signer: Signer, expiration: number, pcr0: string = randomHex(48)) => ({
        semver,
        pcr0,
        expiration,
        signature: rawSign(signer, digest(expiration, pcr0))
      });
      let expiration: number;

      beforeEach(async () => {
        expiration = (await time.latest()) + 3600;
      });

      it('setArbiterVersion() accepts a version signed by the EOA approver', async function () {
        const version = versionSignedBy(operator, expiration);
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(version))
          .to.emit(sarConfig, 'SarConfig_ArbiterVersionSet')
          .withArgs(semver, ethers.keccak256(version.pcr0), version.pcr0, expiration);
        const stored = await sarConfig.getArbiterVersion(version.pcr0);
        expect(stored.semver).to.be.equal(semver);
        expect(stored.pcr0).to.be.equal(version.pcr0);
        expect(stored.expiration).to.be.equal(BigInt(expiration));
        expect(stored.signature).to.be.equal(version.signature);
      });

      it('setArbiterVersion() rejects a version signed by somebody else', async function () {
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(versionSignedBy(signer1, expiration)))
          .to.be.revertedWithCustomError(sarConfig, 'SarConfig_InvalidSignature');
      });

      it('setArbiterVersion() rejects a signature over different version data', async function () {
        // signed for one expiration, submitted with another
        const version = versionSignedBy(operator, expiration);
        version.expiration += 1;
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(version))
          .to.be.revertedWithCustomError(sarConfig, 'SarConfig_InvalidSignature');
      });

      it('setArbiterVersion() surfaces the ECDSA error for a malformed signature', async function () {
        // The shared signature check parses before comparing, so an unparseable
        // signature reports ECDSA's own error rather than the config's.
        const version = { ...versionSignedBy(operator, expiration), signature: '0x01' };
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(version))
          .to.be.revertedWithCustomError(sarConfig, 'ECDSAInvalidSignatureLength');
      });

      it('setArbiterVersion() rejects a malformed pcr0 and an expiration too far out', async function () {
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(versionSignedBy(operator, expiration, randomHex(47))))
          .to.be.revertedWithCustomError(sarConfig, 'SarConfig_ArbiterPcr0Malformed');
        const tooFar = (await time.latest()) + 366 * 24 * 3600;
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(versionSignedBy(operator, tooFar)))
          .to.be.revertedWithCustomError(sarConfig, 'SarConfig_ArbiterVersionExpirationWrong');
      });

      it('setArbiterVersion() accepts an ERC-1271 contract as the approver', async function () {
        // the wallet validates its owner's signature through isValidSignature
        const wallet = await ethers.deployContract('ERC1271WalletMock', [signer1.address]);
        const walletAddress = await wallet.getAddress();
        // prettier-ignore
        await expect(sarConfig.connect(owner).changeApprover(walletAddress))
          .to.emit(sarConfig, 'SarConfig_ApproverChanged')
          .withArgs(operator.address, walletAddress);

        const version = versionSignedBy(signer1, expiration);
        // prettier-ignore
        await expect(sarConfig.connect(operator).setArbiterVersion(version))
          .to.emit(sarConfig, 'SarConfig_ArbiterVersionSet')
          .withArgs(semver, ethers.keccak256(version.pcr0), version.pcr0, expiration);

        // the former EOA approver's signature no longer counts
        // prettier-ignore
        await expect(sarConfig.connect(signer1).setArbiterVersion(versionSignedBy(operator, expiration)))
          .to.be.revertedWithCustomError(sarConfig, 'SarConfig_InvalidSignature');
      });

      it('setArbiterVersion() reverts when the contract approver has no isValidSignature', async function () {
        // a contract that cannot answer the ERC-1271 query can never authorise a version
        await sarConfig.connect(owner).changeApprover(sar.address);
        await expect(sarConfig.connect(signer1).setArbiterVersion(versionSignedBy(operator, expiration))).to.be
          .reverted;
      });
    });

    describe('Miner fees', function () {
      it('setInitialFee() owner can', async function () {
        const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const bsaAssetLibAddress = await bsaAssetsLib.getAddress();

        const newSarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
          'SarConfig',
          [owner.address, 0n, operator.address],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        await newSarConfig
          .connect(owner)
          .setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, 0);
      });

      it('setInitialFee() can not set twice', async function () {
        const from = Math.round(Date.now() / 1000 - 10000);
        await expect(
          sarConfig.connect(owner).setInitialFee(from + 1, initialFee, anchorValue, 0)
        ).to.be.revertedWithCustomError(sarConfig, 'SarConfig_NotInitialFee');
      });

      it('setInitialFee() nonce can start from any height', async function () {
        const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const bsaAssetLibAddress = await bsaAssetsLib.getAddress();

        const newSarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
          'SarConfig',
          [owner.address, 0n, operator.address],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        await newSarConfig
          .connect(owner)
          .setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, 1000);
      });

      describe('addNewFee()', function () {
        // Fresh config per test: scheduling fees is not undone by the shared snapshot.
        let feeConfig: SarConfig & Addressable;
        const initialTs = Math.round(Date.now() / 1000 - 10000);

        beforeEach(async function () {
          feeConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
            'SarConfig',
            [owner.address, 0n, operator.address],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
          );
          feeConfig.address = await feeConfig.getAddress();
          await feeConfig.connect(owner).setInitialFee(initialTs, initialFee, anchorValue, 1);
          await feeConfig.connect(owner).grantRole(await feeConfig.FEE_MANAGER_ROLE(), operator.address);
        });

        // L-10 Audit
        it('rejects a fee timestamped in the past', async function () {
          // later than the initial fee (so not SarConfig_FeeNotLatest) but before now:
          // a backdated fee would apply retroactively against records already settled
          const past = (await time.latest()) - 5;
          // prettier-ignore
          await expect(feeConfig.connect(operator).addNewFee(past, 5000, 400, 2))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeTimestampTooSoon');
        });

        it('rejects a fee with the nonce out of order', async function () {
          const soon = (await time.latest()) + 3600;
          // prettier-ignore
          await expect(feeConfig.connect(operator).addNewFee(soon, 5000, 400, 3))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeUpdateNonceOutOfOrder')
            .withArgs(2, 3)
        });

        it('accepts a fee scheduled in the future', async function () {
          const soon = (await time.latest()) + 3600;
          await feeConfig.connect(operator).addNewFee(soon, 5000, 400, 2);
          expect(await feeConfig.getFee(soon)).to.deep.equal([BigInt(soon), 5000n, 2n, 400n]);
        });

        it('refuses a fee at the current block timestamp (below the lead time)', async function () {
          // Equality with `block.timestamp` was once allowed; a scheduled fee now
          // needs FEE_MIN_TIMESTAMP_OFFSET of lead time, so "right now" is refused.
          const at = (await time.latest()) + 5;
          await time.setNextBlockTimestamp(at);
          // prettier-ignore
          await expect(feeConfig.connect(operator).addNewFee(at, 5000, 400, 2))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeTimestampTooSoon');
          expect(await feeConfig.getFeeHistory()).to.have.length(1);
        });

        it('getFee returns an empty fee for a timestamp before the fee history', async function () {
          // A registration older than the earliest fee entry must not make the
          // lookup revert (it would take every UTXO view of it down with it).
          expect(await feeConfig.getFee(initialTs - 100)).to.deep.equal([0n, 0n, 0n, 0n]);
        });
      });

      describe('removeScheduledFee()', function () {
        // A fresh config per test: these schedule fees, which is not undone by the
        // shared snapshot the suite restores.
        let feeConfig: SarConfig & Addressable;
        const initialTs = Math.round(Date.now() / 1000 - 10000);

        beforeEach(async function () {
          feeConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
            'SarConfig',
            [owner.address, 0n, operator.address],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
          );
          feeConfig.address = await feeConfig.getAddress();
          await feeConfig.connect(owner).setInitialFee(initialTs, initialFee, anchorValue, 1);
          await feeConfig.connect(owner).grantRole(await feeConfig.FEE_MANAGER_ROLE(), operator.address);
        });

        it('rescues a schedule frozen by a max timestamp', async function () {
          // The list must stay strictly ordered by timestamp, so a fee scheduled at
          // type(uint64).max can never be followed by another one — and never comes
          // into effect either. Without a removal the schedule would be stuck for good.
          const maxTs = 2n ** 64n - 1n;
          await feeConfig.connect(operator).addNewFee(maxTs, 5000, 400, 2);
          // far enough ahead to pass the lead-time check, so the revert is the ordering one
          // prettier-ignore
          await expect(feeConfig.connect(operator).addNewFee((await time.latest()) + 3600, 5000, 400, 3))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeNotLatest');

          // prettier-ignore
          await expect(feeConfig.connect(operator).removeScheduledFee(2))
            .to.emit(feeConfig, 'SarConfig_ScheduledFeeRemoved')
            .withArgs(maxTs, 5000, 2);

          // the fee in force is untouched and is the latest entry again
          expect(await feeConfig.getFeeHistory()).to.have.length(1);
          expect(await feeConfig.getCurrentFee()).to.deep.equal([
            BigInt(initialTs),
            BigInt(initialFee),
            1n,
            BigInt(anchorValue)
          ]);

          // and the same nonce can be rescheduled properly
          const fixedTs = BigInt((await time.latest()) + 3600);
          await feeConfig.connect(operator).addNewFee(fixedTs, 4321, 500, 2);
          expect(await feeConfig.getFee(fixedTs)).to.deep.equal([fixedTs, 4321n, 2n, 500n]);
        });

        it('removes the only fee, leaving the config uninitialized', async function () {
          const laterConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
            'SarConfig',
            [owner.address, 0n, operator.address],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
          );
          await laterConfig.connect(owner).grantRole(await laterConfig.FEE_MANAGER_ROLE(), operator.address);
          // an initial fee mistyped into the far future: nothing applies and nothing
          // can be appended, so removing it has to be allowed
          const maxTs = 2n ** 64n - 1n;
          await laterConfig.connect(owner).setInitialFee(maxTs, initialFee, anchorValue, 7);
          // nothing predates now, so the lookup degrades to an empty fee (it does
          // not revert — that would make every UTXO view unavailable)
          expect(await laterConfig.getCurrentFee()).to.deep.equal([0n, 0n, 0n, 0n]);

          await laterConfig.connect(operator).removeScheduledFee(7);

          expect(await laterConfig.getFeeHistory()).to.be.empty;
          // back to the pre-initialization state, so setInitialFee is usable again
          await laterConfig.connect(owner).setInitialFee((await time.latest()) - 1, initialFee, anchorValue, 7);
          expect(await laterConfig.getFeeHistory()).to.have.length(1);
        });

        it('rejects a fee that already applies', async function () {
          // the initial fee is in the past, so it is a matter of record
          // prettier-ignore
          await expect(feeConfig.connect(operator).removeScheduledFee(1))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeAlreadyApplicable');

          // and so is a scheduled fee once its timestamp arrives
          const soon = (await time.latest()) + 3600;
          await feeConfig.connect(operator).addNewFee(soon, 5000, 400, 2);
          await time.increaseTo(soon);
          // prettier-ignore
          await expect(feeConfig.connect(operator).removeScheduledFee(2))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeAlreadyApplicable');
        });

        it('addNewFee() requires the timestamp at least FEE_MIN_TIMESTAMP_OFFSET ahead', async function () {
          // A scheduled change must be visible on-chain for a minimum lead time
          // before it applies; one second short of the offset is refused.
          const OFFSET = Number(await feeConfig.FEE_MIN_TIMESTAMP_OFFSET());
          const now = (await time.latest()) + 10;
          await time.setNextBlockTimestamp(now);
          // prettier-ignore
          await expect(feeConfig.connect(operator).addNewFee(now + OFFSET - 1, 5000, 400, 2))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeTimestampTooSoon');

          // exactly the offset ahead of the block is accepted
          await time.setNextBlockTimestamp(now + 1);
          await feeConfig.connect(operator).addNewFee(now + 1 + OFFSET, 5000, 400, 2);
          expect(await feeConfig.getFeeHistory()).to.have.length(2);
        });

        it('addNewFee() wraps the nonce at uint16 max instead of dead-ending', async function () {
          // With the latest nonce at 65535 the next one is 0 (unchecked wrap), and a
          // wrong nonce reports (0, wrong) rather than panicking on overflow.
          const wrapConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
            'SarConfig',
            [owner.address, 0n, operator.address],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
          );
          await wrapConfig.connect(owner).grantRole(await wrapConfig.FEE_MANAGER_ROLE(), operator.address);
          await wrapConfig.connect(owner).setInitialFee(initialTs, initialFee, anchorValue, 65535);

          const ts = (await time.latest()) + 3600;
          // prettier-ignore
          await expect(wrapConfig.connect(operator).addNewFee(ts, 5000, 400, 1))
            .to.be.revertedWithCustomError(wrapConfig, 'SarConfig_FeeUpdateNonceOutOfOrder')
            .withArgs(0, 1);
          await wrapConfig.connect(operator).addNewFee(ts, 5000, 400, 0);
          expect((await wrapConfig.getFee(ts)).nonce).to.equal(0n);
        });

        it('rejects a nonce that is not the scheduled one', async function () {
          await feeConfig.connect(operator).addNewFee((await time.latest()) + 3600, 5000, 400, 2);
          // prettier-ignore
          await expect(feeConfig.connect(operator).removeScheduledFee(1))
            .to.be.revertedWithCustomError(feeConfig, 'SarConfig_FeeUpdateNonceOutOfOrder')
            .withArgs(2, 1);
        });

        it('rejects when no fee has been set', async function () {
          const emptyConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
            'SarConfig',
            [owner.address, 0n, operator.address],
            true,
            { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
          );
          await emptyConfig.connect(owner).grantRole(await emptyConfig.FEE_MANAGER_ROLE(), operator.address);
          // prettier-ignore
          await expect(emptyConfig.connect(operator).removeScheduledFee(1))
            .to.be.revertedWithCustomError(emptyConfig, 'SarConfig_FeeNotSet');
        });

        it('rejects when called by not a fee manager', async function () {
          await feeConfig.connect(operator).addNewFee((await time.latest()) + 3600, 5000, 400, 2);
          // prettier-ignore
          await expect(feeConfig.connect(signer1).removeScheduledFee(2))
            .to.be.revertedWithCustomError(feeConfig, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, await feeConfig.FEE_MANAGER_ROLE());
        });
      });
    });
  });

  describe('Mint', function () {
    let payloadDC: string;
    let payloadDChash: string;
    let proofDC: string;

    before(async () => {
      await snapshot.restore();
      ({ payloadDC, payloadDChash, proofDC } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript
      ));
    });

    it('getUTXODetails before lock', async () => {
      const details = await sar.getUTXODetails(ethers.ZeroAddress, txId, vout);
      expect(details.status).to.be.equal(0n); // Unknown
      expect(details.utxo.txId).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
      expect(details.utxo.vout).to.be.equal(0n);
      expect(details.utxo.tweakKey).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
      expect(details.account).to.be.equal('0x0000000000000000000000000000000000000000');
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.equal([
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        '0x0000000000000000000000000000000000000000000000000000000000000000'
      ]);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.equal([
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        '0x0000000000000000000000000000000000000000000000000000000000000000'
      ]);
      expect(details.utxo.operatorUnlockSig).to.be.deep.equal([
        '0x0000000000000000000000000000000000000000000000000000000000000000',
        '0x0000000000000000000000000000000000000000000000000000000000000000'
      ]);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal('0x');
    });

    it('verifyAndMint() rejects LockConfirmed ahead of LockPending', async function () {
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
    });

    it('verifyAndStoreLockData() operator can store LockPending', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();

      const txDP = await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signature1,
          unlockingChallengeResolutionSig: signature2,
          rebalanceChallengeResolutionSig: signature3,
          unlockAddressScript
        })
      );
      // prettier-ignore
      await expect(txDP)
        .to.emit(sar, 'LockPending')
        .withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
      await expect(txDP).not.to.changeTokenBalance(nativeLbtc, recipient, amount);

      // single-step registers per-account and leaves the outpoint unbound
      expect(await utxoStatus(txId, vout)).to.be.equal(0); // unbound outpoint-wide

      const details = await sar.getUTXODetails(dstAddress, txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(1); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.account).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.deep.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);
      expect(details.fee).to.be.eq(initialFee);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

      //No changes in total supply
      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
    });

    it('verifyAndStoreLockData() rejects repeated LockPending', async function () {
      await expect(
        sar.connect(signer1).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout: randomBigInt(6),
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        )
      ).to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount');
    });

    it('verifyAndMint() rejects when amount does not match LockPending', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);
      const wrongAmount = amount + 1;
      const newVout = randomBigInt(6);

      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout: newVout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signature1,
          unlockingChallengeResolutionSig: signature2,
          rebalanceChallengeResolutionSig: signature3,
          unlockAddressScript
        })
      );

      const { payloadDC: pDCwrong, proofDC: proofDCwong } = await depositKit.prepareDepositMsgs(
        txId,
        newVout,
        wrongAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress
      );

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [txId]), newVout, wrongAmount, LockDiscardedAction.Rejected],
        BSA_LOCK_DISCARDED_MSG_SELECTOR
      );
      const rPayload = getGMPPayload(
        encode(['address'], [mailbox.address]),
        CHAIN_ID,
        LEDGER_CHAIN_ID,
        1,
        encode(['address'], [sar.address]),
        ASSETS_MODULE_ADDRESS,
        LEDGER_CALLER,
        rBody
      );
      const txDC = await mailbox.connect(signer1).deliverAndHandle(pDCwrong, proofDCwong);
      // prettier-ignore
      await expect(txDC)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);

      expect(await utxoStatus(txId, newVout)).to.be.equal(5); // Rejected

      const balanceAfter = await sar.currentBalance(recipient);
      expect(balanceAfter - balanceBefore).to.be.eq(0);

      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(0);
    });

    it('verifyAndMint() successful mint', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);

      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(nativeLbtc, 'Transfer')
        .withArgs(ethers.ZeroAddress, recipient, amount);
      await expect(tx).to.emit(sar, 'LockActivated').withArgs(recipient.address, txId, vout, amount);

      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);

      expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive

      const details = await sar.getUTXODetails(ethers.ZeroAddress, txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(2); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.account).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.deep.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);
      expect(details.fee).to.be.eq(initialFee);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

      const balanceAfter = await sar.currentBalance(recipient);
      expect(balanceAfter - balanceBefore).to.be.eq(amount);

      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
    });

    it('verifyAndMint() rejects repeated LockConfirmed', async function () {
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
    });

    it('verifyAndStoreLockData() rejects repeated LockPending after mint', async function () {
      const vout = randomBigInt(6);
      const { payloadDC: pDC, proofDC: prDC } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress,
        true
      );
      await mailbox.connect(signer1).deliverAndHandle(pDC, prDC);
      await expect(
        sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        )
      ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
    });

    it('verifyAndStoreLockData() when called by not an operator', async function () {
      await expect(
        sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        )
      ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
    });

    it('handlePayload() rejects when called by not a mailbox', async function () {
      await snapshot.restore();

      const { payloadDC: pDC } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript
      );
      const messagePath = ethers.keccak256(
        encode(['bytes32', 'bytes32', 'bytes32'], [LEDGER_MAILBOX, LEDGER_CHAIN_ID, CHAIN_ID])
      );

      const payload: GMPUtils.PayloadStruct = {
        id: ethers.randomBytes(32),
        msgPath: messagePath,
        msgNonce: Number(randomBigInt(8)),
        msgSender: ASSETS_MODULE_ADDRESS,
        msgRecipient: await sar.getAddress(),
        msgDestinationCaller: ethers.ZeroAddress,
        msgBody: pDC
      };

      await expect(sar.connect(recipient).handlePayload(payload)).to.be.revertedWithCustomError(sar, 'MailboxExpected');
    });

    it('handlePayload() rejects when msg sender is not BSA module', async function () {
      let nonce = Number(randomBigInt(8));
      const payloadDP = getGMPPayload(
        LEDGER_MAILBOX,
        LEDGER_CHAIN_ID,
        CHAIN_ID,
        nonce,
        BTC_STAKING_MODULE_ADDRESS,
        sarBytes,
        encode(['address'], [ethers.ZeroAddress]),
        payloadDC
      );
      const { payloadHash: payloadDPhash, proof: proofDP } = await signPayload(
        [notary1, notary2],
        [true, true],
        payloadDP
      );

      await expect(mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP))
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDPhash, signer1.address, '', sar.interface.encodeErrorResult('WrongSender'));
    });

    it('handlePayload() rejects unknown selector', async function () {
      const invalidSelector = ethers.hexlify(ethers.randomBytes(4));
      const { payloadDC } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress,
        true
      );
      let pDC1 = payloadDC.replace(BSA_LOCK_CONFIRMED_SELECTOR.substring(2), invalidSelector.substring(2));
      const { payloadHash: payloadDChash, proof: proofDC } = await signPayload([notary1, notary2], [true, true], pDC1);

      await expect(mailbox.connect(signer1).deliverAndHandle(pDC1, proofDC))
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(
          payloadDChash,
          signer1.address,
          '',
          sar.interface.encodeErrorResult('UnknownMessageType', [invalidSelector])
        );
    });

    it('handlePayload() rejects a body too short to hold a selector', async function () {
      // Without the length guard the assembly `mload` would read past the end of the
      // body and dispatch on whatever followed it in memory, reporting a garbage
      // selector instead of saying the message was malformed.
      await network.provider.request({ method: 'hardhat_impersonateAccount', params: [mailbox.address] });
      await network.provider.request({
        method: 'hardhat_setBalance',
        params: [mailbox.address, '0xde0b6b3a7640000']
      });
      const asMailbox = await ethers.getSigner(mailbox.address);
      const messagePath = ethers.keccak256(
        encode(['bytes32', 'bytes32', 'bytes32'], [LEDGER_MAILBOX, LEDGER_CHAIN_ID, CHAIN_ID])
      );

      for (const shortBody of ['0x', '0x11', '0x112233']) {
        const payload: GMPUtils.PayloadStruct = {
          id: ethers.zeroPadValue('0x01', 32),
          msgPath: messagePath,
          msgNonce: 1,
          msgSender: ASSETS_MODULE_ADDRESS,
          msgRecipient: sar.address,
          msgDestinationCaller: ethers.ZeroAddress,
          msgBody: shortBody
        };
        await expect(sar.connect(asMailbox).handlePayload(payload)).to.be.revertedWithCustomError(
          sar,
          'MalformedMessage'
        );
      }
    });

    it('handlePayload() refuses a LockConfirmed delivered over a non-ledger path', async function () {
      await snapshot.restore();
      // A second inbound path, as a mailbox misconfiguration would leave behind.
      // The sender the registry checks is a protocol-wide constant, so without the
      // path check a valid-looking message from this environment would mint.
      const otherChainId = encode(['uint256'], [777n]);
      const otherMailbox = ethers.zeroPadValue('0xdead', 32);
      await mailbox.connect(owner).enableMessagePath(otherChainId, otherMailbox, 2 /* INBOUND */);

      // everything else about the deposit is in order: only the path is wrong
      const amount = randomBigInt(6);
      const vout = randomBigInt(6);
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })
      );

      const payload = getGMPPayload(
        otherMailbox,
        otherChainId,
        CHAIN_ID,
        Number(randomBigInt(8)),
        ASSETS_MODULE_ADDRESS,
        sarBytes,
        encode(['address'], [ethers.ZeroAddress]),
        buildLockConfirmedPayload(txId, vout, amount, dstAddress)
      );
      const { payloadHash, proof } = await signPayload([notary1, notary2], [true, true], payload);

      const tx = await mailbox.connect(signer1).deliverAndHandle(payload, proof);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadHash, signer1.address, '', sar.interface.encodeErrorResult('WrongSourceChain', [otherChainId]));

      // nothing minted, and the lock is still only pending per-account (the
      // outpoint stays unbound until a valid confirmation)
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, 0n);
      expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.eq(1n); // CollateralPending
    });

    it('handlePayload() refuses the ledger path on a registry bound elsewhere', async function () {
      // There is no setter for the ledger chain id, so a registry configured for a
      // different ledger is the way to show the check follows configuration rather
      // than merely accepting whatever the mailbox has enabled.
      await snapshot.restore();
      const otherLedger = encode(['uint256'], [42n]);
      const otherSar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
        'SmartAccountsRegistry',
        [
          owner.address,
          0n,
          mailbox.address,
          nativeLbtc.address,
          otherLedger,
          sarConfig.address,
          treasury.address,
          100n
        ],
        true,
        { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
        { BsaAssets: await bsaAssets.getAddress() }
      );
      otherSar.address = await otherSar.getAddress();
      expect(await otherSar.ledgerChainId()).to.be.equal(otherLedger);

      await network.provider.request({ method: 'hardhat_impersonateAccount', params: [mailbox.address] });
      await network.provider.request({
        method: 'hardhat_setBalance',
        params: [mailbox.address, '0xde0b6b3a7640000']
      });
      const asMailbox = await ethers.getSigner(mailbox.address);
      const payload: GMPUtils.PayloadStruct = {
        id: ethers.zeroPadValue('0x01', 32),
        msgPath: ethers.keccak256(
          encode(['bytes32', 'bytes32', 'bytes32'], [LEDGER_MAILBOX, LEDGER_CHAIN_ID, CHAIN_ID])
        ),
        msgNonce: 1,
        msgSender: ASSETS_MODULE_ADDRESS,
        msgRecipient: otherSar.address,
        msgDestinationCaller: ethers.ZeroAddress,
        msgBody: buildLockConfirmedPayload(txId, vout, randomBigInt(6), dstAddress)
      };

      // the path is enabled on the mailbox and the sender is right, but it reaches
      // the wrong ledger for this registry
      await expect(otherSar.connect(asMailbox).handlePayload(payload))
        .to.be.revertedWithCustomError(otherSar, 'WrongSourceChain')
        .withArgs(LEDGER_CHAIN_ID);
    });

    // Audit finding M-03
    it('getUTXODetails returns 0 fee before initial fee enabled', async function () {
      // A registry of its own, whose fee schedule only starts tomorrow. It is kept
      // local: the shared `sar` is what every later suite reaches for after
      // restoring the snapshot, and these deployments do not survive that restore.
      const feelessConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
        'SarConfig',
        [owner.address, 0n, operator.address],
        true,
        { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
      );
      const feelessConfigAddress = await feelessConfig.getAddress();
      const feelessSar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
        'SmartAccountsRegistry',
        [
          owner.address,
          0n,
          mailbox.address,
          nativeLbtc.address,
          LEDGER_CHAIN_ID,
          feelessConfigAddress,
          treasury.address,
          100n
        ],
        true,
        { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
        { BsaAssets: await bsaAssets.getAddress() }
      );
      feelessSar.address = await feelessSar.getAddress();
      const feelessSarBytes = encode(['address'], [feelessSar.address]);

      await mailbox.connect(owner).setSenderConfig(feelessSar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
      await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), feelessSar.address);
      await nativeLbtc.connect(owner).setMinterLimit(feelessSar.address, UNLIMITED_MINTER_CONFIG);
      await feelessSar.connect(owner).grantRole(await feelessSar.OPERATOR_ROLE(), operator.address);
      await feelessSar.connect(owner).grantRole(await feelessSar.DEFI_ADMIN_ROLE(), defiAdmin.address);
      await feelessSar.connect(owner).grantRole(await feelessSar.REBALANCE_ADMIN_ROLE(), rebalancer.address);
      await feelessSar.connect(owner).grantRole(await feelessSar.TREASURER_ROLE(), treasury.address);

      await expect(feelessConfig.getFee(await time.latest())).to.be.revertedWithCustomError(
        feelessConfig,
        'SarConfig_FeeNotSet'
      );

      await feelessConfig
        .connect(owner)
        .setInitialFee(Math.round(Date.now() / 1000 + 86400), initialFee, anchorValue, nonce);

      const vout = randomBigInt(3);
      const value = randomBigInt(8);
      await deliverUtxoData(
        feelessSar,
        operator,
        mailbox,
        txId,
        vout,
        value,
        dstAddress,
        ethers.ZeroAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        feelessSarBytes,
        [notary1, notary2],
        [true, true],
        signer1
      );

      const details = await feelessSar.getUTXODetails(ethers.ZeroAddress, txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(2); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.account).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.deep.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);
      expect(details.fee).to.be.eq(0n);
    });

    // C-01 Audit
    it('Operator can not bind Lock to other address at registration', async function () {
      const vout = randomBigInt(6);
      // operator stores for malicious account
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: signer1.address,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signature1,
          unlockingChallengeResolutionSig: signature2,
          rebalanceChallengeResolutionSig: signature3,
          unlockAddressScript
        })
      );

      // deliverAndHandle for legit recipient
      const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        recipient.address,
        tweak,
        signatures3,
        unlockAddressScript
      );
      let tx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);

      // No lock has been activated
      await expect(tx).to.not.emit(sar, 'LockActivated');
      // No one LBTC balance changed
      await expect(tx).to.changeTokenBalance(nativeLbtc, signer1, 0n);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, 0n);
      expect(await utxoStatus(txId, vout)).to.be.equal(0); // Utxo is not attached yet
      expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(1); // Utxo is pending for malicious signer
      expect(await utxoStatusByAccount(recipient.address, txId, vout)).to.be.equal(0); // Utxo is unknown yet for recipient

      // Operator registers legit recipient
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: recipient.address,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signature1,
          unlockingChallengeResolutionSig: signature2,
          rebalanceChallengeResolutionSig: signature3,
          unlockAddressScript
        })
      );

      // Operator repeats message delivery
      tx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
      await expect(tx).to.emit(sar, 'LockActivated').withArgs(recipient.address, txId, vout, amount);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
      expect(await utxoStatus(txId, vout)).to.be.equal(2); // Utxo is activated
      expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(1); // Utxo stays pending for malicious signer
      expect(await utxoStatusByAccount(recipient.address, txId, vout)).to.be.equal(2); // Utxo activated for recipient
    });
  });

  describe('Mint batch', function () {
    // Builds a lock element with the shared dummy sigs; tests vary only what matters
    // (vout, and — for the mismatch case — the unlock script).
    const lockElement = (vout: bigint): LockPendingElementStruct => ({
      vout,
      value: amount,
      unlockingChallengeResolutionSig: [randomHex(32), randomHex(32)],
      rebalanceChallengeResolutionSig: [randomHex(32), randomHex(32)],
      operatorUnlockSig: [randomHex(32), randomHex(32)]
    });

    before(async () => {
      await snapshot.restore();
    });

    it('verifyAndStoreLockData() reports a single utxo', async function () {
      const tweak = randomHex(112);
      const vout = randomBigInt(6);
      const lock = lockElement(vout);

      const tx = await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        unlockAddressScript,
        elements: [lock]
      });
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockPending')
        .withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);

      expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(1); // CollateralPending
      const details = await sar.getUTXODetails(dstAddress, txId, vout);

      expect(details.utxo.value).to.be.eq(lock.value);
      expect(details.utxo.txId).to.be.eq(txId);
      expect(details.utxo.vout).to.be.eq(lock.vout);
      // stamped from the block, not from anything the caller supplied
      expect(details.utxo.timestamp).to.be.eq(await time.latest());
      expect(details.account).to.be.eq(dstAddress);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.eq(lock.unlockingChallengeResolutionSig);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.eq(lock.rebalanceChallengeResolutionSig);
      expect(details.utxo.operatorUnlockSig).to.be.deep.eq(lock.operatorUnlockSig);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);
    });

    it('verifyAndStoreLockData() reports several utxos under one tweak', async function () {
      const tweak = randomHex(112);
      const vouts = [randomBigInt(6), randomBigInt(6)];

      const tx = await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        unlockAddressScript,
        elements: vouts.map(vout => lockElement(vout))
      });
      await expect(tx).to.emit(sar, 'LockPending');

      const firstKey = (await sar.getUTXODetails(dstAddress, txId, vouts[0])).utxo.tweakKey;
      const secondKey = (await sar.getUTXODetails(dstAddress, txId, vouts[1])).utxo.tweakKey;
      expect(await utxoStatusByAccount(dstAddress, txId, vouts[0])).to.be.equal(1); // CollateralPending
      expect(await utxoStatusByAccount(dstAddress, txId, vouts[1])).to.be.equal(1); // CollateralPending
      expect(secondKey).to.be.equal(firstKey);
      expect(await sar.getTweakByKey(firstKey)).to.be.equal(tweak);
    });

    it('verifyAndStoreLockData() can report more utxos to existing tweak', async function () {
      const tweak = randomHex(112);
      const firstVout = randomBigInt(6);
      const secondVout = randomBigInt(6);

      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        unlockAddressScript,
        elements: [lockElement(firstVout)]
      });
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        unlockAddressScript,
        elements: [lockElement(secondVout)]
      });

      const firstKey = (await sar.getUTXODetails(dstAddress, txId, firstVout)).utxo.tweakKey;
      const secondKey = (await sar.getUTXODetails(dstAddress, txId, secondVout)).utxo.tweakKey;
      expect(secondKey).to.be.equal(firstKey);
      expect(await sar.getTweakByKey(firstKey)).to.be.equal(tweak);
    });

    it('verifyAndMint() mints the pending locks from a batch report', async function () {
      const tweak = randomHex(112);
      const vouts = [randomBigInt(6), randomBigInt(6)];

      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        unlockAddressScript,
        elements: vouts.map(vout => lockElement(vout))
      });

      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);

      for (let i = 0; i < vouts.length; i++) {
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vouts[i],
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        );
        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, recipient, amount);
        expect(await utxoStatus(txId, vouts[i])).to.be.equal(2); // CollateralActive
      }

      expect((await sar.currentBalance(recipient)) - balanceBefore).to.be.eq(amount * vouts.length);
      expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount * vouts.length);
    });

    it('verifyAndStoreLockData() rejects duplicate utxos in the set', async function () {
      const vout = randomBigInt(6);
      await expect(
        sar.connect(operator).verifyAndStoreLockData({
          txId,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak: randomHex(112),
          unlockAddressScript,
          elements: [lockElement(vout), lockElement(vout)]
        })
      ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
    });

    it('verifyAndStoreLockData() no-ops on an empty locks list, but records the tweak', async function () {
      // Accepted rather than refused: an empty set registers nothing, and refusing it
      // would not stop a one-element set writing the same tweak data anyway. What it
      // does leave behind is that tweak data, which binds the unlock script for this
      // (token, account, tweak) — harmless while the script is the right one.
      const tweakLocal = randomHex(112);
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const tx = await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak: tweakLocal,
        unlockAddressScript,
        elements: []
      });
      await expect(tx).to.not.emit(sar, 'LockPending');
      expect(await nativeLbtc.totalSupply()).to.be.equal(totalSupplyBefore);

      const tweakKey = ethers.solidityPackedKeccak256(
        ['address', 'address', 'bytes'],
        [nativeLbtc.address, dstAddress, tweakLocal]
      );
      expect(await sar.getTweakByKey(tweakKey)).to.be.equal(tweakLocal);
    });

    it('verifyAndStoreLockData() rejects a zero txId and a zero value', async function () {
      const set = (overrides: { txId?: string; value?: bigint }) => ({
        txId: overrides.txId ?? txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak: randomHex(112),
        unlockAddressScript,
        elements: [{ ...lockElement(randomBigInt(6)), value: overrides.value ?? amount }]
      });

      await expect(
        sar.connect(operator).verifyAndStoreLockData(set({ txId: ethers.ZeroHash }))
      ).to.be.revertedWithCustomError(bsaAssets, 'BsaAssets_ZeroTxId');
      await expect(sar.connect(operator).verifyAndStoreLockData(set({ value: 0n }))).to.be.revertedWithCustomError(
        bsaAssets,
        'BsaAssets_ZeroAmount'
      );
    });

    it('verifyAndStoreLockData() rejects a mismatched unlock script in the set', async function () {
      const tweakLocal = randomHex(112);
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak: tweakLocal,
        unlockAddressScript,
        elements: [lockElement(randomBigInt(6))]
      });
      // Every element in a batch shares one tweak key, so their unlock scripts must match.
      await expect(
        sar.connect(operator).verifyAndStoreLockData({
          txId,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak: tweakLocal,
          unlockAddressScript: unlockAddressScript1,
          elements: [lockElement(randomBigInt(6)), lockElement(randomBigInt(6))]
        })
      ).to.be.revertedWithCustomError(sar, 'WrongUnlockScriptAddress');
    });

    it('verifyAndStoreLockData() rejects the zero address destination', async function () {
      // an unbound outpoint is marked by owner == address(0), so nothing may be
      // registered under that address
      await expect(
        sar.connect(operator).verifyAndStoreLockData({
          txId,
          defiAddress: ethers.ZeroAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak: randomHex(112),
          unlockAddressScript,
          elements: [
            {
              vout: randomBigInt(6),
              value: amount,
              operatorUnlockSig: signature1,
              unlockingChallengeResolutionSig: signature2,
              rebalanceChallengeResolutionSig: signature3
            }
          ]
        })
      ).to.be.revertedWithCustomError(bsaAssets, 'BsaAssets_ZeroAddress');
    });

    it('verifyAndStoreLockData() rejects when called by not an operator', async function () {
      // prettier-ignore
      await expect(
        sar.connect(signer1).verifyAndStoreLockData({
          txId,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak: randomHex(112),
          unlockAddressScript,
          elements: [lockElement(randomBigInt(6))]
        })
      )
        .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
        .withArgs(signer1.address, await sar.OPERATOR_ROLE());
    });
  });

  describe('Depositor UTXO registration', function () {
    const zeroSig = [ethers.ZeroHash, ethers.ZeroHash];

    // the account an outpoint is bound to, resolved through the global getter
    const ownerOf = async (vout: bigint) => (await sar.getUTXODetails(ethers.ZeroAddress, txId, vout)).account;

    before(async () => {
      await snapshot.restore();
      await setRegistrationParams();
    });

    describe('changeUtxoRegistrationParams()', function () {
      it('changeUtxoRegistrationParams() admin sets fee, time limit and refund', async function () {
        const newFee = registrationFee * 2n;
        const newTimeLimit = registrationTimeLimit * 2n;
        const newRefund = registrationRefund * 2n;
        await expect(setRegistrationParams(newFee, newTimeLimit, newRefund))
          .to.emit(sar, 'UtxoRegistrationParamsChanged')
          .withArgs(registrationFee, newFee, registrationTimeLimit, newTimeLimit, registrationRefund, newRefund);
        expect(await sar.getUtxoRegistrationFee()).to.be.equal(newFee);
        expect(await sar.getUtxoRegistrationTimeLimit()).to.be.equal(newTimeLimit);
        expect(await sar.getUtxoRegistrationRefund()).to.be.equal(newRefund);
        await setRegistrationParams();
      });

      it('changeUtxoRegistrationParams() rejects a refund above the fee', async function () {
        await expect(
          setRegistrationParams(registrationFee, registrationTimeLimit, registrationFee + 1n)
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('changeUtxoRegistrationParams() rejects when called by not the admin', async function () {
        // holding OPERATOR_ROLE is not enough: these are admin parameters
        for (const caller of [signer1, operator]) {
          await expect(sar.connect(caller).changeUtxoRegistrationParams(1n, 1n, 0n))
            .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
            .withArgs(caller.address, await sar.DEFAULT_ADMIN_ROLE());
        }
      });

      it('changeUtxoRegistrationParams() rejects a time limit above the maximum lockout', async function () {
        const max = await sar.MAX_UTXO_REGISTRATION_TIME_LIMIT();
        await expect(
          setRegistrationParams(registrationFee, max + 1n, registrationRefund)
        ).to.be.revertedWithCustomError(sar, 'IncorrectTimeLimit');
        // exactly the maximum is accepted
        await setRegistrationParams(registrationFee, max, registrationRefund);
        expect(await sar.getUtxoRegistrationTimeLimit()).to.equal(max);
        await setRegistrationParams();
      });
    });

    describe('storeLockData()', function () {
      it('storeLockData() stores utxos awaiting signatures and escrows the fee', async function () {
        const tweak = randomHex(112);
        const vouts = [randomBigInt(6), randomBigInt(6)];

        const tx = await storeLockData(vouts, { tweak });
        // prettier-ignore
        await expect(tx)
              .to.emit(sar, 'LockDataStored')
              .withArgs(dstAddress, txId, vouts[0], amount, ethers.ZeroAddress);
        // the fee is escrowed in the registry, not forwarded anywhere
        await expect(tx).to.changeEtherBalance(sar, registrationFee * 2n);
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        await expect(tx).to.not.emit(sar, 'LockPending');
        // nothing is claimable by the operator until the mint
        expect(await sar.claimableFees()).to.be.equal(0n);

        for (const vout of vouts) {
          // the outpoint is not in the global list at all: it is bound to an
          // account only once the Ledger confirms it
          expect(await utxoStatus(txId, vout)).to.be.equal(0); // Unknown
          const details = await sar.getUTXODetails(dstAddress, txId, vout);
          expect(details.status).to.be.equal(SIGNATURES_PENDING);
          // not bound to anybody yet
          expect(await ownerOf(vout)).to.be.equal(ethers.ZeroAddress);
          expect(details.utxo.value).to.be.eq(amount);
          expect(details.utxo.txId).to.be.eq(txId);
          // stamped from the block, not from anything the depositor supplied
          expect(details.utxo.timestamp).to.be.eq(await time.latest());
          expect(details.account).to.be.eq(dstAddress);
          // the three operator signatures are not set yet
          expect(details.utxo.operatorUnlockSig).to.be.deep.eq(zeroSig);
          expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.eq(zeroSig);
          expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.eq(zeroSig);
          expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);
        }
      });

      it('storeLockData() rejects a zero txId and a zero value', async function () {
        const vout = randomBigInt(6);
        await expect(
          sar.connect(recipient).storeLockData(
            {
              txId: ethers.ZeroHash,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: randomHex(112),
              unlockAddressScript,
              elements: [depositorElement(vout)]
            },
            { value: registrationFee }
          )
        ).to.be.revertedWithCustomError(bsaAssets, 'BsaAssets_ZeroTxId');

        await expect(
          sar.connect(recipient).storeLockData(
            {
              txId,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: randomHex(112),
              unlockAddressScript,
              elements: [{ vout, value: 0n }]
            },
            { value: registrationFee }
          )
        ).to.be.revertedWithCustomError(bsaAssets, 'BsaAssets_ZeroAmount');
      });

      it('storeLockData() rejects a wrong fee', async function () {
        await expect(storeLockData([randomBigInt(6)], { value: registrationFee - 1n })).to.be.revertedWithCustomError(
          sar,
          'IncorrectFee'
        );
      });

      it('storeLockData() rejects a caller other than the destination account', async function () {
        await expect(
          sar.connect(signer1).storeLockData(
            {
              txId,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: randomHex(112),
              unlockAddressScript,
              elements: [depositorElement(randomBigInt(6))]
            },
            { value: registrationFee }
          )
        ).to.be.revertedWithCustomError(sar, 'Unauthorized');
      });

      it('storeLockData() rejects an empty locks list', async function () {
        await expect(storeLockData([], { value: 0n })).to.be.revertedWithCustomError(sar, 'EmptyArray');
      });

      it('storeLockData() rejects an already registered utxo', async function () {
        const vout = randomBigInt(6);
        await storeLockData([vout]);
        await expect(storeLockData([vout])).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });

      it('verifyAndStoreLockData() refuses to overwrite the account own pre-registration', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        await storeLockData([vout], { tweak: tweakLocal });

        const oneStepForAccount = (account: string) =>
          sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout,
              value: amount,
              defiAddress: account,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: tweakLocal,
              operatorUnlockSig: signature1,
              unlockingChallengeResolutionSig: signature2,
              rebalanceChallengeResolutionSig: signature3,
              unlockAddressScript
            })
          );

        // Overwriting the depositor's record would strand its escrow and leave a
        // pre-registration status behind that later lets the depositor reject it and,
        // in doing so, delete live collateral data. completeLockData is the tool for
        // this case.
        await expect(oneStepForAccount(dstAddress)).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
        // the pre-registration is untouched, and its escrow still refundable
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(SIGNATURES_PENDING);
        expect((await sar.getUTXODetails(dstAddress, txId, vout)).utxo.value).to.be.equal(amount);

        // another account's records are a separate namespace: not blocked, and it
        // does not bind the outpoint (only the Ledger does)
        await oneStepForAccount(signer1.address);
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // still unbound
        expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(1); // CollateralPending
      });
    });

    describe('getUTXODetailsWithTweak()', function () {
      it('getUTXODetailsWithTweak() serves the depositor before the BTC deposit', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        await storeLockData([vout], { tweak: tweakLocal });
        const completion = completionElement(vout);
        await sar.connect(operator).completeLockData({ txId, defiAddress: dstAddress, elements: [completion] });

        // The outpoint is not bound to anybody yet — this is exactly the moment the
        // depositor checks the signatures and the unlock script against the tweak
        // they are about to pay to.
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // Unknown
        const [details, tweakOut, unlockScriptOut] = await sar.getUTXODetailsWithTweak(dstAddress, txId, vout);
        expect(details.status).to.be.equal(1); // CollateralPending
        expect(details.utxo.value).to.be.equal(amount);
        expect(details.utxo.operatorUnlockSig).to.be.deep.equal(completion.operatorUnlockSig);
        expect(tweakOut).to.be.equal(tweakLocal);
        expect(unlockScriptOut).to.be.equal(unlockAddressScript);

        // another account has nothing registered for the same outpoint, and the utxo
        // is bound to nobody, so there is nothing to fall back to either
        const [otherDetails, otherTweak] = await sar.getUTXODetailsWithTweak(signer1.address, txId, vout);
        expect(otherDetails.status).to.be.equal(0); // Unknown
        expect(otherTweak).to.be.equal('0x');
      });

      it('getUTXODetailsWithTweak() resolves the bound account for the zero address', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        await storeLockData([vout], { tweak: tweakLocal });
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweakLocal,
          signatures3,
          unlockAddressScript
        );
        await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);

        // "whose is this outpoint?" — asked without knowing the account
        const [details, tweakOut] = await sar.getUTXODetailsWithTweak(ethers.ZeroAddress, txId, vout);
        expect(details.status).to.be.equal(2); // CollateralActive
        expect(details.account).to.be.equal(dstAddress);
        expect(tweakOut).to.be.equal(tweakLocal);

        // naming an account that holds nothing answers nothing, rather than
        // handing back somebody else's record
        const [viaOther, viaOtherTweak] = await sar.getUTXODetailsWithTweak(signer1.address, txId, vout);
        expect(viaOther.status).to.be.equal(0); // Unknown
        expect(viaOther.account).to.be.equal(ethers.ZeroAddress);
        expect(viaOtherTweak).to.be.equal('0x');
      });
    });

    describe('canStoreLockData()', function () {
      it('canStoreLockData() tracks exactly what storeLockData() accepts', async function () {
        const vout = randomBigInt(6);
        // nobody has touched this outpoint
        expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.true;

        // another account pre-registering it is no obstacle: the records are
        // independent and the Ledger decides which one is real
        await sar.connect(signer1).storeLockData(
          {
            txId,
            defiAddress: signer1.address,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: randomHex(112),
            unlockAddressScript,
            elements: [depositorElement(vout)]
          },
          { value: registrationFee }
        );
        expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.true;
        // ...but the account that stored it cannot store it twice
        expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.false;

        await storeLockData([vout]);
        expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.false;
        await expect(storeLockData([vout])).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });

      it('canStoreLockData() is false once the utxo is bound to an account', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        // a single-step registration does NOT bind the outpoint: another account can
        // still register it, and the Ledger decides which one is real
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: signer1.address,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: tweakLocal,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );
        expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.false; // own pre-registration
        expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.true; // still open to others

        // binding — and false-for-everyone — happens only at the Ledger confirmation
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          signer1.address,
          tweakLocal,
          signatures3,
          unlockAddressScript
        );
        await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
        expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
        expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.false;
        expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.false;
      });
    });

    describe('completeLockData()', function () {
      it('completeLockData() attaches signatures, then LockConfirmed mints', async function () {
        const tweak = randomHex(112);
        const vouts = [randomBigInt(6), randomBigInt(6)];
        await storeLockData(vouts, { tweak });

        const completions = vouts.map(vout => completionElement(vout));
        const tx = await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: completions });
        // prettier-ignore
        await expect(tx)
              .to.emit(sar, 'LockPending')
              .withArgs(dstAddress, txId, vouts[0], amount, ethers.ZeroAddress);

        for (let i = 0; i < vouts.length; i++) {
          // completed, but still the depositor's own record awaiting the Ledger
          expect(await utxoStatusByAccount(dstAddress, txId, vouts[i])).to.be.equal(1); // CollateralPending
          expect(await utxoStatus(txId, vouts[i])).to.be.equal(0); // Unknown
          const details = await sar.getUTXODetails(dstAddress, txId, vouts[i]);
          expect(details.utxo.operatorUnlockSig).to.be.deep.eq(completions[i].operatorUnlockSig);
          expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.eq(
            completions[i].unlockingChallengeResolutionSig
          );
          expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.eq(
            completions[i].rebalanceChallengeResolutionSig
          );
        }

        const totalSupplyBefore = await nativeLbtc.totalSupply();
        const claimableBefore = await sar.claimableFees();
        for (const vout of vouts) {
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            tweak,
            signatures3,
            unlockAddressScript
          );
          const mintTx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
          // prettier-ignore
          await expect(mintTx)
                .to.emit(nativeLbtc, 'Transfer')
                .withArgs(ethers.ZeroAddress, recipient, amount);
          // the record has moved from the depositor's namespace into the global list
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
          expect(await ownerOf(vout)).to.be.equal(dstAddress);
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(2); // CollateralActive
        }
        expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount * vouts.length);
        // the escrowed fees became claimable by the operator
        expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee * BigInt(vouts.length));
      });

      it('completeLockData() rejects when called by not an operator', async function () {
        await expect(
          sar
            .connect(signer1)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(randomBigInt(6))] })
        )
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.OPERATOR_ROLE());
      });

      it('completeLockData() rejects a utxo not awaiting signatures', async function () {
        // unknown utxo
        await expect(
          sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(randomBigInt(6))] })
        ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');

        // already completed utxo
        const vout = randomBigInt(6);
        await storeLockData([vout]);
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
        await expect(
          sar.connect(operator).completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] })
        ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');
      });
    });

    describe('claimFees()', function () {
      it('claimFees() treasurer withdraws fees of minted locks', async function () {
        const claimable = await sar.claimableFees();
        expect(claimable).to.be.greaterThan(0n); // accrued by the previous test

        const tx = await sar.connect(treasury).claimFees(signer1.address);
        // prettier-ignore
        await expect(tx)
              .to.emit(sar, 'FeesClaimed')
              .withArgs(signer1.address, claimable);
        await expect(tx).to.changeEtherBalance(signer1, claimable);
        await expect(tx).to.changeEtherBalance(sar, -claimable);
        expect(await sar.claimableFees()).to.be.equal(0n);

        // nothing left to claim
        await expect(sar.connect(treasury).claimFees(signer1.address)).to.be.revertedWithCustomError(sar, 'ZeroValue');
      });

      it('claimFees() rejects when called by not the treasurer', async function () {
        // holding OPERATOR_ROLE is not enough: claiming has its own role
        for (const caller of [signer1, operator]) {
          await expect(sar.connect(caller).claimFees(caller.address))
            .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
            .withArgs(caller.address, await sar.TREASURER_ROLE());
        }
      });

      it('claimFees() rejects the zero address recipient', async function () {
        await expect(sar.connect(treasury).claimFees(ethers.ZeroAddress)).to.be.revertedWithCustomError(
          sar,
          'ZeroAddress'
        );
      });
    });

    describe('LockConfirmed of a pre-registration', function () {
      it('LockConfirmed does not mint before the signatures are provided', async function () {
        const vout = randomBigInt(6);
        await storeLockData([vout]);

        const { payloadDC, payloadDChash, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        );
        await expect(mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC))
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
        // the pre-registration is untouched and can still be completed, so the
        // message is simply redeliverable once the operator has signed
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(SIGNATURES_PENDING);
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // Unknown
      });

      it('LockConfirmed with a mismatched value forfeits the fee to the operator', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        await storeLockData([vout], { tweak: tweakLocal });
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });

        const claimableBefore = await sar.claimableFees();
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount + 1, // consortium reports a different value: the depositor stored a wrong amount
          dstAddress,
          tweakLocal,
          signatures3,
          unlockAddressScript
        );
        const mintTx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // the depositor is at fault, so no refund is paid...
        await expect(mintTx).to.not.emit(sar, 'UtxoRegistrationFeeRefunded');
        await expect(mintTx).to.changeEtherBalance(recipient, 0n);
        await expect(mintTx).to.not.emit(nativeLbtc, 'Transfer');
        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
        // the terminal rejection is announced for indexers
        await expect(mintTx).to.emit(sar, 'LockRejected').withArgs(dstAddress, txId, vout);
        // ...and the fee still compensates the operator's processing costs
        expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee);
      });
    });

    // A and B both pre-register the same outpoint; the Ledger binds it to B. A's
    // registration is dead — `utxoRefs` never unbinds — so its escrow would sit
    // there forever, since `reject` refuses to touch a bound outpoint.
    describe('stranded registration fees', function () {
      // A is the shared depositor, B is signer1.
      const strand = async (vout: bigint, completeForA = true) => {
        const tweakLocal = randomHex(112);
        await storeLockData([vout]);
        if (completeForA) {
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
        }
        // B gets the outpoint: registered in one step and confirmed by the Ledger
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: signer1.address,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: tweakLocal,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          signer1.address,
          tweakLocal,
          signatures3,
          unlockAddressScript
        );
        await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
        expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
      };

      // Each stranding scenario starts from the fixture, with `depositKit`'s
      // 2-notary proofs in force.
      before(async () => {
        await snapshot.restore();
        await setRegistrationParams();
      });

      it('releases the escrow of a completed registration to the treasurer', async function () {
        const vout = randomBigInt(6);
        await strand(vout);
        await mine(registrationTimeLimit);

        // the depositor cannot reclaim it: the outpoint is collateral for somebody
        await expect(sar.connect(recipient).reject([{ txId, vout }])).to.be.revertedWithCustomError(
          sar,
          'UTXOAlreadyUsed'
        );

        const claimableBefore = await sar.claimableFees();
        const tx = await sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout }]);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'StrandedRegistrationFeeReleased')
          .withArgs(dstAddress, txId, vout, registrationFee);
        // the escrow stays in the contract, it only becomes claimable
        await expect(tx).to.changeEtherBalance(sar, 0n);
        await expect(tx).to.changeEtherBalance(recipient, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee);

        // the dead lock data is gone, so it cannot be released twice
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(0); // Unknown
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout }])
        ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');
      });

      it('leaves an unsigned registration for the depositor to withdraw', async function () {
        const vout = randomBigInt(6);
        await strand(vout, false); // the operator never signed A's registration
        await mine(registrationTimeLimit);

        // nothing was spent on it, so it is not the operator's to take
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout }])
        ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');

        // and the depositor can still get it back in full
        await expect(sar.connect(recipient).reject([{ txId, vout }])).to.changeEtherBalance(recipient, registrationFee);
      });

      it('refuses a utxo that is unbound or bound to that same account', async function () {
        // unbound: the registration may still be confirmed to this account
        const pending = randomBigInt(6);
        await storeLockData([pending]);
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(pending)] });
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout: pending }])
        ).to.be.revertedWithCustomError(sar, 'UtxoNotStranded');

        // bound to the account itself: that is an ordinary, live lock
        const mine_ = randomBigInt(6);
        await strand(mine_);
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(signer1.address, [{ txId, vout: mine_ }])
        ).to.be.revertedWithCustomError(sar, 'UtxoNotStranded');
      });

      it('refuses a utxo the operator has only registered, not had confirmed', async function () {
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        await storeLockData([vout]);
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });

        // The operator binds the outpoint to an address of their own choosing. Were
        // that enough, operator and treasurer together could confiscate the escrow
        // of a depositor whose deposit is still perfectly valid.
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: signer1.address,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: tweakLocal,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );
        // the operator's single-step no longer binds the outpoint at all, so it
        // cannot be used to strand the depositor's escrow
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // still unbound
        expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(1); // signer1's own claim
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout }])
        ).to.be.revertedWithCustomError(sar, 'UtxoNotStranded');

        // meanwhile the depositor can still recover the refundable part themselves
        await mine(registrationTimeLimit);
        await expect(sar.connect(recipient).reject([{ txId, vout }])).to.changeEtherBalance(
          recipient,
          registrationRefund
        );

        // only once the Ledger has confirmed it does the rest become releasable —
        // shown here on a second utxo, this one not rejected by the depositor
        const confirmed = randomBigInt(6);
        await strand(confirmed);
        await expect(
          sar.connect(treasury).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout: confirmed }])
        ).to.emit(sar, 'StrandedRegistrationFeeReleased');
      });

      it('rejects when called by not the treasurer', async function () {
        const vout = randomBigInt(6);
        await strand(vout);
        for (const caller of [signer1, operator, recipient]) {
          await expect(sar.connect(caller).releaseStrandedRegistrationFees(dstAddress, [{ txId, vout }]))
            .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
            .withArgs(caller.address, await sar.TREASURER_ROLE());
        }
      });
    });

    // The depositor half of the two-step flow is open to anyone, so an attacker
    // can always pre-register somebody else's outpoint — after seeing it in the
    // mempool, or (in the CEX flow, where the depositor does not build the BTC
    // tx) just from watching the Bitcoin network. These tests pin down that
    // doing so gains them nothing: pre-registrations are namespaced per
    // destination account, and the recipient the Ledger reports in LockConfirmed
    // is what binds an outpoint to an account.
    describe('front-running of storeLockData()', function () {
      // Each front-running scenario starts from the fixture, with `depositKit`'s
      // 2-notary proofs in force.
      before(async () => {
        await snapshot.restore();
        await setRegistrationParams();
      });

      it('does not block the victim from registering the same outpoint', async function () {
        const vout = randomBigInt(6);
        const victimTweak = randomHex(112);

        // The attacker registers first...
        await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
        // ...and the victim's own registration still goes through: the two
        // records coexist under their respective accounts.
        await storeLockData([vout], { tweak: victimTweak });

        expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(SIGNATURES_PENDING);
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(SIGNATURES_PENDING);
        expect((await sar.getUTXODetails(signer1.address, txId, vout)).account).to.be.equal(signer1.address);
        expect((await sar.getUTXODetails(dstAddress, txId, vout)).account).to.be.equal(dstAddress);
        // and nothing is claimed in the global list yet
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // Unknown
      });

      it('mints to the recipient the Ledger names, not to the front-runner', async function () {
        const vout = randomBigInt(6);
        const victimTweak = randomHex(112);
        await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
        await storeLockData([vout], { tweak: victimTweak });

        // Both registrations get completed — the operator cannot be relied on to
        // tell them apart, and it does not have to.
        await completeFor(signer1.address, vout);
        await completeFor(dstAddress, vout);

        const attackerBalanceBefore = await nativeLbtc.balanceOf(signer1.address);
        const victimBalanceBefore = await nativeLbtc.balanceOf(dstAddress);
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          victimTweak,
          signatures3,
          unlockAddressScript
        );
        const mintTx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);

        // prettier-ignore
        await expect(mintTx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, dstAddress, amount);
        expect((await nativeLbtc.balanceOf(dstAddress)) - victimBalanceBefore).to.be.equal(amount);
        expect((await nativeLbtc.balanceOf(signer1.address)) - attackerBalanceBefore).to.be.equal(0n);

        // the victim's record moved into the global list...
        expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
        expect(await ownerOf(vout)).to.be.equal(dstAddress);
        // ...while the attacker's is left where it was, unreachable
        expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(1); // CollateralPending
        expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.false;
      });

      it('cannot be minted a second time by a LockConfirmed naming the front-runner', async function () {
        const vout = randomBigInt(6);
        const victimTweak = randomHex(112);
        await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
        await storeLockData([vout], { tweak: victimTweak });
        await completeFor(signer1.address, vout);
        await completeFor(dstAddress, vout);

        const victimMsgs = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          victimTweak,
          signatures3,
          unlockAddressScript
        );
        await mailbox.connect(operator).deliverAndHandle(victimMsgs.payloadDC, victimMsgs.proofDC);

        // A forged-looking second confirmation for the same outpoint, this time
        // naming the attacker, cannot promote their leftover record: the outpoint
        // is already spoken for in the global list.
        const attackerMsgs = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          victimTweak,
          signatures3,
          unlockAddressScript,
          undefined,
          undefined,
          signer1.address
        );
        const balanceBefore = await nativeLbtc.balanceOf(signer1.address);
        await expect(mailbox.connect(operator).deliverAndHandle(attackerMsgs.payloadDC, attackerMsgs.proofDC))
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(attackerMsgs.payloadDChash, operator.address, '', WRONG_UTXO_STATUS_ERROR);
        expect((await nativeLbtc.balanceOf(signer1.address)) - balanceBefore).to.be.equal(0n);
      });

      it('reject() by the victim blocks the mint of their own registration', async function () {
        const vout = randomBigInt(6);
        const victimTweak = randomHex(112);
        await storeLockData([vout], { tweak: victimTweak });
        await completeFor(dstAddress, vout);
        await mine(registrationTimeLimit);

        // The rejection is recorded for the victim, and the promotion reads the
        // flag of the very account the Ledger named — so it now takes effect
        // (before, the mint followed a stored dstAddress the victim could not
        // influence, and the flag was checked against that instead).
        await sar.connect(recipient).reject([{ txId, vout }]);
        expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;

        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          victimTweak,
          signatures3,
          unlockAddressScript
        );
        const mintTx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
        await expect(mintTx).to.not.emit(nativeLbtc, 'Transfer');
        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
        // announced as a refused mint only: the victim's reject() already
        // announced the rejection act itself
        await expect(mintTx).to.emit(sar, 'MintRejected').withArgs(dstAddress, txId, vout);
        await expect(mintTx).to.not.emit(sar, 'LockRejected');
      });

      it('a LockConfirmed naming an account with no record does not mint or misdirect', async function () {
        // The mint keys the account off the Ledger's recipient, not off whatever
        // the operator stored. A recipient with no record of its own is refused
        // (redeliverable), and the operator's record under a different account is
        // neither minted nor bound. See bsa/README.md, "UTXO registration".
        const vout = randomBigInt(6);
        const tweakLocal = randomHex(112);
        const msgs = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweakLocal,
          signatures3,
          unlockAddressScript,
          undefined,
          undefined,
          signer1.address // the Ledger says the deposit belongs to somebody else
        );
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: tweakLocal,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );

        const mintTx = await mailbox.connect(operator).deliverAndHandle(msgs.payloadDC, msgs.proofDC);
        await expect(mintTx).to.not.emit(nativeLbtc, 'Transfer');
        // prettier-ignore
        await expect(mintTx)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(msgs.payloadDChash, operator.address, '', WRONG_UTXO_STATUS_ERROR);
        // the named recipient (signer1) minted nothing and the outpoint is unbound;
        // the operator's dstAddress record is untouched
        expect(await utxoStatus(txId, vout)).to.be.equal(0);
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(1);
      });

      // C-01 Audit
      it('single-step cannot misbind an outpoint the victim funded', async function () {
        // The victim registers and the operator completes it (the documented 2-step),
        // then the operator single-steps the SAME outpoint under an account it
        // controls — the attack. It must not bind the outpoint or divert the mint.
        const vout = randomBigInt(6);
        const victimTweak = randomHex(112);
        await storeLockData([vout], { tweak: victimTweak });
        await completeFor(dstAddress, vout);

        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: signer1.address,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: victimTweak,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // not bound

        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          victimTweak,
          signatures3,
          unlockAddressScript
        );
        const tx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);

        // the Ledger's recipient (the victim) is minted and owns the outpoint;
        // the operator's account got nothing and never bound it
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
        expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
        expect(await ownerOf(vout)).to.be.equal(dstAddress);
        expect(await nativeLbtc.balanceOf(signer1.address)).to.be.equal(0n);
      });

      it("reusing the victim's tweak gains the attacker nothing", async function () {
        const victimTweak = randomHex(112);
        const victimVout = randomBigInt(6);
        const attackerVout = randomBigInt(6);

        await storeLockData([victimVout], { tweak: victimTweak });
        // Re-registering the same tweak from another account is still allowed —
        // the tweak key mixes in defiAddress — but it no longer matters: the
        // tweak the deposit actually paid to is resolved by the Ledger.
        await storeLockData([attackerVout], { tweak: victimTweak, sender: signer1 });

        const victimKey = (await sar.getUTXODetails(dstAddress, txId, victimVout)).utxo.tweakKey;
        const attackerKey = (await sar.getUTXODetails(signer1.address, txId, attackerVout)).utxo.tweakKey;
        expect(attackerKey).to.not.be.equal(victimKey);
        expect(await sar.getTweakByKey(victimKey)).to.be.equal(victimTweak);
        expect(await sar.getTweakByKey(attackerKey)).to.be.equal(victimTweak);
      });
    });

    describe('Gas reports', function () {
      it('gas report: store + complete + mint (15 notaries) for 1, 2, 3, 7 and 10 utxos', async function () {
        // Rotate the snapshot's 2-notary set (epoch 1) to a 15-validator set so the
        // mint step pays a realistic proof-verification cost: 11-of-15 signatures.
        const notaryCount = 15;
        const threshold = Math.ceil(notaryCount * 0.7); // 11
        const notaries = (await getSignersWithPrivateKeys()).slice(0, notaryCount);
        const valsetPayload = getPayloadForAction(
          [2, notaries.map(s => s.publicKey), new Array<number>(notaryCount).fill(1), threshold, 100],
          NEW_VALSET
        );
        const { proof: valsetProof } = await signPayload([notary1, notary2], [true, true], valsetPayload);
        await consortium.setNextValidatorSet(valsetPayload, valsetProof);
        const sigFlags = new Array<boolean>(notaryCount).fill(true, 0, threshold).fill(false, threshold, notaryCount);

        console.log(`mint proofs signed by ${threshold} of ${notaryCount} notaries`);
        console.log('utxos\tstore\t\tcomplete\tmint\t\ttotal\t\ttotal/utxo');
        for (const batchSize of [1, 2, 3, 7, 10]) {
          const vouts = Array.from({ length: batchSize }, () => randomBigInt(6));

          const storeTx = await storeLockData(vouts);
          const storeGas = (await storeTx.wait())!.gasUsed;

          const completeTx = await sar.connect(operator).completeLockData({
            txId,
            defiAddress: dstAddress,
            elements: vouts.map(vout => completionElement(vout))
          });
          const completeGas = (await completeTx.wait())!.gasUsed;

          // Mint is one LockConfirmed GMP message per utxo, delivered through the
          // mailbox; the measured gas includes proof verification and handlePayload.
          let mintGas = 0n;
          for (const vout of vouts) {
            const payloadDC = getGMPPayload(
              LEDGER_MAILBOX,
              LEDGER_CHAIN_ID,
              CHAIN_ID,
              Number(randomBigInt(8)),
              ASSETS_MODULE_ADDRESS,
              sarBytes,
              encode(['address'], [ethers.ZeroAddress]),
              buildLockConfirmedPayload(txId, vout, amount, dstAddress)
            );
            const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);
            const mintTx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
            mintGas += (await mintTx.wait())!.gasUsed;
            expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
          }

          const total = storeGas + completeGas + mintGas;
          console.log(
            `${batchSize}\t${storeGas}\t\t${completeGas}\t\t${mintGas}\t\t${total}\t\t${total / BigInt(batchSize)}`
          );
        }
      });

      // Guards the cost of confirming a depositor pre-registration. Lock data has a
      // single home, `utxoData[account][utxoId]`, so confirming it only binds the
      // outpoint by writing `utxoRefs[utxoId]` — it does not move the record. If
      // that ever regresses into copying the 11-slot UTXO struct again, the overhead
      // measured here jumps by ~200k and this test fails.
      it('gas report: 1-step vs 2-step confirmation on equal footing', async function () {
        // Delivered straight to the handler from the mailbox address rather than
        // through `deliverAndHandle`, so consortium proof verification is excluded.
        // That cost is payload-dependent — it moves in ~3.8k steps with the payload
        // hash — and would otherwise swamp the storage difference being measured.
        const oneStepAccount = signer1.address;
        const twoStepAccount = dstAddress;
        // A fresh destination per flow: whichever account is minted to first pays
        // the one-time accountInfo/balance initialisation (~37k), which would
        // otherwise flatter the flow that runs second.
        const oneStepVout = 101n;
        const twoStepVout = 102n;
        const oneStepTweak = `0x${'11'.repeat(56)}`;
        const twoStepTweak = `0x${'22'.repeat(56)}`;
        // Measures 23,607 at the time of writing, which is the worst case: the
        // residual is a fresh `utxoRefs` slot (the single-step flow already paid for
        // it at registration and only updates it here) plus the very first
        // `claimableFees` credit, less the refunds from deleting the
        // pending status and escrow records. Once that fee counter is non-zero the
        // overhead is materially smaller. The bound leaves room for a storage write
        // or two while still failing loudly if confirmation goes back to copying the
        // 11-slot UTXO struct, which costs ~200k.
        const maxTwoStepOverhead = 40_000n;

        await snapshot.restore();
        await setRegistrationParams();

        const messagePath = ethers.keccak256(
          encode(['bytes32', 'bytes32', 'bytes32'], [LEDGER_MAILBOX, LEDGER_CHAIN_ID, CHAIN_ID])
        );
        // Impersonate the mailbox by writing its balance directly: it has no
        // receive function, so it cannot be funded by a transfer.
        await network.provider.request({ method: 'hardhat_impersonateAccount', params: [mailbox.address] });
        await network.provider.request({
          method: 'hardhat_setBalance',
          params: [mailbox.address, '0xde0b6b3a7640000']
        });
        const asMailbox = await ethers.getSigner(mailbox.address);
        const confirmAndMeasure = async (vout: bigint, account: string, msgNonce: number) => {
          const payload: GMPUtils.PayloadStruct = {
            id: ethers.zeroPadValue(ethers.toBeHex(msgNonce), 32),
            msgPath: messagePath,
            msgNonce,
            msgSender: ASSETS_MODULE_ADDRESS,
            msgRecipient: sar.address,
            msgDestinationCaller: ethers.ZeroAddress,
            msgBody: buildLockConfirmedPayload(txId, vout, amount, account)
          };
          const tx = await sar.connect(asMailbox).handlePayload(payload);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
          return (await tx.wait())!.gasUsed;
        };

        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout: oneStepVout,
            value: amount,
            defiAddress: oneStepAccount,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak: oneStepTweak,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          })
        );
        const oneStep = await confirmAndMeasure(oneStepVout, oneStepAccount, 1001);

        await storeLockData([twoStepVout], { tweak: twoStepTweak });
        await sar
          .connect(operator)
          .completeLockData({ txId, defiAddress: twoStepAccount, elements: [completionElement(twoStepVout)] });
        const twoStep = await confirmAndMeasure(twoStepVout, twoStepAccount, 1002);

        const overhead = twoStep - oneStep;
        console.log('confirmation	gas		vs 1-step');
        console.log(`1-step		${oneStep}		-`);
        console.log(`2-step		${twoStep}		+${overhead}`);

        expect(overhead).to.be.lessThan(maxTwoStepOverhead);
      });

      // Companion to the proof-free comparison above: what a mint actually costs
      // end to end, proof verification included. Reported as a median over several
      // samples because verifying the consortium proof is payload-dependent and
      // moves in ~3.8k steps, so any single sample is arbitrary within that band.
      // Inputs are fixed so the figures are reproducible across branches.
      it('gas report: 1-step vs 2-step mint through the mailbox (11-of-15 proofs)', async function () {
        const samples = 7;
        const oneStepAccount = signer1.address;
        const twoStepAccount = dstAddress;
        const oneStepTweak = `0x${'31'.repeat(56)}`;
        const twoStepTweak = `0x${'32'.repeat(56)}`;

        await snapshot.restore();
        await setRegistrationParams();

        const notaryCount = 15;
        const threshold = Math.ceil(notaryCount * 0.7);
        const notaries = (await getSignersWithPrivateKeys()).slice(0, notaryCount);
        const valsetPayload = getPayloadForAction(
          [2, notaries.map(sg => sg.publicKey), new Array<number>(notaryCount).fill(1), threshold, 100],
          NEW_VALSET
        );
        const { proof: valsetProof } = await signPayload([notary1, notary2], [true, true], valsetPayload);
        await consortium.setNextValidatorSet(valsetPayload, valsetProof);
        const sigFlags = new Array<boolean>(notaryCount).fill(true, 0, threshold).fill(false, threshold, notaryCount);

        const mintThroughMailbox = async (vout: bigint, account: string, msgNonce: number) => {
          const payloadDC = getGMPPayload(
            LEDGER_MAILBOX,
            LEDGER_CHAIN_ID,
            CHAIN_ID,
            msgNonce,
            ASSETS_MODULE_ADDRESS,
            sarBytes,
            encode(['address'], [ethers.ZeroAddress]),
            buildLockConfirmedPayload(txId, vout, amount, account)
          );
          const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);
          const tx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
          return (await tx.wait())!.gasUsed;
        };

        const oneStep: bigint[] = [];
        const twoStep: bigint[] = [];
        for (let i = 0; i < samples; i++) {
          const oneStepVout = 2000n + BigInt(i);
          await sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout: oneStepVout,
              value: amount,
              defiAddress: oneStepAccount,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: oneStepTweak,
              operatorUnlockSig: signature1,
              unlockingChallengeResolutionSig: signature2,
              rebalanceChallengeResolutionSig: signature3,
              unlockAddressScript
            })
          );
          oneStep.push(await mintThroughMailbox(oneStepVout, oneStepAccount, 5000 + i * 2));

          const twoStepVout = 3000n + BigInt(i);
          await storeLockData([twoStepVout], { tweak: twoStepTweak });
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: twoStepAccount, elements: [completionElement(twoStepVout)] });
          twoStep.push(await mintThroughMailbox(twoStepVout, twoStepAccount, 5001 + i * 2));
        }

        // The first mint to an account costs ~76k more than the rest — its LBTC
        // balance, `utxoIds` array and `expectedBalance` all go 0 -> non-zero — so it
        // is reported apart from the steady-state figures rather than skewing them.
        const report = (label: string, xs: bigint[]) => {
          const sorted = [...xs.slice(1)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          const median = sorted[Math.floor(sorted.length / 2)];
          console.log(`${label}\t\t${xs[0]}\t\t${sorted[0]}\t${median}\t${sorted[sorted.length - 1]}`);
        };
        console.log(`mint\t\tfirst to account\tmin\tmedian\tmax\t(${samples - 1} steady-state samples)`);
        report('1-step', oneStep);
        report('2-step', twoStep);

        // Sanity only: the storage difference between the flows is measured without
        // proof noise by the test above, not by subtracting these medians.
        expect(oneStep).to.have.lengthOf(samples);
        expect(twoStep).to.have.lengthOf(samples);
      });
    });
  });

  describe('Defi adapter', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    it('deliverAndHandle() LockConfirmed to unsupported defi address', async function () {
      const adapterAddress = ethers.Wallet.createRandom().address;
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: adapterAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })
      );
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapterAddress, amount, '0x01');
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
    });

    it('deliverAndHandle() stake and bake to defi protocol', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: adapterAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })
      );

      //Defi adapter address is stored
      const utxoWithTweaks = await sar.getUTXODetailsWithTweak(dstAddress, txId, vout);
      expect(utxoWithTweaks[0].utxo.defiAdapterAddress).to.be.eq(adapterAddress);

      const adapterBalanceBefore = await nativeLbtc.balanceOf(mockAdapter);
      const recipientNativeBalanceBefore = await nativeLbtc.balanceOf(recipient);
      const recipientLockedBalanceBefore = await sar.currentBalance(recipient);
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDeposited')
        .withArgs(recipient.address, adapterAddress, amount, anyValue);

      expect((await nativeLbtc.balanceOf(mockAdapter)) - adapterBalanceBefore).to.be.eq(amount);
      expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(recipientNativeBalanceBefore);
      expect((await sar.currentBalance(recipient)) - recipientLockedBalanceBefore).to.be.eq(amount);
      expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount);
      expect(await sar.isImbalanced(recipient)).to.be.false;

      expect(await mockAdapter.lastDepositOwner()).to.be.equal(dstAddress);
      expect(await mockAdapter.lastDepositAmount()).to.be.equal(amount);
      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(amount);
    });

    it('deliverAndHandle() defi adapter accumulates deposited() across two UTXOs', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount1 = randomBigInt(5);
      const amount2 = randomBigInt(5);
      const msgs1 = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount1,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs1.payloadDC, msgs1.proofDC);

      const msgs2 = await depositKit.prepareDepositMsgs(
        txId2,
        vout,
        amount2,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs2.payloadDC, msgs2.proofDC);

      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(amount1 + amount2);
      expect(await nativeLbtc.balanceOf(mockAdapter)).to.be.equal(amount1 + amount2);
      expect(await sar.currentBalance(recipient)).to.be.equal(amount1 + amount2);
      expect(await sar.isImbalanced(recipient)).to.be.false;
    });

    it('deliverAndHandle() defi protocol rejects deposit', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData(
        toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: adapterAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })
      );

      //Defi adapter address is stored
      const utxoWithTweaks = await sar.getUTXODetailsWithTweak(dstAddress, txId, vout);
      expect(utxoWithTweaks[0].utxo.defiAdapterAddress).to.be.eq(adapterAddress);

      //Set the adapter's capacity below the amount
      await mockAdapter.setCapacity(amount - 1n);

      const err = mockAdapter.interface.encodeErrorResult('CapacityExceeded', [amount, amount - 1n]);
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapterAddress, amount, err);

      await expect(tx).to.changeTokenBalance(nativeLbtc, mockAdapter, 0n);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
      expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount);
    });

    it('adapter withdraw reduces SAR currentBalance and imbalances account', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const depositAmount = 10_000n;
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        depositAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true
      );
      await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);

      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(depositAmount);
      expect(await sar.currentBalance(recipient)).to.be.equal(depositAmount);
      expect(await sar.isImbalanced(recipient)).to.be.false;

      const treasuryBefore = await nativeLbtc.balanceOf(treasury.address);
      const withdrawAmount = 3000n;
      await mockAdapter.connect(signer1).withdraw(dstAddress, withdrawAmount, treasury.address);
      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(depositAmount - withdrawAmount);
      expect(await sar.currentBalance(recipient)).to.be.equal(depositAmount - withdrawAmount);
      expect(await sar.isImbalanced(recipient)).to.be.true;
      expect((await nativeLbtc.balanceOf(treasury.address)) - treasuryBefore).to.be.equal(withdrawAmount);
    });

    it('deliverAndHandle() forwards what the adapter did not pull to the account', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();

      const depositAmount = 10_000n;
      // the adapter takes 60% and leaves the rest with the registry
      await mockAdapter.setSkippedPullBps(4_000);
      const pulled = 6_000n;
      const leftover = depositAmount - pulled;

      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        depositAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true
      );
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDeposited')
        .withArgs(recipient.address, adapterAddress, depositAmount, anyValue);

      await expect(tx).to.changeTokenBalance(nativeLbtc, mockAdapter, pulled);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, leftover);
      // nothing of the mint stays behind in the registry
      await expect(tx).to.changeTokenBalance(nativeLbtc, sar, 0n);
      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(pulled);

      // the registry's own balance is invisible to `currentBalance`, so leaving the
      // remainder there would make a fully-backed account look imbalanced
      expect(await sar.currentBalance(recipient)).to.be.equal(depositAmount);
      expect(await sar.isImbalanced(recipient)).to.be.false;
    });

    it('deliverAndHandle() leaves a pre-existing registry balance untouched', async function () {
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();

      // tokens already stuck in the registry, unrelated to this deposit
      const stuck = 777n;
      await nativeLbtc.connect(minter).mint(sar.address, stuck);

      const depositAmount = 10_000n;
      await mockAdapter.setSkippedPullBps(4_000);
      const pulled = 6_000n;

      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
        txId,
        vout,
        depositAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true
      );
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);

      // only this mint's remainder is forwarded; the stuck balance stays put
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, depositAmount - pulled);
      await expect(tx).to.changeTokenBalance(nativeLbtc, sar, 0n);
      expect(await nativeLbtc.balanceOf(sar.address)).to.be.equal(stuck);
    });
  });

  describe('rescueERC20', function () {
    const stuck = 12_345n;

    beforeEach(async function () {
      await snapshot.restore();
      await nativeLbtc.connect(minter).mint(sar.address, stuck);
    });

    it('treasurer moves a stuck balance out', async function () {
      await expect(
        sar.connect(treasury).rescueERC20(nativeLbtc.address, signer1.address, stuck)
      ).to.changeTokenBalances(nativeLbtc, [sar, signer1], [-stuck, stuck]);
    });

    it('treasurer moves part of a stuck balance out', async function () {
      const part = stuck / 3n;
      await expect(
        sar.connect(treasury).rescueERC20(nativeLbtc.address, treasury.address, part)
      ).to.changeTokenBalances(nativeLbtc, [sar, treasury], [-part, part]);
      expect(await nativeLbtc.balanceOf(sar.address)).to.be.equal(stuck - part);
    });

    it('reverts when the caller is not the treasurer', async function () {
      for (const caller of [owner, operator, defiAdmin, signer1]) {
        // prettier-ignore
        await expect(sar.connect(caller).rescueERC20(nativeLbtc.address, caller.address, stuck))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(caller.address, await sar.TREASURER_ROLE());
      }
    });

    it('reverts when the amount exceeds the balance', async function () {
      await expect(
        sar.connect(treasury).rescueERC20(nativeLbtc.address, treasury.address, stuck + 1n)
      ).to.be.revertedWithCustomError(nativeLbtc, 'ERC20InsufficientBalance');
    });
  });

  describe('Reject', function () {
    describe('Reject is ahead of LockPending', async function () {
      let payloadDC: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() recipient can reject before LockPending delivered', async function () {
        const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
        // prettier-ignore
        await expect(rTx)
          .to.emit(sar, 'LockRejected')
          .withArgs(recipient.address, txId, 0);
        expect(await utxoStatus(txId, vout)).to.be.equal(0);
        expect(await utxoStatusByAccount(recipient.address, txId, vout)).to.be.equal(5); // Status for account is rejected
        expect(await sar.isUTXORejected(recipient, txId, vout)).to.be.true;
      });

      it('verifyAndStoreLockData() refuses the rejected outpoint', async function () {
        await expect(
          sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout,
              value: amount,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak,
              operatorUnlockSig: signatures3[0],
              unlockingChallengeResolutionSig: signatures3[1],
              rebalanceChallengeResolutionSig: signatures3[2],
              unlockAddressScript
            })
          )
        ).to.be.revertedWithCustomError(sar, 'UTXORejected');
        expect(await utxoStatusByAccount(recipient.address, txId, vout)).to.be.equal(5);
        expect(await sar.isUTXORejected(recipient, txId, vout)).to.be.true;
      });

      it('deliverAndHandle() rejects LockCompleted', async function () {
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [txId]), vout, amount, LockDiscardedAction.Rejected],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );
        const txDC = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // the rejection act was already reported by reject(); the refused mint is
        // what this delivery records
        await expect(txDC).to.emit(sar, 'MintRejected').withArgs(recipient.address, txId, vout);
        await expect(txDC).to.not.emit(sar, 'LockRejected');
        // LockDiscarded message is sent back to the Ledger
        // prettier-ignore
        await expect(txDC)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);

        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Lock is finally rejected
        expect(await utxoStatusByAccount(recipient.address, txId, vout)).to.be.equal(5);
        expect(await sar.isUTXORejected(recipient, txId, vout)).to.be.true;
      });

      it('deliverAndHandle() rejects repeated call for Rejected Lock', async function () {
        const txDC = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        await expect(txDC).to.not.emit(sar, 'LockRejected');
        await expect(txDC).to.not.emit(mailbox, 'MessageSent');
        await expect(txDC)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(anyValue, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
      });
    });

    // A refusal is permanent, so the Ledger has to hear about it even when no
    // record survives to bind: verifyAndMint reports it from the message alone
    // instead of reverting for want of one.
    describe('Reject without a record to bind', async function () {
      // The rejection the Ledger should receive, built the way the other reject
      // suites build it.
      const expectedRejection = (voutN: number | bigint) => {
        const body = getPayloadForAction(
          [encode(['bytes32'], [txId]), voutN, amount, LockDiscardedAction.Rejected],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        return getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
      };

      it('reports a rejection made before anything was registered', async function () {
        await snapshot.restore();
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        );
        // nobody registered this outpoint; the account simply refused it
        await sar.connect(recipient).reject([{ txId, vout }]);
        expect(await utxoStatus(txId, vout)).to.be.equal(0);

        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, expectedRejection(vout));
        await expect(tx).to.not.emit(mailbox, 'MessageHandleError');

        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, 0n);
      });

      it('reports a rejection of an unsigned pre-registration, keeping its record', async function () {
        await snapshot.restore();
        const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        );
        // the depositor pre-registers, then refuses before the operator signs; the
        // record is retained and the confirmation reports the rejection from the flag
        await sar.connect(recipient).storeLockData({
          txId,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          unlockAddressScript,
          elements: [{ vout, value: amount }]
        });
        expect((await sar.getUTXODetails(dstAddress, txId, vout)).status).to.be.equal(6); // SignaturesPending
        await sar.connect(recipient).reject([{ txId, vout }]);
        const kept = await sar.getUTXODetails(dstAddress, txId, vout);
        expect(kept.status).to.be.equal(REJECTED);
        expect(kept.utxo.value).to.be.equal(amount);

        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, expectedRejection(vout));
        await expect(tx).to.not.emit(mailbox, 'MessageHandleError');

        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, 0n);
      });
    });

    describe('Reject between LockPending and LockConfirmed', async function () {
      let payloadDC: string;
      let payloadDChash: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, payloadDChash, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('deliverAndHandle() deliver LockPending', async function () {
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        );
        // single-step registers per-account; the outpoint stays unbound
        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(1);
        expect(await utxoStatus(txId, vout)).to.be.equal(0);
      });

      it('reject() by recipient after LockPending delivered', async function () {
        let expectedLockStatus: ISmartAccountsRegistry.UTXOExtendedStructOutput = [
          ...(await sar.getUTXODetails(recipient.address, txId, vout))
        ] as ISmartAccountsRegistry.UTXOExtendedStructOutput;
        expectedLockStatus[2] = 5n;

        const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
        // prettier-ignore
        await expect(rTx)
          .to.emit(sar, 'LockRejected')
          .withArgs(recipient.address, txId, 0);
        expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;

        // Lock information persist
        let lockAfterRejected: ISmartAccountsRegistry.UTXOExtendedStructOutput = await sar.getUTXODetails(
          recipient.address,
          txId,
          vout
        );
        expect(lockAfterRejected).to.be.deep.eq(expectedLockStatus);

        // still unbound outpoint-wide until the Ledger confirms
        expect(await utxoStatus(txId, vout)).to.be.equal(0);
      });

      it('deliverAndHandle() LockConfirmed sends back GMP LockDiscarded', async function () {
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const rBody = getPayloadForAction(
          [encode(['bytes32'], [txId]), vout, amount, LockDiscardedAction.Rejected],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const txDC = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        await expect(txDC).not.to.emit(nativeLbtc, 'Transfer');
        await expect(txDC).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
        // prettier-ignore
        await expect(txDC)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);

        expect(await utxoStatus(txId, vout)).to.be.equal(5);

        expect(await nativeLbtc.totalSupply()).to.be.eq(totalSupplyBefore);
      });

      it('deliverAndHandle() verifyAndStoreLockData does NOT revert if public script key is different', async function () {
        const vout1 = vout + 10;
        await expect(
          sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout: vout1,
              value: amount,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak,
              operatorUnlockSig: signatures3[0],
              unlockingChallengeResolutionSig: signatures3[1],
              rebalanceChallengeResolutionSig: signatures3[2],
              unlockAddressScript: unlockAddressScript1
            })
          )
        ).to.be.revertedWithCustomError(sar, 'WrongUnlockScriptAddress');

        expect(await utxoStatus(txId, vout1)).to.be.equal(0);
      });

      it('deliverAndHandle() rejects repeated LockConfirmed', async function () {
        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
      });
    });

    describe('Reject after LockConfirmed', async function () {
      let payloadDC: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() reverts after lock confirmed', async function () {
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        );
        await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);

        // prettier-ignore
        await expect(sar.connect(recipient).reject([{ txId, vout: 0 }]))
          .to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });
    });

    describe('Reject bulk', async function () {
      beforeEach(async () => {
        await snapshot.restore();
      });

      it('reject() multiple utxos', async function () {
        const numberOfUtxos = 10;
        const utxos: Array<ISmartAccountsRegistry.UTXOshortStruct> = [];
        for (let i = 0; i < numberOfUtxos; i++) {
          utxos.push({ txId, vout: BigInt(i) });
        }

        let tx = await sar.connect(recipient).reject(utxos);
        for (const utxo of utxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'LockRejected')
            .withArgs(recipient.address, utxo.txId, utxo.vout);
          expect(await utxoStatus(utxo.txId, utxo.vout)).to.be.equal(0);
        }

        // each one is closed to registration afterwards, by either route
        for (let i = 0; i < numberOfUtxos; i++) {
          expect(await sar.canStoreLockData(dstAddress, txId, i)).to.be.false;
          await expect(
            sar.connect(operator).verifyAndStoreLockData(
              toLockPendingSet({
                txId,
                vout: i,
                value: amount,
                defiAddress: dstAddress,
                defiAdapterAddress: ethers.ZeroAddress,
                tweak,
                operatorUnlockSig: signatures3[0],
                unlockingChallengeResolutionSig: signatures3[1],
                rebalanceChallengeResolutionSig: signatures3[2],
                unlockAddressScript: unlockAddressScript1
              })
            )
          ).to.be.revertedWithCustomError(sar, 'UTXORejected');
          expect(await utxoStatus(txId, i)).to.be.equal(0);
        }
      });

      it('reject() reveted when contains dups', async function () {
        const utxos = [
          { txId, vout: 0 },
          { txId, vout: 1 },
          { txId, vout: 0 }
        ];

        // prettier-ignore
        await expect(sar.connect(recipient).reject(utxos))
          .to.be.revertedWithCustomError(sar, 'UTXORejected');
      });

      it('reject() reveted when empty', async function () {
        await expect(sar.connect(recipient).reject([])).to.not.emit(sar, 'LockRejected');
      });
    });

    describe('Other account can not reject deposit', async function () {
      let payloadDC: string;
      let proofDC: string;

      beforeEach(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() before LockPending', async function () {
        await sar.connect(signer1).reject([{ txId, vout: 0 }]);

        const tx = await sar.connect(operator).verifyAndStoreLockData(toLockPendingSet({
          txId,
          vout,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })); // prettier-ignore
        await expect(tx).to.emit(sar, 'LockPending').withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
        await expect(tx).to.not.emit(mailbox, 'MessageSent');

        expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(1); // CollateralPending
        expect(await utxoStatus(txId, vout)).to.be.equal(0); // still unbound
      });

      it('reject() between LockPending and LockConfirmed', async function () {
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        );

        await sar.connect(signer1).reject([{ txId, vout: 0 }]);

        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(tx).to.not.emit(mailbox, 'MessageSent');
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
      });

      it('reject() recipient can reject if other account rejected earlier', async function () {
        await sar.connect(signer1).reject([{ txId, vout: 0 }]);
        await sar.connect(recipient).reject([{ txId, vout: 0 }]);

        const rBody = getPayloadForAction(
          [encode(['bytes32'], [txId]), vout, amount, LockDiscardedAction.Rejected],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        // the recipient's own rejection is the one that counts, and the
        // confirmation reports it without anything having been registered
        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);

        expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
      });
    });

    describe('Reject rebalanced UTXO', async function () {
      let payloadDC: string;
      let proofDC: string;

      beforeEach(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject reverts when UTXO is rebalanced', async function () {
        await sar.connect(operator).verifyAndStoreLockData(
          toLockPendingSet({
            txId,
            vout,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        );
        await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);

        // burn above the rebalance threshold (100) so the account reads imbalanced
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 101n);
        await sar.connect(rebalancer).rebalance(recipient, 100);
        expect(await utxoStatus(txId, vout)).to.be.eq(3n);

        // prettier-ignore
        await expect(sar.connect(recipient).reject([{ txId, vout }]))
          .to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });
    });

    // A depositor's two-step registration escrows a fee, so refusing the deposit
    // has to settle that escrow as well as close the outpoint to the caller.
    describe('Reject of a depositor pre-registration', function () {
      before(async () => {
        await snapshot.restore();
        await setRegistrationParams();
      });

      describe('Escrowed registration fee is settled on reject', function () {
        it('reject() before the time limit is allowed but forfeits the whole escrow', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          const claimableBefore = await sar.claimableFees();

          // the operator's window has not passed: the depositor may still exit, but
          // the escrow goes to the operator — waiting would have refunded it in full
          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, 0n, registrationFee);
          await expect(tx).to.changeEtherBalance(recipient, 0n);
          await expect(tx).to.changeEtherBalance(sar, 0n);
          expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee);
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(REJECTED);

          // the escrow is gone for good: nothing is paid out once the window passes
          await mine(registrationTimeLimit);
          await expect(sar.connect(recipient).reject([{ txId, vout }])).to.be.revertedWithCustomError(
            sar,
            'UTXORejected'
          );
        });

        it('reject() of a completed registration before the time limit forfeits the escrow too', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
          const claimableBefore = await sar.claimableFees();

          // not even the snapshotted refund: that is owed only once the window has passed
          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, 0n, registrationFee);
          await expect(tx).to.changeEtherBalance(recipient, 0n);
          expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee);
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(REJECTED);
        });

        it('reject() refunds from the deadline block itself', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]); // deadline = this block + time limit
          // the next transaction lands exactly on the deadline block
          await mine(registrationTimeLimit - 1n);
          await expect(sar.connect(recipient).reject([{ txId, vout }])).to.changeEtherBalance(
            recipient,
            registrationFee
          );
        });

        it('reject() honours the time limit in force when the fee was escrowed', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);

          // Raising the limit afterwards does not push this registration's deadline out:
          // the escrow snapshotted the block it becomes refundable at.
          await setRegistrationParams(registrationFee, registrationTimeLimit * 100n, registrationRefund);
          await mine(registrationTimeLimit);
          await expect(sar.connect(recipient).reject([{ txId, vout }])).to.changeEtherBalance(
            recipient,
            registrationFee
          );

          // and lowering it does not bring a fresh registration's deadline forward:
          // rejecting now is still an early exit, forfeiting the escrow
          const later = randomBigInt(6);
          await setRegistrationParams(registrationFee, registrationTimeLimit * 100n, registrationRefund);
          await storeLockData([later]);
          await setRegistrationParams();
          await mine(registrationTimeLimit);
          // prettier-ignore
          await expect(sar.connect(recipient).reject([{ txId, vout: later }]))
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, later, 0n, registrationFee);
          await setRegistrationParams();
        });

        it('reject() of an unsigned pre-registration refunds in full and keeps the record', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await mine(registrationTimeLimit);

          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'LockRejected')
            .withArgs(dstAddress, txId, vout);
          // nothing was spent on it, so the whole escrow goes back
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, registrationFee, 0n);
          await expect(tx).to.changeEtherBalance(recipient, registrationFee);
          expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;

          // the record is retained for the arbitration path; its status reads Rejected
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(REJECTED);
          expect((await sar.getUTXODetails(dstAddress, txId, vout)).utxo.value).to.be.equal(amount);
        });

        it('reject() of a completed utxo refunds only the refundable part', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
          await mine(registrationTimeLimit);

          const retained = registrationFee - registrationRefund;
          const claimableBefore = await sar.claimableFees();
          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, registrationRefund, retained);
          await expect(tx).to.changeEtherBalance(recipient, registrationRefund);
          // what the operator spent posting the signatures stays behind for them
          await expect(tx).to.changeEtherBalance(sar, -registrationRefund);
          expect((await sar.claimableFees()) - claimableBefore).to.be.equal(retained);
        });

        // L-03 Audit
        it('Change in refund amount cannot reprice an outstanding escrow', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]); // snapshots refund = registrationRefund
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
          const claimableBefore = await sar.claimableFees();

          // admin drops the refund to zero while the depositor is still in the lockout
          await setRegistrationParams(registrationFee * 2n, registrationTimeLimit * 2n, 0n);

          // the depositor still gets the refund promised at payment, not the new zero
          await mine(registrationTimeLimit);
          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          await expect(tx).to.changeEtherBalance(recipient, registrationRefund);
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, registrationRefund, registrationFee - registrationRefund);

          expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee - registrationRefund);

          await setRegistrationParams();
        });

        it('Refund can increase', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]); // snapshots refund = registrationRefund
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
          const claimableBefore = await sar.claimableFees();

          // admin drops the refund to zero while the depositor is still in the lockout
          await setRegistrationParams(registrationFee, registrationTimeLimit, registrationFee);

          // the depositor still gets the refund promised at payment, not the new zero
          await mine(registrationTimeLimit);
          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          await expect(tx).to.changeEtherBalance(recipient, registrationRefund);
          await expect(tx)
            .to.emit(sar, 'UtxoRegistrationFeeRefunded')
            .withArgs(dstAddress, txId, vout, registrationRefund, registrationFee - registrationRefund);

          expect((await sar.claimableFees()) - claimableBefore).to.be.equal(registrationFee - registrationRefund);

          await setRegistrationParams();
        });

        it('reject() by a third party does not touch the escrowed fee', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          // no time limit applies and no refund is paid: signer1 is not the depositor
          const tx = await sar.connect(signer1).reject([{ txId, vout }]);
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'LockRejected')
            .withArgs(signer1.address, txId, vout);
          await expect(tx).to.not.emit(sar, 'UtxoRegistrationFeeRefunded');
          // the fee stays escrowed in the registry
          await expect(tx).to.changeEtherBalance(sar, 0n);
        });

        it('reject() settles the caller own registration even after the outpoint went to someone else', async function () {
          const vout = randomBigInt(6);
          const tweakLocal = randomHex(112);
          // the depositor pre-registers, but the Ledger confirms the same outpoint to
          // another account entirely
          await storeLockData([vout]);
          await sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout,
              value: amount,
              defiAddress: signer1.address,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak: tweakLocal,
              operatorUnlockSig: signature1,
              unlockingChallengeResolutionSig: signature2,
              rebalanceChallengeResolutionSig: signature3,
              unlockAddressScript
            })
          );
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            signer1.address,
            tweakLocal,
            signatures3,
            unlockAddressScript
          );
          await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive
          await mine(registrationTimeLimit);

          // the stranded escrow is still the depositor's to reclaim: an unsigned record
          // of their own lifts the "already collateral" guard, the operator having spent
          // nothing on it
          await expect(sar.connect(recipient).reject([{ txId, vout }])).to.changeEtherBalance(
            recipient,
            registrationFee
          );
          // ...whereas somebody with nothing at stake here is refused
          await expect(sar.connect(pauser).reject([{ txId, vout }])).to.be.revertedWithCustomError(
            sar,
            'UTXOAlreadyUsed'
          );
        });

        // L-01 Audit
        it('reject() frontrunner can get full refund if data is not completed', async function () {
          const vout = randomBigInt(6);
          const victimTweak = randomHex(112);
          // frontrunner and recipient store data
          await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
          await storeLockData([vout], { tweak: victimTweak });

          // complete and mint for recipient
          await completeFor(dstAddress, vout);
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            victimTweak,
            signatures3,
            unlockAddressScript
          );
          await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive and bound to the recipient

          // The front-runner still holds an unsigned pre-registration which can not be completed
          await expect(completeFor(signer1.address, vout)).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
          expect(await utxoStatusByAccount(signer1.address, txId, vout)).to.be.equal(SIGNATURES_PENDING);

          // front-runner rejects and get full refund
          await mine(registrationTimeLimit);
          const txReject = await sar.connect(signer1).reject([{ txId, vout }]);
          await expect(txReject).to.changeEtherBalance(signer1, registrationFee);
        });

        // L-01 Audit
        it('reject() frontrunner can get only partial refund after completion', async function () {
          const vout = randomBigInt(6);
          const victimTweak = randomHex(112);
          // The data stored and completed for frontrunner
          await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
          await completeFor(signer1.address, vout);

          await storeLockData([vout], { tweak: victimTweak });
          await completeFor(dstAddress, vout);

          // front-runner rejects and get only partial refund
          await mine(registrationTimeLimit);
          const txReject = await sar.connect(signer1).reject([{ txId, vout }]);
          await expect(txReject).to.changeEtherBalance(signer1, registrationRefund);

          // Store and mint for real recipient
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            victimTweak,
            signatures3,
            unlockAddressScript
          );
          await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive and bound to the recipient
        });

        // L-01 Audit
        it('reject() frontrunner gets no refund after mint', async function () {
          const vout = randomBigInt(6);
          const victimTweak = randomHex(112);
          // The data stored and completed for frontrunner
          await storeLockData([vout], { tweak: victimTweak, sender: signer1 });
          await completeFor(signer1.address, vout);

          await storeLockData([vout], { tweak: victimTweak });
          await completeFor(dstAddress, vout);

          // Store and mint for real recipient
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            victimTweak,
            signatures3,
            unlockAddressScript
          );
          await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          expect(await utxoStatus(txId, vout)).to.be.equal(2); // CollateralActive and bound to the recipient

          await mine(registrationTimeLimit);
          await expect(sar.connect(signer1).reject([{ txId, vout }])).to.be.revertedWithCustomError(
            sar,
            'UTXOAlreadyUsed'
          );
        });
      });

      describe('Rejection is final and keeps the record', function () {
        it('reject() of an already rejected utxo reports UTXORejected', async function () {
          // Rejection is the record's own status, so a second reject() meets `Rejected`
          // first and names it, rather than falling through to a generic "already used".
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await mine(registrationTimeLimit);
          await sar.connect(recipient).reject([{ txId, vout }]);
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(REJECTED);
          // prettier-ignore
          await expect(sar.connect(recipient).reject([{ txId, vout }]))
            .to.be.revertedWithCustomError(sar, 'UTXORejected');
        });

        it('reject() of an unsigned pre-registration closes both registration routes', async function () {
          const vout = randomBigInt(6);
          const tweakLocal = randomHex(112);
          await storeLockData([vout]);
          await mine(registrationTimeLimit);
          await sar.connect(recipient).reject([{ txId, vout }]);
          // the record is retained (status Rejected), and that status closes both
          // registration routes...
          expect(await utxoStatusByAccount(dstAddress, txId, vout)).to.be.equal(REJECTED);
          expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.false;

          // ...and so is the operator's, both paths refusing a rejected outpoint alike
          await expect(
            sar.connect(operator).verifyAndStoreLockData(
              toLockPendingSet({
                txId,
                vout,
                value: amount,
                defiAddress: dstAddress,
                defiAdapterAddress: ethers.ZeroAddress,
                tweak: tweakLocal,
                operatorUnlockSig: signature1,
                unlockingChallengeResolutionSig: signature2,
                rebalanceChallengeResolutionSig: signature3,
                unlockAddressScript
              })
            )
          ).to.be.revertedWithCustomError(sar, 'UTXORejected');
          expect(await utxoStatus(txId, vout)).to.be.equal(0); // still unbound

          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            tweakLocal,
            signatures3,
            unlockAddressScript
          );
          // the Ledger is told regardless: the confirmation reports the refusal from the
          // message alone, with no registration to bind
          const rejectedBody = getPayloadForAction(
            [encode(['bytes32'], [txId]), vout, amount, LockDiscardedAction.Rejected],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const rejectedPayload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            1,
            encode(['address'], [sar.address]),
            ASSETS_MODULE_ADDRESS,
            LEDGER_CALLER,
            rejectedBody
          );
          const mintTx = await mailbox.connect(operator).deliverAndHandle(payloadDC, proofDC);
          await expect(mintTx).to.not.emit(nativeLbtc, 'Transfer');
          // prettier-ignore
          await expect(mintTx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rejectedPayload);
          expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
        });

        // C-02 audit
        it('reject keeps a signed record readable per-account with no confirmation', async function () {
          // Ledger-down: the depositor rejects and withdraws on Bitcoin, and no
          // confirmation ever arrives to write the outpoint-level status. The
          // arbitration path must still read the record — with its signatures — from
          // the tweak-derived account. Deleting it here was the bug.
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          const el = completionElement(vout);
          await sar.connect(operator).completeLockData({ txId, defiAddress: dstAddress, elements: [el] });
          await mine(registrationTimeLimit);

          await sar.connect(recipient).reject([{ txId, vout }]);

          const [details] = await sar.getUTXODetailsWithTweak(dstAddress, txId, vout);
          expect(details.status).to.be.equal(REJECTED);
          expect(details.utxo.value).to.be.equal(amount);
          expect(details.utxo.operatorUnlockSig).to.be.deep.equal(el.operatorUnlockSig);
          expect(details.utxo.unlockingChallengeResolutionSig).to.be.deep.equal(el.unlockingChallengeResolutionSig);
          expect(details.utxo.rebalanceChallengeResolutionSig).to.be.deep.equal(el.rebalanceChallengeResolutionSig);
          expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;
        });

        it('storeLockData() refuses a utxo the caller has rejected', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await mine(registrationTimeLimit);
          await sar.connect(recipient).reject([{ txId, vout }]);
          expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;

          // refusing a deposit is final: the depositor cannot register their way back
          // in, and the helper says so before any fee is paid
          expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.false;
          await expect(storeLockData([vout])).to.be.revertedWithCustomError(sar, 'UTXORejected');

          // the rejection is the caller's own, so it does not close the utxo to others
          expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.true;
        });

        it('canStoreLockData() is false once the caller has rejected the utxo', async function () {
          const vout = randomBigInt(6);
          expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.true;

          // a plain rejection, with nothing of the caller's own registered
          await sar.connect(signer1).reject([{ txId, vout }]);
          expect(await sar.isUTXORejected(signer1.address, txId, vout)).to.be.true;
          expect(await sar.canStoreLockData(signer1.address, txId, vout)).to.be.false;
          // one account's rejection never speaks for anybody else
          expect(await sar.canStoreLockData(dstAddress, txId, vout)).to.be.true;
        });

        it('completeLockData() cannot sign a registration the depositor rejected', async function () {
          // unsigned rejection: the record is gone, so there is nothing to sign
          const unsigned = randomBigInt(6);
          await storeLockData([unsigned]);
          await mine(registrationTimeLimit);
          await sar.connect(recipient).reject([{ txId, vout: unsigned }]);
          await expect(
            sar
              .connect(operator)
              .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(unsigned)] })
          ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');

          // signed rejection: the record is kept, but completing it twice was never
          // allowed either
          const signed = randomBigInt(6);
          await storeLockData([signed]);
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(signed)] });
          await mine(registrationTimeLimit);
          await sar.connect(recipient).reject([{ txId, vout: signed }]);
          await expect(
            sar
              .connect(operator)
              .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(signed)] })
          ).to.be.revertedWithCustomError(sar, 'WrongUtxoStatus');
        });

        it('reject() works for a completed utxo after the time limit and blocks the mint', async function () {
          const vout = randomBigInt(6);
          const tweakLocal = randomHex(112);
          await storeLockData([vout], { tweak: tweakLocal });
          await sar
            .connect(operator)
            .completeLockData({ txId, defiAddress: dstAddress, elements: [completionElement(vout)] });
          await mine(registrationTimeLimit);

          const tx = await sar.connect(recipient).reject([{ txId, vout }]);
          await expect(tx).to.changeEtherBalance(recipient, registrationRefund);

          // an incoming LockConfirmed now takes the rejected path and does not
          // credit the operator any further (the escrow was already settled)
          const claimableBefore = await sar.claimableFees();
          const { payloadDC, proofDC } = await depositKit.prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            tweakLocal,
            signatures3,
            unlockAddressScript
          );
          const mintTx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
          await expect(mintTx).to.not.emit(nativeLbtc, 'Transfer');
          await expect(mintTx).to.not.emit(sar, 'UtxoRegistrationFeeRefunded');
          expect(await utxoStatus(txId, vout)).to.be.equal(5); // Rejected
          expect(await sar.claimableFees()).to.be.equal(claimableBefore);
        });
      });

      // A contract may pay the registration fee and still have no payable receive, so
      // pushing the refund at the caller would leave it unable to refuse a deposit at
      // all. The two-argument reject() names somewhere the refund can go.
      describe('reject() with an explicit refund recipient', function () {
        let depositor: NonPayableDepositorMock & Addressable;
        let depositorAddress: string;
        const depositorVout = 4242n;

        const depositorSet = (tweakLocal: string) => ({
          txId,
          defiAddress: depositorAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak: tweakLocal,
          unlockAddressScript,
          elements: [depositorElement(depositorVout)]
        });

        beforeEach(async function () {
          await setRegistrationParams();
          const factory = await ethers.getContractFactory('NonPayableDepositorMock');
          depositor = (await factory.deploy(sar.address, {
            value: registrationFee * 10n
          })) as NonPayableDepositorMock & Addressable;
          await depositor.waitForDeployment();
          depositorAddress = await depositor.getAddress();
          // it can hold and send ETH — it just cannot be sent any
          expect(await ethers.provider.getBalance(depositorAddress)).to.be.equal(registrationFee * 10n);

          await depositor.storeLockData(depositorSet(randomHex(112)), registrationFee);
          expect(await utxoStatusByAccount(depositorAddress, txId, depositorVout)).to.be.equal(6); // SignaturesPending
          await mine(registrationTimeLimit);
        });

        it('reject() to the caller reverts when the caller cannot take ETH', async function () {
          // solady's ETHTransferFailed, which is not in the registry ABI
          await expect(depositor.reject([{ txId, vout: depositorVout }])).to.be.reverted;
          // the refusal did not happen, so nothing was settled
          expect(await utxoStatusByAccount(depositorAddress, txId, depositorVout)).to.be.equal(6);
          expect(await sar.isUTXORejected(depositorAddress, txId, depositorVout)).to.be.false;
        });

        it('reject() to a named recipient refuses the deposit and pays the refund', async function () {
          const tx = await depositor.rejectTo([{ txId, vout: depositorVout }], signer1.address);

          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'LockRejected')
            .withArgs(depositorAddress, txId, depositorVout);
          // the escrow was never signed, so it comes back in full — to signer1
          await expect(tx).to.changeEtherBalances([signer1, depositor], [registrationFee, 0n]);
          expect(await sar.isUTXORejected(depositorAddress, txId, depositorVout)).to.be.true;
          expect(await utxoStatusByAccount(depositorAddress, txId, depositorVout)).to.be.equal(REJECTED);
        });

        it('reject() rejects a zero refund recipient', async function () {
          // prettier-ignore
          await expect(
            sar.connect(recipient).rejectTo([{ txId, vout: depositorVout }], ethers.ZeroAddress)
          ).to.be.revertedWithCustomError(sar, 'ZeroAddress');
        });

        it('reject() lets an EOA send its refund elsewhere too', async function () {
          const vout = randomBigInt(6);
          await storeLockData([vout]);
          await mine(registrationTimeLimit);

          const tx = await sar.connect(recipient).rejectTo([{ txId, vout }], signer1.address);
          await expect(tx).to.changeEtherBalances([signer1, recipient], [registrationFee, 0n]);
          expect(await sar.isUTXORejected(dstAddress, txId, vout)).to.be.true;
        });
      });
    });
  });

  describe('Rebalance', function () {
    describe('Default order', function () {
      before(async () => {
        await snapshot.restore();
      });

      const args = [
        {
          name: '1 utxo',
          count: 1
        },
        {
          name: '10 utxos',
          count: 10
        },
        {
          name: '100 utxos',
          count: 100
        }
      ];

      args.forEach(arg => {
        it(`Rebalance all ${arg.name}`, async function () {
          const numberOfUtxos = arg.count;
          const utxos: Array<ISmartAccountsRegistry.UTXOshortStruct> = [];
          let totalDeposited = 0n;
          const expectedGmpMessages: Array<RegExp> = [];
          for (let i = 0; i < numberOfUtxos; i++) {
            // Build and deliver locks
            const vout = randomBigInt(8);
            const value = 100_000n * BigInt(i + 1);
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              value,
              dstAddress,
              ethers.ZeroAddress,
              tweak,
              signatures3,
              unlockAddressScript,
              sarBytes,
              [notary1, notary2],
              [true, true],
              signer1
            );

            totalDeposited += value;
            utxos.push({ txId, vout });

            // Expected rebalance gmp message
            const body = getPayloadForAction(
              [encode(['bytes32'], [txId]), vout, value, LockDiscardedAction.SpentOnRebalance],
              BSA_LOCK_DISCARDED_MSG_SELECTOR
            );
            const payload = getGMPPayload(
              encode(['address'], [mailbox.address]),
              CHAIN_ID,
              LEDGER_CHAIN_ID,
              123456789,
              encode(['address'], [sar.address]),
              ASSETS_MODULE_ADDRESS,
              LEDGER_CALLER,
              body
            );
            expectedGmpMessages.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
          }
          expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(totalDeposited);

          await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, totalDeposited);
          expect(await sar.isImbalanced(recipient)).to.be.true;

          const tx = await sar.connect(rebalancer).rebalance(recipient, numberOfUtxos);

          expect(await sar.isImbalanced(recipient)).to.be.false;
          for (const regex of expectedGmpMessages) {
            // prettier-ignore
            await expect(tx)
              .to.emit(mailbox, 'MessageSent')
              .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
          }
          for (const utxo of utxos) {
            expect(await utxoStatus(utxo.txId, utxo.vout)).to.be.eq(3n);
          }
          const actualUtxos = await sar['getUTXOsForAccount(address)'](recipient);
          expect(actualUtxos).to.be.empty;
        });
      });

      args.forEach(arg => {
        it(`Rebalance partially ${arg.name}`, async function () {
          const utxos: Array<SpentOnRebalanceEvent.OutputObject> = [];
          let totalDeposited = 0n;
          // const recipient = ethers.Wallet.createRandom().address;

          for (let i = 0; i < 100; i++) {
            // Build and deliver locks
            const vout = randomBigInt(8);
            const value = 100_000n * BigInt(i + 1);
            utxos.push({
              txId,
              vout,
              value,
              account: recipient.address
            });
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              value,
              recipient.address,
              ethers.ZeroAddress,
              tweak,
              signatures3,
              unlockAddressScript,
              sarBytes,
              [notary1, notary2],
              [true, true],
              signer1
            );
            totalDeposited += value;
          }
          // expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(totalDeposited);

          const utxosReversed = utxos.reverse();
          let burnAmount = 0n;
          const numberOfUtxos = arg.count;
          const expectedGmpMessages: Array<RegExp> = [];
          for (let i = 0; i < numberOfUtxos; i++) {
            const utxo = utxosReversed[i];
            burnAmount += utxo.value;

            // Expected rebalance gmp message
            const body = getPayloadForAction(
              [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.SpentOnRebalance],
              BSA_LOCK_DISCARDED_MSG_SELECTOR
            );
            const payload = getGMPPayload(
              encode(['address'], [mailbox.address]),
              CHAIN_ID,
              LEDGER_CHAIN_ID,
              123456789,
              encode(['address'], [sar.address]),
              ASSETS_MODULE_ADDRESS,
              LEDGER_CALLER,
              body
            );
            expectedGmpMessages.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
          }

          await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, burnAmount);

          const tx = await sar.connect(rebalancer).rebalance(recipient, numberOfUtxos);

          for (const regex of expectedGmpMessages) {
            // prettier-ignore
            await expect(tx)
              .to.emit(mailbox, 'MessageSent')
              .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
          }
        });
      });

      it('rebalance one by one', async function () {
        await snapshot.restore();
        const utxos: Array<SpentOnRebalanceEvent.OutputObject> = [];
        let totalDeposited = 0n;

        const numberOfUtxos = 10;
        for (let i = 0; i < numberOfUtxos; i++) {
          // Build and deliver locks
          const vout = randomBigInt(8);
          const value = 100_000n * BigInt(i + 1);
          utxos.push({
            txId,
            vout,
            value,
            account: recipient.address
          });
          await deliverUtxoData(
            sar,
            operator,
            mailbox,
            txId,
            vout,
            value,
            recipient.address,
            ethers.ZeroAddress,
            tweak,
            signatures3,
            unlockAddressScript,
            sarBytes,
            [notary1, notary2],
            [true, true],
            signer1
          );
          totalDeposited += value;
        }

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, totalDeposited);

        const utxosReversed = utxos.reverse();
        for (let i = 0; i < numberOfUtxos; i++) {
          const utxo = utxosReversed[i];

          // Expected rebalance gmp message
          const body = getPayloadForAction(
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.SpentOnRebalance],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const payload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            123456789,
            encode(['address'], [sar.address]),
            ASSETS_MODULE_ADDRESS,
            LEDGER_CALLER,
            body
          );
          const regex = new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}'));

          const tx = await sar.connect(rebalancer).rebalance(recipient, 1);
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        expect(await sar.isImbalanced(recipient)).to.be.false;
      });

      it('rebalance() reentered from a defi adapter during the mint is blocked by the guard', async function () {
        await snapshot.restore();

        // A defi adapter that re-enters rebalance() from inside deposit(), i.e.
        // during the very mint that is crediting this deposit.
        const reentrantAdapter = await deployContract<BsaReentrantRebalanceAdapterMock>(
          'BsaReentrantRebalanceAdapterMock',
          [nativeLbtc.address, sar.address, ethers.MaxUint256],
          false
        );
        const adapterAddress = await reentrantAdapter.getAddress();
        await sar.connect(defiAdmin).addDefiProtocol(adapterAddress);
        // The re-entering frame carries REBALANCE_ADMIN_ROLE, the only bound the finding names.
        await sar.connect(owner).grantRole(await sar.REBALANCE_ADMIN_ROLE(), adapterAddress);

        const value = 100_000n;
        // Store the lock and deliver LockConfirmed; the mint routes value through the adapter.
        const tx = await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          vout,
          value,
          dstAddress,
          adapterAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );

        // The guard reverts the reentrant rebalance with ReentrancyGuardReentrantCall
        // (selector 0x3ee5aeb5); the mint catches it and falls back to a direct transfer.
        await expect(tx).to.not.emit(sar, 'SpentOnRebalance');
        await expect(tx)
          .to.emit(sar, 'LockActivatedDepositSkipped')
          .withArgs(dstAddress, adapterAddress, value, '0x3ee5aeb5');

        // The deposit is neither seized nor reported spent: active collateral, in the
        // account's list, and the full amount delivered to the recipient.
        expect(await utxoStatus(txId, vout)).to.be.eq(2n); // CollateralActive
        expect((await sar['getUTXOsForAccount(address)'](dstAddress)).length).to.be.eq(1);
        expect(await sar.isImbalanced(recipient)).to.be.false;
        expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(value);
      });

      it('rebalance() 0 utxos', async function () {
        await snapshot.restore();
        const amount = randomBigInt(8);
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          vout,
          amount,
          dstAddress,
          ethers.ZeroAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, amount);

        const tx = await sar.connect(rebalancer).rebalance(recipient, 0);
        expect(await sar.isImbalanced(recipient)).to.be.true;

        await expect(tx).to.not.emit(mailbox, 'MessageSent');
      });

      it('rebalance() cost is set by utxoLimit, not by the size of the UTXO set', async function () {
        // Spends exactly one UTXO out of `count`, and returns what that cost.
        // The untouched UTXOs must not be read, so the two runs have to match:
        // otherwise the gas of the privileged corrective path grows with every
        // deposit an account ever made, until it no longer fits in a block.
        const rebalanceOneOf = async (count: number) => {
          await snapshot.restore();
          const values: bigint[] = [];
          let totalDeposited = 0n;
          for (let i = 0; i < count; i++) {
            const value = 100_000n * BigInt(i + 1);
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              randomBigInt(8),
              value,
              recipient.address,
              ethers.ZeroAddress,
              tweak,
              signatures3,
              unlockAddressScript,
              sarBytes,
              [notary1, notary2],
              [true, true],
              signer1
            );
            values.push(value);
            totalDeposited += value;
          }

          // a deficit the last UTXO alone covers, so the loop exits after one
          const last = values[values.length - 1];
          await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, last);
          expect(await sar.isImbalanced(recipient)).to.be.true;

          const tx = await sar.connect(rebalancer).rebalance(recipient, 1);
          // the survivors keep their value in expectedBalance
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'AccountBalanceUpdated')
            .withArgs(recipient.address, totalDeposited - last);
          expect(await sar.isImbalanced(recipient)).to.be.false;
          expect(await sar['getUTXOsForAccount(address)'](recipient)).to.be.length(count - 1);

          return (await tx.wait())!.gasUsed;
        };

        expect(await rebalanceOneOf(100)).to.be.eq(await rebalanceOneOf(10));
      });

      it('rebalance() rejects when account is balanced', async function () {
        await snapshot.restore();
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          vout,
          randomBigInt(8),
          dstAddress,
          ethers.ZeroAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );

        await expect(sar.connect(rebalancer).rebalance(recipient, 1)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it('rebalance() rejects when account doesnt have locks', async function () {
        await snapshot.restore();
        await expect(sar.connect(rebalancer).rebalance(recipient, 1)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it('rebalance() rejects when imbalance is under threshold', async function () {
        await snapshot.restore();
        await sar.connect(owner).changeRebalanceThreshold(100n);

        const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
        const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
        await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
        const adapterAddress = await mockAdapter.getAddress();

        const depositAmount = 10_000n;
        const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await depositKit.prepareDepositMsgs(
          txId,
          vout,
          depositAmount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          adapterAddress,
          true
        );
        await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
        expect(await sar.isImbalanced(recipient)).to.be.false;

        // Burn exactly the threshold (100 wei) out of the adapter -> 100 wei imbalance
        await mockAdapter.connect(signer1).withdraw(dstAddress, 100n, treasury.address);
        expect(await sar.currentBalance(recipient)).to.be.equal(depositAmount - 100n);
        expect(await sar.isImbalanced(recipient)).to.be.false;

        // Imbalance does not exceed the threshold, so rebalance is rejected
        await expect(sar.connect(rebalancer).rebalance(recipient, 1)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });
    });

    describe('Sorted', function () {
      before(async () => {
        await snapshot.restore();
      });

      const args = [
        {
          name: '1/n utxo',
          total: 10,
          length: 1,
          sorted: 1,
          sortedFrom: 0
        },
        {
          name: '2/n utxos',
          total: 10,
          length: 2,
          sorted: 2,
          sortedFrom: 0
        },
        {
          name: 'n/n utxos',
          total: 10,
          length: 10,
          sorted: 10,
          sortedFrom: 0
        },
        {
          name: 'match in the 1st half',
          total: 10,
          length: 4,
          sorted: 2,
          sortedFrom: 2
        },
        {
          name: 'match in the 2nd half',
          total: 10,
          length: 4,
          sorted: 2,
          sortedFrom: 0
        }
      ];

      args.forEach(arg => {
        let recipient: HardhatEthersSigner;

        it(`sort ${arg.name} and rebalance`, async function () {
          recipient = await ethers.getImpersonatedSigner(ethers.Wallet.createRandom().address);
          await owner.sendTransaction({ to: recipient.address, value: e18 });

          const utxos: Array<ISmartAccountsRegistry.UTXOshortStruct> = [];
          let totalDeposited = 0n;
          const txId = ethers.hexlify(ethers.randomBytes(32));
          for (let i = 0; i < arg.total; i++) {
            // Build and deliver locks
            const vout = BigInt(i);
            const value = 100_000n * BigInt(i + 1);
            utxos.push({
              txId,
              vout
            });

            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              value,
              recipient.address,
              ethers.ZeroAddress,
              tweak,
              signatures3,
              unlockAddressScript,
              sarBytes,
              [notary1, notary2],
              [true, true],
              signer1
            );
            totalDeposited += value;
          }
          expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(totalDeposited);

          const sorted = utxos.slice(arg.sortedFrom, arg.sortedFrom + arg.sorted);
          const unsortedBeginning = utxos.reverse().slice(0, arg.sortedFrom);
          const unsortedEnding = utxos.slice(arg.sortedFrom + arg.sorted, arg.length);
          const sortList = [...unsortedBeginning, ...sorted, ...unsortedEnding];

          await sar.connect(recipient).setPreferredRebalanceOrder(sortList);

          const actual = await sar['getUTXOsForAccount(address)'](recipient.address);
          const sortedUtxos: ISmartAccountsRegistry.UTXOshortStruct[] = actual
            .map(v => ({
              txId: v.utxo.txId,
              vout: v.utxo.vout
            }))
            .reverse();

          expect([...sortedUtxos]).to.have.deep.members(utxos);
          expect(sortedUtxos.slice(0, arg.length)).to.deep.equal(sortList);
        });

        it(`rebalance`, async function () {
          const utxos = await sar['getUTXOsForAccount(address)'](recipient.address);
          const rebalancesUtxos = [...utxos].reverse().slice(0, arg.length);

          const expectedGmpMessages: Array<RegExp> = [];
          let burnAmount = 0n;
          rebalancesUtxos.forEach(utxo => {
            burnAmount += utxo.utxo.value;

            // Expected rebalance gmp message
            const body = getPayloadForAction(
              [
                encode(['bytes32'], [utxo.utxo.txId]),
                utxo.utxo.vout,
                utxo.utxo.value,
                LockDiscardedAction.SpentOnRebalance
              ],
              BSA_LOCK_DISCARDED_MSG_SELECTOR
            );
            const payload = getGMPPayload(
              encode(['address'], [mailbox.address]),
              CHAIN_ID,
              LEDGER_CHAIN_ID,
              123456789,
              encode(['address'], [sar.address]),
              ASSETS_MODULE_ADDRESS,
              LEDGER_CALLER,
              body
            );
            expectedGmpMessages.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
          });

          await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, burnAmount);

          const tx = await sar.connect(rebalancer).rebalance(recipient, arg.length);

          for (const regex of expectedGmpMessages) {
            // prettier-ignore
            await expect(tx)
              .to.emit(mailbox, 'MessageSent')
              .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
          }
        });
      });

      const invalidArgs = [
        {
          name: 'unknown txId',
          list: [{ txId: ethers.hexlify(ethers.randomBytes(32)), vout: 0 }],
          error: 'UTXOUnknown'
        },
        {
          name: 'unknown vout',
          list: [{ txId, vout: Number(randomBigInt(8)) }],
          error: 'UTXOUnknown'
        },
        {
          name: 'list contains dups',
          list: [
            { txId, vout: 0 },
            { txId, vout: 0 }
          ],
          error: 'UTXOUnknown'
        }
      ];

      invalidArgs.forEach(arg => {
        it(`setPreferredRebalanceOrder rejects when ${arg.name}`, async function () {
          await snapshot.restore();
          let totalDeposited = 0n;
          const numberOfUtxos = 10;

          for (let i = 0; i < numberOfUtxos; i++) {
            // Build and deliver locks
            const vout = randomBigInt(i);
            const value = 100_000n * BigInt(i + 1);
            totalDeposited += value;
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              value,
              dstAddress,
              ethers.ZeroAddress,
              tweak,
              signatures3,
              unlockAddressScript,
              sarBytes,
              [notary1, notary2],
              [true, true],
              signer1
            );
          }
          expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(totalDeposited);

          // prettier-ignore
          await expect(sar.connect(recipient).setPreferredRebalanceOrder(arg.list)).to.be
            .revertedWithCustomError(sar, arg.error)
            .withArgs(arg.list[0].txId, arg.list[0].vout);
        });
      });

      it('setPreferredRebalanceOrder: rejects when there is no lock', async () => {
        await snapshot.restore();
        await expect(
          sar.connect(recipient).setPreferredRebalanceOrder([
            {
              txId,
              vout: 0
            }
          ])
        ).to.be.revertedWithCustomError(sar, 'UnexpectedUtxoList');
      });
    });
  });

  describe('CooperativeUnlock', function () {
    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let totalDeposited: bigint;
    const numberOfUtxos = 10;

    beforeEach(async () => {
      await snapshot.restore();

      utxos = [];
      totalDeposited = 0n;
      for (let i = 0; i < numberOfUtxos; i++) {
        const vout = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        totalDeposited += value;
        utxos.push({
          txId,
          vout,
          value,
          account: dstAddress
        });

        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          Number(vout),
          Number(value),
          dstAddress,
          ethers.ZeroAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }
    });

    it('cooperativeUnlock one by one by id', async () => {
      const gas: Array<bigint> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const index = Math.floor(Math.random() * (numberOfUtxos - i));
        const utxosBefore = await sar['getUTXOsForAccount(address,uint256,uint256)'](
          RECIPIENT_ADDRESS,
          index,
          index + 1
        );
        const utxo = utxosBefore[0].utxo;

        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          i + 1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        console.log(await sarConfig.getCooperativeUnlockFee(1));

        const tx = await sar.connect(recipient)['unlock(uint256[],uint256)']([index], utxo.value);
        const receipt = await tx.wait();
        // @ts-ignore
        gas.push(receipt?.gasUsed);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'Unlocked')
          .withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);

        const status = await utxoStatus(utxo.txId, utxo.vout);
        expect(status).to.be.equal(4); // Unlocked
      }
      printMaxAndP95(gas);
    });

    it('cooperativeUnlock one by one by txid:vout', async () => {
      const gas: Array<bigint> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const utxo = utxos[i];
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          i + 1,
          encode(['address'], [sar.address]),
          ASSETS_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const tx = await sar.connect(recipient)['unlock((bytes32,uint32)[])']([{ txId: utxo.txId, vout: i }]);
        const receipt = await tx.wait();
        // @ts-ignore
        gas.push(receipt?.gasUsed);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'Unlocked')
          .withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);

        const status = await utxoStatus(utxo.txId, utxo.vout);
        expect(status).to.be.equal(4); // Unlocked
      }
      printMaxAndP95(gas);
    });

    const args = [
      {
        name: 'first',
        unlockedUtxos: [0],
        activeUtxo: [...Array(numberOfUtxos).keys()].slice(1)
      },
      {
        name: 'last',
        unlockedUtxos: [numberOfUtxos - 1],
        activeUtxo: [...Array(numberOfUtxos - 1).keys()]
      },
      {
        name: 'all',
        unlockedUtxos: [...Array(numberOfUtxos).keys()],
        activeUtxo: []
      },
      {
        name: 'even',
        unlockedUtxos: [...Array(numberOfUtxos).keys()].filter(i => i % 2 === 0),
        activeUtxo: [...Array(numberOfUtxos).keys()].filter(i => i % 2 === 1)
      }
    ];

    args.forEach(arg => {
      it(`cooperativeUnlock by id ${arg.name}`, async function () {
        let totalAmount = 0n;
        const expectedGmpMessages: RegExp[] = [];
        arg.unlockedUtxos.forEach(id => {
          const utxo = utxos[id];
          totalAmount += utxo.value;

          const rBody = getPayloadForAction(
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const rPayload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            123456789,
            encode(['address'], [sar.address]),
            ASSETS_MODULE_ADDRESS,
            LEDGER_CALLER,
            rBody
          );

          //Make pattern nonce insensitive
          const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));
          expectedGmpMessages.push(regex);
        });

        const tx = await sar.connect(recipient)['unlock(uint256[],uint256)'](arg.unlockedUtxos, totalAmount);
        const receipt = await tx.wait();
        console.log('Tx Gas', receipt?.gasUsed);

        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos: ISmartAccountsRegistry.UTXOshortStruct[] = [];
        arg.activeUtxo.forEach(id => {
          expectedActiveUtxos.push(utxos[id]);
        });

        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.account
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);
      });

      it(`cooperativeUnlock by txId ${arg.name}`, async function () {
        let totalAmount = 0n;
        const expectedGmpMessages: RegExp[] = [];
        const utxosToUnlock: ISmartAccountsRegistry.UTXOshortStruct[] = [];
        arg.unlockedUtxos.forEach(id => {
          const utxo = utxos[id];
          totalAmount += utxo.value;

          utxosToUnlock.push({
            txId: utxo.txId,
            vout: utxo.vout
          });

          const rBody = getPayloadForAction(
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const rPayload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            123456789,
            encode(['address'], [sar.address]),
            ASSETS_MODULE_ADDRESS,
            LEDGER_CALLER,
            rBody
          );

          //Make pattern nonce insensitive
          const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));
          expectedGmpMessages.push(regex);
        });

        const tx = await sar.connect(recipient)['unlock((bytes32,uint32)[])'](utxosToUnlock);
        const receipt = await tx.wait();
        console.log('Tx Gas', receipt?.gasUsed);

        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos: ISmartAccountsRegistry.UTXOshortStruct[] = [];
        arg.activeUtxo.forEach(id => {
          expectedActiveUtxos.push(utxos[id]);
        });

        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.account
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);
      });
    });

    it('unlock when token balance is insufficient', async function () {
      const balanceBefore = await sar.currentBalance(recipient);
      await nativeLbtc.connect(recipient).transfer(signer1, balanceBefore);
      expect(await sar.currentBalance(recipient)).to.be.eq(0n);

      const indexes = [...Array(numberOfUtxos).keys()];
      await expect(
        sar.connect(recipient)['unlock(uint256[],uint256)'](indexes, balanceBefore)
      ).to.be.revertedWithCustomError(nativeLbtc, 'ERC20InsufficientBalance');
    });

    it('unlock rejects when the list is empty', async function () {
      // prettier-ignore
      await expect(sar.connect(recipient)['unlock((bytes32,uint32)[])']([]))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
    });

    it('unlock refunds ETH when no cooperative fee is owed', async function () {
      // The fee is zero by default (and the Mailbox charges nothing here), so
      // nothing is due. Any ETH sent anyway is refunded, never stranded.
      expect(await sarConfig.getCooperativeUnlockFee(1)).to.be.equal(0n);
      const overpay = await sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxos[0].value, { value: 1n });
      await expect(overpay).to.changeEtherBalance(treasury, 0n);
      await expect(overpay).to.changeEtherBalance(recipient, 0n, { includeFee: false });
      expect(await ethers.provider.getBalance(sar.address)).to.be.equal(0n);
    });

    describe('with constant and per-deposit fee', function () {
      const CONSTANT_FEE = 1000n;
      const PER_DEPOSIT_FEE = 250n;

      beforeEach(async () => {
        // Runs after parent beforeEach (snapshot restored + UTXOs delivered)
        // Treasury is already set at initialization; only fee setup is needed here
        await sarConfig.connect(owner).grantRole(await sarConfig.FEE_MANAGER_ROLE(), operator.address);
        await sarConfig.connect(operator).changeCooperativeUnlockFee(CONSTANT_FEE, PER_DEPOSIT_FEE);
      });

      it('single UTXO: fee = constantFee + perDepositFee', async function () {
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE * 1n;
        expect(await sarConfig.getCooperativeUnlockFee(1)).to.equal(expectedFee);

        const utxo = utxos[0];
        const claimableBefore = await sar.claimableFees();
        const tx = await sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxo.value, { value: expectedFee });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
        // the fee accrues to the pull-claimed pool, not pushed to the treasury
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(expectedFee);
      });

      it('Excess fees are returned to the sender', async function () {
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE * 1n;
        expect(await sarConfig.getCooperativeUnlockFee(1)).to.equal(expectedFee);

        const utxo = utxos[0];
        const claimableBefore = await sar.claimableFees();
        const tx = await sar
          .connect(recipient)
          ['unlock(uint256[],uint256)']([0], utxo.value, { value: expectedFee + 1n });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
        // the fee accrues to the pull-claimed pool, not pushed to the treasury
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(expectedFee);
      });

      it('Unlock 1 UTXO when GMP fees > 0', async function () {
        // enable fee for SAR
        await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, false);
        const weiPerByte = 10n;
        await mailbox.connect(owner).setFee(weiPerByte);

        // get the message
        const utxo = utxos[0];
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );

        // calc gmp fees
        const { fee } = calcFee(rBody, weiPerByte);
        expect(fee).to.be.gt(0n);
        const unlockFees = CONSTANT_FEE + PER_DEPOSIT_FEE;

        // prettier-ignore
        await expect(
          sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxo.value, { value: unlockFees + fee - 1n })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');

        const claimableBefore = await sar.claimableFees();
        const tx = await sar
          .connect(recipient)
          ['unlock(uint256[],uint256)']([0], utxo.value, { value: unlockFees + fee + 1n });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
        // the fee accrues to the pull-claimed pool, not pushed to the treasury
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(unlockFees);
        // Mailbox received gmp fees
        await expect(tx).to.changeEtherBalance(mailbox, fee);
        // Fee overpayment is refunded to the sender
        await expect(tx).to.changeEtherBalance(recipient, -(unlockFees + fee));
      });

      it('Unlock multiple UTXO when GMP fees > 0', async function () {
        // enable fee for SAR
        await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, false);
        const weiPerByte = 10n;
        await mailbox.connect(owner).setFee(weiPerByte);

        // get the message
        const utxo = utxos[0];
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );

        // calc gmp fees
        const { fee } = calcFee(rBody, weiPerByte);
        expect(fee).to.be.gt(0n);
        const unlockFees = CONSTANT_FEE + PER_DEPOSIT_FEE * 2n;
        const totalFee = unlockFees + fee * 2n;

        const claimableBefore = await sar.claimableFees();
        const tx = await sar.connect(recipient)['unlock((bytes32,uint32)[])'](
          [
            { txId: utxos[0].txId, vout: utxos[0].vout },
            { txId: utxos[1].txId, vout: utxos[1].vout }
          ],
          { value: totalFee }
        );

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -(utxos[0].value + utxos[1].value));
        // the fee accrues to the pull-claimed pool, not pushed to the treasury
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(unlockFees);
        await expect(tx).to.changeEtherBalance(mailbox, fee * 2n);
        // nothing refunded to the recipient
        await expect(tx).to.changeEtherBalance(recipient, -totalFee);
      });

      it('multiple UTXOs: fee = constantFee + perDepositFee * count', async function () {
        const unlockCount = 3n;
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE * unlockCount;
        expect(await sarConfig.getCooperativeUnlockFee(unlockCount)).to.equal(expectedFee);

        const indexes = [0, 1, 2];
        const totalValue = utxos[0].value + utxos[1].value + utxos[2].value;
        const claimableBefore = await sar.claimableFees();
        const tx = await sar
          .connect(recipient)
          ['unlock(uint256[],uint256)'](indexes, totalValue, { value: expectedFee });

        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -totalValue);
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(expectedFee);
      });

      it('perDepositFee scales linearly with UTXO count', async function () {
        for (const count of [1n, 3n, 5n, 10n]) {
          const fee = await sarConfig.getCooperativeUnlockFee(count);
          expect(fee).to.equal(CONSTANT_FEE + PER_DEPOSIT_FEE * count);
        }
      });

      it('reverts with IncorrectFee when underpaying', async function () {
        const correctFee = await sarConfig.getCooperativeUnlockFee(1);
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxos[0].value, { value: correctFee - 1n })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('reverts with IncorrectFee when sending only constantFee but perDepositFee is also owed', async function () {
        // Sending just the constant part is not enough for 1 UTXO
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxos[0].value, { value: CONSTANT_FEE })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('by txid:vout: fee accrues to the claimable pool', async function () {
        const utxo = utxos[0];
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE;
        const claimableBefore = await sar.claimableFees();
        const tx = await sar
          .connect(recipient)
          ['unlock((bytes32,uint32)[])']([{ txId: utxo.txId, vout: utxo.vout }], { value: expectedFee });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
        await expect(tx).to.changeEtherBalance(treasury, 0n);
        expect((await sar.claimableFees()) - claimableBefore).to.equal(expectedFee);
      });
    });
  });

  describe('UnilateralUnlock', function () {
    let uniUtxos: Array<SpentOnRebalanceEvent.OutputObject>;
    const uniUtxoCount = 3;

    beforeEach(async () => {
      await snapshot.restore();

      uniUtxos = [];
      for (let i = 0; i < uniUtxoCount; i++) {
        const v = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        const ts = Date.now() / 1000 - i;
        uniUtxos.push({ txId, vout: v, value, account: dstAddress });
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          Number(v),
          Number(value),
          dstAddress,
          ethers.ZeroAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }
    });

    it('unilateralUnlock by id sends UnlockedUnilateral GMP and burns tokens', async function () {
      const utxo = uniUtxos[0];

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedUnilateral],
        BSA_LOCK_DISCARDED_MSG_SELECTOR
      );
      const rPayload = getGMPPayload(
        encode(['address'], [mailbox.address]),
        CHAIN_ID,
        LEDGER_CHAIN_ID,
        123456789,
        encode(['address'], [sar.address]),
        ASSETS_MODULE_ADDRESS,
        LEDGER_CALLER,
        rBody
      );
      const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));

      const tx = await sar.connect(recipient)['unilateralUnlock(uint256[],uint256)']([0], utxo.value);
      // prettier-ignore
      await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, false);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('unilateralUnlock by txid:vout sends UnlockedUnilateral GMP and burns tokens', async function () {
      const utxo = uniUtxos[0];

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedUnilateral],
        BSA_LOCK_DISCARDED_MSG_SELECTOR
      );
      const rPayload = getGMPPayload(
        encode(['address'], [mailbox.address]),
        CHAIN_ID,
        LEDGER_CHAIN_ID,
        123456789,
        encode(['address'], [sar.address]),
        ASSETS_MODULE_ADDRESS,
        LEDGER_CALLER,
        rBody
      );
      const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));

      const tx = await sar
        .connect(recipient)
        ['unilateralUnlock((bytes32,uint32)[])']([{ txId: utxo.txId, vout: utxo.vout }]);
      // prettier-ignore
      await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, false);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('unilateralUnlock requires no ETH and refunds any sent', async function () {
      // It is payable (to fund the Mailbox fee when charged), but nothing is due
      // here, so any ETH sent is refunded and none is stranded.
      const utxo = uniUtxos[0];
      const tx = await sar.connect(recipient)['unilateralUnlock(uint256[],uint256)']([0n], utxo.value, { value: 1n });
      await expect(tx).to.emit(sar, 'Unlocked');
      await expect(tx).to.changeEtherBalance(recipient, 0n, { includeFee: false });
      expect(await ethers.provider.getBalance(sar.address)).to.be.equal(0n);
    });

    it('unilateralUnlock rejects when the list is empty', async function () {
      // prettier-ignore
      await expect(sar.connect(recipient)['unilateralUnlock((bytes32,uint32)[])']([]))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
    });

    describe('with Mailbox fees enabled (registry not exempt)', function () {
      // The finding's scenario: the Mailbox charges a fee and the registry's
      // exemption has been dropped, so the depositor must fund the LockDiscarded
      // message(s) for the unilateral exit to go through.
      const FEE_PER_BYTE = 100n;
      const SAR_MAX_PAYLOAD = 4 + 32 * 5 + 32 * 2 + 128 * 5;
      let msgFee: bigint;

      beforeEach(async () => {
        await mailbox.connect(owner).setFee(FEE_PER_BYTE);
        await mailbox.connect(owner).setSenderConfig(sar.address, SAR_MAX_PAYLOAD, false);
        // per-message fee (constant: it depends only on the fixed payload length)
        const body = getPayloadForAction(
          [
            encode(['bytes32'], [uniUtxos[0].txId]),
            uniUtxos[0].vout,
            uniUtxos[0].value,
            LockDiscardedAction.UnlockedUnilateral
          ],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        msgFee = await mailbox.getFee(sar.address, body);
        expect(msgFee).to.be.gt(0n);
      });

      it('reverts when the fee is not funded', async function () {
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unilateralUnlock(uint256[],uint256)']([0], uniUtxos[0].value)
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('succeeds when funded, forwarding the fee to the Mailbox', async function () {
        const utxo = uniUtxos[0];
        const tx = await sar
          .connect(recipient)
          ['unilateralUnlock(uint256[],uint256)']([0], utxo.value, { value: msgFee });
        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value, false);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
        await expect(tx).to.changeEtherBalance(mailbox, msgFee);
        await expect(tx).to.changeEtherBalance(recipient, -msgFee, { includeFee: false });
        expect(await ethers.provider.getBalance(sar.address)).to.be.equal(0n);
      });

      it('refunds any overpayment above the fee', async function () {
        const utxo = uniUtxos[0];
        const tx = await sar
          .connect(recipient)
          ['unilateralUnlock(uint256[],uint256)']([0], utxo.value, { value: msgFee + 777n });
        await expect(tx).to.changeEtherBalance(mailbox, msgFee);
        await expect(tx).to.changeEtherBalance(recipient, -msgFee, { includeFee: false });
        expect(await ethers.provider.getBalance(sar.address)).to.be.equal(0n);
      });

      it('funds one fee per UTXO on a multi-UTXO exit', async function () {
        const indexes = [0, 1, 2];
        const total = uniUtxos[0].value + uniUtxos[1].value + uniUtxos[2].value;
        // underfunding by one message is refused
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unilateralUnlock(uint256[],uint256)'](indexes, total, { value: msgFee * 3n - 1n })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
        // exactly 3x the per-message fee clears it
        const tx = await sar
          .connect(recipient)
          ['unilateralUnlock(uint256[],uint256)'](indexes, total, { value: msgFee * 3n });
        await expect(tx).to.changeEtherBalance(mailbox, msgFee * 3n);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -total);
      });
    });
  });

  describe('CooperativeUnlock - fee behaviour', function () {
    const CONSTANT_FEE = 500n;
    const PER_DEPOSIT_FEE = 100n;
    let coopUtxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let coopTotalDeposited: bigint;
    const coopUtxoCount = 3;

    beforeEach(async () => {
      await snapshot.restore();

      // Set fee (treasury is already set at initialization)
      await sarConfig.connect(owner).grantRole(await sarConfig.FEE_MANAGER_ROLE(), operator.address);
      await sarConfig.connect(operator).changeCooperativeUnlockFee(CONSTANT_FEE, PER_DEPOSIT_FEE);

      // Deposit UTXOs
      coopUtxos = [];
      coopTotalDeposited = 0n;
      for (let i = 0; i < coopUtxoCount; i++) {
        const v = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        const ts = Date.now() / 1000 - i;
        coopTotalDeposited += value;
        coopUtxos.push({ txId, vout: v, value, account: dstAddress });
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          Number(v),
          Number(value),
          dstAddress,
          ethers.ZeroAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }
    });

    it('cooperativeUnlock by id sends UnlockedCooperative GMP and accrues the fee', async function () {
      const utxo = coopUtxos[0];
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      const claimableBefore = await sar.claimableFees();

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
        BSA_LOCK_DISCARDED_MSG_SELECTOR
      );
      const rPayload = getGMPPayload(
        encode(['address'], [mailbox.address]),
        CHAIN_ID,
        LEDGER_CHAIN_ID,
        123456789,
        encode(['address'], [sar.address]),
        ASSETS_MODULE_ADDRESS,
        LEDGER_CALLER,
        rBody
      );
      const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));

      const tx = await sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxo.value, { value: fee });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
      await expect(tx).to.changeEtherBalance(treasury, 0n);
      expect((await sar.claimableFees()) - claimableBefore).to.equal(fee);
      // the cooperative fee payment is logged (account, utxo count, amount)
      await expect(tx).to.emit(sar, 'CooperativeUnlockFeePaid').withArgs(recipient, 1, fee);
    });

    it('cooperativeUnlock by txid:vout sends UnlockedCooperative GMP and accrues the fee', async function () {
      const utxo = coopUtxos[0];
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      const claimableBefore = await sar.claimableFees();

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LockDiscardedAction.UnlockedCooperative],
        BSA_LOCK_DISCARDED_MSG_SELECTOR
      );
      const rPayload = getGMPPayload(
        encode(['address'], [mailbox.address]),
        CHAIN_ID,
        LEDGER_CHAIN_ID,
        123456789,
        encode(['address'], [sar.address]),
        ASSETS_MODULE_ADDRESS,
        LEDGER_CALLER,
        rBody
      );
      const regex = new RegExp(rPayload.replace('75bcd15', '[0-9a-f]{7}'));

      const tx = await sar
        .connect(recipient)
        ['unlock((bytes32,uint32)[])']([{ txId: utxo.txId, vout: utxo.vout }], { value: fee });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
      await expect(tx).to.changeEtherBalance(treasury, 0n);
      expect((await sar.claimableFees()) - claimableBefore).to.equal(fee);
      // the cooperative fee payment is logged (account, utxo count, amount)
      await expect(tx).to.emit(sar, 'CooperativeUnlockFeePaid').withArgs(recipient, 1, fee);
    });

    it('cooperativeUnlock multiple UTXOs charges constantFee + perDepositFee * count', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(coopUtxoCount);
      expect(fee).to.be.equal(CONSTANT_FEE + PER_DEPOSIT_FEE * BigInt(coopUtxoCount));

      const indexes = [...Array(coopUtxoCount).keys()];
      const claimableBefore = await sar.claimableFees();
      const tx = await sar.connect(recipient)['unlock(uint256[],uint256)'](indexes, coopTotalDeposited, { value: fee });

      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -coopTotalDeposited);
      await expect(tx).to.changeEtherBalance(treasury, 0n);
      expect((await sar.claimableFees()) - claimableBefore).to.equal(fee);
    });

    it('cooperativeUnlock reverts with IncorrectFee when underpaying', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      // prettier-ignore
      await expect(
        sar.connect(recipient)['unlock(uint256[],uint256)']([0], coopUtxos[0].value, { value: fee - 1n })
      ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
    });

    it('cooperativeUnlock refunds the surplus when overpaying', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      const claimableBefore = await sar.claimableFees();
      const tx = await sar
        .connect(recipient)
        ['unlock(uint256[],uint256)']([0], coopUtxos[0].value, { value: fee + 1n });
      // the fee accrues to the claimable pool (not the treasury); the extra wei is
      // refunded, so the caller is out only the fee (excluding gas)
      await expect(tx).to.changeEtherBalance(treasury, 0n);
      await expect(tx).to.changeEtherBalance(recipient, -fee, { includeFee: false });
      expect((await sar.claimableFees()) - claimableBefore).to.equal(fee);
    });

    it('cooperativeUnlock with zero fee succeeds without ETH', async function () {
      // Reset fees to zero
      await sarConfig.connect(operator).changeCooperativeUnlockFee(0n, 0n);
      expect(await sarConfig.getCooperativeUnlockFee(1)).to.be.equal(0n);

      const utxo = coopUtxos[0];
      const tx = await sar.connect(recipient)['unlock(uint256[],uint256)']([0], utxo.value, { value: 0n });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value, true);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('cooperativeUnlock rejects when the list is empty', async function () {
      // Fee for 0 UTXOs is just the constant fee; must pass fee gate to reach EmptyArray check
      const fee = await sarConfig.getCooperativeUnlockFee(0);
      // prettier-ignore
      await expect(sar.connect(recipient)['unlock((bytes32,uint32)[])']([], { value: fee }))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
    });
  });

  describe.skip('Estimate gas', function () {
    let signers: Signer[];
    let vout = 0;

    before(async () => {
      await snapshot.restore();
      signers = await getSignersWithPrivateKeys();

      // consortium = await deployContract<Consortium & Addressable>('Consortium', [owner.address]);
      // consortium.address = await consortium.getAddress();
      //
      // const initialValidators = signers.slice(0, 2).map(s => s.publicKey);
      // await consortium
      //   .connect(owner)
      //   .setInitialValidatorSet(getPayloadForAction([1, initialValidators, [1, 1], 2, 1], NEW_VALSET));
    });

    for (let i = 2; i < 20; i += 1) {
      const threshold = Math.ceil((i + 1) * 0.7);

      it(`Update number of validators to ${i + 1}`, async () => {
        const validators = signers.slice(0, i);
        const signatures = new Array<boolean>(i).fill(true);

        const newValidators = signers.slice(0, i + 1).map(s => s.publicKey);
        const newWeights = new Array<number>(i + 1).fill(1);
        const payload = getPayloadForAction([i, newValidators, newWeights, threshold, i * 100], NEW_VALSET);
        const { proof } = await signPayload(validators, signatures, payload);

        await consortium.setNextValidatorSet(payload, proof);
      });

      it('process Lock', async () => {
        const validators = signers.slice(0, i + 1);
        const sigs = new Array<boolean>(i + 1).fill(true, 0, threshold).fill(false, threshold, i + 1);
        // const sigs = new Array<boolean>(i + 1).fill(true);

        let txPendingResults = 0n;
        let txConfirmedResults = 0n;

        let proofDP = '';
        const tries = 100n;
        for (let j = 0n; j < tries; j++) {
          let nonce = Number(randomBigInt(8));

          const bodyDC = buildLockConfirmedPayload(txId, vout, amount, dstAddress);
          const payloadDC = getGMPPayload(
            LEDGER_MAILBOX,
            LEDGER_CHAIN_ID,
            CHAIN_ID,
            nonce++,
            ASSETS_MODULE_ADDRESS,
            sarBytes,
            sarBytes,
            bodyDC
          );
          const { proof: proofDC } = await signPayload(validators, sigs, payloadDC);

          const sender = signer1;
          const txPending = await sar.connect(operator).verifyAndStoreLockData(
            toLockPendingSet({
              txId,
              vout,
              value: amount,
              defiAddress: dstAddress,
              defiAdapterAddress: ethers.ZeroAddress,
              tweak,
              operatorUnlockSig: signature1,
              unlockingChallengeResolutionSig: signature2,
              rebalanceChallengeResolutionSig: signature3,
              unlockAddressScript
            })
          );
          const txConfirmed = await mailbox.connect(sender).deliverAndHandle(payloadDC, proofDC);
          vout++;

          const txPendingResult = await txPending.wait();
          const txConfirmedResult = await txConfirmed.wait();

          // @ts-ignore
          txPendingResults += txPendingResult?.gasUsed;
          // @ts-ignore
          txConfirmedResults += txConfirmedResult?.gasUsed;
        }

        console.log(
          `${i + 1}\t${threshold}\t${txPendingResults / tries}\t${txConfirmedResults / tries}\t${proofDP.length}`
        );
      });
    }
  });
});
