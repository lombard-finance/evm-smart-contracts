import { ethers } from 'hardhat';
import { expect } from 'chai';
import { Addressable } from 'ethers';
import { deployContract } from '../helpers';
import {
  FluidProtocolT1Adapter,
  MockFluidResolverFactory,
  MockFluidVaultT1,
  MockSmartAccountRegistry,
  MintableERC20
} from '../../typechain-types';

// Deterministic (non-fork) guard for the finding that `deposited()` read the
// depositor's whole Fluid NFT list before applying the window: the list length
// is attacker-inflatable (position NFTs are transferable and append to the
// recipient), so an unbounded read let anyone make `deposited()` — and thus
// `currentBalance` / `rebalance` — run out of gas and block collateral seizure.
// The fix walks the factory's per-owner enumeration up to `maxPositions`, so the
// read is bounded by the window regardless of how many NFTs the account holds.
describe('FluidProtocolBaseAdapter balance read', function () {
  const MAX_POSITIONS = 3n;
  const SUPPLY = 100n;

  let token: MintableERC20 & Addressable;
  let sar: MockSmartAccountRegistry & Addressable;
  let resolver: MockFluidResolverFactory & Addressable;
  let vault: MockFluidVaultT1 & Addressable;
  let adapter: FluidProtocolT1Adapter & Addressable;
  const depositor = '0x000000000000000000000000000000000000dEaD';

  beforeEach(async function () {
    token = (await deployContract('MintableERC20', [], false)) as MintableERC20 & Addressable;
    sar = (await deployContract(
      'MockSmartAccountRegistry',
      [await token.getAddress()],
      false
    )) as MockSmartAccountRegistry & Addressable;
    resolver = (await deployContract('MockFluidResolverFactory', [], false)) as MockFluidResolverFactory & Addressable;
    vault = (await deployContract('MockFluidVaultT1', [await token.getAddress()], false)) as MockFluidVaultT1 &
      Addressable;
    adapter = (await deployContract(
      'FluidProtocolT1Adapter',
      [await sar.getAddress(), await resolver.getAddress(), await vault.getAddress(), 'fluid adapter', MAX_POSITIONS],
      false
    )) as FluidProtocolT1Adapter & Addressable;
  });

  it('reads only the window even when the account reports far more NFTs', async function () {
    // Five in-vault positions, but the account "holds" a million NFTs and reading
    // any index at or past the window reverts — so a bounded read must stop at
    // MAX_POSITIONS and never touch the out-of-window ids.
    const vaultAddr = await vault.getAddress();
    for (let i = 0; i < 5; i++) {
      await resolver.addPosition(i + 1, vaultAddr, SUPPLY, 0n);
    }
    await resolver.setReportedBalance(1_000_000n);
    await resolver.setRevertAtIndex(MAX_POSITIONS);

    // Sums exactly the first MAX_POSITIONS positions; does not revert.
    expect(await adapter.deposited(depositor)).to.be.eq(SUPPLY * MAX_POSITIONS);
  });

  it('does not scale gas with the length of the account NFT list', async function () {
    const vaultAddr = await vault.getAddress();
    // The in-vault positions occupy the window; everything after is dust.
    for (let i = 0; i < Number(MAX_POSITIONS); i++) {
      await resolver.addPosition(i + 1, vaultAddr, SUPPLY, 0n);
    }
    await resolver.setReportedBalance(MAX_POSITIONS);

    await resolver.addFiller(10n);
    const short = await adapter.deposited.estimateGas(depositor);

    // 800 more, in chunks so no single tx nears the block gas limit.
    for (let i = 0; i < 8; i++) {
      await resolver.addFiller(100n);
    }
    const long = await adapter.deposited.estimateGas(depositor);

    // The window walk never touches the dust tail, so 900 extra NFTs cost
    // nothing. A full-list read (the finding) would grow with the tail and,
    // pushed far enough, run out of gas — blocking `currentBalance`/`rebalance`.
    expect(long).to.be.eq(short);
    expect(await adapter.deposited(depositor)).to.be.eq(SUPPLY * MAX_POSITIONS);
  });

  it('skips ids that belong to other vaults', async function () {
    const vaultAddr = await vault.getAddress();
    await resolver.addPosition(1, vaultAddr, SUPPLY, 0n);
    await resolver.addPosition(2, '0x000000000000000000000000000000000000BEEF', SUPPLY, 0n);
    await resolver.addPosition(3, vaultAddr, SUPPLY, 0n);
    await resolver.setReportedBalance(3n);

    // Only the two in-vault positions count.
    expect(await adapter.deposited(depositor)).to.be.eq(SUPPLY * 2n);
  });
});
