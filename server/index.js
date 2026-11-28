// FairSeat MVP backend: custodial wallets, mock PSP, payment oracle, reconciliation and entry snapshots.
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { Chain, ethers } = require("./chain");
const { Store } = require("./store");

const PORT = Number(process.env.PORT || 3000);
const IDENTITY_SECRET = process.env.IDENTITY_SECRET || "fairseat-dev-identity-secret";
const KIND = { primary: 0, resale: 1 };
const PAYOUT = { Refund: 0, Seller: 1, Organizer: 2, Platform: 3 };
const TICKET_STATUS = ["None", "Valid", "CheckedIn", "Invalidated", "Refunded"];
const EVENT_STATUS = ["Scheduled", "Cancelled", "Completed"];

let chain, store;
const db = () => store.data;
const brl = (c) => `R$ ${(Number(c) / 100).toFixed(2)}`;

// ------------------------------------------------------------------ helpers
const DEMO_USERS = [
  { id: "alice", name: "Alice Souza", email: "alice@example.com", role: "fan", cpf: "529.982.247-25" },
  { id: "bob", name: "Bruno Lima", email: "bruno@example.com", role: "fan", cpf: "111.444.777-35" },
  { id: "carol", name: "Carla Mendes", email: "carla@example.com", role: "fan", cpf: "390.533.447-05" },
  { id: "organizer", name: "Ilha Live Produções", email: "events@ilhalive.example", role: "organizer", cpf: "714.602.380-01" },
  { id: "staff", name: "Door staff (Gate A)", email: "gate-a@ilhalive.example", role: "staff", cpf: "152.360.700-07" },
];

