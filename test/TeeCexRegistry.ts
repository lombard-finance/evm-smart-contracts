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
  calculateStorageSlot,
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
  signPayload
} from './helpers';
import {
  AttestationValidator,
  AttestationValidator__factory,
  BsaAssets,
  BsaDepositAdapterMock,
  CertManager,
  Consortium,
  GMPBasculeV2,
  ISmartAccountRegistry,
  Mailbox,
  NativeLBTC,
  RatioFeedMock,
  SarConfig,
  TeeCexRegistry
} from '../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import {
  GMPUtils,
  SmartAccountsRegistry,
  SpentOnRebalanceEvent
} from '../typechain-types/contracts/bsa/SmartAccountsRegistry';
// import UTXOshortStruct = ISmartAccountRegistry.UTXOshortStruct;

// const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';
// const WRONG_UTXO_STATUS_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoStatus()')).substring(0, 10);
// const WRONG_UTXO_AMOUNT_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoValue()')).substring(0, 10);
// const UTXO_ALREADY_USED_ERROR = ethers.keccak256(ethers.toUtf8Bytes('UTXOAlreadyUsed()')).substring(0, 10);

// ISmartAccountRegistry.LockDiscardedAction enum values
const LOCK_DISCARDED_SPENT_ON_REBALANCE = 1;
const LOCK_DISCARDED_UNLOCKED_COOPERATIVE = 2;
const LOCK_DISCARDED_UNLOCKED_UNILATERAL = 3;
const LOCK_DISCARDED_REJECTED = 4;
const BSA_UNEXPECTED_SIG_ARRAY_LENGTH_ERROR = ethers
  .keccak256(ethers.toUtf8Bytes('BsaAssets_UnexpectedSigArrayLength()'))
  .substring(0, 10);
const STAGING_APPROVER_ADDRESS = '0x8b959955Aebb7cDFf15545B20fdA44BeA5A00f8F';
const ARBITER_VERSION_PAYLOAD = {
  semver: '0x0000000000019f86d08100000000000000000000000000000000000000000000',
  pcr0: '0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  expiration: 1780562540n,
  signature:
    '0x8c7704b18b99a43dade03025cd05d877252e95348a070a2cab55bef9d14d99f961ea1dd8677b01ac6da4756f9af4ada6d38fa958f198194f961d58fea28d631f1b'
};

