import { ethers } from 'hardhat';
import hre from 'hardhat';
import { parseUnits, formatUnits, getAddress } from 'ethers';
import fs from 'fs';
import path from 'path';
import { ADDRESS } from '../../../exports/address.config';
import { bridgeConfigs } from '../config/stablecoinBridgeConfig';

/**
 * Reads the state of a freshly deployed bridge back from the chain and prints it.
 * Throws if stopped() cannot be read or is not false, or if the bridge uses another source token.
 */
export async function readBackBridge(bridgeAddress: string, expectedSourceToken: string) {
  const bridge = await ethers.getContractAt('StablecoinBridge', bridgeAddress);

  let stopped: boolean;
  try {
    stopped = await bridge.stopped();
  } catch (error) {
    throw new Error(`Cannot read stopped() of bridge ${bridgeAddress}: ${(error as Error).message}`);
  }
  const eur = await bridge.eur();
  const horizon = await bridge.horizon();
  const limit = await bridge.limit();

  console.log('On-chain state of the bridge:');
  console.log(`  eur():     ${eur}`);
  console.log(`  horizon(): ${horizon} (${new Date(Number(horizon) * 1000).toISOString()})`);
  console.log(`  limit():   ${limit}`);
  console.log(`  stopped(): ${stopped}`);

  if (stopped !== false) throw new Error(`Bridge ${bridgeAddress} is already stopped`);
  if (getAddress(eur) !== getAddress(expectedSourceToken)) {
    throw new Error(`Bridge ${bridgeAddress} uses source token ${eur}, expected ${expectedSourceToken}`);
  }
}

/**
 * Deploys a StablecoinBridge contract for a specified stablecoin.
 * @usage BRIDGE_KEY=<KEY> npx hardhat run scripts/deployment/deploy/deployBridge.ts --network <NETWORK>
 * Run with USE_FORK=true in .env and --network hardhat to use a forked mainnet network for testing.
 * For a dry run without an RPC key see scripts/deployment/dryRunBridge.ts.
 */
export async function deployBridge() {
  try {
    const [deployer] = await ethers.getSigners();
    console.log('\nDeployer:', deployer.address);

    const bridgeKey = process.env.BRIDGE_KEY;
    if (!bridgeKey || !bridgeConfigs[bridgeKey]) {
      console.error(`Invalid or missing BRIDGE_KEY. Available options: ${Object.keys(bridgeConfigs).join(', ')}`);
      process.exit(1);
    }

    const config = bridgeConfigs[bridgeKey];
    console.log(`Deploying ${config.name}...`);
    try {
      const sourceToken = await ethers.getContractAt('ERC20', config.sourceToken);
      const sourceTokenName = await sourceToken.name();
      const sourceTokenSymbol = await sourceToken.symbol();
      const sourceTokenDecimals = await sourceToken.decimals();
      console.log(`Source token validated: ${sourceTokenName} (${sourceTokenSymbol}), ${sourceTokenDecimals} decimals`);
    } catch (error) {
      console.error(`Failed to validate source token at ${config.sourceToken}. Make sure it's a valid ERC20 token.`);
      throw error;
    }

    const network = await ethers.provider.getNetwork();
    const chainId = Number(network.chainId);
    const addresses = ADDRESS[chainId];
    if (!addresses) {
      throw new Error(`No addresses configured for chain ${chainId}`);
    }
    const dEuroAddress = addresses.decentralizedEURO;
    const dEURO = await ethers.getContractAt('DecentralizedEURO', dEuroAddress);
    const dEuroDecimals = await dEURO.decimals();
    const mintLimit = parseUnits(config.limitAmount, Number(dEuroDecimals));
    const StablecoinBridgeFactory = await ethers.getContractFactory('StablecoinBridge');
    console.log(`Deploying bridge for ${config.name}...`);
    console.log(`Source token: ${config.sourceToken}`);
    console.log(`dEURO address: ${dEuroAddress}`);
    console.log(`Limit amount: ${formatUnits(mintLimit, Number(dEuroDecimals))} (${mintLimit.toString()})`);
    console.log(`Duration weeks: ${config.durationWeeks}`);

    const bridge = await StablecoinBridgeFactory.connect(deployer).deploy(
      config.sourceToken,
      dEuroAddress,
      mintLimit,
      config.durationWeeks,
    );

    const deployTxHash = bridge.deploymentTransaction()?.hash;
    console.log(`Bridge deployment transaction sent: ${deployTxHash}`);

    await bridge.waitForDeployment();
    const bridgeAddress = await bridge.getAddress();
    console.log(`Bridge deployed at: ${bridgeAddress}`);
    await readBackBridge(bridgeAddress, config.sourceToken);
    console.log(`\n----------------------------------------\n`);

    const minFee = await dEURO.MIN_FEE();
    const minApplicationPeriod = await dEURO.MIN_APPLICATION_PERIOD();
    const deployerBalance = await dEURO.balanceOf(deployer.address);
    console.log(`Required minimum fee: ${formatUnits(minFee, Number(dEuroDecimals))} dEURO`);
    console.log(`Application period: ${Math.floor(Number(minApplicationPeriod) / 86400)} days`);
    if (deployerBalance < minFee) throw new Error('Insufficient dEURO balance for suggestMinter fee');

    console.log(`Approving dEURO to spend ${formatUnits(minFee, Number(dEuroDecimals))} dEURO from deployer...`);
    const approveTx = await dEURO.approve(dEuroAddress, minFee);
    await approveTx.wait();
    console.log(`Approval transaction completed: ${approveTx.hash}`);

    const suggestMinterTx = await dEURO.suggestMinter(bridgeAddress, minApplicationPeriod, minFee, config.description);
    console.log(`suggestMinter transaction sent: ${suggestMinterTx.hash}`);

    const receipt = await suggestMinterTx.wait();
    if (!receipt || receipt.status !== 1) throw new Error('Minter initialization failed');
    console.log('Bridge suggested as a minter');

    const networkName = hre.network.name;
    const timestamp = Math.floor(Date.now() / 1000);
    const deploymentInfo = {
      network: networkName,
      chainId: network.chainId,
      blockNumber: await ethers.provider.getBlockNumber(),
      deployer: deployer.address,
      bridgeAddress,
      config,
      deploymentTxHash: deployTxHash,
      minterSetupTxHash: suggestMinterTx.hash,
      timestamp: timestamp,
    };

    const deploymentDir = path.join(__dirname, '../../deployments');
    if (!fs.existsSync(deploymentDir)) {
      fs.mkdirSync(deploymentDir, { recursive: true });
    }

    const deploymentFile = path.join(deploymentDir, `bridge-${bridgeKey.toLowerCase()}-${timestamp}.json`);
    fs.writeFileSync(
      deploymentFile,
      JSON.stringify(deploymentInfo, (_, value) => (typeof value === 'bigint' ? value.toString() : value), 2),
    );

    console.log(`Deployment information saved to: ${deploymentFile}`);
    console.log(`\nBridge deployment completed successfully!`);
    return { ...deploymentInfo, approveTxHash: approveTx.hash, deploymentFile };
  } catch (error) {
    console.error('Deployment error:', error);
    process.exit(1);
  }
}

if (require.main === module) {
  deployBridge()
    .then(() => process.exit(0))
    .catch((error) => {
      console.error('Deployment error:', error);
      process.exit(1);
    });
}
