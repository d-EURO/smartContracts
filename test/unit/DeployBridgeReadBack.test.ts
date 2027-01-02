import { expect } from 'chai';
import { ethers } from 'hardhat';
import { floatToDec18 } from '../../scripts/utils/math';
import { readBackBridge } from '../../scripts/deployment/deploy/deployBridge';
import { bridgeConfigs } from '../../scripts/deployment/config/stablecoinBridgeConfig';
import { DecentralizedEURO, StablecoinBridge, TestToken } from '../../typechain';
import { evm_increaseTime } from '../utils';

describe('Bridge deployment read-back', () => {
  let dEURO: DecentralizedEURO;
  let source: TestToken;
  let bridge: StablecoinBridge;

  before(async () => {
    dEURO = await ethers.deployContract('DecentralizedEURO', [10 * 86400]);
    source = await ethers.deployContract('TestToken', ['Source Euro', 'SEUR', 6]);
    bridge = await ethers.deployContract('StablecoinBridge', [source, dEURO, floatToDec18(100_000), 104]);
  });

  it('has a checksummed source token in every bridge config', () => {
    for (const config of Object.values(bridgeConfigs)) {
      expect(ethers.getAddress(config.sourceToken)).to.equal(config.sourceToken);
    }
  });

  it('accepts a fresh StablecoinBridge', async () => {
    await readBackBridge(await bridge.getAddress(), await source.getAddress());
  });

  it('rejects a bridge without an emergency stop', async () => {
    const bridgeV2 = await ethers.deployContract('StablecoinBridgeV2', [
      source,
      dEURO,
      floatToDec18(100_000),
      104,
      0,
      0,
    ]);
    await expect(readBackBridge(await bridgeV2.getAddress(), await source.getAddress())).to.be.rejectedWith(
      'Cannot read stopped()',
    );
  });

  it('rejects a bridge with another source token', async () => {
    await expect(readBackBridge(await bridge.getAddress(), await dEURO.getAddress())).to.be.rejectedWith(
      'uses source token',
    );
  });

  it('rejects a stopped bridge', async () => {
    await dEURO.initialize(bridge, 'Bridge');
    await source.approve(bridge, 10_000n * 10n ** 6n);
    await bridge.mint(10_000n * 10n ** 6n);
    const equity = await ethers.getContractAt('Equity', await dEURO.reserve());
    await equity.invest(floatToDec18(10_000), 0);
    await evm_increaseTime(86400);
    await bridge.emergencyStop([], 'test');
    await expect(readBackBridge(await bridge.getAddress(), await source.getAddress())).to.be.rejectedWith(
      'is already stopped',
    );
  });
});
