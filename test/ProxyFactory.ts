import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { ProxyFactory, StakedLBTC, WBTCMock } from '../typechain-types';
import hre, { ethers, network } from 'hardhat';
import { expect } from 'chai';
import { takeSnapshot } from '@nomicfoundation/hardhat-network-helpers';
import { deployLibrary } from '../scripts/helpers/libraryDeployment';
import { deployLinkedImplementation } from '../scripts/helpers/linkedLibraries';

describe('ProxyFactory', () => {
  let proxyFactory: ProxyFactory;
  let lbtcImplementation: StakedLBTC;
  let wbtcMockImplementation: WBTCMock;
  let deployer: HardhatEthersSigner, admin: HardhatEthersSigner, acc: HardhatEthersSigner;

  before(async () => {
    await network.provider.request({ method: 'hardhat_reset', params: [] });

    [deployer, admin, acc] = await ethers.getSigners();

    let factory = await ethers.getContractFactory('ProxyFactory');
    let contract = (await factory.deploy(admin, deployer)) as ProxyFactory;
    await contract.waitForDeployment();
    proxyFactory = factory.attach(await contract.getAddress()) as ProxyFactory;

    const libraries = { RateLimitsV2: await deployLibrary(hre, 'RateLimitsV2') };
    const { impl } = await deployLinkedImplementation<StakedLBTC>(hre, 'StakedLBTC', libraries);
    lbtcImplementation = impl;

    const wbtcMockFactory = await ethers.getContractFactory('WBTCMock');
    wbtcMockImplementation = (await wbtcMockFactory.deploy()) as WBTCMock;
    await wbtcMockImplementation.waitForDeployment();
  });

  it('should create a proxy', async () => {
    const salt = ethers.keccak256('0x1234');
    let data = lbtcImplementation.interface.encodeFunctionData('initialize', [deployer.address, deployer.address, 0n]);

    const proxyAddress = await proxyFactory.getDeployed(salt);

    const snapshot = await takeSnapshot(); // snapshot before deployment
    await proxyFactory
      .connect(deployer)
      .createTransparentProxy(await lbtcImplementation.getAddress(), deployer.address, data, salt);

    const lbtc = await ethers.getContractAt('StakedLBTC', proxyAddress);
    expect(await lbtc.name()).to.equal('Lombard Staked Bitcoin');

    await snapshot.restore();
    // let's deploy a different contract should be in the same address
    // @ts-ignore
    data = wbtcMockImplementation.interface.encodeFunctionData('initialize', []);
    await proxyFactory
      .connect(deployer)
      .createTransparentProxy(await wbtcMockImplementation.getAddress(), deployer.address, data, salt);
    const wbtcMock = await ethers.getContractAt('WBTCMock', proxyAddress);
    expect(await wbtcMock.name()).to.equal('Wrapped BTC Mock');
  });

  describe('Access Control', function () {
    it('getRoleAdmin()', async () => {
      expect(await proxyFactory.getRoleAdmin(await proxyFactory.DEPLOYER_ROLE())).to.eq(
        await proxyFactory.DEFAULT_ADMIN_ROLE()
      );

      expect(await proxyFactory.getRoleAdmin(await proxyFactory.DEFAULT_ADMIN_ROLE())).to.eq(
        await proxyFactory.DEFAULT_ADMIN_ROLE()
      );
    });

    it('grantRole()', async () => {
      // prettier-ignore
      await expect(proxyFactory.connect(admin).grantRole(await proxyFactory.DEFAULT_ADMIN_ROLE(), await acc.getAddress()))
        .to.emit(proxyFactory, 'RoleGranted')
        .withArgs(await proxyFactory.DEFAULT_ADMIN_ROLE(), await acc.getAddress(), await admin.getAddress());

      // prettier-ignore
      await expect(proxyFactory.connect(admin).grantRole(await proxyFactory.DEPLOYER_ROLE(), await acc.getAddress()))
        .to.emit(proxyFactory, 'RoleGranted')
        .withArgs(await proxyFactory.DEPLOYER_ROLE(), await acc.getAddress(), await admin.getAddress());
    });

    it('deployr cant change', async () => {
      expect(await proxyFactory.hasRole(await proxyFactory.DEPLOYER_ROLE(), await deployer.getAddress())).to.eq(true);
      expect(await proxyFactory.hasRole(await proxyFactory.DEFAULT_ADMIN_ROLE(), await deployer.getAddress())).to.eq(
        false
      );
    });
  });
});
