import { task } from 'hardhat/config';
import * as fs from 'fs';
import { randomBytes } from 'ethers';
import { Mailbox, SmartAccountsRegistry } from '../../typechain-types';
import { bsaTestHelpers, testHelpers, withAddress } from './helpers';

/**
 * Mints a deposit for an account: registers it and confirms it, by reusing
 * test/bsa/helpers deliverUtxoData: verifyAndStoreLockData on the registry,
 * then the consortium-signed LockConfirmed message through the mailbox. The
 * lock ends CollateralActive.
 *
 * The lock data is synthetic - the tweak and signatures are the contract
 * suite's canned constants, which no arbiter key can verify. Balance cases
 * want this one; verify-* cases want store-lock, which registers a lock built
 * by bsa-cli against a real arbiter key.
 *
 * The account ends up with expectedBalance += amount and the matching LBTC
 * minted, so its imbalance is zero. Move the tokens away afterwards and the
 * account is in deficit, which is the only way the oracle sees a negative
 * excess.
 *
 * Needs set-initial-valset first, or the LockConfirmed proof cannot be produced.
 *
 * Usage:
 *   npx hardhat mint-deposit --account 0x... --amount 100000 --network localhost
 *   npx hardhat mint-deposit --account 0x... --amount 100000 --txid 0x... --vout 1 --network localhost
 */

// The fs calls below take this repo's own artifact paths, or a file name the
// operator typed on the command line: there is no untrusted input to sanitise,
// so the non-literal-filename rule is answered once here.
const ADDRESSES_FILE = 'localnet/addresses.json';
const VALSET_FILE = 'localnet/valset.json';

task('mint-deposit', 'Registers and confirms a synthetic deposit (ends CollateralActive)')
  .addParam('account', 'Destination account the deposit mints to')
  .addParam('amount', 'Deposit value in satoshi')
  .addOptionalParam('txid', 'Bitcoin txid, reversed byte order (random if unset)')
  .addOptionalParam('vout', 'Output index', '0')
  .addOptionalParam('adapter', 'DeFi adapter to forward into (default: none)')
  .setAction(async (taskArgs, hre) => {
    const { getSignersWithPrivateKeys, encode } = await testHelpers();
    const { deliverUtxoData, signatures3, tweak, unlockAddressScript } = await bsaTestHelpers();

    // eslint-disable-next-line security/detect-non-literal-fs-filename
    if (!fs.existsSync(VALSET_FILE)) {
      throw new Error(`${VALSET_FILE} not found. Run set-initial-valset first.`);
    }
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const valset = JSON.parse(fs.readFileSync(VALSET_FILE, 'utf8'));
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const addresses = JSON.parse(fs.readFileSync(ADDRESSES_FILE, 'utf8'));

    const signers = await getSignersWithPrivateKeys();
    // verifyAndStoreLockData is OPERATOR_ROLE, which deploy-sar grants to
    // signers[2]; owner does not hold it.
    const operator = signers[2];
    const sender = signers[0];
    const notaries = valset.notaries.map((i: number) => signers[i]);

    const sar = (await hre.ethers.getContractAt(
      'SmartAccountsRegistry',
      addresses.smartAccountsRegistry
    )) as SmartAccountsRegistry;
    const mailbox = (await hre.ethers.getContractAt('Mailbox', addresses.mailbox)) as Mailbox;

    const txid = taskArgs.txid ?? '0x' + Buffer.from(randomBytes(32)).toString('hex');
    const adapter = taskArgs.adapter ?? hre.ethers.ZeroAddress;

    console.log(`Minting ${taskArgs.amount} sat to ${taskArgs.account}`);
    console.log(`  txid ${txid}:${taskArgs.vout}, adapter ${adapter}`);

    const { chainId } = await hre.ethers.provider.getNetwork();
    const tx = await deliverUtxoData(
      withAddress(sar, addresses.smartAccountsRegistry),
      operator,
      withAddress(mailbox, addresses.mailbox),
      txid,
      Number(taskArgs.vout),
      BigInt(taskArgs.amount),
      taskArgs.account,
      adapter,
      tweak,
      signatures3,
      unlockAddressScript,
      encode(['address'], [addresses.smartAccountsRegistry]),
      notaries,
      notaries.map(() => true),
      sender,
      // This chain, and the ledger path deploy-sar actually enabled.
      {
        dstChainId: encode(['uint256'], [chainId]),
        ledgerChainId: addresses.ledgerChainId,
        ledgerMailbox: addresses.ledgerMailbox
      }
    );
    const receipt = await tx.wait();
    console.log(`  confirmed in ${receipt?.hash}`);

    const [imbalance] = await sar.getImbalances([taskArgs.account]);
    console.log(`  imbalance now ${imbalance} (zero until the balance moves away)`);
    return { txid, vout: Number(taskArgs.vout) };
  });
