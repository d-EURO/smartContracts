import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture, mine } from '@nomicfoundation/hardhat-network-helpers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { ContractTransactionReceipt, ContractTransactionResponse, ZeroAddress } from 'ethers';
import { floatToDec18 } from '../../scripts/utils/math';
import { evm_increaseTime } from '../utils';
import { CapTableRestructuring, DecentralizedEURO, Equity } from '../../typechain';

const DAY = 86_400;
const APPLICATION_PERIOD = 10 * DAY;
const MINIMUM_EQUITY = floatToDec18(1000);
const FLAT_SHARES = floatToDec18(10_000_000); // issued by Equity when investing while the equity is below the minimum
const TX_GAS_CAP = 16_777_216n; // maximum gas limit of a transaction (EIP-7825)

describe('Cap Table Restructuring Tests', () => {
  let owner: HardhatEthersSigner;
  let minter: HardhatEthersSigner; // externally owned account with minter rights
  let operator: HardhatEthersSigner;
  let kept: HardhatEthersSigner;
  let alice: HardhatEthersSigner;
  let bob: HardhatEthersSigner;
  let carol: HardhatEthersSigner;
  let third: HardhatEthersSigner;
  let fresh: HardhatEthersSigner;

  let dEURO: DecentralizedEURO;
  let equity: Equity;
  let helper: CapTableRestructuring;
  let helperAddress: string;
  let equityAddress: string;

  // All holders own shares, the helper is suggested as a minter and the application period is still running.
  async function pendingFixture() {
    const [owner, minter, operator, kept, alice, bob, carol, third, fresh] = await ethers.getSigners();
    const dEURO = await (await ethers.getContractFactory('DecentralizedEURO')).deploy(APPLICATION_PERIOD);
    await dEURO.initialize(minter.address, '');
    const equity = await ethers.getContractAt('Equity', await dEURO.reserve());

    for (const account of [owner, kept, alice, bob, carol, third]) {
      await dEURO.connect(minter).mint(account.address, floatToDec18(100_000));
    }
    await equity.connect(kept).invest(floatToDec18(1000), 0);
    for (const account of [alice, bob, carol, third]) {
      await equity.connect(account).invest(floatToDec18(10_000), 0);
    }

    const factory = await ethers.getContractFactory('CapTableRestructuring');
    const helper = await factory.deploy(await dEURO.getAddress(), kept.address, operator.address);
    await dEURO.approve(await dEURO.getAddress(), floatToDec18(10_000)); // for the application fees
    await dEURO.suggestMinter(await helper.getAddress(), APPLICATION_PERIOD, await dEURO.MIN_FEE(), 'Restructuring');
    await equity.connect(kept).delegateVoteTo(await helper.getAddress());
    return { owner, minter, operator, kept, alice, bob, carol, third, fresh, dEURO, equity, helper };
  }

  async function approvedFixture() {
    const fixture = await pendingFixture();
    await evm_increaseTime(APPLICATION_PERIOD + 60);
    return fixture;
  }

  async function load(fixture: typeof pendingFixture) {
    ({ owner, minter, operator, kept, alice, bob, carol, third, fresh, dEURO, equity, helper } =
      await loadFixture(fixture));
    helperAddress = await helper.getAddress();
    equityAddress = await equity.getAddress();
  }

  const addresses = (...accounts: HardhatEthersSigner[]) => accounts.map((account) => account.address);

  const restructure = (...entries: string[]) => helper.connect(operator).restructure([kept.address], entries);

  // Lowers the equity to the given amount by reporting a loss.
  async function reduceEquityTo(target: bigint) {
    await dEURO.connect(minter).coverLoss(minter.address, (await dEURO.equity()) - target);
    expect(await dEURO.equity()).to.equal(target);
  }

  async function snapshot() {
    return {
      equity: await dEURO.equity(),
      supply: await dEURO.totalSupply(),
      reserveBalance: await dEURO.balanceOf(equityAddress),
      minterReserve: await dEURO.minterReserve(),
      ownBalance: await dEURO.balanceOf(helperAddress),
      keptShares: await equity.balanceOf(kept.address),
    };
  }

  function batchEvent(receipt: ContractTransactionReceipt | null) {
    const log = receipt!.logs.filter((l) => l.address === helperAddress).map((l) => helper.interface.parseLog(l)!);
    expect(log.length).to.equal(1);
    expect(log[0].name).to.equal('BatchRestructured');
    const [entries, sharesBurned, amountWithdrawn] = log[0].args as unknown as bigint[];
    return { entries, sharesBurned, amountWithdrawn };
  }

  // Executes a batch and checks everything that has to hold for each successful batch.
  async function expectBatch(...entries: string[]) {
    const before = await snapshot();
    const remainingBefore = await helper.remainingShares();
    let sharesToBurn = 0n;
    for (const entry of new Set(entries)) sharesToBurn += await equity.balanceOf(entry);
    const amount = before.equity >= MINIMUM_EQUITY ? before.equity - MINIMUM_EQUITY + 1n : 0n;

    const tx = await restructure(...entries);
    expect(batchEvent(await tx.wait())).to.deep.equal({
      entries: BigInt(entries.length),
      sharesBurned: sharesToBurn,
      amountWithdrawn: amount,
    });
    if (amount > 0n) {
      await expect(tx).to.emit(dEURO, 'Loss').withArgs(helperAddress, amount);
      await expect(tx).to.emit(dEURO, 'Transfer').withArgs(equityAddress, helperAddress, amount);
      await expect(tx).to.emit(dEURO, 'Transfer').withArgs(helperAddress, equityAddress, amount);
    } else {
      await expect(tx).to.not.emit(dEURO, 'Loss');
      await expect(tx).to.not.emit(dEURO, 'Transfer');
    }

    expect(await snapshot()).to.deep.equal(before);
    for (const entry of entries) expect(await equity.balanceOf(entry)).to.equal(0n);
    expect(await helper.remainingShares()).to.equal(remainingBefore - sharesToBurn);
    return tx;
  }

  describe('constructor', () => {
    beforeEach(async () => load(approvedFixture));

    it('should set the immutable values', async () => {
      expect(await helper.DEURO()).to.equal(await dEURO.getAddress());
      expect(await helper.EQUITY()).to.equal(await dEURO.reserve());
      expect(await helper.KEPT_HOLDER()).to.equal(kept.address);
      expect(await helper.OPERATOR()).to.equal(operator.address);
      expect(await helper.MINIMUM_EQUITY()).to.equal(MINIMUM_EQUITY);
      expect(await helper.finalized()).to.equal(false);
    });

    it('should reject zero addresses', async () => {
      const factory = await ethers.getContractFactory('CapTableRestructuring');
      const args = [await dEURO.getAddress(), kept.address, operator.address];
      for (let i = 0; i < args.length; i++) {
        const [token, holder, caller] = args.map((arg, j) => (i === j ? ZeroAddress : arg));
        await expect(factory.deploy(token, holder, caller)).to.be.revertedWithCustomError(helper, 'ZeroAddress');
      }
    });
  });

  describe('access control', () => {
    beforeEach(async () => load(approvedFixture));

    it('should only allow the operator to restructure', async () => {
      for (const account of [owner, kept, minter, third]) {
        await expect(
          helper.connect(account).restructure([kept.address], [alice.address]),
        ).to.be.revertedWithCustomError(helper, 'NotOperator');
      }
    });

    it('should only allow the operator to finalize', async () => {
      for (const account of [owner, kept, minter, third]) {
        await expect(helper.connect(account).finalize()).to.be.revertedWithCustomError(helper, 'NotOperator');
      }
      expect(await helper.finalized()).to.equal(false);
    });

    it('should finalize once, also while the restructuring is incomplete', async () => {
      expect(await helper.isComplete()).to.equal(false);
      await expect(helper.connect(operator).finalize()).to.emit(helper, 'Finalized');
      expect(await helper.finalized()).to.equal(true);
      await expect(helper.connect(operator).finalize()).to.be.revertedWithCustomError(helper, 'AlreadyFinalized');
    });

    it('should not restructure after being finalized', async () => {
      await helper.connect(operator).finalize();
      await expect(restructure(alice.address)).to.be.revertedWithCustomError(helper, 'AlreadyFinalized');
      expect(await equity.balanceOf(alice.address)).to.be.gt(0n);
    });
  });

  describe('entries', () => {
    beforeEach(async () => load(approvedFixture));

    it('should reject the kept holder in any position', async () => {
      for (let i = 0; i < 3; i++) {
        const entries = addresses(alice, bob);
        entries.splice(i, 0, kept.address);
        await expect(restructure(...entries))
          .to.be.revertedWithCustomError(helper, 'KeptHolderInBatch')
          .withArgs(i);
      }
    });

    it('should reject the zero address in any position', async () => {
      for (let i = 0; i < 3; i++) {
        const entries = addresses(alice, bob);
        entries.splice(i, 0, ZeroAddress);
        await expect(restructure(...entries))
          .to.be.revertedWithCustomError(helper, 'ZeroAddressInBatch')
          .withArgs(i);
      }
    });

    it('should accept an empty batch', async () => {
      await expectBatch();
    });

    it('should accept an address without shares', async () => {
      await expectBatch(fresh.address, alice.address);
      await expectBatch(fresh.address);
    });

    it('should accept duplicates in the same batch', async () => {
      await expectBatch(alice.address, bob.address, alice.address);
    });

    it('should accept addresses of an earlier batch', async () => {
      await expectBatch(alice.address);
      await expectBatch(alice.address, bob.address);
    });
  });

  describe('prerequisites', () => {
    it('should revert before the application period is over', async () => {
      await load(pendingFixture);
      const before = await snapshot();
      await expect(restructure(alice.address)).to.be.revertedWithCustomError(dEURO, 'NotMinter');
      expect(await snapshot()).to.deep.equal(before);

      await evm_increaseTime(APPLICATION_PERIOD);
      await expectBatch(alice.address);
    });

    it('should revert without a delegation', async () => {
      await load(approvedFixture);
      await equity.connect(kept).delegateVoteTo(ZeroAddress);
      const before = await snapshot();
      const shares = await equity.balanceOf(alice.address);

      // the helper has no votes of its own
      await expect(helper.connect(operator).restructure([], [alice.address])).to.be.revertedWithCustomError(
        equity,
        'NotQualified',
      );
      // listing an address that does not delegate is rejected by Equity
      await expect(restructure(alice.address)).to.be.revertedWithoutReason();

      expect(await snapshot()).to.deep.equal(before);
      expect(await equity.balanceOf(alice.address)).to.equal(shares);
    });

    it('should revert if the delegated votes are below 2%', async () => {
      await load(approvedFixture);
      await equity.connect(kept).transfer(fresh.address, floatToDec18(1000));
      await equity.connect(fresh).delegateVoteTo(helperAddress);
      await evm_increaseTime(DAY);
      const relativeVotes = await equity.relativeVotes(fresh.address);
      expect(relativeVotes).to.be.gt(0n);
      expect(relativeVotes).to.be.lt(floatToDec18(0.02));

      await expect(
        helper.connect(operator).restructure([fresh.address], [alice.address]),
      ).to.be.revertedWithCustomError(equity, 'NotQualified');
      await expectBatch(alice.address); // with the votes of the kept holder
    });
  });

  describe('restructuring', () => {
    beforeEach(async () => load(approvedFixture));

    it('should burn the shares of the listed holders only', async () => {
      const carolShares = await equity.balanceOf(carol.address);
      expect(await dEURO.equity()).to.be.gt(MINIMUM_EQUITY);
      await expectBatch(alice.address, bob.address);
      expect(await equity.balanceOf(carol.address)).to.equal(carolShares);
    });

    it('should proceed in batches until complete', async () => {
      const shares = async (account: HardhatEthersSigner) => equity.balanceOf(account.address);
      const all = (await shares(alice)) + (await shares(bob)) + (await shares(carol)) + (await shares(third));
      expect(await helper.remainingShares()).to.equal(all);

      await expectBatch(alice.address);
      expect(await helper.isComplete()).to.equal(false);
      await expectBatch(bob.address, carol.address);
      expect(await helper.remainingShares()).to.equal(await shares(third));
      expect(await helper.isComplete()).to.equal(false);
      await expectBatch(third.address);

      expect(await helper.remainingShares()).to.equal(0n);
      expect(await helper.isComplete()).to.equal(true);
      expect(await equity.totalSupply()).to.equal(await shares(kept));
      await expect(helper.connect(operator).finalize()).to.emit(helper, 'Finalized');
    });

    it('should compute the exact amount in the presence of a minter reserve', async () => {
      await dEURO.connect(minter).mintWithReserve(minter.address, floatToDec18(50_000), 200_000);
      expect(await dEURO.minterReserve()).to.equal(floatToDec18(10_000));
      expect(await dEURO.balanceOf(equityAddress)).to.equal((await dEURO.equity()) + floatToDec18(10_000));
      await expectBatch(alice.address);
    });

    it('should not withdraw anything if the equity is already below the minimum', async () => {
      await reduceEquityTo(floatToDec18(400));
      await expectBatch(alice.address);
    });

    it('should not depend on minter rights if the equity is already below the minimum', async () => {
      await load(pendingFixture);
      await reduceEquityTo(floatToDec18(400));
      expect(await dEURO.isMinter(helperAddress)).to.equal(false);
      await expectBatch(alice.address);
    });

    it('should not withdraw anything if losses consumed a part of the minter reserve', async () => {
      await dEURO.connect(minter).mintWithReserve(minter.address, floatToDec18(50_000), 200_000);
      await dEURO.connect(minter).coverLoss(minter.address, (await dEURO.equity()) + floatToDec18(500));
      expect(await dEURO.balanceOf(equityAddress)).to.be.lt(await dEURO.minterReserve());
      expect(await dEURO.equity()).to.equal(0n);
      await expectBatch(alice.address);
    });

    it('should match the minimum equity of the Equity contract', async () => {
      const minimum = await helper.MINIMUM_EQUITY();

      // At the minimum, Equity rejects a restructuring and the helper has to withdraw the smallest possible amount.
      await reduceEquityTo(minimum);
      await expect(equity.connect(kept).restructureCapTable([], [alice.address])).to.be.revertedWithoutReason();
      const tx = await expectBatch(alice.address);
      expect(batchEvent(await tx.wait()).amountWithdrawn).to.equal(1n);

      // Just below, Equity accepts a restructuring and the helper does not need to withdraw anything.
      await reduceEquityTo(minimum - 1n);
      const tx2 = await expectBatch(bob.address);
      expect(batchEvent(await tx2.wait()).amountWithdrawn).to.equal(0n);
      await equity.connect(kept).restructureCapTable([], [carol.address]);
      expect(await equity.balanceOf(carol.address)).to.equal(0n);
    });
  });

  // These checks cannot fail with the actual contracts, so they are exercised with contracts that misbehave.
  describe('consistency checks', () => {
    enum Fault {
      None,
      EquityAboveReserve,
      EquityDecrease,
      SupplyIncrease,
      ExcessPayout,
      KeptHolderBurn,
    }

    async function setup(fault: Fault) {
      [owner, minter, operator, kept, alice] = await ethers.getSigners();
      const token = await (await ethers.getContractFactory('InconsistentDEURO')).deploy();
      const shares = await ethers.getContractAt('InconsistentEquity', await token.reserve());
      await shares.mint(kept.address, 1000n);
      await shares.mint(alice.address, 500n);
      await token.setFault(fault);
      const factory = await ethers.getContractFactory('CapTableRestructuring');
      helper = await factory.deploy(await token.getAddress(), kept.address, operator.address);
    }

    const before = floatToDec18(5000);

    it('should succeed without a fault', async () => {
      await setup(Fault.None);
      await expect(restructure(alice.address))
        .to.emit(helper, 'BatchRestructured')
        .withArgs(1n, 500n, before - MINIMUM_EQUITY + 1n);
      expect(await helper.isComplete()).to.equal(true);
    });

    it('should revert if the amount exceeds the reserve balance', async () => {
      await setup(Fault.EquityAboveReserve);
      await expect(restructure(alice.address))
        .to.be.revertedWithCustomError(helper, 'InsufficientReserve')
        .withArgs(before * 2n - MINIMUM_EQUITY + 1n, before);
    });

    it('should revert if the equity decreases', async () => {
      await setup(Fault.EquityDecrease);
      await expect(restructure(alice.address))
        .to.be.revertedWithCustomError(helper, 'EquityDecreased')
        .withArgs(before, before - 1n);
    });

    it('should revert if the total supply changes', async () => {
      await setup(Fault.SupplyIncrease);
      const supply = before + floatToDec18(1);
      await expect(restructure(alice.address))
        .to.be.revertedWithCustomError(helper, 'SupplyChanged')
        .withArgs(supply, supply + 1n);
    });

    it('should revert if the balance of the helper changes', async () => {
      await setup(Fault.ExcessPayout);
      await expect(restructure(alice.address)).to.be.revertedWithCustomError(helper, 'BalanceChanged').withArgs(0n, 1n);
    });

    it('should revert if the shares of the kept holder change', async () => {
      await setup(Fault.KeptHolderBurn);
      await expect(restructure(alice.address))
        .to.be.revertedWithCustomError(helper, 'KeptHolderChanged')
        .withArgs(1000n, 999n);
    });
  });

  describe('robustness against concurrent third-party actions', () => {
    beforeEach(async () => load(approvedFixture));

    it('should handle shares moved to a new address before a batch', async () => {
      const shares = await equity.balanceOf(alice.address);
      await equity.connect(alice).transfer(fresh.address, shares);
      await expectBatch(alice.address, bob.address);
      expect(await equity.balanceOf(fresh.address)).to.equal(shares);
      await expectBatch(fresh.address);
    });

    it('should handle shares moved between batches', async () => {
      await expectBatch(alice.address);
      await equity.connect(bob).transfer(alice.address, await equity.balanceOf(bob.address));
      await expectBatch(bob.address, carol.address, third.address);
      expect(await helper.isComplete()).to.equal(false);
      expect(await helper.remainingShares()).to.equal(await equity.balanceOf(alice.address));
      await expectBatch(alice.address);
      expect(await helper.isComplete()).to.equal(true);
    });

    it('should adapt to a donation to the reserve', async () => {
      const equityBefore = await dEURO.equity();
      await dEURO.connect(third).transfer(equityAddress, floatToDec18(12_345));
      await expectBatch(alice.address);
      expect(await dEURO.equity()).to.equal(equityBefore + floatToDec18(12_345));
    });

    it('should not be affected by a donation to the helper', async () => {
      const donation = floatToDec18(500);
      await dEURO.connect(third).transfer(helperAddress, donation);
      await expectBatch(alice.address);
      expect(await dEURO.balanceOf(helperAddress)).to.equal(donation);

      // The helper itself has no function that moves it and never grants an allowance.
      const functions = helper.interface.fragments
        .filter((f) => f.type === 'function')
        .map((f) => f as unknown as { name: string; stateMutability: string })
        .filter((f) => f.stateMutability !== 'view' && f.stateMutability !== 'pure')
        .map((f) => f.name);
      expect(functions.sort()).to.deep.equal(['finalize', 'restructure']);
      expect(helper.interface.fallback).to.equal(null);
      expect(helper.interface.receive).to.equal(false);
      for (const account of [third, operator, kept]) {
        await expect(
          dEURO.connect(account).transferFrom(helperAddress, account.address, 1n),
        ).to.be.revertedWithCustomError(dEURO, 'ERC20InsufficientAllowance');
      }
      await helper.connect(operator).finalize();
      expect(await dEURO.balanceOf(helperAddress)).to.equal(donation);
    });

    it('should adapt to an investment and a redemption in the same block', async () => {
      await evm_increaseTime(90 * DAY); // minimum holding period for redemptions
      const equityBefore = await dEURO.equity();
      const supplyBefore = await dEURO.totalSupply();
      const keptShares = await equity.balanceOf(kept.address);
      const redeemed = (await equity.balanceOf(bob.address)) / 2n;
      const invested = floatToDec18(20_000);

      // executed in the order of the priority fee
      const overrides = (order: bigint) => ({
        gasLimit: 1_000_000n,
        maxFeePerGas: ethers.parseUnits('100', 'gwei'),
        maxPriorityFeePerGas: ethers.parseUnits(`${10n - order}`, 'gwei'),
      });
      let txs: ContractTransactionResponse[] = [];
      await ethers.provider.send('evm_setAutomine', [false]);
      try {
        txs = [
          await equity.connect(third).invest(invested, 0, overrides(1n)),
          await equity.connect(bob).redeem(bob.address, redeemed, overrides(2n)),
          await helper
            .connect(operator)
            .restructure([kept.address], addresses(alice, bob, carol, third), overrides(3n)),
        ];
        await mine(1);
      } finally {
        await ethers.provider.send('evm_setAutomine', [true]);
      }
      const receipts = await Promise.all(txs.map((tx) => tx.wait()));
      expect(new Set(receipts.map((r) => r!.blockNumber)).size).to.equal(1);
      expect(receipts.map((r) => r!.index)).to.deep.equal([0, 1, 2]);

      const redemption = receipts[1]!.logs
        .filter((l) => l.address === equityAddress)
        .map((l) => equity.interface.parseLog(l)!)
        .find((l) => l.name === 'Trade')!;
      const expectedEquity = equityBefore + invested - redemption.args.totPrice;
      expect(batchEvent(receipts[2]).amountWithdrawn).to.equal(expectedEquity - MINIMUM_EQUITY + 1n);
      expect(await dEURO.equity()).to.equal(expectedEquity);
      expect(await dEURO.totalSupply()).to.equal(supplyBefore);
      expect(await dEURO.balanceOf(helperAddress)).to.equal(0n);
      expect(await equity.balanceOf(kept.address)).to.equal(keptShares);
      expect(await helper.isComplete()).to.equal(true);
    });

    it('should handle shares sent to the kept holder', async () => {
      const keptShares = await equity.balanceOf(kept.address);
      const received = await equity.balanceOf(third.address);
      await equity.connect(third).transfer(kept.address, received);
      await expectBatch(...addresses(alice, bob, carol, third));
      expect(await equity.balanceOf(kept.address)).to.equal(keptShares + received);
      expect(await helper.isComplete()).to.equal(true);
    });

    // A denied application cannot be resumed. The restructuring requires a new application, with a new fee and period.
    it('should have no effect after a denied application', async () => {
      await load(pendingFixture);
      await evm_increaseTime(DAY);
      expect(await equity.relativeVotes(third.address)).to.be.gt(floatToDec18(0.02));
      await expect(dEURO.connect(third).denyMinter(helperAddress, [], 'denied')).to.emit(dEURO, 'MinterDenied');
      await evm_increaseTime(APPLICATION_PERIOD);
      expect(await dEURO.isMinter(helperAddress)).to.equal(false);
      const before = await snapshot();
      await expect(restructure(alice.address)).to.be.revertedWithCustomError(dEURO, 'NotMinter');
      expect(await snapshot()).to.deep.equal(before);

      await dEURO.suggestMinter(helperAddress, APPLICATION_PERIOD, await dEURO.MIN_FEE(), 'Second application');
      await evm_increaseTime(APPLICATION_PERIOD + 60);
      await expectBatch(alice.address);
    });

    it('should not be possible to deny the helper after the application period', async () => {
      await expect(dEURO.connect(third).denyMinter(helperAddress, [], 'denied')).to.be.revertedWithCustomError(
        dEURO,
        'TooLate',
      );
    });

    it('should revert while the votes of the kept holder are destroyed', async () => {
      await dEURO.connect(minter).mint(third.address, floatToDec18(1_000_000));
      await equity.connect(third).invest(floatToDec18(1_000_000), 0);
      await evm_increaseTime(100 * DAY);
      const votes = await equity.votes(kept.address);
      expect(await equity.votes(third.address)).to.be.gt(votes);
      await equity.connect(third).kamikaze([kept.address], votes + votes / 100n);
      expect(await equity.relativeVotes(kept.address)).to.be.lt(floatToDec18(0.02));

      const before = await snapshot();
      const remaining = await helper.remainingShares();
      await expect(restructure(alice.address)).to.be.revertedWithCustomError(equity, 'NotQualified');
      expect(await snapshot()).to.deep.equal(before);
      expect(await helper.remainingShares()).to.equal(remaining);

      await evm_increaseTime(30 * DAY);
      expect(await equity.relativeVotes(kept.address)).to.be.gt(floatToDec18(0.02));
      await expectBatch(alice.address);
    });

    it('should not allow anyone to invest at the reduced equity', async () => {
      const invested = floatToDec18(100);

      // For reference: with the equity below the minimum, the same investment yields a flat number of shares.
      const id = await ethers.provider.send('evm_snapshot', []);
      await reduceEquityTo(MINIMUM_EQUITY - 1n);
      expect(await equity.connect(third).invest.staticCall(invested, 0)).to.equal(FLAT_SHARES);
      await ethers.provider.send('evm_revert', [id]);

      // The batch restores the equity within its own transaction, so the regular formula applies right after it.
      await expectBatch(alice.address, bob.address, carol.address, third.address);
      expect(await dEURO.equity()).to.be.gt(MINIMUM_EQUITY);
      const expected = await equity.calculateShares(invested);
      await equity.connect(third).invest(invested, 0);
      const received = await equity.balanceOf(third.address);
      expect(received).to.equal(expected);
      expect(received).to.be.lt(FLAT_SHARES / 100n);

      // Later investors can be handled by a further batch.
      expect(await helper.isComplete()).to.equal(false);
      await expectBatch(third.address);
      expect(await helper.isComplete()).to.equal(true);
    });
  });

  describe('gas consumption', () => {
    const holderAddress = (i: number) => ethers.getAddress(ethers.dataSlice(ethers.id(`holder-${i}`), 12));

    // The gas limit matters rather than the gas used, as refunds are only granted at the end of the transaction.
    it('should stay within the gas cap of a transaction for 500 holders', async () => {
      const results: { entries: number; gasUsed: bigint; gasLimit: bigint }[] = [];
      for (const entries of [100, 250, 500]) {
        await load(approvedFixture);
        const holders = Array.from({ length: entries }, (_, i) => holderAddress(i));
        for (const holder of holders) await equity.connect(alice).transfer(holder, floatToDec18(1));
        const gasLimit = await helper.connect(operator).restructure.estimateGas([kept.address], holders);
        const receipt = await (await expectBatch(...holders)).wait();
        results.push({ entries, gasUsed: receipt!.gasUsed, gasLimit });
      }

      for (const { entries, gasUsed, gasLimit } of results) {
        console.log(
          `        ${entries} holders: gas used ${gasUsed} (${gasUsed / BigInt(entries)} per entry), ` +
            `gas limit ${gasLimit} (${gasLimit / BigInt(entries)} per entry)`,
        );
      }
      const [first, , last] = results;
      const perEntry = (last.gasLimit - first.gasLimit) / BigInt(last.entries - first.entries);
      const fixed = last.gasLimit - perEntry * BigInt(last.entries);
      console.log(`        marginal gas limit ${perEntry} per entry, fixed ${fixed}`);
      console.log(`        maximum number of entries at the gas cap: ${(TX_GAS_CAP - fixed) / perEntry}`);
      expect(last.gasLimit).to.be.lt(TX_GAS_CAP);
    });
  });
});
