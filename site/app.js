"use strict";

/* =====================================================================
   MKD-WiFi Network Control — front-end
   Talks only to the isolated MKD Edge Function (/functions/v1/mkd).
   ===================================================================== */
const API = "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd";
const SID_KEY = "mkd_sid";
const USER_KEY = "mkd_user";
const $ = (id) => document.getElementById(id);

let sid = sessionStorage.getItem(SID_KEY) || "";

const state = {
  networks: [],
  subscription: null,
  view: "cards",
  net: { slug: "", page: 1, pages: 1, status: "all", search: "" },
  pos: { slug: "", page: 1, pages: 1, status: "all", search: "", data: null, busy: false, req: 0 },
  timers: { overview: null, net: null, pos: null },
};

/* ------------------------------ formatting ------------------------------ */
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function money(n) {
  return "₦" + Math.round(Number(n) || 0).toLocaleString("en-NG");
}
function when(iso, withYear = false) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const opts = { timeZone: "Africa/Lagos", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true };
  if (withYear) opts.year = "numeric";
  try { return d.toLocaleString("en-NG", opts); } catch (_) { return d.toISOString(); }
}
function whenDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-NG", { timeZone: "Africa/Lagos", day: "2-digit", month: "short", year: "numeric" });
}
function clockNow() {
  return new Date().toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit", hour12: true });
}
function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}
function timeLeft(iso) {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff)) return "";
  const a = Math.abs(diff);
  const txt = a < 60000 ? "<1m" : a < 3600000 ? Math.floor(a / 60000) + "m" : a < 86400000 ? Math.floor(a / 3600000) + "h" : Math.floor(a / 86400000) + "d";
  return diff > 0 ? "in " + txt : "ended " + txt + " ago";
}
function statCard(cls, label, value, sub) {
  return `<div class="stat ${cls}"><label>${esc(label)}</label><b>${value}</b><small>${esc(sub)}</small></div>`;
}
function emptyRow(colspan, message) {
  return `<tr><td colspan="${colspan}" class="empty-row"><div class="empty-row__inner">${esc(message)}</div></td></tr>`;
}

/* ------------------------------ feedback / auth ------------------------------ */
let toastTimer = null;
function notify(msg) {
  const t = $("toast");
  t.textContent = String(msg || "");
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3000);
}

function resetPwToggles() {
  document.querySelectorAll(".pw-toggle").forEach((btn) => {
    const input = $(btn.dataset.target);
    if (input) input.type = "password";
    btn.classList.remove("is-visible");
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", "Show password");
    btn.title = "Show password";
  });
}
document.querySelectorAll(".pw-toggle").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = $(btn.dataset.target);
    if (!input) return;
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    btn.classList.toggle("is-visible", show);
    btn.setAttribute("aria-pressed", show ? "true" : "false");
    btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
    btn.title = show ? "Hide password" : "Show password";
    try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); }
  });
});

function clearTimers() {
  Object.keys(state.timers).forEach((k) => {
    if (state.timers[k]) clearInterval(state.timers[k]);
    state.timers[k] = null;
  });
}
function resetPosState() {
  state.pos = { slug: "", page: 1, pages: 1, status: "all", search: "", data: null, busy: false, req: 0 };
}
function endSession(message = "") {
  clearTimers();
  sid = "";
  sessionStorage.removeItem(SID_KEY);
  sessionStorage.removeItem(USER_KEY);
  closeConfirm();
  $("pwModal").classList.add("hidden");
  resetPosState();
  state.net = { slug: "", page: 1, pages: 1, status: "all", search: "" };
  state.view = "cards";
  state.networks = [];
  state.subscription = null;
  $("appView").classList.add("hidden");
  $("payView").classList.add("hidden");
  $("loginView").classList.remove("hidden");
  $("loginErr").textContent = message || "";
  $("p").value = "";
  $("sideSubLine").textContent = "Subscription loading…";
  $("payErr").textContent = "";
  resetPwToggles();
  try { $("u").focus(); } catch (_) {}
}

async function api(path, opts = {}) {
  const headers = { Accept: "application/json", ...(opts.headers || {}) };
  if (sid) headers["x-session-id"] = sid;
  let res;
  try {
    res = await fetch(API + path, { ...opts, headers });
  } catch (_) {
    const err = new Error("Network error. Check your connection and try again.");
    err.status = 0;
    throw err;
  }
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (res.status === 401) {
    endSession("Your session has ended. Sign in again.");
    const err = new Error("unauthorized");
    err.status = 401;
    throw err;
  }
  if (res.status === 402) {
    showPay(data && typeof data === "object" ? data : {}, false);
    const err = new Error("subscription");
    err.status = 402;
    err.code = "subscription";
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data?.error || "Request failed (" + res.status + ")");
    err.status = res.status;
    throw err;
  }
  return data;
}

function showView(name) {
  state.view = name;
  ["cards", "network", "pos"].forEach((v) => {
    const el = $(v + "View");
    if (el) el.classList.toggle("hidden", v !== name);
  });
  $("sideOverview").classList.toggle("is-active", name === "cards" || name === "network");
  $("sidePos").classList.toggle("is-active", name === "pos");
  $("sideSub").classList.remove("is-active");
  window.scrollTo({ top: 0, behavior: "smooth" });
}
function touchLast(label = "Updated") {
  $("sideLast").textContent = label + " at " + clockNow();
  $("sideStatus").textContent = "Connected";
}