function validCpf(cpf) {
  const d = String(cpf).replace(/\D/g, "");
  if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false;
  const calc = (len) => {
    let s = 0;
    for (let i = 0; i < len; i++) s += Number(d[i]) * (len + 1 - i);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
}

/** Per-event identity commitment: keyed hash of the CPF. The key never leaves the backend. */
function identityFor(user, eventAddress) {
  const cpf = String(user.cpf).replace(/\D/g, "");
  return "0x" + crypto.createHmac("sha256", IDENTITY_SECRET).update(`${cpf}|${eventAddress.toLowerCase()}`).digest("hex");
}

function user(id) {
  const u = db().users.find((x) => x.id === id);
  if (!u) throw httpError(404, `Unknown user ${id}`);
  return u;
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, address: u.address, cpfMasked: u.cpf ? `***.***.${u.cpf.slice(-6)}` : null, kyc: !!u.kycAt, devices: (u.devices || []).length };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function ensureUsers() {
  for (const d of DEMO_USERS) {
    if (db().users.find((u) => u.id === d.id)) continue;
    const w = ethers.Wallet.createRandom();
    const u = { ...d, address: w.address, privateKey: w.privateKey, kycAt: validCpf(d.cpf) ? new Date().toISOString() : null, devices: [] };
    db().users.push(u);
    store.save();
    await chain.fund(w.address);
  }
}

async function send(contractCall) {
  try {
    const tx = await contractCall();
    return await tx.wait();
  } catch (e) {
    throw httpError(400, explain(e));
  }
}

function explain(e) {
  if (e?.revert?.name) return `${e.revert.name}(${(e.revert.args || []).map((a) => a.toString()).join(", ")})`;
  return chain.decodeError(e);
}

function parseLogs(rc) {
  return rc.logs.map((l) => { try { return chain.eventIface.parseLog(l); } catch { return null; } }).filter(Boolean);
}

// ------------------------------------------------------------------ mock PSP
const psp = {
  escrow(eventAddr) {
    return BigInt(db().psp.escrow[eventAddr.toLowerCase()] || "0");
  },
  move(eventAddr, delta, note) {
    const k = eventAddr.toLowerCase();
    db().psp.escrow[k] = (psp.escrow(eventAddr) + BigInt(delta)).toString();
    if (note) db().psp.adjustments.push({ at: new Date().toISOString(), event: k, delta: BigInt(delta).toString(), note });
  },
  payout(eventAddr, kind, to, amount, ref) {
    psp.move(eventAddr, -BigInt(amount));
    const p = { id: `po_${crypto.randomBytes(5).toString("hex")}`, at: new Date().toISOString(), event: eventAddr.toLowerCase(), kind, to, amount: amount.toString(), method: "pix", ref };
    db().psp.payouts.push(p);
    return p;
  },
};

// ------------------------------------------------------------------ chain reads
async function eventInfo(address, { withTickets = true } = {}) {
  const ev = chain.event(address);
  const [name, organizer, startsAt, resaleClosesAt, settlementDelay, sports, maxPer, status, nextId, nCat, checkIns, meia] = await Promise.all([
    ev.eventName(), ev.organizer(), ev.startsAt(), ev.resaleClosesAt(), ev.settlementDelay(), ev.sports(), ev.maxPerIdentity(),
    ev.status(), ev.nextTokenId(), ev.categoryCount(), ev.checkInCount(), ev.meiaStats(),
  ]);
  const categories = [];
  for (let i = 0; i < Number(nCat); i++) {
    const c = await ev.getCategory(i);
    const [total, fee] = await ev.primaryPrice(i);
    categories.push({ id: i, name: c.name, face: c.faceValue.toString(), capacity: Number(c.capacity), sold: Number(c.sold), half: c.halfPrice, buyerTotal: total.toString(), serviceFee: fee.toString() });
  }
  const ledgerKeys = ["faceHeld", "royaltiesHeld", "platformFeesHeld", "sellerProceedsOwed", "refundsOwed", "organizerOwed", "platformOwed", "attestedBalance", "attestedAt"];
  const ledgerVals = await Promise.all(ledgerKeys.map((k) => ev[k]()));
  const ledger = Object.fromEntries(ledgerKeys.map((k, i) => [k, ledgerVals[i].toString()]));
  ledger.requiredReserves = (await ev.requiredReserves()).toString();
  ledger.pspEscrow = psp.escrow(address).toString();
  ledger.consistent = BigInt(ledger.pspEscrow) === BigInt(ledger.requiredReserves);
  const out = {
    address, name, organizer, startsAt: Number(startsAt), resaleClosesAt: Number(resaleClosesAt), settlementDelay: Number(settlementDelay),
    sports, maxPerIdentity: Number(maxPer), status: EVENT_STATUS[Number(status)], checkIns: Number(checkIns), categories, ledger,
    meia: { halfCapacity: Number(meia[0]), halfSold: Number(meia[1]), totalCapacity: Number(meia[2]), totalSold: Number(meia[3]) },
    now: await chain.now(),
  };
  if (withTickets) {
    out.tickets = [];
    for (let t = 1; t < Number(nextId); t++) {
      const [owner, tk, listing, acq] = await Promise.all([ev.ownerOf(t), ev.getTicket(t), ev.listingPrice(t), ev.getAcquisition(t)]);
      const holder = db().users.find((u) => u.address.toLowerCase() === owner.toLowerCase());
      out.tickets.push({
        tokenId: t, owner, ownerId: holder?.id, ownerName: holder?.name, category: Number(tk.category),
        categoryName: categories[Number(tk.category)]?.name, face: categories[Number(tk.category)]?.face,
        status: TICKET_STATUS[Number(tk.status)], holderPaid: tk.holderPaid.toString(), listingPrice: listing.toString(),
        acquiredBy: acq.isResale ? "resale" : "primary",
      });
    }
  }
  return out;
}

async function registeredEvents() {
  const n = Number(await chain.registry.eventCount());
  const list = [];
  for (let i = 0; i < n; i++) list.push(await chain.registry.events(i));
  return list;
}

// ------------------------------------------------------------------ payment fulfilment
/** PSP confirmed the money: the oracle signs a proof and the buyer's wallet submits the purchase.
 *  If the chain rejects it (sold out, listing gone...), the PSP refunds the buyer automatically, so
 *  money and tickets never drift apart. */
async function fulfil(payment) {
  const u = user(payment.userId);
  const w = chain.wallet(u.privateKey);
  const ev = chain.event(payment.event, w);
  const deadline = (await chain.now()) + 3600;
  const proof = { paymentId: payment.paymentId, kind: KIND[payment.kind], buyer: u.address, identity: identityFor(u, payment.event), ref: BigInt(payment.ref), amount: BigInt(payment.amount), deadline };
  const sig = await chain.signPayment(payment.event, proof);
  try {
    const tx = payment.kind === "primary" ? await ev.buyPrimary(payment.ref, proof, sig, await chain.txOpts()) : await ev.buyListing(payment.ref, proof, sig, await chain.txOpts());
    const rc = await tx.wait();
    const logs = parseLogs(rc);
    const minted = logs.find((l) => l.name === "TicketMinted");
    const resold = logs.find((l) => l.name === "Resold");
    payment.status = "fulfilled";
    payment.txHash = rc.hash;
    payment.tokenId = minted ? Number(minted.args.tokenId) : Number(payment.ref);
    if (resold) payment.split = { seller: resold.args.sellerProceeds.toString(), royalty: resold.args.royalty.toString(), resaleFee: resold.args.resaleFee.toString() };
  } catch (e) {
    // Inconsistent state avoided: the chain refused the purchase, so the PSP gives the money back.
    payment.status = "refunded";
    payment.error = explain(e);
    psp.payout(payment.event, "auto-refund", u.address, BigInt(payment.amount), payment.id);
  }
  store.save();
  return payment;
}

async function processRefunds(eventAddr) {
  const ev = chain.event(eventAddr, chain.platform);
  const info = await eventInfo(eventAddr);
  const done = [];
  for (const t of info.tickets.filter((x) => x.status === "Valid")) {
    const rc = await send(async () => ev.claimRefund(t.tokenId, await chain.txOpts()));
    const log = parseLogs(rc).find((l) => l.name === "RefundClaimed");
    const holder = log.args.holder;
    const amount = log.args.amount;
    const p = psp.payout(eventAddr, "refund", holder, amount, `token ${t.tokenId}`);
    await send(async () => ev.recordPayout(PAYOUT.Refund, holder, amount, ethers.id(p.id), await chain.txOpts()));
    done.push({ tokenId: t.tokenId, holder, amount: amount.toString(), payoutId: p.id });
  }
  store.save();
  return done;
}

async function payOutSellers(eventAddr) {
  const ev = chain.event(eventAddr, chain.platform);
  const paid = [];
  for (const u of db().users) {
    const owed = await ev.sellerOwed(u.address);
    if (owed > 0n) {
      const p = psp.payout(eventAddr, "seller", u.address, owed, u.name);
      await send(async () => ev.recordPayout(PAYOUT.Seller, u.address, owed, ethers.id(p.id), await chain.txOpts()));
      paid.push({ to: u.name, amount: owed.toString() });
    }
  }
  store.save();
  return paid;
}

// ------------------------------------------------------------------ app
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));
app.use("/vendor/ethers.js", express.static(path.join(__dirname, "..", "node_modules", "ethers", "dist", "ethers.umd.min.js")));
app.use("/vendor/qrcode.js", express.static(path.join(__dirname, "..", "node_modules", "qrcode-generator", "qrcode.js")));
app.use("/vendor/jsqr.js", express.static(path.join(__dirname, "..", "node_modules", "jsqr", "dist", "jsQR.js")));

