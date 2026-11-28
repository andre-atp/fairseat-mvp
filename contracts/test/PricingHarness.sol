// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Pricing} from "../Pricing.sol";

/// @dev Test-only wrapper that exposes the Pricing library.
contract PricingHarness {
    function primaryTotal(uint256 face) external pure returns (uint256, uint256) {
        return Pricing.primaryTotal(face);
    }

    function resaleBounds(uint256 face, bool sports) external pure returns (uint256, uint256) {
        return Pricing.resaleBounds(face, sports);
    }

    function checkResalePrice(uint256 face, uint256 price, bool sports) external pure {
        Pricing.checkResalePrice(face, price, sports);
    }

    function resaleSplit(uint256 face, uint256 price) external pure returns (uint256, uint256, uint256) {
        return Pricing.resaleSplit(face, price);
    }
}
