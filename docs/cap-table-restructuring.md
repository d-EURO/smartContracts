# Cap table restructuring

Operator runbook for the `CapTableRestructuring` contract and the scripts in `scripts/capTable`.

## Purpose and guarantees

`Equity.restructureCapTable` burns the complete nDEPS balance of listed addresses. It works only while the equity is
below 1,000 dEURO, and only for a caller with at least 2 % of all votes, delegated votes included. The helper contract
makes this function usable without lowering the equity beyond a transaction: within one transaction it moves the equity
above that threshold from the reserve to itself, burns one batch of balances and moves the same amount back. If the
equity was already below 1,000 dEURO before, it stays there; see [Equity below 1,000 dEURO](#equity-below-1000-deuro).

**Effect:** at the end exactly one address, the kept holder, has nDEPS. The balance of every other address is burned,
including those of contracts such as the DEPS wrapper, liquidity pools and bridges. The helper pays out and mints
nothing:

- Holders whose balance is burned receive nothing from the helper.
- The claim on the equity, which all holders shared before, belongs to the kept holder alone afterwards.
- Whoever invests before `finalize()` can have the new shares burned by a further batch. The invested dEURO stay in the
  reserve and are not refunded.

Every batch reverts as a whole unless afterwards

- the equity is not lower than before,
- the dEURO total supply is unchanged,
- the helper's own dEURO balance is unchanged,
- the nDEPS balance of the kept holder is unchanged.

The kept holder and the operator are fixed at deployment. Only the operator can run a batch, a batch that contains the
kept holder reverts, and the helper has no other function that uses its minter right. `finalize()` disables it for good.

## Prerequisites

- Node.js and the dependencies of the repository (`yarn install`), and the contracts compiled (`yarn run compile`).
- For the scripts in `scripts/capTable`: an Ethereum RPC endpoint in `RPC_URL`, or `ALCHEMY_API_KEY`. They work with
  endpoints that limit `eth_getLogs` to 10,000 blocks per call.
- For steps 1 and 2: `ALCHEMY_API_KEY`. `--network mainnet` uses only this key (`hardhat.config.ts`) and ignores
  `RPC_URL`.
- The operator account, with ETH for gas.
- The key of the signing account in `DEPLOYER_PRIVATE_KEY`, or its seed in `DEPLOYER_ACCOUNT_SEED`, which is used only
  without the former. The commands of steps 1 and 2 and `run.ts --send` all read the same variables. If the deployer or
  the applicant is not the operator, set the key of that account for its step, and the key of the operator for
  `run.ts --send`, which refuses any other.
- An applicant account with at least 1,000 dEURO for the application fee. It can be the operator.
- Access to the kept holder, which sends the transactions of steps 4 and 8 and has to be able to react until `finalize()`
  (see [below](#if-somebody-else-gets-the-operator-key)). It needs at least 2 % of all votes.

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

Steps 3 and 6 only read. Optional:

| Step | Caller              | Target     | Function   | Arguments                                                                                                     |
| ---- | ------------------- | ---------- | ---------- | ------------------------------------------------------------------------------------------------------------- |
| 3    | a holder with votes | `<EQUITY>` | `kamikaze` | `targets = [<ADDRESS>, ...]`, `votesToDestroy = <VOTES>`, at most the current votes of the targets together   |
| 3    | a holder with 2 % of the votes | `<DEURO>` | `denyMinter` | `_minter = <HELPER>`, `_helpers = [<ADDRESS>, ...]`, `_message = <TEXT>`, only if somebody else registered the helper with an unacceptable period; then step 2 again |
| 5    | a holder with 2 % of the votes | the position | `deny` | `helpers = [<ADDRESS>, ...]`, `message = <TEXT>`, only for a new position with DEPS or nDEPS as collateral, in its initial period |
| 5    | anybody             | `<DEURO>`  | `transfer` | `to = <EQUITY>`, `value = <AMOUNT>`, only if the equity is below 1,000 dEURO                                  |

In `denyMinter` and `deny`, `_helpers` and `helpers` are the addresses that delegate to the caller and whose votes are
needed for the 2 %, in ascending order. The list stays empty (`[]`) if the caller has 2 % of the votes itself.

## 1. Deploy the helper

This command needs `ALCHEMY_API_KEY`; `RPC_URL` has no effect on it.

```shell
KEPT_HOLDER=<KEPT_HOLDER> OPERATOR=<OPERATOR> \
  npx hardhat run scripts/deployment/deploy/deployCapTableRestructuring.ts --network mainnet
```

The script only deploys and prints the next steps. Verify the source code on the block explorer, so that everybody can
check what is applied for. Then compare `DEURO()`, `EQUITY()`, `KEPT_HOLDER()` and `OPERATOR()` with the
intended values: they cannot be changed later. `status.ts` prints the last two.

## 2. Apply as minter

Check the [contracts that depend on the burned shares](#contracts-that-depend-on-the-burned-shares) before the fee is
paid.

Also run `status.ts` right before: `minters(helper)` has to be 0. `suggestMinter` is open to everybody, so once the
helper is deployed, somebody else can register it first, with any period from the minimum up to one that never ends in
practice. An own application then reverts with `AlreadyRegistered` and costs no fee. How to go on is described in
[step 3](#3-during-the-application-period).

- `<PERIOD>` is in seconds and at least `MIN_APPLICATION_PERIOD`, which is 1,209,600 (14 days) on mainnet. Read it with
  `cast call <DEURO> "MIN_APPLICATION_PERIOD()(uint256)" --rpc-url $RPC_URL` or on the block explorer.
- `<FEE>` is in dEURO with 18 decimals and at least `MIN_FEE`, which is 1,000 dEURO (`1000000000000000000000`). The fee
  goes to the reserve and is not refunded, also not after a denial.
- `<MESSAGE>` is public. Say what the helper does, including that it burns the nDEPS balance of every address except the
  kept holder, and where its source code is. The deployment script prints such a message.

**An approval is needed first (step 2a).** `suggestMinter` collects the fee with
`_spendAllowance(msg.sender, address(this), fee)`, so the spender is the dEURO contract itself. The automatic allowance
of the token covers the Equity contract and minters, not this case. Without the approval `suggestMinter` reverts with
`ERC20InsufficientAllowance`.

`scripts/deployment/deploy/suggestMinterForBridge.ts` sends both transactions with the minimum period and fee. Like step
1 it needs `ALCHEMY_API_KEY`:

```shell
BRIDGE_ADDRESS=<HELPER> DESCRIPTION="<MESSAGE>" \
  npx hardhat run scripts/deployment/deploy/suggestMinterForBridge.ts --network mainnet
```

The helper is a minter when the period is over and nobody has denied it. A registered minter cannot be removed.

## 3. During the application period

- **Registered by somebody else.** The event `MinterApplied(minter, applicationPeriod, applicationFee, message)` of
  `<DEURO>` with `minter = <HELPER>` shows every application, and `status.ts` the time from which the helper is a minter.
  - If that time is acceptable, nothing has to be done: the application is as valid as an own one, and no second fee is
    needed. Only the message in the event is that of the other account.
  - Otherwise a holder with 2 % of the votes, for example the kept holder, calls
    `denyMinter(<HELPER>, <HELPERS>, <TEXT>)` on `<DEURO>` before the period ends; then repeat step 2. The delegation of
    step 4 does not prevent the kept holder from doing so.
  - Alternatively deploy a new helper and suggest that one. This needs no denial, but the new helper can be registered by
    somebody else in the same way. Call `finalize()` on the old one, so that it can never be used.
  - The denial and the new application are separate transactions. As soon as the denial is included, anybody can again be
    first, for at least the minimum fee each time. Private submission hides a transaction only until it is included, so it
    helps only if both are included in the same block, one right after the other; `<DEURO>` does not ensure this. A
    contract account that can bundle calls leaves no gap: `<DEURO>` checks only the caller, so an account that has the
    votes, itself or by delegation, and the fee can send `approve`, `denyMinter` and `suggestMinter` in one transaction.
- **Denial.** Anybody with 2 % of all votes, delegated votes included, can call `denyMinter` until the period ends, that
  is up to and including the second from which the helper is a minter. Watch the event
  `MinterDenied(address indexed minter, string message)` of `<DEURO>` with `minter = <HELPER>`, or run `status.ts`:
  `minters(helper)` is 0 after a denial.
- **Anticipate a denial.** `votes.ts --all` prints the votes of every holder, who delegates to whom, the largest share
  that all addresses except the kept holder could pool, and how many of the largest of them are needed for 2 %. The
  share of an address changes all the time, because votes are balance multiplied by holding time. A delegation is
  visible on-chain only once it is made, so the pooled share is the upper limit and not a forecast. With `--helper` or
  `HELPER_ADDRESS` the helper is listed separately: after step 4 it reaches 2 %, but it has no function to deny a minter.
- **Existing delegate of the kept holder.** Until step 4 the current delegate of the kept holder can use its votes, also
  for a denial. The delegation of step 4 can be made at any time after the deployment.
- **`kamikaze`.** `Equity.kamikaze(targets, votesToDestroy)` destroys votes of the targets at the cost of the caller's own
  votes. The caller always loses the full `votesToDestroy`, or all its votes if it has fewer, also when the targets have
  fewer votes in total; only if the targets have no votes at all, the call reverts. `votesToDestroy` must therefore not
  exceed the current votes of the targets together (`Equity.votes`): the excess destroys nothing at the targets, and too
  high a value can remove all votes of the caller.
  The call can lower the share of the targets below 2 %. Calculate the shares of both sides before, and keep the kept
  holder above 2 %. Balances do not change, and every balance earns new votes from the next second on, so that one call
  does not last for a whole application period; check the shares again regularly. Delegated votes cannot be used for it;
  every holder has to call it itself.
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

### Equity below 1,000 dEURO

`status.ts` prints the equity. If it is below 1,000 dEURO before a batch, the batch works but leaves it there. This state
is open to others, before and after the batch:

- `Equity` issues a flat 10,000,000 nDEPS to the next investor whose dEURO bring the equity to at least 1,000 dEURO,
  whatever the amount and the number of existing shares. After a complete restructuring this can be a large part of all
  shares.
- Anybody with 2 % of the votes can call `Equity.restructureCapTable` directly. The checks of the helper do not apply to
  such a call, so it can also burn the balance of the kept holder.

Bring the equity to at least 1,000 dEURO first, with a plain `transfer` of dEURO to `<EQUITY>`. It mints no shares; only
`invest` and `investFor` do. The transfer is a donation to the reserve and cannot be reclaimed. The smallest amount is
1,000 dEURO plus the minter reserve minus the reserve balance; `status.ts` prints both. The printed equity alone is not
enough for the calculation, because it is 0 whenever the reserve balance is below the minter reserve.

### Contracts that depend on the burned shares

Check this before the application and again before the first batch. After the batches the DEPS wrapper has no nDEPS, so
that DEPS, also DEPS bridged to other networks, can no longer be unwrapped or sold back.

- **Positions with DEPS or nDEPS as collateral.** Their debt is no longer covered. When such a position is liquidated or
  sold after its expiration, the reserve pays the shortfall (`coverLoss`), and the equity falls. Until it is closed,
  expired or challenged, dEURO can also still be minted against DEPS without backing, by its owner or through a clone.
  Find the positions with the event `PositionOpened(owner, position, original, collateral)` of every minting hub,
  `mintingHubGateway` and `mintingHub` in `exports/address.config.ts`. Start only when each of them has no debt
  (`getDebt()`) and is closed (`isClosed()`) or expired (`expiration()`), with the exception below.

  Anybody can open a new position at any time, so check again shortly before the first batch. A holder with 2 % of the
  votes can deny a new position of `mintingHub` with `deny(helpers, message)` on the position itself, before its `start()`.
  This initial period is at least 3 days, nothing can be minted in it, and the message must not be empty. A denied
  position is closed and cannot be cloned. A clone has the `start()` of its original and cannot be denied itself. The
  source of the older `mintingHubGateway` is not part of this repository: check its positions on the block explorer.

  After the initial period a position can no longer be denied, and its expiration can be far away. If one is open anyway,
  a risk for the reserve remains until it expires. In `mintingHub` the original and all its clones together can owe at
  most the `limit()` of the original at any time, plus interest. This is no limit for the total loss: when the reserve has
  covered a debt after a challenge, the same amount can be minted again through another clone. Anybody who has the
  collateral can challenge a position, which blocks minting in it and cloning it while the challenge is open, but not
  minting in other clones. Start the batches only if this risk is acceptable; otherwise wait for the expiration.
- **Liquidity pools with nDEPS or DEPS.** The nDEPS balance of a pool is burned, and DEPS in a pool lose their backing,
  while holders of DEPS can still sell them to the pool for the other token. The liquidity providers bear this loss
  unless they withdraw before. Look for pools among the holders of nDEPS (`holders.ts`) and of `DEPSwrapper` (block
  explorer).
- **Other contracts among the holders**, such as bridges, vaults and lending markets: find out for each what it does when
  its nDEPS or DEPS are gone or without value.

### Procedure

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

Call `finalize()` before any new distribution of shares, whether by transfer from the kept holder or by investment. Until
then a further batch can burn the shares of every new holder.

## 8. Afterwards

- The kept holder restores its delegation with `delegateVoteTo(<PREVIOUS_DELEGATE>)`, or with the zero address if it had
  none.
- Contracts that held nDEPS for others have no nDEPS any more, while their own tokens still exist. This applies to the
  DEPS wrapper: nDEPS that anybody wraps later can be withdrawn by every holder of existing DEPS. Consider this before
  nDEPS are wrapped again.

## If somebody else gets the operator key

The operator is fixed at deployment and cannot be replaced. Between the approval and `finalize()`, whoever has the key

- can burn the shares of everybody except the kept holder, later investors included, and can leave out addresses, for
  example their own, whose part of all shares grows thereby;
- can call `finalize()` early, which is possible even before the approval. Burned shares do not come back, and a
  continuation needs a new deployment, fee and application period;
- cannot take or mint dEURO with the helper, and cannot burn the shares of the kept holder with it.

Response:

1. The kept holder delegates away from the helper with `delegateVoteTo`, best to the zero address: a delegate whose own
   chain leads to the helper would still count. This stops the batches at once, because `Equity.checkQualified` counts
   only the votes of the helper itself and of addresses that delegate to it. It does **not** stop them if other addresses
   with 2 % of the votes together delegate to the helper, or if the helper itself holds nDEPS with that many votes.
   Whoever has the key can arrange both with enough shares of their own. Check it with `votes.ts --all` and `HELPER_ADDRESS`.
2. If the operator still has the key too, it calls `finalize()`. This stops the helper for good, whoever delegates to it.

If the equity is below 1,000 dEURO, the helper needs no minter right, so batches are possible as soon as it has the votes,
also before the approval or after a denial. Delegating away stops these as well. It does not stop direct calls of
`Equity.restructureCapTable`, which anybody with 2 % of the votes can make in this state; for this, bring the equity to
at least 1,000 dEURO as described in step 5.

## Behaviour under concurrent activity

| Activity                                                 | Effect                                                                                                                      | Response                                       |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Shares move to a new address before or between batches   | The new address is not in the list and keeps them for now.                                                                  | Build a new list, run another batch.           |
| Shares move in the same block, just before a batch       | The old entry burns 0, the rest of the batch works.                                                                         | Build a new list, run another batch.           |
| Shares are sent to the kept holder                       | They count as its balance and stay there.                                                                                   | None.                                          |
| dEURO is sent to the reserve                             | Harmless: the helper computes the amount from the state at execution. The equity grows.                                     | None.                                          |
| dEURO is sent to the helper                              | Harmless: the checks compare with the balance before the batch. The helper has no function to move the amount. As soon as it is a minter, dEURO gives all other approved minters and their positions an automatic allowance on its balance, so one whose code provides for it could move the amount. | Send none; it cannot be reclaimed through the helper. |
| Somebody invests in the same block                       | Harmless if the equity was at least 1,000 dEURO before: it is lower only within the transaction of the batch. If it was already below, the investor can get the flat 10,000,000 nDEPS. New shares appear in the next list. | Bring the equity to at least 1,000 dEURO first (step 5). Build a new list, run another batch. |
| Somebody redeems in the same block                       | Harmless for the batch: the amount is computed at execution, and the redeemed shares are gone. A very large redemption can bring the equity below 1,000 dEURO, and the batch then leaves it there. | Check the equity with `status.ts`; if it is too low, see [Equity below 1,000 dEURO](#equity-below-1000-deuro). |
| Somebody else suggests the helper as a minter first      | An own application reverts with `AlreadyRegistered`. The registration is valid, but its period can be very long.             | None if the period is acceptable. Otherwise `denyMinter` and suggest it again, or deploy a new helper (step 3). |
| The application is denied                                | The helper does not become a minter; the fee is lost.                                                                       | Suggest it again; anticipate with `votes.ts`.  |
| The kept holder falls below 2 % of the votes (`kamikaze`) | The batch reverts without any effect.                                                                                       | Repeat when `status.ts` prints `Qualified: yes`. |
| An entry is stale or listed twice                        | It burns 0 and does not make the batch fail.                                                                                | None.                                          |
| Somebody invests after completion                        | `isComplete()` returns `false` again. Until `finalize()` a further batch can burn the new shares without a refund.          | `finalize()` soon; it does not depend on `isComplete()`. |
