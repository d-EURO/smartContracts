// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {InconsistentDEURO} from "./InconsistentDEURO.sol";

/**
 * @title InconsistentEquity
 * @notice Test contract, the counterpart of InconsistentDEURO.
 */
contract InconsistentEquity is ERC20 {
    InconsistentDEURO public immutable DEURO;

    constructor(InconsistentDEURO dEURO_) ERC20("Inconsistent Equity", "iEQ") {
        DEURO = dEURO_;
    }

    function mint(address target, uint256 amount) external {
        _mint(target, amount);
    }

    function restructureCapTable(address[] calldata helpers, address[] calldata addressesToWipe) external {
        for (uint256 i = 0; i < addressesToWipe.length; i++) {
            _burn(addressesToWipe[i], balanceOf(addressesToWipe[i]));
        }
        if (DEURO.fault() == InconsistentDEURO.Fault.KeptHolderBurn) _burn(helpers[0], 1);
    }
}