const h = (fn) => (req, res) => Promise.resolve(fn(req, res)).then((r) => res.json(r)).catch((e) => {
  if (!e.status) console.error(e);
  res.status(e.status || 500).json({ error: e.message });
});

app.get("/api/config", h(async () => ({
  chainId: chain.chainId, isLocal: chain.isLocal, rpcUrl: chain.rpcUrl, registry: chain.registryAddress,
  platform: chain.platformAddress, oracle: chain.oracle.address, explorer: chain.chainId === 80002 ? "https://amoy.polygonscan.com" : null,
  users: db().users.map(publicUser),
})));

app.post("/api/kyc", h(async (req) => {
  const u = user(req.body.userId);
  if (!validCpf(req.body.cpf)) throw httpError(400, "Invalid CPF (check digits do not match)");
  u.cpf = req.body.cpf;
  u.kycAt = new Date().toISOString();
  store.save();
  return publicUser(u);
}));

app.post("/api/devices", h(async (req) => {
  const u = user(req.body.userId);
  u.devices = u.devices || [];
  if (!u.devices.find((d) => d.kid === req.body.kid)) u.devices.push({ kid: req.body.kid, jwk: req.body.jwk, at: new Date().toISOString() });
  store.save();
  return { ok: true, devices: u.devices.length };
}));

