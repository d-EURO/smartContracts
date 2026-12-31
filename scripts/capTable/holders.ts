import { Provider, ZeroAddress, dataSlice, getAddress } from 'ethers';
import fs from 'fs';
import path from 'path';
import { parseArgs } from 'util';
import {
  EQUITY_ABI,
  chunk,
  createProvider,
  equityAddress,
  getChainId,
  read,
  readAll,
  requireAddress,
  runScript,
  toInteger,
  withRetry,
} from './common';

/**
 * Entries per batch: the largest multiple of 50 whose gas estimate on mainnet stays within 90 % of the gas cap per
 * transaction. test/fork/CapTableRestructuringForkTests.ts measures it.
 */
export const DEFAULT_BATCH_SIZE = 1100;

/** First block that is scanned for Transfer events, by chain. No Transfer event of Equity exists before it. */
const START_BLOCK: Record<number, number> = { 1: 22_080_000 };

/** Many RPC endpoints answer eth_getLogs for at most 10,000 blocks per call. */
const LOG_RANGE = 10_000;
const LOG_CONCURRENCY = 4;
/** Progress is stored only up to this distance from the target block, so that a reorganisation cannot affect it. */
const CONFIRMATIONS = 100;
const SAVE_INTERVAL = 40;

export const OUTPUT_DIR = path.join(__dirname, '../../cache/capTable'); // git-ignored

export interface Holder {
  address: string;
  balance: bigint;
}

export interface HolderList {
  chainId: number;
  equity: string;
  block: number;
  keptHolder: string;
  keptBalance: bigint;
  totalSupply: bigint;
  /** Every other address with a balance, largest balance first. */
  holders: Holder[];
  /** Addresses whose balance derived from the logs differs from balanceOf; `holders` has the value of balanceOf. */
  mismatches: { address: string; fromLogs: bigint; onChain: bigint }[];
}

export interface HolderListOptions {
  provider: Provider;
  equity: string;
  keptHolder: string;
  /** Default: the latest block. */
  block?: number;
  /** Default: the known start block of the chain, else 0. */
  fromBlock?: number;
  logRange?: number;
  /** Stores the progress of the log scan, so that an interrupted or later run continues from there. */
  cacheFile?: string;
  onProgress?: (scannedTo: number, target: number) => void;
}

export interface BatchFile {
  chainId: number;
  equity: string;
  keptHolder: string;
  block: number;
  batchSize: number;
  holderCount: number;
  shares: string;
  batches: string[][];
}

interface ScanState {
  chainId: number;
  equity: string;
  fromBlock: number;
  scannedTo: number;
  balances: Record<string, string>;
}

/**
 * Builds the complete list of Equity holders at a block from its Transfer events and verifies it against the contract:
 * every balance is read again with balanceOf, and the balances have to add up to the total supply, otherwise it throws.
 */
export async function buildHolderList(options: HolderListOptions): Promise<HolderList> {
  const { provider } = options;
  const equity = getAddress(options.equity);
  const keptHolder = getAddress(options.keptHolder);
  const chainId = await getChainId(provider);
  const block = options.block ?? (await withRetry(() => provider.getBlockNumber()));

  const balances = await scanTransfers(options, chainId, equity, block);
  const addresses = [...balances.keys()].map((address) => getAddress(address));
  const calls = addresses.map((address) => ({
    target: equity,
    abi: EQUITY_ABI,
    method: 'balanceOf',
    args: [address],
  }));
  const onChain = await readAll<bigint>(provider, calls, block);
  const totalSupply = await read<bigint>(provider, { target: equity, abi: EQUITY_ABI, method: 'totalSupply' }, block);

  const all: Holder[] = addresses.map((address, i) => ({ address, balance: onChain[i] }));
  const sum = all.reduce((total, { balance }) => total + balance, 0n);
  if (sum !== totalSupply) {
    throw new Error(
      `Incomplete holder list at block ${block}: balances add up to ${sum}, the total supply is ${totalSupply}. ` +
        'Check the start block, remove the cached scan and run again.',
    );
  }

  const mismatches = all
    .map(({ address, balance }) => ({
      address,
      fromLogs: balances.get(address.toLowerCase()) ?? 0n,
      onChain: balance,
    }))
    .filter(({ fromLogs, onChain }) => fromLogs !== onChain);

  return {
    chainId,
    equity,
    block,
    keptHolder,
    keptBalance: all.find(({ address }) => address === keptHolder)?.balance ?? 0n,
    totalSupply,
    holders: all
      .filter(({ address, balance }) => address !== keptHolder && balance > 0n)
      .sort((a, b) => (a.balance === b.balance ? compare(a.address, b.address) : a.balance > b.balance ? -1 : 1)),
    mismatches,
  };
}

