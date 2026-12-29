// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Equity} from "./Equity.sol";
import {IDecentralizedEURO} from "./interface/IDecentralizedEURO.sol";

/**
 * @title Cap Table Restructuring
 * @notice Helper to execute `Equity.restructureCapTable` in batches, for a restructuring after which a single
 * holder owns all nDEPS shares.
 *
 * The Equity contract only allows a restructuring while the equity is below 1_000 dEURO. For the duration of a single
 * transaction, this contract withdraws just enough dEURO from the reserve to meet that condition, burns the shares of
 * the listed holders and returns exactly the withdrawn amount. The reduced equity never outlives the transaction.
 *
 * To do so, this contract needs to be an approved minter of the dEURO, and it needs to command at least 2% of the votes,
 * for example because the kept holder delegated its votes to it. The only minter right it uses is `coverLoss`, and the
 * only place it sends dEURO to is the reserve.
 *
 * @dev No reentrancy guard is needed: only the dEURO and the Equity contract are called, both are immutable, and neither
 * of them calls back into the sender or the recipient of a transfer.
 * @author dEURO Association
 */
contract CapTableRestructuring {
    /**
     * @notice The equity below which `Equity.restructureCapTable` can be called, mirrors the private constant of Equity.
     */
    uint256 public constant MINIMUM_EQUITY = 1000 ether;

    IDecentralizedEURO public immutable DEURO;
    Equity public immutable EQUITY;

    /**
     * @notice The holder whose shares can never be burned by this contract.
     */
    address public immutable KEPT_HOLDER;

    /**
     * @notice The only address that can execute batches and finalize the restructuring.
     */
    address public immutable OPERATOR;

    /**
     * @notice Whether the restructuring has been finalized, after which no further batch can be executed.
     */
    bool public finalized;

    struct Snapshot {
        uint256 equity;
        uint256 supply;
        uint256 ownBalance;
        uint256 keptShares;
        uint256 totalShares;
    }

    event BatchRestructured(uint256 entries, uint256 sharesBurned, uint256 amountWithdrawn);
    event Finalized();

    error ZeroAddress();
    error NotOperator();
    error AlreadyFinalized();
    error KeptHolderInBatch(uint256 index);
    error ZeroAddressInBatch(uint256 index);
    error InsufficientReserve(uint256 amount, uint256 reserveBalance);
    error EquityDecreased(uint256 equityBefore, uint256 equityAfter);
    error SupplyChanged(uint256 supplyBefore, uint256 supplyAfter);
    error BalanceChanged(uint256 balanceBefore, uint256 balanceAfter);
    error KeptHolderChanged(uint256 sharesBefore, uint256 sharesAfter);

    modifier onlyOperator() {
        if (msg.sender != OPERATOR) revert NotOperator();
        _;
    }

    modifier notFinalized() {
        if (finalized) revert AlreadyFinalized();
        _;
    }

    /**
     * @param dEURO_        The DecentralizedEURO contract, whose reserve is the Equity contract to restructure
     * @param keptHolder_   The holder whose shares are kept
     * @param operator_     The address that executes the batches
     */
    constructor(address dEURO_, address keptHolder_, address operator_) {
        if (dEURO_ == address(0) || keptHolder_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        DEURO = IDecentralizedEURO(dEURO_);
        EQUITY = Equity(address(DEURO.reserve()));
        KEPT_HOLDER = keptHolder_;
        OPERATOR = operator_;
    }

    /**
     * @notice Burns all nDEPS shares of the listed addresses.
     * @dev Addresses without shares, including duplicates and addresses of earlier batches, are allowed and have no
     * effect. The amount to withdraw is derived from the equity at the time of execution, so that it is not affected by
     * investments, redemptions or profits that precede this transaction.
     *
     * @param helpers           The addresses that delegate their votes to this contract, in incremental order
     * @param addressesToWipe   The addresses whose shares are burned
     */
    function restructure(
        address[] calldata helpers,
        address[] calldata addressesToWipe
    ) external onlyOperator notFinalized {
        _checkEntries(addressesToWipe);

        Snapshot memory start = _snapshot();
        uint256 amount = start.equity >= MINIMUM_EQUITY ? start.equity - MINIMUM_EQUITY + 1 : 0;

        // The equity never exceeds the reserve balance. If it did, `coverLoss` would mint the missing amount.
        uint256 reserveBalance = DEURO.balanceOf(address(EQUITY));
        if (amount > reserveBalance) revert InsufficientReserve(amount, reserveBalance);

        if (amount > 0) DEURO.coverLoss(address(this), amount);
        EQUITY.restructureCapTable(helpers, addressesToWipe);
        if (amount > 0) DEURO.transfer(address(EQUITY), amount);

        Snapshot memory end = _snapshot();
        if (end.equity < start.equity) revert EquityDecreased(start.equity, end.equity);
        if (end.supply != start.supply) revert SupplyChanged(start.supply, end.supply);
        if (end.ownBalance != start.ownBalance) revert BalanceChanged(start.ownBalance, end.ownBalance);
        if (end.keptShares != start.keptShares) revert KeptHolderChanged(start.keptShares, end.keptShares);

        emit BatchRestructured(addressesToWipe.length, start.totalShares - end.totalShares, amount);
    }

    /**
     * @notice Permanently disables this contract.
     * @dev Does not require the restructuring to be complete. As anyone can invest at any time, such a condition would
     * allow others to prevent the finalization.
     */
    function finalize() external onlyOperator notFinalized {
        finalized = true;
        emit Finalized();
    }

    /**
     * @notice The number of shares that are not owned by the kept holder.
     */
    function remainingShares() public view returns (uint256) {
        return EQUITY.totalSupply() - EQUITY.balanceOf(KEPT_HOLDER);
    }

    /**
     * @notice Whether the kept holder currently owns all shares.
     */
    function isComplete() external view returns (bool) {
        return remainingShares() == 0;
    }

    function _checkEntries(address[] calldata entries) internal view {
        for (uint256 i = 0; i < entries.length; i++) {
            if (entries[i] == KEPT_HOLDER) revert KeptHolderInBatch(i);
            if (entries[i] == address(0)) revert ZeroAddressInBatch(i);
        }
    }

    function _snapshot() internal view returns (Snapshot memory) {
        return
            Snapshot({
                equity: DEURO.equity(),
                supply: DEURO.totalSupply(),
                ownBalance: DEURO.balanceOf(address(this)),
                keptShares: EQUITY.balanceOf(KEPT_HOLDER),
                totalShares: EQUITY.totalSupply()
            });
    }
}
