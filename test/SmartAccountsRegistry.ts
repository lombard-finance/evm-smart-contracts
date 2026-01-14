import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Addressable,
  BSA_BOND_CONFIRMED_SELECTOR,
  BSA_BOND_PENDING_SELECTOR,
  BSA_MODULE_ADDRESS,
  CHAIN_ID,
  deployContract,
  DISCARDED_MSG_SELECTOR,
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
    rebalanceStrategy = await deployContract<SimpleRebalanceStrategy & Addressable>('SimpleRebalanceStrategy', []);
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
  });

  describe('Minting', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    describe('Anyone can mint with valid payload', function () {
      it(`processBond()`, async function () {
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

        const txDC = await sar.connect(sender).processBond(payloadDC, proofDC);
        await expect(txDC).to.emit(nativeLbtc, 'Transfer').withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(txDC).to.changeTokenBalance(nativeLbtc, recipient, amount);
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
      });
    });

    // describe('NativeLBTC are not minted if user rejects mint', function () {
    //   it(`mint()`, async function () {
    //     const totalSupplyBefore = await nativeLbtc.totalSupply();

    //     const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
    //     const amount = 12345;

    //     const rTx = await sar.connect(recipient).reject([{ value: amount, txId, vout: 0 }]);
    //     await expect(rTx).to.emit(sar, 'DepositRejected').withArgs(recipient.address, txId, 0, amount);

    //     const body =
    //       '0xee0e288c76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e0000000000000000000000000000000000000000000000000000000000000000b54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b96160000000000000000000000002a022c1b66b03798d47cfc5527b57009dae33688000000000000000000000000000000000000000000000000000000000000303900000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000140a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';

    //     const rBody = getPayloadForAction(
    //       [encode(['bytes32'], [txId]), 0, encode(['address'], [RECIPIENT_ADDRESS]), 0],
    //       DISCARDED_MSG_SELECTOR
    //     );

    //     const payload = getGMPPayload(
    //       LEDGER_MAILBOX,
    //       LEDGER_CHAIN_ID,
    //       CHAIN_ID,
    //       Number(randomBigInt(8)),
    //       BSA_MODULE_ADDRESS,
    //       sarBytes,
    //       sarBytes,
    //       body
    //     );
    //     const rPayload = getGMPPayload(
    //       encode(['address'], [mailbox.address]),
    //       CHAIN_ID,
    //       LEDGER_CHAIN_ID,
    //       1,
    //       encode(['address'], [sar.address]),
    //       BSA_MODULE_ADDRESS,
    //       LEDGER_CALLER,
    //       rBody
    //     );
    //     const { proof } = await signPayload([notary1, notary2], [true, true], payload);

    //     const sender = signer1;
    //     // @ts-ignore
    //     const tx = await sar.connect(sender).acceptBond(payload, proof);
    //     await expect(tx).not.to.emit(nativeLbtc, 'Transfer');
    //     await expect(tx).not.to.changeTokenBalance(nativeLbtc, recipient, amount);
    //     await expect(tx)
    //       .to.emit(mailbox, 'MessageSent')
    //       .withArgs(LEDGER_CHAIN_ID, sar.address, BSA_MODULE_ADDRESS, rPayload);
    //     const totalSupplyAfter = await nativeLbtc.totalSupply();
    //     expect(totalSupplyAfter).to.be.eq(totalSupplyBefore);
    //   });
    // });
  });

  // describe('Rebalancing', function () {
  //   describe('Rebalance in case Morpho balance is less than expected', function () {
  //     const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; //TxId in reversted byte order
  //     const vout = 0;
  //     const amount = 12345;
  //     const txId1 = '0x77a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a'; //TxId in reversted byte order
  //     const vout1 = 0;
  //     const amount1 = 12325;

  //     before(async function () {
  //       await snapshot.restore();
  //       const body =
  //         '0xee0e288c76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e0000000000000000000000000000000000000000000000000000000000000000b54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b96160000000000000000000000002a022c1b66b03798d47cfc5527b57009dae33688000000000000000000000000000000000000000000000000000000000000303900000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000140a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';
  //       const payload = getGMPPayload(
  //         LEDGER_MAILBOX,
  //         LEDGER_CHAIN_ID,
  //         CHAIN_ID,
  //         Number(randomBigInt(8)),
  //         BSA_MODULE_ADDRESS,
  //         sarBytes,
  //         sarBytes,
  //         body
  //       );
  //       const { proof } = await signPayload([notary1, notary2], [true, true], payload);

  //       const sender = signer1;
  //       // @ts-ignore
  //       await sar.connect(sender).acceptBond(payload, proof);
  //       const body1 =
  //         '0xee0e288c77a7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0a0000000000000000000000000000000000000000000000000000000000000000b54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b96160000000000000000000000002a022c1b66b03798d47cfc5527b57009dae33688000000000000000000000000000000000000000000000000000000000000302500000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000140a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';
  //       const payload1 = getGMPPayload(
  //         LEDGER_MAILBOX,
  //         LEDGER_CHAIN_ID,
  //         CHAIN_ID,
  //         Number(randomBigInt(8)),
  //         BSA_MODULE_ADDRESS,
  //         sarBytes,
  //         sarBytes,
  //         body1
  //       );
  //       const { proof: proof1 } = await signPayload([notary1, notary2], [true, true], payload1);

  //       // @ts-ignore
  //       await sar.connect(sender).acceptBond(payload1, proof1);
  //     });

  //     it(`reject if rebalancing is not required`, async function () {
  //       const sender = signer1;
  //       await expect(sar.connect(sender).rebalance(recipient)).to.be.revertedWithCustomError(sar, 'NoImbalance');
  //     });

  //     it(`mark 1 UTXO as spent by rebalancing`, async function () {
  //       await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient, 1n);

  //       const sender = signer1;
  //       const tx = await sar.connect(sender).rebalance(recipient);

  //       await expect(tx).to.emit(sar, 'SpentOnRebalance').withArgs(recipient, txId, vout, amount);

  //       const status = await sar.getUTXOStatus(txId, vout);
  //       expect(status).to.be.equal(2); // SpentOnRebalance

  //       const status1 = await sar.getUTXOStatus(txId1, vout1);
  //       expect(status1).to.be.equal(1); // CollateralActive
  //     });
  //   });
  // });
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
  tweak =
    ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes32'], [dstAddress, pubKey]) + tweak.replace('0x', '');
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint32', 'uint256', 'bytes', 'bytes'],
    [txid, vout, amount, tweak, signatures]
  );
  return BSA_BOND_PENDING_SELECTOR + encoded.substring(2);
}

function buildBondConfirmedPayload(txid: string, vout: number): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(['bytes32', 'uint32'], [txid, vout]);
  return BSA_BOND_CONFIRMED_SELECTOR + encoded.substring(2);
}
