# FairSeat MVP (INE5458, PD3)

FairSeat sells event tickets as NFTs whose resale rules are fixed in a smart contract. A ticket can only change hands through the built-in market, at or below the cap, and the organizer earns a royalty on every resale. Fans never touch crypto: they sign in, pay with Pix or card through a (simulated) licensed payment provider, and the contract keeps the ledger of who is owed what.

The pricing rule is defined once, in [PRICING.md](PRICING.md), and implemented once, in [`contracts/Pricing.sol`](contracts/Pricing.sol).

| R$ 100 ticket | Buyer pays | Seller gets | Organizer gets | FairSeat gets |
|---|---|---|---|---|
| First-hand sale | R$ 110 | – | R$ 100 face value | R$ 10 service fee |
| Resale at the cap | R$ 110 | R$ 100 | R$ 5 royalty | R$ 5 resale fee |
| Resale at R$ 80 | R$ 80 | R$ 70 | R$ 5 | R$ 5 |
| Listing at R$ 110.01 / R$ 49.99 | rejected | | | |

## What is in the repository

```
contracts/
  Pricing.sol          the pricing rule (cap, floor, split)
  FairSeatEvent.sol    one contract per event: ERC-721 tickets, market, entry, refunds, ledger, reconciliation
  EventRegistry.sol    platform address, payment-oracle key, list of events
test/                  53 contract tests (pricing, resale, cancellation, inconsistent payment state)
scripts/e2e.js         end-to-end check of the four demo flows through the backend
server/                Node.js backend: custodial wallets, mock PSP, payment oracle, reconciliation, door snapshots
public/                web app: fan, organizer, door staff, platform & PSP console
```

## Requirements

- Node.js 20 or newer (tested with Node 22)
- A recent Chrome or Edge (the door scanner uses WebCrypto and, optionally, the camera)

The Solidity compiler comes from the `solc` npm package, so nothing else needs to be downloaded.

## Run it locally (recommended for the demo)

Open two terminals in this folder.

```bash
npm install
npx hardhat compile
npm test                # 53 passing
```

Terminal 1, the blockchain:

```bash
npm run chain           # local Hardhat node on http://127.0.0.1:8545
```

Terminal 2, the backend and web app:

```bash
npm start               # http://localhost:3000
```

On the first start the backend deploys the registry, creates five demo accounts (three fans, the organizer and the door staff), funds their custodial wallets and deploys a demo event: "Ilha Live: Saturday Concert", R$ 140 full price and R$ 70 meia-entrada.

Optional, in a third terminal: `npm run e2e` runs the four flows through the API and prints 19 checks.