/** Splits the holders into the batches for `restructure`, largest balances first. */
export function toBatches(holders: Holder[], batchSize = DEFAULT_BATCH_SIZE): string[][] {
  return chunk(
    holders.map(({ address }) => address),
    batchSize,
  );
}

function compare(a: string, b: string): number {
  return a.toLowerCase() < b.toLowerCase() ? -1 : 1;
}

/** Balances by lower-case address, summed up from all Transfer events up to and including `block`. */
async function scanTransfers(
  options: HolderListOptions,
  chainId: number,
  equity: string,
  block: number,
): Promise<Map<string, bigint>> {
  const { provider, cacheFile, onProgress } = options;
  const fromBlock = options.fromBlock ?? START_BLOCK[chainId] ?? 0;
  const logRange = options.logRange ?? LOG_RANGE;
  const saveLimit = block - CONFIRMATIONS;

  const balances = new Map<string, bigint>();
  let next = fromBlock;
  const cached = cacheFile ? loadScan(cacheFile) : undefined;
  if (
    cached &&
    cached.chainId === chainId &&
    cached.equity === equity &&
    cached.fromBlock === fromBlock &&
    cached.scannedTo <= block
  ) {
    for (const [address, balance] of Object.entries(cached.balances)) balances.set(address, BigInt(balance));
    next = cached.scannedTo + 1;
  }

  const save = (scannedTo: number) => {
    if (!cacheFile) return;
    const state: ScanState = {
      chainId,
      equity,
      fromBlock,
      scannedTo,
      balances: Object.fromEntries([...balances].map(([address, balance]) => [address, balance.toString()])),
    };
    writeJson(cacheFile, state);
  };

  // The ranges up to saveLimit come first, so that the progress can be stored exactly at that block.
  const ranges = [
    ...toRanges(next, Math.min(block, saveLimit), logRange),
    ...toRanges(Math.max(next, saveLimit + 1), block, logRange),
  ];
  let sinceSave = 0;
  for (const group of chunk(ranges, LOG_CONCURRENCY)) {
    const transfers = await Promise.all(group.map(([from, to]) => getTransfers(provider, equity, from, to)));
    // Applied in block order, one range at a time: after each range the balances are those at its last block.
    transfers.forEach((list, i) => {
      for (const { from, to, value } of list) {
        if (from !== ZeroAddress) addTo(balances, from, -value);
        if (to !== ZeroAddress) addTo(balances, to, value);
      }
      const scannedTo = group[i][1];
      if (scannedTo <= saveLimit && (++sinceSave >= SAVE_INTERVAL || scannedTo === saveLimit)) {
        save(scannedTo);
        sinceSave = 0;
      }
    });
    onProgress?.(group[group.length - 1][1], block);
  }
  return balances;
}

function toRanges(from: number, to: number, size: number): [number, number][] {
  const ranges: [number, number][] = [];
  for (let start = from; start <= to; start += size) ranges.push([start, Math.min(start + size - 1, to)]);
  return ranges;
}

function addTo(balances: Map<string, bigint>, address: string, amount: bigint) {
  const balance = (balances.get(address) ?? 0n) + amount;
  if (balance === 0n) balances.delete(address);
  else balances.set(address, balance);
}

/** Transfer events of a block range. A range the endpoint keeps refusing is split in halves. */
async function getTransfers(
  provider: Provider,
  equity: string,
  fromBlock: number,
  toBlock: number,
): Promise<{ from: string; to: string; value: bigint }[]> {
  const topics = [EQUITY_ABI.getEvent('Transfer')!.topicHash];
  try {
    const logs = await withRetry(() => provider.getLogs({ address: equity, topics, fromBlock, toBlock }));
    return logs.map((log) => ({
      from: dataSlice(log.topics[1], 12).toLowerCase(),
      to: dataSlice(log.topics[2], 12).toLowerCase(),
      value: BigInt(log.data),
    }));
  } catch (error) {
    if (fromBlock >= toBlock) throw error;
    const middle = Math.floor((fromBlock + toBlock) / 2);
    const lower = await getTransfers(provider, equity, fromBlock, middle);
    return lower.concat(await getTransfers(provider, equity, middle + 1, toBlock));
  }
}

