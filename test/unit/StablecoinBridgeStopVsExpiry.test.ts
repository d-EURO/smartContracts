import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture, mine, time } from '@nomicfoundation/hardhat-network-helpers';
import { ContractTransactionResponse } from 'ethers';
import { floatToDec18 } from '../../scripts/utils/math';
import { bridgeConfigs } from '../../scripts/deployment/config/stablecoinBridgeConfig';
import { StablecoinBridge } from '../../typechain';

const WEEKS = bridgeConfigs.EURC.durationWeeks;
const LIMIT = ethers.parseEther(bridgeConfigs.EURC.limitAmount);
const SOURCE_UNIT = 10n ** 6n; // the source token has 6 decimals, like EURC
const DEURO_UNIT = 10n ** 18n;
const OUTSTANDING = 5_000n; // dEURO minted through the bridge under test
const TOTAL_SHARES = 10_000_000n * 10n ** 18n;
const TENTH = TOTAL_SHARES / 10n;

/**
 * Voting power: `qualified` holds exactly 10%, `almost` 10% minus one wei, `tiny` one wei, `owner` the rest.
 * `user` minted the whole outstanding amount of the bridge under test and holds enough source tokens to mint more.
 */
async function deployFixture() {
  const [owner, user, target, qualified, almost, tiny] = await ethers.getSigners();

  const dEURO = await ethers.deployContract('DecentralizedEURO', [10 * 86400]);
  const equity = await ethers.getContractAt('Equity', await dEURO.reserve());
  const source = await ethers.deployContract('TestToken', ['Source Euro', 'SEUR', 6]);
  const bridge = await ethers.deployContract('StablecoinBridge', [source, dEURO, LIMIT, WEEKS]);
  // The other bridge provides the dEURO for the equity, so that `minted` of the bridge under test can go down to 0
  const otherSource = await ethers.deployContract('TestToken', ['Other Euro', 'OEUR', 18]);
  const otherBridge = await ethers.deployContract('StablecoinBridge', [otherSource, dEURO, LIMIT, WEEKS * 10]);
  await dEURO.initialize(bridge, 'Bridge under test');
  await dEURO.initialize(otherBridge, 'Other bridge');

  await otherSource.approve(otherBridge, LIMIT);
  await otherBridge.mint(floatToDec18(10_000));
  await source.mint(user, 2n * OUTSTANDING * SOURCE_UNIT);
  await source.connect(user).approve(bridge, 2n * OUTSTANDING * SOURCE_UNIT);
  await bridge.connect(user).mint(OUTSTANDING * SOURCE_UNIT);
  await dEURO.connect(user).approve(bridge, OUTSTANDING * DEURO_UNIT);

  // Votes are balance * holding time: distributing the shares in one block makes the vote shares exact
  await ethers.provider.send('evm_setAutomine', [false]);
  const options = { gasLimit: 500_000 };
  await equity.invest(floatToDec18(10_000), 0, options);
  await equity.transfer(qualified, TENTH, options);
  await equity.transfer(almost, TENTH - 1n, options);
  await equity.transfer(tiny, 1n, options);
  await mine();
  await ethers.provider.send('evm_setAutomine', [true]);
  await time.increase(86400);

  return { owner, user, target, qualified, almost, tiny, dEURO, equity, source, bridge, otherBridge };
}

type Fixture = Awaited<ReturnType<typeof deployFixture>>;

const expire = async ({ bridge }: Fixture) => {
  await time.increaseTo((await bridge.horizon()) + 1n);
};
const stop = async ({ bridge, owner }: Fixture) => {
  await bridge.connect(owner).emergencyStop([], 'depeg');
};

/** Everything minting and burning could change, for the bridge and for the rest of the protocol. */
async function readState({ dEURO, equity, source, bridge, otherBridge, user, target }: Fixture) {
  return {
    minted: await bridge.minted(),
    limit: await bridge.limit(),
    sourceOfBridge: await source.balanceOf(bridge),
    sourceOfUser: await source.balanceOf(user),
    sourceOfTarget: await source.balanceOf(target),
    sourceAllowance: await source.allowance(user, bridge),
    dEuroOfUser: await dEURO.balanceOf(user),
    dEuroOfTarget: await dEURO.balanceOf(target),
    dEuroOfBridge: await dEURO.balanceOf(bridge),
    dEuroAllowance: await dEURO.allowance(user, bridge),
    dEuroSupply: await dEURO.totalSupply(),
    equity: await dEURO.equity(),
    minterReserve: await dEURO.minterReserve(),
    shares: await equity.totalSupply(),
    bridgeIsMinter: await dEURO.isMinter(bridge),
    bridgeValidFrom: await dEURO.minters(bridge),
    otherBridgeIsMinter: await dEURO.isMinter(otherBridge),
    otherBridgeMinted: await otherBridge.minted(),
  };
}

const ends = [
  { name: 'expiry', end: expire, error: 'Expired' },
  { name: 'emergency stop', end: stop, error: 'Stopped' },
];

