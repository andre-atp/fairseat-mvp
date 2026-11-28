const { expect } = require("chai");
const { ethers } = require("hardhat");
const { BRL } = require("./helpers");

// The single numeric example from PRICING.md, executed against the contract library.
describe("Pricing rule (PRICING.md)", function () {
  let pricing;
  before(async () => {
    pricing = await (await ethers.getContractFactory("PricingHarness")).deploy();
  });

  it("R$ 100 ticket: primary buyer pays R$ 110 (R$ 100 face + R$ 10 service fee)", async () => {
    const [total, fee] = await pricing.primaryTotal(BRL(100));
    expect(total).to.equal(BRL(110));
    expect(fee).to.equal(BRL(10));
  });

  it("R$ 100 ticket: resale range is R$ 50.00 to R$ 110.00, all-in for the buyer", async () => {
    const [floor, cap] = await pricing.resaleBounds(BRL(100), false);
    expect(floor).to.equal(BRL(50));
    expect(cap).to.equal(BRL(110));
  });

  it("resale at the cap (R$ 110): seller R$ 100, organizer R$ 5, FairSeat R$ 5", async () => {
    const [seller, royalty, fee] = await pricing.resaleSplit(BRL(100), BRL(110));
    expect([seller, royalty, fee]).to.deep.equal([BRL(100), BRL(5), BRL(5)]);
  });

  it("resale below the cap (R$ 80): seller R$ 70, organizer R$ 5, FairSeat R$ 5", async () => {
    const [seller, royalty, fee] = await pricing.resaleSplit(BRL(100), BRL(80));
    expect([seller, royalty, fee]).to.deep.equal([BRL(70), BRL(5), BRL(5)]);
  });

  it("rejects R$ 110.01 (above cap) and R$ 49.99 (below floor)", async () => {
    await expect(pricing.checkResalePrice(BRL(100), BRL(110.01), false)).to.be.revertedWithCustomError(pricing, "PriceAboveCap");
    await expect(pricing.checkResalePrice(BRL(100), BRL(49.99), false)).to.be.revertedWithCustomError(pricing, "PriceBelowFloor");
  });

  it("sporting events: cap is the face value (Law 14.597/2023)", async () => {
    const [, cap] = await pricing.resaleBounds(BRL(100), true);
    expect(cap).to.equal(BRL(100));
    await expect(pricing.checkResalePrice(BRL(100), BRL(100.01), true)).to.be.revertedWithCustomError(pricing, "PriceAboveCap");
  });

  it("invariants hold for every allowed price of a R$ 100 ticket, centavo by centavo", async () => {
    const face = BRL(100);
    const [primaryTotal] = await pricing.primaryTotal(face);
    for (let price = BRL(50); price <= BRL(110); price += 1n) {
      const [seller, royalty, fee] = await pricing.resaleSplit(face, price);
      expect(seller + royalty + fee).to.equal(price); // buyer pays = seller + royalty + fee
      expect(seller).to.be.lte(face); // reselling is never profitable
      expect(price).to.be.lte(primaryTotal); // never more than a first-hand ticket
    }
  });

  it("rounding edge case: R$ 9.99 ticket has cap R$ 10.97 so the seller gets exactly R$ 9.99", async () => {
    const [, cap] = await pricing.resaleBounds(999n, false); // 1.10 x 999 = 1098.9 -> would let the seller earn 1 centavo
    expect(cap).to.equal(1097n);
    const [seller] = await pricing.resaleSplit(999n, cap);
    expect(seller).to.equal(999n);
  });

  it("invariants hold for odd face values (rounding remainder goes to the seller)", async () => {
    for (const face of [101n, 999n, 12345n, 14000n, 7001n]) {
      const [floor, cap] = await pricing.resaleBounds(face, false);
      const [primaryTotal] = await pricing.primaryTotal(face);
      for (const price of [floor, (floor + cap) / 2n, cap]) {
        const [seller, royalty, fee] = await pricing.resaleSplit(face, price);
        expect(seller + royalty + fee).to.equal(price);
        expect(seller).to.be.lte(face);
        expect(price).to.be.lte(primaryTotal);
      }
    }
  });
});
