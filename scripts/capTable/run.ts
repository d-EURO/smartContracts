import { Provider, Wallet, formatUnits } from 'ethers';
import fs from 'fs';
import { parseArgs } from 'util';
import { getChildFromSeed } from '../../helper/wallet';
import {
  EQUITY_ABI,
  HELPER_ABI,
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
import { BatchFile, toBatches } from './holders';
import { readStatus } from './status';

/** Gas cap per transaction (EIP-7825). */
const TRANSACTION_GAS_CAP = 16_777_216n;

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
  const helper = requireAddress('helper (--helper or HELPER_ADDRESS)', values.helper ?? process.env.HELPER_ADDRESS);
  const status = await readStatus(provider, helper, await withRetry(() => provider.getBlockNumber()));

  const chainId = await getChainId(provider);
  if (plan.chainId !== chainId) throw new Error(`The file is for chain ${plan.chainId}, the endpoint is ${chainId}`);
  if (toAddress(plan.equity) !== status.equity) throw new Error('The file is for another Equity contract');
  if (toAddress(plan.keptHolder) !== status.keptHolder) throw new Error('The file is for another kept holder');
  if (status.finalized) throw new Error('The helper is finalized');
  if (!status.isMinter) throw new Error('The helper is not a minter yet');
  if (!status.qualified) throw new Error('The helper is not qualified with the votes of the kept holder');

  const holders = await currentHolders(provider, status.equity, plan.batches.flat().map(toAddress));
  const batches = toBatches(holders, toInteger('--batch-size', values['batch-size']) ?? plan.batchSize);
  console.log(
    `\n${holders.length} of ${plan.holderCount} listed addresses still hold shares: ${batches.length} batches`,
  );
  console.log(values.send ? 'Sending transactions' : 'Simulation only, use --send to send the transactions');

  let wallet: Wallet | undefined;
  if (values.send) {
    const submitUrl = values['submit-rpc'] ?? process.env.SUBMIT_RPC_URL;
    const submitProvider = submitUrl ? createProvider(submitUrl) : provider;
    if ((await getChainId(submitProvider)) !== chainId) throw new Error('--submit-rpc is an endpoint of another chain');
    wallet = new Wallet(operatorKey(), submitProvider);
    if (wallet.address !== status.operator)
      throw new Error(`The key is not the one of the operator ${status.operator}`);
  }

  for (const [i, batch] of batches.entries()) {
    const label = `Batch ${i + 1}/${batches.length} (${batch.length} entries)`;
    const data = HELPER_ABI.encodeFunctionData('restructure', [[status.keptHolder], batch]);
    const gas = await withRetry(() => provider.estimateGas({ from: status.operator, to: helper, data }));
    if (gas > TRANSACTION_GAS_CAP) {
      throw new Error(`${label} needs ${gas} gas, more than ${TRANSACTION_GAS_CAP}: use a smaller --batch-size`);
    }
    if (!wallet) {
      console.log(`${label}: simulation succeeded, ${gas} gas`);
      continue;
    }

    const margin = (gas * 12n) / 10n;
    const gasLimit = margin > TRANSACTION_GAS_CAP ? TRANSACTION_GAS_CAP : margin;
    // Not repeated on an error: the transaction may have been accepted although the answer was lost.
    const transaction = await wallet.sendTransaction({ to: helper, data, gasLimit });
    console.log(`${label}: sent ${transaction.hash}`);
    const receipt = await transaction.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`${label} failed`);
    const event = receipt.logs
      .filter((log) => log.address === helper)
      .map((log) => HELPER_ABI.parseLog(log))
      .find((parsed) => parsed?.name === 'BatchRestructured');
    console.log(`  ${receipt.gasUsed} gas, ${formatUnits(event?.args.sharesBurned ?? 0n, 18)} nDEPS burned`);
  }

  const block = await withRetry(() => provider.getBlockNumber());
  const remaining = await read<bigint>(provider, { target: helper, abi: HELPER_ABI, method: 'remainingShares' }, block);
  console.log(`\nRemaining shares at block ${block}: ${formatUnits(remaining, 18)} nDEPS`);
  if (remaining > 0n && values.send) console.log('Build a new holder list with holders.ts and run again.');
}

if (require.main === module) runScript(main);
