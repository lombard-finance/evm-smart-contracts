import { ethers, network } from 'hardhat';
import { takeSnapshot, time } from '@nomicfoundation/hardhat-toolbox/network-helpers';
import { expect } from 'chai';
import {
  Addressable,
  ASSETS_MODULE_ADDRESS,
  BSA_LOCK_CONFIRMED_SELECTOR,
  deployContract,
  deployContractWithExternalLibs,
  encode,
  getGMPPayload,
  getPayloadForAction,
  getSignersWithPrivateKeys,
  LEDGER_CHAIN_ID,
  LEDGER_MAILBOX,
  NEW_VALSET,
  randomBigInt,
  signPayload,
  CEX_ADD_ACCOUNT_TO_PERIMETER_ACTION,
  CEX_REGISTER_REPORTER_ACTION,
  CEX_UPDATE_BALANCE_ACTION,
  signRegisterCexAccountProof,
  signRegisterCexReporterProof,
  signRegisterCexBalanceProof,
  Signer,
  UNLIMITED_MINTER_CONFIG
} from '../helpers';
import { toLockPendingSet } from './helpers';
import {
  BsaAssets,
  CexRegistry,
  Consortium,
  Mailbox,
  NativeLBTC,
  OffchainAdapter,
  SarConfig,
  SmartAccountsRegistry
} from '../../typechain-types';
import { SnapshotRestorer } from '@nomicfoundation/hardhat-network-helpers/src/helpers/takeSnapshot';

const initialFee = 1234;
const anchorValue = 330;
const nonce = 1;

// BTC deposit fixtures (copied from test/cexRegistryE2E.ts).
const txId = '0x76b7f1d06f5cd3545bb4cab220644b392fe4f9d82d377a01032040dc4d02bb0e'; // reversed byte order
const depositTimestamp = Math.round(Date.now() / 1000) - 1;
const tweak =
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd' +
  'ef0123456789abcdef0123456789abcdef';
const signatures3: [string, string][] = [
  [
    '0x' + 'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656',
    '0x' + '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff731'
  ],
  [
    '0x' + 'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656',
    '0x' + '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff732'
  ],
  [
    '0x' + 'a60686714f636459799c018eae4270900659efdb5c8958a5c96f77d76c0a5656',
    '0x' + '1b7f54523ccd2492a134a578af3e3a4912a4c09561f7f97a4ec4538e9c9ff733'
  ]
];
const unlockAddressScript = '0x0014dc8d2f99752a7fc3eb0d630afb3b44bf0f671ab3';

function buildLockConfirmedPayload(
  txid: string,
  voutN: number | bigint,
  amount: number | bigint,
  recipient: string
): string {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ['bytes32', 'uint32', 'uint256', 'bytes32'],
    [txid, voutN, amount, ethers.zeroPadValue(recipient, 32)]
  );
  return BSA_LOCK_CONFIRMED_SELECTOR + encoded.substring(2);
}

