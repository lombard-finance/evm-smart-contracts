import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Addressable,
  BOND_DISCARDED_MSG_SELECTOR,
  BSA_BOND_CONFIRMED_SELECTOR,
  BSA_BOND_PENDING_SELECTOR,
  BSA_MODULE_ADDRESS,
  CHAIN_ID,
  deployContract,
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
  Consortium,
  IRebalanceStrategy,
  Mailbox,
  NativeLBTC,
  RatioFeedMock,
  SimpleRebalanceStrategy,
  SmartAccountsRegistry
} from '../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';

const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';

describe('SmartAccountsRegistry', function () {
  let _: Signer,
    owner: Signer,
    treasury: Signer,
    minter: Signer,
    claimer: Signer,
    operator: Signer,
    pauser: Signer,
    reporter: Signer,
    notary1: Signer,
    notary2: Signer,
    signer1: Signer,
    signer2: Signer,
    signer3: Signer,
    owner2: Signer;
  let nativeLbtc: NativeLBTC & Addressable;
  let nativeLbtcBytes: string;
  let snapshot: SnapshotRestorer;
  let snapshotTimestamp: number;
  let consortium: Consortium & Addressable;
  const toNativeCommission = 1000;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let rebalanceStrategy: SimpleRebalanceStrategy & Addressable;
  let sarBytes: string;
  let recipient: HardhatEthersSigner;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
    [
      _,
      owner,
      treasury,
      minter,
      claimer,
      operator,
      pauser,
      reporter,
      notary1,
      notary2,
      signer1,
      signer2,
      signer3,
      owner2
    ] = await getSignersWithPrivateKeys();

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
    nativeLbtcBytes = encode(['address'], [nativeLbtc.address]);

    // Minter
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), minter);
    // Claimer
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.CLAIMER_ROLE(), claimer);
    // Operator
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.OPERATOR_ROLE(), operator);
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

    // RebalanceStrategy
    rebalanceStrategy = await deployContract<IRebalanceStrategy & Addressable>(
      'SimpleRebalanceStrategyLifo',
      [],
      false
    );
    rebalanceStrategy.address = await rebalanceStrategy.getAddress();

    // SmartAccountsRegistry
    sar = await deployContract<SmartAccountsRegistry & Addressable>('SmartAccountsRegistry', [
      owner.address,
      0n,
      mailbox.address,
      nativeLbtc.address,
      LEDGER_CHAIN_ID,
      rebalanceStrategy.address
    ]);
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);

    recipient = await impersonateWithEth(RECIPIENT_ADDRESS);

    snapshot = await takeSnapshot();
    snapshotTimestamp = (await ethers.provider.getBlock('latest'))!.timestamp;

    // Temp
    const selectorStr = 'RoleGranted(bytes32,address,address)';
    const selector = ethers.keccak256(ethers.toUtf8Bytes(selectorStr));
    console.log(`selector for ${selectorStr} is ${selector.substring(0, 10)} (${selector})`);
  });

  describe('Minting', function () {
    before(async function () {});

    describe('Anyone can mint with valid payload', function () {
      it(`processBond()`, async function () {
        await snapshot.restore();
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
        const vout = 0;
        const amount = 12345;
        const dstAddress = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';
        const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
        const tweak =
          '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const signature1 =
          '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff731';
        const signature2 =
          '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff732';
        const signature3 =
          '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff733';
        const signatures = '0x' + signature1.substring(2) + signature2.substring(2) + signature3.substring(2);
        const bodyDP = buildBondPendingPayload(txId, vout, amount, dstAddress, pubKey, tweak, signatures);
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
        const { proof: proofDP } = await signPayload([notary1, notary2], [true, true], payloadDP);
        const bodyDC = buildBondConfirmedPayload(txId, vout);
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
        const { proof: proofDC } = await signPayload([notary1, notary2], [true, true], payloadDC);

        const sender = signer1;
        // @ts-ignore
        const txDP = await sar.connect(sender).processBond(payloadDP, proofDP);
        await expect(txDP).to.emit(sar, 'BondPending').withArgs(dstAddress, txId, vout, amount);
        await expect(txDP).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
        let status = await sar.getUTXOStatus(txId, vout);
        expect(status).to.be.equal(1); // CollateralPending
        const details = await sar.getUTXODetails(txId, vout);
        expect(details.status).to.be.equal(1); // CollateralPending
        expect(details.utxo.txId).to.be.equal(txId);
        expect(details.utxo.vout).to.be.equal(vout);
        expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweak));
        expect(details.utxo.dstAddress).to.be.equal(dstAddress);
        expect(details.utxo.unbondingChallengeResolutionSig).to.be.equal(signature1);
        expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature2);
        expect(details.utxo.operatorUnboundSig).to.be.equal(signature3);

        const twk = await sar.getTweakByKey(details.utxo.tweakKey);
        expect(twk).to.be.equal(tweak);

        const txDC = await sar.connect(sender).processBond(payloadDC, proofDC);
        await expect(txDC).to.emit(nativeLbtc, 'Transfer').withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(txDC).to.changeTokenBalance(nativeLbtc, recipient, amount);
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
        status = await sar.getUTXOStatus(txId, vout);
        expect(status).to.be.equal(2); // CollateralActive
      });
    });

    describe('NativeLBTC are not minted if user rejects mint', function () {
      it(`reject before 1st GMP message`, async function () {
        await snapshot.restore();
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
        const vout = 0;
        const amount = 12345;
        const dstAddress = '0x2a022c1b66b03798d47cfc5527b57009dae33688';
        const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
        const tweak =
          '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const signatures =
          '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';

        const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
        await expect(rTx).to.emit(sar, 'DepositRejected').withArgs(recipient.address, txId, 0);

        const bodyDP = buildBondPendingPayload(txId, vout, amount, dstAddress, pubKey, tweak, signatures);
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
        const { proof: proofDP } = await signPayload([notary1, notary2], [true, true], payloadDP);
        const bodyDC = buildBondConfirmedPayload(txId, vout);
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
        const { proof: proofDC } = await signPayload([notary1, notary2], [true, true], payloadDC);

        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 0], BOND_DISCARDED_MSG_SELECTOR);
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
        const sender = signer1;
        // @ts-ignore
        const txDP = await sar.connect(sender).processBond(payloadDP, proofDP);
        await expect(txDP)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        await expect(sar.connect(sender).processBond(payloadDC, proofDC)).to.be.revertedWithCustomError(
          sar,
          'GmpMessageProcessingError'
        );
      });

      it(`reject before 2nd GMP message`, async function () {
        await snapshot.restore();
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
        const vout = 0;
        const amount = 12345;
        const dstAddress = '0x2a022c1b66b03798d47cfc5527b57009dae33688';
        const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
        const tweakPart2 =
          '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
        const signatures =
          '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';

        const bodyDP = buildBondPendingPayload(txId, vout, amount, dstAddress, pubKey, tweakPart2, signatures);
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
        const { proof: proofDP } = await signPayload([notary1, notary2], [true, true], payloadDP);
        const bodyDC = buildBondConfirmedPayload(txId, vout);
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
        const { proof: proofDC } = await signPayload([notary1, notary2], [true, true], payloadDC);

        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 0], BOND_DISCARDED_MSG_SELECTOR);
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
        const sender = signer1;
        // @ts-ignore
        const txDP = await sar.connect(sender).processBond(payloadDP, proofDP);

        const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
        await expect(rTx).to.emit(sar, 'DepositRejected').withArgs(recipient.address, txId, 0);

        const txDC = await sar.connect(sender).processBond(payloadDC, proofDC);
        await expect(txDC).not.to.emit(nativeLbtc, 'Transfer');
        await expect(txDC).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
        await expect(txDC)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
      });
    });
  });

  describe('Rebalancing', function () {
    const txId1 = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
    const vout1 = 0;
    const amount1 = 12345;
    const txId2 = '0x77a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout2 = 2;
    const amount2 = 22325;
    const txId3 = '0x78a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout3 = 1;
    const amount3 = 32325;
    const txId4 = '0x79a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
    const vout4 = 3;
    const amount4 = 42325;
    const dstAddress = '0x2a022c1b66b03798d47cfc5527b57009dae33688';
    const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
    const tweakPart2 =
      '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const signatures =
      '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';

    describe('Rebalance with LIFO strategy', function () {
      before(async function () {
        await snapshot.restore();

        await deliverUtxoData(
          sar,
          txId1,
          vout1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId2,
          vout2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId2]), vout2, 3], BOND_DISCARDED_MSG_SELECTOR);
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
        const tx = await sar.connect(sender).rebalance(recipient);

        await expect(tx).to.emit(sar, 'SpentOnRebalance').withArgs(recipient, txId2, vout2, amount2);
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status = await sar.getUTXOStatus(txId1, vout1);
        expect(status).to.be.equal(2); // SpentOnRebalance

        const status1 = await sar.getUTXOStatus(txId2, vout2);
        expect(status1).to.be.equal(3); // CollateralActive
      });
    });

    describe('Rebalance with FIFO strategy', function () {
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
          sar,
          txId1,
          vout1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId2,
          vout2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId1]), vout1, 3], BOND_DISCARDED_MSG_SELECTOR);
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
        const tx = await sar.connect(sender).rebalance(recipient);

        await expect(tx).to.emit(sar, 'SpentOnRebalance').withArgs(recipient, txId1, vout1, amount1);
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

        const status = await sar.getUTXOStatus(txId1, vout1);
        expect(status).to.be.equal(3); // SpentOnRebalance

        const status1 = await sar.getUTXOStatus(txId2, vout2);
        expect(status1).to.be.equal(2); // CollateralActive
      });
    });

    describe('Rebalance with "the highest value UTXO first" strategy', function () {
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
          sar,
          txId1,
          vout1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId4,
          vout4,
          amount4,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId2,
          vout2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId3,
          vout3,
          amount3,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId4]), vout4, 3], BOND_DISCARDED_MSG_SELECTOR);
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
        const tx = await sar.connect(sender).rebalance(recipient);

        await expect(tx).to.emit(sar, 'SpentOnRebalance').withArgs(recipient, txId4, vout4, amount4);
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

    describe('Rebalance with "the lowest value UTXO first" strategy', function () {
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
          sar,
          txId2,
          vout2,
          amount2,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId4,
          vout4,
          amount4,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId1,
          vout1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId3,
          vout3,
          amount3,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      it(`reject if rebalancing is not required`, async function () {
        const sender = signer1;
        await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      });

      it(`mark 1 UTXO as spent by rebalancing`, async function () {
        const rBody = getPayloadForAction([encode(['bytes32'], [txId1]), vout1, 3], BOND_DISCARDED_MSG_SELECTOR);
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
        const tx = await sar.connect(sender).rebalance(recipient);

        await expect(tx).to.emit(sar, 'SpentOnRebalance').withArgs(recipient, txId1, vout1, amount1);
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
  });

  describe('Unbonding', function () {
    describe('Unbonding UTXO', function () {
      const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
      const vout = 0;
      const amount = 12345;
      const txId1 = '0x77a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
      const vout1 = 0;
      const amount1 = 12325;
      const dstAddress = '0x2a022c1b66b03798d47cfc5527b57009dae33688';
      const pubKey = '0xb54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b9616';
      const tweakPart2 =
        '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const signatures =
        '0xa60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';

      before(async function () {
        await snapshot.restore();

        await deliverUtxoData(
          sar,
          txId,
          vout,
          amount,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
        await deliverUtxoData(
          sar,
          txId1,
          vout1,
          amount1,
          dstAddress,
          pubKey,
          tweakPart2,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      });

      // it(`reject if rebalancing is not required`, async function () {
      //   const sender = signer1;
      //   await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
      // });

      it(`unbond 1st UTXO: success`, async function () {
        const utxosBefore = await sar.getUTXOsForAccount(RECIPIENT_ADDRESS);
        expect(utxosBefore.length).to.be.equal(2);

        const rBody = getPayloadForAction([encode(['bytes32'], [txId]), vout, 4], BOND_DISCARDED_MSG_SELECTOR);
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

        const tx = await sar.connect(recipient).unbond([0], amount);

        await expect(tx).to.emit(sar, 'Unbonded').withArgs(recipient, txId, vout, amount);
        await expect(tx)
          .to.emit(mailbox, 'MessageSent')
          .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, -amount);

        const status = await sar.getUTXOStatus(txId, vout);
        expect(status).to.be.equal(4); // Unbonded

        const status1 = await sar.getUTXOStatus(txId1, vout1);
        expect(status1).to.be.equal(2); // CollateralActive

        const utxosAfter = await sar.getUTXOsForAccount(RECIPIENT_ADDRESS);
        expect(utxosAfter.length).to.be.equal(1);
      });
    });
  });
});

function buildBondPendingPayload(
  txid: string,
  vout: number,
  amount: number,
  dstAddress: string,
  pubKey: string,
  tweak: string,
  signatures: string
): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint32', 'uint256', 'address', 'bytes', 'bytes'],
    [txid, vout, amount, dstAddress, tweak, signatures]
  );
  return BSA_BOND_PENDING_SELECTOR + encoded.substring(2);
}

function buildBondConfirmedPayload(txid: string, vout: number): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint32'], [txid, vout]);
  return BSA_BOND_CONFIRMED_SELECTOR + encoded.substring(2);
}

async function deliverUtxoData(
  sar: SmartAccountsRegistry & Addressable,
  txId: string,
  vout: number,
  amount: number,
  dstAddress: string,
  pubKey: string,
  tweak: string,
  signatures: string,
  sarBytes: string,
  notaries: Signer[],
  sigFlags: boolean[],
  signer: Signer
): Promise<undefined> {
  const bodyDP = buildBondPendingPayload(txId, vout, amount, dstAddress, pubKey, tweak, signatures);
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
  const { proof: proofDP } = await signPayload(notaries, sigFlags, payloadDP);
  const bodyDC = buildBondConfirmedPayload(txId, vout);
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
  const { proof: proofDC } = await signPayload(notaries, sigFlags, payloadDC);

  const sender = signer;
  // @ts-ignore
  await sar.connect(sender).processBond(payloadDP, proofDP);
  await sar.connect(sender).processBond(payloadDC, proofDC);
}
