import { expect } from 'chai';
import { ethers, network } from 'hardhat';
import { PoRwithBSA } from '../typechain-types';
import { Signer } from 'ethers';
import { deployContract } from './helpers';

enum ProofType {
  Unknown = 0,
  Signature = 1,
  TweakData = 2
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
  operatorIndex: number;
  proofType: ProofType;
  message: string;
  proof: string;
};

const EMPTY: Entry = {
  addressStr: '',
  operatorIndex: 0,
  proofType: ProofType.Unknown,
  message: '',
  proof: '0x'
};

function plain(data: any): Entry {
  return {
    addressStr: data.addressStr,
    operatorIndex: Number(data.operatorIndex),
    proofType: Number(data.proofType),
    message: data.message,
    proof: data.proof
  };
}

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
        .addAddresses(['bc1vault1'], ethers.keccak256(key), ProofType.TweakData, [''], [TWEAK1]);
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

    const hot: Entry = {
      addressStr: 'bc1hot',
      operatorIndex: 0,
      proofType: ProofType.Signature,
      message: MSG1,
      proof: SIG1
    };
    const cold: Entry = {
      addressStr: 'bc1cold',
      operatorIndex: 0,
      proofType: ProofType.Signature,
      message: MSG2,
      proof: SIG2
    };
    const vault1: Entry = {
      addressStr: 'bc1vault1',
      operatorIndex: 0,
      proofType: ProofType.TweakData,
      message: '',
      proof: TWEAK1
    };
    const vault2: Entry = {
      addressStr: 'bc1vault2',
      operatorIndex: 0,
      proofType: ProofType.TweakData,
      message: '',
      proof: TWEAK2
    };
    const vault3: Entry = {
      addressStr: 'bc1vault3',
      operatorIndex: 1,
      proofType: ProofType.TweakData,
      message: '',
      proof: TWEAK3
    };

    const countOf = async (id: string) => (await por['getOperatorPubkeyData(bytes32)'](id))[1].derivedAddressesCount;

    beforeEach(async () => {
      await por.connect(owner).addOperatorPubkey(pubkey1); // index 0
      await por.connect(owner).addOperatorPubkey(pubkey2); // index 1
    });

    describe('Add Addresses', function () {
      it('should add signature addresses', async function () {
        await expect(
          por
            .connect(operator)
            .addAddresses(['bc1hot', 'bc1cold'], ethers.ZeroHash, ProofType.Signature, [MSG1, MSG2], [SIG1, SIG2])
        )
          .to.emit(por, 'AddressAdded')
          .withArgs('bc1hot', ethers.ZeroHash, ProofType.Signature, MSG1, SIG1)
          .and.to.emit(por, 'AddressAdded')
          .withArgs('bc1cold', ethers.ZeroHash, ProofType.Signature, MSG2, SIG2);

        const data = await por['getPoRAddressesData(string[])'](['bc1hot', 'bc1cold']);
        expect(data.map(plain)).to.deep.equal([hot, cold]);
        expect(await por.getPoRAddressListLength()).to.equal(2);
      });

      it('should add vault addresses and count them for the operator', async function () {
        await expect(
          por
            .connect(operator)
            .addAddresses(['bc1vault1', 'bc1vault2'], id1, ProofType.TweakData, ['', ''], [TWEAK1, TWEAK2])
        )
          .to.emit(por, 'AddressAdded')
          .withArgs('bc1vault1', id1, ProofType.TweakData, '', TWEAK1)
          .and.to.emit(por, 'AddressAdded')
          .withArgs('bc1vault2', id1, ProofType.TweakData, '', TWEAK2);

        const data = await por['getPoRAddressesData(string[])'](['bc1vault1', 'bc1vault2']);
        expect(data.map(plain)).to.deep.equal([vault1, vault2]);
        expect(await countOf(id1)).to.equal(2);
        expect(await countOf(id2)).to.equal(0);
      });

      it('should store the operator index of the second operator', async function () {
        await por.connect(operator).addAddresses(['bc1vault3'], id2, ProofType.TweakData, [''], [TWEAK3]);
        const [data] = await por['getPoRAddressesData(string[])'](['bc1vault3']);
        expect(plain(data)).to.deep.equal(vault3);
        expect((await por['getOperatorPubkeyData(uint256)'](data.operatorIndex)).pubkey).to.equal(
          ethers.hexlify(pubkey2)
        );
        expect(await countOf(id2)).to.equal(1);
      });

      it('should revert if array lengths do not match', async function () {
        for (const [messages, proofs] of [
          [
            [MSG1, MSG2],
            [SIG1, SIG2]
          ],
          [[MSG1, MSG2], [SIG1]],
          [[MSG1], [SIG1, SIG2]]
        ]) {
          await expect(
            por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, messages, proofs)
          ).to.be.revertedWithCustomError(por, 'ArrayLengthMismatch');
        }
      });

      it('should revert if proof type is unknown', async function () {
        await expect(
          por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Unknown, [MSG1], [SIG1])
        ).to.be.revertedWithCustomError(por, 'InvalidProofType');
      });

      it('should revert if signature batch carries an operator id', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], id1, ProofType.Signature, [MSG1], [SIG1]))
          .to.be.revertedWithCustomError(por, 'ProofTypeOperatorMismatch')
          .withArgs(ProofType.Signature, id1);
      });

      it('should revert if tweak batch has no operator id', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], ethers.ZeroHash, ProofType.TweakData, [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'ProofTypeOperatorMismatch')
          .withArgs(ProofType.TweakData, ethers.ZeroHash);
      });

      it('should revert if operator id is unknown or deleted', async function () {
        const unknownId = ethers.keccak256(ethers.randomBytes(65));
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], unknownId, ProofType.TweakData, [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkeyId')
          .withArgs(unknownId);

        await por.connect(owner).deleteOperatorPubkey(pubkey1);
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, ProofType.TweakData, [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidOperatorPubkeyId')
          .withArgs(id1);
      });

      it('should revert if proof is empty', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1hot', '0x');
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, ProofType.TweakData, [''], ['0x']))
          .to.be.revertedWithCustomError(por, 'InvalidProof')
          .withArgs('bc1vault1', '0x');
      });

      it('should revert if signature address has no message', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [''], [SIG1]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1hot', '');
      });

      it('should revert if vault address carries a message', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1vault1'], id1, ProofType.TweakData, [MSG1], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'InvalidMessage')
          .withArgs('bc1vault1', MSG1);
      });

      it('should revert if address already exists', async function () {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], [SIG1]);

        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot'], id1, ProofType.TweakData, [''], [TWEAK1]))
          .to.be.revertedWithCustomError(por, 'AddressAlreadyExists')
          .withArgs('bc1hot');
      });

      it('should revert if the same address repeats within the batch', async function () {
        // prettier-ignore
        await expect(por.connect(operator).addAddresses(['bc1hot', 'bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1, MSG2], [SIG1, SIG2]))
          .to.be.revertedWithCustomError(por, 'AddressAlreadyExists')
          .withArgs('bc1hot');
      });

      it('should revert if not called by operator', async function () {
        // prettier-ignore
        await expect(por.connect(owner).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], [SIG1]))
          .to.be.revertedWithCustomError(por, 'AccessControlUnauthorizedAccount')
          .withArgs(await owner.getAddress(), await por.OPERATOR_ROLE());
      });
    });

    describe('Delete Addresses', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], [SIG1]);
        await por
          .connect(operator)
          .addAddresses(['bc1vault1', 'bc1vault2'], id1, ProofType.TweakData, ['', ''], [TWEAK1, TWEAK2]);
      });

      it('should delete the last address and decrement operator counter', async function () {
        await expect(por.connect(owner).deleteAddresses(['bc1vault2']))
          .to.emit(por, 'AddressDeleted')
          .withArgs('bc1vault2');

        const data = await por['getPoRAddressesData(string[])'](['bc1vault1', 'bc1vault2']);
        expect(data.map(plain)).to.deep.equal([vault1, EMPTY]);
        expect(await countOf(id1)).to.equal(1);
        expect(await por.getPoRAddressListLength()).to.equal(2);
      });

      it('should move the last entry into the freed slot when deleting from the middle', async function () {
        await por.connect(owner).deleteAddresses(['bc1vault1']);

        const all = await por['getPoRAddressesData()']();
        expect(all.map(plain)).to.deep.equal([hot, vault2]);
        const [moved] = await por['getPoRAddressesData(string[])'](['bc1vault2']);
        expect(plain(moved)).to.deep.equal(vault2);

        // the moved entry is still deletable by name
        await por.connect(owner).deleteAddresses(['bc1vault2']);
        expect((await por['getPoRAddressesData()']()).map(plain)).to.deep.equal([hot]);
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
        expect((await por['getPoRAddressesData(string[])'](['bc1hot'])).map(plain)).to.deep.equal([EMPTY]);
      });

      it('should allow re-adding a deleted address', async function () {
        await por.connect(owner).deleteAddresses(['bc1hot']);
        await por.connect(operator).addAddresses(['bc1hot'], id2, ProofType.TweakData, [''], [TWEAK3]);
        const [data] = await por['getPoRAddressesData(string[])'](['bc1hot']);
        expect(plain(data)).to.deep.equal({
          addressStr: 'bc1hot',
          operatorIndex: 1,
          proofType: ProofType.TweakData,
          message: '',
          proof: TWEAK3
        });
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
    });

    describe('Update Proofs', function () {
      beforeEach(async () => {
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], [SIG1]);
        await por.connect(operator).addAddresses(['bc1vault1'], id1, ProofType.TweakData, [''], [TWEAK1]);
      });

      it('should update proofs and keep type and operator', async function () {
        await expect(por.connect(operator).updateProofs(['bc1hot', 'bc1vault1'], [MSG2, ''], [SIG2, TWEAK2]))
          .to.emit(por, 'ProofUpdated')
          .withArgs('bc1hot', MSG2, SIG2)
          .and.to.emit(por, 'ProofUpdated')
          .withArgs('bc1vault1', '', TWEAK2);

        const data = await por['getPoRAddressesData(string[])'](['bc1hot', 'bc1vault1']);
        expect(data.map(plain)).to.deep.equal([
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

      it('should revert if message does not fit the stored proof type', async function () {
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
        await por.connect(operator).addAddresses(['bc1hot'], ethers.ZeroHash, ProofType.Signature, [MSG1], [SIG1]);
        await por
          .connect(operator)
          .addAddresses(['bc1vault1', 'bc1vault2'], id1, ProofType.TweakData, ['', ''], [TWEAK1, TWEAK2]);
        await por.connect(operator).addAddresses(['bc1vault3'], id2, ProofType.TweakData, [''], [TWEAK3]);
      });

      it('should return data by addresses, empty for unknown ones', async function () {
        const data = await por['getPoRAddressesData(string[])'](['bc1vault3', 'bc1unknown', 'bc1hot']);
        expect(data.map(plain)).to.deep.equal([vault3, EMPTY, hot]);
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
        expect(data.map(plain)).to.deep.equal([vault3]);
      });

      it('should return an empty array if start is greater than end or out of range', async function () {
        for (const [start, end] of [
          [2, 1],
          [4, 10]
        ]) {
          expect(await por['getPoRAddressesData(uint256,uint256)'](start, end)).to.deep.equal([]);
        }
      });

      it('should return an empty array for a range on an empty list', async function () {
        await por.connect(owner).deleteAddresses(['bc1hot', 'bc1vault1', 'bc1vault2', 'bc1vault3']);
        expect(await por['getPoRAddressesData(uint256,uint256)'](0, 0)).to.deep.equal([]);
        expect(await por['getPoRAddressesData()']()).to.deep.equal([]);
      });

      it('should return all values if no range is provided', async function () {
        const data = await por['getPoRAddressesData()']();
        expect(data.map(plain)).to.deep.equal([hot, vault1, vault2, vault3]);
      });

      it('should return addresses list size', async function () {
        expect(await por.getPoRAddressListLength()).to.equal(4);
        await por.connect(operator).addAddresses(['bc1cold'], ethers.ZeroHash, ProofType.Signature, [MSG2], [SIG2]);
        expect(await por.getPoRAddressListLength()).to.equal(5);
        const [data] = await por['getPoRAddressesData(string[])'](['bc1cold']);
        expect(plain(data)).to.deep.equal(cold);
      });
    });
  });
});
