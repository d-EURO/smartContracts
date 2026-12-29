import { FetchRequest, Interface, JsonRpcProvider, Provider, ZeroAddress, getAddress, isError } from 'ethers';
import dotenv from 'dotenv';
import { ADDRESS } from '../../exports/address.config';

dotenv.config();

/**
 * Shared helpers of the cap table scripts. The scripts are plain ts-node programs, so that every value can be passed
 * as a command line option; most options also have an environment variable.
 */

export const EQUITY_ABI = new Interface([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function balanceOf(address) view returns (uint256)',
  'function totalSupply() view returns (uint256)',
  'function votes(address) view returns (uint256)',
  'function totalVotes() view returns (uint256)',
  'function delegates(address) view returns (address)',
  'function votesDelegated(address sender, address[] helpers) view returns (uint256)',
  'function checkQualified(address sender, address[] helpers) view',
]);

export const DEURO_ABI = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function equity() view returns (uint256)',
  'function minterReserve() view returns (uint256)',
  'function minters(address) view returns (uint256)',
  'function isMinter(address) view returns (bool)',
]);

export const HELPER_ABI = new Interface([
  'function DEURO() view returns (address)',
  'function EQUITY() view returns (address)',
  'function KEPT_HOLDER() view returns (address)',
  'function OPERATOR() view returns (address)',
  'function finalized() view returns (bool)',
  'function remainingShares() view returns (uint256)',
  'function isComplete() view returns (bool)',
  'function restructure(address[] helpers, address[] addressesToWipe)',
  'function finalize()',
  'event BatchRestructured(uint256 entries, uint256 sharesBurned, uint256 amountWithdrawn)',
  'event Finalized()',
]);

/** Equity.QUORUM is private: 200 basis points of all votes. */
export const QUORUM_BPS = 200n;

/** Gas cap per transaction (EIP-7825), and the share of it that the estimated gas of a regular batch may use. */
export const TRANSACTION_GAS_CAP = 16_777_216n;
export const BATCH_GAS_BOUND = (TRANSACTION_GAS_CAP * 90n) / 100n;

/** Multicall3 has the same address on all major chains. */
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_ABI = new Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])',
]);
const READS_PER_CALL = 500;
const MAX_ATTEMPTS = 7;
const REQUEST_TIMEOUT = 30_000;

export interface Read {
  target: string;
  abi: Interface;
  method: string;
  args?: unknown[];
}

/** Provider for the option --rpc, else RPC_URL, else the Alchemy key the Hardhat configuration uses. */
export function createProvider(rpcUrl?: string): JsonRpcProvider {
  const alchemyApiKey = process.env.ALCHEMY_API_KEY;
  const url =
    rpcUrl ||
    process.env.RPC_URL ||
    (alchemyApiKey ? `https://eth-mainnet.g.alchemy.com/v2/${alchemyApiKey}` : undefined);
  if (!url) throw new Error('No RPC endpoint: pass --rpc <URL> or set RPC_URL');
  const request = new FetchRequest(url);
  request.timeout = REQUEST_TIMEOUT;
  // Without the cache of ethers, a nonce or balance read right after a transaction is the current one.
  return new JsonRpcProvider(request, undefined, { batchMaxCount: 1, staticNetwork: true, cacheTimeout: -1 });
}

/** Address of an option or environment variable, with a readable error when it is missing or malformed. */
export function requireAddress(name: string, value: string | undefined): string {
  if (!value) throw new Error(`Missing ${name}`);
  return toAddress(value);
}

export function toAddress(value: string): string {
  try {
    return getAddress(value.trim());
  } catch {
    throw new Error(`Not a valid address: ${value}`);
  }
}

