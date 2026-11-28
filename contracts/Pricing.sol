// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title FairSeat pricing rule (see PRICING.md)
/// @notice Single source of truth for every price computed on-chain.
///         All amounts are integers in BRL centavos.
library Pricing {
    uint256 internal constant BPS = 10_000;
    uint256 internal constant SERVICE_FEE_BPS = 1_000; // 10% of face, paid by primary buyer
    uint256 internal constant ROYALTY_BPS = 500; // 5% of face, from resale price, to organizer
    uint256 internal constant RESALE_FEE_BPS = 500; // 5% of face, from resale price, to FairSeat
    uint256 internal constant FLOOR_BPS = 5_000; // resale price >= 50% of face
    // Resale cap: 110% of face (face + royalty + resale fee); sporting events: 100% of face (Law 14.597/2023).

    error PriceAboveCap(uint256 price, uint256 cap);
    error PriceBelowFloor(uint256 price, uint256 floor);

    /// @return total what the primary buyer pays; @return serviceFee FairSeat's share of it
    function primaryTotal(uint256 face) internal pure returns (uint256 total, uint256 serviceFee) {
        serviceFee = (face * SERVICE_FEE_BPS) / BPS;
        total = face + serviceFee;
    }

    /// @dev The cap is computed as face + royalty + resale fee (each rounded down), not as 1.10 x face,
    ///      so that a seller at the cap gets exactly the face value and never one centavo more.
    ///      For a R$ 100 ticket this is R$ 110.00; for odd centavo amounts it can be 1 centavo lower.
    function resaleBounds(uint256 face, bool sports) internal pure returns (uint256 floor, uint256 cap) {
        floor = (face * FLOOR_BPS) / BPS;
        cap = sports ? face : face + (face * ROYALTY_BPS) / BPS + (face * RESALE_FEE_BPS) / BPS;
    }

    function checkResalePrice(uint256 face, uint256 price, bool sports) internal pure {
        (uint256 floor, uint256 cap) = resaleBounds(face, sports);
        if (price > cap) revert PriceAboveCap(price, cap);
        if (price < floor) revert PriceBelowFloor(price, floor);
    }

    /// @notice Split of a resale price. Invariant: seller + royalty + fee == price.
    function resaleSplit(uint256 face, uint256 price)
        internal
        pure
        returns (uint256 sellerProceeds, uint256 royalty, uint256 resaleFee)
    {
        royalty = (face * ROYALTY_BPS) / BPS;
        resaleFee = (face * RESALE_FEE_BPS) / BPS;
        sellerProceeds = price - royalty - resaleFee; // rounding remainder stays with the seller
    }
}
