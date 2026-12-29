import { ethers } from 'hardhat';
import { formatUnits, parseUnits } from 'ethers';
import fs from 'fs';
import * as helpers from '@nomicfoundation/hardhat-network-helpers';
import { HardhatEthersSigner } from '@nomicfoundation/hardhat-ethers/signers';
import { ADDRESS } from '../../exports/address.config';
import { bridgeConfigs } from './config/stablecoinBridgeConfig';
import { deployBridge } from './deploy/deployBridge';

const LOCAL_CHAIN_ID = 31337;
const WEEK = 7 * 86400;

async function assertLocalChain() {
  const { chainId } = await ethers.provider.getNetwork();
  if (Number(chainId) !== LOCAL_CHAIN_ID) {
    throw new Error(`The dry run only works on the local chain ${LOCAL_CHAIN_ID}, connected to chain ${chainId}`);
  }
}

function assertStep(condition: boolean, message: string) {
  if (!condition) throw new Error(`Dry run failed: ${message}`);
  console.log(`  OK: ${message}`);
}

/**
 * Runs deployBridge() and walks the new bridge through its life: application period, mint, and then both ends,
 * expiry and emergency stop, from the same state: mint reverts and burn still pays out.
 * @param user    Holds source tokens
 * @param holder  Holds at least 10% of the voting power
 */
export async function runBridgeLifecycle(user: HardhatEthersSigner, holder: HardhatEthersSigner) {
  await assertLocalChain();

  const deployment = await deployBridge();
  fs.unlinkSync(deployment.deploymentFile);
  console.log('Removed the deployment file of the dry run');

  console.log('\nGas used:');
  const transactions = {
    'deploy bridge': deployment.deploymentTxHash!,
    approve: deployment.approveTxHash,
    suggestMinter: deployment.minterSetupTxHash,
  };
  for (const [name, hash] of Object.entries(transactions)) {
    const receipt = await ethers.provider.getTransactionReceipt(hash);
    console.log(`  ${name}: ${receipt!.gasUsed}`);
  }

  const bridge = await ethers.getContractAt('StablecoinBridge', deployment.bridgeAddress);
  const dEURO = await ethers.getContractAt('DecentralizedEURO', await bridge.dEURO());
  const source = await ethers.getContractAt('ERC20', await bridge.eur());
  const sourceAmount = parseUnits('1000', await source.decimals());
  const dEuroAmount = parseUnits('1000', await dEURO.decimals());

  console.log('\nLimit:');
  const limit = await bridge.limit();
  const { limitAmount } = deployment.config;
  assertStep(limit === parseUnits(limitAmount, 18), `limit() ${limit} = ${limitAmount} * 1e18`);

  console.log('\nHorizon:');
  const deployReceipt = await ethers.provider.getTransactionReceipt(deployment.deploymentTxHash!);
  const { timestamp } = (await ethers.provider.getBlock(deployReceipt!.blockNumber))!;
  const weeks = deployment.config.durationWeeks;
  const horizon = await bridge.horizon();
  const expected = timestamp + weeks * WEEK;
  console.log(`  Deployment block timestamp: ${timestamp} (${new Date(timestamp * 1000).toISOString()})`);
  assertStep(horizon === BigInt(expected), `horizon() ${horizon} = ${timestamp} + ${weeks} * ${WEEK}`);

  console.log('\nApplication period:');
  assertStep(!(await dEURO.isMinter(bridge)), 'the bridge is no minter during the application period');
  await helpers.time.increase(await dEURO.MIN_APPLICATION_PERIOD());
  assertStep(await dEURO.isMinter(bridge), 'the bridge is a minter after the application period');

  console.log('\nMint:');
  const dEuroBefore = await dEURO.balanceOf(user);
  await (await source.connect(user).approve(bridge, sourceAmount * 2n)).wait();
  await (await bridge.connect(user).mint(sourceAmount)).wait();
  assertStep((await dEURO.balanceOf(user)) - dEuroBefore === dEuroAmount, 'mint pays out 1000 dEURO');
  assertStep((await bridge.minted()) === dEuroAmount, 'minted() is 1000 dEURO');

  const assertOnlyBurnWorks = async (expectedError: string) => {
    let mintError = '';
    try {
      await (await bridge.connect(user).mint(sourceAmount)).wait();
    } catch (error) {
      mintError = (error as Error).message;
    }
    assertStep(mintError.includes(`${expectedError}(`), `mint reverts with ${expectedError}`);
    const sourceBefore = await source.balanceOf(user);
    await (await dEURO.connect(user).approve(bridge, dEuroAmount)).wait();
    await (await bridge.connect(user).burn(dEuroAmount)).wait();
    assertStep((await source.balanceOf(user)) - sourceBefore === sourceAmount, 'burn pays out 1000 source tokens');
    assertStep((await bridge.minted()) === 0n, 'minted() is 0');
  };

  console.log('\nExpiry:');
  const beforeExpiry = await helpers.takeSnapshot();
  await helpers.time.increaseTo(horizon + 1n);
  console.log(`  Time: ${new Date((await helpers.time.latest()) * 1000).toISOString()}`);
  await assertOnlyBurnWorks('Expired');
  await beforeExpiry.restore();

  console.log('\nEmergency stop (from the state before the expiry):');
  console.log(`  Time: ${new Date((await helpers.time.latest()) * 1000).toISOString()}`);
  const reserve = await ethers.getContractAt('Equity', await dEURO.reserve());
  console.log(`  Voting power of ${holder.address}: ${formatUnits(await reserve.relativeVotes(holder), 16)} %`);
  await (await bridge.connect(holder).emergencyStop([], 'Dry run')).wait();
  assertStep(await bridge.stopped(), 'stopped() is true');
  await assertOnlyBurnWorks('Stopped');

  console.log('\nDry run completed successfully!');
}