/* ------------------------------ subscription gate ------------------------------ */
function showPay(data = {}, canBack = false) {
  clearTimers();
  closeConfirm();
  $("pwModal").classList.add("hidden");
  const active = data?.active === true;
  const amount = Number(data?.amount_due ?? data?.monthly_amount ?? 5000);
  const configured = data?.configured !== false;
  $("payTitle").textContent = active ? "Subscription active" : (data?.status === "locked" ? "Subscription locked" : "Subscription due");
  $("payLead").textContent = active
    ? "Your MKD dashboard and network are active. You can renew early — a confirmed payment extends access to the next 1st of the month."
    : "The MKD dashboard is locked until the monthly subscription is paid. Access unlocks automatically as soon as Squad confirms payment.";
  $("payAmount").textContent = money(amount);
  const meta = [];
  if (active) meta.push(["Active until", data?.paid_until ? when(data.paid_until, true) : "—"]);
  else meta.push(["Due since", data?.paid_until ? when(data.paid_until, true) : "—"]);
  meta.push(["Billing cycle", "1st of every month, 00:00 WAT"]);
  meta.push(["Grace period", "None"]);
  if (!configured) meta.push(["Payment status", "Not configured"]);
  $("payMeta").innerHTML = meta.map(([k, v]) => `<div><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
  $("payBtn").textContent = active ? "Renew early · " + money(amount) : "Pay " + money(amount) + " with Squad";
  $("payBtn").disabled = !configured;
  $("payErr").textContent = configured ? "" : "Payment provider is not configured. Contact the administrator.";
  $("payEmail").value = "";
  $("payBack").classList.toggle("hidden", !canBack);
  $("payRefresh").classList.toggle("hidden", active);
  $("appView").classList.add("hidden");
  $("loginView").classList.add("hidden");
  $("payView").classList.remove("hidden");
  $("sideOverview").classList.remove("is-active");
  $("sidePos").classList.remove("is-active");
  $("sideSub").classList.add("is-active");
  window.scrollTo({ top: 0 });
}
function renderSubscriptionLine(sub) {
  const el = $("sideSubLine");
  if (!el) return;
  if (!sub) { el.textContent = "Subscription status unavailable"; return; }
  const due = sub.paid_until ? whenDate(sub.paid_until) : "—";
  el.textContent = sub.active
    ? "Subscription active to " + due
    : "Subscription due since " + due;
}

/* ------------------------------ login ------------------------------ */
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("loginBtn");
  const err = $("loginErr");
  const username = $("u").value.trim();
  const password = $("p").value;
  err.textContent = "";
  if (!username || !password) { err.textContent = "Username and password are required."; return; }
  btn.disabled = true;
  btn.textContent = "Signing in…";
  let nextSid = "";
  try {
    const res = await fetch(API + "/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ username, password }),
    });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok || !data.success) throw new Error(data.error || "Sign in failed");
    nextSid = data.sessionId;
    sid = nextSid;
    sessionStorage.setItem(SID_KEY, sid);
    sessionStorage.setItem(USER_KEY, data.username || username);
    $("p").value = "";
    $("loginView").classList.add("hidden");
    await boot();
  } catch (ex) {
    if (ex.status === 402 || ex.code === "subscription") {
      // Subscription gate is displayed by api()/showPay; keep the session for payment.
    } else {
      if (sid) endSession("");
      err.textContent = ex.message === "unauthorized" ? "Your session has ended. Sign in again." : (ex.message || "Sign in failed");
      $("loginView").classList.remove("hidden");
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Enter control room";
  }
});

$("sideLogout").addEventListener("click", async () => {
  try { await api("/api/logout", { method: "POST" }); } catch (_) {}
  endSession("");
});

/* ------------------------------ boot / overview ------------------------------ */
function startOverviewTimer() {
  if (state.timers.overview) clearInterval(state.timers.overview);
  state.timers.overview = setInterval(() => {
    if (state.view === "cards" && !document.hidden) refreshOverview(true);
  }, 30000);
}

async function boot() {
  clearTimers();
  closeConfirm();
  $("pwModal").classList.add("hidden");
  resetPwToggles();
  const d = await api("/api/networks");
  state.networks = Array.isArray(d.networks) ? d.networks : [];
  state.subscription = d.subscription || null;
  $("sideUser").textContent = sessionStorage.getItem(USER_KEY) || "MKD admin";
  $("sideStatus").textContent = "Connected";
  renderSubscriptionLine(state.subscription);
  state.net = { slug: "", page: 1, pages: 1, status: "all", search: "" };
  resetPosState();
  $("payView").classList.add("hidden");
  $("appView").classList.remove("hidden");
  $("loginView").classList.add("hidden");
  renderOverview();
  showView("cards");
  touchLast("Overview loaded");
  startOverviewTimer();
}

function renderOverview() {
  const nets = state.networks;
  const totalLifetime = nets.reduce((a, n) => a + Number(n.revenue_lifetime_total ?? n.revenue_lifetime ?? 0), 0);
  const posSaved = nets.reduce((a, n) => a + Number(n.pos_total || 0), 0);
  const posOnline = nets.reduce((a, n) => a + Number(n.pos_online || 0), 0);
  const posActive = nets.reduce((a, n) => a + Number(n.pos_active || 0), 0);

  $("cardsSub").textContent = nets.length + " network" + (nets.length === 1 ? "" : "s") +
    " · voucher mirror and POS register · " + money(totalLifetime) + " all-time";
  $("overviewSummary").innerHTML = `
    <div class="sum-item"><span>POS devices saved</span><b>${posSaved}</b></div>
    <div class="sum-item"><span>POS online now</span><b class="green">${posOnline}</b></div>
    <div class="sum-item"><span>Active paid POS</span><b class="mint">${posActive}</b></div>
    <div class="sum-item"><span>All-time revenue</span><b class="gold">${money(totalLifetime)}</b></div>`;

  const grid = $("cardsGrid");
  if (!nets.length) {
    grid.innerHTML = '<div class="empty-state">No MKD network is configured yet.<br>Add the MKD-WiFi network row, then refresh.</div>';
    return;
  }
  grid.innerHTML = nets.map((n) => {
    const fresh = n.last_sync && (Date.now() - new Date(n.last_sync).getTime() < 10 * 60 * 1000);
    const dot = fresh ? "live" : (n.last_sync ? "stale" : "off");
    const voucherToday = Number(n.revenue_today || 0);
    const posToday = Number(n.pos_revenue_today || 0);
    const lifetime = Number(n.revenue_lifetime_total ?? n.revenue_lifetime ?? 0);
    const posBlock = n.pos_enabled ? `
      <div class="net-section">
        <div class="net-section__head"><span>POS clients</span><small>${money(n.pos_price)} / 30 days · ${n.pos_pending} pending</small></div>
        <div class="metrics">
          <div class="metric"><b style="color:var(--green)">${Number(n.pos_online || 0)}</b><span>Online</span></div>
          <div class="metric"><b style="color:var(--mint)">${Number(n.pos_active || 0)}</b><span>Paid</span></div>
          <div class="metric"><b style="color:var(--gold)">${Number(n.pos_pending || 0)}</b><span>Pending</span></div>
          <div class="metric"><b>${Number(n.pos_total || 0)}</b><span>Saved</span></div>
        </div>
      </div>` : `
      <div class="net-section">
        <div class="net-section__head"><span>POS clients</span><small>disabled</small></div>
      </div>`;
    return `
      <article class="net-card" data-slug="${esc(n.slug)}" tabindex="0" role="button" aria-label="Open ${esc(n.name)}">
        <div class="net-top">
          <div>
            <div class="net-name">${esc(n.name)}${n.pos_enabled ? '<span class="pos-badge">POS</span>' : ""}</div>
            <div class="net-sync"><span class="dot ${dot}"></span>${n.last_sync ? "Voucher sync " + ago(n.last_sync) : "Waiting for first voucher sync"}</div>
          </div>
          <div class="net-arrow" aria-hidden="true">→</div>
        </div>
        <div class="net-section">
          <div class="net-section__head"><span>Hotspot vouchers</span><small>${Number(n.unused || 0)} unused</small></div>
          <div class="metrics">
            <div class="metric"><b style="color:var(--green)">${Number(n.online || 0)}</b><span>Online</span></div>
            <div class="metric"><b>${Number(n.active || 0)}</b><span>Active</span></div>
            <div class="metric"><b style="color:var(--coral)">${Number(n.expired || 0)}</b><span>Expired</span></div>
            <div class="metric"><b style="color:var(--sky)">${Number(n.total || 0)}</b><span>Total</span></div>
          </div>
        </div>
        ${posBlock}
        <div class="net-foot">
          <span>Today <strong>${money(voucherToday + posToday)}</strong></span>
          <span class="alltime">All-time ${money(lifetime)}</span>
        </div>
      </article>`;
  }).join("");

  grid.querySelectorAll(".net-card").forEach((el) => {
    const open = () => openNetwork(el.dataset.slug);
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); }
    });
  });
}

async function refreshOverview(quiet = false) {
  try {
    const d = await api("/api/networks");
    state.networks = Array.isArray(d.networks) ? d.networks : [];
    if (state.view === "cards") renderOverview();
    touchLast("Overview refreshed");
  } catch (ex) {
    if (ex.status !== 401 && !quiet) notify(ex.message || "Could not refresh overview");
  }
}

async function goOverview() {
  clearTimers();
  state.net = { slug: "", page: 1, pages: 1, status: "all", search: "" };
  resetPosState();
  showView("cards");
  await refreshOverview(false);
  if (state.view === "cards") startOverviewTimer();
}
$("sideOverview").addEventListener("click", () => { goOverview(); });

/* ------------------------------ network view ------------------------------ */
const PLAN_NAMES = { "24hr": "Daily", "3d": "3-Day", "5d": "5-Day", "7d": "Weekly", "14d": "2-Week", "30d": "Monthly", "6h": "6-Hour" };
function planName(p) { return PLAN_NAMES[p] || p || "—"; }
function statusPill(u) {
  if (u.used === false) return '<span class="pill unused">Unused</span>';
  if (u.online) return '<span class="pill online">Online</span>';
  const ended = u.expires_at && new Date(u.expires_at).getTime() <= Date.now();
  if (u.status === "expired" || ended) return '<span class="pill expired">Expired</span>';
  return '<span class="pill active">Active</span>';
}

async function openNetwork(slug) {
  clearTimers();
  resetPosState();
  state.net = { slug, page: 1, pages: 1, status: "all", search: "" };
  $("search").value = "";
  $("search").readOnly = true;
  searchTyped = false;
  document.querySelectorAll("#statusTabs .tab").forEach((t) => t.classList.toggle("is-active", t.dataset.status === "all"));
  $("netTitle").textContent = "Loading…";
  $("netSub").textContent = "";
  $("netActions").classList.add("hidden");
  $("netStats").innerHTML = "";
  $("usersBody").innerHTML = emptyRow(6, "Loading hotspot users…");
  $("activityList").innerHTML = "";
  $("pageInfo").textContent = "—";
  showView("network");
  await refreshNetwork(slug, false);
  if (state.view === "network" && state.net.slug === slug) {
    state.timers.net = setInterval(() => {
      if (state.view === "network" && state.net.slug === slug && !document.hidden) refreshNetwork(slug, true);
    }, 60000);
  }
}

async function refreshNetwork(slug, quiet = false) {
  try {
    const d = await api("/api/network/" + encodeURIComponent(slug));
    if (state.view !== "network" || state.net.slug !== slug) return;
    const n = d.network, s = d.stats;
    const fresh = n.last_sync && (Date.now() - new Date(n.last_sync).getTime() < 10 * 60 * 1000);
    $("netTitle").textContent = n.name;
    $("netSub").innerHTML = `<span class="dot ${fresh ? "live" : (n.last_sync ? "stale" : "off")}"></span>` +
      (n.last_sync ? "Last voucher sync " + esc(ago(n.last_sync)) : "Waiting for first voucher sync");
    $("netActions").classList.toggle("hidden", !n.pos_enabled);
    $("netStats").innerHTML =
      statCard("online", "Online now", Number(s.online), "seen in the last 3 minutes") +
      statCard("active", "Active", Number(s.active), "valid vouchers") +
      statCard("expired", "Expired", Number(s.expired), "ended vouchers") +
      statCard("total", "Total", Number(s.total), "all vouchers") +
      statCard("pending", "Unused", Number(s.unused), "not logged in yet") +
      statCard("day", "Today", money(s.revenue_today), "voucher revenue") +
      statCard("week", "Last 7 days", money(s.revenue_week), "rolling window") +
      statCard("month", "This month", money(s.revenue_month), "since the 1st") +
      statCard("lifetime", "Lifetime", money(s.revenue_lifetime), "voucher revenue, kept forever");
    touchLast("Network refreshed");
    if (!quiet) {
      await loadUsers(1);
      await loadActivity();
    }
  } catch (ex) {
    if (ex.status !== 401 && !quiet) notify(ex.message || "Could not load network");
  }
}

async function loadUsers(page) {
  const slug = state.net.slug;
  if (!slug) return;
  state.net.page = Math.max(1, page);
  const q = new URLSearchParams({
    page: String(state.net.page), limit: "25", status: state.net.status, search: state.net.search,
  });
  try {
    const d = await api(`/api/network/${encodeURIComponent(slug)}/users?${q}`);
    if (state.view !== "network" || state.net.slug !== slug) return;
    state.net.pages = Math.max(1, Number(d.pages || 1));
    const rows = Array.isArray(d.data) ? d.data : [];
    $("usersBody").innerHTML = rows.length ? rows.map((u) => `
      <tr>
        <td class="name">${esc(u.username)}</td>
        <td><span class="plan-tag">${esc(planName(u.plan))}</span></td>
        <td class="mono">${esc(u.mac || "—")}</td>
        <td>${statusPill(u)}</td>
        <td>${u.expires_at ? esc(when(u.expires_at, true)) : "—"}</td>
        <td>${u.last_seen ? esc(ago(u.last_seen)) : "—"}</td>
      </tr>`).join("") : emptyRow(6, "No hotspot users match this view.");
    const total = Number(d.total || 0);
    const size = 25;
    $("pageInfo").textContent = total
      ? `${(state.net.page - 1) * size + 1}–${Math.min(state.net.page * size, total)} of ${total}`
      : "0 users";
    $("prevPage").disabled = state.net.page <= 1;
    $("nextPage").disabled = state.net.page >= state.net.pages;
  } catch (ex) {
    if (ex.status !== 401) notify(ex.message || "Could not load hotspot users");
  }
}

async function loadActivity() {
  const slug = state.net.slug;
  if (!slug) return;
  try {
    const d = await api(`/api/network/${encodeURIComponent(slug)}/activity`);
    if (state.view !== "network" || state.net.slug !== slug) return;
    const rows = Array.isArray(d.data) ? d.data : [];
    $("activityList").innerHTML = rows.length ? rows.map((a) => {
      const icon = a.level === "pos" ? "₦" : (a.level === "sync" ? "↻" : "•");
      const cls = a.level === "pos" ? "ok" : (a.level === "sync" ? "" : "warn");
      return `<div class="act">
        <div class="act-ic ${cls}">${icon}</div>
        <div><div class="act-msg">${esc(a.message)}</div><div class="act-time">${esc(when(a.created_at, true))}</div></div>
      </div>`;
    }).join("") : '<div class="empty-state" style="padding:26px 14px;font-size:12px">No activity yet.</div>';
  } catch (_) {}
}

$("backBtn").addEventListener("click", () => { goOverview(); });
$("prevPage").addEventListener("click", () => { if (state.net.page > 1) loadUsers(state.net.page - 1); });
$("nextPage").addEventListener("click", () => { if (state.net.page < state.net.pages) loadUsers(state.net.page + 1); });

let searchTimer = null;
let searchTyped = false;
const userSearch = $("search");
userSearch.addEventListener("keydown", (e) => {
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End", "Tab", "Escape", "Shift", "Control", "Alt", "Meta"].includes(e.key)) return;
  searchTyped = true;
  userSearch.readOnly = false;
});
userSearch.addEventListener("paste", () => { searchTyped = true; userSearch.readOnly = false; });
userSearch.addEventListener("focus", () => {
  userSearch.readOnly = false;
  if (!searchTyped && userSearch.value) {
    userSearch.value = "";
    state.net.search = "";
    if (state.view === "network" && state.net.slug) loadUsers(1);
  }
});
userSearch.addEventListener("input", (e) => {
  if (!searchTyped) { e.target.value = ""; return; }
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (state.view !== "network" || !state.net.slug) return;
    state.net.search = e.target.value.trim();
    loadUsers(1);
  }, 350);
});
document.querySelectorAll("#statusTabs .tab").forEach((t) => t.addEventListener("click", () => {
  document.querySelectorAll("#statusTabs .tab").forEach((x) => x.classList.remove("is-active"));
  t.classList.add("is-active");
  state.net.status = t.dataset.status;
  if (state.view === "network" && state.net.slug) loadUsers(1);
}));

/* ------------------------------ POS view ------------------------------ */
function stopPosTimer() {
  if (state.timers.pos) clearInterval(state.timers.pos);
  state.timers.pos = null;
}

async function openPos(slug) {
  clearTimers();
  state.pos = { slug, page: 1, pages: 1, status: "all", search: "", data: null, busy: false, req: 0 };
  $("posSearch").value = "";
  document.querySelectorAll("#posTabs .tab").forEach((t) => t.classList.toggle("is-active", t.dataset.status === "all"));
  $("posTitle").textContent = "POS Clients";
  $("posSub").textContent = "Loading…";
  $("posStats").innerHTML = "";
  $("posBody").innerHTML = emptyRow(6, "Loading POS clients…");
  $("posPayBody").innerHTML = emptyRow(7, "Loading payments…");
  showView("pos");
  await loadPos(1, false);
  if (state.view === "pos" && state.pos.slug === slug) {
    stopPosTimer();
    state.timers.pos = setInterval(() => {
      if (state.view === "pos" && state.pos.slug === slug && !state.pos.busy && !document.hidden) loadPos(state.pos.page, true);
    }, 12000);
  }
}

async function openPosFromSidebar() {
  if (state.view === "pos" && state.pos.slug) return;
  let slug = state.pos.slug || (state.view === "network" ? state.net.slug : "");
  if (!slug && state.networks.length === 1) slug = state.networks[0].slug;
  if (!slug) { notify("Open a network first, then choose POS Clients."); return; }
  const net = state.networks.find((n) => n.slug === slug);
  if (net && !net.pos_enabled) { notify("POS is not enabled for this network."); return; }
  await openPos(slug);
}
$("sidePos").addEventListener("click", () => { openPosFromSidebar(); });

async function loadPos(page = 1, quiet = false) {
  const slug = state.pos.slug;
  if (!slug) return;
  if (quiet && state.pos.busy) return;
  state.pos.busy = true;
  const req = (state.pos.req = (state.pos.req || 0) + 1);
  const q = new URLSearchParams({
    page: String(Math.max(1, page)), limit: "20", status: state.pos.status, search: state.pos.search,
  });
  if (!quiet) $("posBody").innerHTML = emptyRow(6, "Loading POS clients…");
  try {
    const d = await api(`/api/network/${encodeURIComponent(slug)}/pos?${q}`);
    if (state.view !== "pos" || state.pos.slug !== slug || state.pos.req !== req) return;
    state.pos.data = d;
    state.pos.page = Math.max(1, Number(d.page || page));
    state.pos.pages = Math.max(1, Number(d.pages || 1));
    renderPos(d, quiet);
    touchLast("POS register refreshed");
  } catch (ex) {
    if (ex.status !== 401 && !quiet) notify(ex.message || "Could not load POS clients");
  } finally {
    if (state.pos.req === req) state.pos.busy = false;
  }
}

function renderPos(d, quiet = false) {
  const n = d.network, s = d.stats;
  $("posTitle").textContent = n.name + " · POS Clients";
  const fresh = n.pos_last_sync && (Date.now() - new Date(n.pos_last_sync).getTime() < 2 * 60 * 1000);
  $("posSub").innerHTML = `<span class="dot ${fresh ? "live" : (n.pos_last_sync ? "stale" : "off")}"></span>` +
    (n.pos_last_sync ? "Router sync " + esc(ago(n.pos_last_sync)) : "Waiting for router sync") +
    " · " + money(n.pos_price) + " per 30 days · " + Number(d.total || 0) + " saved client" + (Number(d.total || 0) === 1 ? "" : "s");

  const priceEl = $("posPriceInput");
  if (document.activeElement !== priceEl) priceEl.value = n.pos_price;

  $("posStats").innerHTML =
    statCard("total", "Total clients", Number(s.total || 0), "saved permanently") +
    statCard("online", "Online now", Number(s.online || 0), "seen in the last 3 minutes") +
    statCard("active", "Active paid", Number(s.active || 0), "internet allowed") +
    statCard("pending", "Pending", Number(s.pending || 0), "not activated yet") +
    statCard("expired", "Expired", Number(s.expired || 0), "30 days ended") +
    statCard("stopped", "Stopped", Number(s.stopped || 0), "manually cut off") +
    statCard("day", "Today", money(s.revenue_today), "POS payments") +
    statCard("month", "This month", money(s.revenue_month), "POS payments") +
    statCard("lifetime", "All-time revenue", money(s.revenue_lifetime), "POS income, kept forever");

  const statusLabel = { active: "Active", pending: "Pending", expired: "Expired", stopped: "Stopped" };
  const editing = document.activeElement && $("posBody").contains(document.activeElement) &&
    document.activeElement.classList.contains("pos-name");

  if (!(quiet && editing)) {
    const priceLabel = n.pos_price ? " · " + money(n.pos_price) : "";
    const rows = Array.isArray(d.clients) ? d.clients : [];
    $("posBody").innerHTML = rows.length ? rows.map((c) => {
      const label = c.display_name || c.hostname || "Unnamed device";
      const expCell = c.status === "stopped"
        ? `—<div class="subline">stopped ${esc(c.stopped_at ? ago(c.stopped_at) : "")}</div>`
        : (c.expires_at
          ? `${esc(when(c.expires_at, true))}<div class="subline">${esc(timeLeft(c.expires_at))}</div>`
          : '—<div class="subline">not activated</div>');
      const actions = c.status === "active"
        ? `<button type="button" class="btn-mini primary" data-act="activate">Renew +30d${esc(priceLabel)}</button>` +
          `<button type="button" class="btn-mini danger" data-act="stop">Stop</button>`
        : `<button type="button" class="btn-mini primary" data-act="activate">Activate${esc(priceLabel)}</button>`;
      return `<tr data-mac="${esc(c.mac)}">
        <td>
          <div class="device-cell">
            <input class="pos-name" data-mac="${esc(c.mac)}" value="${esc(c.display_name || "")}" placeholder="${esc(c.hostname || "Add name")}" maxlength="60" autocomplete="off" spellcheck="false" aria-label="Client name for ${esc(c.mac)}">
            <button type="button" class="btn-mini" data-act="rename">Save</button>
          </div>
          <div class="subline"><span class="mono">${esc(c.mac)}</span>${c.hostname ? " · " + esc(c.hostname) : ""}${c.display_name ? "" : ' · <span style="color:var(--gold)">unnamed</span>'}</div>
        </td>
        <td class="mono">${esc(c.ip || "—")}</td>
        <td><span class="pill ${esc(c.status)}">${esc(statusLabel[c.status] || c.status)}</span>${c.online ? ' <span class="pill online">Online</span>' : ""}</td>
        <td>${expCell}</td>
        <td>${c.last_seen ? esc(ago(c.last_seen)) : "never"}</td>
        <td><div class="act-btns">${actions}</div></td>
      </tr>`;
    }).join("") : emptyRow(6, (state.pos.search || state.pos.status !== "all")
        ? "No POS clients match this filter."
        : "No POS clients yet. Once the router sync runs, every device on the POS VLAN is saved here automatically — even before activation.");

    const total = Number(d.total || 0);
    const size = 20;
    $("posPageInfo").textContent = total
      ? `${(state.pos.page - 1) * size + 1}–${Math.min(state.pos.page * size, total)} of ${total}`
      : "0 clients";
    $("posPrev").disabled = state.pos.page <= 1;
    $("posNext").disabled = state.pos.page >= Math.max(1, Number(d.pages || 1));
  }

  const pays = Array.isArray(d.payments) ? d.payments : [];
  $("posPayBody").innerHTML = pays.length ? pays.map((p) => `
    <tr>
      <td>${esc(when(p.paid_at, true))}</td>
      <td class="name">${esc(p.name || "Unnamed device")}</td>
      <td class="mono">${esc(p.mac)}</td>
      <td>${p.kind === "renewal" ? "Renewal" : "Activation"} · 30d</td>
      <td style="color:var(--green);font-weight:700">${esc(money(p.amount))}</td>
      <td>${esc(when(p.new_expires_at, true))}</td>
      <td>${esc(p.recorded_by || "dashboard")}</td>
    </tr>`).join("") : emptyRow(7, "No payments recorded yet.");
}

function posClientByMac(mac) {
  const data = state.pos.data;
  return data && Array.isArray(data.clients) ? data.clients.find((c) => c.mac === mac) : null;
}

let confirmAction = null;
function openConfirm({ title, text, kv, okLabel, danger = false, onOk }) {
  $("confirmTitle").textContent = title;
  $("confirmText").textContent = text;
  $("confirmErr").textContent = "";
  $("confirmKv").innerHTML = (kv || []).map(([k, v]) => `<div><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
  const ok = $("confirmOk");
  ok.textContent = okLabel || "Confirm";
  ok.className = "btn " + (danger ? "btn-danger" : "btn-primary");
  ok.disabled = false;
  confirmAction = onOk;
  $("confirmModal").classList.remove("hidden");
}
function closeConfirm() {
  $("confirmModal").classList.add("hidden");
  confirmAction = null;
}
$("confirmCancel").addEventListener("click", closeConfirm);
$("confirmModal").addEventListener("click", (e) => { if (e.target === $("confirmModal")) closeConfirm(); });
$("confirmOk").addEventListener("click", async () => {
  const fn = confirmAction;
  if (!fn) return;
  const btn = $("confirmOk");
  btn.disabled = true;
  $("confirmErr").textContent = "";
  try {
    await fn();
    closeConfirm();
  } catch (ex) {
    $("confirmErr").textContent = ex.message || "Request failed";
    btn.disabled = false;
  }
});

function posActivate(c) {
  const price = Number(state.pos.data?.network?.pos_price ?? 0);
  const label = c.display_name || c.hostname || c.mac;
  const active = c.status === "active" && c.expires_at && new Date(c.expires_at).getTime() > Date.now();
  const stopped = c.status === "stopped";
  const baseMs = active ? new Date(c.expires_at).getTime() : Date.now();
  const newExp = new Date(baseMs + 30 * 86400000).toISOString();
  openConfirm({
    title: active ? "Renew POS client" : "Activate POS client",
    text: active
      ? "Confirm payment received. 30 days will be added on top of this client's current expiry."
      : (stopped
        ? "Confirm payment received. This client was stopped, so activation starts a fresh 30 days from now."
        : "Confirm payment received. Internet access starts now for 30 days."),
    kv: [
      ["Client", label],
      ["Device ID", c.mac],
      ["Amount", money(price)],
      ["Duration", "30 days"],
      ["New expiry", when(newExp, true)],
    ],
    okLabel: (active ? "Confirm renewal" : "Confirm activation") + (price ? " · " + money(price) : ""),
    onOk: async () => {
      const d = await api(`/api/network/${encodeURIComponent(state.pos.slug)}/pos/activate`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mac: c.mac }),
      });
      notify(`${d.name || label} ${d.kind === "renewal" ? "renewed" : "activated"} until ${when(d.expires_at, true)}`);
      await loadPos(state.pos.page, true);
    },
  });
}

