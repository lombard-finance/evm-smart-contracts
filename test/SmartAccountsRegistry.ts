import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { anyValue } from '@nomicfoundation/hardhat-chai-matchers/withArgs';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  BSA_LOCK_CONFIRMED_SELECTOR,
  BSA_LOCK_DISCARDED_MSG_SELECTOR,
  BTC_STAKING_MODULE_ADDRESS,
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
  Signer,
  signPayload,
  signRegisterCexAccountProof,
  signRegisterCexBalanceProof
} from './helpers';
import {
  BsaAssets,
  BsaDepositAdapterMock,
  CexRegistry,
  Consortium,
  GMPBasculeV2,
  ISmartAccountRegistry,
  Mailbox,
  NativeLBTC,
  OffchainAdapter,
  RatioFeedMock,
  SarConfig,
  SmartAccountsRegistry
} from '../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { SpentOnRebalanceEvent } from '../typechain-types/contracts/bsa/interfaces/ISmartAccountsRegistry.sol/ISmartAccountRegistry';
import { GMPUtils } from '../typechain-types/contracts/bsa/SmartAccountsRegistry';
// import UTXOshortStruct = ISmartAccountRegistry.UTXOshortStruct;

const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';
const WRONG_UTXO_STATUS_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoStatus()')).substring(0, 10);
const WRONG_UTXO_AMOUNT_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoValue()')).substring(0, 10);
const UTXO_ALREADY_USED_ERROR = ethers.keccak256(ethers.toUtf8Bytes('UTXOAlreadyUsed()')).substring(0, 10);

// ISmartAccountRegistry.LockDiscardedAction enum values
const LOCK_DISCARDED_SPENT_ON_REBALANCE = 1;
const LOCK_DISCARDED_UNLOCKED_COOPERATIVE = 2;
const LOCK_DISCARDED_UNLOCKED_UNILATERAL = 3;
const LOCK_DISCARDED_REJECTED = 4;
const BSA_UNEXPECTED_SIG_ARRAY_LENGTH_ERROR = ethers
  .keccak256(ethers.toUtf8Bytes('BsaAssets_UnexpectedSigArrayLength()'))
  .substring(0, 10);

const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
const txId2 = '0x77b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e';
const vout = 0;
const timestamp = Math.round(Date.now() / 1000) - 1;
const amount = 12345;
const dstAddress = RECIPIENT_ADDRESS;
const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
const tweak =
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef';
const signature1 =
  '0x' +
  'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656' +
  '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff731';
const signature2 =
  '0x' +
  'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656' +
  '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff732';
const signature3 =
  '0x' +
  'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656' +
  '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff733';
