import { expect } from 'chai';
import { artifacts, ethers } from 'hardhat';
import { mine, reset, setBalance, time } from '@nomicfoundation/hardhat-network-helpers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { AbiCoder, ZeroAddress, keccak256 } from 'ethers';
import { ADDRESS } from '../../exports/address.config';
import {
  BATCH_GAS_BOUND,
  TRANSACTION_GAS_CAP,
  createProvider,
  requireAddress,
  toInteger,
  withRetry,
} from '../../scripts/capTable/common';
import {
  DEFAULT_BATCH_SIZE,
  HolderList,
  buildHolderList,
  logProgress,
  scanCacheFile,
  toBatches,
} from '../../scripts/capTable/holders';
import { readStatus } from '../../scripts/capTable/status';
import { floatToDec18 } from '../../scripts/utils/math';
import { CapTableRestructuring, DecentralizedEURO, Equity } from '../../typechain';
import { RpcCache } from './rpcCache';

const MAINNET = 1;
const FLAT_SHARES = floatToDec18(10_000_000); // issued by Equity when investing while the equity is below the minimum
const INVESTMENT = floatToDec18(100);

/**
 * Runs the whole procedure against the contracts and the holders on mainnet.
 * @usage FORK_TEST=true RPC_URL=<URL> KEPT_HOLDER=<ADDRESS> [BLOCK=<NUMBER>] [FORK_RPC_URL=<URL>]
 *        npx hardhat test test/fork/CapTableRestructuringForkTests.ts
 * RPC_URL has to answer eth_getLogs for 10,000 blocks per call. FORK_RPC_URL (default: RPC_URL) serves the state.
 * Needs about 8 GB of memory. The first run scans all Transfer events and takes 10 to 15 minutes on public endpoints.
 */