function posStop(c) {
  const label = c.display_name || c.hostname || c.mac;
  openConfirm({
    title: "Stop POS client",
    text: "Stop internet for this client now? Remaining paid time is forfeited. Activating again later starts a fresh 30 days from now.",
    kv: [
      ["Client", label],
      ["Device ID", c.mac],
      ["Current expiry", c.expires_at ? when(c.expires_at, true) : "—"],
    ],
    okLabel: "Stop internet now",
    danger: true,
    onOk: async () => {
      const d = await api(`/api/network/${encodeURIComponent(state.pos.slug)}/pos/stop`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mac: c.mac, reason: "Stopped from dashboard" }),
      });
      notify(`${d.name || label} stopped — internet access cut off`);
      await loadPos(state.pos.page, true);
    },
  });
}

async function posRename(btn) {
  const tr = btn.closest("tr");
  const input = tr ? tr.querySelector(".pos-name") : null;
  if (!tr || !input) return;
  const mac = tr.dataset.mac;
  const name = input.value.trim();
  btn.disabled = true;
  try {
    const d = await api(`/api/network/${encodeURIComponent(state.pos.slug)}/pos/rename`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mac, name }),
    });
    notify(d.display_name ? "Client name saved" : "Client name cleared");
    await loadPos(state.pos.page, true);
  } catch (ex) {
    notify(ex.message || "Could not save name");
    btn.disabled = false;
  }
}

