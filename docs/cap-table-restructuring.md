# Cap table restructuring

Operator runbook for the `CapTableRestructuring` contract and the scripts in `scripts/capTable`.

## Purpose and guarantees

`Equity.restructureCapTable` burns the complete nDEPS balance of listed addresses. It works only while the equity is
below 1,000 dEURO, and only for a caller with at least 2 % of all votes, delegated votes included. The helper contract
makes this function usable without leaving the system in a low-equity state: within one transaction it moves the equity
above that threshold from the reserve to itself, burns one batch of balances and moves the same amount back.

**Effect:** at the end exactly one address, the kept holder, has nDEPS. The balance of every other address is burned,
including those of contracts such as the DEPS wrapper, liquidity pools and bridges. The helper pays out and mints
nothing.

Every batch reverts as a whole unless afterwards

- the equity is not lower than before,
- the dEURO total supply is unchanged,
- the helper's own dEURO balance is unchanged,
- the nDEPS balance of the kept holder is unchanged.

The kept holder and the operator are fixed at deployment. Only the operator can run a batch, a batch that contains the
kept holder reverts, and the helper has no other function that uses its minter right. `finalize()` disables it for good.

## Prerequisites

- Node.js and the dependencies of the repository (`yarn install`), and the contracts compiled (`yarn run compile`).
- An Ethereum RPC endpoint in `RPC_URL`, or `ALCHEMY_API_KEY`. The scripts work with endpoints that limit
  `eth_getLogs` to 10,000 blocks per call.
- The operator account, with ETH for gas. Its key is read from `DEPLOYER_PRIVATE_KEY` or `DEPLOYER_ACCOUNT_SEED`.
- An applicant account with at least 1,000 dEURO for the application fee. It can be the operator.
- Access to the kept holder, which has to send one transaction. It needs at least 2 % of all votes.

Placeholders in this document:

| Placeholder       | Meaning                                                                  |
| ----------------- | ------------------------------------------------------------------------ |
| `<DEURO>`         | `DecentralizedEURO`, `decentralizedEURO` in `exports/address.config.ts`  |
| `<EQUITY>`        | `Equity` (nDEPS), `equity` in `exports/address.config.ts`                |
| `<HELPER>`        | the deployed `CapTableRestructuring` contract                            |
| `<KEPT_HOLDER>`   | the address that keeps its nDEPS                                         |
| `<OPERATOR>`      | the account that runs the batches                                        |
| `<APPLICANT>`     | the account that pays the application fee                                |

The scripts take their values as options or environment variables; each script lists them in its header.

```shell
export RPC_URL=<URL> KEPT_HOLDER=<KEPT_HOLDER> HELPER_ADDRESS=<HELPER>
npx ts-node scripts/capTable/status.ts      # state of the helper
npx ts-node scripts/capTable/votes.ts --all # votes and delegations of all holders
npx ts-node scripts/capTable/holders.ts     # holder list and batches
npx ts-node scripts/capTable/run.ts --file <FILE> # simulate or send the batches
```

## All transactions

| Step | Caller          | Target     | Function         | Arguments                                                                    |
| ---- | --------------- | ---------- | ---------------- | ---------------------------------------------------------------------------- |
| 1    | deployer        | -          | constructor      | `dEURO_ = <DEURO>`, `keptHolder_ = <KEPT_HOLDER>`, `operator_ = <OPERATOR>`  |
| 2a   | `<APPLICANT>`   | `<DEURO>`  | `approve`        | `spender = <DEURO>`, `value = <FEE>`                                         |
| 2b   | `<APPLICANT>`   | `<DEURO>`  | `suggestMinter`  | `_minter = <HELPER>`, `_applicationPeriod = <PERIOD>`, `_applicationFee = <FEE>`, `_message = <MESSAGE>` |
| 4    | `<KEPT_HOLDER>` | `<EQUITY>` | `delegateVoteTo` | `delegate = <HELPER>`                                                        |
| 5    | `<OPERATOR>`    | `<HELPER>` | `restructure`    | `helpers = [<KEPT_HOLDER>]`, `addressesToWipe = <BATCH>`, once per batch     |
| 7    | `<OPERATOR>`    | `<HELPER>` | `finalize`       | none                                                                         |
| 8    | `<KEPT_HOLDER>` | `<EQUITY>` | `delegateVoteTo` | `delegate = <PREVIOUS_DELEGATE>`, the zero address if there was none         |

Steps 3 and 6 only read. Optional during step 3:

| Caller                  | Target     | Function   | Arguments                                                    |
| ----------------------- | ---------- | ---------- | ------------------------------------------------------------ |
| a holder with votes     | `<EQUITY>` | `kamikaze` | `targets = [<ADDRESS>, ...]`, `votesToDestroy = <VOTES>`     |

## 1. Deploy the helper

```shell
KEPT_HOLDER=<KEPT_HOLDER> OPERATOR=<OPERATOR> \
  npx hardhat run scripts/deployment/deploy/deployCapTableRestructuring.ts --network mainnet
```

