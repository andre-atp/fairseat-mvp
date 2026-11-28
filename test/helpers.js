const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const BRL = (reais) => BigInt(Math.round(reais * 100)); // reais -> centavos
const id = (s) => ethers.id(s); // identity commitment stand-in (keccak of a label)
const Kind = { Primary: 0, Resale: 1 };
const TicketStatus = { None: 0, Valid: 1, CheckedIn: 2, Invalidated: 3, Refunded: 4 };
const EventStatus = { Scheduled: 0, Cancelled: 1, Completed: 2 };
const Payout = { Refund: 0, Seller: 1, Organizer: 2, Platform: 3 };

let paymentCounter = 0;

async function deployFixture({ sports = false, maxPerIdentity = 4 } = {}) {
  const [platform, oracle, organizer, alice, bob, carol, staff, attacker] = await ethers.getSigners();
  const Registry = await ethers.getContractFactory("EventRegistry");
  const registry = await Registry.deploy(platform.address, oracle.address);
  const now = await time.latest();
  const startsAt = now + 7 * 24 * 3600;
  const resaleClosesAt = startsAt - 2 * 3600;
  const Event = await ethers.getContractFactory("FairSeatEvent", organizer);
  const ev = await Event.deploy(
    await registry.getAddress(),
    "Saturday Concert",
    startsAt,
    resaleClosesAt,
    72 * 3600,
    sports,
    maxPerIdentity,
    ["Full price", "Meia-entrada"],
    [BRL(100), BRL(50)],
    [60, 40],
    [false, true]
  );
  await registry.connect(organizer).register(await ev.getAddress());
  return { registry, ev, platform, oracle, organizer, alice, bob, carol, staff, attacker, startsAt, resaleClosesAt };
}

/** Builds and signs a payment proof as the payment oracle would after a PSP confirmation. */
async function signPayment(ev, signer, { kind, buyer, identity, ref, amount, deadline, paymentId }) {
  const net = await ethers.provider.getNetwork();
  const p = {
    paymentId: paymentId || ethers.id(`psp-${++paymentCounter}`),
    kind,
    buyer,
    identity,
    ref,
    amount,
    deadline: deadline || (await time.latest()) + 3600,
  };
  const domain = { name: "FairSeatEvent", version: "1", chainId: net.chainId, verifyingContract: await ev.getAddress() };
  const types = {
    Payment: [
      { name: "paymentId", type: "bytes32" },
      { name: "kind", type: "uint8" },
      { name: "buyer", type: "address" },
      { name: "identity", type: "bytes32" },
      { name: "ref", type: "uint256" },
      { name: "amount", type: "uint256" },
      { name: "deadline", type: "uint64" },
    ],
  };
  const sig = await signer.signTypedData(domain, types, p);
  return { p, sig };
}

async function buyPrimary(f, buyerSigner, identityLabel, category = 0, overrides = {}) {
  const [total] = await f.ev.primaryPrice(category);
  const { p, sig } = await signPayment(f.ev, f.oracle, {
    kind: Kind.Primary, buyer: buyerSigner.address, identity: id(identityLabel), ref: category, amount: total, ...overrides,
  });
  const tx = await f.ev.connect(buyerSigner).buyPrimary(category, p, sig);
  const rc = await tx.wait();
  const log = rc.logs.map((l) => { try { return f.ev.interface.parseLog(l); } catch { return null; } })
    .find((x) => x && x.name === "TicketMinted");
  return log.args.tokenId;
}

async function buyResale(f, buyerSigner, identityLabel, tokenId, overrides = {}) {
  const price = await f.ev.listingPrice(tokenId);
  const { p, sig } = await signPayment(f.ev, f.oracle, {
    kind: Kind.Resale, buyer: buyerSigner.address, identity: id(identityLabel), ref: tokenId, amount: price, ...overrides,
  });
  return f.ev.connect(buyerSigner).buyListing(tokenId, p, sig);
}

module.exports = { BRL, id, Kind, TicketStatus, EventStatus, Payout, deployFixture, signPayment, buyPrimary, buyResale };
