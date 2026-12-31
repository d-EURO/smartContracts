import { ethers } from 'hardhat';
import hre from 'hardhat';
import { formatUnits } from 'ethers';
import { ADDRESS } from '../../../exports/address.config';

/**
 * Deploys the CapTableRestructuring helper. Sends the deployment transaction only and prints the follow-up steps.
 * @usage KEPT_HOLDER=<ADDRESS> OPERATOR=<ADDRESS> npx hardhat run scripts/deployment/deploy/deployCapTableRestructuring.ts --network <NETWORK>
 * Run with USE_FORK=true in .env and --network hardhat to use a forked mainnet network for testing.
 */
async function deployCapTableRestructuring() {
  const keptHolder = readAddress('KEPT_HOLDER');
  const operator = readAddress('OPERATOR');

  const [deployer] = await ethers.getSigners();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const addresses = ADDRESS[chainId];
  if (!addresses) throw new Error(`No addresses configured for chain ${chainId}`);

  const dEuroAddress = addresses.decentralizedEURO;
  const dEURO = await ethers.getContractAt('DecentralizedEURO', dEuroAddress);
  const equity = await ethers.getContractAt('Equity', await dEURO.reserve());

  console.log(`\nDeployer: ${deployer.address}`);
  console.log(`dEURO address: ${dEuroAddress}`);
  console.log(`Equity address: ${await equity.getAddress()}`);
  console.log(`Kept holder: ${keptHolder} (${formatUnits(await equity.balanceOf(keptHolder), 18)} nDEPS)`);
  console.log(`Operator: ${operator}`);

  const factory = await ethers.getContractFactory('CapTableRestructuring');
  const helper = await factory.connect(deployer).deploy(dEuroAddress, keptHolder, operator);
  console.log(`\nDeployment transaction sent: ${helper.deploymentTransaction()?.hash}`);
  await helper.waitForDeployment();
  const helperAddress = await helper.getAddress();
  console.log(`CapTableRestructuring deployed at: ${helperAddress}`);
  console.log(`Shares not owned by the kept holder: ${formatUnits(await helper.remainingShares(), 18)} nDEPS`);

  const minFee = await dEURO.MIN_FEE();
  const minApplicationPeriod = await dEURO.MIN_APPLICATION_PERIOD();
  const network = hre.network.name;
  // Without characters that a shell would interpret between double quotes.
  const message =
    `Cap table restructuring helper: burns the complete nDEPS balance of every address except the kept holder ` +
    `${keptHolder}, without any compensation, by calling Equity.restructureCapTable in batches. Afterwards the kept ` +
    `holder is the only nDEPS holder. For each batch the helper uses its minter right to withdraw dEURO from the ` +
    `reserve and returns the same amount within the same transaction. It mints no dEURO. Only the operator ` +
    `${operator} can run it. Source code: contract ${helperAddress} on the block explorer.`;
  console.log(`\n----------------------------------------\n`);
  console.log('Next steps (not executed by this script):');
  console.log('\n1. Verify the contract:');
  console.log(`npx hardhat verify --network ${network} ${helperAddress} ${dEuroAddress} ${keptHolder} ${operator}`);
  console.log(
    `\n2. Suggest it as a minter (fee: ${formatUnits(minFee, 18)} dEURO, period: ${Number(minApplicationPeriod) / 86400} days):`,
  );
  console.log(`dEURO.approve(${dEuroAddress}, ${minFee})`);
  console.log(`dEURO.suggestMinter(${helperAddress}, ${minApplicationPeriod}, ${minFee}, "${message}")`);
  console.log('or with the existing script, which works for any minter:');
  console.log(
    `BRIDGE_ADDRESS=${helperAddress} DESCRIPTION="${message}" npx hardhat run scripts/deployment/deploy/suggestMinterForBridge.ts --network ${network}`,
  );
  console.log('\n3. Delegate the votes of the kept holder, sent by the kept holder:');
  console.log(`Equity.delegateVoteTo(${helperAddress})`);
}

function readAddress(name: string): string {
  const value = process.env[name];
  if (!value || !ethers.isAddress(value)) throw new Error(`Missing or invalid address in ${name}`);
  return ethers.getAddress(value);
}

deployCapTableRestructuring()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('Deployment error:', error);
    process.exit(1);
  });
