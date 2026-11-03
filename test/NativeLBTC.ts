import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { SnapshotRestorer, takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  calculateStorageSlot,
  BITCOIN_CHAIN_ID,
  BITCOIN_NATIVE_COIN,
  CHAIN_ID,
  DefaultData,
  deployContract,
  DEPOSIT_BTC_ACTION_V0,
  DEPOSIT_BTC_ACTION_V1,
  e18,
  encode,
  FEE_APPROVAL_ACTION,
  generatePermitSignature,
  getFeeTypedMessage,
  getGMPPayload,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  LEDGER_CALLER,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  NEW_VALSET,
  randomBigInt,
  rawSign,
  REDEEM_FROM_NATIVE_TOKEN_SELECTOR,
  signDepositBtcV0Payload,
  signDepositBtcV1Payload,
  Signer,
  UNLIMITED_MINTER_CONFIG
} from './helpers';
import {
  AssetRouter,
  BasculeV3,
  Consortium,
  Mailbox,
  NativeLBTC,
  RatioFeedMock,
  RateLimitsV2,
  RateLimitsV2__factory
} from '../typechain-types';

const DAY = 86400;
const REDEEM_FOR_BTC_MIN_AMOUNT = randomBigInt(4);
const DEFAULT_ADMIN_ROLE = ethers.ZeroHash;

