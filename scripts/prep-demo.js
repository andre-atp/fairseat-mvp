// Recreates, without the browser, the state at the end of "Demo A": Alice bought ticket #1 and resold it
// at the cap to Bruno. Use it when the person recording the next part starts from a fresh chain.
//   npm run chain   (terminal 1)
//   npm start       (terminal 2)
//   npm run demo:prep
const BASE = process.env.BASE_URL || "http://localhost:3000";
async function api(path, body) {
  const r = await fetch(BASE + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(`${path}: ${d.error}`);
  return d;
}
(async () => {
  const [ev] = await api("/api/events");
  const info = await api(`/api/events/${ev.address}`);
  if (info.tickets.length) throw new Error("This event already has tickets. Restart `npm run chain` and `npm start` first.");
  const pay = async (userId, body) => {
    const p = await api("/api/checkout", { userId, event: ev.address, method: "pix", ...body });
    return api(`/api/psp/payments/${p.id}/confirm`, {});
  };
  const a = await pay("alice", { kind: "primary", category: 0 });
  await api("/api/list", { userId: "alice", event: ev.address, tokenId: a.tokenId, price: Number(info.categories[0].buyerTotal) });
  const b = await pay("bob", { kind: "resale", tokenId: a.tokenId });
  console.log(`Done: ticket #${b.tokenId} belongs to Bruno (bought from Alice at the cap). Now open the fan app as Bruno once.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