app.get("/api/events", h(async () => {
  const out = [];
  for (const a of await registeredEvents()) out.push(await eventInfo(a, { withTickets: false }));
  return out;
}));

app.get("/api/events/:addr", h(async (req) => eventInfo(req.params.addr)));

app.get("/api/events/:addr/quote", h(async (req) => {
  const ev = chain.event(req.params.addr);
  const price = BigInt(req.query.price || 0);
  const q = await ev.resaleQuote(req.query.tokenId, price);
  return { floor: q.floor.toString(), cap: q.cap.toString(), sellerProceeds: q.sellerProceeds.toString(), royalty: q.royalty.toString(), resaleFee: q.resaleFee.toString(), price: price.toString() };
}));

app.post("/api/events", h(async (req) => {
  const org = user(req.body.userId || "organizer");
  const now = await chain.now();
  const startsAt = now + Math.round(Number(req.body.startsInHours || 72) * 3600);
  const cfg = {
    name: req.body.name || "New event",
    startsAt,
    resaleClosesAt: startsAt - Math.min(2 * 3600, Math.floor((startsAt - now) / 2)), // 2 h before doors
    settlementDelay: Math.round(Number(req.body.settlementDelayHours ?? 72) * 3600),
    sports: !!req.body.sports,
    maxPerIdentity: Number(req.body.maxPerIdentity || 4),
    categories: req.body.categories,
  };
  let result;
  try {
    result = await chain.deployEvent(chain.wallet(org.privateKey), cfg);
  } catch (e) {
    throw httpError(400, explain(e));
  }
  const ev = chain.event(result.address, chain.wallet(org.privateKey));
  const staff = db().users.find((u) => u.role === "staff");
  if (staff) await send(async () => ev.setStaff(staff.address, true, await chain.txOpts()));
  db().events.push({ address: result.address, block: result.block, createdAt: new Date().toISOString() });
  store.save();
  return eventInfo(result.address);
}));

// --- checkout through the mock PSP
app.post("/api/checkout", h(async (req) => {
  const u = user(req.body.userId);
  if (!u.kycAt) throw httpError(400, "Verify your CPF before buying");
  const ev = chain.event(req.body.event);
  let amount, ref;
  if (req.body.kind === "primary") {
    ref = Number(req.body.category);
    [amount] = await ev.primaryPrice(ref);
  } else {
    ref = Number(req.body.tokenId);
    amount = await ev.listingPrice(ref);
    if (amount === 0n) throw httpError(400, "Ticket is not listed");
  }
  const id = `pay_${crypto.randomBytes(6).toString("hex")}`;
  const payment = {
    id, paymentId: ethers.id(id), userId: u.id, event: req.body.event, kind: req.body.kind, ref, amount: amount.toString(),
    method: req.body.method || "pix", status: "pending", createdAt: new Date().toISOString(),
    pixCode: `00020126580014BR.GOV.BCB.PIX0136fairseat-escrow-${id}5204000053039865406${(Number(amount) / 100).toFixed(2)}5802BR6304DEMO`,
  };
  db().psp.payments.push(payment);
  store.save();
  return payment;
}));

