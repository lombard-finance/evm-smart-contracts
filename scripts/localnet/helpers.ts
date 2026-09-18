import type { HardhatRuntimeEnvironment } from 'hardhat/types';
import type { Addressable } from '../../test/helpers';

// test/helpers imports the Hardhat runtime, so a static import from a task file
// fails with HH9 while the config is still being defined. Loaded on demand
// instead, which keeps the proof builders in one place.
type CexProofHelpers = typeof import('../../test/helpers');

let cached: CexProofHelpers | undefined;

export async function cexHelpers(): Promise<CexProofHelpers> {
  if (!cached) {
    cached = await import('../../test/helpers');
  }
  return cached;
}

export const testHelpers = cexHelpers;

type BsaHelpers = typeof import('../../test/bsa/helpers');

let cachedBsa: BsaHelpers | undefined;

export async function bsaTestHelpers(): Promise<BsaHelpers> {
  if (!cachedBsa) {
    cachedBsa = await import('../../test/bsa/helpers');
  }
  return cachedBsa;
}

// The proof helpers read only `.address`, but Addressable is a class with a
// private field, so a contract cannot satisfy it structurally.
export function addressable(address: string): Addressable {
  return { address } as unknown as Addressable;
}

// deliverUtxoData and friends take `Contract & Addressable`, which a plain
// contract cannot satisfy structurally because Addressable is a class with a
// private field. They only read `.address`.
export function withAddress<T>(contract: T, address: string): T & Addressable {
  return Object.assign(contract as object, { address }) as T & Addressable;
}

/**
 * The latest block's timestamp. The provider types the block as nullable - it is
 * not, on a node that just answered - so this says what to do about the case
 * rather than asserting it away.
 */
export async function chainTimestamp(hre: HardhatRuntimeEnvironment): Promise<number> {
  const block = await hre.ethers.provider.getBlock('latest');
  if (!block) {
    throw new Error('the node reported no latest block');
  }
  return block.timestamp;
}
