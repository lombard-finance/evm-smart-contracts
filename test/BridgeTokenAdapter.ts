import { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { SnapshotRestorer, takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  BITCOIN_CHAIN_ID,
  BITCOIN_NATIVE_COIN,
  BTC_STAKING_MODULE_ADDRESS,
  calculateStorageSlot,
  CHAIN_ID,
  DefaultData,
  deployContract,
  DEPOSIT_BTC_ACTION_V0,
  DEPOSIT_BTC_ACTION_V1,
  e18,
  encode,
  getGMPPayload,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  LEDGER_CALLER,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  MINT_SELECTOR,
  NEW_VALSET,
  randomBigInt,
  rawSign,
  REDEEM_FROM_NATIVE_TOKEN_SELECTOR,
  signDepositBtcV0Payload,
  signDepositBtcV1Payload,
  Signer,
  signPayload,
  UNLIMITED_MINTER_CONFIG
} from './helpers';
import {
  AssetRouter,
  BasculeV3,
  Consortium,
  Mailbox,
  BridgeTokenAdapter,
  RatioFeedMock,
  BridgeTokenMock,
  BridgeV2,
  RateLimitsV2,
  RateLimitsV2__factory
} from '../typechain-types';
import { GMPUtils } from '../typechain-types/contracts/gmp/IHandler';
import { Addressable as EthersAddressable, BytesLike } from 'ethers';

const REDEEM_FOR_BTC_MIN_AMOUNT = randomBigInt(4);

const reverseTxid = (txid: BytesLike) => {
  const nonPrefixed = txid.toString().replace('0x', '');
  let res = '';
  for (let i = nonPrefixed.length; i > 0; i -= 2) {
    res += nonPrefixed.slice(i - 2, i);
  }

  return '0x' + res;
};

describe('BridgeTokenAdapter', function () {
  let _: Signer,
    owner: Signer,
    treasury: Signer,
    operator: Signer,
    minter: Signer,
    pauser: Signer,
    reporter: Signer,
    notary1: Signer,
    notary2: Signer,
    signer1: Signer,
    signer2: Signer,
    signer3: Signer,
    trustedSigner: Signer;
  let bridgeTokenAdapter: BridgeTokenAdapter & Addressable;
  let bridgeTokenAdapterBytes: string;
  let bascule: BasculeV3;
  let snapshot: SnapshotRestorer;
  let consortium: Consortium & Addressable;
  const toNativeCommission = 1000;
  let mailbox: Mailbox & Addressable;
  let ratioFeed: RatioFeedMock & Addressable;
  let assetRouter: AssetRouter & Addressable;
  let bridgeToken: BridgeTokenMock;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });

    [
      _,
      owner,
      treasury,
      operator,
      minter,
      pauser,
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

    bridgeToken = await deployContract<BridgeTokenMock>('BridgeTokenMock', [], false);
    bridgeTokenAdapter = await deployContract<BridgeTokenAdapter & Addressable>(
      'BridgeTokenAdapter',
      [
        await consortium.getAddress(),
        treasury.address,
        owner.address,
        0n, //owner delay
        await bridgeToken.getAddress()
      ],
      true,
      true
    );
    await bridgeToken.migrateBridgeRole(bridgeTokenAdapter);
    bridgeTokenAdapter.address = await bridgeTokenAdapter.getAddress();
    bridgeTokenAdapterBytes = encode(['address'], [bridgeTokenAdapter.address]);

    // Roles
    await bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.MANAGER_ROLE(), owner);
    await bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.MINTER_ROLE(), minter);
    await bridgeTokenAdapter.connect(owner).setMinterLimit(minter.address, UNLIMITED_MINTER_CONFIG);
    await bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.PAUSER_ROLE(), pauser);

    bascule = await deployContract<BasculeV3>(
      'BasculeV3',
      [owner.address, pauser.address, reporter.address, bridgeTokenAdapter.address, 100, trustedSigner.address],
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
    await assetRouter.connect(owner).changeOracle(bridgeTokenAdapter.address, ratioFeed.address);
    await assetRouter.connect(owner).changeToNativeCommission(bridgeTokenAdapter.address, toNativeCommission);
    assetRouter.address = await assetRouter.getAddress();
    await assetRouter.connect(owner).grantRole(await assetRouter.OPERATOR_ROLE(), operator);
    await assetRouter.connect(owner).grantRole(await assetRouter.CLAIMER_ROLE(), bridgeTokenAdapter.address);
    await mailbox.connect(owner).setSenderConfig(assetRouter.address, 500, true);
    await bridgeTokenAdapter.connect(owner).changeAssetRouter(assetRouter.address);
    await bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.MINTER_ROLE(), assetRouter.address);
    await bridgeTokenAdapter.connect(owner).setMinterLimit(assetRouter.address, UNLIMITED_MINTER_CONFIG);
    await bridgeTokenAdapter.connect(owner).setMinterLimit(bridgeTokenAdapter.address, UNLIMITED_MINTER_CONFIG);

    await assetRouter
      .connect(owner)
      ['changeRedeemForBtcMinAmount(address,uint256)'](bridgeTokenAdapter.address, REDEEM_FOR_BTC_MIN_AMOUNT);

    snapshot = await takeSnapshot();
  });

  it('Verify storage slot and consortium inside', async () => {
    const slot = calculateStorageSlot('lombardfinance.storage.BridgeTokenAdapter');
    const storage = await ethers.provider.getStorage(bridgeTokenAdapter, slot);
    expect(storage).to.be.eq(encode(['address'], [consortium.address]));
  });

  describe('Setters and getters', function () {
    describe('View functions', function () {
      before(async function () {
        await snapshot.restore();
      });

      it('owner()', async function () {
        expect(await bridgeTokenAdapter.owner()).to.equal(owner.address);
      });

      it('getTreasury()', async function () {
        expect(await bridgeTokenAdapter.getTreasury()).to.equal(treasury.address);
      });

      it('getConsortium()', async function () {
        expect(await bridgeTokenAdapter.getConsortium()).to.equal(await consortium.getAddress());
      });

      it('getBascule() is not set by default', async function () {
        expect(await bridgeTokenAdapter.getBascule()).to.be.equal(ethers.ZeroAddress);
      });

      it('isNative() true', async function () {
        expect(await bridgeTokenAdapter.isNative()).to.be.true;
      });
    });

    describe('Pause', function () {
      beforeEach(async function () {
        await snapshot.restore();
      });

      it('Adapter is not paused by default', async function () {
        expect(await bridgeTokenAdapter.paused()).to.be.false;
      });

      it('pause() pauser can set on pause', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(pauser).pause())
          .to.emit(bridgeTokenAdapter, 'Paused')
          .withArgs(pauser.address);
        expect(await bridgeTokenAdapter.paused()).to.be.true;
      });

      it('changePauser() owner can change pauser', async function () {
        const newPauser = signer1;
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.PAUSER_ROLE(), newPauser))
          .to.emit(bridgeTokenAdapter, 'RoleGranted')
          .withArgs(await bridgeTokenAdapter.PAUSER_ROLE(), newPauser.address, owner.address);
        await bridgeTokenAdapter.connect(signer1).pause();
      });

      it('pause() reverts when called by not an pauser', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(owner).pause())
          .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
          .withArgs(owner.address, await bridgeTokenAdapter.PAUSER_ROLE());
      });

      it('unpause() manager turns off enforced pause', async function () {
        // the same role that unpauses the LBTC tokens; admin rights are not needed
        const managerRole = await bridgeTokenAdapter.MANAGER_ROLE();
        await bridgeTokenAdapter.connect(owner).grantRole(managerRole, signer1);
        await bridgeTokenAdapter.connect(pauser).pause();
        expect(await bridgeTokenAdapter.paused()).to.be.true;

        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).unpause())
          .to.emit(bridgeTokenAdapter, 'Unpaused')
          .withArgs(signer1.address);
        expect(await bridgeTokenAdapter.paused()).to.be.false;
        await bridgeTokenAdapter.connect(owner).revokeRole(managerRole, signer1);
      });

      it('unpause() reverts when called by not a manager', async function () {
        const managerRole = await bridgeTokenAdapter.MANAGER_ROLE();
        await bridgeTokenAdapter.connect(pauser).pause();
        expect(await bridgeTokenAdapter.paused()).to.be.true;

        // neither the pauser nor an admin without the manager role may clear it
        await bridgeTokenAdapter.connect(owner).revokeRole(managerRole, owner);
        for (const caller of [pauser, owner]) {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(caller).unpause())
            .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
            .withArgs(caller.address, managerRole);
        }
        await bridgeTokenAdapter.connect(owner).grantRole(managerRole, owner);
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
          name: 'Pauser',
          role: async () => await bridgeTokenAdapter.PAUSER_ROLE(),
          defaultAccount: () => pauser
        },
        {
          name: 'Minter',
          role: async () => await bridgeTokenAdapter.MINTER_ROLE(),
          defaultAccount: () => minter
        }
      ];

      roles.forEach(function (role) {
        it(`${role.name}: hasRole is false by default`, async function () {
          expect(await bridgeTokenAdapter.hasRole(await role.role(), newRole.address)).to.be.false;
        });

        it(`${role.name}: grantRole() owner can assign new ${role.name}`, async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(owner).grantRole(await role.role(), newRole.address))
            .to.emit(bridgeTokenAdapter, 'RoleGranted')
            .withArgs(await role.role(), newRole.address, owner.address);
          expect(await bridgeTokenAdapter.hasRole(await role.role(), newRole.address)).to.be.true;
        });

        it(`${role.name}: there could be more than one ${role.name}`, async function () {
          expect(await bridgeTokenAdapter.hasRole(await role.role(), role.defaultAccount())).to.be.true;
        });

        it(`${role.name}: revokeRole() owner can revoke role`, async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(owner).revokeRole(await role.role(), newRole.address))
            .to.emit(bridgeTokenAdapter, 'RoleRevoked')
            .withArgs(await role.role(), newRole.address, owner.address);
          expect(await bridgeTokenAdapter.hasRole(await role.role(), newRole.address)).to.be.false;
        });

        it(`${role.name} other accounts not affected`, async function () {
          expect(await bridgeTokenAdapter.hasRole(await role.role(), role.defaultAccount())).to.be.true;
        });
      });

      it('grantRole() reverts when called by not an owner', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).grantRole(await bridgeTokenAdapter.PAUSER_ROLE(), signer1))
          .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
      });

      it('revokeRole() reverts when called by not an owner', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).revokeRole(await bridgeTokenAdapter.PAUSER_ROLE(), pauser))
          .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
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
          getter: 'getBascule',
          event: 'BasculeChanged',
          defaultAccount: () => ethers.ZeroAddress,
          canBeZero: true
        },
        {
          name: 'Consortium',
          setter: 'changeConsortium',
          getter: 'getConsortium',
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
          await expect(bridgeTokenAdapter.connect(owner)[role.setter](newRole))
            .to.emit(bridgeTokenAdapter, role.event)
            .withArgs(role.defaultAccount(), newRole.address);
        });

        it(`${role.getter}() returns new ${role.name}`, async function () {
          // @ts-ignore
          expect(await bridgeTokenAdapter[role.getter]()).to.be.equal(newRole);
        });

        it(`${role.setter}() reverts when called by not an owner`, async function () {
          // @ts-ignore
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(newRole)[role.setter](ethers.Wallet.createRandom().address))
            .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, '0x0000000000000000000000000000000000000000000000000000000000000000');
        });

        if (!role.canBeZero) {
          it(`${role.setter}() reverts when set to 0 address`, async function () {
            // @ts-ignore
            // prettier-ignore
            await expect(bridgeTokenAdapter.connect(owner)[role.setter](ethers.ZeroAddress))
              .to.revertedWithCustomError(bridgeTokenAdapter, 'ZeroAddress');
          });
        }
      });
    });

    describe('Fees', function () {
      before(async function () {
        await snapshot.restore();
      });

      it('getRedeemFee() is always 0', async function () {
        expect(await bridgeTokenAdapter.getRedeemFee()).to.be.eq(0n);
      });

      it('getDepositFee() returns the deposit fee from the asset router', async function () {
        const fee = randomBigInt(4);
        // a fee must stay within half of the request minimum, on a token the router routes
        await assetRouter.connect(owner).changeMinRequestAmount(fee * 2n);
        await assetRouter
          .connect(owner)
          .setRoute(bridgeTokenAdapterBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        // prettier-ignore
        await expect(assetRouter.connect(owner).changeDepositFee(bridgeTokenAdapter.address, fee))
          .to.emit(assetRouter, 'AssetRouter_DepositFeeChanged')
          .withArgs(bridgeTokenAdapter.address, 0n, fee);
        expect(await bridgeTokenAdapter.getDepositFee()).to.be.eq(fee);
        // later suites mint against this state, so leave the fee disabled
        await assetRouter.connect(owner).changeDepositFee(bridgeTokenAdapter.address, 0n);
        expect(await bridgeTokenAdapter.getDepositFee()).to.be.eq(0n);
      });

      it('getDepositFee() is 0 while no asset router is set', async function () {
        await bridgeTokenAdapter.connect(owner).changeAssetRouter(ethers.ZeroAddress);
        expect(await bridgeTokenAdapter.getDepositFee()).to.be.eq(0n);
        await bridgeTokenAdapter.connect(owner).changeAssetRouter(assetRouter.address);
      });

      it('getRedeemFee() reverts with AssetRouterNotSet while no asset router is set', async function () {
        await bridgeTokenAdapter.connect(owner).changeAssetRouter(ethers.ZeroAddress);
        // prettier-ignore
        await expect(bridgeTokenAdapter.getRedeemFee())
          .to.be.revertedWithCustomError(bridgeTokenAdapter, 'AssetRouterNotSet');
        await bridgeTokenAdapter.connect(owner).changeAssetRouter(assetRouter.address);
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

    async function defaultData(
      recipient: EthersAddressable = signer1,
      amount: bigint = randomBigInt(8),
      cutV: boolean = false
    ): Promise<DefaultData> {
      const txid = encode(['uint256'], [randomBigInt(8)]);
      const { payload, payloadHash, proof } = await signDepositBtcV1Payload(
        [notary1, notary2],
        [true, true],
        CHAIN_ID,
        await recipient.getAddress(),
        amount,
        txid,
        await bridgeTokenAdapter.getAddress()
      );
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
        depositId,
        cubistProof,
        txid
      } as unknown as DefaultData;
    }

    describe('Anyone can mint with valid payload', function () {
      args.forEach(function (arg) {
        it(`mintV1() ${arg.name}`, async function () {
          const totalSupplyBefore = await bridgeToken.totalSupply();
          const recipient = arg.recipient().address;
          const amount = arg.amount;
          const txid = encode(['uint256'], [randomBigInt(32)]);
          const { payload, payloadHash, proof } = await signDepositBtcV1Payload(
            [notary1, notary2],
            [true, true],
            CHAIN_ID,
            recipient,
            amount,
            txid,
            await bridgeTokenAdapter.getAddress()
          );

          const sender = arg.msgSender();
          // @ts-ignore
          const tx = await bridgeTokenAdapter.connect(sender).mintV1(payload, proof);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(recipient, payloadHash, payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Transfer')
            .withArgs(ethers.ZeroAddress, recipient, amount);
          await expect(tx).to.changeTokenBalance(bridgeToken, recipient, amount);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Mint')
            .withArgs(recipient, amount, ethers.ZeroAddress, 0, reverseTxid(txid), 0);
          const totalSupplyAfter = await bridgeToken.totalSupply();
          expect(totalSupplyAfter - totalSupplyBefore).to.be.eq(amount);
        });
      });

      it('mintV1() when bascule is enabled', async function () {
        await bridgeTokenAdapter.connect(owner).changeBascule(await bascule.getAddress());
        const totalSupplyBefore = await bridgeToken.totalSupply();

        const recipient = signer2;
        const amount = randomBigInt(8);
        const { payload, proof, depositId, cubistProof, txid } = await defaultData(recipient, amount);

        // report deposit
        const reportId = ethers.randomBytes(32);
        // prettier-ignore
        await expect(bascule.connect(reporter).reportDeposits(reportId, [depositId], [cubistProof]))
          .to.emit(bascule, 'DepositsReported')
          .withArgs(reportId, 1);

        // @ts-ignore
        const tx = bridgeTokenAdapter.connect(signer1)['mintV1(bytes,bytes)'](payload, proof);
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Transfer')
          .withArgs(ethers.ZeroAddress, recipient, amount);
        await expect(tx).to.changeTokenBalance(bridgeToken, recipient, amount);
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Mint')
          .withArgs(recipient, amount, ethers.ZeroAddress, 0, reverseTxid(txid), 0);
        expect(await bascule.depositHistory(depositId)).to.be.eq(2); //WITHDRAWN
        const totalSupplyAfter = await bridgeToken.totalSupply();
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
          tokenAddress: () => bridgeTokenAdapter.address,
          customError: () => [consortium, 'NotEnoughSignatures']
        },
        {
          name: 'invalid signatures',
          signers: () => [signer1, signer2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => bridgeTokenAdapter.address,
          customError: () => [consortium, 'NotEnoughSignatures']
        },
        {
          name: 'invalid destination chain',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: encode(['uint256'], [12345]),
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => bridgeTokenAdapter.address,
          customError: () => [bridgeTokenAdapter, 'WrongChainId']
        },
        {
          name: 'recipient is 0 address',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => ethers.ZeroAddress,
          amount: randomBigInt(8),
          tokenAddress: () => bridgeTokenAdapter.address,
          customError: () => [bridgeTokenAdapter, 'Actions_ZeroAddress']
        },
        {
          name: 'amount is 0',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: 0n,
          tokenAddress: () => bridgeTokenAdapter.address,
          customError: () => [bridgeTokenAdapter, 'ZeroAmount']
        },
        {
          name: 'invalid token address',
          signers: () => [notary1, notary2],
          signatures: [true, true],
          chainId: CHAIN_ID,
          recipient: () => signer1.address,
          amount: randomBigInt(8),
          tokenAddress: () => ethers.Wallet.createRandom().address,
          customError: () => [bridgeTokenAdapter, 'InvalidDestinationToken']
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
          await expect(bridgeTokenAdapter.mintV1(payload, proof))
            //@ts-ignore
            .to.revertedWithCustomError(...arg.customError());
        });
      });

      it('mintV1() reverts when not reported to bascule', async function () {
        await bridgeTokenAdapter.connect(owner).changeBascule(await bascule.getAddress());

        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        // @ts-ignore
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).mintV1(payload, proof))
          .to.be.revertedWithCustomError(bascule, 'WithdrawalFailedValidation');
      });

      it('mintV1() reverts when payload has been used', async function () {
        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        await bridgeTokenAdapter.connect(owner).changeBascule(ethers.ZeroAddress);
        await bridgeTokenAdapter.connect(signer1).mintV1(payload, proof);
        // @ts-ignore
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).mintV1(payload, proof, { gasLimit: 500_000n }))
          .to.be.revertedWithCustomError(bridgeTokenAdapter, 'PayloadAlreadyUsed');
      });

      it('mintV1() reverts when paused', async function () {
        await bridgeTokenAdapter.connect(pauser).pause();
        const { payload, proof } = await defaultData(signer1, randomBigInt(8));
        // @ts-ignore
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(signer1).mintV1(payload, proof))
          .to.be.revertedWithCustomError(bridgeTokenAdapter, 'EnforcedPause');
      });

      it('mintV1() reverts when payload type is invalid', async function () {
        if (await bridgeTokenAdapter.paused()) {
          await bridgeTokenAdapter.connect(owner).unpause();
        }
        const { payload, proof } = await signDepositBtcV0Payload(
          [notary1, notary2],
          [true, true],
          CHAIN_ID,
          signer1.address,
          randomBigInt(8),
          encode(['uint256'], [randomBigInt(8)]) //txId
        );
        // prettier-ignore
        await expect(bridgeTokenAdapter.mintV1(payload, proof))
          .to.revertedWithCustomError(bridgeTokenAdapter, 'InvalidAction')
          .withArgs(DEPOSIT_BTC_ACTION_V1, DEPOSIT_BTC_ACTION_V0);
      });
    });

    // The deposit fee rides on the bridge token's own fee leg of `mint`: one call
    // mints `amount - fee` to the recipient and `fee` to the adapter's treasury.
    describe('Deposit fee', function () {
      const depositFee = 100n;

      beforeEach(async function () {
        await snapshot.restore();
        // a fee must stay within half of the request minimum, on a token the router routes
        await assetRouter.connect(owner).changeMinRequestAmount(depositFee * 10n);
        await assetRouter
          .connect(owner)
          .setRoute(bridgeTokenAdapterBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        await assetRouter.connect(owner).changeDepositFee(bridgeTokenAdapter.address, depositFee);
      });

      it('mintV1() mints amount - fee to the recipient and the fee to treasury', async function () {
        const amount = randomBigInt(8);
        const { payload, payloadHash, proof, txid } = await defaultData(signer1, amount);
        const totalSupplyBefore = await bridgeToken.totalSupply();

        // @ts-ignore
        const tx = await bridgeTokenAdapter.connect(signer2).mintV1(payload, proof);
        await expect(tx)
          .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
          .withArgs(signer1.address, payloadHash, payload);
        await expect(tx).to.emit(bridgeTokenAdapter, 'DepositFeeCharged').withArgs(signer1.address, depositFee);
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Mint')
          .withArgs(signer1.address, amount - depositFee, treasury.address, depositFee, reverseTxid(txid), 0);
        await expect(tx).to.changeTokenBalances(bridgeToken, [signer1, treasury], [amount - depositFee, depositFee]);
        // the supply still grows by the full deposit
        expect((await bridgeToken.totalSupply()) - totalSupplyBefore).to.be.eq(amount);
      });

      it('batchMintV1() charges the fee on every payload', async function () {
        const amounts = [randomBigInt(8), randomBigInt(8)];
        const first = await defaultData(signer1, amounts[0]);
        const second = await defaultData(signer2, amounts[1]);

        const tx = await bridgeTokenAdapter
          .connect(signer1)
          .batchMintV1([first.payload, second.payload], [first.proof, second.proof]);
        await expect(tx).to.not.emit(bridgeTokenAdapter, 'BatchMintSkipped');
        await expect(tx).to.changeTokenBalances(
          bridgeToken,
          [signer1, signer2, treasury],
          [amounts[0] - depositFee, amounts[1] - depositFee, depositFee * 2n]
        );
      });

      [
        { name: 'below', amount: depositFee - 40n },
        { name: 'equal to', amount: depositFee }
      ].forEach(({ name, amount }) => {
        it(`mintV1() sends a deposit ${name} the fee to treasury whole and consumes the payload`, async function () {
          const { payload, payloadHash, proof, txid } = await defaultData(signer1, amount);
          const totalSupplyBefore = await bridgeToken.totalSupply();

          // @ts-ignore
          const tx = await bridgeTokenAdapter.connect(signer2).mintV1(payload, proof);
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer1.address, payloadHash, payload);
          await expect(tx).to.emit(bridgeTokenAdapter, 'DepositFeeCharged').withArgs(signer1.address, amount);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Mint')
            .withArgs(signer1.address, 0n, treasury.address, amount, reverseTxid(txid), 0);
          await expect(tx).to.changeTokenBalances(bridgeToken, [signer1, treasury], [0n, amount]);
          expect((await bridgeToken.totalSupply()) - totalSupplyBefore).to.be.eq(amount);

          // @ts-ignore
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(signer1).mintV1(payload, proof))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'PayloadAlreadyUsed');
        });
      });

      it('mintV1() charges nothing once the fee is reset to 0', async function () {
        await assetRouter.connect(owner).changeDepositFee(bridgeTokenAdapter.address, 0n);
        const amount = randomBigInt(8);
        const { payload, proof, txid } = await defaultData(signer1, amount);
        // @ts-ignore
        const tx = await bridgeTokenAdapter.connect(signer1).mintV1(payload, proof);
        await expect(tx).to.not.emit(bridgeTokenAdapter, 'DepositFeeCharged');
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Mint')
          .withArgs(signer1.address, amount, ethers.ZeroAddress, 0, reverseTxid(txid), 0);
        await expect(tx).to.changeTokenBalances(bridgeToken, [signer1, treasury], [amount, 0n]);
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
          const tx = await bridgeTokenAdapter
            .connect(minter)
            .batchMint([signer1.address, signer2.address, signer3.address], [amount1, amount2, amount3]);
          await expect(tx).changeTokenBalances(bridgeToken, [signer1, signer2, signer3], [amount1, amount2, amount3]);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Mint')
            .withArgs(signer1, amount1, ethers.ZeroAddress, 0, ethers.ZeroHash, ethers.MaxUint256);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Mint')
            .withArgs(signer2, amount2, ethers.ZeroAddress, 0, ethers.ZeroHash, ethers.MaxUint256);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeToken, 'Mint')
            .withArgs(signer3, amount3, ethers.ZeroAddress, 0, ethers.ZeroHash, ethers.MaxUint256);
        });

        it('batchMint() reverts when count of signers is less than amounts', async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(minter).batchMint([signer1.address], [amount1, amount2]))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'NonEqualLength');
        });

        it('batchMint() reverts when count of signers is less than amounts', async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(minter).batchMint([signer1.address, signer2.address], [amount1]))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'NonEqualLength');
        });

        it('batchMint() reverts when called by not a minter', async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(signer1).batchMint([signer1.address], [amount1]))
            .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, await bridgeTokenAdapter.MINTER_ROLE());
        });

        it('batchMint() reverts when paused', async function () {
          await bridgeTokenAdapter.connect(pauser).pause();
          // prettier-ignore
          await expect(
            bridgeTokenAdapter
              .connect(minter)
              .batchMint([signer1.address, signer2.address, signer3.address], [amount1, amount2, amount3])
          )
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'EnforcedPause');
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
          const tx = await bridgeTokenAdapter
            .connect(signer1)
            .batchMintV1([data1.payload, data2.payload, data3.payload], [data1.proof, data2.proof, data3.proof]);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer1, data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer2, data2.payloadHash, data2.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer3, data3.payloadHash, data3.payload);
          await expect(tx).changeTokenBalances(bridgeToken, [signer1, signer2, signer3], [amount1, amount2, amount3]);
        });

        it('batchMintV1() skips used payloads', async function () {
          const tx = await bridgeTokenAdapter
            .connect(signer1)
            .batchMintV1(
              [data1.payload, data1.payload, data2.payload, data2.payload],
              [data1.proof, data1.proof, data2.proof, data2.proof]
            );
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer1, data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'BatchMintSkipped')
            .withArgs(data1.payloadHash, data1.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'MintProofConsumed')
            .withArgs(signer2, data2.payloadHash, data2.payload);
          // prettier-ignore
          await expect(tx)
            .to.emit(bridgeTokenAdapter, 'BatchMintSkipped')
            .withArgs(data2.payloadHash, data2.payload);
          await expect(tx).changeTokenBalances(bridgeToken, [signer1, signer2], [amount1, amount2]);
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
            bridgeTokenAdapter
              .connect(signer1)
              .batchMintV1([data1.payload, data2.payload, payload], [data1.proof, data2.proof, proof])
          )
            .to.revertedWithCustomError(bridgeTokenAdapter, 'InvalidAction')
            .withArgs(DEPOSIT_BTC_ACTION_V1, DEPOSIT_BTC_ACTION_V0);
        });

        it('batchMintV1() reverts when there is less payloads than proofs', async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(signer1).batchMintV1([data1.payload], [data1.proof, data2.proof]))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'NonEqualLength');
        });

        it('batchMintV1() reverts when there is more payloads than proofs', async function () {
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(signer1).batchMintV1([data1.payload, data2.payload], [data1.proof]))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'NonEqualLength');
        });

        it('batchMintV1() reverts when paused', async function () {
          await bridgeTokenAdapter.connect(pauser).pause();
          // prettier-ignore
          await expect(bridgeTokenAdapter.connect(signer1).batchMintV1([data1.payload, data2.payload], [data1.proof, data2.proof]))
            .to.be.revertedWithCustomError(bridgeTokenAdapter, 'EnforcedPause');
        });
      });
    });

    describe('Asset router can mint', function () {
      before(async () => {
        await snapshot.restore();
      });
      it('mint on handle', async () => {
        const amount = 1000;
        await assetRouter.connect(owner).changeMailbox(signer1);

        let body = getPayloadForAction(
          [bridgeTokenAdapterBytes, encode(['address'], [signer2.address]), amount],
          MINT_SELECTOR
        );

        const payload: GMPUtils.PayloadStruct = {
          id: ethers.sha256('0x00'),
          msgPath: ethers.keccak256('0x00'),
          msgNonce: randomBigInt(8),
          msgSender: BTC_STAKING_MODULE_ADDRESS,
          msgRecipient: assetRouter.address,
          msgDestinationCaller: assetRouter.address,
          msgBody: body
        };

        const tx = await assetRouter.connect(signer1).handlePayload(payload);
        await expect(tx).to.changeTokenBalance(bridgeToken, signer2, amount);
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Mint')
          .withArgs(signer2, amount, ethers.ZeroAddress, 0, ethers.ZeroHash, ethers.MaxUint256);
      });
    });

    describe('BridgeV2 integration', function () {
      let bridge: BridgeV2;
      let bridgeAddressBytes: string;
      // let mailboxMock: Signer;

      before(async () => {
        await snapshot.restore();

        bridge = await deployContract<BridgeV2>('BridgeV2', [owner.address, mailbox.address], true, true);
        await bridgeTokenAdapter.connect(owner).grantRole(await bridgeTokenAdapter.MINTER_ROLE(), bridge);
        await bridgeTokenAdapter.connect(owner).setMinterLimit(bridge, UNLIMITED_MINTER_CONFIG);
        bridgeAddressBytes = encode(['address'], [await bridge.getAddress()]);

        // allow some mocked paths
        await bridge.connect(owner).setDestinationBridge(CHAIN_ID, bridgeAddressBytes);
        await bridge
          .connect(owner)
          .addDestinationToken(CHAIN_ID, bridgeTokenAdapter, encode(['address'], [bridgeTokenAdapter.address]));
        await mailbox.connect(owner).enableMessagePath(CHAIN_ID, encode(['address'], [mailbox.address]), 3);
        await mailbox.connect(owner).setSenderConfig(bridge, 388, true);
        // set rate limit to resolve error
        await bridge.connect(owner).setTokenRateLimits(bridgeTokenAdapter, {
          chainId: CHAIN_ID,
          limit: 1_0000_0000,
          window: 1000n
        });
        await bridge.connect(owner).setSenderConfig(signer1, 100_00n, true);
        await bridge.connect(owner).setAllowance(bridgeToken, bridgeTokenAdapter, true);
      });

      it('mint on withdrawals', async () => {
        const amount = 1000;

        const sender = encode(['address'], [signer1.address]);
        const recipient = encode(['address'], [signer1.address]);
        const body = ethers.solidityPacked(
          ['uint8', 'bytes32', 'bytes32', 'bytes32', 'uint256'],
          [await bridge.MSG_VERSION(), encode(['address'], [bridgeTokenAdapter.address]), sender, recipient, amount]
        );

        const payload = getGMPPayload(
          encode(['address'], [mailbox.address]),
          CHAIN_ID,
          CHAIN_ID,
          randomBigInt(8),
          bridgeAddressBytes,
          bridgeAddressBytes,
          ethers.ZeroHash,
          body
        );
        const { proof } = await signPayload([notary1, notary2], [true, true], payload);

        const tx = await mailbox.connect(signer1).deliverAndHandle(payload, proof);
        await expect(tx).to.not.emit(mailbox, 'MessageHandleError');

        // prettier-ignore
        await expect(tx)
          .to.emit(bridge, 'WithdrawFromBridge')
          .withArgs(signer1.address, CHAIN_ID, bridgeTokenAdapter, amount);
        await expect(tx).to.changeTokenBalance(bridgeToken, signer1, amount);
        // prettier-ignore
        await expect(tx)
          .to.emit(bridgeToken, 'Mint')
          .withArgs(signer1, amount, ethers.ZeroAddress, 0, ethers.ZeroHash, ethers.MaxUint256);
      });

      it('burn on deposit', async () => {
        const amount = 1000;
        const recipient = encode(['address'], [signer1.address]);

        await bridgeToken.connect(signer1).approve(bridgeTokenAdapter, amount * 2);

        const fee = await bridge.getFee(signer1);
        const tx = await bridge
          .connect(signer1)
          [
            'deposit(bytes32,address,bytes32,uint256,bytes32)'
          ](CHAIN_ID, bridgeTokenAdapter, recipient, amount, ethers.ZeroHash, { value: fee });
        await expect(tx).to.emit(mailbox, 'MessageSent');
        await expect(tx).to.changeTokenBalance(bridgeToken, signer1, -amount);
      });
    });
  });

  describe('Redeem for BTC', function () {
    describe('Positive cases', function () {
      let nonce = 1;
      before(async function () {
        await snapshot.restore();
        await assetRouter
          .connect(owner)
          .setRoute(bridgeTokenAdapterBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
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
          name: 'fees > 0, ratio = 1 and expectedAmount = minAmount',
          toNativeFee: randomBigInt(4),
          redeemFee: randomBigInt(4),
          expectedAmount: REDEEM_FOR_BTC_MIN_AMOUNT,
          balance: (a: bigint) => a,
          ratio: e18,
          scriptPubKey: '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03',
          isAboveDust: true
        }
      ];

      args.forEach(function (arg) {
        let redeemAmount: bigint;
        let requestAmount: bigint;
        let isAboveDust: boolean;

        it(`calcUnstakeRequestAmount ${arg.name}`, async function () {
          await assetRouter.connect(owner).changeToNativeCommission(bridgeTokenAdapter.address, arg.toNativeFee);
          await ratioFeed.setRatio(arg.ratio);

          redeemAmount = arg.expectedAmount + arg.toNativeFee;
          [requestAmount, isAboveDust] = await assetRouter.calcUnstakeRequestAmount(
            bridgeTokenAdapter.address,
            arg.scriptPubKey,
            redeemAmount
          );
          expect(requestAmount).to.be.closeTo(arg.expectedAmount, 1n);
          expect(isAboveDust).to.be.eq(arg.isAboveDust);
        });

        it(`redeemForBtc() ${arg.name}`, async () => {
          //Burn previous balance
          const balance = await bridgeToken.balanceOf(signer1);
          await bridgeToken.connect(signer1).approve(bridgeTokenAdapter, balance);
          await bridgeToken.connect(signer1).burn(balance);
          expect(await bridgeToken.balanceOf(signer1)).to.be.eq(0n);

          await bridgeTokenAdapter.connect(minter).mint(signer1.address, arg.balance(redeemAmount));
          const totalSupplyBefore = await bridgeToken.totalSupply();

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

          await bridgeToken.connect(signer1).approve(bridgeTokenAdapter, redeemAmount);
          const tx = await assetRouter
            .connect(signer1)
            .redeemForBtc(signer1, bridgeTokenAdapter, arg.scriptPubKey, redeemAmount);
          // prettier-ignore
          await expect(tx)
            .to.emit(mailbox, 'MessageSent')
            .withArgs(LEDGER_CHAIN_ID, assetRouter.address, ASSETS_MODULE_ADDRESS, payload);
          await expect(tx).to.changeTokenBalance(bridgeToken, signer1, -redeemAmount);
          await expect(tx).to.changeTokenBalance(bridgeToken, treasury, arg.toNativeFee);
          const totalSupplyAfter = await bridgeToken.totalSupply();
          expect(totalSupplyBefore - totalSupplyAfter).to.be.eq(redeemAmount - arg.toNativeFee);
        });
      });
    });
  });

  describe('Burn and Transfer', function () {
    beforeEach(async function () {
      await snapshot.restore();
    });

    it('burn(address,uint256) minter can burn accounts tokens', async function () {
      const balance = randomBigInt(8);
      const recipient = signer1;
      await bridgeTokenAdapter.connect(minter).mint(recipient.address, balance);
      expect(await bridgeToken.balanceOf(recipient)).to.be.eq(balance);

      const amount = balance / 3n;
      const totalSupplyBefore = await bridgeToken.totalSupply();
      await bridgeToken.connect(recipient).approve(bridgeTokenAdapter, amount);
      const tx = await bridgeTokenAdapter.connect(minter)['burn(address,uint256)'](recipient.address, amount);
      await expect(tx).changeTokenBalance(bridgeToken, recipient, -amount);
      const totalSupplyAfter = await bridgeToken.totalSupply();
      expect(totalSupplyBefore - totalSupplyAfter).to.be.eq(amount);
    });

    it('burn(address,uint256) reverts when called by not a minter', async function () {
      const balance = randomBigInt(8);
      const recipient = signer1;
      await bridgeTokenAdapter.connect(minter).mint(recipient.address, balance);
      expect(await bridgeToken.balanceOf(recipient)).to.be.eq(balance);

      const amount = balance / 3n;
      // prettier-ignore
      await expect(bridgeTokenAdapter.connect(signer2)['burn(address,uint256)'](recipient.address, amount))
        .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
        .withArgs(signer2.address, await bridgeTokenAdapter.MINTER_ROLE());
    });

    it('burn(uint256) reverts when called by not a minter', async () => {
      const balance = randomBigInt(8);
      await bridgeTokenAdapter.connect(minter).mint(signer1, balance);
      expect(await bridgeToken.balanceOf(signer1)).to.be.eq(balance);

      const amount = balance / 3n;
      // prettier-ignore
      await expect(bridgeTokenAdapter.connect(signer1)['burn(uint256)'](amount))
        .to.revertedWithCustomError(bridgeTokenAdapter, 'AccessControlUnauthorizedAccount')
        .withArgs(signer1, await bridgeTokenAdapter.MINTER_ROLE());
    });
  });

  describe('Rate limits', function () {
    const KNOWN_LIMIT = e18;
    const limitWindow = 86400n;
    const limitConfig = { limit: KNOWN_LIMIT, window: limitWindow };
    const redeemFee = 1_000n;
    const toNativeFee = 1_000n;
    const p2wpkh = '0x00143dee6158aac9b40cd766b21a1eb8956e99b1ff03';
    let rateLimits: RateLimitsV2;
    let rateLimitsSnapshot: SnapshotRestorer;

    async function defaultData(recipient: Signer, amount: bigint) {
      const txid = encode(['uint256'], [randomBigInt(8)]);
      const { payload, payloadHash, proof } = await signDepositBtcV1Payload(
        [notary1, notary2],
        [true, true],
        CHAIN_ID,
        recipient.address,
        amount,
        txid,
        bridgeTokenAdapter.address
      );
      return { payload, payloadHash, proof };
    }

    before(async function () {
      await snapshot.restore();
      rateLimits = RateLimitsV2__factory.connect(bridgeTokenAdapter.address, owner);
      rateLimitsSnapshot = await takeSnapshot();
    });

    describe('Minter bucket', function () {
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await bridgeTokenAdapter.connect(owner).setMinterLimit(minter.address, limitConfig);
      });

      it('mint() succeeds when the amount equals the rate limit', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(minter).mint(signer1.address, KNOWN_LIMIT))
          .to.changeTokenBalance(bridgeToken, signer1, KNOWN_LIMIT);
      });

      it('mint() reverts when the amount is the rate limit + 1', async function () {
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(minter).mint(signer1.address, KNOWN_LIMIT + 1n))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(KNOWN_LIMIT + 1n, KNOWN_LIMIT, KNOWN_LIMIT);
      });

      it('batchMint() succeeds when the total of all payloads equals the rate limit', async function () {
        const half = KNOWN_LIMIT / 2n;
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(minter).batchMint([signer1.address, signer2.address], [half, KNOWN_LIMIT - half]))
          .to.changeTokenBalances(bridgeToken, [signer1, signer2], [half, KNOWN_LIMIT - half]);
      });

      it('batchMint() reverts when the total of all payloads is the rate limit + 1', async function () {
        const half = KNOWN_LIMIT / 2n;
        await expect(
          bridgeTokenAdapter
            .connect(minter)
            .batchMint([signer1.address, signer2.address], [half, KNOWN_LIMIT - half + 1n])
        ).to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded');
      });

      it('mintV1() is unaffected when the minter bucket is spent', async function () {
        await bridgeTokenAdapter.connect(minter).mint(signer1.address, KNOWN_LIMIT);
        const amount = randomBigInt(8);
        const { payload, proof } = await defaultData(signer2, amount);
        await expect(bridgeTokenAdapter.mintV1(payload, proof)).to.changeTokenBalance(bridgeToken, signer2, amount);
      });
    });

    describe('BridgeTokenAdapter bucket', function () {
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await bridgeTokenAdapter.connect(owner).setMinterLimit(bridgeTokenAdapter.address, limitConfig);
      });

      it('mintV1() succeeds when the deposit amount equals the rate limit', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT);
        await expect(bridgeTokenAdapter.mintV1(payload, proof)).to.changeTokenBalance(
          bridgeToken,
          signer1,
          KNOWN_LIMIT
        );
      });

      it('mintV1() reverts when the deposit amount is the rate limit + 1', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT + 1n);
        // prettier-ignore
        await expect(bridgeTokenAdapter.mintV1(payload, proof))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(KNOWN_LIMIT + 1n, KNOWN_LIMIT, KNOWN_LIMIT);
      });

      it('batchMintV1() succeeds when the total of all payloads equals the rate limit', async function () {
        const half = KNOWN_LIMIT / 2n;
        const first = await defaultData(signer1, half);
        const second = await defaultData(signer2, KNOWN_LIMIT - half);
        // prettier-ignore
        await expect(bridgeTokenAdapter.batchMintV1([first.payload, second.payload], [first.proof, second.proof]))
          .to.changeTokenBalances(bridgeToken, [signer1, signer2], [half, KNOWN_LIMIT - half]);
      });

      it('batchMintV1() reverts when the total of all payloads is the rate limit + 1', async function () {
        const half = KNOWN_LIMIT / 2n;
        const first = await defaultData(signer1, half);
        const second = await defaultData(signer2, KNOWN_LIMIT - half + 1n);
        await expect(
          bridgeTokenAdapter.batchMintV1([first.payload, second.payload], [first.proof, second.proof])
        ).to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded');
      });

      it('mint() is unaffected when the contract bucket is spent', async function () {
        const { payload, proof } = await defaultData(signer1, KNOWN_LIMIT);
        await bridgeTokenAdapter.mintV1(payload, proof);
        const amount = randomBigInt(8);
        // prettier-ignore
        await expect(bridgeTokenAdapter.connect(minter).mint(signer2.address, amount))
          .to.changeTokenBalance(bridgeToken, signer2, amount);
      });
    });

    describe('AssetRouter bucket', function () {
      const fee = redeemFee + toNativeFee;
      beforeEach(async function () {
        await rateLimitsSnapshot.restore();
        await assetRouter
          .connect(owner)
          .setRoute(bridgeTokenAdapterBytes, CHAIN_ID, BITCOIN_NATIVE_COIN, BITCOIN_CHAIN_ID, 2);
        await assetRouter.connect(owner)['changeRedeemFee(address,uint256)'](bridgeTokenAdapter.address, redeemFee);
        await assetRouter.connect(owner).changeToNativeCommission(bridgeTokenAdapter.address, toNativeFee);
        await ratioFeed.setRatio(e18);
        await bridgeTokenAdapter.connect(minter).mint(signer1.address, KNOWN_LIMIT);
        await bridgeToken.connect(signer1).approve(bridgeTokenAdapter, KNOWN_LIMIT);
      });

      it('redeemForBtc() succeeds when the minted fee equals the rate limit', async function () {
        await bridgeTokenAdapter
          .connect(owner)
          .setMinterLimit(assetRouter.address, { limit: fee, window: limitWindow });
        // prettier-ignore
        await expect(assetRouter.connect(signer1).redeemForBtc(signer1, bridgeTokenAdapter, p2wpkh, KNOWN_LIMIT))
          .to.changeTokenBalance(bridgeToken, treasury, fee);
      });

      it('redeemForBtc() reverts when the minted fee is the rate limit + 1', async function () {
        await bridgeTokenAdapter
          .connect(owner)
          .setMinterLimit(assetRouter.address, { limit: fee - 1n, window: limitWindow });
        // prettier-ignore
        await expect(assetRouter.connect(signer1).redeemForBtc(signer1, bridgeTokenAdapter, p2wpkh, KNOWN_LIMIT))
          .to.be.revertedWithCustomError(rateLimits, 'RateLimitExceeded').withArgs(fee, fee - 1n, fee - 1n);
      });
    });
  });
});
