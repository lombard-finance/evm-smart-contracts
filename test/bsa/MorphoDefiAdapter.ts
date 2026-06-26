import { ethers } from 'hardhat';
import { expect } from 'chai';
import { deployContract } from '../helpers';
import { MintableERC20, MockSmartAccountRegistry, MorphoProtocolAdapter } from '../../typechain-types';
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