const signatures3 = [signature1, signature2, signature3];
const signatures1 = [signature1];
const unlockAddressScript = '0x0014dc8d2f99752a7fc3eb0d630afb3b44bf0f671ab3';
const unlockAddressScript1 = '0x001482fdc2096f676b2110b4b8443b74a1acc3669f93';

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
    signer2: Signer,
    rebalancer: Signer,
    defiAdmin: Signer;
  let recipient: HardhatEthersSigner;
  let nativeLbtc: NativeLBTC & Addressable;
  let snapshot: SnapshotRestorer;
  let snapshotIncompleteConfig: SnapshotRestorer;
  let consortium: Consortium & Addressable;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let sarConfig: SarConfig & Addressable;
  let sarBytes: string;
  let cexRegsitry: CexRegistry & Addressable;
  let offchainAdapter: OffchainAdapter & Addressable;

  const initialFee = 1234;
  const nonce = 1;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [_, owner, treasury, minter, claimer, operator, pauser, notary1, notary2, signer1, signer2, rebalancer, defiAdmin] =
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
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    nativeLbtc.address = await nativeLbtc.getAddress();

    // Minter
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), minter);
    // Claimer
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.CLAIMER_ROLE(), claimer);
    // Pauser
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.PAUSER_ROLE(), pauser);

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
      [owner.address, 0n, mailbox.address, nativeLbtc.address, LEDGER_CHAIN_ID, sarConfig.address, treasury.address],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), operator.address);
    await sar.connect(owner).grantRole(await sar.DEFI_ADMIN_ROLE(), defiAdmin.address);
    await sar.connect(owner).grantRole(await sar.REBALANCE_ADMIN_ROLE(), rebalancer.address);

    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, nonce);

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
      expect(currentFee.nonce).to.be.eq(nonce);
    });

    it('treasury() - set at initialization', async function () {
      expect(await sar.treasury()).to.be.equal(treasury.address);
    });

    it('getCooperativeUnlockFee() - initially zero', async function () {
      expect(await sarConfig.getCooperativeUnlockFee(5)).to.be.equal(0n);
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
        await newSarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, 0);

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
        await newSarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, 0);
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

    describe('Ledger chain id', function () {
      it('changeLedgerChainId() owner can', async function () {
        const newLedgerChainId = ethers.keccak256(ethers.toUtf8Bytes('test-ledger-chain'));

        await sar.connect(owner).changeLedgerChainId(newLedgerChainId);
        expect(await sar.ledgerChainId()).to.be.equal(newLedgerChainId);
      });

      it('changeLedgerChainId() rejects when called by not an owner', async function () {
        const newLedgerChainId = ethers.keccak256(ethers.toUtf8Bytes('other-ledger-chain'));
        // prettier-ignore
        await expect(sar.connect(signer1).changeLedgerChainId(newLedgerChainId))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('changeLedgerChainId() rejects when set to zero value', async function () {
        // prettier-ignore
        await expect(sar.connect(owner).changeLedgerChainId(ethers.ZeroHash))
          .to.be.revertedWithCustomError(sar, 'ZeroValue');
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
        await newSarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, 0);
      });

      it('setInitialFee() can not set twice', async function () {
        const from = Math.round(Date.now() / 1000 - 10000);
        await expect(sarConfig.connect(owner).setInitialFee(from + 1, initialFee, 0)).to.be.revertedWithCustomError(
          sarConfig,
          'SarConfig_NotInitialFee'
        );
      });

      //TODO: looks strange. Is that ok?
      it('setInitialFee() nonce can start from any height', async function () {
        const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
        const bsaAssetLibAddress = await bsaAssetsLib.getAddress();

        const newSarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
          'SarConfig',
          [owner.address, 0n, operator.address],
          true,
          { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
        );
        await newSarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, 1000);
      });
    });

    it('account utxos', async function () {
      await sar['getUTXOsForAccount(address)'](owner.address);
    });
  });

  describe('Mint', function () {
    let payloadDP: string;
    let payloadDPhash: string;
    let proofDP: string;
    let payloadDC: string;
    let payloadDChash: string;
    let proofDC: string;

    before(async () => {
      await snapshot.restore();
      ({ payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript
      ));
    });

    it('getUTXOStatus before lock', async () => {
      expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);

      const details = await sar.getUTXODetails(txId, vout);
      expect(details.status).to.be.equal(0n); // Unknown
      expect(details.utxo.txId).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
      expect(details.utxo.vout).to.be.equal(0n);
      expect(details.utxo.tweakKey).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
      expect(details.utxo.dstAddress).to.be.equal('0x0000000000000000000000000000000000000000');
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.equal('0x');
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal('0x');
      expect(details.utxo.operatorUnlockSig).to.be.equal('0x');
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal('0x');
    });

    it('deliverAndHandle() rejects LockConfirmed ahead of LockPending', async function () {
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
    });

    // it('deliverAndHandle() LockPending fails if fee is not set', async function () {
    //   await snapshotIncompleteConfig.restore();

    //   await expect(mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP)).to.be.revertedWithCustomError(
    //     sar,
    //     'FeeNotSet'
    //   );
    // });

    it('deliverAndHandle() LockPending', async function () {
      await snapshot.restore();
      const totalSupplyBefore = await nativeLbtc.totalSupply();

      const txDP = await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        operatorUnlockSig: signature1,
        unlockingChallengeResolutionSig: signature2,
        rebalanceChallengeResolutionSig: signature3,
        unlockAddressScript
      });
      // prettier-ignore
      await expect(txDP)
        .to.emit(sar, 'LockPending')
        .withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
      await expect(txDP).not.to.changeTokenBalance(nativeLbtc, recipient, amount);

      expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending

      const details = await sar.getUTXODetails(txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(1); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.utxo.dstAddress).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

      //No changes in total supply
      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
    });

    it('use verifyAndStoreLockData() to deliver LockPending', async function () {
      await snapshot.restore();
      const totalSupplyBefore = await nativeLbtc.totalSupply();

      const txDP = await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        operatorUnlockSig: signature1,
        unlockingChallengeResolutionSig: signature2,
        rebalanceChallengeResolutionSig: signature3,
        unlockAddressScript
      });
      // prettier-ignore
      await expect(txDP)
        .to.emit(sar, 'LockPending')
        .withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
      await expect(txDP).not.to.changeTokenBalance(nativeLbtc, recipient, amount);

      expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending

      const details = await sar.getUTXODetails(txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(1); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.utxo.dstAddress).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

      //No changes in total supply
      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
    });

    it('deliverAndHandle() rejects repeated LockPending', async function () {
      await expect(
        sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signature1,
          unlockingChallengeResolutionSig: signature2,
          rebalanceChallengeResolutionSig: signature3,
          unlockAddressScript
        })
      ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
    });

    it('deliverAndHandle() LockConfirmed fails in case of amount mismatch -> UTXO rejected', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);
      const wrongAmount = amount + 1;
      const newVout = vout + 100;

      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout: newVout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        operatorUnlockSig: signature1,
        unlockingChallengeResolutionSig: signature2,
        rebalanceChallengeResolutionSig: signature3,
        unlockAddressScript
      });

      const {
        payloadDC: pDCwrong,
        payloadDChash,
        proofDC: proofDCwong
      } = await prepareDepositMsgs(
        txId,
        newVout,
        timestamp,
        wrongAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress
      );

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [txId]), newVout, wrongAmount, LOCK_DISCARDED_REJECTED],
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
      const txDC = mailbox.connect(signer1).deliverAndHandle(pDCwrong, proofDCwong);
      // prettier-ignore
      await expect(txDC)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);

      expect(await sar.getUTXOStatus(txId, newVout)).to.be.equal(5); // Rejected

      const balanceAfter = await sar.currentBalance(recipient);
      expect(balanceAfter - balanceBefore).to.be.eq(0);

      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(0);
    });

    it('deliverAndHandle() LockConfirmed', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);

      const network = await ethers.provider.getNetwork();
      const chainId = network.chainId; // bigint
      console.log('chainid', chainId.toString(10));
      console.log(payloadDC);
      console.log(proofDC);

      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(nativeLbtc, 'Transfer')
        .withArgs(ethers.ZeroAddress, recipient, amount);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);

      expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(2); // CollateralActive

      const details = await sar.getUTXODetails(txId, vout);
      const tweakWithAddons = '0x' + nativeLbtc.address.substring(2) + dstAddress.substring(2) + tweak.substring(2);
      expect(details.status).to.be.equal(2); // CollateralPending
      expect(details.utxo.txId).to.be.equal(txId);
      expect(details.utxo.vout).to.be.equal(vout);
      expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweakWithAddons));
      expect(details.utxo.dstAddress).to.be.equal(dstAddress);
      expect(details.utxo.operatorUnlockSig).to.be.equal(signature1);
      expect(details.utxo.unlockingChallengeResolutionSig).to.be.equal(signature2);
      expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature3);
      expect(details.utxo.defiAdapterAddress).to.be.equal(ethers.ZeroAddress);

      expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

      const balanceAfter = await sar.currentBalance(recipient);
      expect(balanceAfter - balanceBefore).to.be.eq(amount);

      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
    });

    it('deliverAndHandle() LockConfirmed to unsupported defi address', async function () {
      await snapshot.restore();
      const adapterAddress = ethers.Wallet.createRandom().address;
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: adapterAddress,
        tweak,
        operatorUnlockSig: signatures3[0],
        unlockingChallengeResolutionSig: signatures3[1],
        rebalanceChallengeResolutionSig: signatures3[2],
        unlockAddressScript
      });
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapterAddress, amount, '0x01');
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
    });

    it('deliverAndHandle() stake and bake to defi protocol', async function () {
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: adapterAddress,
        tweak,
        operatorUnlockSig: signatures3[0],
        unlockingChallengeResolutionSig: signatures3[1],
        rebalanceChallengeResolutionSig: signatures3[2],
        unlockAddressScript
      });

      //Defi adapter address is stored
      const utxoWithTweaks = await sar.getUTXODetailsWithTweak(txId, vout);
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
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount1 = randomBigInt(5);
      const amount2 = randomBigInt(5);
      const msgs1 = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount1,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true,
        sar,
        operator
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs1.payloadDC, msgs1.proofDC);

      const msgs2 = await prepareDepositMsgs(
        txId2,
        vout,
        timestamp,
        amount2,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true,
        sar,
        operator
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs2.payloadDC, msgs2.proofDC);

      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(amount1 + amount2);
      expect(await nativeLbtc.balanceOf(mockAdapter)).to.be.equal(amount1 + amount2);
      expect(await sar.currentBalance(recipient)).to.be.equal(amount1 + amount2);
      expect(await sar.isImbalanced(recipient)).to.be.false;
    });

    it('deliverAndHandle() defi protocol rejects deposit', async function () {
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress: adapterAddress,
        tweak,
        operatorUnlockSig: signatures3[0],
        unlockingChallengeResolutionSig: signatures3[1],
        rebalanceChallengeResolutionSig: signatures3[2],
        unlockAddressScript
      });

      //Defi adapter address is stored
      const utxoWithTweaks = await sar.getUTXODetailsWithTweak(txId, vout);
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
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(defiAdmin).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const depositAmount = 10_000n;
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        depositAmount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress,
        true,
        sar,
        operator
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

    it('deliverAndHandle() rejects repeated LockConfirmed', async function () {
      const tx = mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
    });

    it('deliverAndHandle() rejects repeated LockPending when confirmed', async function () {
      await snapshot.restore();
      const { payloadDC: pDC, proofDC: prDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress,
        true,
        sar,
        operator
      );
      await mailbox.connect(signer1).deliverAndHandle(pDC, prDC);
      await expect(
        sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        })
      ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
    });

    it('handlePayload() rejects when called by not a mailbox', async function () {
      await snapshot.restore();

      const { payloadDC: pDC, proofDC: prDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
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
      await snapshot.restore();

      const { payloadDC: pDC, proofDC: prDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript
      );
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

    it('handlePayload() rejects selector is unknown', async function () {
      await snapshot.restore();

      const invalidSelector = ethers.hexlify(ethers.randomBytes(4));
      const { payloadDC: pDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress,
        true,
        sar,
        operator
      );
      let pDC1 = pDC.replace(BSA_LOCK_CONFIRMED_SELECTOR.substring(2), invalidSelector.substring(2));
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

    it('deliverAndHandle() when not reported to bascule', async function () {
      await snapshot.restore();
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        tweak,
        signatures3,
        unlockAddressScript,
        ethers.ZeroAddress,
        true,
        sar,
        operator
      );

      let bascule = await deployContract<GMPBasculeV2 & Addressable>(
        'GMPBasculeV2',
        [owner.address, pauser.address, owner.address, owner.address, 10n, owner.address],
        false
      );
      bascule.address = await bascule.getAddress();
      await sar.connect(owner).changeBascule(bascule.address);

      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      await expect(tx).to.emit(mailbox, 'MessageHandleError');
    });
  });

  describe('Reject', function () {
    describe('Reject is ahead of LockPending', async function () {
      let payloadDP: string;
      let payloadDPhash: string;
      let proofDP: string;
      let payloadDC: string;
      let payloadDChash: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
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
        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);
        expect(await sar.isUTXORejected(recipient, txId, vout)).to.be.true;
      });

      it('deliverAndHandle() verifyAndStoreLockData() does NOT revert', async function () {
        const tx = await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        });

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
      });

      it('deliverAndHandle() rejects LockCompleted', async function () {
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [txId]), vout, amount, LOCK_DISCARDED_REJECTED],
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
        const txDC = mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(txDC)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);
      });

      it('deliverAndHandle() rejects repeated LockPending when confirmed', async function () {
        await snapshot.restore();
        const { payloadDC: pDC, proofDC: prDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript,
          ethers.ZeroAddress,
          true,
          sar,
          operator
        );
        await mailbox.connect(signer1).deliverAndHandle(pDC, prDC);
        await expect(
          sar.connect(operator).verifyAndStoreLockData({
            txId,
            vout,
            timestamp,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript
          })
        ).to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });
    });

    describe('Reject between LockPending and LockConfirmed', async function () {
      let payloadDP: string;
      let payloadDPhash: string;
      let proofDP: string;
      let payloadDC: string;
      let payloadDChash: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('deliverAndHandle() deliver LockPending', async function () {
        await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        });
        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
      });

      it('reject() by recipient after LockPending delivered', async function () {
        const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
        // prettier-ignore
        await expect(rTx)
          .to.emit(sar, 'LockRejected')
          .withArgs(recipient.address, txId, 0);
        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
      });

      it('deliverAndHandle() LockConfirmed sends back GMP LockDiscarded', async function () {
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const rBody = getPayloadForAction(
          [encode(['bytes32'], [txId]), vout, amount, LOCK_DISCARDED_REJECTED],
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

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(5);

        expect(await nativeLbtc.totalSupply()).to.be.eq(totalSupplyBefore);
      });

      it('deliverAndHandle() verifyAndStoreLockData does NOT revert if public script key is different', async function () {
        const vout1 = vout + 10;
        await expect(
          sar.connect(operator).verifyAndStoreLockData({
            txId,
            vout: vout1,
            timestamp,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript: unlockAddressScript1
          })
        ).to.be.revertedWithCustomError(sar, 'WrongUnlockScriptAddress');

        expect(await sar.getUTXOStatus(txId, vout1)).to.be.equal(0);
      });

      it('deliverAndHandle() rejects repeated LockConfirmed', async function () {
        const tx = mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
      });
    });

    describe('Reject after LockConfirmed', async function () {
      let payloadDP: string;
      let proofDP: string;
      let payloadDC: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() reverts after lock confirmed', async function () {
        await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        });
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
        const utxos: Array<ISmartAccountRegistry.UTXOshortStruct> = [];
        for (let i = 0; i < numberOfUtxos; i++) {
          utxos.push({ txId, vout: BigInt(i) });
        }

        let tx = await sar.connect(recipient).reject(utxos);
        for (const utxo of utxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'LockRejected')
            .withArgs(recipient.address, utxo.txId, utxo.vout);
          expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.equal(0);
        }

        for (let i = 0; i < numberOfUtxos; i++) {
          await sar.connect(operator).verifyAndStoreLockData({
            txId,
            vout: i,
            timestamp,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signatures3[0],
            unlockingChallengeResolutionSig: signatures3[1],
            rebalanceChallengeResolutionSig: signatures3[2],
            unlockAddressScript: unlockAddressScript1
          });

          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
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

      //TODO: is ok?
      it('reject() reveted when empty', async function () {
        await expect(sar.connect(recipient).reject([])).to.not.emit(sar, 'LockRejected');
      });
    });

    describe('Other account can not reject deposit', async function () {
      let payloadDP: string;
      let proofDP: string;
      let payloadDC: string;
      let proofDC: string;

      beforeEach(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() before LockPending', async function () {
        await sar.connect(signer1).reject([{ txId, vout: 0 }]);

        const tx = await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        }); // prettier-ignore
        await expect(tx).to.emit(sar, 'LockPending').withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
        await expect(tx).to.not.emit(mailbox, 'MessageSent');

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending
      });

      it('reject() between LockPending and LockConfirmed', async function () {
        await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        });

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
          [encode(['bytes32'], [txId]), vout, amount, LOCK_DISCARDED_REJECTED],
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

        await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript: unlockAddressScript1
        });

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
      });
    });

    describe('Reject rebalanced UTXO', async function () {
      let payloadDP: string;
      let proofDP: string;
      let payloadDC: string;
      let proofDC: string;

      beforeEach(async () => {
        await snapshot.restore();
        ({ payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject reverts when UTXO is rebalanced', async function () {
        await sar.connect(operator).verifyAndStoreLockData({
          txId,
          vout,
          timestamp,
          value: amount,
          defiAddress: dstAddress,
          defiAdapterAddress: ethers.ZeroAddress,
          tweak,
          operatorUnlockSig: signatures3[0],
          unlockingChallengeResolutionSig: signatures3[1],
          rebalanceChallengeResolutionSig: signatures3[2],
          unlockAddressScript
        });
        await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);
        await sar.connect(rebalancer).rebalance(recipient, 100);
        expect(await sar.getUTXOStatus(txId, vout)).to.be.eq(3n);

        // prettier-ignore
        await expect(sar.connect(recipient).reject([{ txId, vout }]))
          .to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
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
          const utxos: Array<ISmartAccountRegistry.UTXOshortStruct> = [];
          let totalDeposited = 0n;
          const expectedGmpMessages: Array<RegExp> = [];
          for (let i = 0; i < numberOfUtxos; i++) {
            // Build and deliver locks
            const vout = randomBigInt(8);
            const value = 100_000n * BigInt(i + 1);
            const timestamp = Date.now() / 1000 - i;
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              timestamp,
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
              [encode(['bytes32'], [txId]), vout, value, LOCK_DISCARDED_SPENT_ON_REBALANCE],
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
            expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.eq(3n);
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
            const timestamp = Date.now() / 1000 - i;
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
              timestamp,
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
              [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_SPENT_ON_REBALANCE],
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
          const timestamp = Date.now() / 1000 - i;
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
            timestamp,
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
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_SPENT_ON_REBALANCE],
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

      it('rebalance() 0 utxos', async function () {
        await snapshot.restore();
        const amount = randomBigInt(8);
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          vout,
          timestamp,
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

      it('rebalance() rejects when account has not imbalance', async function () {
        await snapshot.restore();
        await deliverUtxoData(
          sar,
          operator,
          mailbox,
          txId,
          vout,
          timestamp,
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

      it('rebalance() rejects when account has not locks', async function () {
        await snapshot.restore();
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

          const utxos: Array<ISmartAccountRegistry.UTXOshortStruct> = [];
          let totalDeposited = 0n;
          const txId = ethers.hexlify(ethers.randomBytes(32));
          for (let i = 0; i < arg.total; i++) {
            // Build and deliver locks
            const vout = BigInt(i);
            const value = 100_000n * BigInt(i + 1);
            const timestamp = Date.now() / 1000 - i;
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
              timestamp,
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
          const sortedUtxos: ISmartAccountRegistry.UTXOshortStruct[] = actual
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
                LOCK_DISCARDED_SPENT_ON_REBALANCE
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
            const timestamp = Date.now() / 1000 - i;
            totalDeposited += value;
            await deliverUtxoData(
              sar,
              operator,
              mailbox,
              txId,
              vout,
              timestamp,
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
        const timestamp = Date.now() / 1000 - i;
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
          Number(timestamp),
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
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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

        const tx = await sar.connect(recipient)['unlock(uint256[],uint256,bool)']([index], utxo.value, true);
        const receipt = await tx.wait();
        // @ts-ignore
        gas.push(receipt?.gasUsed);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'Unlocked')
          .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);

        const status = await sar.getUTXOStatus(utxo.txId, utxo.vout);
        expect(status).to.be.equal(4); // Unlocked
      }
      printMaxAndP95(gas);
    });

    it('cooperativeUnlock one by one by txid:vout', async () => {
      const gas: Array<bigint> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const utxo = utxos[i];
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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

        const tx = await sar
          .connect(recipient)
          ['unlock((bytes32,uint32)[],bool)']([{ txId: utxo.txId, vout: i }], true);
        const receipt = await tx.wait();
        // @ts-ignore
        gas.push(receipt?.gasUsed);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'Unlocked')
          .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);

        const status = await sar.getUTXOStatus(utxo.txId, utxo.vout);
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
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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

        const tx = await sar.connect(recipient)['unlock(uint256[],uint256,bool)'](arg.unlockedUtxos, totalAmount, true);
        const receipt = await tx.wait();
        console.log('Tx Gas', receipt?.gasUsed);

        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos: ISmartAccountRegistry.UTXOshortStruct[] = [];
        arg.activeUtxo.forEach(id => {
          expectedActiveUtxos.push(utxos[id]);
        });

        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);
      });

      it(`cooperativeUnlock by txId ${arg.name}`, async function () {
        let totalAmount = 0n;
        const expectedGmpMessages: RegExp[] = [];
        const utxosToUnlock: ISmartAccountRegistry.UTXOshortStruct[] = [];
        arg.unlockedUtxos.forEach(id => {
          const utxo = utxos[id];
          totalAmount += utxo.value;

          utxosToUnlock.push({
            txId: utxo.txId,
            vout: utxo.vout
          });

          const rBody = getPayloadForAction(
            [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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

        const tx = await sar.connect(recipient)['unlock((bytes32,uint32)[],bool)'](utxosToUnlock, true);
        const receipt = await tx.wait();
        console.log('Tx Gas', receipt?.gasUsed);

        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos: ISmartAccountRegistry.UTXOshortStruct[] = [];
        arg.activeUtxo.forEach(id => {
          expectedActiveUtxos.push(utxos[id]);
        });

        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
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
        sar.connect(recipient)['unlock(uint256[],uint256,bool)'](indexes, balanceBefore, true)
      ).to.be.revertedWithCustomError(nativeLbtc, 'ERC20InsufficientBalance');
    });

    it('unlock rejects when the list is empty', async function () {
      // prettier-ignore
      await expect(sar.connect(recipient)['unlock((bytes32,uint32)[],bool)']([],true))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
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
        const tx = await sar
          .connect(recipient)
          ['unlock(uint256[],uint256,bool)']([0], utxo.value, true, { value: expectedFee });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
        await expect(tx).to.changeEtherBalance(treasury, expectedFee);
      });

      it('multiple UTXOs: fee = constantFee + perDepositFee * count', async function () {
        const unlockCount = 3n;
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE * unlockCount;
        expect(await sarConfig.getCooperativeUnlockFee(unlockCount)).to.equal(expectedFee);

        const indexes = [0, 1, 2];
        const totalValue = utxos[0].value + utxos[1].value + utxos[2].value;
        const tx = await sar
          .connect(recipient)
          ['unlock(uint256[],uint256,bool)'](indexes, totalValue, true, { value: expectedFee });

        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -totalValue);
        await expect(tx).to.changeEtherBalance(treasury, expectedFee);
      });

      it('perDepositFee scales linearly with UTXO count', async function () {
        for (const count of [1n, 3n, 5n, 10n]) {
          const fee = await sarConfig.getCooperativeUnlockFee(count);
          expect(fee).to.equal(CONSTANT_FEE + PER_DEPOSIT_FEE * count);
        }
      });

      it('reverts with IncorrectFee when underpaying (constant + per-deposit)', async function () {
        const correctFee = await sarConfig.getCooperativeUnlockFee(1);
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], utxos[0].value, true, { value: correctFee - 1n })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('reverts with IncorrectFee when sending only constantFee but perDepositFee is also owed', async function () {
        // Sending just the constant part is not enough for 1 UTXO
        // prettier-ignore
        await expect(
          sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], utxos[0].value, true, { value: CONSTANT_FEE })
        ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
      });

      it('by txid:vout: correct fee paid to treasury', async function () {
        const utxo = utxos[0];
        const expectedFee = CONSTANT_FEE + PER_DEPOSIT_FEE;
        const tx = await sar
          .connect(recipient)
          ['unlock((bytes32,uint32)[],bool)']([{ txId: utxo.txId, vout: utxo.vout }], true, { value: expectedFee });

        await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
        await expect(tx).to.changeEtherBalance(treasury, expectedFee);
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
          Number(ts),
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
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_UNILATERAL],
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

      const tx = await sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], utxo.value, false);
      // prettier-ignore
      await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('unilateralUnlock by txid:vout sends UnlockedUnilateral GMP and burns tokens', async function () {
      const utxo = uniUtxos[0];

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_UNILATERAL],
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
        ['unlock((bytes32,uint32)[],bool)']([{ txId: utxo.txId, vout: utxo.vout }], false);
      // prettier-ignore
      await expect(tx).to.emit(sar, 'Unlocked').withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('unilateralUnlock does not require ETH', async function () {
      // sending ETH to a non-payable function should revert
      const utxo = uniUtxos[0];
      await expect(
        recipient.sendTransaction({
          to: await sar.getAddress(),
          data: sar.interface.encodeFunctionData('unlock(uint256[],uint256,bool)', [[0n], utxo.value, false]),
          value: 1n
        })
      ).to.be.reverted;
    });

    it('unilateralUnlock rejects when the list is empty', async function () {
      // prettier-ignore
      await expect(sar.connect(recipient)['unlock((bytes32,uint32)[],bool)']([],false))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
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
          Number(ts),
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

    it('cooperativeUnlock by id sends UnlockedCooperative GMP and forwards fee to treasury', async function () {
      const utxo = coopUtxos[0];
      const fee = await sarConfig.getCooperativeUnlockFee(1);

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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

      const tx = await sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], utxo.value, true, { value: fee });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
      await expect(tx).to.changeEtherBalance(treasury, fee);
    });

    it('cooperativeUnlock by txid:vout sends UnlockedCooperative GMP and forwards fee to treasury', async function () {
      const utxo = coopUtxos[0];
      const fee = await sarConfig.getCooperativeUnlockFee(1);

      const rBody = getPayloadForAction(
        [encode(['bytes32'], [utxo.txId]), utxo.vout, utxo.value, LOCK_DISCARDED_UNLOCKED_COOPERATIVE],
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
        ['unlock((bytes32,uint32)[],bool)']([{ txId: utxo.txId, vout: utxo.vout }], true, { value: fee });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageSent')
        .withArgs(LEDGER_CHAIN_ID, sar.address, ASSETS_MODULE_ADDRESS, (m: string) => regex.test(m));
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
      await expect(tx).to.changeEtherBalance(treasury, fee);
    });

    it('cooperativeUnlock multiple UTXOs charges constantFee + perDepositFee * count', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(coopUtxoCount);
      expect(fee).to.be.equal(CONSTANT_FEE + PER_DEPOSIT_FEE * BigInt(coopUtxoCount));

      const indexes = [...Array(coopUtxoCount).keys()];
      const tx = await sar
        .connect(recipient)
        ['unlock(uint256[],uint256,bool)'](indexes, coopTotalDeposited, true, { value: fee });

      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -coopTotalDeposited);
      await expect(tx).to.changeEtherBalance(treasury, fee);
    });

    it('cooperativeUnlock reverts with IncorrectFee when underpaying', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      // prettier-ignore
      await expect(
        sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], coopUtxos[0].value, true, { value: fee - 1n })
      ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
    });

    it('cooperativeUnlock reverts with IncorrectFee when overpaying', async function () {
      const fee = await sarConfig.getCooperativeUnlockFee(1);
      // prettier-ignore
      await expect(
        sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], coopUtxos[0].value, true, { value: fee + 1n })
      ).to.be.revertedWithCustomError(sar, 'IncorrectFee');
    });

    it('cooperativeUnlock with zero fee succeeds without ETH', async function () {
      // Reset fees to zero
      await sarConfig.connect(operator).changeCooperativeUnlockFee(0n, 0n);
      expect(await sarConfig.getCooperativeUnlockFee(1)).to.be.equal(0n);

      const utxo = coopUtxos[0];
      const tx = await sar.connect(recipient)['unlock(uint256[],uint256,bool)']([0], utxo.value, true, { value: 0n });

      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'Unlocked')
        .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);
    });

    it('cooperativeUnlock rejects when the list is empty', async function () {
      // Fee for 0 UTXOs is just the constant fee; must pass fee gate to reach EmptyArray check
      const fee = await sarConfig.getCooperativeUnlockFee(0);
      // prettier-ignore
      await expect(sar.connect(recipient)['unlock((bytes32,uint32)[],bool)']([], true, { value: fee }))
        .to.be.revertedWithCustomError(sar, 'EmptyArray');
    });
  });

  describe('Cex registry', function () {
    before(async () => {
      await snapshot.restore();
      cexRegsitry = await deployContract<CexRegistry & Addressable>(
        'CexRegistry',
        [owner.address, 0n, operator.address, owner.address, owner.address],
        true
      );
      cexRegsitry.address = await cexRegsitry.getAddress();

      offchainAdapter = await deployContract<OffchainAdapter & Addressable>(
        'OffchainAdapter',
        [sar.address, 'test', cexRegsitry.address],
        false
      );
      offchainAdapter.address = await offchainAdapter.getAddress();
      await sar.connect(defiAdmin).addDefiProtocol(offchainAdapter.address);
    });

    it('register reporter', async () => {
      const ts = (await ethers.provider.getBlock('latest'))!.timestamp - 1;
      const proof = await signRegisterCexAccountProof(cexRegsitry, signer1, owner.address, ts);

      await cexRegsitry.connect(owner).registerReporter(signer1.address, owner.address, ts, proof);

      expect(await cexRegsitry.authorizedReporter(signer1.address)).to.be.equal(owner.address);
    });

    const totalAmount = randomBigInt(8);
    it('deposit', async function () {
      console.log('amount', totalAmount);
      const { payloadDC: payloadDCAdapter, proofDC: proofDCAdapter } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        totalAmount,
        signer1.address,
        tweak,
        signatures3,
        unlockAddressScript
      );
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: totalAmount,
        defiAddress: signer1.address,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        operatorUnlockSig: signatures3[0],
        unlockingChallengeResolutionSig: signatures3[1],
        rebalanceChallengeResolutionSig: signatures3[2],
        unlockAddressScript
      });

      const recipientNativeBalanceBefore = await nativeLbtc.balanceOf(signer1.address);
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);

      expect((await nativeLbtc.balanceOf(signer1.address)) - recipientNativeBalanceBefore).to.be.eq(totalAmount);
      expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(totalAmount);
    });

    it('can not get current balance before it is reported', async () => {
      await expect(sar.currentBalance(signer1.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');
    });

    const subAccountBalance = randomBigInt(6);
    it('transfer to subaccount', async function () {
      await nativeLbtc.connect(signer1).transfer(signer2, subAccountBalance);
      expect(await nativeLbtc.balanceOf(signer2)).to.be.eq(subAccountBalance);
    });

    it('update balances', async function () {
      const ts = (await ethers.provider.getBlock('latest'))!.timestamp - 1;
      const proof = await signRegisterCexBalanceProof(cexRegsitry, owner, signer1.address, ts, subAccountBalance);

      const tx = await cexRegsitry.updateBalance(signer1, subAccountBalance, ts, proof);
      // prettier-ignore
      await expect(tx).to.emit(cexRegsitry, 'BalanceUpdated').withArgs(signer1.address, subAccountBalance, ts);

      console.log('curBalance', await sar.currentBalance(signer1.address));
      expect(await sar.currentBalance(signer1.address)).to.be.eq(totalAmount);
    });

    it('add account to perimeter', async () => {
      const ts = (await ethers.provider.getBlock('latest'))!.timestamp - 1;
      const proof = await signRegisterCexAccountProof(cexRegsitry, signer2, signer1.address, ts);

      await cexRegsitry.connect(signer1).addAccountToPerimeter(signer1.address, signer2.address, ts, proof);

      let accounts = await cexRegsitry.subAccounts(signer1, 0, 10);
      expect([...accounts]).to.contain.members([signer2.address]);
    });

    it('getImbalance', async () => {
      let res = await sar.getImbalances([signer2.address]);
      expect([...res]).to.contain.members([-subAccountBalance]);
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

          const bodyDC = buildLockConfirmedPayload(txId, vout, amount);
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
          const txPending = await sar.connect(operator).verifyAndStoreLockData({
            txId,
            vout,
            timestamp,
            value: amount,
            defiAddress: dstAddress,
            defiAdapterAddress: ethers.ZeroAddress,
            tweak,
            operatorUnlockSig: signature1,
            unlockingChallengeResolutionSig: signature2,
            rebalanceChallengeResolutionSig: signature3,
            unlockAddressScript
          });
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

  async function prepareDepositMsgs(
    txId: string,
    vout: number,
    timestamp: number,
    amount: number | bigint,
    dstAddress: string,
    tweak: string,
    signatures: string[],
    unlockAddressScript: string,
    defiAdapterAddress: string = ethers.ZeroAddress,
    sendLockPending: boolean = false,
    sar?: SmartAccountsRegistry & Addressable,
    operator?: Signer
  ): Promise<{
    payloadDC: string;
    payloadDChash: string;
    proofDC: string;
  }> {
    let nonce = Number(randomBigInt(8));
    const bodyDC = buildLockConfirmedPayload(txId, vout, amount);
    const payloadDC = getGMPPayload(
      LEDGER_MAILBOX,
      LEDGER_CHAIN_ID,
      CHAIN_ID,
      nonce++,
      ASSETS_MODULE_ADDRESS,
      sarBytes,
      encode(['address'], [ethers.ZeroAddress]),
      bodyDC
    );
    const { payloadHash: payloadDChash, proof: proofDC } = await signPayload(
      [notary1, notary2],
      [true, true],
      payloadDC
    );
    if (sendLockPending) {
      if (!sar || !operator) {
        throw new Error(`SAR contract and operator signer must be provided to deliver LockPending data to SAR`);
      }
      await sar.connect(operator).verifyAndStoreLockData({
        txId,
        vout,
        timestamp,
        value: amount,
        defiAddress: dstAddress,
        defiAdapterAddress,
        tweak,
        operatorUnlockSig: signatures[0],
        unlockingChallengeResolutionSig: signatures[1],
        rebalanceChallengeResolutionSig: signatures[2],
        unlockAddressScript
      });
    }

    return {
      payloadDC,
      payloadDChash,
      proofDC
    };
  }
});

/**
 * Computes max, p50 and p95 from an array of bigints and prints them to console.
 */
function printMaxAndP95(values: Array<bigint>): void {
  if (values.length === 0) {
    console.log('max: N/A (empty array), p50: N/A, p95: N/A');
    return;
  }
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const max = sorted[sorted.length - 1];
  const p50Index = Math.ceil(0.5 * sorted.length) - 1;
  const p50 = sorted[Math.max(0, p50Index)];
  const p95Index = Math.ceil(0.95 * sorted.length) - 1;
  const p95 = sorted[Math.max(0, p95Index)];
  // console.log('max:', max.toString(), 'p50:', p50.toString(), 'p95:', p95.toString());
  console.log(`${p50.toString()}\t${p95.toString()}\t${max.toString()}`);
}

function buildLockConfirmedPayload(txid: string, vout: number | bigint, amount: number | bigint): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint32', 'uint256'], [txid, vout, amount]);
  return BSA_LOCK_CONFIRMED_SELECTOR + encoded.substring(2);
}

async function deliverUtxoData(
  sar: SmartAccountsRegistry & Addressable,
  operator: Signer,
  mailbox: Mailbox & Addressable,
  txId: string,
  vout: number | bigint,
  timestamp: number,
  amount: number | bigint,
  dstAddress: string,
  defiAdapterAddress: string,
  tweak: string,
  signatures: string[],
  unlockAddressScript: string,
  sarBytes: string,
  notaries: Signer[],
  sigFlags: boolean[],
  signer: Signer
): Promise<undefined> {
  let nonce = Number(randomBigInt(8));
  const ts = Math.round(timestamp);
  const bodyDC = buildLockConfirmedPayload(txId, vout, amount);
  const payloadDC = getGMPPayload(
    LEDGER_MAILBOX,
    LEDGER_CHAIN_ID,
    CHAIN_ID,
    nonce++,
    ASSETS_MODULE_ADDRESS,
    sarBytes,
    encode(['address'], [ethers.ZeroAddress]),
    bodyDC
  );
  const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);

  const sender = signer;
  await sar.connect(operator).verifyAndStoreLockData({
    txId,
    vout,
    timestamp: ts,
    value: amount,
    defiAddress: dstAddress,
    defiAdapterAddress,
    tweak,
    operatorUnlockSig: signatures[0],
    unlockingChallengeResolutionSig: signatures[1],
    rebalanceChallengeResolutionSig: signatures[2],
    unlockAddressScript
  });
  // @ts-ignore
  await mailbox.connect(sender).deliverAndHandle(payloadDC, proofDC);
}
