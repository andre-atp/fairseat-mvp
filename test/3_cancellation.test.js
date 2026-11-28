const { expect } = require("chai");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { BRL, EventStatus, TicketStatus, Payout, deployFixture, buyPrimary, buyResale } = require("./helpers");

describe("Cancellation and refunds", function () {
  let f, t1, t2, t3;
  beforeEach(async () => {
    f = await deployFixture();
    t1 = await buyPrimary(f, f.alice, "alice-cpf"); // Alice keeps it: paid R$ 110
    t2 = await buyPrimary(f, f.bob, "bob-cpf"); // Bob resells it to Carol at R$ 110
    await f.ev.connect(f.bob).list(t2, BRL(110));
    await buyResale(f, f.carol, "carol-cpf", t2);
    t3 = await buyPrimary(f, f.carol, "carol-cpf"); // Carol resells to Alice at R$ 80
    await f.ev.connect(f.carol).list(t3, BRL(80));
    await buyResale(f, f.alice, "alice-cpf", t3);
  });

  it("organizer cancels; every holder is refunded exactly what they paid", async () => {
    const reservesBefore = await f.ev.requiredReserves();
    await expect(f.ev.connect(f.organizer).cancelEvent()).to.emit(f.ev, "EventCancelled");
    expect(await f.ev.status()).to.equal(EventStatus.Cancelled);

    await expect(f.ev.connect(f.attacker).claimRefund(t1)) // anyone can trigger; holder is credited
      .to.emit(f.ev, "RefundClaimed").withArgs(t1, f.alice.address, BRL(110));
    await expect(f.ev.claimRefund(t2)).to.emit(f.ev, "RefundClaimed").withArgs(t2, f.carol.address, BRL(110));
    await expect(f.ev.claimRefund(t3)).to.emit(f.ev, "RefundClaimed").withArgs(t3, f.alice.address, BRL(80));

    expect(await f.ev.refundOwedTo(f.alice.address)).to.equal(BRL(190));
    expect(await f.ev.refundOwedTo(f.carol.address)).to.equal(BRL(110));
    // Sellers who resold before the cancellation keep their proceeds.
    expect(await f.ev.sellerOwed(f.bob.address)).to.equal(BRL(100));
    expect(await f.ev.sellerOwed(f.carol.address)).to.equal(BRL(70));
    // Claiming refunds moves money between ledger buckets; the PSP must still hold the same total.
    expect(await f.ev.requiredReserves()).to.equal(reservesBefore);
  });

  it("a refund cannot be claimed twice, and only for a cancelled event", async () => {
    await expect(f.ev.claimRefund(t1)).to.be.revertedWithCustomError(f.ev, "WrongEventStatus");
    await f.ev.connect(f.organizer).cancelEvent();
    await f.ev.claimRefund(t1);
    await expect(f.ev.claimRefund(t1)).to.be.revertedWithCustomError(f.ev, "WrongTicketStatus").withArgs(TicketStatus.Refunded);
  });

  it("after cancellation nothing can be sold, listed or checked in", async () => {
    await f.ev.connect(f.organizer).cancelEvent();
    await expect(buyPrimary(f, f.bob, "bob-cpf")).to.be.revertedWithCustomError(f.ev, "WrongEventStatus");
    await expect(f.ev.connect(f.alice).list(t1, BRL(100))).to.be.revertedWithCustomError(f.ev, "WrongEventStatus");
    await expect(f.ev.connect(f.organizer).checkIn(t1)).to.be.revertedWithCustomError(f.ev, "WrongEventStatus");
  });

  it("a ticket already used at the door is not refundable", async () => {
    await f.ev.connect(f.organizer).checkIn(t1);
    await f.ev.connect(f.organizer).cancelEvent();
    await expect(f.ev.claimRefund(t1)).to.be.revertedWithCustomError(f.ev, "WrongTicketStatus").withArgs(TicketStatus.CheckedIn);
  });

  it("the platform can cancel only after the start time and only if nobody entered (organizer vanished)", async () => {
    await expect(f.ev.connect(f.platform).cancelEvent()).to.be.revertedWithCustomError(f.ev, "TooEarly");
    await time.increaseTo(f.startsAt + 1);
    await f.ev.connect(f.platform).cancelEvent();
    expect(await f.ev.status()).to.equal(EventStatus.Cancelled);
  });

  it("strangers cannot cancel", async () => {
    await expect(f.ev.connect(f.attacker).cancelEvent()).to.be.revertedWithCustomError(f.ev, "NotOrganizer");
  });

  it("PSP refund payouts are recorded against what is owed and cannot exceed it", async () => {
    await f.ev.connect(f.organizer).cancelEvent();
    await f.ev.claimRefund(t1);
    await expect(f.ev.connect(f.platform).recordPayout(Payout.Refund, f.alice.address, BRL(110.01), ethers.ZeroHash))
      .to.be.revertedWithCustomError(f.ev, "PayoutExceedsOwed");
    await f.ev.connect(f.platform).recordPayout(Payout.Refund, f.alice.address, BRL(110), ethers.ZeroHash);
    expect(await f.ev.refundOwedTo(f.alice.address)).to.equal(0);
    await expect(f.ev.connect(f.attacker).recordPayout(Payout.Refund, f.alice.address, 1, ethers.ZeroHash))
      .to.be.revertedWithCustomError(f.ev, "NotPlatform");
  });
});

const { ethers } = require("hardhat");