describe('NativeLBTC', function () {
  let _: Signer,
    owner: Signer,
    treasury: Signer,
    minter: Signer,
    claimer: Signer,
    operator: Signer,
    pauser: Signer,
    pauserMintBurn: Signer,
    reporter: Signer,
    notary1: Signer,
    notary2: Signer,
    signer1: Signer,
    signer2: Signer,
    signer3: Signer,
    trustedSigner: Signer;
  let nativeLbtc: NativeLBTC & Addressable;
  let nativeLbtcBytes: string;
  let bascule: BasculeV3;
  let snapshot: SnapshotRestorer;
  let snapshotTimestamp: number;
  let consortium: Consortium & Addressable;
  const toNativeCommission = 1000;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let assetRouter: AssetRouter & Addressable;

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
      pauserMintBurn,
      reporter,
      notary1,
      notary2,
      signer1,
      signer2,
      signer3,
      trustedSigner
    ] = await getSignersWithPrivateKeys();

    consortium = await deployContract<Consortium & Addressable>('Consortium', [owner.address], true, true);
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
        'Lombard Liquid Bitcoin',
        'XLBTC',
        owner.address,
        0n //owner delay
      ],
      true,
      true
    );
    nativeLbtc.address = await nativeLbtc.getAddress();
    nativeLbtcBytes = encode(['address'], [nativeLbtc.address]);

    // Roles
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MANAGER_ROLE(), owner);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), minter);
    await nativeLbtc.connect(owner).setMinterLimit(minter.address, UNLIMITED_MINTER_CONFIG);
    await nativeLbtc.connect(owner).setMinterLimit(nativeLbtc.address, UNLIMITED_MINTER_CONFIG);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.CLAIMER_ROLE(), claimer);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.PAUSER_ROLE(), pauser);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINT_BURN_PAUSER_ROLE(), pauserMintBurn.address);

    bascule = await deployContract<BasculeV3>(
      'BasculeV3',
      [owner.address, pauser.address, reporter.address, nativeLbtc.address, 100, trustedSigner.address],
      false
    );

    // Mailbox
    mailbox = await deployContract<Mailbox & Addressable>(
      'Mailbox',
      [owner.address, consortium.address, 0n, 0n],
      true,
      true
    );
    mailbox.address = await mailbox.getAddress();
    await mailbox.connect(owner).grantRole(await mailbox.TREASURER_ROLE(), treasury);
    await mailbox.connect(owner).grantRole(await mailbox.PAUSER_ROLE(), pauser);
    await mailbox.connect(owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);

    // Ratio feed
    ratioFeed = (await ethers.deployContract('RatioFeedMock', [])) as RatioFeedMock & Addressable;
    ratioFeed.address = await ratioFeed.getAddress();

    // AssetRouter
    assetRouter = await deployContract<AssetRouter & Addressable>(
      'AssetRouter',
      [owner.address, 0n, LEDGER_CHAIN_ID, BITCOIN_CHAIN_ID, mailbox.address, ethers.ZeroAddress],
      true,
      true
    );
    await assetRouter.connect(owner).changeOracle(nativeLbtc.address, ratioFeed.address);
    await assetRouter.connect(owner).changeToNativeCommission(nativeLbtc.address, toNativeCommission);
    assetRouter.address = await assetRouter.getAddress();
    await assetRouter.connect(owner).grantRole(await assetRouter.OPERATOR_ROLE(), operator);
    await assetRouter.connect(owner).grantRole(await assetRouter.CLAIMER_ROLE(), nativeLbtc.address);
    await mailbox.connect(owner).setSenderConfig(assetRouter.address, 500, true);
    await nativeLbtc.connect(owner).changeAssetRouter(assetRouter.address);
    await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), assetRouter.address);
    await nativeLbtc.connect(owner).setMinterLimit(assetRouter.address, UNLIMITED_MINTER_CONFIG);

    await assetRouter
      .connect(owner)
      ['changeRedeemForBtcMinAmount(address,uint256)'](nativeLbtc.address, REDEEM_FOR_BTC_MIN_AMOUNT);

    snapshot = await takeSnapshot();
    snapshotTimestamp = (await ethers.provider.getBlock('latest'))!.timestamp;
  });

  async function defaultData(
    recipient: Signer = signer1,
    amount: bigint = randomBigInt(8),
    feeApprove: bigint = 1n,
    cutV: boolean = false
  ): Promise<DefaultData> {
    const { payload, payloadHash, proof } = await signDepositBtcV1Payload(
      [notary1, notary2],
      [true, true],
      CHAIN_ID,
      recipient.address,
      amount,
      encode(['uint256'], [randomBigInt(8)]), //txId
      nativeLbtc.address
    );
    const feeApprovalPayload = getPayloadForAction([feeApprove, snapshotTimestamp + DAY], 'feeApproval');
    const userSignature = await getFeeTypedMessage(recipient, nativeLbtc, feeApprove, snapshotTimestamp + DAY);
    const depositId = ethers.keccak256('0x' + payload.slice(10));
    let cubistProof = rawSign(trustedSigner, depositId);
    if (cutV) {
      cubistProof = cubistProof.slice(0, 130); // remove V from each sig to follow real consortium
    }
    return {
      payload,
      payloadHash,
      proof,
      amount,
      tokenRecipient: recipient,
      feeApprovalPayload,
      userSignature,
      depositId,
      cubistProof
    } as unknown as DefaultData;
  }

  describe('ERC-7201 namespaced storage', function () {
    before(async function () {
      await snapshot.restore();
    });

    it('lombardfinance.storage.BaseLBTC: mintBurnPaused word', async function () {
      const slot = calculateStorageSlot('lombardfinance.storage.BaseLBTC');
      expect(slot).to.equal(ethers.toBigInt('0xb916f9bd559884fff7955a8f87abe9b4ee4ee4202b8eb445cd8f820d3ee19000'));
      const word = await ethers.provider.getStorage(nativeLbtc.address, slot);
      const paused = await nativeLbtc.mintBurnPaused();
      expect(word).to.equal(encode(['uint256'], [paused ? 1n : 0n]));
    });

    it('lombardfinance.storage.NativeLBTC: consortium word (slot 0)', async function () {
      const slot = calculateStorageSlot('lombardfinance.storage.NativeLBTC');
      expect(slot).to.equal(ethers.toBigInt('0xb773c428c0cecc1b857b133b10e11481edd580cedc90e62754fff20b7c0d6000'));
      const word = await ethers.provider.getStorage(nativeLbtc.address, slot);
      expect(word).to.equal(encode(['uint256'], [BigInt(await nativeLbtc.consortium())]));
    });
  });

  describe('Setters and getters', function () {
    describe('View functions', function () {
      before(async function () {
        await snapshot.restore();
      });

      it('owner()', async function () {
        expect(await nativeLbtc.owner()).to.equal(owner.address);
      });

      it('treasury()', async function () {
        expect(await nativeLbtc.getTreasury()).to.equal(treasury.address);
      });

      it('consortium()', async function () {
        expect(await nativeLbtc.consortium()).to.equal(await consortium.getAddress());
      });

      it('decimals()', async function () {
        expect(await nativeLbtc.decimals()).to.equal(8n);
      });

      it('Bascule() is not set by default', async function () {
        expect(await nativeLbtc.Bascule()).to.be.equal(ethers.ZeroAddress);
      });

      it('isNative() true', async function () {
        expect(await nativeLbtc.isNative()).to.be.true;
      });
    });

    describe('Pause', function () {
      describe('Pause all balance changes', function () {
        beforeEach(async function () {
          await snapshot.restore();
        });

        it('BTCb is not paused by default', async function () {
          expect(await nativeLbtc.paused()).to.be.false;
        });

        it('grant PAUSER_ROLE: admin can assign', async function () {
          const newPauser = ethers.Wallet.createRandom().address;
          const pauserRole = await nativeLbtc.PAUSER_ROLE();
          await expect(nativeLbtc.connect(owner).grantRole(pauserRole, newPauser))
            .to.emit(nativeLbtc, 'RoleGranted')
            .withArgs(pauserRole, newPauser, owner.address);

          expect(await nativeLbtc.hasRole(pauserRole, newPauser)).to.be.true;
          expect(await nativeLbtc.hasRole(pauserRole, pauser)).to.be.true;
        });

        it('pauseTransfers() pauser can pause transfers', async function () {
          await expect(nativeLbtc.connect(pauser).pauseTransfers())
            .to.emit(nativeLbtc, 'Paused')
            .withArgs(pauser.address);
          expect(await nativeLbtc.paused()).to.be.true;
        });

        it('pauseTransfers() reverts when called by not a pauser', async function () {
          const pauserRole = await nativeLbtc.PAUSER_ROLE();
          await expect(nativeLbtc.connect(owner).pauseTransfers())
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(owner.address, pauserRole);
        });

        it('unpauseTransfers() manager turns off enforced pause', async function () {
          // the same role that clears the mint/burn pause; admin rights are not needed
          const managerRole = await nativeLbtc.MANAGER_ROLE();
          await nativeLbtc.connect(owner).grantRole(managerRole, signer1);
          await nativeLbtc.connect(pauser).pauseTransfers();
          expect(await nativeLbtc.paused()).to.be.true;

          await expect(nativeLbtc.connect(signer1).unpauseTransfers())
            .to.emit(nativeLbtc, 'Unpaused')
            .withArgs(signer1.address);
          expect(await nativeLbtc.paused()).to.be.false;
          await nativeLbtc.connect(owner).revokeRole(managerRole, signer1);
        });

        it('unpauseTransfers() reverts when called by not a manager', async function () {
          const managerRole = await nativeLbtc.MANAGER_ROLE();
          await nativeLbtc.connect(pauser).pauseTransfers();
          expect(await nativeLbtc.paused()).to.be.true;

          // neither the pauser nor an admin without the manager role may clear it
          await nativeLbtc.connect(owner).revokeRole(managerRole, owner);
          for (const caller of [pauser, owner]) {
            await expect(nativeLbtc.connect(caller).unpauseTransfers())
              .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
              .withArgs(caller.address, managerRole);
          }
          await nativeLbtc.connect(owner).grantRole(managerRole, owner);
        });
      });

      describe('Pause mint and burn', function () {
        before(async function () {
          await snapshot.restore();

          await assetRouter
            .connect(owner)
            .setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
          await nativeLbtc.connect(minter).mint(signer1, 10n ** 8n);
        });

        it('mintBurnPaused is false by default', async function () {
          expect(await nativeLbtc.mintBurnPaused()).to.be.false;
        });

        it('grant MINT_BURN_PAUSER_ROLE: admin can assign', async function () {
          const newPauser = ethers.Wallet.createRandom().address;
          const role = await nativeLbtc.MINT_BURN_PAUSER_ROLE();
          await expect(nativeLbtc.connect(owner).grantRole(role, newPauser))
            .to.emit(nativeLbtc, 'RoleGranted')
            .withArgs(role, newPauser, owner.address);

          expect(await nativeLbtc.hasRole(role, newPauser)).to.be.true;
          expect(await nativeLbtc.hasRole(role, pauserMintBurn)).to.be.true;
        });

        it('pauseMintBurn() reverts without MINT_BURN_PAUSER_ROLE', async function () {
          await expect(nativeLbtc.connect(pauser).pauseMintBurn())
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(pauser.address, await nativeLbtc.MINT_BURN_PAUSER_ROLE());
        });

        it('pauseMintBurn() MINT_BURN_PAUSER_ROLE can pause minting and burning', async function () {
          await expect(nativeLbtc.connect(pauserMintBurn).pauseMintBurn())
            .to.emit(nativeLbtc, 'MintBurnPauseChanged')
            .withArgs(true);
          expect(await nativeLbtc.mintBurnPaused()).to.be.true;
        });

        it('batchMint(addresses,amounts) reverted', async () => {
          const amount = randomBigInt(6);
          await expect(nativeLbtc.connect(minter).batchMint([signer1], [amount])).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('batchMintV1(payloads,proofs) reverted', async () => {
          const amount = randomBigInt(6);
          const { payload, proof } = await defaultData(signer1, amount);
          await expect(nativeLbtc.connect(minter).batchMintV1([payload], [proof])).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('batchMintV1WithFee() reverted', async () => {
          const amount = randomBigInt(6);
          const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer1, amount);
          await expect(
            //@ts-ignore
            nativeLbtc.connect(claimer).batchMintV1WithFee([payload], [proof], [feeApprovalPayload], [userSignature])
          ).to.revertedWithCustomError(nativeLbtc, 'MintBurnPaused');
        });

        it('burn() yourself reverted', async () => {
          const amount = randomBigInt(6);
          await expect(nativeLbtc.connect(signer1)['burn(uint256)'](amount)).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('burn() by minter reverted', async () => {
          const amount = randomBigInt(6);
          await expect(nativeLbtc.connect(minter)['burn(address,uint256)'](signer1, amount)).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('mint() by minter reverted', async () => {
          const amount = randomBigInt(6);
          await expect(nativeLbtc.connect(minter).mint(signer1, amount)).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('mintV1() from payload reverted', async () => {
          const amount = randomBigInt(6);
          const { payload, proof } = await defaultData(signer1, amount);
          await expect(nativeLbtc.connect(minter).mintV1(payload, proof)).to.revertedWithCustomError(
            nativeLbtc,
            'MintBurnPaused'
          );
        });

        it('mintV1WithFee() reverted', async () => {
          const amount = randomBigInt(6);
          const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer2, amount, 100n);

          await expect(
            //@ts-ignore
            nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature)
          ).to.revertedWithCustomError(nativeLbtc, 'MintBurnPaused');
        });

        it('redeemForBtc() reverted', async () => {
          const amount = randomBigInt(6);
          await expect(
            nativeLbtc.connect(signer1).redeemForBtc('0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03', amount)
          ).to.revertedWithCustomError(nativeLbtc, 'MintBurnPaused');
        });

        it('transfer() holders can transfer', async () => {
          const amount = randomBigInt(6);
          // prettier-ignore
          await expect(nativeLbtc.connect(signer1).transfer(signer2.address, amount))
            .to.changeTokenBalances(nativeLbtc, [signer1, signer2], [-amount, amount]);
        });

        it('unpauseMintBurn() reverts when called by not MANAGER_ROLE', async function () {
          await expect(nativeLbtc.connect(pauserMintBurn).unpauseMintBurn())
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(pauserMintBurn.address, await nativeLbtc.MANAGER_ROLE());
        });

        it('unpauseMintBurn() MANAGER_ROLE can unpause', async function () {
          await expect(nativeLbtc.connect(owner).unpauseMintBurn())
            .to.emit(nativeLbtc, 'MintBurnPauseChanged')
            .withArgs(false);
          expect(await nativeLbtc.mintBurnPaused()).to.be.false;

          const amount = randomBigInt(6);
          // prettier-ignore
          await expect(nativeLbtc.connect(minter).mint(signer1, amount))
            .to.changeTokenBalance(nativeLbtc, signer1, amount);
        });
      });
    });

    describe('Minter mint limits', function () {
      const mintLimit = 1_000_000n;
      const mintWindow = BigInt(DAY);
      const mintConfig = { limit: mintLimit, window: mintWindow };

      async function minterLimit(minterAddr: string) {
        const [limit, window, amountInFlight, remaining] = await nativeLbtc.getMinterLimit(minterAddr);
        return { limit, window, amountInFlight, remaining };
      }

      beforeEach(async function () {
        await snapshot.restore();
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, mintConfig);
      });

      it('getMinterLimit()', async function () {
        const state = await minterLimit(minter.address);
        expect(state.limit).to.equal(mintLimit);
        expect(state.window).to.equal(mintWindow);
        expect(state.amountInFlight).to.equal(0n);
        expect(state.remaining).to.equal(mintLimit);
      });

      it('mint() increments amountInFlight and enforces limit', async function () {
        const amount = 400_000n;
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        const state = await minterLimit(minter.address);
        expect(state.amountInFlight).to.equal(amount);
        expect(state.remaining).to.equal(mintLimit - amount);
      });

      it('mint() reverts when limit exceeded', async function () {
        await expect(nativeLbtc.connect(minter).mint(signer1.address, mintLimit + 1n)).to.be.reverted;
      });

      it('batchMint() counts total minted amount against limit', async function () {
        const first = mintLimit / 2n;
        const second = mintLimit - first;
        await nativeLbtc.connect(minter).batchMint([signer1.address, signer2.address], [first, second]);
        const state = await minterLimit(minter.address);
        expect(state.amountInFlight).to.equal(mintLimit);
        expect(state.remaining).to.equal(0n);
      });

      it('mintV1() is limited by contract cap, not minter caps', async function () {
        const amount = randomBigInt(6);
        const { payload, proof } = await defaultData(signer3, amount);
        await nativeLbtc.connect(minter).mint(signer1.address, mintLimit);
        await expect(nativeLbtc.connect(minter).mint.staticCall(signer1.address, mintLimit)).to.be.reverted;
        await expect(nativeLbtc.mintV1(payload, proof)).to.changeTokenBalance(nativeLbtc, signer3, amount);
      });

      it('setMinterLimit() enforces a lower limit immediately', async function () {
        await nativeLbtc.connect(minter).mint(signer1.address, mintLimit);
        const newLimit = 1n;
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: newLimit, window: mintWindow });
        const state = await minterLimit(minter.address);
        expect(state.limit).to.equal(newLimit);
        expect(state.amountInFlight).to.equal(newLimit);
        expect(state.remaining).to.equal(0n);
        await expect(nativeLbtc.connect(minter).mint(signer1.address, 1n)).to.be.reverted;
      });

      it('setMinterLimit() emits event and raises cap', async function () {
        const newLimit = mintLimit * 2n;
        await expect(nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: newLimit, window: mintWindow }))
          .to.emit(nativeLbtc, 'MinterLimitSet')
          .withArgs(minter.address, newLimit, mintWindow);
        expect((await minterLimit(minter.address)).limit).to.equal(newLimit);
      });

      it('mint() reverts when minter limit is not configured', async function () {
        await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), signer2.address);
        await expect(nativeLbtc.connect(signer2).mint(signer1.address, 1n)).to.be.reverted;
      });

      it('getMinterLimit() returns zeros when unset', async function () {
        await nativeLbtc.connect(owner).grantRole(await nativeLbtc.MINTER_ROLE(), signer3.address);
        const [limit, window, amountInFlight, remaining] = await nativeLbtc.getMinterLimit(signer3.address);
        expect(limit).to.equal(0n);
        expect(window).to.equal(0n);
        expect(amountInFlight).to.equal(0n);
        expect(remaining).to.equal(0n);
      });

      it('setMinterLimit() clears record when limit is 0', async function () {
        await expect(nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: 0n, window: mintWindow }))
          .to.emit(nativeLbtc, 'MinterLimitSet')
          .withArgs(minter.address, 0n, 0n);
        const state = await minterLimit(minter.address);
        expect(state.limit).to.equal(0n);
        expect(state.window).to.equal(0n);
        expect(state.amountInFlight).to.equal(0n);
        expect(state.remaining).to.equal(0n);
        await expect(nativeLbtc.connect(minter).mint(signer1.address, 1n)).to.be.reverted;
      });

      it('max limit with window 1 allows large mints', async function () {
        const maxLimit = (1n << 96n) - 1n;
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: maxLimit, window: 1n });
        const amount = randomBigInt(8);
        // prettier-ignore
        await expect(nativeLbtc.connect(minter).mint(signer1.address, amount))
          .to.changeTokenBalance(nativeLbtc, signer1, amount);
      });

      it('setMinterLimit() reverts for non-manager', async function () {
        await expect(nativeLbtc.connect(signer1).setMinterLimit(minter.address, mintConfig))
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await nativeLbtc.MANAGER_ROLE());
      });
    });

    describe('Toggle withdrawals', function () {
      before(async function () {
        await snapshot.restore();
        await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        await nativeLbtc.connect(owner).toggleRedeemsForBtc();
      });

      it('toggleRedeemsForBtc() owner can enable', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).toggleRedeemsForBtc())
          .to.emit(assetRouter, 'AssetRouter_RedeemEnabled')
          .withArgs(nativeLbtc.address, true);
        expect(await nativeLbtc.isRedeemsEnabled()).to.be.true;
      });

      it('toggleRedeemsForBtc() owner can disable', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).toggleRedeemsForBtc())
          .to.emit(assetRouter, 'AssetRouter_RedeemEnabled')
          .withArgs(nativeLbtc.address, false);
        expect(await nativeLbtc.isRedeemsEnabled()).to.be.false;
      });

      it('toggleRedeemsForBtc() reverts when called by not an owner', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).toggleRedeemsForBtc())
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
      });
    });

    describe('Roles management', function () {
      let newRole: Signer;

      before(async function () {
        await snapshot.restore();
        newRole = signer1;
      });

      const roles = [
        {
          name: 'Claimer',
          role: async () => await nativeLbtc.CLAIMER_ROLE(),
          defaultAccount: () => claimer
        },
        {
          name: 'Minter',
          role: async () => await nativeLbtc.MINTER_ROLE(),
          defaultAccount: () => minter
        }
        //TODO: move to negative cases
        // {
        //   name: 'Default admin',
        //   role: async () => await nativeLbtc.DEFAULT_ADMIN_ROLE(),
        //   defaultAccount: () => owner,
        // },
      ];

      roles.forEach(function (role) {
        it(`${role.name}: hasRole is false by default`, async function () {
          expect(await nativeLbtc.hasRole(await role.role(), newRole.address)).to.be.false;
        });

        it(`${role.name}: grantRole() owner can assign new ${role.name}`, async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(owner).grantRole(await role.role(), newRole.address))
            .to.emit(nativeLbtc, 'RoleGranted')
            .withArgs(await role.role(), newRole.address, owner.address);
          expect(await nativeLbtc.hasRole(await role.role(), newRole.address)).to.be.true;
        });

        it(`${role.name}: there could be more than one ${role.name}`, async function () {
          expect(await nativeLbtc.hasRole(await role.role(), role.defaultAccount())).to.be.true;
        });

        it(`${role.name}: revokeRole() owner can revoke role`, async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(owner).revokeRole(await role.role(), newRole.address))
            .to.emit(nativeLbtc, 'RoleRevoked')
            .withArgs(await role.role(), newRole.address, owner.address);
          expect(await nativeLbtc.hasRole(await role.role(), newRole.address)).to.be.false;
        });

        it(`${role.name} other accounts not affected`, async function () {
          expect(await nativeLbtc.hasRole(await role.role(), role.defaultAccount())).to.be.true;
        });
      });

      it('grantRole() reverts when called by not an owner', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).grantRole(await nativeLbtc.CLAIMER_ROLE(), signer1))
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
      });

      it('revokeRole() reverts when called by not an owner', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).revokeRole(await nativeLbtc.CLAIMER_ROLE(), claimer))
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
      });

      const values = [
        {
          name: 'AssetRouter',
          setter: 'changeAssetRouter',
          getter: 'getAssetRouter',
          event: 'AssetRouterChanged',
          defaultAccount: () => assetRouter.address,
          canBeZero: true
        },
        {
          name: 'Bascule',
          setter: 'changeBascule',
          getter: 'Bascule',
          event: 'BasculeChanged',
          defaultAccount: () => ethers.ZeroAddress,
          canBeZero: true
        },
        {
          name: 'Consortium',
          setter: 'changeConsortium',
          getter: 'consortium',
          event: 'ConsortiumChanged',
          defaultAccount: () => consortium.address
        },
        {
          name: 'Treasury',
          setter: 'changeTreasuryAddress',
          getter: 'getTreasury',
          event: 'TreasuryAddressChanged',
          defaultAccount: () => treasury.address
        }
      ];
      values.forEach(function (role) {
        it(`${role.setter}() owner can set ${role.name}`, async function () {
          // @ts-ignore
          // prettier-ignore
          await expect(nativeLbtc.connect(owner)[role.setter](newRole))
            .to.emit(nativeLbtc, role.event)
            .withArgs(role.defaultAccount(), newRole.address);
        });

        it(`${role.getter}() returns new ${role.name}`, async function () {
          // @ts-ignore
          expect(await nativeLbtc[role.getter]()).to.be.equal(newRole);
        });

        it(`${role.setter}() reverts when called by not an owner`, async function () {
          // @ts-ignore
          // prettier-ignore
          await expect(nativeLbtc.connect(newRole)[role.setter](ethers.Wallet.createRandom().address))
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
        });

        if (!role.canBeZero) {
          it(`${role.setter}() reverts when set to 0 address`, async function () {
            // @ts-ignore
            // prettier-ignore
            await expect(nativeLbtc.connect(owner)[role.setter](ethers.ZeroAddress))
              .to.revertedWithCustomError(nativeLbtc, 'ZeroAddress');
          });
        }
      });
    });

    describe('Name and symbol', function () {
      before(async function () {
        await snapshot.restore();
      });

      it('Default name', async function () {
        expect(await nativeLbtc.name()).to.be.eq('Lombard Liquid Bitcoin');
      });

      it('Default symbol', async function () {
        expect(await nativeLbtc.symbol()).to.be.eq('XLBTC');
      });

      it('changeNameAndSymbol() owner can rename token', async function () {
        const newName = 'NewName';
        const newSymbol = 'NewSymbol';
        const tx = await nativeLbtc.connect(owner).changeNameAndSymbol(newName, newSymbol);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'NameAndSymbolChanged')
          .withArgs(newName, newSymbol);

        expect(await nativeLbtc.name()).to.be.eq(newName);
        expect(await nativeLbtc.symbol()).to.be.eq(newSymbol);
      });

      it('changeNameAndSymbol() updates domain separator', async function () {
        const name = await nativeLbtc.name();
        const symbol = await nativeLbtc.symbol();
        const newName = name + ' V1';
        const newSymbol = symbol + 'v1';
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).changeNameAndSymbol(newName, newSymbol))
          .to.emit(nativeLbtc, 'NameAndSymbolChanged')
          .withArgs(newName, newSymbol);
        expect(await nativeLbtc.name()).to.equal(newName);
        expect(await nativeLbtc.symbol()).to.equal(newSymbol);
        const domain = await nativeLbtc.eip712Domain();
        expect(domain.name).to.equal(newName);
        const typeHash = ethers.keccak256(
          ethers.toUtf8Bytes('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')
        );
        const chainId = (await ethers.provider.getNetwork()).chainId;
        const expectedDomainSeparator = ethers.keccak256(
          ethers.AbiCoder.defaultAbiCoder().encode(
            ['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'],
            [
              typeHash,
              ethers.keccak256(ethers.toUtf8Bytes(newName)),
              ethers.keccak256(ethers.toUtf8Bytes('1')),
              chainId,
              await nativeLbtc.getAddress()
            ]
          )
        );
        expect(await nativeLbtc.DOMAIN_SEPARATOR()).to.equal(expectedDomainSeparator);
      });

      it('changeNameAndSymbol() reverts when called by not an owner', async function () {
        const newName = 'NewName';
        const newSymbol = 'NewSymbol';
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).changeNameAndSymbol(newName, newSymbol))
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
      });
    });

    describe('Fees', function () {
      before(async function () {
        await snapshot.restore();
      });

      it('getMintFee() returns mint fee on the contract side', async function () {
        const maxFee = randomBigInt(4);
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, maxFee);
        expect(await nativeLbtc.getMintFee()).to.be.eq(maxFee);
      });

      it('getRedeemFee() is always 0', async function () {
        expect(await nativeLbtc.getRedeemFee()).to.be.eq(0n);
      });

      it('getDepositFee() returns the deposit fee from the asset router', async function () {
        const fee = randomBigInt(4);
        // a fee must stay within half of the request minimum, on a token the router routes
        await assetRouter.connect(owner).changeMinRequestAmount(fee * 2n);
        await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        // prettier-ignore
        await expect(assetRouter.connect(owner).changeDepositFee(nativeLbtc.address, fee))
          .to.emit(assetRouter, 'AssetRouter_DepositFeeChanged')
          .withArgs(nativeLbtc.address, 0n, fee);
        expect(await nativeLbtc.getDepositFee()).to.be.eq(fee);
        expect(await assetRouter.depositFee(nativeLbtc.address)).to.be.eq(fee);
        // later suites mint against this state, so leave the fee disabled
        await assetRouter.connect(owner).changeDepositFee(nativeLbtc.address, 0n);
        expect(await nativeLbtc.getDepositFee()).to.be.eq(0n);
      });

      it('getDepositFee() is 0 while no asset router is set, as the mint path charges', async function () {
        await nativeLbtc.connect(owner).changeAssetRouter(ethers.ZeroAddress);
        expect(await nativeLbtc.getDepositFee()).to.be.eq(0n);
        await nativeLbtc.connect(owner).changeAssetRouter(assetRouter.address);
      });

      it('getRedeemFee() reverts with AssetRouterNotSet while no asset router is set', async function () {
        await nativeLbtc.connect(owner).changeAssetRouter(ethers.ZeroAddress);
        await expect(nativeLbtc.getRedeemFee()).to.be.revertedWithCustomError(nativeLbtc, 'AssetRouterNotSet');
        await nativeLbtc.connect(owner).changeAssetRouter(assetRouter.address);
      });

      it('getRedeemForBtcMinAmount()', async function () {
        expect(await nativeLbtc.getRedeemForBtcMinAmount()).to.be.eq(REDEEM_FOR_BTC_MIN_AMOUNT);
      });
    });
  });

  describe('Minting', function () {
    const args = [
      {
        name: 'random amount to themselves',
        amount: randomBigInt(8),
        msgSender: () => signer1,
        recipient: () => signer1
      },
      {
        name: 'random amount to other account',
        amount: randomBigInt(8),
        msgSender: () => signer1,
        recipient: () => signer2
      },
      {
        name: 'amount is dust',
        amount: 3n,
        recipient: () => signer1,
        msgSender: () => signer2
      }
    ];

    describe('Anyone can mint with valid payload', function () {
      args.forEach(function (arg) {
        it(`mintV1() ${arg.name}`, async function () {
          const totalSupplyBefore = await nativeLbtc.totalSupply();
          const recipient = arg.recipient().address;
          const amount = arg.amount;
          const { payload, payloadHash, proof } = await signDepositBtcV1Payload(
            [notary1, notary2],
            [true, true],
            CHAIN_ID,
            recipient,
            amount,
            encode(['uint256'], [randomBigInt(8)]), //txId
            await nativeLbtc.getAddress()
          );

          const sender = arg.msgSender();
          // @ts-ignore
          const tx = await nativeLbtc.connect(sender).mintV1(payload, proof);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(recipient, payloadHash, payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'Transfer')
            .withArgs(ethers.ZeroAddress, recipient, amount);
          await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
          const totalSupplyAfter = await nativeLbtc.totalSupply();
          expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
        });
      });

      it('mintV1() when bascule is enabled', async function () {
        await nativeLbtc.connect(owner).changeBascule(await bascule.getAddress());
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const recipient = signer2;
        const amount = randomBigInt(8);
        const { payload, proof, depositId, cubistProof } = await defaultData(recipient, amount, 1n);

        // report deposit
        const reportId = ethers.randomBytes(32);
        // prettier-ignore
        await expect(bascule.connect(reporter).reportDeposits(reportId, [depositId], [cubistProof]))
          .to.emit(bascule, 'DepositsReported')
          .withArgs(reportId, 1);

        // @ts-ignore
        const tx = nativeLbtc.connect(signer1)['mintV1(bytes,bytes)'](payload, proof);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount);
        expect(await bascule.depositHistory(depositId)).to.be.eq(2); //WITHDRAWN
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
      });

      const invalidArgs = [
        {
          name: 'not enough signatures',
          signers: () => [notary1, notary2],
          signatures: [true, false],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => nativeLbtc.address,
          customError: () => [consortium, 'NotEnoughSignatures']
        },
        {
          name: 'invalid signatures',
          signers: () => [signer1, signer2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => nativeLbtc.address,
          customError: () => [consortium, 'NotEnoughSignatures']
        },
        {
          name: 'invalid destination chain',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: encode(['uint256'], [12345]),
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => nativeLbtc.address,
          customError: () => [nativeLbtc, 'WrongChainId']
        },
        {
          name: 'recipient is 0 address',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => ethers.ZeroAddress,
          amount: randomBigInt(8),
          tokenAddress: () => nativeLbtc.address,
          customError: () => [nativeLbtc, 'Actions_ZeroAddress']
        },
        {
          name: 'amount is 0',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: 0n,
          tokenAddress: () => nativeLbtc.address,
          customError: () => [nativeLbtc, 'ZeroAmount']
        },
        {
          name: 'invalid token address',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => ethers.Wallet.createRandom().address,
          customError: () => [nativeLbtc, 'InvalidDestinationToken']
        }
      ];

      invalidArgs.forEach(function (arg) {
        it(`mintV1() reverts when ${arg.name}`, async function () {
          const recipient = arg.recipient();
          const amount = arg.amount;

          const { payload, proof } = await signDepositBtcV1Payload(
            arg.signers(),
            arg.signatures,
            arg.chainId,
            recipient,
            amount,
            encode(['uint256'], [randomBigInt(8)]), //txId
            arg.tokenAddress()
          );
          await expect(nativeLbtc.mintV1(payload, proof))
            //@ts-ignore
            .to.revertedWithCustomError(...arg.customError());
        });
      });

      it('mintV1() reverts when not reported to bascule', async function () {
        await nativeLbtc.connect(owner).changeBascule(await bascule.getAddress());

        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        // @ts-ignore
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1)['mintV1(bytes,bytes)'](payload, proof))
          .to.be.revertedWithCustomError(bascule, 'WithdrawalFailedValidation');
      });

      it('mintV1() reverts when payload has been used', async function () {
        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        await nativeLbtc.connect(owner).changeBascule(ethers.ZeroAddress);
        await nativeLbtc.connect(signer1).mintV1(payload, proof);
        // @ts-ignore
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).mintV1(payload, proof, { gasLimit: 500_000n }))
          .to.be.revertedWithCustomError(nativeLbtc, 'PayloadAlreadyUsed');
      });

      it('mintV1() reverts when paused', async function () {
        await nativeLbtc.connect(pauser).pauseTransfers();
        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        // @ts-ignore
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).mintV1(payload, proof))
          .to.be.revertedWithCustomError(nativeLbtc, 'EnforcedPause');
      });

      it('mintV1() reverts when payload type is invalid', async function () {
        const { payload, proof } = await signDepositBtcV0Payload(
          [notary1, notary2],
          [true, true],
          CHAIN_ID,
          signer1.address,
          randomBigInt(8),
          encode(['uint256'], [randomBigInt(8)]) //txId
        );
        // prettier-ignore
        await expect(nativeLbtc.mintV1(payload, proof))
          .to.revertedWithCustomError(nativeLbtc, 'InvalidAction')
          .withArgs(DEPOSIT_BTC_ACTION_V1, DEPOSIT_BTC_ACTION_V0);
      });
    });

    // The DepositV1 path reads the same per-token fee from the asset router and
    // splits it off the mint: `amount - fee` to the recipient, `fee` to treasury.
    describe('Deposit fee', function () {
      const depositFee = 100n;

      beforeEach(async function () {
        await snapshot.restore();
        // a fee must stay within half of the request minimum, on a token the router routes
        await assetRouter.connect(owner).changeMinRequestAmount(depositFee * 10n);
        await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        await assetRouter.connect(owner).changeDepositFee(nativeLbtc.address, depositFee);
      });

      it('mintV1() mints amount - fee to the recipient and the fee to treasury', async function () {
        const amount = randomBigInt(8);
        const { payload, payloadHash, proof } = await defaultData(signer1, amount);
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        // @ts-ignore
        const tx = await nativeLbtc.connect(signer2).mintV1(payload, proof);
        await expect(tx).to.emit(nativeLbtc, 'MintProofConsumed').withArgs(signer1.address, payloadHash, payload);
        await expect(tx).to.emit(nativeLbtc, 'DepositFeeCharged').withArgs(signer1.address, depositFee);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, treasury.address, depositFee);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, signer1.address, amount - depositFee);
        await expect(tx).to.changeTokenBalances(nativeLbtc, [signer1, treasury], [amount - depositFee, depositFee]);
        // the supply still grows by the full deposit
        expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount);
      });

      it('mintV1WithFee() charges the commission on top of the deposit fee', async function () {
        const amount = randomBigInt(8);
        const commission = 7n;
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, commission);
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer1, amount, commission);
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const tx = await nativeLbtc
          .connect(claimer)
          // @ts-ignore
          .mintV1WithFee(payload, proof, feeApprovalPayload, userSignature);
        await expect(tx).to.emit(nativeLbtc, 'FeeCharged').withArgs(commission, userSignature);
        await expect(tx).to.emit(nativeLbtc, 'DepositFeeCharged').withArgs(signer1.address, depositFee);
        // the commission is a transfer out of what the recipient received
        await expect(tx).to.emit(nativeLbtc, 'Transfer').withArgs(signer1.address, treasury.address, commission);
        await expect(tx).to.changeTokenBalances(
          nativeLbtc,
          [signer1, treasury],
          [amount - depositFee - commission, depositFee + commission]
        );
        expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount);
      });

      it('mintV1WithFee() measures the commission against what the recipient actually received', async function () {
        // net = 5 after the deposit fee, so a commission of 5 would take all of it
        const commission = 5n;
        const amount = depositFee + commission;
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, commission);
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer1, amount, commission);
        await expect(
          nativeLbtc
            .connect(claimer)
            // @ts-ignore
            .mintV1WithFee(payload, proof, feeApprovalPayload, userSignature)
        ).to.be.revertedWithCustomError(nativeLbtc, 'FeeGreaterThanAmount');
      });

      [
        { name: 'below', amount: depositFee - 40n },
        { name: 'equal to', amount: depositFee }
      ].forEach(({ name, amount }) => {
        it(`mintV1() sends a deposit ${name} the fee to treasury whole and consumes the payload`, async function () {
          const { payload, payloadHash, proof } = await defaultData(signer1, amount);
          const totalSupplyBefore = await nativeLbtc.totalSupply();

          // @ts-ignore
          const tx = await nativeLbtc.connect(signer2).mintV1(payload, proof);
          await expect(tx).to.emit(nativeLbtc, 'MintProofConsumed').withArgs(signer1.address, payloadHash, payload);
          await expect(tx).to.emit(nativeLbtc, 'DepositFeeCharged').withArgs(signer1.address, amount);
          // the treasury mint is the only one: nothing is minted to the recipient
          const transferTopic = nativeLbtc.interface.getEvent('Transfer').topicHash;
          const transfers = (await tx.wait())!.logs.filter(
            log => log.address === nativeLbtc.address && log.topics[0] === transferTopic
          );
          expect(transfers.length).to.be.eq(1);
          await expect(tx).to.changeTokenBalances(nativeLbtc, [signer1, treasury], [0n, amount]);
          expect((await nativeLbtc.totalSupply()) - totalSupplyBefore).to.be.eq(amount);

          // @ts-ignore
          // prettier-ignore
          await expect(nativeLbtc.connect(signer1).mintV1(payload, proof))
            .to.be.revertedWithCustomError(nativeLbtc, 'PayloadAlreadyUsed');
        });

        it(`mintV1WithFee() charges no commission on a deposit ${name} the fee`, async function () {
          const commission = 7n;
          await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, commission);
          const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer1, amount, commission);

          const tx = await nativeLbtc
            .connect(claimer)
            // @ts-ignore
            .mintV1WithFee(payload, proof, feeApprovalPayload, userSignature);
          await expect(tx).to.emit(nativeLbtc, 'FeeCharged').withArgs(0n, userSignature);
          await expect(tx).to.changeTokenBalances(nativeLbtc, [signer1, treasury], [0n, amount]);
        });
      });

      it('mintV1() charges nothing when no asset router is set', async function () {
        await nativeLbtc.connect(owner).changeAssetRouter(ethers.ZeroAddress);
        const amount = randomBigInt(8);
        const { payload, proof } = await defaultData(signer1, amount);
        // @ts-ignore
        const tx = await nativeLbtc.connect(signer1).mintV1(payload, proof);
        await expect(tx).to.not.emit(nativeLbtc, 'DepositFeeCharged');
        await expect(tx).to.changeTokenBalances(nativeLbtc, [signer1, treasury], [amount, 0n]);
      });
    });

    describe('Claimer can mint with fee', function () {
      beforeEach(async function () {
        await snapshot.restore();
      });

      args.forEach(function (arg) {
        const fees = [
          {
            name: 'approved fee is less than max just by 1sat',
            approved: arg.amount - 1n,
            max: arg.amount
          },
          {
            name: 'approved is only 1sat and max is equal to mint amount',
            approved: 1n,
            max: arg.amount
          },
          {
            name: 'approved is greater than max by 1sat',
            approved: arg.amount,
            max: arg.amount - 1n
          },
          {
            name: 'approved is equal to mint amount and max is only 1sat',
            approved: arg.amount,
            max: 1n
          },
          {
            name: 'approved is 1sat but max is 0',
            approved: 1n,
            max: 0n
          }
        ];

        fees.forEach(function (fee) {
          it(`mintV1WithFee() ${fee.name} and ${arg.name}`, async function () {
            const totalSupplyBefore = await nativeLbtc.totalSupply();
            const recipient = arg.recipient();
            const amount = arg.amount;

            const { payload, proof, payloadHash, feeApprovalPayload, userSignature } = await defaultData(
              recipient,
              amount,
              fee.approved
            );

            // Set fee and approve
            await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, fee.max);
            const appliedFee = fee.approved < fee.max ? fee.approved : fee.max;

            const tx = await nativeLbtc
              .connect(claimer)
              // @ts-ignore
              .mintV1WithFee(payload, proof, feeApprovalPayload, userSignature);
            // prettier-ignore
            await expect(tx)
              .to.emit(nativeLbtc, 'MintProofConsumed')
              .withArgs(recipient, payloadHash, payload);
            // prettier-ignore
            await expect(tx)
              .to.emit(nativeLbtc, 'FeeCharged')
              .withArgs(appliedFee, userSignature);
            // prettier-ignore
            await expect(tx)
              .to.emit(nativeLbtc, 'Transfer')
              .withArgs(ethers.ZeroAddress, recipient.address, amount);
            if (appliedFee > 0n) {
              // prettier-ignore
              await expect(tx)
                .to.emit(nativeLbtc, 'Transfer')
                .withArgs(recipient.address, treasury.address, appliedFee);
            }
            await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount - appliedFee);
            await expect(tx).to.changeTokenBalance(nativeLbtc, treasury, appliedFee);
            const totalSupplyAfter = await nativeLbtc.totalSupply();
            expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
          });
        });
      });

      it('mintV1WithFee() can use fee approve many times until it expired', async function () {
        const recipient = signer1;
        const feeApproved = randomBigInt(2);
        const feeMax = randomBigInt(2);
        const userSignature = await getFeeTypedMessage(recipient, nativeLbtc, feeApproved, snapshotTimestamp + DAY);
        const feeApprovalPayload = getPayloadForAction([feeApproved, snapshotTimestamp + DAY], 'feeApproval');
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, feeMax);
        const appliedFee = feeApproved < feeMax ? feeApproved : feeMax;

        for (let i = 0; i < 10; i++) {
          await time.increase(3600);
          const amount = randomBigInt(8);
          const { payload, proof } = await defaultData(recipient, amount);
          // @ts-ignore
          const tx = await nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'FeeCharged')
            .withArgs(appliedFee, userSignature);
        }
      });

      it('mintV1WithFee() when bascule enabled', async function () {
        await nativeLbtc.connect(owner).changeBascule(await bascule.getAddress());
        const totalSupplyBefore = await nativeLbtc.totalSupply();

        const feeApproved = randomBigInt(2);
        const feeMax = randomBigInt(2);
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, feeMax);
        const appliedFee = feeApproved < feeMax ? feeApproved : feeMax;

        const amount = randomBigInt(8);
        const recipient = signer1;
        const { payload, proof, payloadHash, feeApprovalPayload, userSignature, depositId, cubistProof } =
          await defaultData(recipient, amount, feeApproved);

        // report deposit
        const reportId = ethers.randomBytes(32);
        // prettier-ignore
        await expect(bascule.connect(reporter).reportDeposits(reportId, [depositId], [cubistProof]))
          .to.emit(bascule, 'DepositsReported')
          .withArgs(reportId, 1);

        // @ts-ignore
        const tx = await nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'MintProofConsumed')
          .withArgs(recipient, payloadHash, payload);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'FeeCharged')
          .withArgs(appliedFee, userSignature);
        // prettier-ignore
        await expect(tx)
          .to.emit(nativeLbtc, 'Transfer')
          .withArgs(ethers.ZeroAddress, recipient.address, amount);
        expect(await bascule.depositHistory(depositId)).to.be.eq(2); //WITHDRAWN
        if (appliedFee > 0n) {
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'Transfer')
            .withArgs(recipient.address, treasury.address, appliedFee);
        }
        await expect(tx).to.changeTokenBalance(nativeLbtc, recipient, amount - appliedFee);
        await expect(tx).to.changeTokenBalance(nativeLbtc, treasury, appliedFee);
        const totalSupplyAfter = await nativeLbtc.totalSupply();
        expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
      });

      it('mintV1WithFee() reverts when approve has expired', async function () {
        const { payload, proof } = await defaultData();
        const feeApprovalPayload = getPayloadForAction([1, snapshotTimestamp], 'feeApproval');
        const userSignature = await getFeeTypedMessage(signer1, nativeLbtc, 1, snapshotTimestamp);
        // prettier-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'UserSignatureExpired')
          .withArgs(snapshotTimestamp);
      });

      it('mintV1WithFee() reverts when mint payload type is invalid', async function () {
        const { feeApprovalPayload, userSignature } = await defaultData();
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(feeApprovalPayload, userSignature, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'InvalidAction')
          .withArgs(DEPOSIT_BTC_ACTION_V1, FEE_APPROVAL_ACTION);
      });

      it('mintV1WithFee() reverts when fee payload type is invalid', async function () {
        const { payload, proof } = await defaultData();
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, payload, proof))
          .to.revertedWithCustomError(nativeLbtc, 'InvalidAction')
          .withArgs(FEE_APPROVAL_ACTION, DEPOSIT_BTC_ACTION_V1);
      });

      it('mintV1WithFee() reverts when called by not a claimer', async function () {
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData();
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(signer1).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await nativeLbtc.CLAIMER_ROLE());
      });

      it('mintV1WithFee() reverts when mint amount equals fee', async function () {
        const amount = randomBigInt(3);
        const fee = amount + 1n;
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(signer1, amount, fee);
        await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, fee);
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'FeeGreaterThanAmount');
      });

      it('mintV1WithFee() reverts when fee approve signed by other account', async function () {
        const { payload, proof, feeApprovalPayload } = await defaultData();
        const userSignature = await getFeeTypedMessage(claimer, nativeLbtc, 1, snapshotTimestamp + DAY);
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'InvalidFeeApprovalSignature');
      });

      it('mintV1WithFee() reverts when fee signature doesnt match payload', async function () {
        const { payload, proof, feeApprovalPayload } = await defaultData();
        const userSignature = await getFeeTypedMessage(signer1, nativeLbtc, 2, snapshotTimestamp + DAY);
        // prettier-ignore
        // @ts-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload, userSignature))
          .to.revertedWithCustomError(nativeLbtc, 'InvalidFeeApprovalSignature');
      });
    });

    describe('Batch mint', function () {
      describe('batchMint mints to listed addresses', function () {
        const amount1 = randomBigInt(8);
        const amount2 = randomBigInt(8);
        const amount3 = randomBigInt(8);
        before(async function () {
          await snapshot.restore();
        });

        it('batchMint() minter can mint to many accounts', async function () {
          const tx = await nativeLbtc
            .connect(minter)
            .batchMint([signer1.address, signer2.address, signer3.address], [amount1, amount2, amount3]);
          await expect(tx).changeTokenBalances(nativeLbtc, [signer1, signer2, signer3], [amount1, amount2, amount3]);
        });

        it('batchMint() reverts when count of signers is less than amounts', async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(minter).batchMint([signer1.address], [amount1, amount2]))
            .to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMint() reverts when count of signers is less than amounts', async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(minter).batchMint([signer1.address, signer2.address], [amount1]))
            .to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMint() reverts when called by not a minter', async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(signer1).batchMint([signer1.address], [amount1]))
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, await nativeLbtc.MINTER_ROLE());
        });

        it('batchMint() reverts when paused', async function () {
          await nativeLbtc.connect(pauser).pauseTransfers();
          await expect(
            nativeLbtc
              .connect(minter)
              .batchMint([signer1.address, signer2.address, signer3.address], [amount1, amount2, amount3])
          ).to.be.revertedWithCustomError(nativeLbtc, 'EnforcedPause');
        });
      });

      describe('batchMintV1 mints from batch of payloads', function () {
        const amount1 = randomBigInt(8);
        const amount2 = randomBigInt(8);
        const amount3 = randomBigInt(8);
        let data1: DefaultData, data2: DefaultData, data3: DefaultData;
        beforeEach(async function () {
          await snapshot.restore();
          data1 = await defaultData(signer1, amount1);
          data2 = await defaultData(signer2, amount2);
          data3 = await defaultData(signer3, amount3);
        });

        it('batchMintV1() anyone can mint batch of valid payloads', async function () {
          const tx = await nativeLbtc
            .connect(signer1)
            .batchMintV1([data1.payload, data2.payload, data3.payload], [data1.proof, data2.proof, data3.proof]);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer1, data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer2, data2.payloadHash, data2.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer3, data3.payloadHash, data3.payload);
          await expect(tx).changeTokenBalances(nativeLbtc, [signer1, signer2, signer3], [amount1, amount2, amount3]);
        });

        it('batchMintV1() skips used payloads', async function () {
          const tx = await nativeLbtc
            .connect(signer1)
            .batchMintV1(
              [data1.payload, data1.payload, data2.payload, data2.payload],
              [data1.proof, data1.proof, data2.proof, data2.proof]
            );
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer1, data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'BatchMintSkipped')
            .withArgs(data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer2, data2.payloadHash, data2.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'BatchMintSkipped')
            .withArgs(data2.payloadHash, data2.payload);
          await expect(tx).changeTokenBalances(nativeLbtc, [signer1, signer2], [amount1, amount2]);
        });

        it('batchMintV1() reverts if failed to mint any payload', async function () {
          const { payload, proof } = await signDepositBtcV0Payload(
            [notary1, notary2],
            [true, true],
            CHAIN_ID,
            signer3.address,
            randomBigInt(8),
            encode(['uint256'], [randomBigInt(8)]) //txId
          );

          // prettier-ignore
          await expect(
            nativeLbtc
              .connect(signer1)
              .batchMintV1([data1.payload, data2.payload, payload], [data1.proof, data2.proof, proof])
          )
            .to.revertedWithCustomError(nativeLbtc, 'InvalidAction')
            .withArgs(DEPOSIT_BTC_ACTION_V1, DEPOSIT_BTC_ACTION_V0);
        });

        it('batchMintV1() reverts when there is less payloads than proofs', async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(signer1).batchMintV1([data1.payload], [data1.proof, data2.proof]))
            .to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1() reverts when there is more payloads than proofs', async function () {
          // prettier-ignore
          await expect(nativeLbtc.connect(signer1).batchMintV1([data1.payload, data2.payload], [data1.proof]))
            .to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1() reverts when paused', async function () {
          await nativeLbtc.connect(pauser).pauseTransfers();
          await expect(
            nativeLbtc.connect(signer1).batchMintV1([data1.payload, data2.payload], [data1.proof, data2.proof])
          ).to.be.revertedWithCustomError(nativeLbtc, 'EnforcedPause');
        });
      });

      describe('batchMintV1WithFee() mints from batch of payloads with fee being charged', function () {
        const amount1 = randomBigInt(8);
        const amount2 = randomBigInt(8);
        const amount3 = randomBigInt(8);
        let maxFee: bigint;
        let data1: DefaultData, data2: DefaultData, data3: DefaultData;
        beforeEach(async function () {
          await snapshot.restore();
          maxFee = randomBigInt(2);
          await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, maxFee);
          data1 = await defaultData(signer1, amount1, maxFee + 1n);
          data2 = await defaultData(signer2, amount2, maxFee + 1n);
          data3 = await defaultData(signer3, amount3, maxFee + 1n);
        });

        it('batchMintV1WithFee() claimer can mint many payloads with fee', async function () {
          const tx = await nativeLbtc.connect(claimer).batchMintV1WithFee(
            //@ts-ignore
            [data1.payload, data2.payload, data3.payload],
            [data1.proof, data2.proof, data3.proof],
            [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
            [data1.userSignature, data2.userSignature, data3.userSignature]
          );
          await expect(tx).to.emit(nativeLbtc, 'MintProofConsumed').withArgs(signer1, data1.payloadHash, data1.payload);
          await expect(tx).to.emit(nativeLbtc, 'FeeCharged').withArgs(maxFee, data1.userSignature);
          await expect(tx).to.emit(nativeLbtc, 'MintProofConsumed').withArgs(signer2, data2.payloadHash, data2.payload);
          await expect(tx).to.emit(nativeLbtc, 'FeeCharged').withArgs(maxFee, data2.userSignature);
          await expect(tx).to.emit(nativeLbtc, 'MintProofConsumed').withArgs(signer3, data3.payloadHash, data3.payload);
          await expect(tx).to.emit(nativeLbtc, 'FeeCharged').withArgs(maxFee, data3.userSignature);
          // prettier-ignore
          await expect(tx)
            .changeTokenBalances(nativeLbtc, [signer1, signer2, signer3], [amount1 - maxFee, amount2 - maxFee, amount3 - maxFee]);
          await expect(tx).changeTokenBalance(nativeLbtc, treasury, maxFee * 3n);
        });

        it('batchMintV1WithFee() skips used payloads', async function () {
          const tx = await nativeLbtc.connect(claimer).batchMintV1WithFee(
            //@ts-ignore
            [data1.payload, data1.payload, data2.payload, data2.payload],
            [data1.proof, data1.proof, data2.proof, data2.proof],
            [data1.feeApprovalPayload, data1.feeApprovalPayload, data2.feeApprovalPayload, data2.feeApprovalPayload],
            [data1.userSignature, data1.userSignature, data2.userSignature, data2.userSignature]
          );
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer1, data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'FeeCharged')
            .withArgs(maxFee, data1.userSignature);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'BatchMintSkipped')
            .withArgs(data1.payloadHash, data1.payload);

          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'MintProofConsumed')
            .withArgs(signer2, data2.payloadHash, data2.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'FeeCharged')
            .withArgs(maxFee, data2.userSignature);
          // prettier-ignore
          await expect(tx)
            .to.emit(nativeLbtc, 'BatchMintSkipped')
            .withArgs(data2.payloadHash, data2.payload);
          await expect(tx).changeTokenBalances(nativeLbtc, [signer1, signer2], [amount1 - maxFee, amount2 - maxFee]);
          await expect(tx).changeTokenBalance(nativeLbtc, treasury, maxFee * 2n);
        });

        it('batchMintV1WithFee() reverts if failed to mint any payload', async function () {
          const { payload, proof } = await signDepositBtcV0Payload(
            [notary1, notary2],
            [true, true],
            CHAIN_ID,
            signer3.address,
            randomBigInt(8),
            encode(['uint256'], [randomBigInt(8)]) //txId
          );
          const feeApprovalPayload = getPayloadForAction([1n, snapshotTimestamp + DAY], 'feeApproval');
          const userSignature = await getFeeTypedMessage(signer3, nativeLbtc, 1n, snapshotTimestamp + DAY);

          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, payload],
              [data1.proof, data2.proof, proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, feeApprovalPayload],
              [data1.userSignature, data2.userSignature, userSignature]
            )
          ).to.be.reverted;
        });

        it('batchMintV1WithFee() reverts when there is less payloads than other entities', async function () {
          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload],
              [data1.proof, data2.proof, data3.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
              [data1.userSignature, data2.userSignature, data3.userSignature]
            )
          ).to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1WithFee() reverts when there is less proofs than payloads', async function () {
          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, data3.payload],
              [data1.proof, data2.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
              [data1.userSignature, data2.userSignature, data3.userSignature]
            )
          ).to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1WithFee() reverts when there is less fee approvals than payloads', async function () {
          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, data3.payload],
              [data1.proof, data2.proof, data3.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload],
              [data1.userSignature, data2.userSignature, data3.userSignature]
            )
          ).to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1WithFee() reverts when there is less user fee signatures than payloads', async function () {
          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, data3.payload],
              [data1.proof, data2.proof, data3.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
              [data1.userSignature, data2.userSignature]
            )
          ).to.be.revertedWithCustomError(nativeLbtc, 'NonEqualLength');
        });

        it('batchMintV1WithFee() reverts when called by not a claimer', async function () {
          await expect(
            nativeLbtc.connect(signer1).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, data3.payload],
              [data1.proof, data2.proof, data3.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
              [data1.userSignature, data2.userSignature, data3.userSignature]
            )
          )
            .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, await nativeLbtc.CLAIMER_ROLE());
        });

        it('batchMintV1WithFee() reverts when paused', async function () {
          await nativeLbtc.connect(pauser).pauseTransfers();
          await expect(
            nativeLbtc.connect(claimer).batchMintV1WithFee(
              //@ts-ignore
              [data1.payload, data2.payload, data3.payload],
              [data1.proof, data2.proof, data3.proof],
              [data1.feeApprovalPayload, data2.feeApprovalPayload, data3.feeApprovalPayload],
              [data1.userSignature, data2.userSignature, data3.userSignature]
            )
          ).to.be.revertedWithCustomError(nativeLbtc, 'EnforcedPause');
        });
      });
    });
  });

  describe('Redeem for BTC', function () {
    describe('Positive cases', function () {
      let nonce = 1;
      before(async function () {
        await snapshot.restore();
        await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
      });

      const args = [
        {
          name: 'all P2TR',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: randomBigInt(8),
          balance: (a: bigint) => a,
          ratio: e18,
          scriptPubKey: '0x5120999d8dd965f148662dc38ab5f4ee0c439cadbcc0ab5c946a45159e30b3713947',
          isAboveDust: true
        },
        {
          name: 'all P2WSH',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: randomBigInt(8),
          balance: (a: bigint) => a,
          ratio: e18,
          scriptPubKey: '0x002065f91a53cb7120057db3d378bd0f7d944167d43a7dcbff15d6afc4823f1d3ed3',
          isAboveDust: true
        },
        {
          name: 'all p2wpkh',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: randomBigInt(8),
          balance: (a: bigint) => a,
          ratio: e18,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'partial p2wpkh',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: randomBigInt(8),
          balance: (a: bigint) => a * 2n,
          ratio: e18,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'fees = 0, ratio = 0.5 and expectedAmount > minAmount',
          toNativeFee: 0n,
          redeemFee: 0n,
          expectedAmount: 1000_000n + REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: e18 / 2n,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'fees > 0, ratio = 0.5 and expectedAmount > mintAmunt',
          toNativeFee: 1000n,
          redeemFee: 1000n,
          expectedAmount: 1000_000n + REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: e18 / 2n,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'fees > 0, ratio = 0.(9) and expectedAmount > minAmount',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: randomBigInt(8) + REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: e18 - 1n,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'fees > 0, ratio = 1 and expectedAmount = minAmount',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: e18,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        },
        {
          name: 'fees > 0, ratio is random and expectedAmount = mintAmount',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: randomBigInt(18),
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        }
      ];

      args.forEach(function (arg) {
        let redeemAmount: bigint;
        let requestAmount: bigint;
        let isAboveDust: boolean;

        it(`calcUnstakeRequestAmount ${arg.name}`, async function () {
          await assetRouter.connect(owner).changeToNativeCommission(nativeLbtc.address, arg.toNativeFee);
          await ratioFeed.setRatio(arg.ratio);

          redeemAmount = arg.expectedAmount + arg.toNativeFee;
          [requestAmount, isAboveDust] = await assetRouter.calcUnstakeRequestAmount(
            nativeLbtc.address,
            arg.scriptPubKey,
            redeemAmount
          );
          expect(requestAmount).to.be.closeTo(arg.expectedAmount, 1n);
          expect(isAboveDust).to.be.eq(arg.isAboveDust);
        });

        it(`redeemForBtc() ${arg.name}`, async () => {
          //Burn previous balance
          const balance = await nativeLbtc.balanceOf(signer1);
          await nativeLbtc.connect(signer1)['burn(uint256)'](balance);
          expect(await nativeLbtc.balanceOf(signer1)).to.be.eq(0n);

          await nativeLbtc.connect(minter).mint(signer1.address, arg.balance(redeemAmount));
          const totalSupplyBefore = await nativeLbtc.totalSupply();

          const body = getPayloadForAction(
            [encode(['address'], [signer1.address]), arg.scriptPubKey, requestAmount],
            REDEEM_FROM_NATIVE_TOKEN_SELECTOR
          );
          const payload = getGMPPayload(
            encode(['address'], [mailbox.address]),
            CHAIN_ID,
            LEDGER_CHAIN_ID,
            nonce++,
            encode(['address'], [assetRouter.address]),
            ASSETS_MODULE_ADDRESS,
            LEDGER_CALLER,
            body
          );

          const tx = await nativeLbtc.connect(signer1).redeemForBtc(arg.scriptPubKey, redeemAmount);
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, assetRouter.address, ASSETS_MODULE_ADDRESS, payload);
          await expect(tx).to.changeTokenBalance(nativeLbtc, signer1, -redeemAmount);
          await expect(tx).to.changeTokenBalance(nativeLbtc, treasury, arg.toNativeFee);
          const totalSupplyAfter = await nativeLbtc.totalSupply();
          expect(totalSupplyBefore - totalSupplyAfter).to.be.eq(redeemAmount - arg.toNativeFee);
        });
      });
    });

    describe('Negative cases', function () {
      beforeEach(async function () {
        await snapshot.restore();
        await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
      });

      it('redeemForBtc() reverts when it is off', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).toggleRedeemsForBtc())
          .to.emit(assetRouter, 'AssetRouter_RedeemEnabled')
          .withArgs(nativeLbtc.address, false);
        const amount = 100_000_000n;
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc('0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03', amount))
          .to.revertedWithCustomError(assetRouter, 'AssetOperation_RedeemNotAllowed');
      });

      it('redeemForBtc() reverts when amount < toNativeCommission', async function () {
        await nativeLbtc.connect(minter).mint(signer1.address, randomBigInt(10));

        const toNativeCommission = 1000n;
        await assetRouter.connect(owner).changeToNativeCommission(nativeLbtc.address, toNativeCommission);
        const amount = toNativeCommission - 1n;

        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc('0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03', amount))
          .to.be.revertedWithCustomError(assetRouter, 'AmountLessThanCommission')
          .withArgs(toNativeCommission);
      });

      it('redeemForBtc() reverts when amount is below dust limit', async () => {
        const p2wsh = '0x002065f91a53cb7120057db3d378bd0f7d944167d43a7dcbff15d6afc4823f1d3ed3';
        const toNativeCommission = await assetRouter.toNativeCommission(nativeLbtc.address);

        // Start with a very small amount
        let amount = toNativeCommission + 1n;
        let isAboveDust = false;

        // Incrementally increase the amount until we find the dust limit
        while (!isAboveDust) {
          amount += 1n;
          [, isAboveDust] = await nativeLbtc.calcUnstakeRequestAmount(p2wsh, amount);
        }

        // Now 'amount' is just above the dust limit. Let's use an amount 1 less than this.
        const amountJustBelowDustLimit = amount - 1n;
        await nativeLbtc.connect(minter).mint(signer1.address, amountJustBelowDustLimit);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2wsh, amountJustBelowDustLimit))
          .to.be.revertedWithCustomError(assetRouter, 'AmountBelowMinLimit')
          .withArgs(amountJustBelowDustLimit - toNativeCommission + 1n);
      });

      it('redeemForBtc() reverts with P2SH', async () => {
        const amount = 100_000_000n;
        const p2sh = '0xa914aec38a317950a98baa9f725c0cb7e50ae473ba2f87';
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2sh, amount))
          .to.be.revertedWithCustomError(assetRouter, 'ScriptPubkeyUnsupported');
      });

      it('redeemForBtc() reverts with P2PKH', async () => {
        const amount = 100_000_000n;
        const p2pkh = '0x76a914aec38a317950a98baa9f725c0cb7e50ae473ba2f88ac';
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2pkh, amount))
          .to.be.revertedWithCustomError(assetRouter, 'ScriptPubkeyUnsupported');
      });

      it('redeemForBtc() reverts with P2PK', async () => {
        const amount = 100_000_000n;
        const p2pk =
          '0x' +
          '4104678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61' +
          'deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5fac';
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2pk, amount))
          .to.be.revertedWithCustomError(assetRouter, 'ScriptPubkeyUnsupported');
      });

      it('redeemForBtc() reverts with P2MS', async () => {
        const amount = 100_000_000n;
        const p2ms =
          '0x' +
          '524104d81fd577272bbe73308c93009eec5dc9fc319fc1ee2e7066e17220a5d4' +
          '7a18314578be2faea34b9f1f8ca078f8621acd4bc22897b03daa422b9bf56646' +
          'b342a24104ec3afff0b2b66e8152e9018fe3be3fc92b30bf886b3487a525997d' +
          '00fd9da2d012dce5d5275854adc3106572a5d1e12d4211b228429f5a7b2f7ba9' +
          '2eb0475bb14104b49b496684b02855bc32f5daefa2e2e406db4418f3b86bca51' +
          '95600951c7d918cdbe5e6d3736ec2abf2dd7610995c3086976b2c0c7b4e459d10' +
          'b34a316d5a5e753ae';
        await nativeLbtc.connect(minter).mint(signer1.address, amount);
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2ms, amount))
          .to.be.revertedWithCustomError(assetRouter, 'ScriptPubkeyUnsupported');
      });
    });
  });

  describe('Permit', function () {
    let timestamp: number;
    let chainId: bigint;

    before(async function () {
      const block = await ethers.provider.getBlock('latest');
      timestamp = block!.timestamp;
      chainId = (await ethers.provider.getNetwork()).chainId;
    });

    beforeEach(async function () {
      // Mint some tokens
      await nativeLbtc.connect(minter).mint(signer1.address, 100_000_000n);
    });

    afterEach(async function () {
      await snapshot.restore();
    });

    it('should transfer funds with permit', async function () {
      // generate permit signature
      const { v, r, s } = await generatePermitSignature(
        nativeLbtc.address,
        signer1,
        signer2.address,
        10_000n,
        timestamp + 100,
        chainId,
        0,
        (await nativeLbtc.eip712Domain()).name
      );

      await nativeLbtc.permit(signer1.address, signer2.address, 10_000n, timestamp + 100, v, r, s);

      // check allowance
      expect(await nativeLbtc.allowance(signer1.address, signer2.address)).to.equal(10_000n);

      // check transferFrom
      await nativeLbtc.connect(signer2).transferFrom(signer1.address, signer3.address, 10_000n);
      expect(await nativeLbtc.balanceOf(signer3.address)).to.equal(10_000n);

      // check nonce is incremented
      expect(await nativeLbtc.nonces(signer1.address)).to.equal(1);
    });

    describe("fail if permit params don't match the signature", function () {
      let v: number;
      let r: string;
      let s: string;

      before(async function () {
        // generate permit signature
        const signature = await generatePermitSignature(
          nativeLbtc.address,
          signer1,
          signer2.address,
          10_000n,
          timestamp + 100,
          chainId,
          0,
          (await nativeLbtc.eip712Domain()).name
        );
        v = signature.v;
        r = signature.r;
        s = signature.s;
      });

      const params: [() => string, () => string, bigint, () => number, string][] = [
        [() => signer1.address, () => signer3.address, 10_000n, () => timestamp + 100, 'is sensitive to wrong spender'],
        [() => signer3.address, () => signer2.address, 10_000n, () => timestamp + 100, 'is sensitive to wrong signer'],
        [
          () => signer1.address,
          () => signer2.address,
          10_000n,
          () => timestamp + 200,
          'is sensitive to wrong deadline'
        ],
        [() => signer1.address, () => signer2.address, 1n, () => timestamp + 100, 'is sensitive to wrong value']
      ];

      params.forEach(async function ([signer, spender, value, deadline, label]) {
        it(label, async function () {
          // prettier-ignore
          await expect(nativeLbtc.permit(signer(), spender(), value, deadline(), v, r, s))
            .to.be.revertedWithCustomError(nativeLbtc, 'ERC2612InvalidSigner');
        });
      });
    });

    describe("fail if signature don't match permit params", function () {
      // generate permit signature
      const signaturesData: [() => Signer, () => string, bigint, () => number, () => bigint, number, string][] = [
        [
          () => signer3,
          () => signer2.address,
          10_000n,
          () => timestamp + 100,
          () => chainId,
          0,
          'is sensitive to wrong signer'
        ],
        [
          () => signer1,
          () => signer3.address,
          10_000n,
          () => timestamp + 100,
          () => chainId,
          0,
          'is sensitive to wrong spender'
        ],
        [
          () => signer1,
          () => signer2.address,
          1n,
          () => timestamp + 100,
          () => chainId,
          0,
          'is sensitive to wrong value'
        ],
        [
          () => signer1,
          () => signer2.address,
          10_000n,
          () => timestamp + 1,
          () => chainId,
          0,
          'is sensitive to wrong deadline'
        ],
        [
          () => signer1,
          () => signer2.address,
          10_000n,
          () => timestamp + 100,
          () => 1234n,
          0,
          'is sensitive to wrong chainId'
        ],
        [
          () => signer1,
          () => signer2.address,
          1n,
          () => timestamp + 100,
          () => chainId,
          1,
          'is sensitive to wrong nonce'
        ]
      ];
      signaturesData.forEach(async ([signer, spender, value, deadline, chainId, nonce, label]) => {
        it(label, async () => {
          const { v, r, s } = await generatePermitSignature(
            nativeLbtc.address,
            signer(),
            spender(),
            value,
            deadline(),
            chainId(),
            nonce,
            (await nativeLbtc.eip712Domain()).name
          );
          // prettier-ignore
          await expect(nativeLbtc.permit(signer1, signer2.address, 10_000n, timestamp + 100, v, r, s))
            .to.be.revertedWithCustomError(nativeLbtc, 'ERC2612InvalidSigner');
        });
      });
    });
  });

  describe('Burn and Transfer', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    it('burn() minter can burn accounts tokens', async function () {
      const balance = randomBigInt(8);
      const recipient = signer1;
      await nativeLbtc.connect(minter).mint(recipient.address, balance);
      expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(balance);

      const amount = balance / 3n;
      const totalSupplyBefore = await nativeLbtc.totalSupply();
      const tx = await nativeLbtc.connect(minter)['burn(address,uint256)'](recipient.address, amount);
      await expect(tx).changeTokenBalance(nativeLbtc, recipient, -amount);
      const totalSupplyAfter = await nativeLbtc.totalSupply();
      expect(totalSupplyBefore - totalSupplyAfter).to.be.eq(amount);
    });

    it('burn() reverts when called by not a minter', async function () {
      const balance = randomBigInt(8);
      const recipient = signer1;
      await nativeLbtc.connect(minter).mint(recipient.address, balance);
      expect(await nativeLbtc.balanceOf(recipient)).to.be.eq(balance);

      const amount = balance / 3n;
      // prettier-ignore
      await expect(nativeLbtc.connect(signer2)['burn(address,uint256)'](recipient.address, amount))
        .to.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount')
        .withArgs(signer2.address, await nativeLbtc.MINTER_ROLE());
    });
  });

  describe('Mint rate limits', function () {
    const KNOWN_LIMIT = e18;
    const limitWindow = BigInt(DAY);
    const limitConfig = { limit: KNOWN_LIMIT, window: limitWindow };
    const maxMintFee = 1_000n;
    const redeemCommission = 1_000n;
    const p2wpkh = '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03';
    let rateLimits: RateLimitsV2;
    let rateLimitsSnapshot: SnapshotRestorer;

    before(async function () {
      await snapshot.restore();
      await assetRouter.connect(owner).setRoute(nativeLbtcBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
      await assetRouter.connect(operator).setMaxMintCommission(nativeLbtc.address, maxMintFee);
      await ratioFeed.setRatio(e18);
      rateLimits = RateLimitsV2__factory.connect(nativeLbtc.address, owner);
      rateLimitsSnapshot = await takeSnapshot();
    });

    describe('Minter bucket', function () {
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, limitConfig);
      });

      it('mint() succeeds when the amount equals the rate limit', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(minter).mint(signer1.address, KNOWN_LIMIT))
          .to.changeTokenBalance(nativeLbtc, signer1, KNOWN_LIMIT);
      });

      it('mint() reverts when the amount is the rate limit + 1', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(minter).mint(signer1.address, KNOWN_LIMIT + 1n))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(KNOWN_LIMIT + 1n, KNOWN_LIMIT, KNOWN_LIMIT);
      });

      it('batchMint() succeeds when the total of all payloads equals the rate limit', async function () {
        const half = KNOWN_LIMIT / 2n;
        await expect(
          nativeLbtc.connect(minter).batchMint([signer1.address, signer2.address], [half, KNOWN_LIMIT - half])
        ).to.changeTokenBalances(nativeLbtc, [signer1, signer2], [half, KNOWN_LIMIT - half]);
      });

      it('batchMint() reverts when the total of all payloads is the rate limit + 1', async function () {
        const half = KNOWN_LIMIT / 2n;
        await expect(
          nativeLbtc.connect(minter).batchMint([signer1.address, signer2.address], [half, KNOWN_LIMIT - half + 1n])
        ).to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded');
      });

      it('mintV1() is unaffected when the minter bucket is spent', async function () {
        await nativeLbtc.connect(minter).mint(signer1.address, KNOWN_LIMIT);
        const amount = randomBigInt(8);
        const { payload, proof } = await defaultData(signer2, amount);
        await expect(nativeLbtc.mintV1(payload, proof)).to.changeTokenBalance(nativeLbtc, signer2, amount);
      });
    });

    describe('AssetRouter bucket', function () {
      const redeemAmount = randomBigInt(8);
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await assetRouter.connect(owner).changeToNativeCommission(nativeLbtc.address, redeemCommission);
        await nativeLbtc.connect(minter).mint(signer1.address, redeemAmount);
      });

      it('redeemForBtc() succeeds when the minted fee equals the rate limit', async function () {
        await nativeLbtc
          .connect(owner)
          .setMinterLimit(assetRouter.address, { limit: redeemCommission, window: limitWindow });
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2wpkh, redeemAmount))
          .to.changeTokenBalance(nativeLbtc, treasury, redeemCommission);
      });

      it('redeemForBtc() reverts when the minted fee is the rate limit + 1', async function () {
        await nativeLbtc
          .connect(owner)
          .setMinterLimit(assetRouter.address, { limit: redeemCommission - 1n, window: limitWindow });
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).redeemForBtc(p2wpkh, redeemAmount))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(redeemCommission, redeemCommission - 1n, redeemCommission - 1n);
      });
    });

    describe('NativeLBTC bucket', function () {
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await nativeLbtc.connect(owner).setMinterLimit(nativeLbtc.address, limitConfig);
      });

      it('mintV1() succeeds when the deposit amount equals the rate limit', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT);
        await expect(nativeLbtc.mintV1(payload, proof)).to.changeTokenBalance(nativeLbtc, signer1, KNOWN_LIMIT);
      });

      it('mintV1() reverts when the deposit amount is the rate limit + 1', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT + 1n);
        // prettier-ignore
        await expect(nativeLbtc.mintV1(payload, proof))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(KNOWN_LIMIT + 1n, KNOWN_LIMIT, KNOWN_LIMIT);
      });

      it('batchMintV1() succeeds when the total of all payloads equals the rate limit', async function () {
        const half = KNOWN_LIMIT / 2n;
        const first = await defaultData(signer1, half);
        const second = await defaultData(signer2, KNOWN_LIMIT - half);
        // prettier-ignore
        await expect(nativeLbtc.batchMintV1([first.payload, second.payload], [first.proof, second.proof]))
          .to.changeTokenBalances(nativeLbtc, [signer1, signer2], [half, KNOWN_LIMIT - half]);
      });

      it('batchMintV1() reverts when the total of all payloads is the rate limit + 1', async function () {
        const half = KNOWN_LIMIT / 2n;
        const first = await defaultData(signer1, half);
        const second = await defaultData(signer2, KNOWN_LIMIT - half + 1n);
        await expect(
          nativeLbtc.batchMintV1([first.payload, second.payload], [first.proof, second.proof])
        ).to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded');
      });

      it('mintV1WithFee() succeeds when the deposit amount equals the rate limit', async function () {
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(
          signer1,
          KNOWN_LIMIT,
          maxMintFee
        );
        // prettier-ignore
        await expect(nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload!, userSignature!))
          .to.changeTokenBalances(nativeLbtc, [signer1, treasury], [KNOWN_LIMIT - maxMintFee, maxMintFee]);
      });

      it('mintV1WithFee() reverts when the deposit amount is the rate limit + 1', async function () {
        const { payload, proof, feeApprovalPayload, userSignature } = await defaultData(
          signer1,
          KNOWN_LIMIT + 1n,
          maxMintFee
        );
        await expect(
          nativeLbtc.connect(claimer).mintV1WithFee(payload, proof, feeApprovalPayload!, userSignature!)
        ).to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded');
      });

      it('mint() is unaffected when the contract bucket is spent', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT);
        await nativeLbtc.mintV1(payload, proof);
        const amount = randomBigInt(8);
        // prettier-ignore
        await expect(nativeLbtc.connect(minter).mint(signer2.address, amount))
          .to.changeTokenBalance(nativeLbtc, signer2, amount);
      });
    });

    describe('Limit recovery', function () {
      const recoveryLimit = 1000n;
      const recoveryWindow = 1_000_000;
      const recoveryHalf = recoveryLimit / 2n;
      let last: number;

      before(async function () {
        await rateLimitsSnapshot.restore();
        await nativeLbtc
          .connect(owner)
          .setMinterLimit(minter.address, { limit: recoveryLimit, window: recoveryWindow });
      });

      it('mint() spends half of the limit and leaves half available', async function () {
        await nativeLbtc.connect(minter).mint(signer1.address, recoveryHalf);
        last = await time.latest();
        const [, , , remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(remaining).to.equal(recoveryHalf);
      });

      it('mint() spends the rest and leaves nothing available', async function () {
        await nativeLbtc.connect(minter).mint(signer1.address, recoveryHalf);
        last = await time.latest();
        const [, , , remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(remaining).to.equal(0n);
      });

      it('mint() spends half again after half a window has elapsed', async function () {
        await time.setNextBlockTimestamp(last + recoveryWindow / 2);
        await nativeLbtc.connect(minter).mint(signer1.address, recoveryHalf);
        last = await time.latest();
        const [, , , remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(remaining).to.equal(0n);
      });

      it('mint() spends half again after a full window has elapsed', async function () {
        await time.setNextBlockTimestamp(last + recoveryWindow);
        await nativeLbtc.connect(minter).mint(signer1.address, recoveryHalf);
        last = await time.latest();
        const [, , , remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(remaining).to.equal(recoveryHalf);
      });

      it('getMinterLimit() reports the limit fully recovered after another half window', async function () {
        await time.increaseTo(last + recoveryWindow / 2);
        const [, , amountInFlight, remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(amountInFlight).to.equal(0n);
        expect(remaining).to.equal(recoveryLimit);
      });
    });

    describe('setMinterLimit', function () {
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
      });

      it('setMinterLimit() clears the limit when the limit is 0', async function () {
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, limitConfig);
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: 0n, window: limitWindow }))
          .to.emit(nativeLbtc, 'MinterLimitSet').withArgs(minter.address, 0n, 0n);
        const [limit, window, amountInFlight, remaining] = await nativeLbtc.getMinterLimit(minter.address);
        expect(limit).to.equal(0n);
        expect(window).to.equal(0n);
        expect(amountInFlight).to.equal(0n);
        expect(remaining).to.equal(0n);
      });

      it('mint() reverts when the limit has been cleared to 0', async function () {
        await nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: 0n, window: limitWindow });
        // prettier-ignore
        await expect(nativeLbtc.connect(minter).mint(signer1.address, 1n))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitNotConfigured');
      });

      it('setMinterLimit() reverts when the window is 0', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(owner).setMinterLimit(minter.address, { limit: KNOWN_LIMIT, window: 0n }))
          .to.be.revertedWithCustomError(rateLimits, 'MalformedRateLimit');
      });

      it('setMinterLimit() reverts when called by not a manager', async function () {
        // prettier-ignore
        await expect(nativeLbtc.connect(signer1).setMinterLimit(minter.address, limitConfig))
          .to.be.revertedWithCustomError(nativeLbtc, 'AccessControlUnauthorizedAccount').withArgs(signer1.address, await nativeLbtc.MANAGER_ROLE());
      });
    });
  });
});