describe('TeeCexRegistry', function () {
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
    defiAdmin: Signer;
  let consortium: Consortium & Addressable;
  let mailbox: Mailbox & Addressable;
  let nativeLbtc: NativeLBTC & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let sarConfig: SarConfig & Addressable;
  let certManager: CertManager & Addressable;
  let attestationValidator: AttestationValidator & Addressable;
  let teeCexRegistry: TeeCexRegistry & Addressable;
  let snapshot: SnapshotRestorer;
  let snapshotIncompleteConfig: SnapshotRestorer;
  let sarBytes: string;
  let approver: HardhatEthersSigner;

  const initialFee = 1234;
  const nonce = 1;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [_, owner, treasury, minter, claimer, operator, pauser, notary1, notary2, signer1, signer2, defiAdmin] =
      await getSignersWithPrivateKeys();

    consortium = await deployContract<Consortium & Addressable>('Consortium', [owner.address]);
    consortium.address = await consortium.getAddress();
    await consortium
      .connect(owner)
      .setInitialValidatorSet(
        getPayloadForAction([1, [notary1.publicKey, notary2.publicKey], [1, 1], 2, 1], NEW_VALSET)
      );

    nativeLbtc = await deployContract<NativeLBTC & Addressable>('NativeLBTC', [
      await consortium.getAddress(),
      treasury.address,
      'Native LBTC name',
      'nativeLbtcSymbol',
      owner.address,
      0n //owner delay
    ]);
    nativeLbtc.address = await nativeLbtc.getAddress();

    // Minter
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), minter);
    // Claimer
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.CLAIMER_ROLE(), claimer);
    // Pauser
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.PAUSER_ROLE(), pauser);

    // Mailbox
    mailbox = await deployContract<Mailbox & Addressable>('Mailbox', [owner.address, consortium.address, 0n, 0n]);
    mailbox.address = await mailbox.getAddress();
    await mailbox.connect(owner).grantRole(await mailbox.TREASURER_ROLE(), treasury);
    await mailbox.connect(owner).grantRole(await mailbox.PAUSER_ROLE(), pauser);
    await mailbox.connect(owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);

    // SmartAccountsRegistry
    const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
    sarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
      'SarConfig',
      [owner.address, 0n, consortium.address, STAGING_APPROVER_ADDRESS],
      true,
      { BsaAssets: bsaAssetLibAddress }
    );
    sarConfig.address = await sarConfig.getAddress();
    sar = await deployContractWithExternalLibs<SmartAccountsRegistry & Addressable>(
      'SmartAccountsRegistry',
      [owner.address, 0n, mailbox.address, nativeLbtc.address, LEDGER_CHAIN_ID, sarConfig.address, treasury.address],
      true,
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), operator.address);

    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, nonce);

    certManager = await deployContract<CertManager & Addressable>('CertManager', [], false);
    certManager.address = await certManager.getAddress();

    attestationValidator = await deployContract<AttestationValidator & Addressable>(
      'AttestationValidator',
      [certManager.address],
      false
    );
    attestationValidator.address = await attestationValidator.getAddress();

    teeCexRegistry = await deployContract<TeeCexRegistry & Addressable>('TeeCexRegistry', [
      owner.address,
      owner.address,
      sar.address,
      attestationValidator.address
    ]);
    teeCexRegistry.address = await teeCexRegistry.getAddress();

    approver = await impersonateWithEth(STAGING_APPROVER_ADDRESS);
    await sarConfig.connect(operator).setArbiterVersion(ARBITER_VERSION_PAYLOAD);

    await ethers.provider.send('evm_mine');
    snapshot = await takeSnapshot();
  });

  describe.skip('Deployment', function () {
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

  describe.skip('Setters', function () {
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
        const newMailbox = await deployContract<Mailbox & Addressable>('Mailbox', [
          owner.address,
          consortium.address,
          0n,
          0n
        ]);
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
          [owner.address, 0n, consortium.address, operator.address],
          true,
          { BsaAssets: bsaAssetLibAddress }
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
          [owner.address, 0n, consortium.address, operator.address],
          true,
          { BsaAssets: bsaAssetLibAddress }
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
          [owner.address, 0n, consortium.address, operator.address],
          true,
          { BsaAssets: bsaAssetLibAddress }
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
          [owner.address, 0n, consortium.address, operator.address],
          true,
          { BsaAssets: bsaAssetLibAddress }
        );
        await newSarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, 1000);
      });
    });
  });

  describe('Validate attestation', function () {
    before(async () => {
      await snapshot.restore();

      const version = await sarConfig.getArbiterVersion(
        '0x000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
      );
      console.log(`version: ${version.expiration}`);
    });

    it.skip('Validate arbitrary attestation using AttestationValidator', async function () {
      // const attestationBase64 = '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';
      // const attestationBytes = '0x' + Buffer.from(attestationBase64, 'base64').toString('hex');
      const attestationBytes =
        '0x8444a1013822a0591162bf696d6f64756c655f69647827692d30663938376230353533346662653237342d656e633031396538376563653164396337656266646967657374665348413338346974696d657374616d701b0000019e887781e46470637273b00058300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000158300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000258300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000358306826269d47479abcb6286cbff03e90414208447c482a4f977f44e63c49121611d55f845d81271879b6e12fe0e142f7a00458300ab27cddc376f7dbf20cd3e254016538774efa55c65b8ccc86c09992cfc1075d72e72f2e7549d09bd8bacbac654d9a2e0558300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000658300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000758300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000858300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000958300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000d58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000f58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006b636572746966696361746559027f3082027b30820201a0030201020210019e87ece1d9c7eb000000006a1eb4ae300a06082a8648ce3d04030330818e310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533139303706035504030c30692d30663938376230353533346662653237342e75732d776573742d322e6177732e6e6974726f2d656e636c61766573301e170d3236303630323130343730375a170d3236303630323133343731305a308193310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753313e303c06035504030c35692d30663938376230353533346662653237342d656e63303139653837656365316439633765622e75732d776573742d322e6177733076301006072a8648ce3d020106052b8104002203620004284e65fe1f577cf85fc1990fac8ee6c2e93116aca7bf03f9e687219e08e991bd255d9b62c235de8c37eef49e8de79086fed03611af0d13429f0423ce7ea05f6d8cad6c6dd3175ffdf0b6f1bb9ddf298df2df75bd3c7bdc96da71900e70421456a31d301b300c0603551d130101ff04023000300b0603551d0f0404030206c0300a06082a8648ce3d0403030368003065023100cb308e093fe02b207079737b4b901f89a11458643dd77a2412fef4cb5ac1dfecfe94a979b09b1c8cb5775b6f7552199602303d682cc736c9b83bcbc08e35b2498961675e80f5e27f554f4d8ddd571cf2992c8aaa850b39fdd067b967d04e3762682868636162756e646c65845902153082021130820196a003020102021100f93175681b90afe11d46ccb4e4e7f856300a06082a8648ce3d0403033049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c61766573301e170d3139313032383133323830355a170d3439313032383134323830355a3049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b8104002203620004fc0254eba608c1f36870e29ada90be46383292736e894bfff672d989444b5051e534a4b1f6dbe3c0bc581a32b7b176070ede12d69a3fea211b66e752cf7dd1dd095f6f1370f4170843d9dc100121e4cf63012809664487c9796284304dc53ff4a3423040300f0603551d130101ff040530030101ff301d0603551d0e041604149025b50dd90547e796c396fa729dcf99a9df4b96300e0603551d0f0101ff040403020186300a06082a8648ce3d0403030369003066023100a37f2f91a1c9bd5ee7b8627c1698d255038e1f0343f95b63a9628c3d39809545a11ebcbf2e3b55d8aeee71b4c3d6adf3023100a2f39b1605b27028a5dd4ba069b5016e65b4fbde8fe0061d6a53197f9cdaf5d943bc61fc2beb03cb6fee8d2302f3dff65902c2308202be30820245a003020102021100bec76a40e288bde0692f7ee2924e539d300a06082a8648ce3d0403033049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c61766573301e170d3236303532393231353330305a170d3236303631383232353330305a3064310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533136303406035504030c2d326234666331346331663062666564632e75732d776573742d322e6177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b81040022036200045ff909a590ece5ea249b97f82b1857e2abffed8a739c0f61d8f1d86ec7e53f97324644a2fed9639a0dc983c2ba94a4af36318af0fe5d70d6f9f4941ae0977c4c7f97d00735425f7dfe65c67da9b041baf2eb71baf3be1e86a94efd0557e5dfc7a381d53081d230120603551d130101ff040830060101ff020102301f0603551d230418301680149025b50dd90547e796c396fa729dcf99a9df4b96301d0603551d0e0416041445719d8aefeb80ea93f2974b1d134203c5d81270300e0603551d0f0101ff040403020186306c0603551d1f046530633061a05fa05d865b687474703a2f2f6177732d6e6974726f2d656e636c617665732d63726c2e73332e616d617a6f6e6177732e636f6d2f63726c2f61623439363063632d376436332d343262642d396539662d3539333338636236376638342e63726c300a06082a8648ce3d04030303670030640230567de573b7e0bdbd67ca48b0082d4f2453b46393cec8d6254dbeb18d7a4262e4d6781e9de14506670717c59a85a8b3a4023009d6ca7e090c0a415aef905b10653d7b88db69379a47992d78d027d9c33dbab288cfa08de7c2b9d3d363161ead9a1e41590319308203153082029aa003020102021027c6b3c743b0bae25a9bde858a46752e300a06082a8648ce3d0403033064310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533136303406035504030c2d326234666331346331663062666564632e75732d776573742d322e6177732e6e6974726f2d656e636c61766573301e170d3236303630313231353430365a170d3236303630373137353430355a308189313c303a06035504030c33383961653464336439623366623562362e7a6f6e616c2e75732d776573742d322e6177732e6e6974726f2d656e636c61766573310c300a060355040b0c03415753310f300d060355040a0c06416d617a6f6e310b3009060355040613025553310b300906035504080c0257413110300e06035504070c0753656174746c653076301006072a8648ce3d020106052b81040022036200045a6c20d3c9adf75735df88afa926f2f7509be3971be46ce3cf961bf81db48352935eee728d85e2b79b8f152a684cea196b38f5094de58a1d880a21ded43822d0302ce4889c23244812595c82af6fb682082e8d548aa356320397cd547d921409a381ea3081e730120603551d130101ff040830060101ff020101301f0603551d2304183016801445719d8aefeb80ea93f2974b1d134203c5d81270301d0603551d0e04160414ce2ab564ba840ba51b3caba934bc90921451441f300e0603551d0f0101ff0404030201863081800603551d1f047930773075a073a071866f687474703a2f2f63726c2d75732d776573742d322d6177732d6e6974726f2d656e636c617665732e73332e75732d776573742d322e616d617a6f6e6177732e636f6d2f63726c2f38393966303531332d373137372d343234352d396132632d6236393431393732656230642e63726c300a06082a8648ce3d0403030369003066023100c5c5234cc57e8ae1494306ad79c72b8c7cfb9e6e1b2ffb7e6abd7ab49a4afbf4edde65b9c09ebe4dfaab6a3181fcb65c023100baffa9210d7b4b7a9da9e34b3f9580fcdc9b579c342aa9f3ae040b37ef371187efa9b76b719ba579df4b49cae754137b5902c3308202bf30820245a00302010202150097d604fadfb8b0a83c7576bd2f25359158d49d9a300a06082a8648ce3d040303308189313c303a06035504030c33383961653464336439623366623562362e7a6f6e616c2e75732d776573742d322e6177732e6e6974726f2d656e636c61766573310c300a060355040b0c03415753310f300d060355040a0c06416d617a6f6e310b3009060355040613025553310b300906035504080c0257413110300e06035504070c0753656174746c65301e170d3236303630323030313232365a170d3236303630333030313232365a30818e310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533139303706035504030c30692d30663938376230353533346662653237342e75732d776573742d322e6177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b810400220362000467c3702d36fd36073d9d09fc17920adfdaa4c64fe8a657d5f5078f816affaaf746619d98d4ef1bc1c4ed8430828bd08e473dc4f36437224a2c0c1648992f8f0b73ec341cba9793cd6944ab6f9eab7f870880a62ce95596ce70244903d4a4ab3da366306430120603551d130101ff040830060101ff020100300e0603551d0f0101ff040403020204301d0603551d0e041604142d3bf45d19140b7029b479b1feb11db369144ddc301f0603551d23041830168014ce2ab564ba840ba51b3caba934bc90921451441f300a06082a8648ce3d040303036800306502303c76b4f724b5845f9e93f1cbac041e73f0c06d74f66849b8d098941afcab7288560862ebd0051192286786fc3e514af60231009da9f3a7de47417e36b507b3840aa5add5a9fe16a352ecd770433d893a7134d2723e6367974d4db57b349cf8869a068d6a7075626c69635f6b6579f669757365725f6461746158600000000000000000000000002cff2bea733f9f5395c3ec40edd585616748ed8b0000000000000000000000008f66be57edd949c6d9d9db190f92399edede53d1000000000000000000000000000000000000000000000000000000006a1ed6e9656e6f6e6365f6ff586006921d254c4db347de7e37162aaad86102334a7be8cdf5699044a7b64c9f7a40ce9187988e173acb6362b12f09ca06fb42c20b204ea7bc5846b9508c7766a266709984dbd675932667b986213504060cd10e7868a931b2cfe8931d10d8bfc736';

      const { attestationTbs, signature } = await attestationValidator.decodeAttestationTbs(attestationBytes);
      console.log(`attestationTbs: ${attestationTbs}`);
      console.log(`signature: ${signature}`);

      const tx = await attestationValidator
        .connect(operator)
        .validateAttestationAndGetUserData(attestationTbs, signature, { gasLimit: 100_000_000 });
      const receipt = await tx.wait();

      console.log(`tx receipt: ${JSON.stringify(receipt)}`);
    });

    it('Validate arbitrary attestation using TeeCexRegistry', async function () {
      // const attestationBase64 = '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';
      // const attestationBytes = '0x' + Buffer.from(attestationBase64, 'base64').toString('hex');
      const attestationBytes =
        '0x8444a1013822a0591162bf696d6f64756c655f69647827692d30663938376230353533346662653237342d656e633031396538376563653164396337656266646967657374665348413338346974696d657374616d701b0000019e887781e46470637273b00058300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000158300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000258300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000358306826269d47479abcb6286cbff03e90414208447c482a4f977f44e63c49121611d55f845d81271879b6e12fe0e142f7a00458300ab27cddc376f7dbf20cd3e254016538774efa55c65b8ccc86c09992cfc1075d72e72f2e7549d09bd8bacbac654d9a2e0558300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000658300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000758300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000858300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000958300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000d58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000e58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000f58300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000006b636572746966696361746559027f3082027b30820201a0030201020210019e87ece1d9c7eb000000006a1eb4ae300a06082a8648ce3d04030330818e310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533139303706035504030c30692d30663938376230353533346662653237342e75732d776573742d322e6177732e6e6974726f2d656e636c61766573301e170d3236303630323130343730375a170d3236303630323133343731305a308193310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753313e303c06035504030c35692d30663938376230353533346662653237342d656e63303139653837656365316439633765622e75732d776573742d322e6177733076301006072a8648ce3d020106052b8104002203620004284e65fe1f577cf85fc1990fac8ee6c2e93116aca7bf03f9e687219e08e991bd255d9b62c235de8c37eef49e8de79086fed03611af0d13429f0423ce7ea05f6d8cad6c6dd3175ffdf0b6f1bb9ddf298df2df75bd3c7bdc96da71900e70421456a31d301b300c0603551d130101ff04023000300b0603551d0f0404030206c0300a06082a8648ce3d0403030368003065023100cb308e093fe02b207079737b4b901f89a11458643dd77a2412fef4cb5ac1dfecfe94a979b09b1c8cb5775b6f7552199602303d682cc736c9b83bcbc08e35b2498961675e80f5e27f554f4d8ddd571cf2992c8aaa850b39fdd067b967d04e3762682868636162756e646c65845902153082021130820196a003020102021100f93175681b90afe11d46ccb4e4e7f856300a06082a8648ce3d0403033049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c61766573301e170d3139313032383133323830355a170d3439313032383134323830355a3049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b8104002203620004fc0254eba608c1f36870e29ada90be46383292736e894bfff672d989444b5051e534a4b1f6dbe3c0bc581a32b7b176070ede12d69a3fea211b66e752cf7dd1dd095f6f1370f4170843d9dc100121e4cf63012809664487c9796284304dc53ff4a3423040300f0603551d130101ff040530030101ff301d0603551d0e041604149025b50dd90547e796c396fa729dcf99a9df4b96300e0603551d0f0101ff040403020186300a06082a8648ce3d0403030369003066023100a37f2f91a1c9bd5ee7b8627c1698d255038e1f0343f95b63a9628c3d39809545a11ebcbf2e3b55d8aeee71b4c3d6adf3023100a2f39b1605b27028a5dd4ba069b5016e65b4fbde8fe0061d6a53197f9cdaf5d943bc61fc2beb03cb6fee8d2302f3dff65902c2308202be30820245a003020102021100bec76a40e288bde0692f7ee2924e539d300a06082a8648ce3d0403033049310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c03415753311b301906035504030c126177732e6e6974726f2d656e636c61766573301e170d3236303532393231353330305a170d3236303631383232353330305a3064310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533136303406035504030c2d326234666331346331663062666564632e75732d776573742d322e6177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b81040022036200045ff909a590ece5ea249b97f82b1857e2abffed8a739c0f61d8f1d86ec7e53f97324644a2fed9639a0dc983c2ba94a4af36318af0fe5d70d6f9f4941ae0977c4c7f97d00735425f7dfe65c67da9b041baf2eb71baf3be1e86a94efd0557e5dfc7a381d53081d230120603551d130101ff040830060101ff020102301f0603551d230418301680149025b50dd90547e796c396fa729dcf99a9df4b96301d0603551d0e0416041445719d8aefeb80ea93f2974b1d134203c5d81270300e0603551d0f0101ff040403020186306c0603551d1f046530633061a05fa05d865b687474703a2f2f6177732d6e6974726f2d656e636c617665732d63726c2e73332e616d617a6f6e6177732e636f6d2f63726c2f61623439363063632d376436332d343262642d396539662d3539333338636236376638342e63726c300a06082a8648ce3d04030303670030640230567de573b7e0bdbd67ca48b0082d4f2453b46393cec8d6254dbeb18d7a4262e4d6781e9de14506670717c59a85a8b3a4023009d6ca7e090c0a415aef905b10653d7b88db69379a47992d78d027d9c33dbab288cfa08de7c2b9d3d363161ead9a1e41590319308203153082029aa003020102021027c6b3c743b0bae25a9bde858a46752e300a06082a8648ce3d0403033064310b3009060355040613025553310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533136303406035504030c2d326234666331346331663062666564632e75732d776573742d322e6177732e6e6974726f2d656e636c61766573301e170d3236303630313231353430365a170d3236303630373137353430355a308189313c303a06035504030c33383961653464336439623366623562362e7a6f6e616c2e75732d776573742d322e6177732e6e6974726f2d656e636c61766573310c300a060355040b0c03415753310f300d060355040a0c06416d617a6f6e310b3009060355040613025553310b300906035504080c0257413110300e06035504070c0753656174746c653076301006072a8648ce3d020106052b81040022036200045a6c20d3c9adf75735df88afa926f2f7509be3971be46ce3cf961bf81db48352935eee728d85e2b79b8f152a684cea196b38f5094de58a1d880a21ded43822d0302ce4889c23244812595c82af6fb682082e8d548aa356320397cd547d921409a381ea3081e730120603551d130101ff040830060101ff020101301f0603551d2304183016801445719d8aefeb80ea93f2974b1d134203c5d81270301d0603551d0e04160414ce2ab564ba840ba51b3caba934bc90921451441f300e0603551d0f0101ff0404030201863081800603551d1f047930773075a073a071866f687474703a2f2f63726c2d75732d776573742d322d6177732d6e6974726f2d656e636c617665732e73332e75732d776573742d322e616d617a6f6e6177732e636f6d2f63726c2f38393966303531332d373137372d343234352d396132632d6236393431393732656230642e63726c300a06082a8648ce3d0403030369003066023100c5c5234cc57e8ae1494306ad79c72b8c7cfb9e6e1b2ffb7e6abd7ab49a4afbf4edde65b9c09ebe4dfaab6a3181fcb65c023100baffa9210d7b4b7a9da9e34b3f9580fcdc9b579c342aa9f3ae040b37ef371187efa9b76b719ba579df4b49cae754137b5902c3308202bf30820245a00302010202150097d604fadfb8b0a83c7576bd2f25359158d49d9a300a06082a8648ce3d040303308189313c303a06035504030c33383961653464336439623366623562362e7a6f6e616c2e75732d776573742d322e6177732e6e6974726f2d656e636c61766573310c300a060355040b0c03415753310f300d060355040a0c06416d617a6f6e310b3009060355040613025553310b300906035504080c0257413110300e06035504070c0753656174746c65301e170d3236303630323030313232365a170d3236303630333030313232365a30818e310b30090603550406130255533113301106035504080c0a57617368696e67746f6e3110300e06035504070c0753656174746c65310f300d060355040a0c06416d617a6f6e310c300a060355040b0c034157533139303706035504030c30692d30663938376230353533346662653237342e75732d776573742d322e6177732e6e6974726f2d656e636c617665733076301006072a8648ce3d020106052b810400220362000467c3702d36fd36073d9d09fc17920adfdaa4c64fe8a657d5f5078f816affaaf746619d98d4ef1bc1c4ed8430828bd08e473dc4f36437224a2c0c1648992f8f0b73ec341cba9793cd6944ab6f9eab7f870880a62ce95596ce70244903d4a4ab3da366306430120603551d130101ff040830060101ff020100300e0603551d0f0101ff040403020204301d0603551d0e041604142d3bf45d19140b7029b479b1feb11db369144ddc301f0603551d23041830168014ce2ab564ba840ba51b3caba934bc90921451441f300a06082a8648ce3d040303036800306502303c76b4f724b5845f9e93f1cbac041e73f0c06d74f66849b8d098941afcab7288560862ebd0051192286786fc3e514af60231009da9f3a7de47417e36b507b3840aa5add5a9fe16a352ecd770433d893a7134d2723e6367974d4db57b349cf8869a068d6a7075626c69635f6b6579f669757365725f6461746158600000000000000000000000002cff2bea733f9f5395c3ec40edd585616748ed8b0000000000000000000000008f66be57edd949c6d9d9db190f92399edede53d1000000000000000000000000000000000000000000000000000000006a1ed6e9656e6f6e6365f6ff586006921d254c4db347de7e37162aaad86102334a7be8cdf5699044a7b64c9f7a40ce9187988e173acb6362b12f09ca06fb42c20b204ea7bc5846b9508c7766a266709984dbd675932667b986213504060cd10e7868a931b2cfe8931d10d8bfc736';

      const { attestationTbs, signature } = await attestationValidator.decodeAttestationTbs(attestationBytes);
      const proof = '0x';
      const defiAddress = '0x8f66bE57eDd949c6D9d9db190f92399eDEdE53D1';
      const reporterAddress = '0x2CfF2bEa733F9F5395C3EC40edD585616748ed8B';

      const tx = await teeCexRegistry
        .connect(operator)
        .registerReporter(attestationTbs, signature, proof, { gasLimit: 100_000_000 });

      const config = await teeCexRegistry.reporterConfig(defiAddress);
      expect(config.reporter).to.be.eq(reporterAddress);
    });
  });
});
