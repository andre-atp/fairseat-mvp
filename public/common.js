// Shared helpers for every page.
const FS = {
  async api(path, body) {
    const opts = body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    const r = await fetch(path, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  },
  brl(centavos) {
    return "R$ " + (Number(centavos) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  },
  date(ts) {
    return new Date(ts * 1000).toLocaleString("en-GB", { weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
  },
  short(addr) {
    return addr ? `${addr.slice(0, 6)}…${addr.slice(-4)}` : "";
  },
  toast(msg, bad) {
    let t = document.getElementById("toast");
    if (!t) { t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
    t.textContent = msg;
    t.className = "show" + (bad ? " bad" : "");
    clearTimeout(t._h);
    t._h = setTimeout(() => (t.className = ""), bad ? 6000 : 3000);
  },
  esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  },
  statusPill(s) {
    const cls = { Valid: "good", CheckedIn: "accent", Invalidated: "bad", Refunded: "warn", Scheduled: "good", Cancelled: "bad", Completed: "accent" }[s] || "";
    return `<span class="pill ${cls}">${s}</span>`;
  },
  async run(btn, fn) {
    const label = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = "Working…"; }
    try { return await fn(); } catch (e) { FS.toast(e.message, true); throw e; }
    finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
  },
  modal(html) {
    const bg = document.createElement("div");
    bg.className = "modal-bg";
    bg.innerHTML = `<div class="modal">${html}</div>`;
    bg.addEventListener("click", (e) => { if (e.target === bg) bg.remove(); });
    document.body.appendChild(bg);
    return bg;
  },
  header(active, roleTag) {
    const links = [["fan.html", "Fan app"], ["organizer.html", "Organizer"], ["staff.html", "Door staff"], ["ops.html", "Platform & PSP"]];
    document.body.insertAdjacentHTML("afterbegin", `<header class="top"><a class="brand" href="/">Fair<span>Seat</span></a>
      ${roleTag ? `<span class="role-tag">${roleTag}</span>` : ""}
      <nav class="links">${links.map(([h, l]) => `<a href="${h}" class="${h === active ? "active" : ""}">${l}</a>`).join("")}</nav></header>`);
  },
};