The script only deploys and prints the next steps. Verify the source code on the block explorer, so that everybody can
check what is applied for. Then compare `DEURO()`, `EQUITY()`, `KEPT_HOLDER()` and `OPERATOR()` with the
intended values: they cannot be changed later. `status.ts` prints the last two.

## 2. Apply as minter

- `<PERIOD>` is in seconds and at least `MIN_APPLICATION_PERIOD`, which is 1,209,600 (14 days) on mainnet. Read it with
  `cast call <DEURO> "MIN_APPLICATION_PERIOD()(uint256)" --rpc-url $RPC_URL` or on the block explorer.
- `<FEE>` is in dEURO with 18 decimals and at least `MIN_FEE`, which is 1,000 dEURO (`1000000000000000000000`). The fee
  goes to the reserve and is not refunded, also not after a denial.
- `<MESSAGE>` is public. Say what the helper does and link its source code.

**An approval is needed first (step 2a).** `suggestMinter` collects the fee with
`_spendAllowance(msg.sender, address(this), fee)`, so the spender is the dEURO contract itself. The automatic allowance
of the token covers the Equity contract and minters, not this case. Without the approval `suggestMinter` reverts with
`ERC20InsufficientAllowance`.

`scripts/deployment/deploy/suggestMinterForBridge.ts` sends both transactions with the minimum period and fee:

```shell
BRIDGE_ADDRESS=<HELPER> DESCRIPTION="<MESSAGE>" \
  npx hardhat run scripts/deployment/deploy/suggestMinterForBridge.ts --network mainnet
```

The helper is a minter when the period is over and nobody has denied it. A registered minter cannot be removed.

## 3. During the application period

- **Denial.** Anybody with 2 % of all votes, delegated votes included, can call `denyMinter` until the period ends. Watch
  the event `MinterDenied(address indexed minter, string message)` of `<DEURO>` with `minter = <HELPER>`, or run
  `status.ts`: `minters(helper)` is 0 after a denial.
- **Anticipate a denial.** `votes.ts --all` prints the votes of every holder, who delegates to whom, the largest share
  that all addresses except the kept holder could pool, and how many of the largest of them are needed for 2 %. The
  share of an address changes all the time, because votes are balance multiplied by holding time. A delegation is
  visible on-chain only once it is made, so the pooled share is the upper limit and not a forecast.
- **Existing delegate of the kept holder.** Until step 4 the current delegate of the kept holder can use its votes, also
  for a denial. The delegation of step 4 can be made at any time after the deployment.
- **`kamikaze`.** `Equity.kamikaze(targets, votesToDestroy)` destroys votes of the targets and costs the caller the same
  number of its own votes. It can lower the share of the targets below 2 %, but it also costs the caller: calculate
  both before, and keep the kept holder above 2 %. Balances do not change, and every balance earns new votes from the
  next second on, so that one call does not last for a whole application period; check the shares again regularly.
  Delegated votes cannot be used for it; every holder has to call it itself.
- **After a denial.** The same helper can be suggested again with a new period and a new fee (repeat step 2). A new
  deployment is not needed.

## 4. Delegate the votes of the kept holder

An address has exactly one delegate. `delegateVoteTo(<HELPER>)` **replaces** the existing delegate of the kept holder.
Note the current one before; `status.ts` prints it, and so does

```shell
cast call <EQUITY> "delegates(address)(address)" <KEPT_HOLDER> --rpc-url $RPC_URL
```

The kept holder can still use its votes itself. The previous delegate can no longer use them, and neither can addresses
further along its chain.

An address that delegates to itself has the same votes as one without a delegate, and nobody else can use them.

Check the qualification of the helper. The call returns nothing on success and reverts with `NotQualified` when the
votes do not suffice. When the kept holder does not delegate to the helper, it reverts without a reason, or runs out of
gas if the delegation is circular, for example to the kept holder itself. `restructure` fails in the same way:

```shell
cast call <EQUITY> "checkQualified(address,address[])" <HELPER> "[<KEPT_HOLDER>]" --rpc-url $RPC_URL
```

## 5. Run the batches

Start when `status.ts` prints `Minter: yes` and `Qualified: yes`. Before the period is over, `restructure` reverts with
`NotMinter` of the dEURO contract. Only while the equity is already below 1,000 dEURO does the contract need no minter
right, because it then withdraws nothing; `run.ts` requires the right in any case.

1. Build the list: `npx ts-node scripts/capTable/holders.ts`. It derives the holders from all `Transfer` events, compares
   every balance with `balanceOf` and stops when the balances do not add up to the total supply. The largest balances
   come first. The result is written to `cache/capTable`, which is not under version control. A first run scans the
   whole history and takes several minutes on a public endpoint; later runs continue from the stored progress.
2. Simulate: `npx ts-node scripts/capTable/run.ts --file <FILE>`. It drops addresses without a balance and prints the gas
   of every batch.
3. Send: the same command with `--send`. It sends one batch after the other, waits for each and stops at the first
   error. After a stop, run it again: finished entries are dropped.
4. Repeat from 1 until nothing is left. Shares may have moved in the meantime.

