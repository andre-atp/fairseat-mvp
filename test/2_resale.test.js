const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { BRL, id, Kind, TicketStatus, deployFixture, signPayment, buyPrimary, buyResale } = require("./helpers");

describe("Resale: allowed and disallowed", function () {
  let f, tokenId;
  beforeEach(async () => {
    f = await deployFixture();
    tokenId = await buyPrimary(f, f.alice, "alice-cpf"); // R$ 100 face, Alice pays R$ 110
  });

  describe("allowed", () => {
    it("resale at the cap moves the ticket and records the exact split in the ledger", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(110));
      await expect(buyResale(f, f.bob, "bob-cpf", tokenId))
        .to.emit(f.ev, "Resold")
        .withArgs(tokenId, f.alice.address, f.bob.address, BRL(110), BRL(100), BRL(5), BRL(5), (x) => true);
      expect(await f.ev.ownerOf(tokenId)).to.equal(f.bob.address);
      expect(await f.ev.sellerOwed(f.alice.address)).to.equal(BRL(100));
      expect(await f.ev.royaltiesHeld()).to.equal(BRL(5));
      expect(await f.ev.platformFeesHeld()).to.equal(BRL(10) + BRL(5)); // service fee + resale fee
      expect(await f.ev.faceHeld()).to.equal(BRL(100));
      expect((await f.ev.getTicket(tokenId)).holderPaid).to.equal(BRL(110));
    });

    it("resale below the cap (R$ 80) pays the seller R$ 70", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(80));
      await buyResale(f, f.bob, "bob-cpf", tokenId);
      expect(await f.ev.sellerOwed(f.alice.address)).to.equal(BRL(70));
    });

    it("resale at the floor (R$ 50) is allowed", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(50));
      await buyResale(f, f.bob, "bob-cpf", tokenId);
      expect(await f.ev.ownerOf(tokenId)).to.equal(f.bob.address);
    });

    it("a resold ticket can be listed again by the new holder, under the same cap", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(110));
      await buyResale(f, f.bob, "bob-cpf", tokenId);
      await f.ev.connect(f.bob).list(tokenId, BRL(105));
      await buyResale(f, f.carol, "carol-cpf", tokenId);
      expect(await f.ev.ownerOf(tokenId)).to.equal(f.carol.address);
      expect(await f.ev.sellerOwed(f.bob.address)).to.equal(BRL(95));
    });

    it("meia-entrada ticket (R$ 50 face): cap R$ 55, seller gets at most R$ 50", async () => {
      const meia = await buyPrimary(f, f.carol, "carol-cpf", 1);
      await expect(f.ev.connect(f.carol).list(meia, BRL(55.01))).to.be.revertedWithCustomError(f.ev, "PriceAboveCap");
      await f.ev.connect(f.carol).list(meia, BRL(55));
      await buyResale(f, f.bob, "bob-cpf", meia);
      expect(await f.ev.sellerOwed(f.carol.address)).to.equal(BRL(50));
    });
  });

  describe("disallowed", () => {
    it("listing above the cap (R$ 110.01) reverts", async () => {
      await expect(f.ev.connect(f.alice).list(tokenId, BRL(110.01))).to.be.revertedWithCustomError(f.ev, "PriceAboveCap");
    });

    it("listing below the floor (R$ 49.99) reverts", async () => {
      await expect(f.ev.connect(f.alice).list(tokenId, BRL(49.99))).to.be.revertedWithCustomError(f.ev, "PriceBelowFloor");
    });

    it("direct wallet-to-wallet transfers and approvals are blocked", async () => {
      await expect(f.ev.connect(f.alice).transferFrom(f.alice.address, f.bob.address, tokenId))
        .to.be.revertedWithCustomError(f.ev, "TransfersDisabled");
      await expect(f.ev.connect(f.alice)["safeTransferFrom(address,address,uint256)"](f.alice.address, f.bob.address, tokenId))
        .to.be.revertedWithCustomError(f.ev, "TransfersDisabled");
      await expect(f.ev.connect(f.alice).approve(f.bob.address, tokenId)).to.be.revertedWithCustomError(f.ev, "ApprovalsDisabled");
      await expect(f.ev.connect(f.alice).setApprovalForAll(f.bob.address, true)).to.be.revertedWithCustomError(f.ev, "ApprovalsDisabled");
    });

    it("only the owner can list, and a seller cannot buy their own listing", async () => {
      await expect(f.ev.connect(f.bob).list(tokenId, BRL(100))).to.be.revertedWithCustomError(f.ev, "NotTicketOwner");
      await f.ev.connect(f.alice).list(tokenId, BRL(100));
      await expect(buyResale(f, f.alice, "alice-cpf", tokenId)).to.be.revertedWithCustomError(f.ev, "BuyerIsSeller");
    });

    it("the same identity (CPF) on another wallet cannot buy the listing", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(100));
      await expect(buyResale(f, f.bob, "alice-cpf", tokenId)).to.be.revertedWithCustomError(f.ev, "SameIdentity");
    });

    it("per-CPF limit applies to resale purchases", async () => {
      const g = await deployFixture({ maxPerIdentity: 1 });
      const t1 = await buyPrimary(g, g.alice, "alice-cpf");
      await buyPrimary(g, g.bob, "bob-cpf");
      await g.ev.connect(g.alice).list(t1, BRL(100));
      await expect(buyResale(g, g.bob, "bob-cpf", t1)).to.be.revertedWithCustomError(g.ev, "IdentityLimitReached");
    });

    it("buying a ticket that is not listed, or after the listing was cancelled, reverts", async () => {
      await expect(buyResale(f, f.bob, "bob-cpf", tokenId)).to.be.revertedWithCustomError(f.ev, "NotListed");
      await f.ev.connect(f.alice).list(tokenId, BRL(100));
      await f.ev.connect(f.alice).cancelListing(tokenId);
      await expect(buyResale(f, f.bob, "bob-cpf", tokenId)).to.be.revertedWithCustomError(f.ev, "NotListed");
    });

    it("no listing or purchase after resale closes", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(100));
      await time.increaseTo(f.resaleClosesAt);
      await expect(buyResale(f, f.bob, "bob-cpf", tokenId)).to.be.revertedWithCustomError(f.ev, "ResaleIsClosed");
      await expect(f.ev.connect(f.alice).list(tokenId, BRL(100))).to.be.revertedWithCustomError(f.ev, "ResaleIsClosed");
    });

    it("a checked-in ticket cannot be listed and its listing disappears", async () => {
      await f.ev.connect(f.alice).list(tokenId, BRL(100));
      await f.ev.connect(f.organizer).checkIn(tokenId);
      expect(await f.ev.listingPrice(tokenId)).to.equal(0);
      await expect(f.ev.connect(f.alice).list(tokenId, BRL(100)))
        .to.be.revertedWithCustomError(f.ev, "WrongTicketStatus").withArgs(TicketStatus.CheckedIn);
    });

    it("sporting event: listing above face value reverts", async () => {
      const g = await deployFixture({ sports: true });
      const t = await buyPrimary(g, g.alice, "alice-cpf");
      await expect(g.ev.connect(g.alice).list(t, BRL(100.01))).to.be.revertedWithCustomError(g.ev, "PriceAboveCap");
      await g.ev.connect(g.alice).list(t, BRL(100));
    });
  });

  describe("entry", () => {
    it("staff checks in a valid ticket once; offline batch sync reports duplicates without reverting", async () => {
      await f.ev.connect(f.organizer).setStaff(f.staff.address, true);
      const t2 = await buyPrimary(f, f.bob, "bob-cpf");
      await f.ev.connect(f.staff).checkIn(tokenId);
      await expect(f.ev.connect(f.staff).checkIn(tokenId)).to.be.revertedWithCustomError(f.ev, "WrongTicketStatus");
      await expect(f.ev.connect(f.staff).checkInBatch([tokenId, t2]))
        .to.emit(f.ev, "CheckInRejected").withArgs(tokenId, TicketStatus.CheckedIn)
        .and.to.emit(f.ev, "CheckedIn").withArgs(t2, f.staff.address);
      expect(await f.ev.checkInCount()).to.equal(2);
    });

    it("non-staff cannot check in", async () => {
      await expect(f.ev.connect(f.attacker).checkIn(tokenId)).to.be.revertedWithCustomError(f.ev, "NotStaff");
    });
  });
});
