import { ethers } from 'hardhat';
import { expect } from 'chai';
import { deployContract } from '../helpers';
import {
  MintableERC20,
  MockMorphoForAdapter,
  MockSmartAccountRegistry,
  MorphoProtocolAdapter
} from '../../typechain-types';
import { Addressable } from 'ethers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';

describe('MorphoProtocolAdapter', function () {
  let token: MintableERC20 & Addressable;
  let sar: MockSmartAccountRegistry & Addressable;
  let adapter: MorphoProtocolAdapter & Addressable;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;

  async function deployAdapter(
    sar: string,
    morphoAddr: string,
    market: {
      loanToken: string;
      collateralToken: string;
      oracle: string;
      irm: string;
      lltv: bigint;
    }
  ) {
    return (await deployContract(
      'MorphoProtocolAdapter',
      [sar, morphoAddr, 'Morpho Blue (test)', market],
      false
    )) as MorphoProtocolAdapter & Addressable;
  }

  beforeEach(async function () {
    [, alice, bob] = await ethers.getSigners();
    token = (await deployContract('MintableERC20', [], false)) as MintableERC20 & Addressable;
    const tokenAddr = await token.getAddress();
    sar = (await deployContract('MockSmartAccountRegistry', [tokenAddr], false)) as MockSmartAccountRegistry &
      Addressable;
    const sarAddr = await sar.getAddress();
    const morphoAddr = await (await deployContract('MockMorphoForAdapter', [], false)).getAddress();

    const loanToken = ethers.Wallet.createRandom().address;
    const oracle = ethers.Wallet.createRandom().address;
    const irm = ethers.Wallet.createRandom().address;
    const lltv = 1n;
    adapter = await deployAdapter(sarAddr, morphoAddr, {
      loanToken,
      collateralToken: tokenAddr,
      oracle,
      irm,
      lltv
    });
  });

  it('persists collateral token on market at deploy', async function () {
    expect((await adapter.market()).collateralToken).to.equal(await token.getAddress());
  });

  it('persists name at deploy', async function () {
    expect(await adapter.name()).to.equal('Morpho Blue (test)');
  });

  it('isCollateralSide returns true', async function () {
    expect(await adapter.isCollateralSide()).to.equal(true);
  });

  it('deposited returns 0 before any deposit', async function () {
    expect(await adapter.deposited(bob.address)).to.equal(0n);
  });

  it('constructor reverts when morpho is zero address', async function () {
    const MorphoProtocolAdapterFactory = await ethers.getContractFactory('MorphoProtocolAdapter');
    await expect(
      MorphoProtocolAdapterFactory.deploy(sar, ethers.ZeroAddress, 'bad', {
        loanToken: ethers.Wallet.createRandom().address,
        collateralToken: await token.getAddress(),
        oracle: ethers.Wallet.createRandom().address,
        irm: ethers.Wallet.createRandom().address,
        lltv: 1n
      })
    ).to.be.revertedWithCustomError(MorphoProtocolAdapterFactory, 'ZeroAddress');
  });

  it('constructor reverts when collateral token is zero', async function () {
    const morphoAddr = await (await deployContract('MockMorphoForAdapter', [], false)).getAddress();
    const MorphoProtocolAdapterFactory = await ethers.getContractFactory('MorphoProtocolAdapter');
    await expect(
      MorphoProtocolAdapterFactory.deploy(sar, morphoAddr, 'bad', {
        loanToken: ethers.Wallet.createRandom().address,
        collateralToken: ethers.ZeroAddress,
        oracle: ethers.Wallet.createRandom().address,
        irm: ethers.Wallet.createRandom().address,
        lltv: 1n
      })
    ).to.be.revertedWithCustomError(MorphoProtocolAdapterFactory, 'ZeroCollateralToken');
  });

  it('constructor reverts when sar token is neither collateral token nor supply token', async function () {
    const morphoAddr = await (await deployContract('MockMorphoForAdapter', [], false)).getAddress();
    const MorphoProtocolAdapterFactory = await ethers.getContractFactory('MorphoProtocolAdapter');
    await expect(
      MorphoProtocolAdapterFactory.deploy(sar, morphoAddr, 'bad', {
        loanToken: ethers.Wallet.createRandom().address,
        collateralToken: ethers.Wallet.createRandom().address,
        oracle: ethers.Wallet.createRandom().address,
        irm: ethers.Wallet.createRandom().address,
        lltv: 1n
      })
    ).to.be.revertedWithCustomError(MorphoProtocolAdapterFactory, 'UnexpectedToken');
  });

  it('can deploy adapter when SAR token is market supply token', async function () {
    const morphoAddr = await (await deployContract('MockMorphoForAdapter', [], false)).getAddress();
    const MorphoProtocolAdapterFactory = await ethers.getContractFactory('MorphoProtocolAdapter');
    const adapter = await MorphoProtocolAdapterFactory.deploy(sar, morphoAddr, 'bad', {
      loanToken: await token.getAddress(),
      collateralToken: ethers.Wallet.createRandom().address,
      oracle: ethers.Wallet.createRandom().address,
      irm: ethers.Wallet.createRandom().address,
      lltv: 1n
    });
    expect(await adapter.isCollateralSide()).to.equal(false);
  });

  describe('loan side (SAR token is the market loan token)', function () {
    let morpho: MockMorphoForAdapter & Addressable;
    let loanAdapter: MorphoProtocolAdapter & Addressable;
    let loanMarket: {
      loanToken: string;
      collateralToken: string;
      oracle: string;
      irm: string;
      lltv: bigint;
    };

    beforeEach(async function () {
      morpho = (await deployContract('MockMorphoForAdapter', [], false)) as MockMorphoForAdapter & Addressable;
      loanMarket = {
        loanToken: await token.getAddress(),
        collateralToken: ethers.Wallet.createRandom().address,
        oracle: ethers.Wallet.createRandom().address,
        irm: ethers.Wallet.createRandom().address,
        lltv: 1n
      };
      loanAdapter = await deployAdapter(await sar.getAddress(), await morpho.getAddress(), loanMarket);
      expect(await loanAdapter.isCollateralSide()).to.equal(false);
    });

    it('deposited reports the supplied assets, not the collateral', async function () {
      const amount = 1000n;
      await token.mint(alice.address, amount);
      await token.connect(alice).approve(await sar.getAddress(), amount);
      await sar
        .connect(alice)
        .relayDeposit(await token.getAddress(), await loanAdapter.getAddress(), bob.address, amount, '0x');

      // sole supplier, so the assets -> shares -> assets round trip is exact
      expect(await loanAdapter.deposited(bob.address)).to.equal(amount);
    });

    it('deposited ignores borrow shares', async function () {
      // A pure borrower holds no supply shares. Reading the position's second
      // return value instead of the first would report this as supplied assets.
      await morpho.setBorrowShares(loanMarket, bob.address, 5_000_000_000n);
      expect(await loanAdapter.deposited(bob.address)).to.equal(0n);

      // and a supplier who also borrows still reports only what it supplied
      const amount = 1000n;
      await token.mint(alice.address, amount);
      await token.connect(alice).approve(await sar.getAddress(), amount);
      await sar
        .connect(alice)
        .relayDeposit(await token.getAddress(), await loanAdapter.getAddress(), bob.address, amount, '0x');
      expect(await loanAdapter.deposited(bob.address)).to.equal(amount);
    });
  });

  // Note: this is a general sanity check, not a regression guard for the tuple
  // fix. The mis-decode only affected the loan-side branch; the collateral side
  // returns position.collateral (the third value) in both the old and fixed code,
  // so no collateral-side test can distinguish them.
  it('deposited on the collateral side returns collateral, unaffected by a borrow position', async function () {
    const morpho = (await deployContract('MockMorphoForAdapter', [], false)) as MockMorphoForAdapter & Addressable;
    const collateralMarket = {
      loanToken: ethers.Wallet.createRandom().address,
      collateralToken: await token.getAddress(),
      oracle: ethers.Wallet.createRandom().address,
      irm: ethers.Wallet.createRandom().address,
      lltv: 1n
    };
    const collateralAdapter = await deployAdapter(await sar.getAddress(), await morpho.getAddress(), collateralMarket);

    const amount = 1000n;
    await token.mint(alice.address, amount);
    await token.connect(alice).approve(await sar.getAddress(), amount);
    await sar
      .connect(alice)
      .relayDeposit(await token.getAddress(), await collateralAdapter.getAddress(), bob.address, amount, '0x');
    await morpho.setBorrowShares(collateralMarket, bob.address, 5_000_000_000n);

    expect(await collateralAdapter.deposited(bob.address)).to.equal(amount);
  });

  it('deposit pulls collateral from caller and credits onBehalf in Morpho', async function () {
    const amount = 1000n;
    await token.mint(alice.address, amount);
    await token.connect(alice).approve(await sar.getAddress(), amount);

    await sar
      .connect(alice)
      .relayDeposit(await token.getAddress(), await adapter.getAddress(), bob.address, amount, '0x');
    expect(await adapter.deposited(bob.address)).to.equal(amount);
  });
});