/**
 * Dry run of deployBridge.ts on the local hardhat network with a fresh dEURO and a 6-decimal test token.
 * The local addresses are registered in memory only, and the script refuses every chain but 31337.
 * @usage BRIDGE_KEY=<KEY> npx hardhat run scripts/deployment/dryRunBridge.ts --network hardhat
 */
async function dryRunBridge() {
  await assertLocalChain();
  const bridgeKey = process.env.BRIDGE_KEY;
  if (!bridgeKey || !bridgeConfigs[bridgeKey]) {
    throw new Error(`Invalid or missing BRIDGE_KEY. Available options: ${Object.keys(bridgeConfigs).join(', ')}`);
  }
  const [deployer, holder, user] = await ethers.getSigners();

  console.log('Setting up a local dEURO and source token...');
  const dEURO = await ethers.deployContract('DecentralizedEURO', [14 * 86400]); // as on mainnet
  const source = await ethers.deployContract('TestToken', [`Test ${bridgeKey}`, bridgeKey, 6]);
  await source.mint(user, parseUnits('2000', 6));

  // A first bridge creates the dEURO for the application fee and for the voting power
  const bootstrapToken = await ethers.deployContract('TestToken', ['Bootstrap Euro', 'BEUR', 18]);
  const bootstrapAmount = parseUnits('20000', 18);
  const bootstrapBridge = await ethers.deployContract('StablecoinBridge', [bootstrapToken, dEURO, bootstrapAmount, 1]);
  await dEURO.initialize(bootstrapBridge, 'Bootstrap Bridge');
  await bootstrapToken.approve(bootstrapBridge, bootstrapAmount);
  await bootstrapBridge.mintTo(holder, bootstrapAmount / 2n);
  await bootstrapBridge.mintTo(deployer, bootstrapAmount / 2n);
  const equity = await ethers.getContractAt('Equity', await dEURO.reserve());
  await equity.connect(holder).invest(bootstrapAmount / 2n, 0);

  ADDRESS[LOCAL_CHAIN_ID] = {
    ...ADDRESS[1],
    decentralizedEURO: (await dEURO.getAddress()) as `0x${string}`,
  };
  bridgeConfigs[bridgeKey] = { ...bridgeConfigs[bridgeKey], sourceToken: await source.getAddress() };

  await runBridgeLifecycle(user, holder);
}

if (require.main === module) {
  dryRunBridge()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Dry run error:', error);
      process.exit(1);
    });
}
