import { task } from 'hardhat/config';
import * as fs from 'fs';
import { Consortium } from '../../typechain-types';
import { testHelpers } from './helpers';

/**
 * Applies the initial validator set to the Consortium, so the localnet can
 * produce consortium proofs. Without one nothing that needs a notary signature
 * works - LockConfirmed delivery in particular.
 *
 * With no --payload the set is built from the node's mnemonic accounts
 * (default 11 and 12, weight 1 each, threshold 2) and the indices are written
 * to localnet/valset.json, so later tasks sign with the same notaries. That is
 * what mint-deposit reads.
 *
 * With --payload the given bytes are applied as they are, and nothing is
 * written to valset.json: the notary keys behind an external payload are
 * unknown here, so tasks that need to sign will not find a set they can use.
 *
 * setInitialValidatorSet only works once per Consortium, so a second run is a
 * no-op rather than a failure: callers use this to ensure a set exists.
 *
 * Usage:
 *   npx hardhat set-initial-valset --network localhost
 *   npx hardhat set-initial-valset --notaries 11,12,13 --threshold 2 --network localhost
 *   npx hardhat set-initial-valset --payload 0x... --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
const VALSET_FILE = 'localnet/valset.json';

task('set-initial-valset', 'Applies the initial validator set to the Consortium')
  .addOptionalParam('payload', 'Pre-built validator set payload (hex); generated when unset')
  .addOptionalParam('notaries', 'Comma-separated account indices to use as notaries', '11,12')
  .addOptionalParam('threshold', 'Signature weight required', '2')
  .addOptionalParam('epoch', 'Validator set epoch', '1')
  .setAction(async (taskArgs, hre) => {
    const { getSignersWithPrivateKeys, getPayloadForAction, NEW_VALSET } = await testHelpers();

    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(ADDRESSES_FILE)) {
      throw new Error(`${ADDRESSES_FILE} not found. Run deploy-sar first.`);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));
    if (!addresses.consortium) {
      throw new Error(`consortium address not found in ${ADDRESSES_FILE}`);
    }
    const consortium = (await hre.ethers.getContractAt('Consortium', addresses.consortium)) as Consortium;

    const supplied: string | undefined = taskArgs.payload;
    const indices: number[] = taskArgs.notaries.split(',').map((s: string) => Number(s.trim()));
    const signers = await getSignersWithPrivateKeys();
    const notaries = supplied
      ? []
      : indices.map(i => {
          if (!signers[i]) {
            throw new Error(`account ${i} is beyond the node's ${signers.length} accounts`);
          }
          return signers[i];
        });

    const payload =
      supplied ??
      getPayloadForAction(
        [Number(taskArgs.epoch), notaries.map(n => n.publicKey), notaries.map(() => 1), Number(taskArgs.threshold), 1],
        NEW_VALSET
      );

    const epoch = await consortium.curEpoch();
    if (epoch > 0n) {
      console.log(`Validator set already applied at epoch ${epoch}, nothing to do`);
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      if (!supplied && !fs.existsSync(VALSET_FILE)) {
        throw new Error(
          `${VALSET_FILE} is missing but epoch is ${epoch}: the set was applied ` +
            `by something else and the notary keys are unknown. Restart the chain.`
        );
      }
      return;
    }

    if (supplied) {
      console.log('Applying the supplied validator set payload');
    } else {
      console.log(`Applying validator set: ${notaries.length} notaries, threshold ${taskArgs.threshold}`);
      notaries.forEach((n, i) => console.log(`  [${indices[i]}] ${n.address}`));
    }

    const [owner] = await hre.ethers.getSigners();
    const tx = await consortium.connect(owner).setInitialValidatorSet(payload);
    await tx.wait();
    console.log(`  epoch now ${await consortium.curEpoch()}`);

    if (supplied) {
      console.log(`  no ${VALSET_FILE} written: the notary keys behind this payload are unknown`);
      return;
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    fs.writeFileSync(
      VALSET_FILE,
      JSON.stringify(
        {
          epoch: Number(taskArgs.epoch),
          threshold: Number(taskArgs.threshold),
          notaries: indices
        },
        null,
        2
      )
    );
    console.log(`  notary indices written to ${VALSET_FILE}`);
  });