Private transaction submission is recommended, so that a batch is not visible before it is included: pass an endpoint
that offers it with `--submit-rpc <URL>` or `SUBMIT_RPC_URL`.

### Batch size and gas

One transaction may use at most 16,777,216 gas (EIP-7825). This is the limit for the size of a batch, whatever the block
gas limit is.

**Measured gas per batch:** on a fork of mainnet at block 26,736,872, with 1,100 holders besides the kept holder:

| Batches | Entries       | Estimated gas per batch         | Gas used per batch              | Total gas used |
| ------- | ------------- | ------------------------------- | ------------------------------- | -------------- |
| 1       | 1,100         | 14,440,691 (86 % of the limit)  | 11,386,995                      | 11,386,995     |
| 3       | 400, 400, 300 | 5,311,424, 5,311,398, 4,011,244 | 4,196,680, 4,196,660, 3,169,378 | 11,562,718     |

Mainnet nodes estimated 14,462,011 gas for the same 1,100 entries.

The gas limit matters and not the gas used, because refunds are granted only at the end of the transaction. The default
size is the constant `DEFAULT_BATCH_SIZE` in `scripts/capTable/holders.ts`: 1,100 entries, whose estimate stays within
90 % of the limit. A complete list in one transaction leaves no interval between batches in which shares could move.
Therefore `run.ts` does not split a list slightly above the default size if its estimate stays within the same 90 %, even
though `holders.ts` reports two batches. `run.ts` estimates the gas of each batch before sending and refuses one above
the limit. Use `--batch-size` for smaller batches.

### Fork test

`test/fork/CapTableRestructuringForkTests.ts` runs the whole procedure with the current holder list on a fork of mainnet
and measures the gas. It is not part of `npm test` and is skipped unless `FORK_TEST=true` is set:

```shell
FORK_TEST=true RPC_URL=<URL> KEPT_HOLDER=<KEPT_HOLDER> \
  npx hardhat test test/fork/CapTableRestructuringForkTests.ts
```

`RPC_URL` has to answer `eth_getLogs` for 10,000 blocks per call. Optional: `FORK_RPC_URL`, another endpoint for the state
of the fork, which has to serve the state of the chosen block; `BLOCK`, by default a recent one. The test needs about
8 GB of memory. The first run takes 10 to 15 minutes on public endpoints, later runs continue from the stored scan.

## 6. Verify completeness

The restructuring is complete when both hold:

- `isComplete()` of `<HELPER>` returns `true` and `remainingShares()` returns 0; `status.ts` prints both.
- `Equity.totalSupply() == Equity.balanceOf(<KEPT_HOLDER>)`.

```shell
cast call <EQUITY> "totalSupply()(uint256)" --rpc-url $RPC_URL
cast call <EQUITY> "balanceOf(address)(uint256)" <KEPT_HOLDER> --rpc-url $RPC_URL
```

Check at a finalized block, and right before `finalize()` again.

## 7. Finalize

The operator calls `finalize()`. From then on `restructure` always reverts. This cannot be undone; the helper stays
registered as a minter, but has no function left that uses the right. Afterwards `finalized()` returns `true`.

## 8. Afterwards

- The kept holder restores its delegation with `delegateVoteTo(<PREVIOUS_DELEGATE>)`, or with the zero address if it had
  none.
- Contracts that held nDEPS for others have no nDEPS any more, while their own tokens still exist. This applies to the
  DEPS wrapper: nDEPS that anybody wraps later can be withdrawn by every holder of existing DEPS. Consider this before
  nDEPS are wrapped again.

## Behaviour under concurrent activity

| Activity                                                 | Effect                                                                                                                      | Response                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Shares move to a new address before or between batches   | The new address is not in the list and keeps them for now.                                                                  | Build a new list, run another batch.           |
| Shares move in the same block, just before a batch       | The old entry burns 0, the rest of the batch works.                                                                         | Build a new list, run another batch.           |
| Shares are sent to the kept holder                       | They count as its balance and stay there.                                                                                   | None.                                          |
| dEURO is sent to the reserve                             | Harmless: the helper computes the amount from the state at execution. The equity grows.                                     | None.                                          |
| dEURO is sent to the helper                              | Harmless: the checks compare with the balance before the batch. The amount stays there: the helper has no function to move it. | None.                                          |
| Somebody invests in the same block                       | Harmless: the equity is below 1,000 dEURO only within the transaction of the batch. New shares appear in the next list.      | Build a new list, run another batch.           |
| Somebody redeems in the same block                       | Harmless: the amount is computed at execution, and the redeemed shares are gone.                                            | None.                                          |
| The application is denied                                | The helper does not become a minter; the fee is lost.                                                                       | Suggest it again; anticipate with `votes.ts`.  |
| The kept holder falls below 2 % of the votes (`kamikaze`) | The batch reverts without any effect.                                                                                       | Repeat when `status.ts` prints `Qualified: yes`. |
| An entry is stale or listed twice                        | It burns 0 and does not make the batch fail.                                                                                | None.                                          |
| Somebody invests after completion                        | The new shares are regular shares; `isComplete()` returns `false` again.                                                    | None: `finalize()` does not depend on it.      |
