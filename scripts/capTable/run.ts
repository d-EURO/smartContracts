import { JsonRpcProvider, Provider, Transaction, TransactionReceipt, Wallet, formatUnits, isError } from 'ethers';
import fs from 'fs';
import { parseArgs } from 'util';
import { getChildFromSeed } from '../../helper/wallet';
import {
  BATCH_GAS_BOUND,
  EQUITY_ABI,
  HELPER_ABI,
  TRANSACTION_GAS_CAP,
  createProvider,
  getChainId,
  read,
  readAll,
  requireAddress,
  runScript,
  toAddress,
  toInteger,
  withRetry,
} from './common';
import { BatchFile, DEFAULT_BATCH_SIZE, toBatches } from './holders';
import { readStatus } from './status';

const INCLUSION_TIMEOUT = 10 * 60_000;

/** The endpoint that signed transactions are submitted to. */
export type SubmitProvider = Pick<JsonRpcProvider, 'send'>;

export interface RunOptions {
  provider: Provider;
  submitProvider: SubmitProvider;
  helper: string;
  plan: BatchFile;
  /** Default: only simulate. */
  send?: boolean;
  /** Default: the batch size of the plan. */
  batchSize?: number;
}

/** Operator key: DEPLOYER_PRIVATE_KEY, else the first account of DEPLOYER_ACCOUNT_SEED, as in the Hardhat configuration. */
function operatorKey(): string {
  const { DEPLOYER_PRIVATE_KEY, DEPLOYER_ACCOUNT_SEED } = process.env;
  if (DEPLOYER_PRIVATE_KEY) return DEPLOYER_PRIVATE_KEY;
  if (DEPLOYER_ACCOUNT_SEED) return getChildFromSeed(DEPLOYER_ACCOUNT_SEED, 0).privateKey;
  throw new Error('Set DEPLOYER_PRIVATE_KEY or DEPLOYER_ACCOUNT_SEED to send');
}

/** The addresses that still hold shares, in the same order and without duplicates. */
async function currentHolders(provider: Provider, equity: string, addresses: string[]) {
  const unique = [...new Set(addresses)];
  const block = await withRetry(() => provider.getBlockNumber());
  const balances = await readAll<bigint>(
    provider,
    unique.map((address) => ({ target: equity, abi: EQUITY_ABI, method: 'balanceOf', args: [address] })),
    block,
  );
  return unique.map((address, i) => ({ address, balance: balances[i] })).filter(({ balance }) => balance > 0n);
}

/**
 * Signs a transaction, submits it once and waits until it is included. A second run after an error starts with the same
 * nonce if the transaction is not included by then, so that at most one of the two can be executed.
 */
async function sendAndWait(
  wallet: Wallet,
  provider: Provider,
  submitProvider: SubmitProvider,
  request: { chainId: number; nonce: number; to: string; data: string; gasLimit: bigint },
): Promise<TransactionReceipt> {
  const { maxFeePerGas, maxPriorityFeePerGas } = await withRetry(() => provider.getFeeData());
  if (maxFeePerGas === null || maxPriorityFeePerGas === null) throw new Error('The endpoint reports no EIP-1559 fees');
  const signed = await wallet.signTransaction({ ...request, type: 2, maxFeePerGas, maxPriorityFeePerGas });
  const hash = Transaction.from(signed).hash!;
  console.log(`Submitting ${hash} with nonce ${request.nonce}`);
  try {
    await submitProvider.send('eth_sendRawTransaction', [signed]);
  } catch (error) {
    if (!isError(error, 'TIMEOUT')) throw error;
    console.log('No answer to the submission, the transaction may have been accepted');
  }

  const deadline = Date.now() + INCLUSION_TIMEOUT;
  while (Date.now() < deadline) {
    const receipt = await withRetry(() => provider.getTransactionReceipt(hash));
    if (receipt) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  }
  throw new Error(`${hash} was not included in time. It can still be included: check it before the next run.`);
}