$("posBody").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const tr = btn.closest("tr");
  const c = tr ? posClientByMac(tr.dataset.mac) : null;
  if (!c) return;
  if (btn.dataset.act === "rename") posRename(btn);
  else if (btn.dataset.act === "activate") posActivate(c);
  else if (btn.dataset.act === "stop") posStop(c);
});
$("posBody").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !e.target.classList.contains("pos-name")) return;
  e.preventDefault();
  const tr = e.target.closest("tr");
  const btn = tr ? tr.querySelector('button[data-act="rename"]') : null;
  if (btn) posRename(btn);
});

let posSearchTimer = null;
$("posSearch").addEventListener("input", (e) => {
  clearTimeout(posSearchTimer);
  posSearchTimer = setTimeout(() => {
    if (state.view !== "pos" || !state.pos.slug) return;
    state.pos.search = e.target.value.trim();
    loadPos(1, true);
  }, 300);
});
document.querySelectorAll("#posTabs .tab").forEach((t) => t.addEventListener("click", () => {
  document.querySelectorAll("#posTabs .tab").forEach((x) => x.classList.remove("is-active"));
  t.classList.add("is-active");
  state.pos.status = t.dataset.status;
  if (state.view === "pos" && state.pos.slug) loadPos(1, true);
}));
$("posPrev").addEventListener("click", () => { if (state.pos.data && state.pos.page > 1) loadPos(state.pos.page - 1, true); });
$("posNext").addEventListener("click", () => { if (state.pos.data && state.pos.page < state.pos.pages) loadPos(state.pos.page + 1, true); });
$("posBackBtn").addEventListener("click", () => { const slug = state.pos.slug; if (slug) openNetwork(slug); else goOverview(); });
$("posOpenBtn").addEventListener("click", () => { if (state.net.slug) openPos(state.net.slug); });

