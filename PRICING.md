# FairSeat pricing rule (single source of truth)

This is the one pricing rule used by the smart contract (`contracts/Pricing.sol`), the tests,
the web app, the pitch deck and the financial model. If any other document disagrees, this one wins.

## Terms

| Term | Meaning |
|---|---|
| **Face value (F)** | Price printed on the ticket, set by the organizer. Goes to the organizer. |
| **Service fee** | FairSeat fee on a primary sale: 10% of F, paid by the primary buyer on top of F. |
| **Primary buyer total** | What a first-hand buyer pays: F + service fee = 1.10 × F. |
| **Resale price (P)** | What a resale buyer pays, all-in. Nothing is added on top of P. |
| **Resale cap** | Maximum P: 1.10 × F (equal to the primary buyer total). For sporting events: 1.00 × F. |
| **Resale floor** | Minimum P: 0.50 × F. |
| **Organizer royalty** | 5% of F, deducted from P, paid to the organizer. |
| **FairSeat resale fee** | 5% of F, deducted from P, paid to FairSeat. |
| **Seller proceeds** | P − royalty − resale fee = P − 0.10 × F. |

The cap applies to **what the resale buyer pays**, not to what the seller receives.

## One numeric example: a R$ 100 ticket

| Step | Buyer pays | Seller receives | Organizer receives | FairSeat receives |
|---|---|---|---|---|
| Primary sale | R$ 110.00 | – | R$ 100.00 (face value) | R$ 10.00 (service fee) |
| Resale at the cap (P = R$ 110) | R$ 110.00 | R$ 100.00 | R$ 5.00 (royalty) | R$ 5.00 (resale fee) |
| Resale below the cap (P = R$ 80) | R$ 80.00 | R$ 70.00 | R$ 5.00 | R$ 5.00 |
| Listing at R$ 111 | rejected (above cap) | | | |
| Listing at R$ 49.99 | rejected (below floor) | | | |

Invariants, checked by the contract tests for every price between floor and cap:

1. `buyer pays = seller proceeds + royalty + resale fee` (to the centavo).
2. `seller proceeds <= face value`: reselling is never profitable.
3. `resale price <= primary buyer total`: a resold ticket never costs more than a first-hand one.

All amounts are integers in centavos. Royalty and fee are rounded down, and the cap is defined as
`face + royalty + resale fee` (exactly R$ 110.00 for a R$ 100 ticket; for odd centavo amounts it can be one
centavo below 1.10 × F). This guarantees that a seller at the cap receives exactly the face value, never more.
The contract tests found this edge case: computing the cap as `1.10 × F` rounded down let a seller earn one extra
centavo on a R$ 9.99 ticket.

## What each party is promised (customer claims)

- **Fan buying first-hand:** pays exactly 1.10 × F, shown up front.
- **Fan buying on resale:** pays at most 1.10 × F, never more than a first-hand buyer.
- **Fan reselling:** gets back at most the face value; the service fee is not returned because the service was delivered.
- **Organizer:** receives 100% of F on primary sales and 5% of F on every resale.

## Refunds and reversals

- **Event cancelled:** the current holder of each unused ticket is refunded **what that holder paid**
  (1.10 × F for a first-hand buyer, P for a resale buyer). A seller who resold before the cancellation keeps
  their proceeds.
- **Payment reversed before entry (chargeback or failed payment):** a first-hand ticket is invalidated and its
  money leaves the ledger; a resold ticket goes back to the seller and the resale is undone in the ledger.
- **After entry:** no reversal on-chain; the check-in record is used as evidence in the dispute.

## Financial model (PD2 reference event) uses exactly these numbers

Service fee 10% of F; resale fee 5% of F; royalty 5% of F; cap 1.10 × F; floor 0.50 × F.
The earlier Canvas split (7% royalty / 3% fee) is superseded by this rule.
