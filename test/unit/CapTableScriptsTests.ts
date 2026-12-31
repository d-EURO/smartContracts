import { expect } from 'chai';
import { ethers } from 'hardhat';
import { loadFixture, mine, setBalance, setNonce } from '@nomicfoundation/hardhat-network-helpers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { Provider, Transaction, Wallet, ZeroAddress } from 'ethers';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HELPER_ABI, TRANSACTION_GAS_CAP } from '../../scripts/capTable/common';
import { BatchFile, HolderListOptions, buildHolderList, toBatches } from '../../scripts/capTable/holders';
import { runBatches } from '../../scripts/capTable/run';
import { describeMinter, readStatus } from '../../scripts/capTable/status';
import { VoteEntry, computeVotes, countToQuorum, reachesQuorum, summarizeVotes } from '../../scripts/capTable/votes';
import { floatToDec18 } from '../../scripts/utils/math';
import { evm_increaseTime } from '../utils';

const DAY = 86_400;
const APPLICATION_PERIOD = 10 * DAY;

// The scripts in scripts/capTable, run against the local Hardhat network.
describe('Cap Table Scripts Tests', () => {
  const holder = (i: number) => ethers.getAddress(ethers.dataSlice(ethers.id(`script-holder-${i}`), 12));
  const blockNumber = () => ethers.provider.getBlockNumber();

  /** The Hardhat provider with some methods replaced. */
  function providerWith(overrides: Partial<Provider>): Provider {
    return new Proxy(ethers.provider as Provider, {
      get(target, key) {
        const source = key in overrides ? overrides : target;
        const value = Reflect.get(source, key, source);
        return typeof value === 'function' ? value.bind(source) : value;
      },
    });
  }

  /** The kept holder owns the 10,000,000 shares of the first investment. */
  async function deploy() {
    const startBlock = await blockNumber();
    const [owner, minter, kept, alice, bob, carol, dave, erin, frank] = await ethers.getSigners();
    const dEURO = await (await ethers.getContractFactory('DecentralizedEURO')).deploy(APPLICATION_PERIOD);
    await dEURO.initialize(minter.address, '');
    const equity = await ethers.getContractAt('Equity', await dEURO.reserve());
    await dEURO.connect(minter).mint(kept.address, floatToDec18(1000));
    await equity.connect(kept).invest(floatToDec18(1000), 0);
    const equityAddress = await equity.getAddress();
    const give = (to: string, shares: number) => equity.connect(kept).transfer(to, floatToDec18(shares));
    const accounts = { owner, minter, kept, alice, bob, carol, dave, erin, frank };
    return { ...accounts, startBlock, dEURO, equity, equityAddress, give };
  }

  describe('votes', () => {
    async function votesFixture() {
      const base = await deploy();
      const { kept, alice, bob, carol, dave, erin, frank, equity, give } = base;
      const helper = holder(0); // stands for the helper contract
      await give(alice.address, 100_000);
      await give(bob.address, 120_000);
      await give(dave.address, 30_000);
      await give(erin.address, 20_000);
      await give(frank.address, 10_000);
      const delegations: [HardhatEthersSigner, string][] = [
        [alice, bob.address], // a chain that ends at an address without shares
        [bob, carol.address],
        [dave, erin.address], // a cycle
        [erin, dave.address],
        [frank, frank.address],
        [kept, helper],
      ];
      for (const [from, to] of delegations) await equity.connect(from).delegateVoteTo(to);
      await evm_increaseTime(10 * DAY);

      const block = await blockNumber();
      // The other addresses are only found as delegates of these.
      const requested = [kept, alice, dave, frank].map(({ address }) => address);
      const report = await computeVotes(ethers.provider, base.equityAddress, requested, block);
      const entry = ({ address }: { address: string }) => report.entries.find((e) => e.address === address)!;
      return { ...base, helper, block, report, entry };
    }

    it('should follow delegation chains as the contract does', async () => {
      const { alice, bob, carol, equity, block, report, entry } = await loadFixture(votesFixture);
      expect(report.entries.length).to.equal(8);
      expect(entry(alice).commanded).to.equal(entry(alice).votes);
      expect(entry(bob).commanded).to.equal(entry(alice).votes + entry(bob).votes);
      expect(entry(carol).votes).to.equal(0n);
      expect(entry(carol).delegate).to.equal(ZeroAddress);

      const helpers = [alice.address, bob.address].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      const onChain = await equity.votesDelegated(carol.address, helpers, { blockTag: block });
      expect(onChain).to.be.gt(0n);
      expect(entry(carol).commanded).to.equal(onChain);
    });

    it('should count every address of a cycle once', async () => {
      const { dave, erin, frank, equity, block, entry } = await loadFixture(votesFixture);
      const onChain = await equity.votesDelegated(dave.address, [erin.address], { blockTag: block });
      expect(entry(dave).commanded).to.equal(onChain);
      expect(entry(erin).commanded).to.equal(onChain);
      expect(entry(frank).votes).to.be.gt(0n);
      expect(entry(frank).commanded).to.equal(entry(frank).votes);
    });

    it('should compute the pooled share and list the helper separately only if it is given', async () => {
      const { kept, bob, carol, helper, report } = await loadFixture(votesFixture);
      const { entries, totalVotes } = report;
      const addressesOf = (list: VoteEntry[]) => list.map(({ address }) => address).sort();
      const pooled = entries.filter(({ address }) => address !== kept.address).reduce((sum, e) => sum + e.votes, 0n);

      const without = summarizeVotes(report, kept.address);
      expect(without.kept.address).to.equal(kept.address);
      expect(without.helper).to.equal(undefined);
      expect(without.pooled).to.equal(pooled);
      expect(reachesQuorum(without.pooled, totalVotes)).to.equal(true);
      expect(without.count).to.equal(2); // 1.2 % and 1 % of the votes
      expect(addressesOf(without.qualified)).to.deep.equal([bob.address, carol.address, helper].sort());

      const separate = summarizeVotes(report, kept.address, helper);
      expect(separate.helper!.address).to.equal(helper);
      expect(separate.helper!.commanded).to.equal(without.kept.votes);
      expect(addressesOf(separate.qualified)).to.deep.equal([bob.address, carol.address].sort());
      expect(separate.pooled).to.equal(without.pooled);
      expect(separate.count).to.equal(without.count);
    });

    it('should count the holders needed for the quorum', () => {
      const count = (...votes: bigint[]) =>
        countToQuorum(
          votes.map((v) => ({ address: ZeroAddress, balance: 0n, votes: v, delegate: ZeroAddress, commanded: 0n })),
          10_000n,
        );
      expect(count(1n, 200n)).to.equal(1);
      expect(count(1n, 150n, 49n)).to.equal(3); // largest first, exactly 2 %
      expect(count(150n, 49n)).to.equal(undefined);
      expect(count()).to.equal(undefined);
    });
  });

  describe('holders', () => {
    let directory: string;
    beforeEach(() => (directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-table-'))));
    afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

    async function holdersFixture() {
      const base = await deploy();
      const { kept, alice, equity, equityAddress, startBlock, give } = base;
      await give(holder(1), 5);
      await give(holder(2), 3);
      await give(alice.address, 2);
      const firstTransfers = await blockNumber();
      await mine(50);
      await equity.connect(alice).transfer(holder(5), floatToDec18(2)); // leaves alice without shares
      const middleTransfer = await blockNumber();
      await mine(150);
      await give(holder(3), 3);
      await give(holder(4), 1);
      const options = { equity: equityAddress, keptHolder: kept.address, fromBlock: startBlock };
      return { ...base, firstTransfers, middleTransfer, options, block: await blockNumber() };
    }

    /** Builds a list and records the block ranges that are requested; `refuse` rejects a range like an endpoint. */
    async function build(options: Omit<HolderListOptions, 'provider'>, refuse?: (from: number) => boolean) {
      const ranges: [number, number][] = [];
      const provider = providerWith({
        getLogs: async (filter) => {
          const { fromBlock, toBlock } = filter as { fromBlock: number; toBlock: number };
          ranges.push([fromBlock, toBlock]);
          // withRetry does not repeat a request with this code
          if (refuse?.(fromBlock)) throw Object.assign(new Error('Range refused'), { code: 'CALL_EXCEPTION' });
          return ethers.provider.getLogs(filter);
        },
      });
      const result = buildHolderList({ ...options, provider });
      return { list: await result, ranges };
    }

    it('should scan every block exactly once, also when an event is at a range limit', async () => {
      const { startBlock, middleTransfer, block, options } = await loadFixture(holdersFixture);
      const { list: expected } = await build({ ...options, block });
      expect(expected.holders.length).to.equal(5);

      const span = block - startBlock + 1;
      const offset = middleTransfer - startBlock; // the event is in the first block of a range
      const sizes = [10, offset, offset + 1, span - 101, span - 100, span - 99, span - 1, span, span + 1];
      for (const logRange of sizes) {
        const { list, ranges } = await build({ ...options, block, logRange });
        ranges.sort(([a], [b]) => a - b);
        let next = startBlock;
        for (const [from, to] of ranges) {
          expect(from).to.equal(next);
          expect(to).to.be.within(from, from + logRange - 1);
          next = to + 1;
        }
        expect(next).to.equal(block + 1);
        expect(list).to.deep.equal(expected);
        expect(list.mismatches).to.deep.equal([]);
      }
    });

    it('should give the same result when a later run continues the scan', async () => {
      const { block, options, give } = await loadFixture(holdersFixture);
      const cacheFile = path.join(directory, 'scan.json');
      await build({ ...options, block, cacheFile });

      await give(holder(6), 4);
      await give(holder(1), 1);
      await mine(120);
      const later = await blockNumber();
      const { list, ranges } = await build({ ...options, block: later, cacheFile });
      expect(Math.min(...ranges.map(([from]) => from))).to.equal(block - 100 + 1); // 100 confirmations
      expect(list).to.deep.equal((await build({ ...options, block: later })).list);
      expect(list.holders.length).to.equal(6);
      expect(list.mismatches).to.deep.equal([]);
    });

    it('should give the same result when an interrupted scan is resumed', async () => {
      const { startBlock, block, options } = await loadFixture(holdersFixture);
      const cached = { ...options, block, cacheFile: path.join(directory, 'scan.json'), logRange: 1 };
      await expect(build(cached, (from) => from > startBlock + 60)).to.be.rejectedWith('Range refused');

      const { list, ranges } = await build(cached);
      expect(Math.min(...ranges.map(([from]) => from))).to.equal(startBlock + 40); // stored after 40 ranges
      expect(list).to.deep.equal((await build({ ...options, block })).list);
      expect(list.mismatches).to.deep.equal([]);
    });

    it('should stop when the balances do not add up to the total supply', async () => {
      const { firstTransfers, block, options } = await loadFixture(holdersFixture);
      await expect(build({ ...options, block, fromBlock: firstTransfers + 1 })).to.be.rejectedWith(
        'Incomplete holder list',
      );
    });

    it('should list the largest balances first, without the kept holder, and split them into batches', async () => {
      const { kept, equity, block, options } = await loadFixture(holdersFixture);
      const { list } = await build({ ...options, block });
      const tied = [holder(2), holder(3)].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      const expected = [holder(1), ...tied, holder(5), holder(4)];
      expect(list.holders.map(({ address }) => address)).to.deep.equal(expected);
      expect(list.holders.map(({ balance }) => balance)).to.deep.equal([5, 3, 3, 2, 1].map((n) => floatToDec18(n)));
      expect(list.keptBalance).to.equal(await equity.balanceOf(kept.address));
      expect(list.totalSupply).to.equal(await equity.totalSupply());
      expect(toBatches(list.holders, 2)).to.deep.equal([expected.slice(0, 2), expected.slice(2, 4), expected.slice(4)]);
      expect(toBatches(list.holders, 5)).to.deep.equal([expected]);
    });
  });

  describe('status', () => {
    /** The helper is deployed but not suggested; the owner and alice can each pay the application fee. */
    async function statusFixture() {
      const base = await deploy();
      const { owner, minter, kept, alice, dEURO } = base;
      const token = await dEURO.getAddress();
      const factory = await ethers.getContractFactory('CapTableRestructuring');
      const helper = await (await factory.deploy(token, kept.address, owner.address)).getAddress();
      const fee = await dEURO.MIN_FEE();
      for (const account of [owner, alice]) {
        await dEURO.connect(minter).mint(account.address, fee);
        await dEURO.connect(account).approve(token, fee);
      }
      const status = async () => readStatus(ethers.provider, helper, await blockNumber());
      const suggest = (account: HardhatEthersSigner, period: bigint) =>
        dEURO.connect(account).suggestMinter(helper, period, fee, '');
      return { ...base, helper, status, suggest };
    }

    it('should describe a helper that is not registered, waiting and approved', async () => {
      const { owner, status, suggest } = await loadFixture(statusFixture);
      expect(describeMinter(await status())).to.equal('no, not suggested or denied');

      await suggest(owner, BigInt(APPLICATION_PERIOD));
      const waiting = await status();
      const date = new Date((waiting.timestamp + APPLICATION_PERIOD) * 1000).toISOString();
      expect(waiting.minterSince).to.equal(BigInt(waiting.timestamp + APPLICATION_PERIOD));
      expect(describeMinter(waiting)).to.equal(`no, from ${date} (in 240.0 h)`);

      await evm_increaseTime(APPLICATION_PERIOD);
      expect(describeMinter(await status())).to.equal(`yes, since ${date}`);
    });

    it('should describe a registration by somebody else that is too distant for a date', async () => {
      const { owner, kept, alice, dEURO, helper, status, suggest } = await loadFixture(statusFixture);
      const period = 2n ** 255n;
      await suggest(alice, period);
      const distant = await status();
      expect(distant.isMinter).to.equal(false);
      expect(distant.minterSince).to.equal(BigInt(distant.timestamp) + period);
      expect(describeMinter(distant)).to.include(`no, from timestamp ${distant.minterSince}, too distant for a date`);

      // An own application is only possible after a denial.
      await expect(suggest(owner, BigInt(APPLICATION_PERIOD))).to.be.revertedWithCustomError(
        dEURO,
        'AlreadyRegistered',
      );
      await dEURO.connect(kept).denyMinter(helper, [], 'Period too long');
      expect(describeMinter(await status())).to.equal('no, not suggested or denied');
      await suggest(owner, BigInt(APPLICATION_PERIOD));
      expect(describeMinter(await status())).to.include('(in 240.0 h)');
    });

    it('should convert the last possible date and not the second after it', () => {
      const at = (minterSince: bigint) => describeMinter({ isMinter: false, minterSince, timestamp: 0 });
      expect(at(8_640_000_000_000n)).to.include('no, from +275760-09-13T00:00:00.000Z');
      expect(at(8_640_000_000_001n)).to.include('no, from timestamp 8640000000001, too distant for a date');
    });
  });

  describe('run', () => {
    const FIRST_NONCE = 7;
    const operator = new Wallet(ethers.id('script-operator'));
    const previousKey = process.env.DEPLOYER_PRIVATE_KEY;
    const log = console.log;

    beforeEach(() => {
      process.env.DEPLOYER_PRIVATE_KEY = operator.privateKey;
      console.log = () => {};
    });

    afterEach(() => {
      console.log = log;
      if (previousKey === undefined) delete process.env.DEPLOYER_PRIVATE_KEY;
      else process.env.DEPLOYER_PRIVATE_KEY = previousKey;
    });

    /** Five holders in batches of two; the helper is a minter with the votes of the kept holder. */
    async function runFixture() {
      const base = await deploy();
      const { owner, minter, kept, alice, dEURO, equityAddress, give } = base;
      const contract = await (
        await ethers.getContractFactory('CapTableRestructuring')
      ).deploy(await dEURO.getAddress(), kept.address, operator.address);
      const helper = await contract.getAddress();
      const fee = await dEURO.MIN_FEE();
      await dEURO.connect(minter).mint(owner.address, fee);
      await dEURO.approve(await dEURO.getAddress(), fee);
      await dEURO.suggestMinter(helper, APPLICATION_PERIOD, fee, '');
      await base.equity.connect(kept).delegateVoteTo(helper);

      const holders = [holder(1), alice.address, holder(2), holder(3), holder(4)];
      for (const address of holders) await give(address, 100);
      await evm_increaseTime(APPLICATION_PERIOD + 60);
      await setBalance(operator.address, ethers.parseEther('100'));
      await setNonce(operator.address, FIRST_NONCE);

      const plan: BatchFile = {
        chainId: Number((await ethers.provider.getNetwork()).chainId),
        equity: equityAddress,
        keptHolder: kept.address,
        block: await blockNumber(),
        batchSize: 2,
        holderCount: holders.length,
        shares: floatToDec18(500).toString(),
        batches: [holders.slice(0, 2), holders.slice(2, 4), holders.slice(4)],
      };
      return { ...base, contract, helper, holders, plan };
    }

    /** Submits to the Hardhat network and records the transactions; refuses all after the first `limit`. */
    function submitter(limit = Infinity) {
      const sent: Transaction[] = [];
      const send = async (method: string, params: any) => {
        expect(method).to.equal('eth_sendRawTransaction');
        if (sent.length >= limit) throw new Error('Submission refused');
        sent.push(Transaction.from(params[0]));
        return ethers.provider.send(method, params);
      };
      return { sent, send };
    }

    const entriesOf = (tx: Transaction) => [...HELPER_ABI.decodeFunctionData('restructure', tx.data)[1]];
    const operatorNonce = () => ethers.provider.getTransactionCount(operator.address);

    it('should only simulate the batches without --send', async () => {
      const { contract, helper, plan } = await loadFixture(runFixture);
      const submitProvider = submitter();
      const estimated: string[] = [];
      const provider = providerWith({
        estimateGas: async (tx) => {
          estimated.push(tx.data!);
          return ethers.provider.estimateGas(tx);
        },
      });
      const block = await blockNumber();
      await runBatches({ provider, submitProvider, helper, plan });
      expect(estimated).to.deep.equal(
        plan.batches.map((batch) => HELPER_ABI.encodeFunctionData('restructure', [[plan.keptHolder], batch])),
      );
      expect(submitProvider.sent.length).to.equal(0);
      expect(await blockNumber()).to.equal(block);
      expect(await operatorNonce()).to.equal(FIRST_NONCE);
      expect(await contract.remainingShares()).to.equal(floatToDec18(500));
    });

    it('should send the batches with consecutive nonces', async () => {
      const { contract, helper, plan } = await loadFixture(runFixture);
      const submitProvider = submitter();
      await runBatches({ provider: ethers.provider, submitProvider, helper, plan, send: true });
      expect(submitProvider.sent.map(entriesOf)).to.deep.equal(plan.batches);
      expect(submitProvider.sent.map(({ nonce }) => nonce)).to.deep.equal([7, 8, 9]);
      expect(await contract.isComplete()).to.equal(true);
    });

    it('should drop duplicates and entries without a balance', async () => {
      const { alice, equity, contract, helper, holders, plan } = await loadFixture(runFixture);
      await equity.connect(alice).transfer(holder(9), floatToDec18(100));
      plan.batches[2].push(holder(1));
      const submitProvider = submitter();
      await runBatches({ provider: ethers.provider, submitProvider, helper, plan, send: true });
      expect(submitProvider.sent.map(entriesOf)).to.deep.equal([
        [holders[0], holders[2]],
        [holders[3], holders[4]],
      ]);
      expect(await contract.remainingShares()).to.equal(floatToDec18(100)); // moved to an address not in the plan
    });

    it('should refuse a batch above the gas cap', async () => {
      const { contract, helper, plan } = await loadFixture(runFixture);
      const estimating = (gas: bigint) => providerWith({ estimateGas: async () => gas });
      const refused = submitter();
      await expect(
        runBatches({
          provider: estimating(TRANSACTION_GAS_CAP + 1n),
          submitProvider: refused,
          helper,
          plan,
          send: true,
        }),
      ).to.be.rejectedWith('use a smaller --batch-size');
      expect(refused.sent.length).to.equal(0);
      expect(await contract.remainingShares()).to.equal(floatToDec18(500));

      const accepted = submitter();
      const provider = estimating(TRANSACTION_GAS_CAP);
      await runBatches({ provider, submitProvider: accepted, helper, plan, send: true });
      expect(accepted.sent.map(({ gasLimit }) => gasLimit)).to.deep.equal(Array(3).fill(TRANSACTION_GAS_CAP));
    });

    it('should continue with the right nonce after a stop', async () => {
      const { contract, helper, holders, plan } = await loadFixture(runFixture);
      const options = { provider: ethers.provider, helper, plan, send: true };
      const stopped = submitter(1);
      await expect(runBatches({ ...options, submitProvider: stopped })).to.be.rejectedWith('Submission refused');
      expect(stopped.sent.map(({ nonce }) => nonce)).to.deep.equal([7]);
      expect(await contract.remainingShares()).to.equal(floatToDec18(300));

      const resumed = submitter();
      await runBatches({ ...options, submitProvider: resumed });
      expect(resumed.sent.map(({ nonce }) => nonce)).to.deep.equal([8, 9]);
      expect(resumed.sent.map(entriesOf)).to.deep.equal([holders.slice(2, 4), holders.slice(4)]);
      expect(await contract.isComplete()).to.equal(true);
    });
  });
});