/** Simulates the batches of a plan or, with `send`, sends them one after the other and stops at the first error. */
export async function runBatches(options: RunOptions) {
  const { provider, submitProvider, helper, plan, send } = options;
  const status = await readStatus(provider, helper, await withRetry(() => provider.getBlockNumber()));

  const chainId = await getChainId(provider);
  if (plan.chainId !== chainId) throw new Error(`The file is for chain ${plan.chainId}, the endpoint is ${chainId}`);
  if (toAddress(plan.equity) !== status.equity) throw new Error('The file is for another Equity contract');
  if (toAddress(plan.keptHolder) !== status.keptHolder) throw new Error('The file is for another kept holder');
  if (status.finalized) throw new Error('The helper is finalized');
  if (!status.isMinter) throw new Error('The helper is not a minter yet');
  if (!status.qualified) throw new Error('The helper is not qualified with the votes of the kept holder');

  const holders = await currentHolders(provider, status.equity, plan.batches.flat().map(toAddress));
  const encode = (batch: string[]) => HELPER_ABI.encodeFunctionData('restructure', [[status.keptHolder], batch]);
  const estimate = (batch: string[], attempts?: number) =>
    withRetry(() => provider.estimateGas({ from: status.operator, to: helper, data: encode(batch) }), attempts);

  const batchSize = options.batchSize ?? plan.batchSize;
  let batches = toBatches(holders, batchSize);
  // One transaction leaves no interval between batches, so a list slightly above the default size is not split if its
  // gas stays within the bound. An endpoint that refuses the estimate, for example above the gas cap, means it does not.
  if (batchSize === DEFAULT_BATCH_SIZE && batches.length === 2) {
    const all = batches.flat();
    const gas = await estimate(all, 2).catch(() => undefined);
    if (gas !== undefined && gas <= BATCH_GAS_BOUND) batches = [all];
  }
  console.log(
    `\n${holders.length} of ${plan.holderCount} listed addresses still hold shares: ${batches.length} batches`,
  );
  console.log(send ? 'Sending transactions' : 'Simulation only, use --send to send the transactions');

  const wallet = send ? new Wallet(operatorKey()) : undefined;
  if (wallet && wallet.address !== status.operator) {
    throw new Error(`The key is not the one of the operator ${status.operator}`);
  }

  // Counted here: another node behind the endpoint may not know the transaction just included yet.
  const firstNonce = await withRetry(() => provider.getTransactionCount(status.operator, 'latest'));

  for (const [i, batch] of batches.entries()) {
    const label = `Batch ${i + 1}/${batches.length} (${batch.length} entries)`;
    const gas = await estimate(batch);
    if (gas > TRANSACTION_GAS_CAP) {
      throw new Error(`${label} needs ${gas} gas, more than ${TRANSACTION_GAS_CAP}: use a smaller --batch-size`);
    }
    if (!wallet) {
      console.log(`${label}: simulation succeeded, ${gas} gas`);
      continue;
    }

    const margin = (gas * 12n) / 10n;
    const gasLimit = margin > TRANSACTION_GAS_CAP ? TRANSACTION_GAS_CAP : margin;
    const request = { chainId, nonce: firstNonce + i, to: helper, data: encode(batch), gasLimit };
    const receipt = await sendAndWait(wallet, provider, submitProvider, request);
    if (receipt.status !== 1) throw new Error(`${label} reverted: ${receipt.hash}`);
    console.log(`${label}: ${receipt.hash}`);
    const event = receipt.logs
      .filter((log) => log.address === helper)
      .map((log) => HELPER_ABI.parseLog(log))
      .find((parsed) => parsed?.name === 'BatchRestructured');
    console.log(`  ${receipt.gasUsed} gas, ${formatUnits(event?.args.sharesBurned ?? 0n, 18)} nDEPS burned`);
  }

  const block = await withRetry(() => provider.getBlockNumber());
  const remaining = await read<bigint>(provider, { target: helper, abi: HELPER_ABI, method: 'remainingShares' }, block);
  console.log(`\nRemaining shares at block ${block}: ${formatUnits(remaining, 18)} nDEPS`);
  if (remaining > 0n && send) console.log('Build a new holder list with holders.ts and run again.');
}

/**
 * Runs the batches of a file written by holders.ts through `restructure`. Without --send it only simulates them.
 * @usage RPC_URL=<URL> HELPER_ADDRESS=<ADDRESS> npx ts-node scripts/capTable/run.ts --file <FILE>
 *        [--send] [--submit-rpc <URL>] [--helper <ADDRESS>] [--batch-size <NUMBER>] [--rpc <URL>]
 * --submit-rpc (SUBMIT_RPC_URL) is the endpoint the transactions are sent to, for example a private one.
 */
async function main() {
  const { values } = parseArgs({
    options: {
      file: { type: 'string' },
      send: { type: 'boolean' },
      'submit-rpc': { type: 'string' },
      helper: { type: 'string' },
      'batch-size': { type: 'string' },
      rpc: { type: 'string' },
    },
  });
  if (!values.file) throw new Error('Missing --file <FILE>, written by holders.ts');
  const plan = JSON.parse(fs.readFileSync(values.file, 'utf8')) as BatchFile;
  const provider = createProvider(values.rpc);
  const submitUrl = values['submit-rpc'] ?? process.env.SUBMIT_RPC_URL;
  await runBatches({
    provider,
    submitProvider: submitUrl ? createProvider(submitUrl) : provider,
    helper: requireAddress('helper (--helper or HELPER_ADDRESS)', values.helper ?? process.env.HELPER_ADDRESS),
    plan,
    send: values.send,
    batchSize: toInteger('--batch-size', values['batch-size']),
  });
}

if (require.main === module) runScript(main);
