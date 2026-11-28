const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { BRL, id, Kind, TicketStatus, EventStatus, Payout, deployFixture, signPayment, buyPrimary, buyResale } = require("./helpers");

describe("Inconsistent payment state", function () {
  let f;
  beforeEach(async () => {
    f = await deployFixture();
  });

  describe("payment proofs that do not match the purchase are rejected", () => {
    const primary = async (overrides, signer) => {
      const { p, sig } = await signPayment(f.ev, signer || f.oracle, {
        kind: Kind.Primary, buyer: f.alice.address, identity: id("alice-cpf"), ref: 0, amount: BRL(110), ...overrides,
      });
      return f.ev.connect(f.alice).buyPrimary(0, p, sig);
    };

    it("proof not signed by the payment oracle", async () => {
      await expect(primary({}, f.attacker)).to.be.revertedWithCustomError(f.ev, "InvalidPaymentSignature");
    });

    it("PSP confirmed less than the price (R$ 100 paid for a R$ 110 ticket)", async () => {
      await expect(primary({ amount: BRL(100) }))
        .to.be.revertedWithCustomError(f.ev, "PaymentAmountMismatch").withArgs(BRL(110), BRL(100));
    });

    it("same PSP payment used twice (replay)", async () => {
      const paymentId = ethers.id("psp-replay");
      await primary({ paymentId });
      await expect(primary({ paymentId })).to.be.revertedWithCustomError(f.ev, "PaymentAlreadyUsed");
    });

    it("expired confirmation", async () => {
      await expect(primary({ deadline: (await time.latest()) - 1 })).to.be.revertedWithCustomError(f.ev, "PaymentExpired");
    });

    it("proof issued for another buyer, another category or another kind", async () => {
      await expect(primary({ buyer: f.bob.address })).to.be.revertedWithCustomError(f.ev, "PaymentMismatch").withArgs("buyer");
      await expect(primary({ ref: 1, amount: BRL(55) })).to.be.revertedWithCustomError(f.ev, "PaymentMismatch").withArgs("ref");
      await expect(primary({ kind: Kind.Resale })).to.be.revertedWithCustomError(f.ev, "PaymentMismatch").withArgs("kind");
    });

    it("resale proof for a different price than the listing", async () => {
      const t = await buyPrimary(f, f.alice, "alice-cpf");
      await f.ev.connect(f.alice).list(t, BRL(110));
      await expect(buyResale(f, f.bob, "bob-cpf", t, { amount: BRL(80) }))
        .to.be.revertedWithCustomError(f.ev, "PaymentAmountMismatch").withArgs(BRL(110), BRL(80));
    });

    it("proof signed for another event contract", async () => {
      const g = await deployFixture();
      const { p, sig } = await signPayment(g.ev, g.oracle, {
        kind: Kind.Primary, buyer: f.alice.address, identity: id("alice-cpf"), ref: 0, amount: BRL(110),
      });
      await expect(f.ev.connect(f.alice).buyPrimary(0, p, sig)).to.be.revertedWithCustomError(f.ev, "InvalidPaymentSignature");
    });
  });

  describe("payments reversed after the ticket was issued (chargebacks)", () => {
    it("primary payment reversed: ticket invalidated, ledger cleared, seat back on sale", async () => {
      const t = await buyPrimary(f, f.alice, "alice-cpf");
      await expect(f.ev.connect(f.platform).reversePayment(t, "chargeback"))
        .to.emit(f.ev, "PaymentReversed").withArgs(t, (x) => true, "chargeback", false);
      expect((await f.ev.getTicket(t)).status).to.equal(TicketStatus.Invalidated);
      expect(await f.ev.faceHeld()).to.equal(0);
      expect(await f.ev.platformFeesHeld()).to.equal(0);
      expect((await f.ev.getCategory(0)).sold).to.equal(0);
      await expect(f.ev.connect(f.alice).list(t, BRL(100))).to.be.revertedWithCustomError(f.ev, "WrongTicketStatus");
      await expect(f.ev.connect(f.organizer).checkIn(t)).to.be.revertedWithCustomError(f.ev, "WrongTicketStatus");
    });

    it("resale payment reversed: ticket returns to the seller and the resale leaves the ledger", async () => {
      const t = await buyPrimary(f, f.alice, "alice-cpf");
      await f.ev.connect(f.alice).list(t, BRL(110));
      await buyResale(f, f.bob, "bob-cpf", t);
      await expect(f.ev.connect(f.platform).reversePayment(t, "chargeback"))
        .to.emit(f.ev, "PaymentReversed").withArgs(t, (x) => true, "chargeback", true);
      expect(await f.ev.ownerOf(t)).to.equal(f.alice.address);
      expect(await f.ev.sellerOwed(f.alice.address)).to.equal(0);
      expect(await f.ev.royaltiesHeld()).to.equal(0);
      expect(await f.ev.platformFeesHeld()).to.equal(BRL(10)); // only Alice's original service fee
      expect((await f.ev.getTicket(t)).holderPaid).to.equal(BRL(110));
      expect((await f.ev.getTicket(t)).status).to.equal(TicketStatus.Valid);
    });

    it("no reversal after entry, no double reversal, and only the platform can reverse", async () => {
      const t = await buyPrimary(f, f.alice, "alice-cpf");
      await expect(f.ev.connect(f.attacker).reversePayment(t, "x")).to.be.revertedWithCustomError(f.ev, "NotPlatform");
      const t2 = await buyPrimary(f, f.bob, "bob-cpf");
      await f.ev.connect(f.organizer).checkIn(t2);
      await expect(f.ev.connect(f.platform).reversePayment(t2, "chargeback"))
        .to.be.revertedWithCustomError(f.ev, "WrongTicketStatus").withArgs(TicketStatus.CheckedIn);
      await f.ev.connect(f.alice).list(t, BRL(100));
      await buyResale(f, f.carol, "carol-cpf", t);
      await f.ev.connect(f.platform).reversePayment(t, "chargeback");
      await expect(f.ev.connect(f.platform).reversePayment(t, "chargeback")).to.be.revertedWithCustomError(f.ev, "NotReversible");
    });
  });

  describe("PSP balance and ledger disagree (reconciliation)", () => {
    let t;
    beforeEach(async () => {
      t = await buyPrimary(f, f.alice, "alice-cpf");
      await f.ev.connect(f.alice).list(t, BRL(110));
      await buyResale(f, f.bob, "bob-cpf", t);
      // Ledger now requires: face 100 + royalty 5 + fees 15 + seller proceeds 100 = R$ 220
      expect(await f.ev.requiredReserves()).to.equal(BRL(220));
      await time.increaseTo(f.startsAt + 72 * 3600 + 1);
    });

    it("settlement is blocked without a fresh attestation", async () => {
      await expect(f.ev.connect(f.organizer).completeEvent()).to.be.revertedWithCustomError(f.ev, "AttestationMissingOrStale");
    });

    it("settlement is blocked when the PSP holds less than the ledger requires", async () => {
      await f.ev.connect(f.platform).attestReserves(BRL(210), ethers.id("statement-1"));
      expect(await f.ev.reservesConsistent()).to.equal(false);
      await expect(f.ev.connect(f.organizer).completeEvent())
        .to.be.revertedWithCustomError(f.ev, "ReservesMismatch").withArgs(BRL(210), BRL(220));
      expect(await f.ev.status()).to.equal(EventStatus.Scheduled);
    });

    it("settlement completes once the PSP balance matches; payouts follow the ledger", async () => {
      await f.ev.connect(f.platform).attestReserves(BRL(220), ethers.id("statement-2"));
      await expect(f.ev.connect(f.organizer).completeEvent()).to.emit(f.ev, "EventCompleted").withArgs(BRL(105), BRL(15));
      await f.ev.connect(f.platform).recordPayout(Payout.Organizer, f.organizer.address, BRL(105), ethers.ZeroHash);
      await f.ev.connect(f.platform).recordPayout(Payout.Seller, f.alice.address, BRL(100), ethers.ZeroHash);
      await f.ev.connect(f.platform).recordPayout(Payout.Platform, f.platform.address, BRL(15), ethers.ZeroHash);
      expect(await f.ev.requiredReserves()).to.equal(0);
    });

    it("a stale attestation (older than 24 h) is not accepted", async () => {
      await f.ev.connect(f.platform).attestReserves(BRL(220), ethers.id("statement-3"));
      await time.increase(24 * 3600 + 1);
      await expect(f.ev.connect(f.organizer).completeEvent()).to.be.revertedWithCustomError(f.ev, "AttestationMissingOrStale");
    });

    it("sellers are not paid before the event is settled (protects against chargebacks)", async () => {
      const g = await deployFixture();
      const x = await buyPrimary(g, g.alice, "alice-cpf");
      await g.ev.connect(g.alice).list(x, BRL(110));
      await buyResale(g, g.bob, "bob-cpf", x);
      await expect(g.ev.connect(g.platform).recordPayout(Payout.Seller, g.alice.address, BRL(100), ethers.ZeroHash))
        .to.be.revertedWithCustomError(g.ev, "WrongEventStatus");
    });

    it("only the platform can post attestations", async () => {
      await expect(f.ev.connect(f.organizer).attestReserves(BRL(999), ethers.ZeroHash)).to.be.revertedWithCustomError(f.ev, "NotPlatform");
    });
  });

  describe("event setup rules", () => {
    it("rejects an event with less than 40% meia-entrada capacity (Law 12.933/2013)", async () => {
      const Event = await ethers.getContractFactory("FairSeatEvent", f.organizer);
      const now = await time.latest();
      await expect(Event.deploy(await f.registry.getAddress(), "Bad", now + 3600, now + 1800, 0, false, 4,
        ["Full", "Meia"], [BRL(100), BRL(50)], [70, 30], [false, true])).to.be.revertedWithCustomError(Event, "MeiaQuotaTooLow");
    });

    it("exposes a public meia-entrada counter", async () => {
      await buyPrimary(f, f.alice, "alice-cpf", 1);
      const [halfCap, halfSold, totalCap, totalSold] = await f.ev.meiaStats();
      expect([halfCap, halfSold, totalCap, totalSold]).to.deep.equal([40n, 1n, 100n, 1n]);
    });

    it("per-CPF purchase limit on primary sales", async () => {
      const g = await deployFixture({ maxPerIdentity: 2 });
      await buyPrimary(g, g.alice, "alice-cpf");
      await buyPrimary(g, g.alice, "alice-cpf");
      await expect(buyPrimary(g, g.bob, "alice-cpf")).to.be.revertedWithCustomError(g.ev, "IdentityLimitReached");
    });

    it("only the organizer can register its event in the registry", async () => {
      const Event = await ethers.getContractFactory("FairSeatEvent", f.organizer);
      const now = await time.latest();
      const ev2 = await Event.deploy(await f.registry.getAddress(), "E2", now + 3600, now + 1800, 0, false, 4,
        ["Full", "Meia"], [BRL(100), BRL(50)], [60, 40], [false, true]);
      await expect(f.registry.connect(f.attacker).register(await ev2.getAddress())).to.be.revertedWithCustomError(f.registry, "NotOrganizer");
    });
  });
});
