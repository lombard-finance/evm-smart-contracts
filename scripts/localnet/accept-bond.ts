import { task } from 'hardhat/config';
import { ethers } from 'ethers';
import * as fs from 'fs';
import { SmartAccountsRegistry } from '../../typechain-types';

/**
 * Task to call acceptBond on SmartAccountsRegistry.
 *
 * Usage:
 *   npx hardhat accept-bond --payload 0x... --signatures "0x...,0x...,0x..." --network localhost
 */

const encode = (types: string[], values: unknown[]) => ethers.AbiCoder.defaultAbiCoder().encode(types, values);

function genProof(signatures: string[]): string {
  const ethSigs: string[] = [];
  for (const sig of signatures) {
    let rawSig = ethers.getBytes(sig);

    // Extract R and S from the serialized signature
    // The serialized format is: 0x30 <length> 0x02 <length-of-R> <R> 0x02 <length-of-S> <S>
    let rStart = 4; // Skip the first 4 bytes (0x30, total length, 0x02, R length)
    let rLength = rawSig[3];

    // skip 0x00
    if (rawSig[4] == 0) {
      rStart += 1;
      rLength -= 1;
    }
    const sStart = rStart + rLength + 2; // Skip R and 0x02
    const sLength = rawSig[rStart + rLength + 1];

    // Copy R and S into proof, padding to 32 bytes each
    const proof: Uint8Array = new Uint8Array(64);
    proof.set(rawSig.slice(rStart, rStart + rLength), 32 - rLength);
    proof.set(rawSig.slice(sStart, sStart + sLength), 64 - sLength);

    ethSigs.push(ethers.hexlify(proof));
  }

  return encode(['bytes[]'], [ethSigs]);
}

task('accept-bond', 'Calls acceptBond on SmartAccountsRegistry')
  .addParam('payload', 'The payload (hex)')
  .addParam('signatures', 'Comma-separated list of signatures (hex)')
  .setAction(async (taskArgs, hre) => {
    const { payload, signatures: signaturesStr } = taskArgs;

    // Parse signatures from comma-separated string
    const signatures = signaturesStr.split(',').map((s: string) => s.trim());
    console.log(`Signatures count: ${signatures.length}`);

    // Generate proof from signatures
    const proof = genProof(signatures);
    console.log(`Generated proof: ${proof.slice(0, 66)}...`);

    // Read deployed addresses
    if (!fs.existsSync('deployments-local.json')) {
      throw new Error('deployments-local.json not found. Run deploy-local first.');
    }
    const addresses = JSON.parse(fs.readFileSync('deployments-local.json', 'utf8'));

    if (!addresses.smartAccountsRegistry) {
      throw new Error('smartAccountsRegistry address not found in deployments-local.json');
    }

    // Get sender (signer = signers[6])
    const signers = await hre.ethers.getSigners();
    const sender = signers[6];
    console.log(`Sender: ${sender.address}`);

    // Get SmartAccountsRegistry contract
    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;

    console.log(`SmartAccountsRegistry: ${addresses.smartAccountsRegistry}`);
    console.log(`Calling acceptBond...`);

    const tx = await sar.connect(sender).processLock(payload, proof);
    const receipt = await tx.wait();

    console.log(`Transaction hash: ${receipt?.hash}`);
    console.log('acceptBond completed');
  });