function loadScan(file: string): ScanState | undefined {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as ScanState) : undefined;
}

function writeJson(file: string, content: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(content, null, 2));
  fs.renameSync(temporary, file);
}

/** Cache file of the log scan that the scripts share. */
export function scanCacheFile(chainId: number, equity: string): string {
  return path.join(OUTPUT_DIR, `scan-${chainId}-${equity.toLowerCase()}.json`);
}

/** Prints the progress of the log scan about once per 400,000 blocks. */
export function logProgress() {
  let printed = 0;
  return (scannedTo: number, target: number) => {
    if (scannedTo < target && scannedTo - printed < 400_000) return;
    printed = scannedTo;
    console.log(`Scanned to block ${scannedTo} of ${target}`);
  };
}

/**
 * Builds the current holder list without the kept holder and writes the batches as JSON.
 * @usage RPC_URL=<URL> KEPT_HOLDER=<ADDRESS> npx ts-node scripts/capTable/holders.ts
 *        [--rpc <URL>] [--kept <ADDRESS>] [--block <NUMBER>] [--batch-size <NUMBER>] [--out <FILE>]
 *        [--from-block <NUMBER>] [--log-range <NUMBER>] [--equity <ADDRESS>] [--no-cache]
 */
async function main() {
  const { values } = parseArgs({
    options: {
      rpc: { type: 'string' },
      kept: { type: 'string' },
      block: { type: 'string' },
      'batch-size': { type: 'string' },
      out: { type: 'string' },
      'from-block': { type: 'string' },
      'log-range': { type: 'string' },
      equity: { type: 'string' },
      'no-cache': { type: 'boolean' },
    },
  });
  const provider = createProvider(values.rpc);
  const chainId = await getChainId(provider);
  const equity = equityAddress(chainId, values.equity);
  const batchSize = toInteger('--batch-size', values['batch-size'] ?? process.env.BATCH_SIZE) ?? DEFAULT_BATCH_SIZE;
  if (batchSize < 1) throw new Error('--batch-size must be at least 1');
  const started = Date.now();

  const list = await buildHolderList({
    provider,
    equity,
    keptHolder: requireAddress('kept holder (--kept or KEPT_HOLDER)', values.kept ?? process.env.KEPT_HOLDER),
    block: toInteger('--block', values.block ?? process.env.BLOCK),
    fromBlock: toInteger('--from-block', values['from-block']),
    logRange: toInteger('--log-range', values['log-range']) || undefined,
    cacheFile: values['no-cache'] ? undefined : scanCacheFile(chainId, equity),
    onProgress: logProgress(),
  });

  const batches = toBatches(list.holders, batchSize);
  const shares = list.totalSupply - list.keptBalance;
  const content: BatchFile = {
    chainId,
    equity,
    keptHolder: list.keptHolder,
    block: list.block,
    batchSize,
    holderCount: list.holders.length,
    shares: shares.toString(),
    batches,
  };
  const file = path.resolve(values.out ?? path.join(OUTPUT_DIR, `batches-${chainId}-${list.block}.json`));
  writeJson(file, content);

  console.log(`\nBlock:               ${list.block}`);
  console.log(`Total supply:        ${list.totalSupply}`);
  console.log(`Kept holder balance: ${list.keptBalance}`);
  console.log(`Other holders:       ${list.holders.length} with ${shares} shares (18 decimals)`);
  console.log(`Batches:             ${batches.length} of up to ${batchSize} entries`);
  console.log(`Balance mismatches:  ${list.mismatches.length}`);
  for (const { address, fromLogs, onChain } of list.mismatches) {
    console.log(`  ${address}: ${fromLogs} from logs, ${onChain} from balanceOf`);
  }
  console.log(`Duration:            ${Math.round((Date.now() - started) / 1000)} s`);
  console.log(`Written to:          ${file}`);
}

if (require.main === module) runScript(main);