$("posPriceSave").addEventListener("click", () => {
  const raw = $("posPriceInput").value.trim();
  const price = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(price) || price < 0 || price > 1000000) {
    notify("Enter a whole naira price between 0 and 1,000,000.");
    return;
  }
  const old = Number(state.pos.data?.network?.pos_price ?? 0);
  if (price === old) { notify("Price is unchanged."); return; }
  openConfirm({
    title: "Change 30-day POS price",
    text: "Future activations and renewals will use the new price. Payments already recorded keep the amount that was actually paid.",
    kv: [["Current price", money(old)], ["New price", money(price)], ["Duration", "30 days"]],
    okLabel: "Save new price",
    onOk: async () => {
      const d = await api(`/api/network/${encodeURIComponent(state.pos.slug)}/pos/price`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ price }),
      });
      notify("30-day POS price set to " + money(d.pos_price));
      await loadPos(1, true);
    },
  });
});
$("posPriceInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); $("posPriceSave").click(); }
});

/* ------------------------------ subscription / pay ------------------------------ */
$("sideSub").addEventListener("click", async () => {
  try {
    const d = await api("/api/subscription/status");
    showPay(d, d.active === true);
  } catch (ex) {
    if (ex.status !== 401 && ex.status !== 402) notify(ex.message || "Could not load subscription status");
  }
});