// The payer completes the Pix or card payment (simulated). The PSP credits the event escrow and calls our webhook.
app.post("/api/psp/payments/:id/confirm", h(async (req) => {
  const p = db().psp.payments.find((x) => x.id === req.params.id);
  if (!p) throw httpError(404, "Unknown payment");
  if (p.status !== "pending") throw httpError(400, `Payment is ${p.status}`);
  p.status = "confirmed";
  p.confirmedAt = new Date().toISOString();
  psp.move(p.event, BigInt(p.amount));
  store.save();
  return fulfil(p);
}));

// Card chargeback: the PSP takes the money back, the ledger and the ticket follow.
app.post("/api/psp/payments/:id/chargeback", h(async (req) => {
  const p = db().psp.payments.find((x) => x.id === req.params.id);
  if (!p || p.status !== "fulfilled") throw httpError(400, "Only fulfilled payments can be charged back");
  const ev = chain.event(p.event, chain.platform);
  const rc = await send(async () => ev.reversePayment(p.tokenId, "card chargeback", await chain.txOpts()));
  const log = parseLogs(rc).find((l) => l.name === "PaymentReversed");
  psp.move(p.event, -BigInt(p.amount), `chargeback ${p.id}`);
  p.status = "charged_back";
  p.chargebackTx = rc.hash;
  store.save();
  return { payment: p, returnedToSeller: log?.args.returnedToSeller };
}));

app.get("/api/psp", h(async () => ({ ...db().psp, escrow: Object.fromEntries(Object.entries(db().psp.escrow)) })));

// Simulates an operational error at the PSP (e.g. a fee debited from the escrow by mistake).
app.post("/api/psp/discrepancy", h(async (req) => {
  psp.move(req.body.event, -BigInt(req.body.amount || 1000), req.body.note || "unexplained debit (simulated PSP error)");
  store.save();
  return { escrow: psp.escrow(req.body.event).toString() };
}));

app.post("/api/psp/fix-discrepancy", h(async (req) => {
  const info = await eventInfo(req.body.event, { withTickets: false });
  const delta = BigInt(info.ledger.requiredReserves) - psp.escrow(req.body.event);
  if (delta !== 0n) psp.move(req.body.event, delta, "PSP corrected the balance");
  store.save();
  return { escrow: psp.escrow(req.body.event).toString() };
}));

// --- resale
app.post("/api/list", h(async (req) => {
  const u = user(req.body.userId);
  const ev = chain.event(req.body.event, chain.wallet(u.privateKey));
  await send(async () => ev.list(req.body.tokenId, BigInt(req.body.price), await chain.txOpts()));
  return { ok: true };
}));

app.post("/api/unlist", h(async (req) => {
  const u = user(req.body.userId);
  const ev = chain.event(req.body.event, chain.wallet(u.privateKey));
  await send(async () => ev.cancelListing(req.body.tokenId, await chain.txOpts()));
  return { ok: true };
}));

// Attempts a transfer outside the marketplace, to show that the contract blocks it.
app.post("/api/try-direct-transfer", h(async (req) => {
  const from = user(req.body.userId);
  const to = user(req.body.toUserId);
  const ev = chain.event(req.body.event, chain.wallet(from.privateKey));
  try {
    await send(async () => ev.transferFrom(from.address, to.address, req.body.tokenId, await chain.txOpts()));
    return { blocked: false };
  } catch (e) {
    return { blocked: true, reason: e.message };
  }
}));

app.get("/api/users/:id/tickets", h(async (req) => {
  const u = user(req.params.id);
  const out = [];
  for (const a of await registeredEvents()) {
    const info = await eventInfo(a);
    const ev = chain.event(a);
    for (const t of info.tickets.filter((x) => x.owner.toLowerCase() === u.address.toLowerCase())) {
      out.push({ ...t, event: a, eventName: info.name, eventStatus: info.status, startsAt: info.startsAt, resaleClosesAt: info.resaleClosesAt, sports: info.sports });
    }
    const [refund, seller] = await Promise.all([ev.refundOwedTo(u.address), ev.sellerOwed(u.address)]);
    if (refund > 0n || seller > 0n) out.push({ balanceOnly: true, event: a, eventName: info.name, refundOwed: refund.toString(), sellerOwed: seller.toString() });
  }
  const payouts = db().psp.payouts.filter((p) => p.to.toLowerCase() === u.address.toLowerCase());
  return { tickets: out, payouts, payments: db().psp.payments.filter((p) => p.userId === u.id) };
}));

