import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Addressable,
  BITCOIN_CHAIN_ID,
  BSA_MODULE_ADDRESS,
  BTC_STAKING_MODULE_ADDRESS,
  calculateStorageSlot,
  CHAIN_ID,
  DefaultData,
  deployContract,
  encode,
  getFeeTypedMessage,
  getGMPPayload,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  MINT_SELECTOR,
  NEW_VALSET,
  randomBigInt,
  Signer,
  signPayload
} from './helpers';
import { Consortium, Mailbox, NativeLBTC, RatioFeedMock, SmartAccountsRegistry } from '../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';

const DAY = 86400;
const REDEEM_FOR_BTC_MIN_AMOUNT = randomBigInt(4);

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
  let sarBytes: string;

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

    // AssetRouter
    sar = await deployContract<SmartAccountsRegistry & Addressable>('SmartAccountsRegistry', [
      owner.address,
      0n,
      mailbox.address,
      nativeLbtc.address
    ]);
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), sar.address);

    snapshot = await takeSnapshot();
    snapshotTimestamp = (await ethers.provider.getBlock('latest'))!.timestamp;
  });

  describe('Minting', function () {
    before(async function () {
      await snapshot.restore();
    });
    describe('Anyone can mint with valid payload', function () {
      it(`mint()`, async function () {
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const recipient = '0x2A022C1B66b03798d47cFc5527B57009dAE33688';
        const txId = '0x0ebb024ddc402003017a372dd8f9e42f394b6420b2cab45b54d35c6fd0f1b776';
        const amount = 12345;
        const body =
          '0xee0e288c76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e0000000000000000000000000000000000000000000000000000000000000000b54c968d620c7af3ab52442c001a439ecfc1bedfa2dba675fe046b2dc61b96160000000000000000000000002a022c1b66b03798d47cfc5527b57009dae33688000000000000000000000000000000000000000000000000000000000000303900000000000000000000000000000000000000000000000000000000000000c00000000000000000000000000000000000000000000000000000000000000140a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a56561b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff735';
        const payload = getGMPPayload(
          LEDGER_MAILBOX,
          LEDGER_CHAIN_ID,
          CHAIN_ID,
          Number(randomBigInt(8)),
          BSA_MODULE_ADDRESS,
          sarBytes,
          sarBytes,
          body
        );
        const { proof } = await signPayload([notary1, notary2], [true, true], payload);

        const sender = signer1;
        // @ts-ignore
        const tx = await sar.connect(sender).acceptDeposit(payload, proof);
        await expect(tx).to.emit(nativeLbtc, 'Transfer').withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
      });
    });
  });
});
