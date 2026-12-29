// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {InconsistentEquity} from "./InconsistentEquity.sol";

/**
 * @title InconsistentDEURO
 * @notice Test contract that deviates from the behaviour of DecentralizedEURO in a selectable way, used to exercise
 * the checks of CapTableRestructuring that cannot fail with the actual contracts.
 */
contract InconsistentDEURO is ERC20 {
    enum Fault {
        None,
        EquityAboveReserve,
        EquityDecrease,
        SupplyIncrease,
        ExcessPayout,
        KeptHolderBurn
    }

    InconsistentEquity public immutable reserve;
    Fault public fault;

    constructor() ERC20("Inconsistent dEURO", "idEURO") {
        reserve = new InconsistentEquity(this);
        _mint(address(reserve), 5000 ether);
        _mint(address(this), 1 ether);
    }

    function setFault(Fault fault_) external {
        fault = fault_;
    }

    function equity() external view returns (uint256) {
        uint256 balance = balanceOf(address(reserve));
        return fault == Fault.EquityAboveReserve ? balance + 5000 ether : balance;
    }

    function coverLoss(address source, uint256 amount) external {
        _transfer(address(reserve), source, amount);
        if (fault == Fault.SupplyIncrease) _mint(address(this), 1);
        if (fault == Fault.ExcessPayout) _transfer(address(this), source, 1);
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        _transfer(msg.sender, to, amount);
        if (fault == Fault.EquityDecrease) _transfer(to, address(this), 1);
        return true;
    }
}
