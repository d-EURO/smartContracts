import { Provider, ZeroAddress, formatUnits, getAddress } from 'ethers';
import fs from 'fs';
import { parseArgs } from 'util';
import {
  EQUITY_ABI,
  QUORUM_BPS,
  createProvider,
  equityAddress,
  getChainId,
  read,
  readAll,
  requireAddress,
  runScript,
  toAddress,
  toInteger,
  withRetry,
} from './common';
import { buildHolderList, logProgress, scanCacheFile } from './holders';

export interface VoteEntry {
  address: string;
  balance: bigint;
  votes: bigint;
  /** The address this holder delegates to, zero address if none. */
  delegate: string;
  /** Own votes plus the votes of every known address that delegates to it, directly or through a chain. */
  commanded: bigint;
}

export interface VoteReport {
  block: number;
  totalVotes: bigint;
  /** All requested addresses and every delegate reachable from them, most commanded votes first. */
  entries: VoteEntry[];
}

/** Reads balance, votes and delegation of the addresses at a block and follows the delegations between them. */
export async function computeVotes(
  provider: Provider,
  equity: string,
  addresses: string[],
  block: number,
): Promise<VoteReport> {
  const reads = <T>(method: string, of: string[]) =>
    readAll<T>(
      provider,
      of.map((address) => ({ target: equity, abi: EQUITY_ABI, method, args: [address] })),
      block,
    );

  // A delegate can use the votes without holding shares itself, so the delegates are followed to the end.
  const delegates = new Map<string, string>();
  let pending = [...new Set(addresses.map((address) => getAddress(address)))];
  while (pending.length > 0) {
    const found = await reads<string>('delegates', pending);
    pending.forEach((address, i) => delegates.set(address, getAddress(found[i])));
    pending = [...new Set(found.map((address) => getAddress(address)))].filter(
      (address) => address !== ZeroAddress && !delegates.has(address),
    );
  }

  const known = [...delegates.keys()];
  const balances = await reads<bigint>('balanceOf', known);
  const votes = await reads<bigint>('votes', known);
  const totalVotes = await read<bigint>(provider, { target: equity, abi: EQUITY_ABI, method: 'totalVotes' }, block);

  const commanded = new Map(known.map((address, i) => [address, votes[i]]));
  known.forEach((owner, i) => {
    if (votes[i] === 0n) return;
    const visited = new Set([owner]);
    let current = delegates.get(owner)!;
    while (current !== ZeroAddress && !visited.has(current)) {
      commanded.set(current, commanded.get(current)! + votes[i]);
      visited.add(current);
      current = delegates.get(current)!;
    }
  });

  const entries = known.map((address, i) => ({
    address,
    balance: balances[i],
    votes: votes[i],
    delegate: delegates.get(address)!,
    commanded: commanded.get(address)!,
  }));
  entries.sort((a, b) => (a.commanded === b.commanded ? 0 : a.commanded > b.commanded ? -1 : 1));
  return { block, totalVotes, entries };
}

/** How many of the entries with the most own votes are needed to reach the quorum together; undefined if all miss it. */
export function countToQuorum(entries: VoteEntry[], totalVotes: bigint): number | undefined {
  const sorted = entries.map(({ votes }) => votes).sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
  let sum = 0n;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i];
    if (reachesQuorum(sum, totalVotes)) return i + 1;
  }
  return undefined;
}

/** Same comparison as Equity.checkQualified. */
export function reachesQuorum(votes: bigint, totalVotes: bigint): boolean {
  return votes * 10_000n >= QUORUM_BPS * totalVotes;
}

export interface VoteSummary {
  kept: VoteEntry;
  /** The CapTableRestructuring contract, if its address is given: it has no function to deny a minter. */
  helper?: VoteEntry;
  /** Votes of all addresses except the kept holder and the helper, also of those that are not in the report. */
  pooled: bigint;
  /** See countToQuorum, without the kept holder and the helper. */
  count?: number;
  /** Addresses except the kept holder and the helper that reach the quorum with the existing delegations. */
  qualified: VoteEntry[];
}

/** What the addresses other than the kept holder could do with their votes. The report has to contain the kept holder. */
export function summarizeVotes(
  { entries, totalVotes }: VoteReport,
  keptHolder: string,
  helperAddress?: string,
): VoteSummary {
  const kept = entries.find(({ address }) => address === keptHolder)!;
  const helper = entries.find(({ address }) => address === helperAddress);
  const others = entries.filter((entry) => entry !== kept && entry !== helper);
  return {
    kept,
    helper,
    // Taken from the totals, so this figure is complete even when only some addresses were given.
    pooled: totalVotes - kept.votes - (helper?.votes ?? 0n),
    count: countToQuorum(others, totalVotes),
    qualified: others.filter(({ commanded }) => reachesQuorum(commanded, totalVotes)),
  };
}