(process.env.FORK_TEST === 'true' ? describe : describe.skip)('Cap Table Restructuring Fork Tests', function () {
  this.timeout(60 * 60_000);
  this.bail(true); // each step builds on the one before

  const { decentralizedEURO, equity: equityAddress, savings, savingsGateway } = ADDRESS[MAINNET];

  let cache: RpcCache;
  let list: HolderList;
  let operator: HardhatEthersSigner;
  let applicant: HardhatEthersSigner;
  let kept: HardhatEthersSigner;
  let dEURO: DecentralizedEURO;
  let equity: Equity;
  let helper: CapTableRestructuring;
  let helperAddress: string;
  let prepared: string; // snapshot in which the helper is ready to run the batches

  async function account(address: string): Promise<HardhatEthersSigner> {
    await setBalance(address, ethers.parseEther('100'));
    return ethers.getImpersonatedSigner(address);
  }

  const newAddress = (name: string) => ethers.getAddress(ethers.dataSlice(ethers.id(name), 12));

  /** Storage slots of the balance and the vote anchor of each holder. */
  async function holderSlots(addresses: string[]): Promise<string[]> {
    const buildInfo = await artifacts.getBuildInfo('contracts/Equity.sol:Equity');
    const contract = buildInfo!.output.contracts['contracts/Equity.sol'].Equity as any;
    const layout: { label: string; slot: string }[] = contract.storageLayout.storage;
    const mappings = ['_balances', 'voteAnchor'].map((name) => layout.find(({ label }) => label === name)!.slot);
    return addresses.flatMap((address) =>
      mappings.map((slot) => keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [address, slot]))),
    );
  }

  /** Sends dEURO from a contract of the system that holds enough of it. */
  async function fund(target: string, amount: bigint) {
    for (const source of [savings, savingsGateway]) {
      if ((await dEURO.balanceOf(source)) < amount) continue;
      await dEURO.connect(await account(source)).transfer(target, amount);
      return;
    }
    throw new Error('No account with enough dEURO');
  }

  const estimate = (entries: string[]) =>
    helper.connect(operator).restructure.estimateGas([list.keptHolder], entries, { gasLimit: TRANSACTION_GAS_CAP });

  const percent = (gas: bigint) => `${Number((gas * 1000n) / TRANSACTION_GAS_CAP) / 10} % of the cap`;

  before(async () => {
    const provider = createProvider();
    const keptHolder = requireAddress('KEPT_HOLDER', process.env.KEPT_HOLDER);
    const block = toInteger('BLOCK', process.env.BLOCK) ?? (await withRetry(() => provider.getBlockNumber())) - 64;
    list = await buildHolderList({
      provider,
      equity: equityAddress,
      keptHolder,
      block,
      cacheFile: scanCacheFile(MAINNET, equityAddress),
      onProgress: logProgress(),
    });
    expect(list.chainId).to.equal(MAINNET);
    expect(list.mismatches).to.deep.equal([]);
    console.log(`    Block ${block}, ${list.holders.length} holders without the kept holder`);

    const started = Date.now();
    cache = new RpcCache(process.env.FORK_RPC_URL || process.env.RPC_URL!);
    const url = await cache.start();
    await cache.loadStorage(
      equityAddress,
      await holderSlots([keptHolder, ...list.holders.map(({ address }) => address)]),
      block,
    );
    console.log(`    Holder storage loaded in ${Math.round((Date.now() - started) / 1000)} s`, cache.stats);
    await reset(url, block);
    await mine(1);

    dEURO = await ethers.getContractAt('DecentralizedEURO', decentralizedEURO);
    equity = await ethers.getContractAt('Equity', equityAddress);
    expect(await dEURO.reserve()).to.equal(equityAddress);
    operator = await account(newAddress('operator'));
    applicant = await account(newAddress('applicant'));
    kept = await account(keptHolder);
  });

  after(async () => {
    if (!cache) return;
    console.log('    Requests for the state of the fork', cache.stats);
    await reset();
    cache.stop();
  });

  it('should become a minter after the application period', async () => {
    const factory = await ethers.getContractFactory('CapTableRestructuring');
    helper = await factory.connect(operator).deploy(decentralizedEURO, list.keptHolder, await operator.getAddress());
    helperAddress = await helper.getAddress();
    expect(await helper.EQUITY()).to.equal(equityAddress);

    const period = await dEURO.MIN_APPLICATION_PERIOD();
    const fee = await dEURO.MIN_FEE();
    await fund(await applicant.getAddress(), fee + INVESTMENT);
    await dEURO.connect(applicant).approve(decentralizedEURO, fee);
    await dEURO.connect(applicant).suggestMinter(helperAddress, period, fee, 'Cap Table Restructuring');
    expect(await dEURO.isMinter(helperAddress)).to.equal(false);

    await time.increase(period + 1n);
    expect(await dEURO.isMinter(helperAddress)).to.equal(true);
    console.log(`    Application period ${period} s, fee ${ethers.formatEther(fee)} dEURO`);
  });

  it('should be qualified with the votes of the kept holder', async () => {
    await expect(equity.checkQualified(helperAddress, [list.keptHolder])).to.be.reverted;
    await equity.connect(kept).delegateVoteTo(helperAddress);
    await equity.checkQualified(helperAddress, [list.keptHolder]);

    const status = await readStatus(ethers.provider, helperAddress, await ethers.provider.getBlockNumber());
    expect(status.isMinter).to.equal(true);
    expect(status.qualified).to.equal(true);
    expect(status.isComplete).to.equal(false);
    expect(status.remainingShares).to.equal(list.totalSupply - list.keptBalance);
    prepared = await ethers.provider.send('evm_snapshot', []);
  });

  it('should measure the gas of the largest batches', async () => {
    const holders = list.holders.map(({ address }) => address);
    const single = await estimate(holders);
    console.log(`    All ${holders.length} holders in one call: estimated gas ${single}, ${percent(single)}`);

    // Shares are sent to new addresses where the current holders do not fill the batch.
    const sizes = [DEFAULT_BATCH_SIZE, DEFAULT_BATCH_SIZE + 50];
    const largest = await account(holders[0]);
    while (holders.length < sizes[1]) {
      const address = newAddress(`holder-${holders.length}`);
      await equity.connect(largest).transfer(address, 1n);
      holders.push(address);
    }
    const gas: bigint[] = [];
    for (const size of sizes) {
      gas.push(await estimate(holders.slice(0, size)));
      console.log(
        `    Batch of ${size} entries: estimated gas ${gas[gas.length - 1]}, ${percent(gas[gas.length - 1])}`,
      );
    }
    expect(gas[0]).to.be.lte(BATCH_GAS_BOUND);
  });

  for (const batchSize of [DEFAULT_BATCH_SIZE, 400]) {
    it(`should complete the restructuring with a batch size of ${batchSize}`, async () => {
      await ethers.provider.send('evm_revert', [prepared]);
      prepared = await ethers.provider.send('evm_snapshot', []);

      const equityBefore = await dEURO.equity();
      const supplyBefore = await dEURO.totalSupply();
      const keptBefore = await equity.balanceOf(list.keptHolder);
      expect(keptBefore).to.equal(list.keptBalance);

      const batches = toBatches(list.holders, batchSize);
      let total = 0n;
      for (const [i, batch] of batches.entries()) {
        const estimated = await estimate(batch);
        const margin = (estimated * 12n) / 10n; // as in scripts/capTable/run.ts
        const gasLimit = margin > TRANSACTION_GAS_CAP ? TRANSACTION_GAS_CAP : margin;
        const tx = await helper.connect(operator).restructure([list.keptHolder], batch, { gasLimit });
        const { gasUsed } = (await tx.wait())!;
        total += gasUsed;
        console.log(
          `    Batch ${i + 1}/${batches.length}, ${batch.length} entries: ` +
            `estimated gas ${estimated} (${percent(estimated)}), gas used ${gasUsed}`,
        );
        expect(await dEURO.equity()).to.equal(equityBefore);
        expect(await dEURO.totalSupply()).to.equal(supplyBefore);
      }
      console.log(`    Total gas used: ${total}`);

      expect(await equity.balanceOf(list.keptHolder)).to.equal(keptBefore);
      expect(await equity.totalSupply()).to.equal(keptBefore);
      expect(await dEURO.balanceOf(helperAddress)).to.equal(0n);
      expect(await helper.remainingShares()).to.equal(0n);
      expect(await helper.isComplete()).to.equal(true);

      await helper.connect(operator).finalize();
      await expect(helper.connect(operator).restructure([list.keptHolder], [])).to.be.revertedWithCustomError(
        helper,
        'AlreadyFinalized',
      );

      // A regular investment afterwards is priced by the formula of Equity.
      const expected = await equity.calculateShares(INVESTMENT);
      await equity.connect(applicant).invest(INVESTMENT, 0);
      const received = await equity.balanceOf(await applicant.getAddress());
      expect(received).to.equal(expected);
      expect(received).to.be.gt(0n);
      expect(received).to.be.lt(FLAT_SHARES);
      await equity.connect(kept).delegateVoteTo(ZeroAddress);
      console.log(
        `    Equity ${ethers.formatEther(equityBefore)} dEURO, ` +
          `${ethers.formatEther(INVESTMENT)} dEURO invested afterwards yield ${ethers.formatEther(received)} nDEPS`,
      );
    });
  }
});