// --- organizer
const asOrganizer = (eventAddr) => chain.event(eventAddr, chain.wallet(user("organizer").privateKey));

app.post("/api/events/:addr/close-resale", h(async (req) => {
  await send(async () => asOrganizer(req.params.addr).closeResale(await chain.txOpts()));
  return eventInfo(req.params.addr);
}));

app.post("/api/events/:addr/cancel", h(async (req) => {
  await send(async () => asOrganizer(req.params.addr).cancelEvent(await chain.txOpts()));
  const refunds = await processRefunds(req.params.addr);
  const sellers = await payOutSellers(req.params.addr);
  return { refunds, sellers, event: await eventInfo(req.params.addr) };
}));

// --- reconciliation and settlement (platform)
app.post("/api/events/:addr/reconcile", h(async (req) => {
  const ev = chain.event(req.params.addr, chain.platform);
  const statement = { event: req.params.addr, escrow: psp.escrow(req.params.addr).toString(), payments: db().psp.payments.filter((p) => p.event === req.params.addr).map((p) => [p.id, p.status, p.amount]), at: new Date().toISOString() };
  const hash = ethers.id(JSON.stringify(statement));
  await send(async () => ev.attestReserves(BigInt(statement.escrow), hash, await chain.txOpts()));
  db().psp.attestations.push({ ...statement, hash });
  store.save();
  const info = await eventInfo(req.params.addr, { withTickets: false });
  return { statementHash: hash, pspEscrow: statement.escrow, required: info.ledger.requiredReserves, consistent: BigInt(statement.escrow) >= BigInt(info.ledger.requiredReserves) };
}));

app.post("/api/events/:addr/complete", h(async (req) => {
  await send(async () => asOrganizer(req.params.addr).completeEvent(await chain.txOpts()));
  const ev = chain.event(req.params.addr, chain.platform);
  const orgOwed = await ev.organizerOwed();
  const platOwed = await ev.platformOwed();
  const org = user("organizer");
  const p1 = psp.payout(req.params.addr, "organizer", org.address, orgOwed, "face value + royalties");
  await send(async () => ev.recordPayout(PAYOUT.Organizer, org.address, orgOwed, ethers.id(p1.id), await chain.txOpts()));
  const p2 = psp.payout(req.params.addr, "platform", chain.platformAddress, platOwed, "service + resale fees");
  await send(async () => ev.recordPayout(PAYOUT.Platform, chain.platformAddress, platOwed, ethers.id(p2.id), await chain.txOpts()));
  const sellers = await payOutSellers(req.params.addr);
  return { organizer: orgOwed.toString(), platform: platOwed.toString(), sellers, event: await eventInfo(req.params.addr) };
}));

// --- entry
// Signed snapshot for offline validation at the door: valid tickets, holder name and registered device keys.
app.get("/api/events/:addr/snapshot", h(async (req) => {
  const info = await eventInfo(req.params.addr);
  const tickets = info.tickets.filter((t) => t.status === "Valid").map((t) => {
    const u = db().users.find((x) => x.id === t.ownerId);
    return { tokenId: t.tokenId, category: t.categoryName, holder: t.ownerName, cpfEnd: u?.cpf ? u.cpf.slice(-6) : "", devices: (u?.devices || []).map((d) => ({ kid: d.kid, jwk: d.jwk })) };
  });
  const body = { event: req.params.addr, eventName: info.name, createdAt: new Date().toISOString(), resaleClosed: info.now >= info.resaleClosesAt, tickets };
  const json = JSON.stringify(body);
  const signature = await chain.oracle.signMessage(json);
  return { json, signature, signer: chain.oracle.address };
}));