describe('StablecoinBridge: emergency stop has the effect of expiry', () => {
  it('mints until the horizon, 104 weeks after the deployment', async () => {
    const { bridge, user } = await loadFixture(deployFixture);
    const receipt = await bridge.deploymentTransaction()!.wait();
    const { timestamp } = (await ethers.provider.getBlock(receipt!.blockNumber))!;
    const horizon = await bridge.horizon();
    expect(horizon).to.equal(timestamp + 104 * 604_800);

    await time.setNextBlockTimestamp(horizon);
    await bridge.connect(user).mint(SOURCE_UNIT);
    await time.setNextBlockTimestamp(horizon + 1n);
    await expect(bridge.connect(user).mint(SOURCE_UNIT))
      .to.be.revertedWithCustomError(bridge, 'Expired')
      .withArgs(horizon + 1n, horizon);
  });

  it('mints up to the limit of 1,000,000 dEURO', async () => {
    const { bridge, source, user } = await loadFixture(deployFixture);
    expect(await bridge.limit()).to.equal(1_000_000n * DEURO_UNIT);

    const remaining = (1_000_000n - OUTSTANDING) * SOURCE_UNIT;
    await source.mint(user, remaining);
    await source.connect(user).approve(bridge, remaining + 1n);
    await expect(bridge.connect(user).mint(remaining + 1n)).to.be.revertedWithCustomError(bridge, 'Limit');
    await bridge.connect(user).mint(remaining);
    expect(await bridge.minted()).to.equal(await bridge.limit());
  });

  for (const { name, end, error } of ends) {
    describe(`after ${name}`, () => {
      let fixture: Fixture;

      beforeEach(async () => {
        fixture = await loadFixture(deployFixture);
      });

      it('changes nothing in the protocol by itself, the bridge stays a minter', async () => {
        const before = await readState(fixture);
        expect(before.bridgeIsMinter).to.be.true;
        await end(fixture);
        expect(await readState(fixture)).to.deep.equal(before);
      });

      it('rejects mint and mintTo without any effect', async () => {
        const { bridge, user, target } = fixture;
        await end(fixture);
        const before = await readState(fixture);
        await expect(bridge.connect(user).mint(100n * SOURCE_UNIT)).to.be.revertedWithCustomError(bridge, error);
        await expect(bridge.connect(user).mintTo(target, 100n * SOURCE_UNIT)).to.be.revertedWithCustomError(
          bridge,
          error,
        );
        expect(await readState(fixture)).to.deep.equal(before);
      });

      it('leaves the other minters working', async () => {
        const { dEURO, otherBridge, owner } = fixture;
        await end(fixture);
        await expect(otherBridge.mint(floatToDec18(100))).to.changeTokenBalance(dEURO, owner, floatToDec18(100));
      });

      it('converts 1e18 dEURO into 1e6 source units', async () => {
        const { bridge, source, user } = fixture;
        await end(fixture);
        await expect(bridge.connect(user).burn(DEURO_UNIT)).to.changeTokenBalances(
          source,
          [bridge, user],
          [-SOURCE_UNIT, SOURCE_UNIT],
        );
        expect(await bridge.minted()).to.equal((OUTSTANDING - 1n) * DEURO_UNIT);
      });

      for (const method of ['burn', 'burnAndSend'] as const) {
        it(`pays out the full outstanding amount with ${method}`, async () => {
          const { bridge, user, target } = fixture;
          await end(fixture);
          const before = await readState(fixture);
          const amount = OUTSTANDING * DEURO_UNIT;
          if (method === 'burn') await bridge.connect(user).burn(amount);
          else await bridge.connect(user).burnAndSend(target, amount);

          const paidOut = OUTSTANDING * SOURCE_UNIT;
          expect(await readState(fixture)).to.deep.equal({
            ...before,
            minted: 0n,
            sourceOfBridge: 0n,
            sourceOfUser: before.sourceOfUser + (method === 'burn' ? paidOut : 0n),
            sourceOfTarget: method === 'burn' ? 0n : paidOut,
            dEuroOfUser: 0n,
            dEuroAllowance: 0n,
            dEuroSupply: before.dEuroSupply - amount,
          });

          // The freed limit cannot be used for new mints
          await expect(bridge.connect(user).mint(SOURCE_UNIT)).to.be.revertedWithCustomError(bridge, error);
        });
      }
    });
  }

  it('leads to the same states and the same events for the same calls', async () => {
    const run = async (end: (fixture: Fixture) => Promise<void>) => {
      const fixture = await loadFixture(deployFixture);
      const { bridge, user, target } = fixture;
      await end(fixture);
      const calls: (() => Promise<ContractTransactionResponse>)[] = [
        () => bridge.connect(user).mint(SOURCE_UNIT),
        () => bridge.connect(user).mintTo(target, SOURCE_UNIT),
        () => bridge.connect(user).mint(0n),
        () => bridge.connect(user).burn(DEURO_UNIT),
        () => bridge.connect(user).burnAndSend(target, DEURO_UNIT),
        () => bridge.connect(target).burn(DEURO_UNIT), // holds no dEURO
        () => bridge.connect(user).burn((OUTSTANDING - 2n) * DEURO_UNIT),
        () => bridge.connect(user).burn(DEURO_UNIT), // nothing left
      ];
      const steps = [];
      for (const call of calls) {
        const receipt = await call().then(
          (tx) => tx.wait(),
          () => null,
        );
        const logs = receipt?.logs.map(({ address, topics, data }) => ({ address, topics: [...topics], data }));
        steps.push({ success: receipt !== null, logs, state: await readState(fixture) });
      }
      return steps;
    };

    const expired = await run(expire);
    const stopped = await run(stop);
    expect(expired.map((step) => step.success)).to.deep.equal([false, false, false, true, true, false, true, false]);
    expect(stopped).to.deep.equal(expired);
  });

  describe('permanence', () => {
    it('has no state-changing function that could lift the stop', async () => {
      const { bridge } = await loadFixture(deployFixture);
      const names: string[] = [];
      bridge.interface.forEachFunction((fragment) => {
        if (!['view', 'pure'].includes(fragment.stateMutability)) names.push(fragment.name);
      });
      expect(names.sort()).to.deep.equal(['burn', 'burnAndSend', 'emergencyStop', 'mint', 'mintTo']);
      expect(bridge.interface.fallback).to.be.null;
      expect(bridge.interface.receive).to.be.false;
    });

    it('stays stopped after a second stop, burns and time', async () => {
      const fixture = await loadFixture(deployFixture);
      const { bridge, owner, user, target } = fixture;
      await stop(fixture);
      await expect(bridge.connect(owner).emergencyStop([], 'again')).to.be.revertedWithCustomError(
        bridge,
        'AlreadyStopped',
      );
      expect(await bridge.stopped()).to.be.true;

      await bridge.connect(user).burn(DEURO_UNIT);
      await bridge.connect(user).burnAndSend(target, (OUTSTANDING - 1n) * DEURO_UNIT);
      expect(await bridge.minted()).to.equal(0n);
      expect(await bridge.stopped()).to.be.true;

      await expire(fixture);
      expect(await bridge.stopped()).to.be.true;
      await expect(bridge.connect(user).mint(SOURCE_UNIT)).to.be.revertedWithCustomError(bridge, 'Stopped');
    });

    it('can also be stopped after the horizon', async () => {
      const fixture = await loadFixture(deployFixture);
      const { bridge, owner, user } = fixture;
      await expire(fixture);
      const before = await readState(fixture);
      await expect(bridge.connect(owner).emergencyStop([], 'late'))
        .to.emit(bridge, 'EmergencyStopped')
        .withArgs(owner.address, 'late');
      expect(await bridge.stopped()).to.be.true;
      expect(await readState(fixture)).to.deep.equal(before);
      await expect(bridge.connect(user).mint(SOURCE_UNIT)).to.be.revertedWithCustomError(bridge, 'Stopped');
      await bridge.connect(user).burn(OUTSTANDING * DEURO_UNIT);
      expect(await bridge.minted()).to.equal(0n);
    });
  });

  describe('quorum', () => {
    const expectRejected = async (bridge: StablecoinBridge, call: Promise<unknown>) => {
      await expect(call).to.be.revertedWithCustomError(bridge, 'NotQualified');
      expect(await bridge.stopped()).to.be.false;
    };

    it('rejects a caller just below 10%', async () => {
      const { bridge, equity, almost } = await loadFixture(deployFixture);
      const votes = await equity.votes(almost);
      const total = await equity.totalVotes();
      expect(votes * 10n).to.be.lessThan(total);
      expect((votes * 10n * 10n ** 18n) / total).to.equal(10n ** 18n - 1n);
      await expectRejected(bridge, bridge.connect(almost).emergencyStop([], ''));
    });

    it('accepts a caller with exactly 10%', async () => {
      const { bridge, equity, qualified } = await loadFixture(deployFixture);
      expect((await equity.votes(qualified)) * 10n).to.equal(await equity.totalVotes());
      await bridge.connect(qualified).emergencyStop([], '');
      expect(await bridge.stopped()).to.be.true;
    });

    it('counts helpers only when they delegated to the caller', async () => {
      const { bridge, equity, almost, tiny } = await loadFixture(deployFixture);
      await expectRejected(bridge, bridge.connect(tiny).emergencyStop([], ''));
      await expect(bridge.connect(tiny).emergencyStop([almost], '')).to.be.revertedWithoutReason();

      await equity.connect(almost).delegateVoteTo(tiny);
      await expectRejected(bridge, bridge.connect(tiny).emergencyStop([], ''));
      await bridge.connect(tiny).emergencyStop([almost], '');
      expect(await bridge.stopped()).to.be.true;
    });

    it('rejects everyone while there are no votes', async () => {
      const [owner] = await ethers.getSigners();
      const dEURO = await ethers.deployContract('DecentralizedEURO', [10 * 86400]);
      const source = await ethers.deployContract('TestToken', ['Source Euro', 'SEUR', 6]);
      const bridge = await ethers.deployContract('StablecoinBridge', [source, dEURO, LIMIT, WEEKS]);
      await expect(bridge.connect(owner).emergencyStop([], '')).to.be.revertedWithCustomError(bridge, 'NoGovernance');
      expect(await bridge.stopped()).to.be.false;
    });
  });
});
