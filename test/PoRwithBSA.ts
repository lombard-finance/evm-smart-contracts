import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import { PoRwithBSA } from '../typechain-types';
import { Signer } from 'ethers';
import { deployContract } from './helpers';

enum AddressType {
  Unknown = 0,
  Signing = 1,
  BSAVault = 2,
  BSARebalanceChallenge = 3,
  BSAUnlockingTimelock = 4,
  BSAUnlockingChallenge = 5
}

const MSG1 = 'Lombard PoR bc1hot';
const MSG2 = 'Lombard PoR bc1cold';
const SIG1 = ethers.keccak256('0x01');
const SIG2 = ethers.keccak256('0x02');
const TWEAK1 = ethers.keccak256('0x11');
const TWEAK2 = ethers.keccak256('0x12');
const TWEAK3 = ethers.keccak256('0x13');

type Entry = {
  addressStr: string;
  addressType: AddressType;
  operatorIndex: number;
  vaultIndex: number;
  message: string;
  proof: string;
};

const EMPTY: Entry = {
  addressStr: '',
  addressType: AddressType.Unknown,
  operatorIndex: 0,
  vaultIndex: 0,
  message: '',
  proof: '0x'
};

function plain(data: any): Entry {
  return {
    addressStr: data.addressStr,
    addressType: Number(data.addressType),
    operatorIndex: Number(data.operatorIndex),
    vaultIndex: Number(data.vaultIndex),
    message: data.message,
    proof: data.proof
  };
}

const signing = (addressStr: string, message: string, proof: string): Entry => ({
  ...EMPTY,
  addressStr,
  addressType: AddressType.Signing,
  message,
  proof
});
const vault = (addressStr: string, operatorIndex: number, proof: string): Entry => ({
  ...EMPTY,
  addressStr,
  addressType: AddressType.BSAVault,
  operatorIndex,
  proof
});
// vault index is the vault's position in the list, 1 in most fixtures below
const account = (addressStr: string, addressType: AddressType, v: Entry, vaultIndex = 1): Entry => ({
  ...EMPTY,
  addressStr,
  addressType,
  operatorIndex: v.operatorIndex,
  vaultIndex,
  proof: v.proof
});