export function formatShare(votes: bigint, totalVotes: bigint): string {
  if (totalVotes === 0n) return 'n/a';
  const bps = (votes * 10_000n) / totalVotes;
  return `${bps} bps (${formatUnits((votes * 100_000_000n) / totalVotes, 6)} %)`;
}

/**
 * Prints votes, delegations and vote shares, and the share that all addresses except the kept holder could pool.
 * @usage RPC_URL=<URL> KEPT_HOLDER=<ADDRESS> npx ts-node scripts/capTable/votes.ts [<ADDRESS> ...]
 *        [--file <FILE>] [--all] [--top <NUMBER>] [--rpc <URL>] [--kept <ADDRESS>] [--block <NUMBER>]
 *        [--equity <ADDRESS>] [--helper <ADDRESS>]
 * --file reads addresses from any text or JSON file, --all takes every current holder (see holders.ts).
 * --helper (HELPER_ADDRESS) lists the CapTableRestructuring contract separately from the other addresses.
 */
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      file: { type: 'string' },
      all: { type: 'boolean' },
      top: { type: 'string' },
      rpc: { type: 'string' },
      kept: { type: 'string' },
      block: { type: 'string' },
      equity: { type: 'string' },
      helper: { type: 'string' },
    },
  });
  const provider = createProvider(values.rpc);
  const chainId = await getChainId(provider);
  const equity = equityAddress(chainId, values.equity);
  const keptHolder = requireAddress('kept holder (--kept or KEPT_HOLDER)', values.kept ?? process.env.KEPT_HOLDER);
  const helperValue = values.helper || process.env.HELPER_ADDRESS;
  const helperAddress = helperValue ? toAddress(helperValue) : undefined;
  const block =
    toInteger('--block', values.block ?? process.env.BLOCK) ?? (await withRetry(() => provider.getBlockNumber()));
  const top = toInteger('--top', values.top);

  const addresses = [keptHolder, ...positionals.map(toAddress)];
  if (helperAddress) addresses.push(helperAddress);
  if (values.file) {
    addresses.push(...(fs.readFileSync(values.file, 'utf8').match(/\b0x[0-9a-fA-F]{40}\b/g) ?? []).map(toAddress));
  }
  if (values.all) {
    const list = await buildHolderList({
      provider,
      equity,
      keptHolder,
      block,
      cacheFile: scanCacheFile(chainId, equity),
      onProgress: logProgress(),
    });
    addresses.push(...list.holders.map(({ address }) => address));
  }

  const report = await computeVotes(provider, equity, addresses, block);
  const { entries, totalVotes } = report;
  const { kept, helper, pooled, count, qualified } = summarizeVotes(report, keptHolder, helperAddress);

  console.log(`\nBlock ${block}, ${entries.length} addresses including delegates\n`);
  for (const entry of top ? entries.slice(0, top) : entries) {
    console.log(entry.address + (entry === kept ? ' (kept holder)' : entry === helper ? ' (helper)' : ''));
    console.log(`  Balance:       ${formatUnits(entry.balance, 18)} nDEPS`);
    console.log(`  Votes:         ${entry.votes}`);
    console.log(`  Share:         ${formatShare(entry.votes, totalVotes)}`);
    console.log(`  Delegate:      ${entry.delegate === ZeroAddress ? 'none' : entry.delegate}`);
    console.log(`  With support:  ${formatShare(entry.commanded, totalVotes)}`);
  }

  console.log(`\nTotal votes:                      ${totalVotes}`);
  console.log(`Kept holder:                      ${formatShare(kept.votes, totalVotes)}`);
  if (helper) {
    console.log(`Helper with delegated votes:      ${formatShare(helper.commanded, totalVotes)}, cannot deny a minter`);
  }
  console.log(`All other addresses together:     ${formatShare(pooled, totalVotes)}`);
  console.log(`They could reach the 2 % quorum:  ${reachesQuorum(pooled, totalVotes) ? 'yes' : 'no'}`);
  console.log(`Already at the quorum by now:     ${qualified.length} other addresses, with existing delegations`);
  console.log(
    `Largest others needed for 2 %:    ${count ?? 'not reached by the listed addresses'}` +
      (values.all ? '' : ' (among the listed addresses; use --all for every holder)'),
  );
}

if (require.main === module) runScript(main);