$("payBtn").addEventListener("click", async () => {
  const btn = $("payBtn");
  const err = $("payErr");
  err.textContent = "";
  if (!sid) { endSession("Sign in to continue."); return; }
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Opening Squad checkout…";
  try {
    const d = await api("/api/subscription/initiate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: $("payEmail").value.trim() }),
    });
    if (!d?.checkout_url) throw new Error("Could not start checkout");
    window.location.href = d.checkout_url;
  } catch (ex) {
    if (ex.status !== 401 && ex.status !== 402) {
      err.textContent = ex.message || "Could not start checkout";
      btn.disabled = false;
      btn.textContent = label;
    }
  }
});

$("payRefresh").addEventListener("click", async () => {
  const btn = $("payRefresh");
  const err = $("payErr");
  err.textContent = "";
  btn.disabled = true;
  try {
    const res = await fetch(API + "/api/subscription/status", { headers: { Accept: "application/json" } });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || "Could not check payment status");
    if (d.active === true) {
      window.location.href = location.pathname + "?subscribed=1";
    } else {
      err.textContent = "Payment not confirmed yet. If you just paid, wait a few seconds and check again.";
    }
  } catch (ex) {
    err.textContent = ex.message || "Could not check payment status";
  } finally {
    btn.disabled = false;
  }
});