app.post("/api/events/:addr/checkins", h(async (req) => {
  const staffUser = user(req.body.staffUserId || "staff");
  const ev = chain.event(req.params.addr, chain.wallet(staffUser.privateKey));
  const ids = [...new Set(req.body.tokenIds.map(Number))];
  const rc = await send(async () => ev.checkInBatch(ids, await chain.txOpts()));
  const logs = parseLogs(rc);
  const accepted = logs.filter((l) => l.name === "CheckedIn").map((l) => Number(l.args.tokenId));
  const rejected = logs.filter((l) => l.name === "CheckInRejected").map((l) => ({ tokenId: Number(l.args.tokenId), status: TICKET_STATUS[Number(l.args.status)] }));
  db().checkins.push({ at: new Date().toISOString(), event: req.params.addr, accepted, rejected, tx: rc.hash, offline: req.body.offline || [] });
  store.save();
  return { accepted, rejected, tx: rc.hash };
}));

// --- activity log straight from the contract events
app.get("/api/events/:addr/log", h(async (req) => {
  const meta = db().events.find((e) => e.address.toLowerCase() === req.params.addr.toLowerCase());
  const ev = chain.event(req.params.addr);
  const latest = await chain.provider.getBlockNumber();
  const from = Math.max(meta?.block || 0, latest - 9000);
  const logs = await ev.queryFilter("*", from, latest);
  return logs.slice(-60).reverse().map((l) => ({
    block: l.blockNumber, tx: l.transactionHash, name: l.fragment?.name || "?",
    args: l.args ? Object.fromEntries(l.fragment.inputs.map((inp, i) => [inp.name, l.args[i].toString()])) : {},
  }));
}));

// --- demo helpers (local chain only)
app.post("/api/dev/advance-time", h(async (req) => {
  if (!chain.isLocal) throw httpError(400, "Only on the local chain");
  await chain.provider.send("evm_increaseTime", [Number(req.body.seconds || 3600)]);
  await chain.provider.send("evm_mine", []);
  return { now: await chain.now() };
}));

app.post("/api/dev/seed", h(async () => seedDemo()));

async function seedDemo() {
  const existing = await registeredEvents();
  if (existing.length) return { events: existing };
  const org = user("organizer");
  const now = await chain.now();
  const startsAt = now + 3 * 24 * 3600;
  const res = await chain.deployEvent(chain.wallet(org.privateKey), {
    name: "Ilha Live: Saturday Concert (Florianópolis)", startsAt, resaleClosesAt: startsAt - 2 * 3600,
    settlementDelay: 72 * 3600, sports: false, maxPerIdentity: 4,
    categories: [
      { name: "Inteira (full price)", face: 14000, capacity: 30, half: false },
      { name: "Meia-entrada", face: 7000, capacity: 20, half: true },
    ],
  });
  const ev = chain.event(res.address, chain.wallet(org.privateKey));
  await (await ev.setStaff(user("staff").address, true, await chain.txOpts())).wait();
  db().events.push({ address: res.address, block: res.block, createdAt: new Date().toISOString() });
  store.save();
  return { events: [res.address] };
}

app.post("/api/dev/reset", h(async () => {
  if (!chain.isLocal) throw httpError(400, "Only on the local chain");
  throw httpError(400, "Restart `npm run chain` and `npm start` to reset everything");
}));

(async () => {
  chain = await new Chain().init();
  store = new Store(chain.chainId);
  if (chain.freshRegistry) store.reset(); // a new chain means old wallets and payments no longer exist
  await ensureUsers();
  if (chain.isLocal || process.env.SEED === "1") await seedDemo();
  app.listen(PORT, () => {
    console.log(`FairSeat MVP running on http://localhost:${PORT}`);
    console.log(`Chain ${chain.chainId} via ${chain.rpcUrl}; registry ${chain.registryAddress}`);
  });
})().catch((e) => {
  console.error("Startup failed:", e.message);
  console.error("Is the chain running? Start it with: npm run chain");
  process.exit(1);
});