describe('PoRwithBSA', function () {
  let por: PoRwithBSA;
  let owner: Signer;
  let operator: Signer;

  before(async function () {
    await network.provider.request({ method: 'hardhat_reset', params: [] });
  });

  beforeEach(async () => {
    [owner, operator] = await ethers.getSigners();
    const factory = await ethers.getContractFactory('PoRwithBSA');
    const contract = await deployContract('PoRwithBSA', [await owner.getAddress()], true, true);

    por = factory.attach(await contract.getAddress()) as PoRwithBSA;
    await por.grantRole(await por.OPERATOR_ROLE(), await operator.getAddress());
  });

  describe('Initialization', function () {
    it('should set the owner correctly', async function () {
      expect(await por.hasRole(await por.DEFAULT_ADMIN_ROLE(), await owner.getAddress())).to.be.true;
      expect(await por.getOperatorPubkeysCount()).to.equal(0);
      expect(await por.getPoRAddressListLength()).to.equal(0);
    });
  });

  describe('Operator pubkey operations', function () {
    it('should add operator pubkeys and emit event with their index', async function () {
      const key1 = ethers.randomBytes(65);
      const key2 = ethers.randomBytes(65);
      const id1 = ethers.keccak256(key1);
      const id2 = ethers.keccak256(key2);
      await expect(por.connect(owner).addOperatorPubkey(key1))
        .to.emit(por, 'OperatorPubkeyAdded')
        .withArgs(id1, 0, ethers.hexlify(key1));
      await expect(por.connect(owner).addOperatorPubkey(key2))
        .to.emit(por, 'OperatorPubkeyAdded')
        .withArgs(id2, 1, ethers.hexlify(key2));

      expect(await por.getOperatorPubkeysCount()).to.equal(2);
      const byIndex = await por['getOperatorPubkeyData(uint256)'](1);
      expect(byIndex.pubkey).to.equal(ethers.hexlify(key2));
      expect(byIndex.derivedAddressesCount).to.equal(0);
      const [index, byId] = await por['getOperatorPubkeyData(bytes32)'](id2);
      expect(index).to.equal(1);
      expect(byId.pubkey).to.equal(ethers.hexlify(key2));
    });

    it('should return empty data for unknown id', async function () {
      const [index, data] = await por['getOperatorPubkeyData(bytes32)'](ethers.ZeroHash);
      expect(index).to.equal(0);
      expect(data.pubkey).to.equal('0x');
      expect(data.derivedAddressesCount).to.equal(0);
    });

    it('should revert if operator pubkey already exists', async function () {
      const key = ethers.randomBytes(65);
      await por.connect(owner).addOperatorPubkey(key);

      // prettier-ignore
      await expect(por.connect(owner).addOperatorPubkey(key))
        .to.be.revertedWithCustomError(por, 'OperatorPubkeyAlreadyExists')
        .withArgs(ethers.hexlify(key));
    });

    it('should revert if pubkey is invalid', async function () {
      // prettier-ignore
      await expect(por.connect(owner).addOperatorPubkey(ethers.randomBytes(64)))
        .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkey');
      // prettier-ignore
      await expect(por.connect(owner).addOperatorPubkey(ethers.randomBytes(33)))
        .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkey');
    });

    it('should delete operator pubkey leaving an empty slot', async function () {
      const key1 = ethers.randomBytes(65);
      const key2 = ethers.randomBytes(65);
      const id1 = ethers.keccak256(key1);
      await por.connect(owner).addOperatorPubkey(key1);
      await por.connect(owner).addOperatorPubkey(key2);

      await expect(por.connect(owner).deleteOperatorPubkey(key1))
        .to.emit(por, 'OperatorPubkeyDeleted')
        .withArgs(id1, 0, ethers.hexlify(key1));

      // slot 0 is kept empty, slot 1 is untouched
      expect(await por.getOperatorPubkeysCount()).to.equal(2);
      expect((await por['getOperatorPubkeyData(uint256)'](0)).pubkey).to.equal('0x');
      expect((await por['getOperatorPubkeyData(uint256)'](1)).pubkey).to.equal(ethers.hexlify(key2));
      const [index, data] = await por['getOperatorPubkeyData(bytes32)'](id1);
      expect(index).to.equal(0);
      expect(data.pubkey).to.equal('0x');

      // re-adding appends a new slot
      await expect(por.connect(owner).addOperatorPubkey(key1))
        .to.emit(por, 'OperatorPubkeyAdded')
        .withArgs(id1, 2, ethers.hexlify(key1));
      expect(await por.getOperatorPubkeysCount()).to.equal(3);
    });

    it('should revert if operator pubkey still derives addresses', async function () {
      const key = ethers.randomBytes(65);
      await por.connect(owner).addOperatorPubkey(key);
      await por
        .connect(operator)
        .addAddresses(['bc1vault1'], ethers.keccak256(key), [AddressType.BSAVault], [''], [TWEAK1]);
      // prettier-ignore
      await expect(por.connect(owner).deleteOperatorPubkey(key))
        .to.be.revertedWithCustomError(por, 'OperatorPubkeyCannotBeDeleted');

      // deletable again once the derived address is gone
      await por.connect(owner).deleteAddresses(['bc1vault1']);
      await por.connect(owner).deleteOperatorPubkey(key);
    });

    it('should revert if operator pubkey does not exist', async function () {
      const key = ethers.randomBytes(65);
      // prettier-ignore
      await expect(por.connect(owner).deleteOperatorPubkey(key))
        .to.be.revertedWithCustomError(por, 'OperatorPubkeyDoesNotExist')
        .withArgs(ethers.hexlify(key));
    });

    it('should revert if not called by owner', async function () {
      // prettier-ignore
      await expect(por.connect(operator).addOperatorPubkey(ethers.randomBytes(65)))
        .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
        .withArgs(await operator.getAddress(), await por.DEFAULT_ADMIN_ROLE());

      // prettier-ignore
      await expect(por.connect(operator).deleteOperatorPubkey(ethers.randomBytes(65)))
        .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
        .withArgs(await operator.getAddress(), await por.DEFAULT_ADMIN_ROLE());
    });
  });

  describe('Addresses operations', function () {
    const pubkey1 = ethers.randomBytes(65);
    const pubkey2 = ethers.randomBytes(65);
    const id1 = ethers.keccak256(pubkey1);
    const id2 = ethers.keccak256(pubkey2);

    const hot = signing('bc1hot', MSG1, SIG1);
    const cold = signing('bc1cold', MSG2, SIG2);
    const vault1 = vault('bc1vault1', 0, TWEAK1);
    const vault2 = vault('bc1vault2', 0, TWEAK2);
    const vault3 = vault('bc1vault3', 1, TWEAK3);
    const rca1 = account('bc1rca1', AddressType.BSARebalanceChallenge, vault1);
    const uta1 = account('bc1uta1', AddressType.BSAUnlockingTimelock, vault1);
    const uca1 = account('bc1uca1', AddressType.BSAUnlockingChallenge, vault1);

    const countOf = async (id: string) => (await por['getOperatorPubkeyData(bytes32)'](id))[1].derivedAddressesCount;
    const byAddresses = async (addresses: string[]) =>
      (await por['getPoRAddressesData(string[])'](addresses)).map(plain);
    const all = async () => (await por['getPoRAddressesData()']()).map(plain);

    beforeEach(async () => {
      await por.connect(owner).addOperatorPubkey(pubkey1); // index 0
      await por.connect(owner).addOperatorPubkey(pubkey2); // index 1
    });

    describe('Add Addresses', function () {
      it('should add signing addresses', async function () {
        await expect(
          por
            .connect(operator)
            .addAddresses(
              ['bc1hot', 'bc1cold'],
              ethers.ZeroHash,
              [AddressType.Signing, AddressType.Signing],
              [MSG1, MSG2],
              [SIG1, SIG2]
            )
        )
          .to.emit(por, 'AddressAdded')
          .withArgs('bc1hot', ethers.ZeroHash, AddressType.Signing, MSG1, SIG1)
          .and.to.emit(por, 'AddressAdded')
          .withArgs('bc1cold', ethers.ZeroHash, AddressType.Signing, MSG2, SIG2);

        expect(await byAddresses(['bc1hot', 'bc1cold'])).to.deep.equal([hot, cold]);
        expect(await por.getPoRAddressListLength()).to.equal(2);
      });

      it('should add vault addresses and count them for the operator', async function () {
        await expect(
          por
            .connect(operator)
            .addAddresses(
              ['bc1vault1', 'bc1vault2'],
              id1,
              [AddressType.BSAVault, AddressType.BSAVault],
              ['', ''],
              [TWEAK1, TWEAK2]
            )
        )
          .to.emit(por, 'AddressAdded')
          .withArgs('bc1vault1', id1, AddressType.BSAVault, '', TWEAK1)
          .and.to.emit(por, 'AddressAdded')
          .withArgs('bc1vault2', id1, AddressType.BSAVault, '', TWEAK2);

        expect(await byAddresses(['bc1vault1', 'bc1vault2'])).to.deep.equal([vault1, vault2]);
        expect(await countOf(id1)).to.equal(2);
        expect(await countOf(id2)).to.equal(0);
      });

      it('should store the operator index of the second operator', async function () {
        await por.connect(operator).addAddresses(['bc1vault3'], id2, [AddressType.BSAVault], [''], [TWEAK3]);
        const [data] = await byAddresses(['bc1vault3']);
        expect(data).to.deep.equal(vault3);
        expect((await por['getOperatorPubkeyData(uint256)'](data.operatorIndex)).pubkey).to.equal(
          ethers.hexlify(pubkey2)
        );
        expect(await countOf(id2)).to.equal(1);
      });

      it('should revert if array lengths do not match', async function () {
        const cases: [AddressType[], string[], string[]][] = [
          [[AddressType.Signing, AddressType.Signing], [MSG1], [SIG1]],
          [[AddressType.Signing], [MSG1, MSG2], [SIG1]],
          [[AddressType.Signing], [MSG1], [SIG1, SIG2]]
        ];
        for (const [types, messages, proofs] of cases) {
          await expect(
            por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, types, messages, proofs)
          ).to.be.revertedWithCustomError(por, 'ArrayLengthMismatch');
        }
      });

      it('should revert if address type is unknown or a vault account', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Unknown], [MSG1], [SIG1]))
          .to.be.revertedWithCustomError(por, 'InvalidAddressType')
          .withArgs('bc1hot', AddressType.Unknown);
        for (const t of [
          AddressType.BSARebalanceChallenge,
          AddressType.BSAUnlockingTimelock,
          AddressType.BSAUnlockingChallenge
        ]) {
          // prettier-ignore
          await expect(por.connect(operator).addAddresses(['bc1rca1'], id1, [t], [''], [TWEAK1]))
            .to.be.revertedWithCustomError(por, 'InvalidAddressType')
            .withArgs('bc1rca1', t);
        }
      });

      it('should revert if a signing address carries an operator id', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1', 'bc1hot'], id1, [AddressType.BSAVault, AddressType.Signing], ['', MSG1], [TWEAK1, SIG1]))
          .to.be.revertedWithCustomError(por, 'AddressTypeOperatorMismatch')
          .withArgs('bc1hot', AddressType.Signing, id1);
      });

      it('should revert if a vault address has no operator id', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot', 'bc1vault1'], ethers.ZeroHash, [AddressType.Signing, AddressType.BSAVault], [MSG1, ''], [SIG1, TWEAK1]))
          .to.be.revertedWithCustomError(por, 'AddressTypeOperatorMismatch')
          .withArgs('bc1vault1', AddressType.BSAVault, ethers.ZeroHash);
      });

      it('should revert if operator id is unknown or deleted', async function () {
        const unknownId = ethers.keccak256(ethers.randomBytes(65));
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], unknownId, [AddressType.BSAVault], [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkeyId')
          .withArgs(unknownId);

        await por.connect(owner).deleteOperatorPubkey(pubkey1);
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, [AddressType.BSAVault], [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkeyId')
          .withArgs(id1);
      });

      it('should revert if proof is empty', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1hot', '0x');
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, [AddressType.BSAVault], [''], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1vault1', '0x');
      });

      it('should revert if signing address has no message', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [''], [SIG1]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1hot', '');
      });

      it('should revert if vault address carries a message', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, [AddressType.BSAVault], [MSG1], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1vault1', MSG1);
      });

      it('should revert if address already exists', async function () {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]);

        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], id1, [AddressType.BSAVault], [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'AddressAlreadyExists')
          .withArgs('bc1hot');
      });

      it('should revert if the same address repeats within the batch', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot', 'bc1hot'], ethers.ZeroHash, [AddressType.Signing, AddressType.Signing], [MSG1, MSG2], [SIG1, SIG2]))
          .to.be.revertedWithCustomError(por, 'AddressAlreadyExists')
          .withArgs('bc1hot');
      });

      it('should revert if not called by operator', async function () {
        // prettier-ignore
        await expect(por.connect(owner).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]))
          .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
          .withArgs(await owner.getAddress(), await por.OPERATOR_ROLE());
      });
    });

    describe('Add Vault Accounts', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]);
        await por
          .connect(operator)
          .addAddresses(
            ['bc1vault1', 'bc1vault2'],
            id1,
            [AddressType.BSAVault, AddressType.BSAVault],
            ['', ''],
            [TWEAK1, TWEAK2]
          );
      });

      it('should add all three accounts sharing the vault tweak', async function () {
        await expect(
          por
            .connect(operator)
            .addVaultAccounts(
              'bc1vault1',
              ['bc1rca1', 'bc1uta1', 'bc1uca1'],
              [AddressType.BSARebalanceChallenge, AddressType.BSAUnlockingTimelock, AddressType.BSAUnlockingChallenge]
            )
        )
          .to.emit(por, 'VaultAccountAdded')
          .withArgs('bc1rca1', 'bc1vault1', AddressType.BSARebalanceChallenge)
          .and.to.emit(por, 'VaultAccountAdded')
          .withArgs('bc1uta1', 'bc1vault1', AddressType.BSAUnlockingTimelock)
          .and.to.emit(por, 'VaultAccountAdded')
          .withArgs('bc1uca1', 'bc1vault1', AddressType.BSAUnlockingChallenge);

        // accounts appear in the plain list with the vault's operator and tweak
        expect(await all()).to.deep.equal([hot, vault1, vault2, rca1, uta1, uca1]);
        expect(await por.getPoRAddressListLength()).to.equal(6);
        expect(await countOf(id1)).to.equal(5);
      });

      it('should add a subset of accounts', async function () {
        await por.connect(operator).addVaultAccounts('bc1vault1', ['bc1uta1'], [AddressType.BSAUnlockingTimelock]);
        expect(await byAddresses(['bc1uta1', 'bc1rca1'])).to.deep.equal([uta1, EMPTY]);
        expect(await countOf(id1)).to.equal(3);
      });

      it('should follow a vault tweak update', async function () {
        await por.connect(operator).addVaultAccounts('bc1vault1', ['bc1rca1'], [AddressType.BSARebalanceChallenge]);
        await por.connect(operator).updateProofs(['bc1vault1'], [''], [TWEAK3]);
        expect(await byAddresses(['bc1rca1'])).to.deep.equal([{ ...rca1, proof: TWEAK3 }]);
      });

      it('should revert if array lengths do not match', async function () {
        await expect(
          por
            .connect(operator)
            .addVaultAccounts(
              'bc1vault1',
              ['bc1rca1'],
              [AddressType.BSARebalanceChallenge, AddressType.BSAUnlockingTimelock]
            )
        ).to.be.revertedWithCustomError(por, 'ArrayLengthMismatch');
      });

      it('should revert if the vault does not exist', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addVaultAccounts('bc1nonexisting', ['bc1rca1'], [AddressType.BSARebalanceChallenge]))
          .to.be.revertedWithCustomError(por, 'AddressDoesNotExist')
          .withArgs('bc1nonexisting');
      });

      it('should revert if the target is not a vault', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addVaultAccounts('bc1hot', ['bc1rca1'], [AddressType.BSARebalanceChallenge]))
          .to.be.revertedWithCustomError(por, 'InvalidAddressType')
          .withArgs('bc1hot', AddressType.Signing);

        await por.connect(operator).addVaultAccounts('bc1vault1', ['bc1rca1'], [AddressType.BSARebalanceChallenge]);
        // prettier-ignore
        await expect(por.connect(operator).addVaultAccounts('bc1rca1', ['bc1uta1'], [AddressType.BSAUnlockingTimelock]))
          .to.be.revertedWithCustomError(por, 'InvalidAddressType')
          .withArgs('bc1rca1', AddressType.BSARebalanceChallenge);
      });

      it('should revert if the account type is not BSARebalanceChallenge, BSAUnlockingTimelock or BSAUnlockingChallenge', async function () {
        for (const t of [AddressType.Unknown, AddressType.Signing, AddressType.BSAVault]) {
          // prettier-ignore
          await expect(por.connect(operator).addVaultAccounts('bc1vault1', ['bc1rca1'], [t]))
            .to.be.revertedWithCustomError(por, 'InvalidAddressType')
            .withArgs('bc1rca1', t);
        }
      });

      it('should revert if the account address already exists', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addVaultAccounts('bc1vault1', ['bc1vault2'], [AddressType.BSARebalanceChallenge]))
          .to.be.revertedWithCustomError(por, 'AddressAlreadyExists')
          .withArgs('bc1vault2');
      });

      it('should revert if not called by operator', async function () {
        // prettier-ignore
        await expect(por.connect(owner).addVaultAccounts('bc1vault1', ['bc1rca1'], [AddressType.BSARebalanceChallenge]))
          .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
          .withArgs(await owner.getAddress(), await por.OPERATOR_ROLE());
      });
    });

    describe('Delete Addresses', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]);
        await por
          .connect(operator)
          .addAddresses(
            ['bc1vault1', 'bc1vault2'],
            id1,
            [AddressType.BSAVault, AddressType.BSAVault],
            ['', ''],
            [TWEAK1, TWEAK2]
          );
      });

      it('should delete the last address and decrement operator counter', async function () {
        await expect(por.connect(owner).deleteAddresses(['bc1vault2']))
          .to.emit(por, 'AddressDeleted')
          .withArgs('bc1vault2');

        expect(await byAddresses(['bc1vault1', 'bc1vault2'])).to.deep.equal([vault1, EMPTY]);
        expect(await countOf(id1)).to.equal(1);
        expect(await por.getPoRAddressListLength()).to.equal(2);
      });

      it('should move the last entry into the freed slot when deleting from the middle', async function () {
        await por.connect(owner).deleteAddresses(['bc1vault1']);

        expect(await all()).to.deep.equal([hot, vault2]);
        expect(await byAddresses(['bc1vault2'])).to.deep.equal([vault2]);

        // the moved entry is still deletable by name
        await por.connect(owner).deleteAddresses(['bc1vault2']);
        expect(await all()).to.deep.equal([hot]);
        expect(await countOf(id1)).to.equal(0);
      });

      it('should delete several addresses at once', async function () {
        await expect(por.connect(owner).deleteAddresses(['bc1hot', 'bc1vault2', 'bc1vault1']))
          .to.emit(por, 'AddressDeleted')
          .withArgs('bc1hot')
          .and.to.emit(por, 'AddressDeleted')
          .withArgs('bc1vault2')
          .and.to.emit(por, 'AddressDeleted')
          .withArgs('bc1vault1');
        expect(await por.getPoRAddressListLength()).to.equal(0);
        expect(await countOf(id1)).to.equal(0);
        expect(await byAddresses(['bc1hot'])).to.deep.equal([EMPTY]);
      });

      it('should allow re-adding a deleted address', async function () {
        await por.connect(owner).deleteAddresses(['bc1hot']);
        await por.connect(operator).addAddresses(['bc1hot'], id2, [AddressType.BSAVault], [''], [TWEAK3]);
        expect(await byAddresses(['bc1hot'])).to.deep.equal([vault('bc1hot', 1, TWEAK3)]);
        expect(await countOf(id2)).to.equal(1);
      });

      it('should ignore non-existing addresses', async function () {
        await expect(por.connect(owner).deleteAddresses(['bc1nonexisting'])).to.not.emit(por, 'AddressDeleted');
        expect(await por.getPoRAddressListLength()).to.equal(3);
      });

      it('should revert if not called by owner', async function () {
        // prettier-ignore
        await expect(por.connect(operator).deleteAddresses(['bc1hot']))
          .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
          .withArgs(await operator.getAddress(), await por.DEFAULT_ADMIN_ROLE());
      });

      describe('with vault accounts', function () {
        beforeEach(async () => {
          await por
            .connect(operator)
            .addVaultAccounts(
              'bc1vault1',
              ['bc1rca1', 'bc1uta1', 'bc1uca1'],
              [AddressType.BSARebalanceChallenge, AddressType.BSAUnlockingTimelock, AddressType.BSAUnlockingChallenge]
            );
        });

        it('should delete a vault account and keep the vault', async function () {
          await por.connect(owner).deleteAddresses(['bc1uta1']);
          // bc1uca1 was last and moved into the freed slot
          expect(await all()).to.deep.equal([hot, vault1, vault2, rca1, uca1]);
          expect(await countOf(id1)).to.equal(4);
        });

        it('should revert when deleting a vault that still has accounts', async function () {
          // prettier-ignore
          await expect(por.connect(owner).deleteAddresses(['bc1vault1']))
            .to.be.revertedWithCustomError(por, 'VaultHasAccounts')
            .withArgs('bc1vault1');
        });

        it('should delete a vault after its accounts, in one batch', async function () {
          await por.connect(owner).deleteAddresses(['bc1rca1', 'bc1uta1', 'bc1uca1', 'bc1vault1']);
          expect(await all()).to.deep.equal([hot, vault2]);
          expect(await countOf(id1)).to.equal(1);
        });

        it('should keep account links valid after the vault entry moves', async function () {
          await por.connect(operator).addAddresses(['bc1vault3'], id2, [AddressType.BSAVault], [''], [TWEAK3]);
          await por.connect(operator).addVaultAccounts('bc1vault3', ['bc1rca3'], [AddressType.BSARebalanceChallenge]);
          const rca3 = account('bc1rca3', AddressType.BSARebalanceChallenge, vault3, 6);
          expect(await all()).to.deep.equal([hot, vault1, vault2, rca1, uta1, uca1, vault3, rca3]);

          // deleting bc1hot moves bc1rca3 (last) to index 0; its vault stays at 6
          await por.connect(owner).deleteAddresses(['bc1hot']);
          expect(await all()).to.deep.equal([rca3, vault1, vault2, rca1, uta1, uca1, vault3]);

          // deleting bc1vault2 moves bc1vault3 (last) to index 2; its account follows
          await por.connect(owner).deleteAddresses(['bc1vault2']);
          const movedRca3 = { ...rca3, vaultIndex: 2 };
          expect(await all()).to.deep.equal([movedRca3, vault1, vault3, rca1, uta1, uca1]);
          expect(await byAddresses(['bc1rca3'])).to.deep.equal([movedRca3]);

          // the moved vault is still guarded by its account and deletable after it
          // prettier-ignore
          await expect(por.connect(owner).deleteAddresses(['bc1vault3']))
            .to.be.revertedWithCustomError(por, 'VaultHasAccounts')
            .withArgs('bc1vault3');
          await por.connect(owner).deleteAddresses(['bc1rca3', 'bc1vault3']);
          expect(await all()).to.deep.equal([uca1, vault1, uta1, rca1]);
          expect(await countOf(id1)).to.equal(4);
          expect(await countOf(id2)).to.equal(0);
        });
      });
    });

    describe('Update Proofs', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]);
        await por.connect(operator).addAddresses(['bc1vault1'], id1, [AddressType.BSAVault], [''], [TWEAK1]);
      });

      it('should update proofs and keep type and operator', async function () {
        await expect(por.connect(operator).updateProofs(['bc1hot', 'bc1vault1'], [MSG2, ''], [SIG2, TWEAK2]))
          .to.emit(por, 'ProofUpdated')
          .withArgs('bc1hot', MSG2, SIG2)
          .and.to.emit(por, 'ProofUpdated')
          .withArgs('bc1vault1', '', TWEAK2);

        expect(await byAddresses(['bc1hot', 'bc1vault1'])).to.deep.equal([
          { ...hot, message: MSG2, proof: SIG2 },
          { ...vault1, proof: TWEAK2 }
        ]);
        expect(await countOf(id1)).to.equal(1);
      });

      it('should revert if array lengths do not match', async function () {
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1hot'], [MSG2], [SIG2, TWEAK2]))
          .to.be.revertedWithCustomError(por, 'ArrayLengthMismatch');
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1hot'], [MSG2, ''], [SIG2]))
          .to.be.revertedWithCustomError(por, 'ArrayLengthMismatch');
      });

      it('should revert if address does not exist', async function () {
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1nonexisting'], [MSG2], [SIG2]))
          .to.be.revertedWithCustomError(por, 'AddressDoesNotExist')
          .withArgs('bc1nonexisting');
      });

      it('should revert for a vault account', async function () {
        await por.connect(operator).addVaultAccounts('bc1vault1', ['bc1rca1'], [AddressType.BSARebalanceChallenge]);
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1rca1'], [''], [TWEAK2]))
          .to.be.revertedWithCustomError(por, 'VaultAccountNotUpdatable')
          .withArgs('bc1rca1');
      });

      it('should revert if proof is empty', async function () {
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1hot'], [MSG2], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1hot', '0x');
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1vault1'], [''], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1vault1', '0x');
      });

      it('should revert if message does not fit the stored address type', async function () {
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1hot'], [''], [SIG2]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1hot', '');
        // prettier-ignore
        await expect(por.connect(operator).updateProofs(['bc1vault1'], [MSG2], [TWEAK2]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1vault1', MSG2);
      });

      it('should revert if not called by operator', async function () {
        // prettier-ignore
        await expect(por.connect(owner).updateProofs(['bc1hot'], [MSG2], [SIG2]))
          .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
          .withArgs(await owner.getAddress(), await por.OPERATOR_ROLE());
      });
    });

    describe('Getters', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, [AddressType.Signing], [MSG1], [SIG1]);
        await por
          .connect(operator)
          .addAddresses(
            ['bc1vault1', 'bc1vault2'],
            id1,
            [AddressType.BSAVault, AddressType.BSAVault],
            ['', ''],
            [TWEAK1, TWEAK2]
          );
        await por.connect(operator).addAddresses(['bc1vault3'], id2, [AddressType.BSAVault], [''], [TWEAK3]);
        await por.connect(operator).addVaultAccounts('bc1vault1', ['bc1rca1'], [AddressType.BSARebalanceChallenge]);
      });

      it('should return data by addresses, empty for unknown ones', async function () {
        expect(await byAddresses(['bc1vault3', 'bc1unknown', 'bc1hot', 'bc1rca1'])).to.deep.equal([
          vault3,
          EMPTY,
          hot,
          rca1
        ]);
      });

      it('should return an empty array if no addresses are provided', async function () {
        expect(await por['getPoRAddressesData(string[])']([])).to.deep.equal([]);
      });

      it('should return proper values in a range', async function () {
        const data = await por['getPoRAddressesData(uint256,uint256)'](1, 2);
        expect(data.map(plain)).to.deep.equal([vault1, vault2]);
      });

      it('should clamp end to the last index', async function () {
        const data = await por['getPoRAddressesData(uint256,uint256)'](3, 100);
        expect(data.map(plain)).to.deep.equal([vault3, rca1]);
      });

      it('should return an empty array if start is greater than end or out of range', async function () {
        for (const [start, end] of [
          [2, 1],
          [5, 10]
        ]) {
          expect(await por['getPoRAddressesData(uint256,uint256)'](start, end)).to.deep.equal([]);
        }
      });

      it('should return an empty array for a range on an empty list', async function () {
        await por.connect(owner).deleteAddresses(['bc1hot', 'bc1rca1', 'bc1vault1', 'bc1vault2', 'bc1vault3']);
        expect(await por['getPoRAddressesData(uint256,uint256)'](0, 0)).to.deep.equal([]);
        expect(await por['getPoRAddressesData()']()).to.deep.equal([]);
      });

      it('should return all values if no range is provided', async function () {
        expect(await all()).to.deep.equal([hot, vault1, vault2, vault3, rca1]);
      });

      it('should return addresses list size', async function () {
        expect(await por.getPoRAddressListLength()).to.equal(5);
        await por.connect(operator).addAddresses(['bc1cold'], ethers.ZeroHash, [AddressType.Signing], [MSG2], [SIG2]);
        expect(await por.getPoRAddressListLength()).to.equal(6);
        expect(await byAddresses(['bc1cold'])).to.deep.equal([cold]);
      });
    });
  });
});