describe('CexRegistry', () => {
  let _: Signer;
  let anotherReporter: Signer;
  let defiAccount: Signer;
  let defiAccount2: Signer;
  let notary1: Signer;
  let notary2: Signer;
  let operator: Signer;
  let owner: Signer;
  let reporter: Signer;
  let reporterAdmin: Signer;
  let reporterSetter: Signer;
  let signer1: Signer;
  let subAccount: Signer;
  let treasury: Signer;

  let sarBytes: string;
  let CHAIN_ID: string;

  let consortium: Consortium & Addressable;
  let btcb: NativeLBTC & Addressable;
  let mailbox: Mailbox & Addressable;
  let sarConfig: SarConfig & Addressable;
  let sar: SmartAccountsRegistry & Addressable;
  let cexRegistry: CexRegistry & Addressable;
  let offchainAdapter: OffchainAdapter & Addressable;

  let validityTimeframe: bigint; // BALANCE_VALIDITY_TIMEFRAME, the reportValidityTimeframe set on registration

  let snapshot: SnapshotRestorer;

  before(async () => {
    // Fresh chain => deterministic deployment addresses.
    await network.provider.request({ method: 'hardhat_reset', params: [] });

    const { chainId } = await ethers.provider.getNetwork();
    CHAIN_ID = encode(['uint256'], [chainId]);

    [
      _,
      anotherReporter,
      defiAccount,
      defiAccount2,
      notary1,
      notary2,
      operator,
      owner,
      reporter,
      reporterAdmin,
      reporterSetter,
      signer1,
      subAccount,
      treasury
    ] = await getSignersWithPrivateKeys();

    // 1. Consortium with known (mnemonic-derived) notary keys.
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

    // 2. NativeLBTC (named btcb here).
    btcb = await deployContract<NativeLBTC & Addressable>(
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
      true
    );
    btcb.address = await btcb.getAddress();

    // 3. Mailbox.
    mailbox = await deployContract<Mailbox & Addressable>(
      'Mailbox',
      [owner.address, consortium.address, 0n, 0n],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    mailbox.address = await mailbox.getAddress();
    await mailbox.connect(owner).enableMessagePath(LEDGER_CHAIN_ID, LEDGER_MAILBOX, 3);

    // 4. BsaAssets library + SarConfig + SmartAccountsRegistry.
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
      [owner.address, 0n, mailbox.address, btcb.address, LEDGER_CHAIN_ID, sarConfig.address, owner.address, 100n],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] },
      { BsaAssets: bsaAssetLibAddress }
    );
    sar.address = await sar.getAddress();
    sarBytes = encode(['address'], [sar.address]);

    await mailbox.connect(owner).setSenderConfig(sar.address, 4 + 32 * 5 + 32 * 2 + 128 * 5, true);
    await btcb.connect(owner).grantRole(await btcb.MANAGER_ROLE(), owner);
    await btcb.connect(owner).grantRole(await btcb.MINTER_ROLE(), sar.address);
    await btcb.connect(owner).setMinterLimit(sar.address, UNLIMITED_MINTER_CONFIG);
    await sar.connect(owner).grantRole(await sar.OPERATOR_ROLE(), owner.address);
    await sar.connect(owner).grantRole(await sar.DEFI_ADMIN_ROLE(), owner.address);
    await sarConfig.connect(owner).setInitialFee(Math.round(Date.now() / 1000 - 10000), initialFee, anchorValue, nonce);

    // 5. CexRegistry + OffchainAdapter wiring it into the SAR. reporterSetter holds
    cexRegistry = await deployContract<CexRegistry & Addressable>(
      'CexRegistry',
      [owner.address, 0n, operator.address, reporterSetter.address, reporterAdmin.address],
      true,
      { initializer: 'initialize', unsafeAllow: ['missing-initializer-call', 'incorrect-initializer-order'] }
    );
    cexRegistry.address = await cexRegistry.getAddress();

    offchainAdapter = await deployContract<OffchainAdapter & Addressable>(
      'OffchainAdapter',
      [sar.address, 'test', cexRegistry.address],
      false
    );
    offchainAdapter.address = await offchainAdapter.getAddress();
    await sar.connect(owner).addDefiProtocol(offchainAdapter.address);

    validityTimeframe = await cexRegistry.BALANCE_VALIDITY_TIMEFRAME();

    snapshot = await takeSnapshot();
  });

  // --- helpers -------------------------------------------------------------

  // Registers `reporterAddr` as the reporter for `defiSigner` (proof signed by
  // the DeFi account itself). Sent by `reporterSetter` (REPORTER_SETTER_ROLE).
  async function registerReporter(defiSigner: Signer, reporterAddr: string) {
    const ts = (await time.latest()) - 1;
    const proof = await signRegisterCexReporterProof(cexRegistry, defiSigner, reporterAddr, ts);
    return cexRegistry.connect(reporterSetter).registerReporter(defiSigner.address, reporterAddr, ts, proof);
  }

  // Adds `subSigner` to `defiSigner`'s perimeter (proof signed by the sub-account).
  async function addToPerimeter(defiSigner: Signer, subSigner: Signer, sender: Signer = defiSigner) {
    const ts = (await time.latest()) - 1;
    const proof = await signRegisterCexAccountProof(cexRegistry, subSigner, defiSigner.address, ts);
    return cexRegistry.connect(sender).addAccountToPerimeter(defiSigner.address, subSigner.address, ts, proof);
  }

  // Builds and consortium-signs a LockConfirmed GMP message for a deposit.
  async function prepareLockConfirmed(
    amount: bigint,
    vout: bigint,
    recipient: string
  ): Promise<{ payloadDC: string; proofDC: string }> {
    const msgNonce = Number(randomBigInt(8));
    const bodyDC = buildLockConfirmedPayload(txId, vout, amount, recipient);
    const payloadDC = getGMPPayload(
      LEDGER_MAILBOX,
      LEDGER_CHAIN_ID,
      CHAIN_ID,
      msgNonce,
      ASSETS_MODULE_ADDRESS,
      sarBytes,
      encode(['address'], [ethers.ZeroAddress]),
      bodyDC
    );
    const { proof: proofDC } = await signPayload([notary1, notary2], [true, true], payloadDC);
    return { payloadDC, proofDC };
  }

  // Deposits `amount` of btcb to `defiAddr` via the SAR lock flow.
  async function depositToDefi(defiAddr: string, amount: bigint, vout: bigint) {
    await sar.connect(owner).verifyAndStoreLockData(
      toLockPendingSet({
        txId,
        vout,
        value: amount,
        defiAddress: defiAddr,
        defiAdapterAddress: ethers.ZeroAddress,
        tweak,
        operatorUnlockSig: signatures3[0],
        unlockingChallengeResolutionSig: signatures3[1],
        rebalanceChallengeResolutionSig: signatures3[2],
        unlockAddressScript
      })
    );
    const { payloadDC, proofDC } = await prepareLockConfirmed(amount, vout, defiAddr);
    await mailbox.connect(defiAccount).deliverAndHandle(payloadDC, proofDC);
    expect((await sar.getUTXODetails(ethers.ZeroAddress, txId, vout)).status).to.equal(2);
  }

  describe('Deployment', () => {
    before(async () => {
      await snapshot.restore();
    });

    it('PROOF_TIMESTAMP_VALIDITY_THRESHOLD', async () => {
      expect(await cexRegistry.PROOF_TIMESTAMP_VALIDITY_THRESHOLD()).to.equal(10n * 60n);
    });

    it('BALANCE_VALIDITY_TIMEFRAME', async () => {
      expect(await cexRegistry.BALANCE_VALIDITY_TIMEFRAME()).to.equal(600n * 60n);
    });

    it('REPORT_DELIVERY_EXPECTED_TIMEFRAME', async () => {
      expect(await cexRegistry.REPORT_DELIVERY_EXPECTED_TIMEFRAME()).to.equal(6n * 3600n);
    });

    it('REPORT_DELIVERY_MAX_DELAY', async () => {
      expect(await cexRegistry.REPORT_DELIVERY_MAX_DELAY()).to.equal(30n * 60n);
      // the delivery window is built on top of the max report age, so a requested
      // report can always be produced and published inside it
      expect(await cexRegistry.REPORT_DELIVERY_EXPECTED_TIMEFRAME()).to.be.gt(
        await cexRegistry.REPORT_DELIVERY_MAX_DELAY()
      );
    });

    it('OPERATOR_ROLE', async () => {
      expect(await cexRegistry.OPERATOR_ROLE()).to.equal(ethers.id('OPERATOR_ROLE'));
    });

    it('REPORTER_SETTER_ROLE', async () => {
      expect(await cexRegistry.REPORTER_SETTER_ROLE()).to.equal(ethers.id('REPORTER_SETTER_ROLE'));
    });

    it('REPORTER_ADMIN_ROLE', async () => {
      expect(await cexRegistry.REPORTER_ADMIN_ROLE()).to.equal(ethers.id('REPORTER_ADMIN_ROLE'));
    });

    it('grants DEFAULT_ADMIN_ROLE to the default admin', async () => {
      expect(await cexRegistry.hasRole(await cexRegistry.DEFAULT_ADMIN_ROLE(), owner.address)).to.be.true;
    });

    it('grants OPERATOR_ROLE to the lombard operator', async () => {
      expect(await cexRegistry.hasRole(await cexRegistry.OPERATOR_ROLE(), operator.address)).to.be.true;
    });

    it('grants REPORTER_SETTER_ROLE to the reporter setter', async () => {
      expect(await cexRegistry.hasRole(await cexRegistry.REPORTER_SETTER_ROLE(), reporterSetter.address)).to.be.true;
    });

    it('grants REPORTER_ADMIN_ROLE to the reporter admin', async () => {
      expect(await cexRegistry.hasRole(await cexRegistry.REPORTER_ADMIN_ROLE(), reporterAdmin.address)).to.be.true;
    });

    it('reverts when initialize is called twice', async () => {
      // prettier-ignore
      await expect(cexRegistry.initialize(owner.address, 0n, operator.address, reporterSetter.address, reporterAdmin.address))
        .to.be.revertedWithCustomError(cexRegistry, 'InvalidInitialization');
    });
  });

  describe('Reporter', () => {
    describe('Add reporter for defiAccount', () => {
      before(async () => {
        await snapshot.restore();
      });

      it('authorizedReporter() reverts when reporter is not set', async () => {
        // prettier-ignore
        await expect(cexRegistry.authorizedReporter(defiAccount.address))
          .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');

        const config = await cexRegistry.reporterConfig(defiAccount.address);
        expect(config.reporter).to.equal(ethers.ZeroAddress);
      });

      it('registerReporter() reporterSetter can set for defiAccount', async () => {
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, reporter.address, ts);
        // prettier-ignore
        await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, proof))
          .to.emit(cexRegistry, 'ReporterConfigUpdated')
          .withArgs(defiAccount.address, reporter.address, validityTimeframe);
      });

      it('registerReporter() accepts an ERC-1271 contract account as the DeFi account', async () => {
        // A smart-contract wallet cannot sign with ECDSA itself; the proof is its
        // owner's signature, which the wallet validates through isValidSignature.
        const wallet = await ethers.deployContract('ERC1271WalletMock', [signer1.address]);
        const walletAddr = await wallet.getAddress();
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexReporterProof(cexRegistry, signer1, reporter.address, ts);
        // prettier-ignore
        await expect(cexRegistry.connect(reporterSetter).registerReporter(walletAddr, reporter.address, ts, proof))
          .to.emit(cexRegistry, 'ReporterConfigUpdated')
          .withArgs(walletAddr, reporter.address, validityTimeframe);
        expect(await cexRegistry.authorizedReporter(walletAddr)).to.equal(reporter.address);

        // the wallet honours no key but its owner's
        const wrong = await signRegisterCexReporterProof(cexRegistry, defiAccount, reporter.address, ts);
        // prettier-ignore
        await expect(cexRegistry.connect(reporterSetter).registerReporter(walletAddr, reporter.address, ts, wrong))
          .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
      });

      it('registerReporter() rejects a contract account without ERC-1271', async () => {
        // Nothing to call: a contract with no isValidSignature can never prove ownership.
        const plain = await ethers.deployContract('TokenMock', ['Plain', 'PLN', 8]);
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexReporterProof(cexRegistry, signer1, reporter.address, ts);
        // prettier-ignore
        await expect(cexRegistry.connect(reporterSetter).registerReporter(await plain.getAddress(), reporter.address, ts, proof))
          .to.be.reverted;
      });

      it('authorizedReporter() returns the registered reporter', async () => {
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(reporter.address);
      });

      it('reporterConfig contains reporter', async () => {
        const config = await cexRegistry.reporterConfig(defiAccount.address);
        expect(config.reporter).to.equal(reporter.address);
        expect(config.reportValidityTimeframe).to.equal(validityTimeframe);
        expect(config.operator).to.equal(ethers.ZeroAddress);
      });

      // A config holds a single `reporter` slot, so a DeFi account cannot have
      // two reporters at once: registering a second one overwrites the first.
      it('registerReporter() replaces existing reporter', async () => {
        await registerReporter(defiAccount, anotherReporter.address);
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(anotherReporter.address);
      });

      // The reporter address is not unique across accounts, so one reporter can
      // service multiple DeFi accounts simultaneously.
      it('one reporter can service two DeFi accounts', async () => {
        await registerReporter(defiAccount2, anotherReporter.address);
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(anotherReporter.address);
        expect(await cexRegistry.authorizedReporter(defiAccount2.address)).to.equal(anotherReporter.address);
      });

      it('registerReporter() keeps the account operator', async () => {
        // The operator is the account's own choice, made through setOperator, and
        // rotating the reporter must not revoke it — the operator's authority over
        // the perimeter is read straight off this config.
        await cexRegistry.connect(defiAccount).setOperator(operator.address);
        expect((await cexRegistry.reporterConfig(defiAccount.address)).operator).to.equal(operator.address);

        await registerReporter(defiAccount, anotherReporter.address);

        const config = await cexRegistry.reporterConfig(defiAccount.address);
        expect(config.reporter).to.equal(anotherReporter.address);
        expect(config.reportValidityTimeframe).to.equal(validityTimeframe);
        expect(config.operator).to.equal(operator.address);

        // and it still works: the operator acts on the account's behalf
        await addToPerimeter(defiAccount, subAccount, operator);
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(1n);
      });

      describe('registerReporter() invalid inputs', () => {
        beforeEach(async () => {
          await snapshot.restore();
        });

        it('reverts when the timestamp older than the validity threshold', async () => {
          const validityThreshold = Number(await cexRegistry.PROOF_TIMESTAMP_VALIDITY_THRESHOLD());
          const ts = (await time.latest()) - validityThreshold - 1;
          const proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, reporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        });

        it('reverts when the timestamp is in the future', async () => {
          const ts = (await time.latest()) + 2;
          const proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, reporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        });

        it('reverts when the proof is signed by a different account', async () => {
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexReporterProof(cexRegistry, signer1, reporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
        });

        it('reverts when the proof signs a different reporter than the one passed', async () => {
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, anotherReporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
        });

        it('reverts when the proof is malformed', async () => {
          // A signature ECDSA cannot even parse surfaces the library's error; a
          // well-formed signature from the wrong key is the `Unauthorized` case above.
          const ts = (await time.latest()) - 1;
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount.address, reporter.address, ts, '0x01'))
            .to.be.revertedWithCustomError(cexRegistry, 'ECDSAInvalidSignatureLength');
        });

        it('reverts when called without REPORTER_SETTER_ROLE', async () => {
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, reporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(signer1).registerReporter(defiAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'AccessControlUnauthorizedAccount')
            .withArgs(signer1.address, await cexRegistry.REPORTER_SETTER_ROLE());
        });

        it('reverts when the DeFi address is already a sub-account', async () => {
          // Register a parent and put `subAccount` into its perimeter, then try to
          // register `subAccount` itself as a DeFi account.
          await registerReporter(defiAccount, reporter.address);
          await addToPerimeter(defiAccount, subAccount);

          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexReporterProof(cexRegistry, subAccount, reporter.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(reporterSetter).registerReporter(subAccount.address, reporter.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'WrongAddressType');
        });

        // TODO: should allow?
        it('currently allows registering the zero address as reporter', async () => {
          const ts = (await time.latest()) - 1;
          let proof = await signRegisterCexReporterProof(cexRegistry, defiAccount, ethers.ZeroAddress, ts);
          await cexRegistry
            .connect(reporterSetter)
            .registerReporter(defiAccount.address, ethers.ZeroAddress, ts, proof);
          expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(ethers.ZeroAddress);
        });
      });
    });

    describe('Remove reporter', () => {
      beforeEach(async () => {
        await snapshot.restore();
        await registerReporter(defiAccount, reporter.address);
      });

      it('unregisterReporter() reporterAdmin can remove', async () => {
        // prettier-ignore
        await expect(cexRegistry.connect(reporterAdmin).unregisterReporter(defiAccount.address))
          .to.emit(cexRegistry, 'ReporterConfigUpdated')
          .withArgs(defiAccount.address, ethers.ZeroAddress, validityTimeframe);
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(ethers.ZeroAddress);

        const config = await cexRegistry.reporterConfig(defiAccount.address);
        expect(config.reporter).to.equal(ethers.ZeroAddress);
      });

      it('can register a new reporter after unregisterReporter()', async () => {
        await cexRegistry.connect(reporterAdmin).unregisterReporter(defiAccount.address);
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(ethers.ZeroAddress);

        await registerReporter(defiAccount, anotherReporter.address);
        expect(await cexRegistry.authorizedReporter(defiAccount.address)).to.equal(anotherReporter.address);
      });

      it('unregisterReporter() reverts for an unknown DeFi account', async () => {
        // prettier-ignore
        await expect(cexRegistry.connect(reporterAdmin).unregisterReporter(signer1.address))
          .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
      });

      it(' unregisterReporter() reverts when called without REPORTER_ADMIN_ROLE', async () => {
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).unregisterReporter(defiAccount.address))
          .to.be.revertedWithCustomError(cexRegistry, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await cexRegistry.REPORTER_ADMIN_ROLE());
      });
    });
  });

  describe('Proof action separation', () => {
    // The digests of registerReporter and addAccountToPerimeter are otherwise the
    // same four fields, so without an action discriminator one signature satisfies
    // both whenever the addresses line up. `defiAccount2` naming `defiAccount` as
    // its reporter would then also be authorizing `defiAccount` to take it into its
    // own perimeter — and, since that sets `parentDefiAccounts`, to block
    // `defiAccount2` from ever registering (WrongAddressType).
    beforeEach(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
    });

    it('exposes the action constants the digests are built from', async () => {
      expect(await cexRegistry.REGISTER_REPORTER_ACTION()).to.equal(CEX_REGISTER_REPORTER_ACTION);
      expect(await cexRegistry.ADD_ACCOUNT_TO_PERIMETER_ACTION()).to.equal(CEX_ADD_ACCOUNT_TO_PERIMETER_ACTION);
      expect(await cexRegistry.UPDATE_BALANCE_ACTION()).to.equal(CEX_UPDATE_BALANCE_ACTION);
    });

    it('a registerReporter proof is not accepted by addAccountToPerimeter', async () => {
      const ts = (await time.latest()) - 1;
      // defiAccount2 signs "my reporter is defiAccount" — the reporter it names
      // happens to be a registered DeFi account
      const reporterProof = await signRegisterCexReporterProof(cexRegistry, defiAccount2, defiAccount.address, ts);

      // prettier-ignore
      await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, defiAccount2.address, ts, reporterProof))
        .to.be.revertedWithCustomError(cexRegistry, 'InvalidProof');

      // nothing was recorded, so defiAccount2 can still register as intended
      expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(0n);
      await registerReporter(defiAccount2, reporter.address);
      expect(await cexRegistry.authorizedReporter(defiAccount2.address)).to.equal(reporter.address);
    });

    it('an addAccountToPerimeter proof is not accepted by registerReporter', async () => {
      const ts = (await time.latest()) - 1;
      // the mirror image: signed to join defiAccount's perimeter, replayed as if it
      // named defiAccount as a reporter
      const perimeterProof = await signRegisterCexAccountProof(cexRegistry, defiAccount2, defiAccount.address, ts);

      // prettier-ignore
      await expect(cexRegistry.connect(reporterSetter).registerReporter(defiAccount2.address, defiAccount.address, ts, perimeterProof))
        .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
    });

    it('an updateBalance proof is not accepted by the other actions', async () => {
      const ts = (await time.latest()) - 1;
      // a balance report carries an extra field, so it cannot collide, but assert it
      // rather than assume it
      const balanceProof = await signRegisterCexBalanceProof(cexRegistry, defiAccount2, defiAccount.address, ts, 0n);

      // prettier-ignore
      await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, defiAccount2.address, ts, balanceProof))
        .to.be.revertedWithCustomError(cexRegistry, 'InvalidProof');
    });

    it('a proof carrying the wrong action is refused', async () => {
      const ts = (await time.latest()) - 1;
      // correct signer, correct fields, wrong discriminator
      const proof = await signRegisterCexAccountProof(
        cexRegistry,
        subAccount,
        defiAccount.address,
        ts,
        CEX_REGISTER_REPORTER_ACTION
      );
      // prettier-ignore
      await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
        .to.be.revertedWithCustomError(cexRegistry, 'InvalidProof');
    });
  });

  describe('Subaccount', () => {
    describe('Add account to a perimeter', () => {
      beforeEach(async () => {
        await snapshot.restore();
        await registerReporter(defiAccount, reporter.address);
      });

      it('addAccountToPerimeter() defiAccount can add subaccount', async () => {
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, ts);
        // prettier-ignore
        await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
          .to.emit(cexRegistry, 'SubAccountAdded')
          .withArgs(subAccount.address, defiAccount.address, ethers.ZeroAddress);

        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(1n);
        expect([...(await cexRegistry.subAccounts(defiAccount.address, 0, 10))]).to.contain.members([
          subAccount.address
        ]);
      });

      it('cannot replay an earlier proof to pull a moved sub-account back', async () => {
        // subAccount consents to defiAccount at t1 and joins it.
        const t1 = (await time.latest()) - 1;
        const proofA = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, t1);
        await cexRegistry
          .connect(defiAccount)
          .addAccountToPerimeter(defiAccount.address, subAccount.address, t1, proofA);

        // Later it consents to defiAccount2 (t2 > t1) and moves there.
        await registerReporter(defiAccount2, reporter.address);
        await time.increase(5);
        const t2 = (await time.latest()) - 1;
        const proofB = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount2.address, t2);
        await cexRegistry
          .connect(defiAccount2)
          .addAccountToPerimeter(defiAccount2.address, subAccount.address, t2, proofB);
        expect(await cexRegistry.subAccountsNumber(defiAccount2.address)).to.equal(1n);
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(0n);

        // The t1 proof is still inside the validity window, but strict per-sub-account
        // monotonicity refuses it: the holder of the old consent cannot reacquire the
        // member against its newer consent.
        // prettier-ignore
        await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, t1, proofA))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        expect(await cexRegistry.subAccountsNumber(defiAccount2.address)).to.equal(1n);
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(0n);
      });

      it('handles multiple sub-accounts in the perimeter', async () => {
        const SUBACCOUNT_COUNT = 5;
        const subAddresses: string[] = [];
        for (let i = 0; i < SUBACCOUNT_COUNT; i++) {
          const sa = ethers.Wallet.createRandom();
          subAddresses.push(sa.address);
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, sa, defiAccount.address, ts);
          await cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, sa.address, ts, proof);
        }

        ethers.Wallet.createRandom();

        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(BigInt(SUBACCOUNT_COUNT));
        expect([...(await cexRegistry.subAccounts(defiAccount.address, 0, 100))]).to.have.members(subAddresses);

        // removing one leaves the others in the perimeter
        await cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAddresses[0]);
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(BigInt(SUBACCOUNT_COUNT - 1));
        const remaining = [...(await cexRegistry.subAccounts(defiAccount.address, 0, 100))];
        expect(remaining).to.not.contain(subAddresses[0]);
        expect(remaining).to.have.members(subAddresses.slice(1));
      });

      it('subAccountsNumber() default is 0', async () => {
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(0n);
      });

      it('subAccountsNumber() reverts for a non-DeFi account', async () => {
        // prettier-ignore
        await expect(cexRegistry.subAccountsNumber(signer1.address))
          .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
      });

      it('invalidates the report of the parent that loses the sub-account', async () => {
        // defiAccount reports a balance that includes subAccount's funds...
        await addToPerimeter(defiAccount, subAccount);
        const balance = randomBigInt(8);
        const reportTs = (await time.latest()) - 1;
        const reportProof = await signRegisterCexBalanceProof(
          cexRegistry,
          reporter,
          defiAccount.address,
          reportTs,
          balance
        );
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, reportTs, reportProof);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).reportedTimestamp).to.equal(reportTs);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(balance);

        // ...then the sub-account moves to defiAccount2, so that report now counts
        // funds defiAccount no longer controls. Left standing it would overstate the
        // collateral and mask an imbalance, so it is invalidated.
        await registerReporter(defiAccount2, reporter.address);
        const moveTs = (await time.latest()) - 1;
        const moveProof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount2.address, moveTs);
        await expect(
          cexRegistry
            .connect(defiAccount2)
            .addAccountToPerimeter(defiAccount2.address, subAccount.address, moveTs, moveProof)
        )
          .to.emit(cexRegistry, 'SubAccountAdded')
          .withArgs(subAccount.address, defiAccount2.address, defiAccount.address);

        // Invalidated two ways at once: validUntil = 0 makes the report stale now,
        // and reportedTimestamp advances to the moment of the change so that no
        // proof signed before it can be replayed to resurrect the old balance.
        const invalidatedAt = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
        const status = await cexRegistry.balanceStatus(defiAccount.address);
        expect(status.validUntil).to.equal(0n);
        expect(status.reportedTimestamp).to.equal(invalidatedAt);
        // the balance now reads as unknown rather than stale, which blocks rebalancing
        // until a fresh report arrives
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');

        // the pre-move report is dead: replaying its proof cannot restore the
        // overstated balance the invalidation just removed
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, reportTs, reportProof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        // even a proof signed at the exact second of the invalidation is refused
        // prettier-ignore
        const staleProof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, invalidatedAt, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, invalidatedAt, staleProof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');

        // only a report signed strictly after the change restores the balance,
        // without the moved sub-account's funds
        const reduced = balance / 2n;
        const freshTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(freshTs);
        const freshProof = await signRegisterCexBalanceProof(
          cexRegistry,
          reporter,
          defiAccount.address,
          freshTs,
          reduced
        );
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, reduced, freshTs, freshProof);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(reduced);
      });

      it('leaves reports alone when the sub-account had no previous parent', async () => {
        const balance = randomBigInt(8);
        const reportTs = (await time.latest()) - 1;
        const balanceProof = await signRegisterCexBalanceProof(
          cexRegistry,
          reporter,
          defiAccount.address,
          reportTs,
          balance
        );
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, reportTs, balanceProof);

        // `oldParent` is the zero address here, so the invalidation must be a no-op
        const addTs = (await time.latest()) - 1;
        const addProof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, addTs);
        await cexRegistry
          .connect(defiAccount)
          .addAccountToPerimeter(defiAccount.address, subAccount.address, addTs, addProof);

        const status = await cexRegistry.balanceStatus(defiAccount.address);
        expect(status.reportedTimestamp).to.equal(reportTs);
        expect(status.reportedBalance).to.equal(balance);
      });

      describe('addAccountToPerimeter() invalid params', () => {
        it('reverts for an unknown DeFi account', async () => {
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, signer1.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(signer1).addAccountToPerimeter(signer1.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
        });

        it('reverts when the caller is neither the operator nor the DeFi account', async () => {
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(signer1).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
        });

        it('reverts when the sub-account is itself a DeFi account', async () => {
          await registerReporter(defiAccount2, reporter.address);
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, defiAccount2, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, defiAccount2.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'WrongAddressType');
        });

        it('reverts when the timestamp is expired', async () => {
          const proofThreshold = Number(await cexRegistry.PROOF_TIMESTAMP_VALIDITY_THRESHOLD());
          const ts = (await time.latest()) - proofThreshold - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        });

        it('reverts when the timestamp is in the future', async () => {
          const ts = (await time.latest()) + 2;
          const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        });

        it('reverts when the proof is signed by the wrong account', async () => {
          const ts = (await time.latest()) - 1;
          // proof signed by `signer1`, not by the sub-account being added
          const proof = await signRegisterCexAccountProof(cexRegistry, signer1, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'InvalidProof');
        });

        it('reverts when the proof is empty', async () => {
          // An unparseable signature surfaces the ECDSA library's error; a
          // well-formed one from the wrong key is the `InvalidProof` case above.
          const ts = (await time.latest()) - 1;
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, '0x'))
            .to.be.revertedWithCustomError(cexRegistry, 'ECDSAInvalidSignatureLength');
        });

        it('reverts when re-adding the same sub-account to the same parent', async () => {
          await addToPerimeter(defiAccount, subAccount);
          const ts = (await time.latest()) - 1;
          const proof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, ts);
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, ts, proof))
            .to.be.revertedWithCustomError(cexRegistry, 'NothingToDo');
        });
      });
    });

    describe('removeAccountFromPerimeter', () => {
      beforeEach(async () => {
        await snapshot.restore();
        await registerReporter(defiAccount, reporter.address);
        await addToPerimeter(defiAccount, subAccount);
        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(1n);
      });

      it('removes a sub-account: subAccountsNumber == 0 and subAccounts == []', async () => {
        await expect(
          cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address)
        )
          .to.emit(cexRegistry, 'SubAccountRemoved')
          .withArgs(subAccount.address, defiAccount.address);

        expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(0n);
        expect([...(await cexRegistry.subAccounts(defiAccount.address, 0, 10))]).to.deep.equal([]);
      });

      it('invalidates the balance report of the parent losing the sub-account', async () => {
        // the standing report covers subAccount's funds...
        const balance = randomBigInt(8);
        let ts = (await time.latest()) - 1;
        let proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).reportedTimestamp).to.equal(ts);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(balance);

        // ...so once the sub-account leaves the perimeter the report would overstate
        // the collateral, and is invalidated instead
        await cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address);

        const invalidatedAt = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);
        const status = await cexRegistry.balanceStatus(defiAccount.address);
        expect(status.validUntil).to.equal(0n);
        expect(status.reportedTimestamp).to.equal(invalidatedAt);
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');

        // the pre-removal proof is dead — replaying it cannot bring the
        // overstated balance back
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');

        // a fresh report, signed strictly after the removal, restores it
        const reduced = balance / 2n;
        const freshTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(freshTs);
        proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, freshTs, reduced);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, reduced, freshTs, proof);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(reduced);
      });

      // L-07 Audit
      it('a premature update deadline does not deny the grace window on invalidation', async () => {
        // Deliver a report; default timing has delivery (6h) < validity (10h).
        const balance = randomBigInt(8);
        const reportTs = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, reportTs, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, reportTs, proof);
        const validUntil = (await cexRegistry.balanceStatus(defiAccount.address)).validUntil;
        const delivery = (await cexRegistry.getTimingParams()).reportDeliveryTimeframe;

        await time.increase(3600n);

        // Operator requests an update while the report is valid: the clamp starts
        // the window at the report's expiry, so the deadline outlives the report.
        await cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(
          validUntil + delivery
        );

        // Advance past where the unclamped deadline (reportTs + delivery) would
        // have lapsed, but keep the report valid: nothing changes.
        await time.increaseTo(BigInt(reportTs) + delivery + 1n);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(balance);

        // balance is valid until report expiration
        await time.increaseTo(validUntil - 100n);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(balance);

        // A perimeter change now invalidates the report. Pre-clamp the stale
        // deadline would deny the grace window and drop the balance to zero; the
        // clamped deadline is still pending, so the balance reads unknown (grace).
        await cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(ethers.MaxUint256);
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');
      });

      it('invalidation cannot block enforcement past one grace window', async () => {
        // Removing a sub-account is self-service, so if "unknown balance" were
        // permanent an underbacked account could front-run rebalance() forever.
        // Instead the invalidation arms one reporter deadline: unknown until it
        // lapses, zero after — and perimeter churn does not extend it.
        const balance = randomBigInt(8);
        let ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);

        const timeframe = (await cexRegistry.getTimingParams()).reportDeliveryTimeframe;
        const execTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(execTs);
        const deadline = BigInt(execTs) + timeframe;
        // prettier-ignore
        await expect(cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address))
          .to.emit(cexRegistry, 'BalanceUpdateRequested')
          .withArgs(defiAccount.address, deadline);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(deadline);

        // grace window: balance is unknown, rebalance would revert
        await expect(sar.currentBalance(defiAccount.address)).to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');

        // churning the perimeter does not move the deadline...
        await addToPerimeter(defiAccount, subAccount);
        const rmTx = cexRegistry
          .connect(defiAccount)
          .removeAccountFromPerimeter(defiAccount.address, subAccount.address);
        await expect(rmTx).to.not.emit(cexRegistry, 'BalanceUpdateRequested');
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(deadline);

        // ...and once it lapses unmet, the balance reads zero: enforceable
        await time.increaseTo(deadline + 1n);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(0n);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(0n);

        // further churn after the lapse does not re-arm the window either
        await addToPerimeter(defiAccount, subAccount);
        await cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(0n);
      });

      it('a fresh report within the grace window clears the deadline', async () => {
        const balance = randomBigInt(8);
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);

        await cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, subAccount.address);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.be.gt(0n);

        const freshTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(freshTs);
        const reduced = balance / 2n;
        const freshProof = await signRegisterCexBalanceProof(
          cexRegistry,
          reporter,
          defiAccount.address,
          freshTs,
          reduced
        );
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, reduced, freshTs, freshProof);

        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(0n);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(reduced);
      });

      describe('invalid params', () => {
        it('reverts for an unknown DeFi account', async () => {
          // prettier-ignore
          await expect(cexRegistry.connect(signer1).removeAccountFromPerimeter(signer1.address, subAccount.address))
            .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
        });

        it('reverts when the caller is neither the operator nor the DeFi account', async () => {
          // prettier-ignore
          await expect(cexRegistry.connect(signer1).removeAccountFromPerimeter(defiAccount.address, subAccount.address))
            .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
        });

        it('reverts when the account is not in the perimeter', async () => {
          // prettier-ignore
          await expect(cexRegistry.connect(defiAccount).removeAccountFromPerimeter(defiAccount.address, signer1.address))
            .to.be.revertedWithCustomError(cexRegistry, 'NotSubAccount');
        });
      });
    });
  });

  describe('setOperator', () => {
    beforeEach(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
    });

    it('the DeFi account can set its operator', async () => {
      await expect(cexRegistry.connect(defiAccount).setOperator(signer1.address))
        .to.emit(cexRegistry, 'OperatorChanged')
        .withArgs(defiAccount.address, signer1.address, ethers.ZeroAddress);
      expect((await cexRegistry.reporterConfig(defiAccount.address)).operator).to.equal(signer1.address);
    });

    it('reverts when called by a non-DeFi account', async () => {
      // prettier-ignore
      await expect(cexRegistry.connect(signer1).setOperator(signer1.address))
        .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
    });

    it('can change the operator to another address', async () => {
      await cexRegistry.connect(defiAccount).setOperator(signer1.address);

      await expect(cexRegistry.connect(defiAccount).setOperator(anotherReporter.address))
        .to.emit(cexRegistry, 'OperatorChanged')
        .withArgs(defiAccount.address, anotherReporter.address, signer1.address);
      expect((await cexRegistry.reporterConfig(defiAccount.address)).operator).to.equal(anotherReporter.address);
    });

    it('can set the operator to the zero address to remove it', async () => {
      await cexRegistry.connect(defiAccount).setOperator(signer1.address);

      await expect(cexRegistry.connect(defiAccount).setOperator(ethers.ZeroAddress))
        .to.emit(cexRegistry, 'OperatorChanged')
        .withArgs(defiAccount.address, ethers.ZeroAddress, signer1.address);
      expect((await cexRegistry.reporterConfig(defiAccount.address)).operator).to.equal(ethers.ZeroAddress);
    });
  });

  describe('reportValidityTimeframe', () => {
    beforeEach(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
    });

    it('returns the configured timeframe and matches reporterConfig', async () => {
      expect(await cexRegistry.reportValidityTimeframe(defiAccount.address)).to.equal(validityTimeframe);
      expect(await cexRegistry.reportValidityTimeframe(defiAccount.address)).to.equal(
        (await cexRegistry.reporterConfig(defiAccount.address)).reportValidityTimeframe
      );
    });

    it('refuses a report aged validityTimeframe - 1: freshness is REPORT_DELIVERY_MAX_DELAY, not the window', async () => {
      // Such a report was once accepted (it is still inside the validity window),
      // but it would land about to expire; freshness is now judged at publication.
      const balance = randomBigInt(6);
      const execTs = (await time.latest()) + 100;
      const ts = execTs - (Number(validityTimeframe) - 1);
      const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);

      await time.setNextBlockTimestamp(execTs);
      // prettier-ignore
      await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
        .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
    });

    it('reverts for a non-DeFi account', async () => {
      // prettier-ignore
      await expect(cexRegistry.reportValidityTimeframe(signer1.address))
        .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
    });
  });

  describe('updateBalance', () => {
    beforeEach(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
      await addToPerimeter(defiAccount, subAccount);
    });

    it('reverts reading currentBalance before any report', async () => {
      // prettier-ignore
      await expect(sar.currentBalance(defiAccount.address))
        .to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');
    });

    const cases: { name: string; defiAccountBalance: bigint; subAccountBalance: bigint }[] = [
      {
        name: 'split between defi and subaccount',
        defiAccountBalance: randomBigInt(8),
        subAccountBalance: randomBigInt(6)
      },
      { name: 'zero subaccount balance', defiAccountBalance: randomBigInt(8), subAccountBalance: 0n },
      { name: 'all tokens on subaccount, defi balance 0', defiAccountBalance: 0n, subAccountBalance: randomBigInt(8) }
    ];

    cases.forEach(({ name, defiAccountBalance, subAccountBalance }) => {
      it(name, async () => {
        const lockAmount = defiAccountBalance + subAccountBalance;
        const vout = randomBigInt(6);

        // Deposit the full amount to the defi account.
        await depositToDefi(defiAccount.address, lockAmount, vout);
        expect(await btcb.balanceOf(defiAccount.address)).to.equal(lockAmount);

        // Move subAccountBalance off the defi account onto the sub-account.
        await btcb.connect(defiAccount).transfer(subAccount.address, subAccountBalance);
        expect(await btcb.balanceOf(subAccount.address)).to.equal(subAccountBalance);
        expect(await btcb.balanceOf(defiAccount.address)).to.equal(defiAccountBalance);

        // The local reporter signs and submits the off-chain (sub-account) balance.
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(
          cexRegistry,
          reporter,
          defiAccount.address,
          ts,
          subAccountBalance
        );
        const tx = await cexRegistry.connect(signer1).updateBalance(defiAccount.address, subAccountBalance, ts, proof);
        // prettier-ignore
        await expect(tx).to.emit(cexRegistry, 'BalanceUpdated')
          .withArgs(defiAccount.address, subAccountBalance, ts);

        // currentBalance = on-chain defi balance + reported off-chain balance.
        expect(await sar.currentBalance(defiAccount.address)).to.equal(lockAmount);
        // The sub-account holds funds it never locked, so it reads as a surplus (negative imbalance).
        expect((await sar.getImbalances([subAccount.address]))[0]).to.equal(-subAccountBalance);
      });
    });

    it('balanceStatus() reflects the latest report', async () => {
      const balance = randomBigInt(6);
      const ts = (await time.latest()) - 1;
      const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
      await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);

      const status = await cexRegistry.balanceStatus(defiAccount.address);
      expect(status.reportedBalance).to.equal(balance);
      expect(status.reportedTimestamp).to.equal(ts);
    });

    describe('updateBalance() invalid inputs', () => {
      it('reverts when the report is older than REPORT_DELIVERY_MAX_DELAY, even inside its validity window', async () => {
        // Freshness is judged at publication: a report may be at most
        // REPORT_DELIVERY_MAX_DELAY old, not merely still inside the 10h validity.
        const maxDelay = Number(await cexRegistry.REPORT_DELIVERY_MAX_DELAY());
        const balance = randomBigInt(6);
        const at = (await time.latest()) + 10;

        // exactly maxDelay old is accepted
        await time.setNextBlockTimestamp(at);
        let ts = at - maxDelay;
        let proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).reportedTimestamp).to.equal(ts);

        // one second older is refused, though far inside the validity window —
        // the old validity-based bound would have let it through
        const at2 = at + 10;
        await time.setNextBlockTimestamp(at2);
        ts = at2 - maxDelay - 1;
        expect(BigInt(maxDelay + 1)).to.be.lt(validityTimeframe);
        proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
      });

      it('reverts when the proof is signed by a non-reporter', async () => {
        const balance = randomBigInt(6);
        const ts = (await time.latest()) - 1;
        // signed by `signer1`, not the registered reporter
        const proof = await signRegisterCexBalanceProof(cexRegistry, signer1, defiAccount.address, ts, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
      });

      it('reverts when the reported balance differs from the signed one', async () => {
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, 100n);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, 101n, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
      });

      it('reverts for an account with no configured reporter', async () => {
        // `signer1` is not registered, so its configured reporter is address(0).
        // The proof check runs first and fails (it recovers to `reporter` != 0),
        // so the call reverts Unauthorized before reaching the UnknownDeFiAddress
        // check inside _updateBalance.
        const balance = randomBigInt(6);
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, signer1.address, ts, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(signer1.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'Unauthorized');
      });

      it('reverts when the timestamp is in the future', async () => {
        const balance = randomBigInt(6);
        const ts = (await time.latest()) + 2;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
      });

      it('reverts when proof expired', async () => {
        const balance = randomBigInt(6);
        const ts = (await time.latest()) - Number(await cexRegistry.BALANCE_VALIDITY_TIMEFRAME());
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
      });

      it('reverts when the report repeats the stored timestamp', async () => {
        // Reports must strictly advance. Accepting one at the stored timestamp would
        // let the very same proof be replayed, and every accepted report clears any
        // requested update — so a replay would satisfy the operator's demand for a
        // fresh report without carrying any new information.
        const balance = randomBigInt(6);
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);

        // the identical proof, replayed
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');

        // and a different balance signed for that same instant
        const other = balance + 1n;
        const otherProof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, other);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, other, ts, otherProof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');

        const status = await cexRegistry.balanceStatus(defiAccount.address);
        expect(status.reportedBalance).to.equal(balance);
        expect(status.reportedTimestamp).to.equal(ts);
      });

      it('a replayed report cannot clear a requested update', async () => {
        const balance = randomBigInt(6);
        const ts = (await time.latest()) - 1;
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);

        await cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address);
        const deadline = (await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp;
        expect(deadline).to.be.gt(0n);

        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
        // the demand for a fresh report still stands
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(deadline);

        // only a report that advances the timestamp clears it
        const newTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(newTs);
        const newProof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, newTs, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, newTs, newProof);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(0n);
      });

      it('reverts when the report is older than a stored one', async () => {
        const balance = randomBigInt(6);
        const tsNew = (await time.latest()) - 1;
        const proofNew = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, tsNew, balance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, tsNew, proofNew);

        const tsOld = tsNew - 1;
        const proofOld = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, tsOld, balance);
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, tsOld, proofOld))
          .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');
      });
    });
  });

  describe('Timing params', () => {
    // Each constant is a default and a *lower* bound — a depositor assurance.
    let PROOF_MIN: bigint;
    let BALANCE_MIN: bigint;
    let DELIVERY_MIN: bigint;

    beforeEach(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
      PROOF_MIN = await cexRegistry.PROOF_TIMESTAMP_VALIDITY_THRESHOLD();
      BALANCE_MIN = await cexRegistry.BALANCE_VALIDITY_TIMEFRAME();
      DELIVERY_MIN = await cexRegistry.REPORT_DELIVERY_EXPECTED_TIMEFRAME();
    });

    it('defaults to the constants', async () => {
      const params = await cexRegistry.getTimingParams();
      expect(params.proofValidityThreshold).to.equal(PROOF_MIN);
      expect(params.balanceValidityTimeframe).to.equal(BALANCE_MIN);
      expect(params.reportDeliveryTimeframe).to.equal(DELIVERY_MIN);
    });

    it('admin sets all three; event carries previous and new values', async () => {
      const newProof = PROOF_MIN * 2n;
      const newBalance = BALANCE_MIN * 2n;
      const newDelivery = DELIVERY_MIN * 4n;
      // prettier-ignore
      await expect(cexRegistry.connect(owner).setTimingParams(newProof, newBalance, newDelivery))
        .to.emit(cexRegistry, 'TimingParamsChanged')
        .withArgs(PROOF_MIN, newProof, BALANCE_MIN, newBalance, DELIVERY_MIN, newDelivery);

      const params = await cexRegistry.getTimingParams();
      expect(params.proofValidityThreshold).to.equal(newProof);
      expect(params.balanceValidityTimeframe).to.equal(newBalance);
      expect(params.reportDeliveryTimeframe).to.equal(newDelivery);

      // the delivery timeframe drives the requestBalanceUpdate deadline
      const execTs = (await time.latest()) + 1;
      await time.setNextBlockTimestamp(execTs);
      // prettier-ignore
      await expect(cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address))
        .to.emit(cexRegistry, 'BalanceUpdateRequested')
        .withArgs(defiAccount.address, BigInt(execTs) + newDelivery);
    });

    it('a widened proof threshold takes effect on perimeter proofs', async () => {
      // a proof aged past the default window is refused...
      const agedTs = (await time.latest()) - Number(PROOF_MIN) - 60;
      const agedProof = await signRegisterCexAccountProof(cexRegistry, subAccount, defiAccount.address, agedTs);
      // prettier-ignore
      await expect(cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, agedTs, agedProof))
        .to.be.revertedWithCustomError(cexRegistry, 'DataTooOld');

      // ...and accepted once the admin widens the window
      await cexRegistry.connect(owner).setTimingParams(PROOF_MIN * 3n, BALANCE_MIN, DELIVERY_MIN);
      // prettier-ignore
      await cexRegistry.connect(defiAccount).addAccountToPerimeter(defiAccount.address, subAccount.address, agedTs, agedProof);
      expect(await cexRegistry.subAccountsNumber(defiAccount.address)).to.equal(1n);
    });

    it('a changed balance validity is snapshotted at reporter registration', async () => {
      const longer = BALANCE_MIN * 2n;
      await cexRegistry.connect(owner).setTimingParams(PROOF_MIN, longer, DELIVERY_MIN);

      // existing registration keeps its snapshot; a new one takes the new value
      expect(await cexRegistry.reportValidityTimeframe(defiAccount.address)).to.equal(BALANCE_MIN);
      await registerReporter(defiAccount2, reporter.address);
      expect(await cexRegistry.reportValidityTimeframe(defiAccount2.address)).to.equal(longer);
    });

    it('rejects values below the constants (the depositor assurances)', async () => {
      const cases: [bigint, bigint, bigint][] = [
        [0n, BALANCE_MIN, DELIVERY_MIN],
        [PROOF_MIN - 1n, BALANCE_MIN, DELIVERY_MIN],
        [PROOF_MIN, 0n, DELIVERY_MIN],
        [PROOF_MIN, BALANCE_MIN - 1n, DELIVERY_MIN],
        [PROOF_MIN, BALANCE_MIN, DELIVERY_MIN - 1n],
        [PROOF_MIN, BALANCE_MIN, 0n]
      ];
      for (const [p, b, d] of cases) {
        // prettier-ignore
        await expect(cexRegistry.connect(owner).setTimingParams(p, b, d))
          .to.be.revertedWithCustomError(cexRegistry, 'InvalidTimeframe');
      }
      // the minimums themselves are accepted
      await cexRegistry.connect(owner).setTimingParams(PROOF_MIN, BALANCE_MIN, DELIVERY_MIN);
    });

    it('rejects when called by not the admin', async () => {
      for (const caller of [operator, reporterAdmin, signer1]) {
        // prettier-ignore
        await expect(cexRegistry.connect(caller).setTimingParams(PROOF_MIN, BALANCE_MIN, DELIVERY_MIN))
          .to.be.revertedWithCustomError(cexRegistry, 'AccessControlUnauthorizedAccount')
          .withArgs(caller.address, await cexRegistry.DEFAULT_ADMIN_ROLE());
      }
    });
  });

  describe('Report deadline', () => {
    describe('Request report', () => {
      const reportedBalance = randomBigInt(6);
      let validity: number;
      let deadlineTimeframe: number;
      let reportedTs: number;
      let deadline: number;

      before(async () => {
        await snapshot.restore();
        await registerReporter(defiAccount, reporter.address);
        validity = Number(await cexRegistry.BALANCE_VALIDITY_TIMEFRAME());
        // This suite's story needs the report to go stale *before* the delivery
        // deadline, so raise the timeframe above BALANCE_VALIDITY_TIMEFRAME (the
        // 6h default is below the 10h validity).
        await cexRegistry
          .connect(owner)
          .setTimingParams(
            await cexRegistry.PROOF_TIMESTAMP_VALIDITY_THRESHOLD(),
            await cexRegistry.BALANCE_VALIDITY_TIMEFRAME(),
            48n * 3600n
          );
        deadlineTimeframe = Number((await cexRegistry.getTimingParams()).reportDeliveryTimeframe);
      });

      it('operator requests a balance update', async () => {
        const execTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(execTs);
        const expectedTs = execTs + deadlineTimeframe;

        // prettier-ignore
        await expect(cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address))
          .to.emit(cexRegistry, 'BalanceUpdateRequested')
          .withArgs(defiAccount.address, expectedTs);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(expectedTs);
      });

      it('requestBalanceUpdate() reverts when called without OPERATOR_ROLE', async () => {
        // prettier-ignore
        await expect(cexRegistry.connect(signer1).requestBalanceUpdate(defiAccount.address))
          .to.be.revertedWithCustomError(cexRegistry, 'AccessControlUnauthorizedAccount')
          .withArgs(signer1.address, await cexRegistry.OPERATOR_ROLE());
      });

      it('operator can request again while one is already pending (overwrites the deadline)', async () => {
        const previous = (await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp;
        const execTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(execTs);
        const expectedTs = execTs + deadlineTimeframe;

        await cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address);
        const current = (await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp;
        expect(current).to.equal(expectedTs);
        expect(current).to.be.gt(previous);
      });

      it('reporter updates the balance within the timeframe and clears the deadline', async () => {
        reportedTs = (await time.latest()) - 1;
        // prettier-ignore
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, reportedTs, reportedBalance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, reportedBalance, reportedTs, proof);

        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(0n);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(reportedBalance);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(reportedBalance);
      });

      it('operator requests another update', async () => {
        const execTs = (await time.latest()) + 1;
        await time.setNextBlockTimestamp(execTs);
        // Clamped: the window starts from the standing report's expiry, not now,
        // so the deadline cannot lapse while the report is still valid (L-07).
        deadline = reportedTs + validity + deadlineTimeframe;

        await cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address);
        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(deadline);
      });

      it('balance goes stale before the deadline: deposited is uint256.max and currentBalance reverts', async () => {
        await time.increaseTo(reportedTs + validity + 1);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(ethers.MaxUint256);
        // prettier-ignore
        await expect(sar.currentBalance(defiAccount.address))
          .to.be.revertedWithCustomError(sar, 'WrongDeFiBalance');
      });

      it('Account imbalance is max uint256', async function () {
        expect((await sar.getImbalances([defiAccount.address]))[0]).to.equal(ethers.MaxUint256 / 2n);
      });

      it('deadline expires: deposited and currentBalance drop to 0', async () => {
        await time.increaseTo(deadline + 1);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(0n);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(0n);
      });

      it('reporter can still update the balance after the deadline and heal the account', async () => {
        const newBalance = randomBigInt(6);
        const ts = (await time.latest()) - 1;
        // prettier-ignore
        const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, newBalance);
        await cexRegistry.connect(signer1).updateBalance(defiAccount.address, newBalance, ts, proof);

        expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.equal(0n);
        expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(newBalance);
        expect(await sar.currentBalance(defiAccount.address)).to.equal(newBalance);
      });

      it('requestBalanceUpdate() reverts for an unknown DeFi account', async () => {
        // prettier-ignore
        await expect(cexRegistry.connect(operator).requestBalanceUpdate(signer1.address))
          .to.be.revertedWithCustomError(cexRegistry, 'UnknownDeFiAddress');
      });
    });
  });

  describe('Revoked reporter is immediately enforceable', () => {
    const balance = randomBigInt(6);

    before(async () => {
      await snapshot.restore();
      await registerReporter(defiAccount, reporter.address);
      const ts = (await time.latest()) - 1;
      const proof = await signRegisterCexBalanceProof(cexRegistry, reporter, defiAccount.address, ts, balance);
      await cexRegistry.connect(signer1).updateBalance(defiAccount.address, balance, ts, proof);
    });

    it('honors the standing report while the reporter is set', async () => {
      expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(balance);
    });

    it('revoking the reporter reads zero at once, overriding a pending update deadline', async () => {
      // A misbehaving owner can hold the balance "unknown" by arming an update
      // deadline (via perimeter churn); revocation is the seizure lever that
      // overrides it, so the account becomes enforceable immediately.
      await cexRegistry.connect(operator).requestBalanceUpdate(defiAccount.address);
      expect((await cexRegistry.balanceStatus(defiAccount.address)).expectedUpdateTimestamp).to.be.gt(0n);

      await cexRegistry.connect(reporterAdmin).unregisterReporter(defiAccount.address);
      expect(await offchainAdapter.deposited(defiAccount.address)).to.equal(0n);
      expect(await sar.currentBalance(defiAccount.address)).to.equal(0n);
    });
  });
});
