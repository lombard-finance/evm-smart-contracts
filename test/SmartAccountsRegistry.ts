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
import { MessageHandleErrorEvent } from '../typechain-types/contracts/gmp/Mailbox';
import { number } from 'bitcoinjs-lib/src/script';
import { anyValue } from '@nomicfoundation/hardhat-chai-matchers/withArgs';
import { bigint, string } from 'hardhat/internal/core/params/argumentTypes';
import { threadId } from 'node:worker_threads';
import { lbtc } from '../typechain-types/contracts';
import { sleep } from '../scripts/helpers';
import {
  OutputObject,
  SpentOnRebalanceEvent
} from '../typechain-types/contracts/bsa/interfaces/ISmartAccountsRegistry.sol/ISmartAccountRegistry';
import { MessageSentEvent } from '../typechain-types/contracts/gmp/IMailbox';

const RECIPIENT_ADDRESS = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';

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
  let consortium: Consortium & Addressable;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let rebalanceStrategy: SimpleRebalanceStrategy & Addressable;
  let sarBytes: string;
  let recipient: HardhatEthersSigner;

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

    // Temp
    const selectorStr = 'RoleGranted(bytes32,address,address)';
    const selector = ethers.keccak256(ethers.toUtf8Bytes(selectorStr));
    console.log(`selector for ${selectorStr} is ${selector.substring(0, 10)} (${selector})`);
  });

  async function prepareDepositMsgs(
    txId: string,
    vout: number,
    amount: number,
    dstAddress: string,
    pubKey: string,
    tweak: string,
    signatures: string
  ): Promise<{
    payloadDP: string;
    proofDP: string;
    payloadDC: string;
    proofDC: string;
  }> {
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

    return {
      payloadDP,
      proofDP,
      payloadDC,
      proofDC
    };
  }

  const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
  const vout = 0;
  const amount = 12345;
  const dstAddress = RECIPIENT_ADDRESS;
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

  /*
notary1 and notary2 must be the 1st signers
 */
  describe('Estimate gas', function () {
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
      // const threshold = i+1
      // console.log(threshold);

      it(`Update number of validators to ${i + 1}`, async () => {
        const validators = signers.slice(0, i);
        const signatures = new Array<boolean>(i).fill(true);

        const newValidators = signers.slice(0, i + 1).map(s => s.publicKey);
        const newWeights = new Array<number>(i + 1).fill(1);
        const payload = getPayloadForAction([i, newValidators, newWeights, threshold, i * 100], NEW_VALSET);
        const { proof } = await signPayload(validators, signatures, payload);

        await consortium.setNextValidatorSet(payload, proof);
        // console.log(await consortium.getValidatorSet(i));
      });

      it('process Bond', async () => {
        const validators = signers.slice(0, i + 1);
        const sigs = new Array<boolean>(i + 1).fill(true, 0, threshold).fill(false, threshold, i + 1);
        // const sigs = new Array<boolean>(i + 1).fill(true);

        let txPendingResults = 0n;
        let txConfirmedResults = 0n;

        let proofDP = '';
        const tries = 100n;
        for (let j = 0n; j < tries; j++) {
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
          ({ proof: proofDP } = await signPayload(validators, sigs, payloadDP));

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
          const { proof: proofDC } = await signPayload(validators, sigs, payloadDC);

          const sender = signer1;
          const txPending = await sar.connect(sender).processBond(payloadDP, proofDP);
          const txConfirmed = await sar.connect(sender).processBond(payloadDC, proofDC);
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

  describe('Minting', function () {
    describe('Anyone can mint with valid payload', function () {
      let payloadDP: string;
      let proofDP: string;
      let payloadDC: string;
      let proofDC: string;

      before(async () => {
        await snapshot.restore();
        ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
          txId,
          vout,
          amount,
          dstAddress,
          pubKey,
          tweak,
          signatures
        ));
      });

      it('getUTXOStatus before bond', async () => {
        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);

        const details = await sar.getUTXODetails(txId, vout);
        expect(details.status).to.be.equal(0n); // Unknown
        expect(details.utxo.txId).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
        expect(details.utxo.vout).to.be.equal(0n);
        expect(details.utxo.tweakKey).to.be.equal('0x0000000000000000000000000000000000000000000000000000000000000000');
        expect(details.utxo.dstAddress).to.be.equal('0x0000000000000000000000000000000000000000');
        expect(details.utxo.unbondingChallengeResolutionSig).to.be.equal('0x');
        expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal('0x');
        expect(details.utxo.operatorUnboundSig).to.be.equal('0x');

        expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal('0x');
      });

      it('processBond() rejects BondConfirmed ahead of BondPending', async function () {
        await expect(sar.connect(signer1).processBond(payloadDC, proofDC)).to.be.revertedWithCustomError(
          sar,
          'GmpMessageProcessingError'
        );
      });

      it('processBond() BondPending', async function () {
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const txDP = await sar.connect(signer1).processBond(payloadDP, proofDP);
        await expect(txDP).to.emit(sar, 'BondPending').withArgs(dstAddress, txId, vout, amount);
        await expect(txDP).not.to.changeTokenBalance(nativeLbtc, recipient, amount);

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending

        const details = await sar.getUTXODetails(txId, vout);
        expect(details.status).to.be.equal(1); // CollateralPending
        expect(details.utxo.txId).to.be.equal(txId);
        expect(details.utxo.vout).to.be.equal(vout);
        expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweak));
        expect(details.utxo.dstAddress).to.be.equal(dstAddress);
        expect(details.utxo.unbondingChallengeResolutionSig).to.be.equal(signature1);
        expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature2);
        expect(details.utxo.operatorUnboundSig).to.be.equal(signature3);

        expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

        //No changes in total supply
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
      });

      it('processBond() rejects repeated BondPending', async function () {
        await expect(sar.connect(signer1).processBond(payloadDP, proofDP)).to.be.revertedWithCustomError(
          sar,
          'GmpMessageProcessingError'
        );
      });

      it('processBond() BondConfirmed', async function () {
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const tx = await sar.connect(signer1).processBond(payloadDC, proofDC);
        await expect(tx).to.emit(nativeLbtc, 'Transfer').withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);

        expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(2); // CollateralActive

        const details = await sar.getUTXODetails(txId, vout);
        expect(details.status).to.be.equal(2); // CollateralPending
        expect(details.utxo.txId).to.be.equal(txId);
        expect(details.utxo.vout).to.be.equal(vout);
        expect(details.utxo.tweakKey).to.be.equal(ethers.keccak256(tweak));
        expect(details.utxo.dstAddress).to.be.equal(dstAddress);
        expect(details.utxo.unbondingChallengeResolutionSig).to.be.equal(signature1);
        expect(details.utxo.rebalanceChallengeResolutionSig).to.be.equal(signature2);
        expect(details.utxo.operatorUnboundSig).to.be.equal(signature3);

        expect(await sar.getTweakByKey(details.utxo.tweakKey)).to.be.equal(tweak);

        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
      });

      it('processBond() rejects repeated BondConfirmed', async function () {
        await expect(sar.connect(signer1).processBond(payloadDC, proofDC)).to.be.revertedWithCustomError(
          sar,
          'GmpMessageProcessingError'
        );
      });

      it('processBond() rejects repeated BondPending when confirmed', async function () {
        await expect(sar.connect(signer1).processBond(payloadDP, proofDP)).to.be.revertedWithCustomError(
          sar,
          'GmpMessageProcessingError'
        );
      });
    });

    describe('Reject native mint', function () {
      describe('Reject is ahead of BondPending', async function () {
        let payloadDP: string;
        let proofDP: string;
        let payloadDC: string;
        let proofDC: string;

        before(async () => {
          await snapshot.restore();
          ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            pubKey,
            tweak,
            signatures
          ));
        });

        it('reject() recipient can reject before BondPending delivered', async function () {
          const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
          await expect(rTx).to.emit(sar, 'DepositRejected').withArgs(recipient.address, txId, 0);
          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);
        });

        it('processBond() BondPending sends back GMP BondDiscarded', async function () {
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

          const txDP = await sar.connect(signer1).processBond(payloadDP, proofDP);
          await expect(txDP)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);
        });

        it('processBond() rejects BondCompleted', async function () {
          await expect(sar.connect(signer1).processBond(payloadDC, proofDC)).to.be.revertedWithCustomError(
            sar,
            'GmpMessageProcessingError'
          );
        });

        //TODO: verify if that is ok
        it('processBond() rejects repeated BondPending when confirmed', async function () {
          const tx = await sar.connect(signer1).processBond(payloadDP, proofDP);
          await expect(tx).to.not.emit(mailbox, 'MessageSent');
          // .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, anyValue);
        });
      });

      describe('Reject between BondPending and BondConfirmed', async function () {
        let payloadDP: string;
        let proofDP: string;
        let payloadDC: string;
        let proofDC: string;

        before(async () => {
          await snapshot.restore();
          ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            pubKey,
            tweak,
            signatures
          ));
        });

        it('processBond() deliver BondPending', async function () {
          await sar.connect(signer1).processBond(payloadDP, proofDP);
          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
        });

        it('reject() by recipient after BondPending delivered', async function () {
          const rTx = await sar.connect(recipient).reject([{ txId, vout: 0 }]);
          await expect(rTx).to.emit(sar, 'DepositRejected').withArgs(recipient.address, txId, 0);
          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1);
        });

        it('processBond() BondConfirmed sends back GMP BondDiscarded', async function () {
          const totalSupplyBefore = await nativeLbtc.totalSupply();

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

          const txDC = await sar.connect(signer1).processBond(payloadDC, proofDC);
          await expect(txDC).not.to.emit(nativeLbtc, 'Transfer');
          await expect(txDC).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
          await expect(txDC)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

          expect(await nativeLbtc.totalSupply()).to.be.eq(totalSupplyBefore);
        });

        //TODO: verify if that is ok
        it('processBond() rejects repeated BondConfirmed', async function () {
          const tx = await sar.connect(signer1).processBond(payloadDC, proofDC);
          await expect(tx).to.not.emit(mailbox, 'MessageSent');
          // .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, anyValue);
        });
      });

      describe('Reject after BondConfirmed', async function () {
        let payloadDP: string;
        let proofDP: string;
        let payloadDC: string;
        let proofDC: string;

        before(async () => {
          await snapshot.restore();
          ({ payloadDP, proofDP, payloadDC, proofDC } = await prepareDepositMsgs(
            txId,
            vout,
            amount,
            dstAddress,
            pubKey,
            tweak,
            signatures
          ));
        });

        it('reject() reverts after bond confirmed', async function () {
          await sar.connect(signer1).processBond(payloadDP, proofDP);
          await sar.connect(signer1).processBond(payloadDC, proofDC);

          await expect(sar.connect(recipient).reject([{ txId, vout: 0 }])).to.be.revertedWithCustomError(
            sar,
            'UTXOAlreadyUsed'
          );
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
            amount,
            dstAddress,
            pubKey,
            tweak,
            signatures
          ));
        });

        it('reject() before BondPending', async function () {
          await sar.connect(signer1).reject([{ txId, vout: 0 }]);

          const tx = await sar.connect(signer1).processBond(payloadDP, proofDP);
          await expect(tx).to.emit(sar, 'BondPending').withArgs(dstAddress, txId, vout, amount);
          await expect(tx).to.not.emit(mailbox, 'MessageSent');

          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(1); // CollateralPending
        });

        it('reject() between BondPending and BondConfirmed', async function () {
          await sar.connect(signer1).processBond(payloadDP, proofDP);

          await sar.connect(signer1).reject([{ txId, vout: 0 }]);

          const tx = await sar.connect(signer1).processBond(payloadDC, proofDC);
          await expect(tx).to.emit(nativeLbtc, 'Transfer').withArgs(ethers.ZeroAddress, recipient, amount);
          await expect(tx).to.not.emit(mailbox, 'MessageSent');
          await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
        });

        it('reject() recipient can reject if other account rejected earlier', async function () {
          await sar.connect(signer1).reject([{ txId, vout: 0 }]);
          await sar.connect(recipient).reject([{ txId, vout: 0 }]);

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

          const txDP = await sar.connect(signer1).processBond(payloadDP, proofDP);
          await expect(txDP)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);

          expect(await sar.getUTXOStatus(txId, vout)).to.be.equal(0);
        });
      });
    });
  });

  describe('Rebalancing with synthetic data', function () {
    const eventsSpent: Array<SpentOnRebalanceEvent.OutputObject> = [];
    const eventsMsgSent: Array<MessageSentEvent.OutputObject> = [];

    let utxos: Array<SpentOnRebalanceEvent.OutputObject>;
    let gmpMsgs: Array<MessageSentEvent.OutputObject>;
    let total: bigint;

    before(async () => {
      await sar.on(sar.getEvent('SpentOnRebalance'), (account, txId, vout, value) => {
        eventsSpent.push({ account, txId, vout, value });
      });
      await mailbox.on(mailbox.getEvent('MessageSent'), (destinationLChainId, msgSender, recipient, payload) => {
        eventsMsgSent.push({ destinationLChainId, msgSender, recipient, payload });
      });
    });

    beforeEach(async () => {
      await snapshot.restore();
      utxos = [];
      gmpMsgs = [];
      total = 0n;
      for (let i = 0; i < 5; i++) {
        const vout = BigInt(i);
        const value = 100_000n * BigInt(i + 1);
        total += value;
        utxos.push({
          txId,
          vout,
          value,
          account: dstAddress
        });

        const body = getPayloadForAction([encode(['bytes32'], [txId]), vout, 3], BOND_DISCARDED_MSG_SELECTOR);
        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          LEDGER_CHAIN_ID,
          5 - i, //LIFO
          encode(['address'], [sar.address]),
          BSA_MODULE_ADDRESS,
          LEDGER_CALLER,
          body
        );
        gmpMsgs.push({
          destinationLChainId: LEDGER_CHAIN_ID,
          msgSender: sar.address,
          recipient: BSA_MODULE_ADDRESS,
          payload
        });

        await deliverUtxoData(
          sar,
          txId,
          i,
          Number(value),
          dstAddress,
          pubKey,
          tweak,
          signatures,
          sarBytes,
          [notary1, notary2],
          [true, true],
          signer1
        );
      }
    });

    afterEach(async () => {
      eventsSpent.length = 0;
      eventsMsgSent.length = 0;
    });

    const args = [
      {
        name: 'debt = 1sat',
        debt: () => 1n,
        rebalancedUtxos: () => utxos.slice(4),
        gmpMsgs: () => gmpMsgs.slice(4)
      },
      {
        name: 'debt = last utxo',
        debt: () => utxos[4].value,
        rebalancedUtxos: () => utxos.slice(4),
        gmpMsgs: () => gmpMsgs.slice(4)
      },
      {
        name: 'debt = last utxo + 1sat',
        debt: () => utxos[4].value + 1n,
        rebalancedUtxos: () => utxos.slice(3),
        gmpMsgs: () => gmpMsgs.slice(3)
      },
      {
        name: 'debt is = Sum(4..1) utxos',
        debt: () => total - utxos[0].value,
        rebalancedUtxos: () => utxos.slice(1),
        gmpMsgs: () => gmpMsgs.slice(1)
      },
      {
        name: 'debt = total - 1sat',
        debt: () => total - 1n,
        rebalancedUtxos: () => utxos,
        gmpMsgs: () => gmpMsgs
      },
      {
        name: 'debt = total',
        debt: () => total,
        rebalancedUtxos: () => utxos,
        gmpMsgs: () => gmpMsgs
      }
    ];

    args.forEach(arg => {
      it(arg.name, async function () {
        const balanceBefore = await nativeLbtc.balanceOf(recipient);
        expect(balanceBefore).to.be.eq(total);

        await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, arg.debt());

        const tx = await sar.connect(signer1).rebalance(recipient);
        await tx.wait();

        await sleep(50); //listener need some time to catch events

        const balanceAfter = await nativeLbtc.balanceOf(recipient);

        const expectedSpentEvents = arg.rebalancedUtxos();
        let expectedBurn = expectedSpentEvents.reduce((acc, u) => acc + u.value, 0n);

        expect(balanceBefore - balanceAfter).to.be.eq(expectedBurn);

        expect(balanceBefore - balanceAfter).to.be.eq(arg.debt());
        expect(eventsSpent).to.have.deep.members(expectedSpentEvents);

        const expectedGmpEvents = arg.gmpMsgs();
        expect(eventsMsgSent).to.have.deep.members(expectedGmpEvents);

        //TODO: more assertions

      });
    });

    it('Rebalance one by one', async () => {
      for (const utxo of utxos.reverse()) {




      }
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
