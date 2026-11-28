// End-to-end check of the four PD3 flows through the running backend (npm run chain + npm start).
const BASE = process.env.BASE_URL || "http://localhost:3000";
const { ethers } = require("ethers");

async function api(path, body) {
  const r = await fetch(BASE + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!r.ok) throw new Error(`${path}: ${data.error}`);
  return data;
}
const brl = (c) => `R$ ${(Number(c) / 100).toFixed(2)}`;
let step = 0;
const ok = (cond, msg) => {
  if (!cond) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✔ ${++step}. ${msg}`);
};
async function pay(userId, event, kind, ref) {
  const p = await api("/api/checkout", { userId, event, kind, ...(kind === "primary" ? { category: ref } : { tokenId: ref }), method: "pix" });
  return api(`/api/psp/payments/${p.id}/confirm`, {});
}

(async () => {
  // Fresh event for a repeatable run (R$ 100 face so the numbers match PRICING.md).
  const ev = (await api("/api/events", {
    userId: "organizer", name: `E2E check ${Date.now()}`, startsInHours: 72,
    categories: [{ name: "Inteira", face: 10000, capacity: 6, half: false }, { name: "Meia", face: 5000, capacity: 4, half: true }],
  })).address;
  console.log("Event", ev);

  console.log("1) Primary sale");
  const a = await pay("alice", ev, "primary", 0);
  ok(a.status === "fulfilled" && a.amount === "11000", `Alice pays R$ 110.00 for a R$ 100 ticket and gets #${a.tokenId}`);

  console.log("2) Resale under the cap");
  let err = await api("/api/list", { userId: "alice", event: ev, tokenId: a.tokenId, price: 11001 }).catch((e) => e.message);
  ok(String(err).includes("PriceAboveCap"), "listing at R$ 110.01 is rejected by the contract (PriceAboveCap)");
  const t = await api("/api/try-direct-transfer", { userId: "alice", toUserId: "bob", event: ev, tokenId: a.tokenId });
  ok(t.blocked && t.reason.includes("TransfersDisabled"), "direct wallet transfer is blocked (TransfersDisabled)");
  await api("/api/list", { userId: "alice", event: ev, tokenId: a.tokenId, price: 11000 });
  const b = await pay("bob", ev, "resale", a.tokenId);
  ok(b.status === "fulfilled" && b.split.seller === "10000" && b.split.royalty === "500" && b.split.resaleFee === "500",
    "Bruno pays R$ 110.00; Alice R$ 100.00, organizer R$ 5.00, FairSeat R$ 5.00");

  console.log("Inconsistent payment states");
  const c1 = await pay("carol", ev, "primary", 0);
  await api("/api/list", { userId: "carol", event: ev, tokenId: c1.tokenId, price: 9000 });
  const stale = await api("/api/checkout", { userId: "alice", event: ev, kind: "resale", tokenId: c1.tokenId, method: "pix" });
  await api("/api/unlist", { userId: "carol", event: ev, tokenId: c1.tokenId });
  await api("/api/list", { userId: "carol", event: ev, tokenId: c1.tokenId, price: 10500 }); // price changed after checkout
  const r = await api(`/api/psp/payments/${stale.id}/confirm`, {});
  ok(r.status === "refunded" && r.error.includes("PaymentAmountMismatch"), "payment for an outdated price is refused on-chain and auto-refunded by the PSP");
  const card = await api("/api/checkout", { userId: "alice", event: ev, kind: "resale", tokenId: c1.tokenId, method: "card" });
  const paid = await api(`/api/psp/payments/${card.id}/confirm`, {});
  const cb = await api(`/api/psp/payments/${card.id}/chargeback`, {});
  ok(cb.returnedToSeller === true, "card chargeback on a resale returns the ticket to the seller and undoes the split");
  let info = await api(`/api/events/${ev}`);
  ok(info.tickets.find((x) => x.tokenId === paid.tokenId).ownerId === "carol", "ticket is back with Carla");
  ok(info.ledger.consistent, `ledger ${brl(info.ledger.requiredReserves)} = PSP escrow ${brl(info.ledger.pspEscrow)}`);
  await api("/api/psp/discrepancy", { event: ev, amount: 1000 });
  let rec = await api(`/api/events/${ev}/reconcile`, {});
  ok(!rec.consistent, `PSP error detected: escrow ${brl(rec.pspEscrow)} < ledger ${brl(rec.required)}`);
  await api("/api/psp/fix-discrepancy", { event: ev });
  rec = await api(`/api/events/${ev}/reconcile`, {});
  ok(rec.consistent, "after the PSP fix, attestation matches");

  console.log("3) Ownership verification at entry");
  const snap = await api(`/api/events/${ev}/snapshot`);
  const cfg = await api("/api/config");
  ok(ethers.verifyMessage(snap.json, snap.signature) === cfg.oracle, "door snapshot is signed by FairSeat");
  const body = JSON.parse(snap.json);
  ok(body.tickets.some((x) => x.tokenId === Number(a.tokenId) && x.holder.startsWith("Bruno")), "ticket #1 is listed under its new holder, Bruno");
  await api("/api/events/" + ev + "/close-resale", {});
  const ci = await api(`/api/events/${ev}/checkins`, { tokenIds: [a.tokenId, a.tokenId] });
  ok(ci.accepted.length === 1, "check-in recorded on-chain once even if scanned twice");
  const ci2 = await api(`/api/events/${ev}/checkins`, { tokenIds: [a.tokenId] });
  ok(ci2.rejected[0]?.status === "CheckedIn", "a second sync of the same ticket is flagged, not counted");

  console.log("4) Cancellation / invalidation");
  const m = await pay("alice", ev, "primary", 1);
  const cancel = await api(`/api/events/${ev}/cancel`, {});
  const mine = cancel.refunds.find((x) => x.tokenId === m.tokenId);
  ok(mine && mine.amount === "5500", "event cancelled: Alice's meia ticket refunded R$ 55.00 by Pix automatically");
  ok(cancel.sellers.some((s) => s.to.startsWith("Alice") && s.amount === "10000"), "Alice, who resold before the cancellation, keeps her R$ 100.00");
  info = await api(`/api/events/${ev}`);
  ok(info.ledger.consistent && info.ledger.requiredReserves === info.ledger.pspEscrow, `after refunds the PSP still matches the ledger (${brl(info.ledger.pspEscrow)})`);

  console.log("Settlement of a normal event");
  const ev2 = (await api("/api/events", { userId: "organizer", name: `E2E settle ${Date.now()}`, startsInHours: 1, settlementDelayHours: 1,
    categories: [{ name: "Inteira", face: 10000, capacity: 6, half: false }, { name: "Meia", face: 5000, capacity: 4, half: true }] })).address;
  const s1 = await pay("alice", ev2, "primary", 0);
  await api("/api/list", { userId: "alice", event: ev2, tokenId: s1.tokenId, price: 11000 });
  await pay("bob", ev2, "resale", s1.tokenId);
  await api("/api/dev/advance-time", { seconds: 3 * 3600 });
  err = await api(`/api/events/${ev2}/complete`, {}).catch((e) => e.message);
  ok(String(err).includes("AttestationMissingOrStale"), "settlement refused without a fresh PSP attestation");
  await api(`/api/events/${ev2}/reconcile`, {});
  const done = await api(`/api/events/${ev2}/complete`, {});
  ok(done.organizer === "10500" && done.platform === "1500", "settled: organizer R$ 105.00 (face + royalty), FairSeat R$ 15.00 (fees), Alice R$ 100.00");
  console.log(`\nAll ${step} checks passed.`);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
