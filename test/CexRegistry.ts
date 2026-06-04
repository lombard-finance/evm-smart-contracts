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
  BsaAssets,
  BsaDepositAdapterMock,
  Consortium,
  Mailbox,
  NativeLBTC,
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
import { CexRegistry } from '../typechain-types/contracts/bsa/adapters/CexRegistry';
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
  let cexRegistry: CexRegistry & Addressable;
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
      [owner.address, 0n, STAGING_APPROVER_ADDRESS],
      true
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

    cexRegistry = await deployContract<CexRegistry & Addressable>('CexRegistry', [
      owner.address,
      3600 * 24 * 3,
      operator.address,
      owner.address,
      owner.address
    ]);
    cexRegistry.address = await cexRegistry.getAddress();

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
});
