import { ethers } from 'hardhat';
import { expect } from 'chai';
import { Addressable } from 'ethers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { deployContract } from '../helpers';
import { DeFiVaultAdapter, DeFiVaultMock, MintableERC20, MockSmartAccountRegistry } from '../../typechain-types';

describe('DeFiVaultAdapter', function () {
  const amount = 10_000n;

  let token: MintableERC20 & Addressable;
  let sar: MockSmartAccountRegistry & Addressable;
  let vault: DeFiVaultMock & Addressable;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;

  // `minMintLimit` is the smallest slippage-adjusted `minimumMint` a deposit may
  // carry; `slippageBps` shaves that fraction off the previewed shares.
  const deployAdapter = async (slippageBps: bigint, minMintLimit: bigint) =>
    (await deployContract(
      'DeFiVaultAdapter',
      [await vault.getAddress(), await sar.getAddress(), slippageBps, 'vault adapter', minMintLimit],
      false
    )) as DeFiVaultAdapter & Addressable;

  // The registry pulls the token and forwards it, so `deposit`'s caller is the SAR.
  const depositVia = async (adapter: DeFiVaultAdapter & Addressable, to: string, value: bigint) => {
    await token.mint(alice.address, value);
    await token.connect(alice).approve(await sar.getAddress(), value);
    return sar.connect(alice).relayDeposit(await token.getAddress(), await adapter.getAddress(), to, value, '0x');
  };

  beforeEach(async function () {
    [, alice, bob] = await ethers.getSigners();
    token = (await deployContract('MintableERC20', [], false)) as MintableERC20 & Addressable;
    sar = (await deployContract(
      'MockSmartAccountRegistry',
      [await token.getAddress()],
      false
    )) as MockSmartAccountRegistry & Addressable;
    vault = (await deployContract('DeFiVaultMock', [await token.getAddress()], false)) as DeFiVaultMock & Addressable;
  });

  it('constructor rejects a zero minMintLimit', async function () {
    // Zero would be no floor at all: the vault could take the tokens and mint
    // nothing while the deposit still reported success.
    const factory = await ethers.getContractFactory('DeFiVaultAdapter');
    await expect(
      factory.deploy(await vault.getAddress(), await sar.getAddress(), 100n, 'vault adapter', 0n)
    ).to.be.revertedWithCustomError(factory, 'ZeroMinMintLimit');
  });

  it('constructor stores minMintLimit', async function () {
    const adapter = await deployAdapter(100n, 42n);
    expect(await adapter.minMintLimit()).to.be.eq(42n);
  });

  it('deposit passes the slippage-adjusted floor to the vault', async function () {
    const adapter = await deployAdapter(100n, 1n); // 1% slippage
    await depositVia(adapter, bob.address, amount);

    // previewDeposit is 1:1 here, so the floor is 99% of the amount
    expect(await vault.lastMinimumMint()).to.be.eq((amount * 9_900n) / 10_000n);
    expect(await adapter.deposited(bob.address)).to.be.eq(amount);
    expect(await token.balanceOf(await vault.getAddress())).to.be.eq(amount);
    // allowance is not left standing
    expect(await token.allowance(await adapter.getAddress(), await vault.getAddress())).to.be.eq(0n);
  });

  it('deposit refuses when the preview rounds down to no shares', async function () {
    // one share per unit of assets, so anything below a whole unit previews as zero
    await vault.setSharesPerUnit(1n);
    const adapter = await deployAdapter(0n, 1n);
    expect(await vault.previewDeposit(amount)).to.be.eq(0n);

    // prettier-ignore
    await expect(depositVia(adapter, bob.address, amount))
      .to.be.revertedWithCustomError(adapter, 'MinimumMintTooLow')
      .withArgs(0n, 1n);
  });

  it('deposit refuses when the slippage allowance consumes every share', async function () {
    const adapter = await deployAdapter(10_000n, 1n); // 100% slippage
    // prettier-ignore
    await expect(depositVia(adapter, bob.address, amount))
      .to.be.revertedWithCustomError(adapter, 'MinimumMintTooLow')
      .withArgs(0n, 1n);
  });

  it('deposit refuses a floor below the limit even when it is non-zero', async function () {
    const adapter = await deployAdapter(0n, amount + 1n);
    // prettier-ignore
    await expect(depositVia(adapter, bob.address, amount))
      .to.be.revertedWithCustomError(adapter, 'MinimumMintTooLow')
      .withArgs(amount, amount + 1n);

    // exactly at the limit is accepted
    const atLimit = await deployAdapter(0n, amount);
    await depositVia(atLimit, bob.address, amount);
    expect(await adapter.deposited(bob.address)).to.be.eq(amount);
  });

  it('deposited() reports the vault balance', async function () {
    const adapter = await deployAdapter(0n, 1n);
    expect(await adapter.deposited(bob.address)).to.be.eq(0n);
    await depositVia(adapter, bob.address, amount);
    expect(await adapter.deposited(bob.address)).to.be.eq(amount);
    expect(await adapter.deposited(alice.address)).to.be.eq(0n);
  });
});