$("payBack").addEventListener("click", async () => {
  try {
    await boot();
  } catch (ex) {
    if (ex.status !== 402 && ex.status !== 401) notify(ex.message || "Could not reload dashboard");
  }
});

$("payLogout").addEventListener("click", async () => {
  try { await api("/api/logout", { method: "POST" }); } catch (_) {}
  endSession("");
});

/* ------------------------------ sidebar tools ------------------------------ */
$("sideRefresh").addEventListener("click", async () => {
  const btn = $("sideRefresh");
  btn.disabled = true;
  try {
    if (state.view === "pos" && state.pos.slug) {
      await loadPos(state.pos.page, false);
    } else if (state.view === "network" && state.net.slug) {
      await refreshNetwork(state.net.slug, false);
    } else {
      await refreshOverview(false);
    }
  } finally {
    btn.disabled = false;
  }
});

function openPwModal() {
  resetPwToggles();
  $("pwErr").textContent = "";
  $("pwCurrent").value = "";
  $("pwNew").value = "";
  $("pwModal").classList.remove("hidden");
  setTimeout(() => $("pwCurrent").focus(), 30);
}
$("sidePw").addEventListener("click", openPwModal);
$("topPwBtn").addEventListener("click", openPwModal);
$("pwCancel").addEventListener("click", () => $("pwModal").classList.add("hidden"));
$("pwModal").addEventListener("click", (e) => { if (e.target === $("pwModal")) $("pwModal").classList.add("hidden"); });
$("pwSave").addEventListener("click", async () => {
  const btn = $("pwSave");
  const err = $("pwErr");
  err.textContent = "";
  const currentPassword = $("pwCurrent").value;
  const newPassword = $("pwNew").value;
  if (!currentPassword || !newPassword) { err.textContent = "Enter your current and new password."; return; }
  if (newPassword.length < 8) { err.textContent = "New password must be at least 8 characters."; return; }
  btn.disabled = true;
  try {
    await api("/api/change-password", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword, newPassword }),
    });
    notify("Password changed. Other sessions were signed out.");
    $("pwModal").classList.add("hidden");
    $("pwCurrent").value = "";
    $("pwNew").value = "";
  } catch (ex) {
    if (ex.status !== 401) err.textContent = ex.message || "Could not change password";
  } finally {
    btn.disabled = false;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("confirmModal").classList.contains("hidden")) closeConfirm();
  if (!$("pwModal").classList.contains("hidden")) $("pwModal").classList.add("hidden");
});

/* ------------------------------ start ------------------------------ */
(async () => {
  const params = new URLSearchParams(location.search);
  const subscribed = params.get("subscribed");
  if (subscribed) history.replaceState({}, "", location.pathname);
  if (!sid) {
    $("loginView").classList.remove("hidden");
    try { $("u").focus(); } catch (_) {}
    return;
  }
  try {
    await boot();
    if (subscribed) setTimeout(() => notify("Payment confirmed — your MKD dashboard is unlocked."), 400);
  } catch (ex) {
    if (ex.status === 402 || ex.code === "subscription") {
      if (subscribed) {
        setTimeout(() => {
          const e = $("payErr");
          if (e && !$("payView").classList.contains("hidden")) {
            e.textContent = "Payment is still being confirmed. Wait a moment, then choose Check payment status.";
          }
        }, 250);
      }
      return;
    }
    if (ex.status !== 401) endSession("");
    $("loginView").classList.remove("hidden");
    $("loginErr").textContent = ex.message === "unauthorized" ? "Your session has ended. Sign in again." : (ex.message || "Could not load dashboard");
  }
})();
