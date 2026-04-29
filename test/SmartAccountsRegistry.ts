import { config, ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { anyValue } from '@nomicfoundation/hardhat-chai-matchers/withArgs';
import {
  Addressable,
  BSA_LOCK_DISCARDED_MSG_SELECTOR,
  BSA_LOCK_CONFIRMED_SELECTOR,
  BSA_LOCK_PENDING_SELECTOR,
  BSA_MODULE_ADDRESS,
  CHAIN_ID,
  deployContract,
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
  deployContractWithExternalLibs,
  calculateStorageSlot
} from './helpers';
import {
  BsaAssets,
  Consortium,
  IRebalanceStrategy,
  ISmartAccountRegistry,
  Mailbox,
  NativeLBTC,
  RatioFeedMock,
  SarConfig,
  SmartAccountsRegistry
} from '../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { sleep } from '../scripts/helpers';
import { SpentOnRebalanceEvent } from '../typechain-types/contracts/bsa/interfaces/ISmartAccountsRegistry.sol/ISmartAccountRegistry';
import { MessageSentEvent } from '../typechain-types/contracts/gmp/IMailbox';
import { BigNumberish, EventLog, Numeric } from 'ethers';

const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';
const WRONG_UTXO_STATUS_ERROR = ethers.keccak256(ethers.toUtf8Bytes('WrongUtxoStatus()')).substring(0, 10);
const UTXO_ALREADY_USED_ERROR = ethers.keccak256(ethers.toUtf8Bytes('UTXOAlreadyUsed()')).substring(0, 10);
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
const signatures3 = '0x' + signature1.substring(2) + signature2.substring(2) + signature3.substring(2);
const signatures1 = '0x' + signature1.substring(2);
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
    signer2: Signer;
  let nativeLbtc: NativeLBTC & Addressable;
  let snapshot: SnapshotRestorer;
  let snapshotIncompleteConfig: SnapshotRestorer;
  let consortium: Consortium & Addressable;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let sarConfig: SarConfig & Addressable;
  let sarBytes: string;
  let recipient: HardhatEthersSigner;

  const initialFee = 1234;
  const nonce = 1;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [_, owner, treasury, minter, claimer, operator, pauser, notary1, notary2, signer1, signer2] =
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

    // Ratio feed
    ratioFeed = (await ethers.deployContract('RatioFeedMock', [])) as RatioFeedMock & Addressable;
    ratioFeed.address = await ratioFeed.getAddress();

    // SmartAccountsRegistry
    const bsaAssetsLib = await deployContract<BsaAssets>('BsaAssets', [], false);
    const bsaAssetLibAddress = await bsaAssetsLib.getAddress();
    sarConfig = await deployContractWithExternalLibs<SarConfig & Addressable>(
      'SarConfig',
      [owner.address, 0n, consortium.address, operator.address],
      true,
      { BsaAssets: bsaAssetLibAddress }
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
        sarConfig.address
      ],
      true,
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), operator.address);

    recipient = await impersonateWithEth(RECIPIENT_ADDRESS);

    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, nonce);

    await ethers.provider.send('evm_mine');
    snapshot = await takeSnapshot();

    // Temp
    const selectorStr = 'StakeAndBakeAdded(address,address)';
    const selector = ethers.keccak256(ethers.toUtf8Bytes(selectorStr));
    console.log(`selector for ${selectorStr} is ${selector.substring(0, 10)} (${selector})`);

    const str = 'lombardfinance.storage.SarConfig';
    const slot = calculateStorageSlot(str);
    console.log(`storage slot for ${str}: 0x${slot.toString(16)}`);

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
  });

  describe('Setters', function () {
    beforeEach(async () => {
      await snapshot.restore();
    });

    describe('Defi protocol', function () {
      it('addDefiProtocol() operator can', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
        await sar.connect(operator).addDefiProtocol(adapterAddress);
        expect(await sar.getDefiProtocol(0)).to.be.equal(adapterAddress);
      });

      it('addDefiProtocol() rejects when called by not an operator', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
        // prettier-ignore
        await expect(sar.connect(signer1).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.OPERATOR_ROLE());
      });

      it('addDefiProtocol() rejects when already added', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
        await sar.connect(operator).addDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.connect(operator).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'DefiProtocolAlreadyAdded');
      });

      it('addDefiProtocol() rejects when set to zero address', async function () {
        const adapterAddress = ethers.ZeroAddress;
        // prettier-ignore
        await expect(sar.connect(operator).addDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'ZeroAddress');
      });

      it('removeDefiProtocol() owner can', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
        await sar.connect(operator).addDefiProtocol(adapterAddress);

        await sar.connect(owner).removeDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.getDefiProtocol(0))
          .to.be.revertedWithCustomError(sar, 'InvalidIndex');
      });

      it('removeDefiProtocol() rejects when called by not an owner', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
        await sar.connect(operator).addDefiProtocol(adapterAddress);
        // prettier-ignore
        await expect(sar.connect(signer1).removeDefiProtocol(adapterAddress))
          .to.be.revertedWithCustomError(sar, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await sar.DEFAULT_ADMIN_ROLE());
      });

      it('removeDefiProtocol() rejects when does not exist', async function () {
        const adapterAddress = ethers.Wallet.createRandom().address;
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
  });

  describe('Minting', function () {
    let payloadDP: string;
    let payloadDPhash: string;
    let proofDP: string;
    let payloadDC: string;
    let payloadDChash: string;
    let proofDC: string;

    before(async () => {
      await snapshot.restore();
      ({ payloadDP, payloadDPhash, proofDP, payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        pubKey,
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

      const txDP = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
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

    it('deliverAndHandle() LockPending with fewer than 3 signatures reverts', async function () {
      const body1Sig = buildLockPendingPayload(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        ethers.ZeroAddress,
        pubKey,
        tweak,
        signatures1,
        unlockAddressScript
      );
      const payload1Sig = getGMPPayload(
        LEDGER_MAILBOX,
        LEDGER_CHAIN_ID,
        CHAIN_ID,
        Number(randomBigInt(8)),
        BSA_MODULE_ADDRESS,
        sarBytes,
        encode(['address'], [ethers.ZeroAddress]),
        body1Sig
      );
      const { proof: proof1Sig } = await signPayload([notary1, notary2], [true, true], payload1Sig);
      const tx = await mailbox.connect(signer1).deliverAndHandle(payload1Sig, proof1Sig);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(anyValue, signer1.address, '', BSA_UNEXPECTED_SIG_ARRAY_LENGTH_ERROR);
    });

    it('deliverAndHandle() rejects repeated LockPending', async function () {
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDPhash, signer1.address, '', UTXO_ALREADY_USED_ERROR);
    });

    it('deliverAndHandle() LockConfirmed', async function () {
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const balanceBefore = await sar.currentBalance(recipient);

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

    it('deliverAndHandle() defi protocol is not supported', async function () {
      await snapshot.restore();
      const adapterAddress = ethers.Wallet.createRandom().address;
      const {
        payloadDP: payloadDPAdapter,
        proofDP: proofDPAdapter,
        payloadDC: payloadDCAdapter,
        proofDC: proofDCAdapter
      } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(payloadDPAdapter, proofDPAdapter);
      const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDCAdapter, proofDCAdapter);
      // prettier-ignore
      await expect(tx)
        .to.emit(sar, 'LockActivatedDepositSkipped')
        .withArgs(recipient.address, adapterAddress, amount, '0x01');
      await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
    });

    it('deliverAndHandle() defi protocol rejects deposit', async function () {
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(operator).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const {
        payloadDP: payloadDPAdapter,
        proofDP: proofDPAdapter,
        payloadDC: payloadDCAdapter,
        proofDC: proofDCAdapter
      } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(payloadDPAdapter, proofDPAdapter);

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

    it('deliverAndHandle() LockConfirmed with defiProtocol adapter mints to SAR and deposits via adapter', async function () {
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(operator).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount = randomBigInt(6);
      const {
        payloadDP: payloadDPAdapter,
        proofDP: proofDPAdapter,
        payloadDC: payloadDCAdapter,
        proofDC: proofDCAdapter
      } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(payloadDPAdapter, proofDPAdapter);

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
      await sar.connect(operator).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const amount1 = randomBigInt(5);
      const amount2 = randomBigInt(5);
      const msgs1 = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount1,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs1.payloadDP, msgs1.proofDP);
      await mailbox.connect(signer1).deliverAndHandle(msgs1.payloadDC, msgs1.proofDC);

      const msgs2 = await prepareDepositMsgs(
        txId2,
        vout,
        timestamp,
        amount2,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(msgs2.payloadDP, msgs2.proofDP);
      await mailbox.connect(signer1).deliverAndHandle(msgs2.payloadDC, msgs2.proofDC);

      expect(await mockAdapter.deposited(dstAddress)).to.be.equal(amount1 + amount2);
      expect(await nativeLbtc.balanceOf(mockAdapter)).to.be.equal(amount1 + amount2);
      expect(await sar.currentBalance(recipient)).to.be.equal(amount1 + amount2);
      expect(await sar.isImbalanced(recipient)).to.be.false;
    });

    it('adapter withdraw reduces SAR currentBalance and imbalances account', async function () {
      await snapshot.restore();
      const BsaDepositAdapterMock = await ethers.getContractFactory('BsaDepositAdapterMock');
      const mockAdapter = await BsaDepositAdapterMock.deploy(await nativeLbtc.getAddress(), 'BsaDepositAdapterMock');
      await sar.connect(operator).addDefiProtocol(mockAdapter);
      const adapterAddress = await mockAdapter.getAddress();
      const depositAmount = 10_000n;
      const {
        payloadDP: payloadDPAdapter,
        proofDP: proofDPAdapter,
        payloadDC: payloadDCAdapter,
        proofDC: proofDCAdapter
      } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        depositAmount,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript,
        adapterAddress
      );
      await mailbox.connect(signer1).deliverAndHandle(payloadDPAdapter, proofDPAdapter);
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
      const {
        payloadDP: pDP,
        proofDP: prDP,
        payloadDC: pDC,
        proofDC: prDC
      } = await prepareDepositMsgs(
        txId,
        vout,
        timestamp,
        amount,
        dstAddress,
        pubKey,
        tweak,
        signatures3,
        unlockAddressScript
      );
      await mailbox.connect(signer1).deliverAndHandle(pDP, prDP);
      await mailbox.connect(signer1).deliverAndHandle(pDC, prDC);
      const tx = mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
      // prettier-ignore
      await expect(tx)
        .to.emit(mailbox, 'MessageHandleError')
        .withArgs(payloadDPhash, signer1.address, '', UTXO_ALREADY_USED_ERROR);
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
        ({ payloadDP, payloadDPhash, proofDP, payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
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

      it('deliverAndHandle() LockPending sends back GMP LockDiscarded', async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 5], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const txDP = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
        // prettier-ignore
        await expect(txDP)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(5);
      });

      it('deliverAndHandle() rejects LockCompleted', async function () {
        const tx = mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(payloadDChash, signer1.address, '', WRONG_UTXO_STATUS_ERROR);
      });

      it('deliverAndHandle() rejects repeated LockPending when confirmed', async function () {
        await snapshot.restore();
        const {
          payloadDP: pDP,
          proofDP: prDP,
          payloadDC: pDC,
          proofDC: prDC
        } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript
        );
        await mailbox.connect(signer1).deliverAndHandle(pDP, prDP);
        await mailbox.connect(signer1).deliverAndHandle(pDC, prDC);
        const tx = mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageHandleError')
          .withArgs(payloadDPhash, signer1.address, '', UTXO_ALREADY_USED_ERROR);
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
        ({ payloadDP, payloadDPhash, proofDP, payloadDC, payloadDChash, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('deliverAndHandle() deliver LockPending', async function () {
        await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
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

        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 5], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const txDC = await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);
        await expect(txDC).not.to.emit(nativeLbtc, 'Transfer');
        await expect(txDC).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
        // prettier-ignore
        await expect(txDC)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(5);

        expect(await nativeLbtc.totalSupply()).to.be.eq(totalSupplyBefore);
      });

      it('deliverAndHandle() LockPending sends back GMP LockDiscarded if public script key is different', async function () {
        let { payloadDP: payloadDP1, proofDP: proofDP1 } = await prepareDepositMsgs(
          txId,
          vout + 10,
          amount,
          timestamp,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript1
        );
        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout + 10, 5], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload1 = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          2,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );
        const txDP1 = await mailbox.connect(signer1).deliverAndHandle(payloadDP1, proofDP1);
        // prettier-ignore
        await expect(txDP1)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload1);

        expect(await sar.getUTXOStatus(txId, vout + 10)).to.be.equal(5);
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
        ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() reverts after lock confirmed', async function () {
        await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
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
          let { payloadDP, proofDP } = await prepareDepositMsgs(
            txId,
            i,
            timestamp,
            amount,
            dstAddress,
            pubKey,
            tweak,
            signatures3,
            unlockAddressScript
          );

          const body = getPayloadForAction([encode(['bytes32'], [txId]), i, 5], BSA_LOCK_DISCARDED_MSG_SELECTOR);
          const gmpMsg = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            i + 1,
            encode(['address'], [sar.address]),
            BSA_MODULE_ADDRESS,
            LEDGER_CALLER,
            body
          );

          const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
          await expect(tx).not.to.emit(nativeLbtc, 'Transfer');
          await expect(tx).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, gmpMsg);

          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(5);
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
        ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject() before LockPending', async function () {
        await sar.connect(signer1).reject([{ txId, vout: 0 }]);

        const tx = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'LockPending')
          .withArgs(dstAddress, txId, vout, amount, ethers.ZeroAddress);
        await expect(tx).to.not.emit(mailbox, 'MessageSent');

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending
      });

      it('reject() between LockPending and LockConfirmed', async function () {
        await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);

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

        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 5], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const txDP = await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
        // prettier-ignore
        await expect(txDP)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(5);
      });
    });

    describe('Reject rebalanced UTXO', async function () {
      let payloadDP: string;
      let proofDP: string;
      let payloadDC: string;
      let proofDC: string;

      beforeEach(async () => {
        await snapshot.restore();
        ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          timestamp,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript
        ));
      });

      it('reject reverts when UTXO is rebalanced', async function () {
        await mailbox.connect(signer1).deliverAndHandle(payloadDP, proofDP);
        await mailbox.connect(signer1).deliverAndHandle(payloadDC, proofDC);

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);
        await sar.connect(signer1).rebalance(recipient, 100);
        expect(await sar.getUTXOStatus(txId, vout)).to.be.eq(3n);

        // prettier-ignore
        await expect(sar.connect(recipient).reject([{ txId, vout }]))
          .to.be.revertedWithCustomError(sar, 'UTXOAlreadyUsed');
      });
    });
  });

  describe.skip('Rebalancing FIFO', function () {
    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let gmpMsgs: Array<RegExp>;
    let total: bigint;
    const numberOfUtxos = 10;

    beforeEach(async () => {
      await snapshot.restore();

      const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
        'FifoRebalanceStrategy',
        [],
        false
      );
      rebalanceStrategy.address = await rebalanceStrategy.getAddress();
      await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

      utxos = [];
      gmpMsgs = [];
      total = 0n;
      for (let i = 0; i < numberOfUtxos; i++) {
        const vout = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        total += value;
        utxos.push({
          txId,
          vout,
          value,
          account: dstAddress
        });

        await deliverUtxoData(
          mailbox,
          txId,
          i,
          timestamp,
          Number(value),
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );

        const body = getPayloadForAction(
          [encode(['bytes32'], [txId]), utxos[i].vout, 3],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          123456789,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
        gmpMsgs.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
      }
    });

    const args = [
      {
        name: 'debt = 1sat',
        debt: () => 1n,
        rebalancedUtxos: () => [utxos[0]],
        activeUtxos: () => utxos.slice(1),
        gmpMsgs: () => [gmpMsgs[0]]
      },
      {
        name: 'debt = first utxo',
        debt: () => utxos[0].value,
        rebalancedUtxos: () => [utxos[0]],
        activeUtxos: () => utxos.slice(1),
        gmpMsgs: () => [gmpMsgs[0]]
      },
      {
        name: 'debt = first utxo + 1sat',
        debt: () => utxos[0].value + 1n,
        rebalancedUtxos: () => utxos.slice(0, 2),
        activeUtxos: () => utxos.slice(2),
        gmpMsgs: () => gmpMsgs.slice(0, 2)
      },
      {
        name: 'debt is = Sum(1..4) utxos',
        debt: () => total - utxos.slice(4).reduce((res, a) => res + a.value, 0n),
        rebalancedUtxos: () => utxos.slice(0, 4),
        activeUtxos: () => utxos.slice(4),
        gmpMsgs: () => gmpMsgs.slice(0, 4)
      },
      {
        name: 'debt = total - 1sat',
        debt: () => total - 1n,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      },
      {
        name: 'debt = total',
        debt: () => total,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      }
    ];

    args.forEach(arg => {
      it(`rebalance() when ${arg.name}`, async function () {
        const balanceBefore = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore).to.be.eq(total);

        const debt = arg.debt();
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, debt);

        const tx = await sar.connect(signer1).rebalance(recipient, numberOfUtxos);

        const balanceAfter = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore - balanceAfter).to.be.eq(debt);

        const rebalancedUtxos = arg.rebalancedUtxos();
        for (const utxo of rebalancedUtxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'SpentOnRebalance')
            .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);
          expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.eq(3);
        }

        const expectedGmpMessages = arg.gmpMsgs();
        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos = arg.activeUtxos();
        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);

        // prettier-ignore
        await expect(sar.connect(signer1).rebalance(recipient, 1))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });
    });

    it('rebalance() reverts when there is no debt', async () => {
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(recipient, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() reverts when account has not utxos', async () => {
      await nativeLbtc.connect(minter).mint(signer1.address, e18);
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(signer1, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() utxos one by one', async () => {
      for (let i = 0; i < numberOfUtxos; i++) {
        const utxo = utxos[i];
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, utxo.value);

        const tx = await sar.connect(signer1).rebalance(recipient, 1);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);

        expect(await sar.isImbalanced(recipient)).to.be.false;
      }
      expect(await sar['getUTXOsForAccount(address)'](dstAddress)).to.be.empty;
    });
  });

  describe.skip('Rebalancing LIFO', function () {
    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let gmpMsgs: Array<string>;
    let total: bigint;
    const numberOfUtxos = 10;

    beforeEach(async () => {
      await snapshot.restore();
      utxos = [];
      gmpMsgs = [];
      total = 0n;
      for (let i = 0; i < numberOfUtxos; i++) {
        const vout = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        total += value;
        utxos.push({
          txId,
          vout,
          value,
          account: dstAddress
        });

        const body = getPayloadForAction([encode(['bytes32'], [txId]), vout, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          numberOfUtxos - i, //LIFO
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
        gmpMsgs.push(payload);

        await deliverUtxoData(
          mailbox,
          txId,
          i,
          timestamp,
          Number(value),
          dstAddress,
          pubKey,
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

    const args = [
      {
        name: 'debt = 1sat',
        debt: () => 1n,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo',
        debt: () => utxos[numberOfUtxos - 1].value,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo + 1sat',
        debt: () => utxos[numberOfUtxos - 1].value + 1n,
        rebalancedUtxos: () => utxos.slice(numberOfUtxos - 2),
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 2),
        gmpMsgs: () => gmpMsgs.slice(numberOfUtxos - 2)
      },
      {
        name: 'debt is = Sum(4..1) utxos',
        debt: () => total - utxos[0].value,
        rebalancedUtxos: () => utxos.slice(1),
        activeUtxos: () => [utxos[0]],
        gmpMsgs: () => gmpMsgs.slice(1)
      },
      {
        name: 'debt = total - 1sat',
        debt: () => total - 1n,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      },
      {
        name: 'debt = total',
        debt: () => total,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      }
    ];

    args.forEach(arg => {
      it(`rebalance() when ${arg.name}`, async function () {
        const balanceBefore = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore).to.be.eq(total);

        const debt = arg.debt();
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, debt);

        const tx = await sar.connect(signer1).rebalance(recipient, numberOfUtxos);

        const balanceAfter = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore - balanceAfter).to.be.eq(debt);

        const rebalancedUtxos = arg.rebalancedUtxos();
        for (const utxo of rebalancedUtxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'SpentOnRebalance')
            .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);
          expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.eq(3);
        }

        const expectedGmpMessages = arg.gmpMsgs();
        for (const gmpMessage of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, gmpMessage);
        }

        const expectedActiveUtxos = arg.activeUtxos();
        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);

        // prettier-ignore
        await expect(sar.connect(signer1).rebalance(recipient, 1))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });
    });

    it('rebalance() reverts when there is no debt', async () => {
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(recipient, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() reverts when account has not utxos', async () => {
      await nativeLbtc.connect(minter).mint(signer1.address, e18);
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(signer1, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() utxos one by one', async () => {
      for (let i = numberOfUtxos - 1; i >= 0; i--) {
        const utxo = utxos[i];
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, utxo.value);

        const tx = await sar.connect(signer1).rebalance(recipient, 1);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);

        expect(await sar.isImbalanced(recipient)).to.be.false;
      }
      expect(await sar['getUTXOsForAccount(address)'](dstAddress)).to.be.empty;
    });
  });

  describe.skip('Rebalancing by value descending', function () {
    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let gmpMsgs: Array<RegExp>;
    let total: bigint;
    const numberOfUtxos = 10;

    beforeEach(async () => {
      await snapshot.restore();

      // Change strategy
      const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
        'HighestValueRebalanceStrategy',
        [],
        false
      );
      rebalanceStrategy.address = await rebalanceStrategy.getAddress();
      await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

      gmpMsgs = [];
      total = 0n;
      let utxosUnsorted: Array<SpentOnRebalanceEvent.OutputObject> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const vout = BigInt(i);
        const value = randomBigInt(4) * 10000n;
        total += value;
        utxosUnsorted.push({
          txId,
          vout,
          value,
          account: dstAddress
        });
        await deliverUtxoData(
          mailbox,
          txId,
          i,
          timestamp,
          Number(value),
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }

      utxos = utxosUnsorted.sort((a, b) => Number(a.value - b.value));
      for (let i = 0; i < utxos.length; i++) {
        const body = getPayloadForAction(
          [encode(['bytes32'], [txId]), utxos[i].vout, 3],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          123456789,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
        gmpMsgs.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
      }
    });

    const args = [
      {
        name: 'debt = 1sat',
        debt: () => 1n,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo',
        debt: () => utxos[numberOfUtxos - 1].value,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo + 1sat',
        debt: () => utxos[numberOfUtxos - 1].value + 1n,
        rebalancedUtxos: () => utxos.slice(numberOfUtxos - 2),
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 2),
        gmpMsgs: () => gmpMsgs.slice(numberOfUtxos - 2)
      },
      {
        name: 'debt is = Sum(4..1) utxos',
        debt: () => total - utxos[0].value,
        rebalancedUtxos: () => utxos.slice(1),
        activeUtxos: () => [utxos[0]],
        gmpMsgs: () => gmpMsgs.slice(1)
      },
      {
        name: 'debt = total - 1sat',
        debt: () => total - 1n,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      },
      {
        name: 'debt = total',
        debt: () => total,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      }
    ];

    args.forEach(arg => {
      it(`rebalance() when ${arg.name}`, async function () {
        const balanceBefore = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore).to.be.eq(total);

        const debt = arg.debt();
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, debt);

        const tx = await sar.connect(signer1).rebalance(recipient, numberOfUtxos);

        const balanceAfter = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore - balanceAfter).to.be.eq(debt);

        const rebalancedUtxos = arg.rebalancedUtxos();
        for (const utxo of rebalancedUtxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'SpentOnRebalance')
            .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);
          expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.eq(3);
        }

        const expectedGmpMessages = arg.gmpMsgs();
        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos = arg.activeUtxos();
        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);

        // prettier-ignore
        await expect(sar.connect(signer1).rebalance(recipient, 1))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });
    });

    it('rebalance() reverts when there is no debt', async () => {
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(recipient, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() reverts when account has not utxos', async () => {
      await nativeLbtc.connect(minter).mint(signer1.address, e18);
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(signer1, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() utxos one by one', async () => {
      for (let i = numberOfUtxos - 1; i >= 0; i--) {
        const utxo = utxos[i];
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, utxo.value);

        const tx = await sar.connect(signer1).rebalance(recipient, 1);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);

        expect(await sar.isImbalanced(recipient)).to.be.false;
      }
      expect(await sar['getUTXOsForAccount(address)'](dstAddress)).to.be.empty;
    });
  });

  describe.skip('Rebalancing by value ascending', function () {
    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let gmpMsgs: Array<RegExp>;
    let total: bigint;
    const numberOfUtxos = 10;

    beforeEach(async () => {
      await snapshot.restore();

      // Change strategy
      const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
        'LowestValueRebalanceStrategy',
        [],
        false
      );
      rebalanceStrategy.address = await rebalanceStrategy.getAddress();
      await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

      gmpMsgs = [];
      total = 0n;
      let utxosUnsorted: Array<SpentOnRebalanceEvent.OutputObject> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const vout = BigInt(i);
        const value = randomBigInt(4) * 10000n;
        total += value;
        utxosUnsorted.push({
          txId,
          vout,
          value,
          account: dstAddress
        });

        await deliverUtxoData(
          mailbox,
          txId,
          i,
          timestamp,
          Number(value),
          dstAddress,
          pubKey,
          tweak,
          signatures3,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }

      utxos = utxosUnsorted.sort((a, b) => Number(b.value - a.value));
      for (let i = 0; i < utxos.length; i++) {
        const body = getPayloadForAction(
          [encode(['bytes32'], [txId]), utxos[i].vout, 3],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          123456789,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
        gmpMsgs.push(new RegExp(payload.replace('75bcd15', '[0-9a-f]{7}')));
      }
    });

    const args = [
      {
        name: 'debt = 1sat',
        debt: () => 1n,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo',
        debt: () => utxos[numberOfUtxos - 1].value,
        rebalancedUtxos: () => [utxos[numberOfUtxos - 1]],
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 1),
        gmpMsgs: () => [gmpMsgs[numberOfUtxos - 1]]
      },
      {
        name: 'debt = last utxo + 1sat',
        debt: () => utxos[numberOfUtxos - 1].value + 1n,
        rebalancedUtxos: () => utxos.slice(numberOfUtxos - 2),
        activeUtxos: () => utxos.slice(0, numberOfUtxos - 2),
        gmpMsgs: () => gmpMsgs.slice(numberOfUtxos - 2)
      },
      {
        name: 'debt is = Sum(4..1) utxos',
        debt: () => total - utxos[0].value,
        rebalancedUtxos: () => utxos.slice(1),
        activeUtxos: () => [utxos[0]],
        gmpMsgs: () => gmpMsgs.slice(1)
      },
      {
        name: 'debt = total - 1sat',
        debt: () => total - 1n,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      },
      {
        name: 'debt = total',
        debt: () => total,
        rebalancedUtxos: () => utxos,
        activeUtxos: () => [],
        gmpMsgs: () => gmpMsgs
      }
    ];

    args.forEach(arg => {
      it(`rebalance() when ${arg.name}`, async function () {
        const balanceBefore = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore).to.be.eq(total);

        const debt = arg.debt();
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, debt);

        const tx = await sar.connect(signer1).rebalance(recipient, numberOfUtxos);

        const balanceAfter = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore - balanceAfter).to.be.eq(debt);

        const rebalancedUtxos = arg.rebalancedUtxos();
        for (const utxo of rebalancedUtxos) {
          // prettier-ignore
          await expect(tx)
            .to.emit(sar, 'SpentOnRebalance')
            .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);
          expect(await sar.getUTXOStatus(utxo.txId, utxo.vout)).to.be.eq(3);
        }

        const expectedGmpMessages = arg.gmpMsgs();
        for (const regex of expectedGmpMessages) {
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, (m: string) => regex.test(m));
        }

        const expectedActiveUtxos = arg.activeUtxos();
        const activeUtxos = (await sar['getUTXOsForAccount(address)'](recipient))
          .filter(u => u.status === 2n)
          .map(u => ({
            txId: u.utxo.txId,
            vout: u.utxo.vout,
            value: u.utxo.value,
            account: u.utxo.dstAddress
          }));
        expect(activeUtxos).to.have.deep.members(expectedActiveUtxos);

        // prettier-ignore
        await expect(sar.connect(signer1).rebalance(recipient, 1))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });
    });

    it('rebalance() reverts when there is no debt', async () => {
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(recipient, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() reverts when account has not utxos', async () => {
      await nativeLbtc.connect(minter).mint(signer1.address, e18);
      // prettier-ignore
      await expect(sar.connect(signer1).rebalance(signer1, 100))
        .to.be.revertedWithCustomError(sar, 'NoImbalance');
    });

    it('rebalance() utxos one by one', async () => {
      for (let i = numberOfUtxos - 1; i >= 0; i--) {
        const utxo = utxos[i];
        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, utxo.value);

        const tx = await sar.connect(signer1).rebalance(recipient, 1);
        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(utxo.account, utxo.txId, utxo.vout, utxo.value);

        expect(await sar.isImbalanced(recipient)).to.be.false;
      }
      expect(await sar['getUTXOsForAccount(address)'](dstAddress)).to.be.empty;
    });
  });

  describe('Rebalancing', function () {
    const txId1 = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
    const vout1 = 0;
    const timestamp1 = Date.now() / 1000 - 5;
    const amount1 = 12345;
    const txId2 = '0x77a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout2 = 2;
    const timestamp2 = Date.now() / 1000 - 3;
    const amount2 = 22325;
    const txId3 = '0x78a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout3 = 1;
    const timestamp3 = Date.now() / 1000 - 1;
    const amount3 = 32325;
    const txId4 = '0x79a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout4 = 3;
    const timestamp4 = Date.now() / 1000 - 2;
    const amount4 = 42325;
    const dstAddress = '0x2a022c1b66b03798d47cfc5527b57009dae33688';
    const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
    const tweakPart2 =
      '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
      'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
      'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
      'ef0123456789abcdef0123456789abcdef';
    const signatures = signatures3;
    describe.skip('Rebalance with LIFO strategy', function () {
      before(async function () {
        await snapshot.restore();

        await deliverUtxoData(
          mailbox,
          txId1,
          vout1,
          timestamp1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId2,
          vout2,
          timestamp2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        // prettier-ignore
        await expect(sar.connect(sender).rebalance(recipient, 100))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId2]), vout2, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

        const sender = signer1;
        const tx = await sar.connect(sender).rebalance(recipient, 100);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(recipient, txId2, vout2, amount2);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status = await sar.getUTXOStatus(txId1, vout1);
        expect(status).to.be.equal(2); // SpentOnRebalance

        const status1 = await sar.getUTXOStatus(txId2, vout2);
        expect(status1).to.be.equal(3); // CollateralActive
      });
    });

    describe.skip('Rebalance with FIFO strategy', function () {
      before(async function () {
        await snapshot.restore();

        // RebalanceStrategy
        const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
          'SimpleRebalanceStrategy',
          [],
          false
        );
        rebalanceStrategy.address = await rebalanceStrategy.getAddress();
        await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

        await deliverUtxoData(
          mailbox,
          txId1,
          vout1,
          timestamp1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId2,
          vout2,
          timestamp2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        // prettier-ignore
        await expect(sar.connect(sender).rebalance(recipient, 100))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId1]), vout1, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

        const sender = signer1;
        const tx = await sar.connect(sender).rebalance(recipient, 100);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(recipient, txId1, vout1, amount1);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status = await sar.getUTXOStatus(txId1, vout1);
        expect(status).to.be.equal(3); // SpentOnRebalance

        const status1 = await sar.getUTXOStatus(txId2, vout2);
        expect(status1).to.be.equal(2); // CollateralActive
      });
    });

    describe.skip('Rebalance with "the highest value UTXO first" strategy', function () {
      before(async function () {
        await snapshot.restore();

        // RebalanceStrategy
        const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
          'HighestValueRebalanceStrategy',
          [],
          false
        );
        rebalanceStrategy.address = await rebalanceStrategy.getAddress();
        await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

        await deliverUtxoData(
          mailbox,
          txId1,
          vout1,
          timestamp1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId4,
          vout4,
          timestamp4,
          amount4,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId2,
          vout2,
          timestamp2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId3,
          vout3,
          timestamp3,
          amount3,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        // prettier-ignore
        await expect(sar.connect(sender).rebalance(recipient, 100))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId4]), vout4, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

        const sender = signer1;
        const tx = await sar.connect(sender).rebalance(recipient, 100);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(recipient, txId4, vout4, amount4);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status1 = await sar.getUTXOStatus(txId1, vout1);
        expect(status1).to.be.equal(2); // SpentOnRebalance

        const status2 = await sar.getUTXOStatus(txId2, vout2);
        expect(status2).to.be.equal(2); // CollateralActive

        const status3 = await sar.getUTXOStatus(txId3, vout3);
        expect(status3).to.be.equal(2); // CollateralActive

        const status4 = await sar.getUTXOStatus(txId4, vout4);
        expect(status4).to.be.equal(3); // CollateralActive
      });
    });

    describe.skip('Rebalance with "the lowest value UTXO first" strategy', function () {
      before(async function () {
        await snapshot.restore();

        // RebalanceStrategy
        const rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
          'LowestValueRebalanceStrategy',
          [],
          false
        );
        rebalanceStrategy.address = await rebalanceStrategy.getAddress();
        await sar.connect(owner).setDefaultRebalanceStrategy(rebalanceStrategy.address);

        await deliverUtxoData(
          mailbox,
          txId2,
          vout2,
          timestamp2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId4,
          vout4,
          timestamp4,
          amount4,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId1,
          vout1,
          timestamp1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId3,
          vout3,
          timestamp3,
          amount3,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        // prettier-ignore
        await expect(sar.connect(sender).rebalance(recipient, 100))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId1]), vout1, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

        const sender = signer1;
        const tx = await sar.connect(sender).rebalance(recipient, 100);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(recipient, txId1, vout1, amount1);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status1 = await sar.getUTXOStatus(txId1, vout1);
        expect(status1).to.be.equal(3); // SpentOnRebalance

        const status2 = await sar.getUTXOStatus(txId2, vout2);
        expect(status2).to.be.equal(2); // CollateralActive

        const status3 = await sar.getUTXOStatus(txId3, vout3);
        expect(status3).to.be.equal(2); // CollateralActive

        const status4 = await sar.getUTXOStatus(txId4, vout4);
        expect(status4).to.be.equal(2); // CollateralActive
      });
    });

    describe('Rebalance with partial custom order set by UTXO owner', function () {
      before(async function () {
        await snapshot.restore();

        await deliverUtxoData(
          mailbox,
          txId2,
          vout2,
          timestamp2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId4,
          vout4,
          timestamp4,
          amount4,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId1,
          vout1,
          timestamp1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          mailbox,
          txId3,
          vout3,
          timestamp3,
          amount3,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          unlockAddressScript,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );

        await sar.connect(recipient).setPreferedRebalanceOrder([
          { txId: txId4, vout: vout4 },
          { txId: txId2, vout: vout2 },
          { txId: txId3, vout: vout3 },
          { txId: txId1, vout: vout1 },
        ]);
      });

      it(`UTXOs returned in corect order`, async function () {
        const utxos = await sar['getUTXOsForAccount(address)'](recipient);
        expect(utxos.length).to.be.equal(4);
        expect(utxos[3].utxo.txId).to.be.equal(txId4);
        expect(utxos[3].utxo.vout).to.be.equal(vout4);
        expect(utxos[2].utxo.txId).to.be.equal(txId2);
        expect(utxos[2].utxo.vout).to.be.equal(vout2);
        expect(utxos[1].utxo.txId).to.be.equal(txId3);
        expect(utxos[1].utxo.vout).to.be.equal(vout3);
        expect(utxos[0].utxo.txId).to.be.equal(txId1);
        expect(utxos[0].utxo.vout).to.be.equal(vout1);
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        // prettier-ignore
        await expect(sar.connect(sender).rebalance(recipient, 100))
          .to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId4]), vout4, 3], BSA_LOCK_DISCARDED_MSG_SELECTOR);
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

        const sender = signer1;
        const tx = await sar.connect(sender).rebalance(recipient, 100);

        // prettier-ignore
        await expect(tx)
          .to.emit(sar, 'SpentOnRebalance')
          .withArgs(recipient, txId4, vout4, amount4);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status1 = await sar.getUTXOStatus(txId1, vout1);
        expect(status1).to.be.equal(2); // SpentOnRebalance

        const status2 = await sar.getUTXOStatus(txId2, vout2);
        expect(status2).to.be.equal(2); // CollateralActive

        const status3 = await sar.getUTXOStatus(txId3, vout3);
        expect(status3).to.be.equal(2); // CollateralActive

        const status4 = await sar.getUTXOStatus(txId4, vout4);
        expect(status4).to.be.equal(3); // CollateralActive
      });
    });
  });

  describe('Unlocking many utxo', function () {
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
          mailbox,
          txId,
          Number(vout),
          Number(timestamp),
          Number(value),
          dstAddress,
          pubKey,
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

    it('unlock one by one by id', async () => {
      const gas: Array<bigint> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const index = Math.floor(Math.random() * (numberOfUtxos - i));
        console.log(index);
        const utxosBefore = await sar['getUTXOsForAccount(address,uint256,uint256)'](
          RECIPIENT_ADDRESS,
          index,
          index + 1
        );
        const utxo = utxosBefore[0].utxo;

        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, 4],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          i + 1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          rBody
        );

        const tx = await sar.connect(recipient)['unlock(uint256[],uint256)']([index], utxo.value);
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
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -utxo.value);

        const status = await sar.getUTXOStatus(utxo.txId, utxo.vout);
        expect(status).to.be.equal(4); // Unlocked
      }
      printMaxAndP95(gas);
    });

    it('unlock one by one by txid:vout', async () => {
      const gas: Array<bigint> = [];
      for (let i = 0; i < numberOfUtxos; i++) {
        const utxo = utxos[i];
        const rBody = getPayloadForAction(
          [encode(['bytes32'], [utxo.txId]), utxo.vout, 4],
          BSA_LOCK_DISCARDED_MSG_SELECTOR
        );
        const rPayload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          i + 1,
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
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
          .withArgs(recipient, utxo.txId, utxo.vout, utxo.value);
        // prettier-ignore
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);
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
      it(`unlocking by id ${arg.name}`, async function () {
        let totalAmount = 0n;
        const expectedGmpMessages: RegExp[] = [];
        arg.unlockedUtxos.forEach(id => {
          const utxo = utxos[id];
          totalAmount += utxo.value;

          const rBody = getPayloadForAction(
            [encode(['bytes32'], [utxo.txId]), utxo.vout, 4],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const rPayload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            123456789,
            encode(['address'], [sar.address]),
            BSA_MODULE_ADDRESS,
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
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, (m: string) => regex.test(m));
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

      it(`unlocking by txId ${arg.name}`, async function () {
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
            [encode(['bytes32'], [utxo.txId]), utxo.vout, 4],
            BSA_LOCK_DISCARDED_MSG_SELECTOR
          );
          const rPayload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            123456789,
            encode(['address'], [sar.address]),
            BSA_MODULE_ADDRESS,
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
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, (m: string) => regex.test(m));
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
      await expect(sar.connect(recipient)['unlock(uint256[],uint256)'](indexes, balanceBefore)).to.be.revertedWithCustomError(nativeLbtc, 'ERC20InsufficientBalance');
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
          const bodyDP = buildLockPendingPayload(
            txId,
            vout,
            timestamp,
            amount,
            dstAddress,
            ethers.ZeroAddress,
            pubKey,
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
            BSA_MODULE_ADDRESS,
            sarBytes,
            sarBytes,
            bodyDP
          );
          ({ proof: proofDP } = await signPayload(validators, sigs, payloadDP));

          const bodyDC = buildLockConfirmedPayload(txId, vout);
          const payloadDC = getGMPPayload(
            LEDGER_MAILBOX,
            LEDGER_CHAIN_ID,
            CHAIN_ID,
            nonce++,
            BSA_MODULE_ADDRESS,
            sarBytes,
            sarBytes,
            bodyDC
          );
          const { proof: proofDC } = await signPayload(validators, sigs, payloadDC);

          const sender = signer1;
          const txPending = await mailbox.connect(sender).deliverAndHandle(payloadDP, proofDP);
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
    pubKey: string,
    tweak: string,
    signatures: string,
    unlockAddressScript: string,
    defiAdapterAddress: string = ethers.ZeroAddress
  ): Promise<{
    payloadDP: string;
    payloadDPhash: string;
    proofDP: string;
    payloadDC: string;
    payloadDChash: string;
    proofDC: string;
  }> {
    const bodyDP = buildLockPendingPayload(
      txId,
      vout,
      timestamp,
      amount,
      dstAddress,
      defiAdapterAddress,
      pubKey,
      tweak,
      signatures,
      unlockAddressScript
    );
    let nonce = Number(randomBigInt(8));
    const payloadDP = getGMPPayload(
      LEDGER_MAILBOX,
      LEDGER_CHAIN_ID,
      CHAIN_ID,
      nonce,
      BSA_MODULE_ADDRESS,
      sarBytes,
      encode(['address'], [ethers.ZeroAddress]),
      bodyDP
    );
    const { payloadHash: payloadDPhash, proof: proofDP } = await signPayload(
      [notary1, notary2],
      [true, true],
      payloadDP
    );
    const bodyDC = buildLockConfirmedPayload(txId, vout);
    const payloadDC = getGMPPayload(
      LEDGER_MAILBOX,
      LEDGER_CHAIN_ID,
      CHAIN_ID,
      nonce++,
      BSA_MODULE_ADDRESS,
      sarBytes,
      encode(['address'], [ethers.ZeroAddress]),
      bodyDC
    );
    const { payloadHash: payloadDChash, proof: proofDC } = await signPayload(
      [notary1, notary2],
      [true, true],
      payloadDC
    );

    return {
      payloadDP,
      payloadDPhash,
      proofDP,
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

function buildLockPendingPayload(
  txid: string,
  vout: number,
  timestamp: number,
  amount: number | bigint,
  dstAddress: string,
  defiAdapterAddress: string,
  pubKey: string,
  tweak: string,
  signatures: string,
  unlockAddressScript: string
): string {
  const voutAndTimestamp = (BigInt(vout) << (256n - 32n)) | (BigInt(Math.round(timestamp)) << (256n - 96n));
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint256', 'uint256', 'address', 'address', 'bytes', 'bytes', 'bytes'],
    [txid, voutAndTimestamp, amount, dstAddress, defiAdapterAddress, tweak, signatures, unlockAddressScript]
  );
  return BSA_LOCK_PENDING_SELECTOR + encoded.substring(2);
}

function buildLockConfirmedPayload(txid: string, vout: number): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint32'], [txid, vout]);
  return BSA_LOCK_CONFIRMED_SELECTOR + encoded.substring(2);
}

async function deliverUtxoData(
  mailbox: Mailbox & Addressable,
  txId: string,
  vout: number,
  timestamp: number,
  amount: number,
  dstAddress: string,
  pubKey: string,
  tweak: string,
  signatures: string,
  unlockAddressScript: string,
  sarBytes: string,
  notaries: Signer[],
  sigFlags: boolean[],
  signer: Signer
): Promise<undefined> {
  const bodyDP = buildLockPendingPayload(
    txId,
    vout,
    timestamp,
    amount,
    dstAddress,
    ethers.ZeroAddress,
    pubKey,
    tweak,
    signatures,
    unlockAddressScript
  );
  let nonce = Number(randomBigInt(8));
  const payloadDP = getGMPPayload(
    LEDGER_MAILBOX,
    LEDGER_CHAIN_ID,
    CHAIN_ID,
    nonce,
    BSA_MODULE_ADDRESS,
    sarBytes,
    encode(['address'], [ethers.ZeroAddress]),
    bodyDP
  );
  const { proof: proofDP } = await signPayload(notaries, sigFlags, payloadDP);
  const bodyDC = buildLockConfirmedPayload(txId, vout);
  const payloadDC = getGMPPayload(
    LEDGER_MAILBOX,
    LEDGER_CHAIN_ID,
    CHAIN_ID,
    nonce++,
    BSA_MODULE_ADDRESS,
    sarBytes,
    encode(['address'], [ethers.ZeroAddress]),
    bodyDC
  );
  const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);

  const sender = signer;
  // @ts-ignore
  await mailbox.connect(sender).deliverAndHandle(payloadDP, proofDP);
  await mailbox.connect(sender).deliverAndHandle(payloadDC, proofDC);
}