/** Non-negative whole number of an option or environment variable. */
export function toInteger(name: string, value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number: ${value}`);
  return Number(value);
}

/** Equity address of the chain, as the repository exports it, unless an override is given. */
export function equityAddress(chainId: number, override?: string): string {
  return requireAddress(`Equity address for chain ${chainId} (--equity)`, override ?? ADDRESS[chainId]?.equity);
}

export async function getChainId(provider: Provider): Promise<number> {
  return Number((await withRetry(() => provider.getNetwork())).chainId);
}

/**
 * Repeats a request with exponential backoff. A revert is an answer and is not repeated. Public endpoints leave some
 * requests unanswered, so the first attempts wait only a few seconds; use it for requests that are safe to repeat.
 */
export async function withRetry<T>(action: () => Promise<T>, attempts = MAX_ATTEMPTS): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTimeout(action(), Math.min(4_000 * 2 ** (attempt - 1), REQUEST_TIMEOUT));
    } catch (error) {
      if (attempt >= attempts || isError(error, 'CALL_EXCEPTION')) throw error;
      const delay = Math.min(500 * 2 ** (attempt - 1), 15_000);
      await new Promise((resolve) => setTimeout(resolve, delay * (0.75 + Math.random() / 2)));
    }
  }
}

function withTimeout<T>(request: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No answer within ${milliseconds} ms`)), milliseconds);
    request.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error(`Invalid chunk size: ${size}`);
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** One view call at a block, decoded to its first return value. */
export async function read<T>(provider: Provider, call: Read, block: number): Promise<T> {
  const data = call.abi.encodeFunctionData(call.method, call.args ?? []);
  const result = await withRetry(() => provider.call({ to: call.target, data, blockTag: block }));
  return call.abi.decodeFunctionResult(call.method, result)[0] as T;
}

/** Many view calls at the same block, bundled through Multicall3 where it exists. Any failing call throws. */
export async function readAll<T>(provider: Provider, calls: Read[], block: number): Promise<T[]> {
  if (calls.length === 0) return [];
  const results: T[] = [];
  const hasMulticall = (await withRetry(() => provider.getCode(MULTICALL3, block))) !== '0x';

  if (!hasMulticall) {
    for (const part of chunk(calls, 20)) {
      results.push(...(await Promise.all(part.map((call) => read<T>(provider, call, block)))));
    }
    return results;
  }

  for (const part of chunk(calls, READS_PER_CALL)) {
    const bundle: Read = {
      target: MULTICALL3,
      abi: MULTICALL3_ABI,
      method: 'aggregate3',
      args: [part.map(({ target, abi, method, args }) => [target, false, abi.encodeFunctionData(method, args ?? [])])],
    };
    const answers = await read<{ returnData: string }[]>(provider, bundle, block);
    part.forEach(({ abi, method }, i) => {
      results.push(abi.decodeFunctionResult(method, answers[i].returnData)[0] as T);
    });
  }
  return results;
}

/** Whether `sender` reaches the quorum with the votes of `helpers`; false also when a helper does not delegate to it. */
export async function isQualified(
  provider: Provider,
  equity: string,
  sender: string,
  helpers: string[],
  block: number,
): Promise<boolean> {
  // The contract follows circular delegations, also one of an address to itself, until it runs out of gas.
  for (const helper of helpers) {
    const visited = new Set<string>();
    let current = helper;
    while (current !== sender) {
      if (current === ZeroAddress || visited.has(current)) return false;
      visited.add(current);
      const next = { target: equity, abi: EQUITY_ABI, method: 'delegates', args: [current] };
      current = await read<string>(provider, next, block);
    }
  }

  const data = EQUITY_ABI.encodeFunctionData('checkQualified', [sender, helpers]);
  try {
    await withRetry(() => provider.call({ to: equity, data, blockTag: block }));
    return true;
  } catch (error) {
    if (isError(error, 'CALL_EXCEPTION')) return false;
    throw error;
  }
}

/** Runs the main function of a script and turns an error into exit code 1. */
export function runScript(main: () => Promise<void>) {
  main()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Error:', describeError(error));
      process.exit(1);
    });
}

/** The full message of an ethers error repeats the whole request, for example all addresses of a batch. */
function describeError(error: any): string {
  if (!error?.shortMessage) return error?.message ?? String(error);
  const revert = isError(error, 'CALL_EXCEPTION') && error.data ? ` (revert data ${error.data})` : '';
  const answer = error.info?.error?.message ? `: ${error.info.error.message}` : '';
  return `${error.shortMessage}${answer}${revert}`;
}