To skip straight to the state after the first demo (Alice bought ticket #1 and resold it at the cap to Bruno), run `npm run demo:prep` on a freshly started chain and server.

To start over, stop both terminals and run `npm run chain` and `npm start` again. In the browser, use "Clear this device" on the door scanner page to drop old snapshots.

## Pages

| Page | Who | What it shows |
|---|---|---|
| `/fan.html` | Fans (Alice, Bruno, Carla) | Buy with simulated Pix or card, rotating QR, resale with live split from the contract, blocked direct transfer, refunds and payouts |
| `/organizer.html` | Organizer | Sales, public meia-entrada counter, royalties, ledger vs PSP escrow, close resale, cancel, settle, on-chain activity, create events |
| `/staff.html` | Door staff | Signed snapshot, offline mode, QR validation (paste or camera), duplicate detection, sync to chain |
| `/ops.html` | FairSeat and PSP | Payments, chargebacks, reconciliation with on-chain attestation, simulated PSP error, payouts |

## The four flows the professor asked for

1. **Primary sale.** Fan app, Events, Buy, Continue, "Simulate payment confirmed". The PSP confirms, the payment oracle signs an EIP-712 proof, and the fan's wallet calls `buyPrimary`. The contract checks that the amount paid equals face value plus service fee.
2. **Resale under the cap.** My tickets, "Can't go? Resell this ticket". Type 154.01 for a R$ 140 ticket: the contract's quote shows it is above the cap. List at a valid price, switch to another fan, Resale market, Buy. The confirmation shows the split. "Send to a friend's wallet" shows that direct transfers revert with `TransfersDisabled`.
3. **Ownership verification at entry.** Organizer, "Close resale". Door staff, "Download snapshot", "Go offline". In the fan app, "Copy code" and paste it in the scanner (or point a phone showing the QR at the webcam). Valid code: green with name and CPF ending for the ID check. Same code again: "Already admitted". Code older than 45 s: "Expired". "Back online", "Sync to blockchain" writes the check-ins with `checkInBatch`.
4. **Cancellation or invalidation.** Platform & PSP console, Chargeback on a resale payment: the ticket goes back to the seller. On a first-hand payment: the ticket is invalidated. Organizer, Cancel event: every unused ticket is refunded by Pix for what its holder paid, and the ledger still matches the PSP.

Inconsistent payment state, also in the console: "Simulate PSP error" makes the escrow R$ 10 short; "Reconcile" posts an attestation that shows the mismatch, and settlement (`completeEvent`) reverts with `ReservesMismatch` until the PSP corrects the balance. A purchase confirmed by the PSP for an outdated price is refused by the contract and refunded automatically.

## Contract tests

`npm test` runs 53 tests in four groups:

- **Pricing rule:** the R$ 100 example, cap and floor, sporting events, and the invariants for every centavo between floor and cap: `buyer = seller + royalty + fee`, `seller <= face value`, `resale price <= primary price`. The tests found a rounding edge case (a seller could earn one extra centavo on a R$ 9.99 ticket), now fixed by defining the cap as face + royalty + fee.
- **Resale allowed and disallowed:** at the cap, below it, at the floor, re-resale, meia-entrada; above the cap, below the floor, direct transfer, approvals, non-owner, buying your own listing, same CPF, per-CPF limit, after resale closes, after check-in, sporting event; entry and offline batch sync.
- **Cancellation:** refunds equal to what each holder paid, sellers keep proceeds, double claims, actions after cancellation, used tickets, platform cancellation only when the organizer vanished, payouts bounded by what is owed.
- **Inconsistent payment state:** wrong signer, wrong amount, replayed payment, expired proof, wrong buyer, category or kind, proof for another contract; chargebacks on primary and resale tickets; reconciliation with missing, stale or short attestations; sellers not paid before settlement.

## What is simulated in the MVP

| In the MVP | In production (white paper) |
|---|---|
| Mock PSP with a JSON ledger | Licensed PSP with segregated escrow sub-accounts |
| CPF check-digit validation | KYC provider with CPF lookup and liveness |
| Private keys in the backend database | MPC wallet-as-a-service; FairSeat holds no key share |
| Backend funds each wallet with gas | Relayer with meta-transactions (ERC-2771) |
| Registry owner is the platform wallet | 3-of-5 multisig behind a 30-day timelock |
| Event created from a form | Same, after organizer KYC and bond |

The money in the PSP is always the source of payouts; the contract decides who is owed what and blocks settlement when the two disagree.

## Polygon Amoy (optional)

The same code runs on the Polygon Amoy testnet:

```bash
export RPC_URL=https://rpc-amoy.polygon.technology
export PLATFORM_PRIVATE_KEY=0x...   # funded with test POL from a faucet
export ORACLE_PRIVATE_KEY=0x...     # any new key; it only signs payment proofs
export SEED=1
npm start
```

Each demo account receives 0.05 POL for gas (`FUND_AMOUNT`), so the platform wallet needs about 0.5 POL. Time jumps ("Demo: jump to…") only work on the local chain.

## Authors

Project developed for INE5458 (Blockchain e Criptomoedas), UFSC.

- André Thiago Pfleger
- Eduardo Favacho de Queiroz Filho
- Erik Orsolin de Paula
- Maria Júlia de Melo Honorato
