import { Provider, ZeroAddress, formatUnits } from 'ethers';
import { parseArgs } from 'util';
import {
  DEURO_ABI,
  EQUITY_ABI,
  HELPER_ABI,
  createProvider,
  isQualified,
  read,
  requireAddress,
  runScript,
  toInteger,
  withRetry,
} from './common';

export interface HelperStatus {
  block: number;
  timestamp: number;
  dEURO: string;
  equity: string;
  keptHolder: string;
  operator: string;
  /** Time from which the helper is a minter; 0 if there is no application or it was denied. */
  minterSince: bigint;
  isMinter: boolean;
  finalized: boolean;
  remainingShares: bigint;
  isComplete: boolean;
  equityCapital: bigint;
  minterReserve: bigint;
  reserveBalance: bigint;
  keptHolderDelegate: string;
  /** Whether the helper reaches the quorum with the kept holder as its only helper. */
  qualified: boolean;
}

/** Reads the state of a deployed CapTableRestructuring contract at a block. */
export async function readStatus(provider: Provider, helper: string, block: number): Promise<HelperStatus> {
  if ((await withRetry(() => provider.getCode(helper, block))) === '0x') {
    throw new Error(`No contract at ${helper} at block ${block}`);
  }
  const ofHelper = <T>(method: string) => read<T>(provider, { target: helper, abi: HELPER_ABI, method }, block);
  const dEURO = await ofHelper<string>('DEURO');
  const equity = await ofHelper<string>('EQUITY');
  const keptHolder = await ofHelper<string>('KEPT_HOLDER');
  const ofDEURO = <T>(method: string, args: unknown[] = []) =>
    read<T>(provider, { target: dEURO, abi: DEURO_ABI, method, args }, block);

  const header = await withRetry(async () => {
    const found = await provider.getBlock(block);
    if (!found) throw new Error(`Block ${block} not found`);
    return found;
  });

  return {
    block,
    timestamp: header.timestamp,
    dEURO,
    equity,
    keptHolder,
    operator: await ofHelper<string>('OPERATOR'),
    minterSince: await ofDEURO<bigint>('minters', [helper]),
    isMinter: await ofDEURO<boolean>('isMinter', [helper]),
    finalized: await ofHelper<boolean>('finalized'),
    remainingShares: await ofHelper<bigint>('remainingShares'),
    isComplete: await ofHelper<boolean>('isComplete'),
    equityCapital: await ofDEURO<bigint>('equity'),
    minterReserve: await ofDEURO<bigint>('minterReserve'),
    reserveBalance: await ofDEURO<bigint>('balanceOf', [equity]),
    keptHolderDelegate: await read<string>(
      provider,
      { target: equity, abi: EQUITY_ABI, method: 'delegates', args: [keptHolder] },
      block,
    ),
    qualified: await isQualified(provider, equity, helper, [keptHolder], block),
  };
}

/** The last second a JavaScript date can represent. Anybody can register a minter with a period beyond it. */
const LAST_DATE = 8_640_000_000_000n;

export function describeMinter({
  isMinter,
  minterSince,
  timestamp,
}: Pick<HelperStatus, 'isMinter' | 'minterSince' | 'timestamp'>): string {
  if (minterSince === 0n) return 'no, not suggested or denied';
  if (minterSince > LAST_DATE) {
    return `no, from timestamp ${minterSince}, too distant for a date: registered with a period that never ends in practice`;
  }
  const since = Number(minterSince);
  const date = new Date(since * 1000).toISOString();
  return isMinter ? `yes, since ${date}` : `no, from ${date} (in ${((since - timestamp) / 3600).toFixed(1)} h)`;
}

/**
 * Prints the state of a deployed CapTableRestructuring contract.
 * @usage RPC_URL=<URL> HELPER_ADDRESS=<ADDRESS> npx ts-node scripts/capTable/status.ts
 *        [--helper <ADDRESS>] [--rpc <URL>] [--block <NUMBER>]
 */
async function main() {
  const { values } = parseArgs({
    options: { helper: { type: 'string' }, rpc: { type: 'string' }, block: { type: 'string' } },
  });
  const provider = createProvider(values.rpc);
  const helper = requireAddress('helper (--helper or HELPER_ADDRESS)', values.helper ?? process.env.HELPER_ADDRESS);
  const block =
    toInteger('--block', values.block ?? process.env.BLOCK) ?? (await withRetry(() => provider.getBlockNumber()));
  const status = await readStatus(provider, helper, block);

  const delegate = status.keptHolderDelegate;
  console.log(`\nHelper ${helper} at block ${block}`);
  console.log(`Operator:               ${status.operator}`);
  console.log(`Kept holder:            ${status.keptHolder}`);
  console.log(`Delegate of the holder: ${delegate === ZeroAddress ? 'none' : delegate}`);
  console.log(`Qualified:              ${status.qualified ? 'yes' : 'no'} (helpers = [kept holder])`);
  console.log(`Minter:                 ${describeMinter(status)}`);
  console.log(`minters(helper):        ${status.minterSince}`);
  console.log(`Finalized:              ${status.finalized ? 'yes' : 'no'}`);
  console.log(`Remaining shares:       ${formatUnits(status.remainingShares, 18)} nDEPS`);
  console.log(`Complete:               ${status.isComplete ? 'yes' : 'no'}`);
  console.log(`Equity:                 ${formatUnits(status.equityCapital, 18)} dEURO`);
  console.log(`Minter reserve:         ${formatUnits(status.minterReserve, 18)} dEURO`);
  console.log(`Reserve balance:        ${formatUnits(status.reserveBalance, 18)} dEURO`);
}

if (require.main === module) runScript(main);
