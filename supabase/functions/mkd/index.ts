// =====================================================================
// MKD-WiFi dashboard — Supabase Edge Function (standalone)
// ---------------------------------------------------------------------
// Own admin login/sessions, own network, own voucher mirror, own POS
// clients and payments (all public.mkd_* objects). No other network's
// table is read or written by this function.
// =====================================================================

const enc = new TextEncoder();

const SB_URL = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const DASHBOARD_URL = Deno.env.get("MKD_DASHBOARD_URL") || "https://bawa.dreamhatcher.ink/";
const CORS_ORIGINS = (Deno.env.get("MKD_CORS_ORIGINS") ||
  "https://bawa.dreamhatcher.ink,http://localhost:8000,http://127.0.0.1:8000")
  .split(",").map((s) => s.trim()).filter(Boolean);
const DEFAULT_ORIGIN = "https://bawa.dreamhatcher.ink";
const MKD_SITE_ID = "mkd";
const MKD_PUBLIC_BASE = (Deno.env.get("MKD_PUBLIC_BASE_URL") ||
  "https://zmolotveyvkplfrgrqqw.supabase.co/functions/v1/mkd").replace(/\/$/, "");
const SQUAD_BASE = (Deno.env.get("MKD_SQUAD_BASE_URL") || Deno.env.get("SQUAD_BASE_URL") ||
  "https://api-d.squadco.com").replace(/\/$/, "");
// Shared Dream Hatcher Squad account, same secret names as the existing
// subscription setup. MKD-specific env vars win if they are ever added.
const SUB_SECRET = Deno.env.get("MKD_SUBSCRIPTION_SQUAD_SECRET_KEY") ||
  Deno.env.get("SUBSCRIPTION_SQUAD_SECRET_KEY") || Deno.env.get("SQUAD_SECRET_KEY") || "";
const SUB_EMAIL = Deno.env.get("MKD_SUB_EMAIL") || Deno.env.get("SUB_EMAIL") || "";
const CRON_KEY = Deno.env.get("MKD_CRON_API_KEY") || Deno.env.get("CRON_API_KEY") || "";
const SUB_FORWARD_URL = Deno.env.get("MKD_SUB_FORWARD_WEBHOOK_URL") || "";

// ---------- basic helpers ----------
function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function randHex(n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return hex(b);
}
function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") || "";
  const allow = CORS_ORIGINS.includes(origin) ? origin : DEFAULT_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Headers": "content-type,x-session-id,x-api-key",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(data: unknown, status = 200, req?: Request): Response {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (req) Object.assign(headers, corsHeaders(req));
  return new Response(JSON.stringify(data), { status, headers });
}
function text(data: string, status = 200): Response {
  return new Response(data, { status, headers: { "Content-Type": "text/plain" } });
}
function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
}

// ---------- PostgREST ----------
function sbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, ...extra };
}
async function sbGet(table: string, params: Record<string, string>): Promise<any[]> {
  const q = new URLSearchParams(params).toString();
  const r = await fetch(`${SB_URL}/rest/v1/${table}?${q}`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(`db ${table}: ${await r.text()}`);
  return await r.json();
}
async function sbPost(
  table: string,
  body: unknown,
  opts: { prefer?: string; onConflict?: string } = {},
): Promise<any> {
  const q = opts.onConflict ? `?on_conflict=${encodeURIComponent(opts.onConflict)}` : "";
  const r = await fetch(`${SB_URL}/rest/v1/${table}${q}`, {
    method: "POST",
    headers: sbHeaders({
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=representation",
    }),
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`db ${table}: ${await r.text()}`);
  const raw = await r.text();
  return raw ? JSON.parse(raw) : null;
}
async function sbPatch(tableQuery: string, body: unknown): Promise<void> {
  const r = await fetch(`${SB_URL}/rest/v1/${tableQuery}`, {
    method: "PATCH",
    headers: sbHeaders({ "Content-Type": "application/json", Prefer: "return=minimal" }),
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`db ${tableQuery}: ${await r.text()}`);
}
async function sbRpc(fn: string, args: Record<string, unknown> = {}): Promise<any> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: sbHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`rpc ${fn}: ${await r.text()}`);
  return await r.json();
}

// ---------- crypto ----------
async function sha256hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))));
}
function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function hmacSha512Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return hex(new Uint8Array(sig));
}
async function deriveBits(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256,
  );
  return new Uint8Array(bits);
}
async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]) || 150000;
  const salt = Uint8Array.from(atob(parts[2]), (c) => c.charCodeAt(0));
  const expected = Uint8Array.from(atob(parts[3]), (c) => c.charCodeAt(0));
  const actual = await deriveBits(password, salt, iterations);
  return safeEqual(actual, expected);
}
async function makePasswordHash(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const iterations = 150000;
  const bits = await deriveBits(password, salt, iterations);
  return `pbkdf2$${iterations}$${btoa(String.fromCharCode(...salt))}$${btoa(String.fromCharCode(...bits))}`;
}

// ---------- sessions (MKD-only session table) ----------
async function currentSession(req: Request): Promise<any | null> {
  const sid = req.headers.get("x-session-id") ||
    new URL(req.url).searchParams.get("sessionId") || "";
  if (!sid) return null;
  const rows = await sbGet("mkd_admin_sessions", {
    session_id: `eq.${sid}`,
    revoked: "eq.false",
    select: "*",
    limit: "1",
  });
  const s = rows[0];
  if (!s) return null;
  const now = Date.now();
  if (now - new Date(s.created_at).getTime() > 12 * 3600 * 1000) return null;
  if (now - new Date(s.last_activity).getTime() > 2 * 3600 * 1000) return null;
  const users = await sbGet("mkd_admin_users", {
    username: `eq.${s.username}`,
    select: "id,username,role",
    limit: "1",
  });
  if (!users[0]) return null;
  await sbPatch(`mkd_admin_sessions?session_id=eq.${encodeURIComponent(sid)}`, {
    last_activity: new Date().toISOString(),
  });
  return { ...s, role: users[0].role };
}

// ---------- network helpers ----------
async function activeNetworks(): Promise<any[]> {
  return await sbGet("mkd_networks", {
    status: "eq.active",
    select: "id,name,slug,last_sync,plan_prices,pos_enabled,pos_price,pos_last_sync",
    order: "name.asc",
  });
}
async function networkByKey(req: Request): Promise<any | null> {
  const key = req.headers.get("x-api-key") || "";
  if (!key) return null;
  const hash = await sha256hex(key);
  const rows = await sbGet("mkd_networks", { api_key_hash: `eq.${hash}`, select: "*", limit: "1" });
  return rows[0] || null;
}

// ---------- subscription (MKD-only, N5,000/month, due 1st 00:00 WAT) ----------
async function getSubscription(): Promise<any> {
  const rows = await sbGet("mkd_subscription", { id: "eq.1", select: "*", limit: "1" });
  if (!rows[0]) throw new Error("MKD subscription not configured");
  return rows[0];
}
function subscriptionActive(sub: any): boolean {
  return !!sub && sub.status === "active" && new Date(sub.paid_until).getTime() > Date.now();
}
function subscriptionAmount(sub: any): number {
  return Number(sub?.monthly_amount || 500000);
}
function subscriptionGate(sub: any): Record<string, unknown> {
  const amount = Math.round(subscriptionAmount(sub) / 100);
  return {
    success: false,
    error: "subscription_required",
    active: false,
    status: sub?.status === "locked" ? "locked" : "expired",
    paid_until: sub?.paid_until ?? null,
    monthly_amount: amount,
    amount_due: amount,
    billing_day: "1st of every month, 00:00 WAT",
    configured: !!SUB_SECRET,
  };
}
function subscriptionStatusPayload(sub: any): Record<string, unknown> {
  const active = subscriptionActive(sub);
  const amount = Math.round(subscriptionAmount(sub) / 100);
  return {
    site: MKD_SITE_ID,
    active,
    status: active ? "active" : (sub.status === "locked" ? "locked" : "expired"),
    paid_until: sub.paid_until,
    monthly_amount: amount,
    amount_due: amount,
    billing_day: "1st of every month, 00:00 WAT",
    start_at: "2027-02-01T00:00:00+01:00",
    grace: "none",
    configured: !!SUB_SECRET,
    server_time: new Date().toISOString(),
  };
}
function parseMeta(meta: unknown): Record<string, any> {
  if (!meta) return {};
  if (typeof meta === "string") {
    try {
      const parsed = JSON.parse(meta);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return typeof meta === "object" ? meta as Record<string, any> : {};
}
async function verifySubSquad(ref: string): Promise<any | null> {
  if (!SUB_SECRET || !ref) return null;
  const r = await fetch(`${SQUAD_BASE}/transaction/verify/${encodeURIComponent(ref)}`, {
    headers: { Authorization: `Bearer ${SUB_SECRET}`, Accept: "application/json" },
  });
  const data = await r.json().catch(() => ({}));
  return data?.data || null;
}
async function applySubscriptionPayment(
  ref: string,
  amountPaid: number,
  tokenId: string | null,
  email: string | null,
  raw: unknown,
): Promise<any> {
  const result = await sbRpc("mkd_apply_subscription_payment", {
    p_reference: String(ref || ""),
    p_paid_amount: Math.round(Number(amountPaid) || 0),
    p_token_id: tokenId || null,
    p_email: email || null,
    p_raw: raw ?? null,
  });
  return result || { applied: false, already_paid: false };
}
async function subscriptionStatus(req: Request): Promise<Response> {
  const sub = await getSubscription();
  return json(subscriptionStatusPayload(sub), 200, req);
}
async function subscriptionInitiate(req: Request, session: any): Promise<Response> {
  if (!SUB_SECRET) {
    return json({ error: "Subscription payments are not configured." }, 503, req);
  }
  const body = await req.json().catch(() => ({}));
  const sub = await getSubscription();
  const amount = subscriptionAmount(sub); // kobo, server-side fixed monthly amount
  const email = String(body.email || sub.email || SUB_EMAIL || "").trim();
  if (!email) return json({ error: "A receipt email is required" }, 400, req);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return json({ error: "Enter a valid receipt email" }, 400, req);
  }
  const reference = "MKD" + Date.now().toString(36).toUpperCase() + randHex(3).toUpperCase();
  try {
    const res = await fetch(`${SQUAD_BASE}/transaction/initiate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SUB_SECRET}` },
      body: JSON.stringify({
        amount,
        email,
        currency: "NGN",
        initiate_type: "inline",
        transaction_ref: reference,
        customer_name: "MKD-WiFi",
        callback_url: `${MKD_PUBLIC_BASE}/subscription-callback`,
        payment_channels: ["card", "bank", "transfer"],
        metadata: { kind: "subscription", site: MKD_SITE_ID },
        pass_charge: true,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.data?.checkout_url) {
      console.error("MKD subscription initiate failed", res.status, data?.message || "no checkout_url");
      return json({
        error: "Could not start checkout",
        details: data?.message || "Payment provider rejected the request",
      }, 502, req);
    }
    await sbPost("mkd_subscription_payments", {
      reference,
      amount,
      status: "pending",
      kind: "checkout",
      email,
    });
    await sbPost("mkd_activity_log", {
      network_id: null,
      level: "subscription",
      message: `Checkout started - NGN ${Math.round(amount / 100).toLocaleString()} MKD monthly subscription`,
      ref: reference,
      username: session?.username || null,
    });
    return json({
      success: true,
      checkout_url: data.data.checkout_url,
      reference,
      amount: Math.round(amount / 100),
    }, 200, req);
  } catch (e) {
    console.error("MKD subscription initiate", e);
    return json({ error: "Payment provider error" }, 502, req);
  }
}
async function subscriptionWebhook(req: Request): Promise<Response> {
  const raw = await req.text();
  const received = (req.headers.get("x-squad-encrypted-body") || "").toUpperCase();
  const computed = SUB_SECRET ? (await hmacSha512Hex(SUB_SECRET, raw)).toUpperCase() : "";
  if (!SUB_SECRET || !received || !timingSafeEqualStr(computed, received)) {
    return new Response("Invalid signature", { status: 400 });
  }
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch (_) {
    return new Response("Invalid payload", { status: 400 });
  }
  const { Event, Body } = body || {};
  const meta = parseMeta(Body?.meta);
  const isMkdSubscription = meta.kind === "subscription" && meta.site === MKD_SITE_ID;

  // Shared Squad account relay pattern: if this webhook receives events for
  // other businesses (different metadata), optionally forward the identical
  // raw body + signature to the configured relay target. No target configured
  // means those events are acknowledged and ignored.
  if (!isMkdSubscription) {
    if (SUB_FORWARD_URL) {
      try {
        const forwarded = await fetch(SUB_FORWARD_URL, {
          method: "POST",
          headers: {
            "Content-Type": req.headers.get("content-type") || "application/json",
            "x-squad-encrypted-body": req.headers.get("x-squad-encrypted-body") || "",
          },
          body: raw,
        });
        return new Response(await forwarded.text(), { status: forwarded.status });
      } catch (e) {
        console.error("MKD subscription webhook relay failed", e);
        return new Response("Relay failed", { status: 502 });
      }
    }
    return json({ received: true, ignored: true }, 200, req);
  }

  if (String(Event || "").toLowerCase() !== "charge_successful" ||
      String(Body?.transaction_status || "").toLowerCase() !== "success") {
    return json({ received: true, ignored: true }, 200, req);
  }
  try {
    const r = await applySubscriptionPayment(
      String(Body?.transaction_ref || ""),
      Number(Body?.amount) || 0,
      Body?.payment_information?.token_id || null,
      Body?.email || null,
      Body,
    );
    return json({ received: true, applied: !!r?.applied, already_paid: !!r?.already_paid }, 200, req);
  } catch (e) {
    console.error("MKD subscription webhook apply", e);
    return json({ error: "Webhook processing failed" }, 500, req);
  }
}
async function subscriptionCallback(req: Request): Promise<Response> {
  const ref = new URL(req.url).searchParams.get("transaction_ref") ||
    new URL(req.url).searchParams.get("reference") || "";
  if (ref) {
    try {
      const rows = await sbGet("mkd_subscription_payments", {
        reference: `eq.${ref}`,
        select: "status",
        limit: "1",
      });
      if (rows[0] && rows[0].status !== "success") {
        const v = await verifySubSquad(ref);
        if (v && String(v.transaction_status || "").toLowerCase() === "success") {
          const meta = parseMeta(v.meta);
          const metaOk = (!meta.kind && !meta.site) ||
            (meta.kind === "subscription" && meta.site === MKD_SITE_ID);
          if (metaOk) {
            const info = (v.payment_information || {}) as Record<string, unknown>;
            await applySubscriptionPayment(
              ref,
              Number(v.transaction_amount) || 0,
              (info.token_id as string) || null,
              (v.email as string) || null,
              v,
            );
          }
        }
      }
    } catch (e) {
      console.error("MKD subscription callback", e);
    }
  }
  return new Response(null, {
    status: 302,
    headers: { Location: `${DASHBOARD_URL}?subscribed=1`, "Cache-Control": "no-store" },
  });
}
async function subscriptionReconcile(req: Request): Promise<Response> {
  const key = req.headers.get("x-api-key") || new URL(req.url).searchParams.get("api_key") || "";
  if (!CRON_KEY || !timingSafeEqualStr(key, CRON_KEY)) return text("FORBIDDEN", 403);
  if (!SUB_SECRET) return json({ checked: 0, applied: 0, reason: "not configured" }, 200, req);
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const rows = await sbGet("mkd_subscription_payments", {
    status: "eq.pending",
    created_at: `gte.${since}`,
    select: "reference,amount",
    order: "created_at.asc",
    limit: "25",
  });
  let applied = 0;
  let alreadyPaid = 0;
  for (const row of rows || []) {
    try {
      const v = await verifySubSquad(row.reference);
      if (!v || String(v.transaction_status || "").toLowerCase() !== "success") continue;
      const meta = parseMeta(v.meta);
      if ((meta.kind && meta.kind !== "subscription") ||
          (meta.site && meta.site !== MKD_SITE_ID)) continue;
      const info = (v.payment_information || {}) as Record<string, unknown>;
      const r = await applySubscriptionPayment(
        row.reference,
        Number(v.transaction_amount) || Number(row.amount) || 0,
        (info.token_id as string) || null,
        (v.email as string) || null,
        v,
      );
      if (r?.applied) applied++;
      else if (r?.already_paid) alreadyPaid++;
    } catch (e) {
      console.error("MKD subscription reconcile", row.reference, e);
    }
  }
  return json({ checked: (rows || []).length, applied, already_paid: alreadyPaid }, 200, req);
}

// ---------- plan / router parsing ----------
const POS_DAYS = 30;
const MAC_RE = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
function normalizeMac(value: unknown): string {
  const s = String(value ?? "").trim().toUpperCase().replace(/-/g, ":");
  return MAC_RE.test(s) ? s : "";
}
function cleanField(value: unknown, max = 120): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f|]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
function cleanIpv4(value: unknown): string {
  const s = String(value ?? "").trim();
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return "";
  for (let i = 1; i <= 4; i++) if (Number(m[i]) > 255) return "";
  return s;
}
interface PosClientInput { mac: string; ip: string; hostname: string; }
function parsePosClients(raw: string, isJson: boolean): PosClientInput[] {
  const out = new Map<string, PosClientInput>();
  const add = (macRaw: unknown, ipRaw: unknown, hostRaw: unknown) => {
    const mac = normalizeMac(macRaw);
    if (!mac || out.has(mac) || out.size >= 2000) return;
    out.set(mac, { mac, ip: cleanIpv4(ipRaw), hostname: cleanField(hostRaw, 120) });
  };
  if (isJson) {
    let body: any;
    try { body = JSON.parse(raw || "{}"); } catch { throw new Error("invalid_payload"); }
    const list = Array.isArray(body?.clients) ? body.clients : [];
    for (const c of list) add(c?.mac ?? c?.["mac-address"], c?.ip ?? c?.address, c?.hostname ?? c?.host ?? c?.comment);
    return [...out.values()];
  }
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean.startsWith("C|")) continue;
    const p = clean.split("|");
    add(p[1], p[2], p.slice(3).join(" "));
  }
  return [...out.values()];
}
const PLAN_HOURS: Record<string, number> = {
  "24hr": 24,
  "3d": 72,
  "5d": 120,
  "7d": 168,
  "14d": 336,
  "30d": 720,
};
function mapPlan(profile: unknown): string {
  const p = String(profile ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (["24hr", "24hrs", "24-hour", "24-hours", "daily", "1d"].includes(p)) return "24hr";
  if (["3d", "3day", "3days", "3-day", "3-days"].includes(p)) return "3d";
  if (["5d", "5day", "5days", "5-day", "5-days"].includes(p)) return "5d";
  if (["7d", "7day", "7days", "7-day", "7-days", "1w", "weekly"].includes(p)) return "7d";
  if (["14d", "14day", "14days", "14-day", "14-days", "2w"].includes(p)) return "14d";
  if (["30d", "30day", "30days", "30-day", "30-days", "4w2d", "monthly"].includes(p)) return "30d";
  if (["6h", "6hour", "6hours", "6-hour", "6-hours"].includes(p)) return "6h";
  if (p === "default") return "default";
  return "other";
}
function parseMikhmonExpiry(comment: unknown): string | null {
  const m = String(comment ?? "").match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+01:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function routerSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const epoch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (epoch) {
    const t = Date.parse(`${epoch[1]}-${epoch[2]}-${epoch[3]}T${epoch[4]}:${epoch[5]}:${epoch[6]}Z`);
    return Number.isNaN(t) ? null : Math.floor(t / 1000);
  }
  const clock = raw.match(/^(?:(\d+)w)?(?:(\d+)d)?(\d{1,2}):(\d{2}):(\d{2})$/);
  if (clock) {
    return Number(clock[1] ?? 0) * 604800 + Number(clock[2] ?? 0) * 86400 +
      Number(clock[3]) * 3600 + Number(clock[4]) * 60 + Number(clock[5]);
  }
  const units = raw.match(/^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (units && /[wdhms]/.test(raw)) {
    return Number(units[1] ?? 0) * 604800 + Number(units[2] ?? 0) * 86400 +
      Number(units[3] ?? 0) * 3600 + Number(units[4] ?? 0) * 60 + Number(units[5] ?? 0);
  }
  return null;
}
interface SyncUser {
  name: string;
  password: string;
  profile: string;
  mac: string;
  disabled: boolean;
  limit: string;
  uptime: string;
  comment: string;
}
interface SyncActive {
  name: string;
  mac: string;
  ip: string;
  uptime: string;
  idle: string;
}
function parseSyncBody(raw: string, isJson: boolean): { users: SyncUser[]; active: SyncActive[]; full: boolean } {
  const users: SyncUser[] = [];
  const active: SyncActive[] = [];
  let full = true;
  if (isJson) {
    const body = JSON.parse(raw || "{}");
    for (const u of body.users || []) {
      users.push({
        name: String(u.name ?? "").trim(),
        password: String(u.password ?? ""),
        profile: String(u.profile ?? ""),
        mac: String(u.mac ?? u["mac-address"] ?? "").toUpperCase(),
        disabled: String(u.disabled ?? "") === "true",
        limit: String(u["limit-uptime"] ?? ""),
        uptime: String(u.uptime ?? ""),
        comment: String(u.comment ?? ""),
      });
    }
    for (const a of body.active || []) {
      if (typeof a === "string") {
        active.push({ name: a, mac: "", ip: "", uptime: "", idle: "" });
      } else {
        active.push({
          name: String(a.name ?? ""),
          mac: String(a.mac ?? a["mac-address"] ?? "").toUpperCase(),
          ip: String(a.ip ?? a.address ?? ""),
          uptime: String(a.uptime ?? ""),
          idle: String(a["idle-time"] ?? a.idle ?? ""),
        });
      }
    }
    if (body.full === false) full = false;
    return { users: users.filter((u) => u.name), active: active.filter((a) => a.name), full };
  }
  for (const line of raw.split("\n")) {
    const clean = line.replace(/\r$/, "");
    if (clean.length < 2) continue;
    if (clean.startsWith("A|")) {
      const p = clean.split("|");
      const name = String(p[1] ?? "").trim();
      if (name) {
        active.push({
          name,
          mac: String(p[2] ?? "").toUpperCase(),
          ip: String(p[3] ?? ""),
          uptime: String(p[4] ?? ""),
          idle: String(p[5] ?? ""),
        });
      }
      continue;
    }
    if (clean.startsWith("F|")) {
      full = clean.slice(2).trim() !== "0";
      continue;
    }
    if (!clean.startsWith("U|")) continue;
    const p = clean.split("|");
    const name = String(p[1] ?? "").trim();
    if (!name) continue;
    users.push({
      name,
      password: p[2] ?? "",
      profile: p[3] ?? "",
      mac: String(p[4] ?? "").toUpperCase(),
      disabled: String(p[5] ?? "") === "true",
      limit: p[6] ?? "",
      uptime: p[7] ?? "",
      comment: p.slice(8).join("|"),
    });
  }
  return { users, active, full };
}

// ---------- stats / networks ----------
function statNumbers(row: any) {
  return {
    online: Number(row?.online || 0),
    expired: Number(row?.expired || 0),
    active: Number(row?.active || 0),
    total: Number(row?.total || 0),
    unused: Number(row?.unused || 0),
    revenue_today: Number(row?.revenue_today || 0),
    revenue_week: Number(row?.revenue_week || 0),
    revenue_month: Number(row?.revenue_month || 0),
    revenue_lifetime: Number(row?.revenue_lifetime || 0),
  };
}
function posStatNumbers(row: any) {
  return {
    total: Number(row?.total || 0),
    online: Number(row?.online || 0),
    active: Number(row?.active || 0),
    pending: Number(row?.pending || 0),
    expired: Number(row?.expired || 0),
    stopped: Number(row?.stopped || 0),
    revenue_today: Number(row?.revenue_today || 0),
    revenue_week: Number(row?.revenue_week || 0),
    revenue_month: Number(row?.revenue_month || 0),
    revenue_lifetime: Number(row?.revenue_lifetime || 0),
  };
}
async function handleNetworks(req: Request, sub: any): Promise<Response> {
  const nets = await activeNetworks();
  const [stats, posStats] = await Promise.all([
    sbRpc("mkd_network_stats"),
    sbRpc("mkd_pos_overview"),
  ]);
  const byId = new Map((stats || []).map((s: any) => [String(s.network_id), s]));
  const posById = new Map((posStats || []).map((s: any) => [String(s.network_id), s]));
  const amount = Math.round(subscriptionAmount(sub) / 100);
  const active = subscriptionActive(sub);
  return json({
    success: true,
    subscription: {
      active,
      status: active ? "active" : (sub.status === "locked" ? "locked" : "expired"),
      paid_until: sub.paid_until,
      monthly_amount: amount,
      amount_due: amount,
      billing_day: "1st of every month, 00:00 WAT",
    },
    tenant: {
      name: "MKD",
      status: active ? "active" : "expired",
      paid_until: sub.paid_until,
      amount_due: amount,
      network_count: nets.length,
    },
    networks: nets.map((n) => {
      const voucher = statNumbers(byId.get(String(n.id)));
      const pos = posById.get(String(n.id)) || {};
      const posLifetime = Number(pos.pos_revenue_lifetime || 0);
      return {
        id: n.id,
        name: n.name,
        slug: n.slug,
        last_sync: n.last_sync,
        pos_enabled: !!n.pos_enabled,
        pos_price: Number(n.pos_price || 0),
        ...voucher,
        pos_total: Number(pos.pos_total || 0),
        pos_online: Number(pos.pos_online || 0),
        pos_active: Number(pos.pos_active || 0),
        pos_pending: Number(pos.pos_pending || 0),
        pos_stopped: Number(pos.pos_stopped || 0),
        pos_expired: Number(pos.pos_expired || 0),
        pos_revenue_today: Number(pos.pos_revenue_today || 0),
        pos_revenue_month: Number(pos.pos_revenue_month || 0),
        pos_revenue_lifetime: posLifetime,
        revenue_lifetime_total: voucher.revenue_lifetime + posLifetime,
        revenue_today_total: voucher.revenue_today + Number(pos.pos_revenue_today || 0),
        revenue_month_total: voucher.revenue_month + Number(pos.pos_revenue_month || 0),
      };
    }),
  }, 200, req);
}
async function handleNetwork(req: Request, slug: string, part?: string): Promise<Response> {
  const rows = await sbGet("mkd_networks", { slug: `eq.${slug}`, select: "*", limit: "1" });
  const network = rows[0];
  if (!network || network.status !== "active") return json({ error: "Network not found" }, 404, req);

  if (part === "users") {
    const q = new URL(req.url).searchParams;
    const search = (q.get("search") || "").trim();
    const status = (q.get("status") || "all").trim();
    const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
    const limit = Math.min(200, Math.max(10, parseInt(q.get("limit") || "50", 10) || 50));
    const offset = (page - 1) * limit;
    const data = await sbRpc("mkd_users", {
      p_network: network.id,
      p_search: search,
      p_status: status,
      p_limit: limit,
      p_offset: offset,
    });
    const total = Number(data?.[0]?.total_count || 0);
    return json({
      success: true,
      data: (data || []).map((r: any) => ({
        username: r.username,
        plan: r.plan,
        profile: r.profile,
        mac: r.mac_address,
        status: r.status,
        expires_at: r.expires_at,
        first_login_at: r.first_login_at,
        last_seen: r.last_seen,
        used: !!r.used,
        online: !!r.online,
      })),
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
    }, 200, req);
  }

  if (part === "activity") {
    const q = new URL(req.url).searchParams;
    const limit = Math.min(200, Math.max(10, parseInt(q.get("limit") || "80", 10) || 80));
    const data = await sbGet("mkd_activity_log", {
      network_id: `eq.${network.id}`,
      select: "*",
      order: "created_at.desc",
      limit: String(limit),
    });
    return json({ success: true, data }, 200, req);
  }

  const stats = await sbRpc("mkd_network_stats");
  const row = (stats || []).find((s: any) => String(s.network_id) === String(network.id));
  return json({
    success: true,
    network: {
      id: network.id,
      name: network.name,
      slug: network.slug,
      last_sync: network.last_sync,
      pos_enabled: !!network.pos_enabled,
      pos_price: Number(network.pos_price || 0),
      pos_last_sync: network.pos_last_sync || null,
    },
    stats: statNumbers(row),
  }, 200, req);
}

// ---------- POS clients / payments ----------
async function recentPosPayments(networkId: string, limit = 25): Promise<any[]> {
  const rows = await sbGet("mkd_pos_payments", {
    network_id: `eq.${networkId}`,
    select: "id,mac_address,amount,days,kind,paid_at,recorded_by,new_expires_at,mkd_pos_clients(display_name,hostname)",
    order: "paid_at.desc",
    limit: String(Math.min(200, Math.max(1, limit))),
  });
  return (rows || []).map((p: any) => {
    const c = Array.isArray(p.mkd_pos_clients) ? p.mkd_pos_clients[0] : p.mkd_pos_clients;
    return {
      id: p.id,
      mac: p.mac_address,
      name: c?.display_name || c?.hostname || "",
      amount: Number(p.amount || 0),
      days: Number(p.days || POS_DAYS),
      kind: p.kind,
      paid_at: p.paid_at,
      recorded_by: p.recorded_by || "dashboard",
      new_expires_at: p.new_expires_at,
    };
  });
}
async function logPos(networkId: string, session: any, message: string, mac: string): Promise<void> {
  try {
    await sbPost("mkd_activity_log", {
      network_id: networkId,
      level: "pos",
      message,
      ref: mac,
      username: session?.username || null,
      mac,
    });
  } catch (e) {
    console.error("pos activity log failed", e);
  }
}
function posErrorResponse(e: unknown, req: Request): Response | null {
  const msg = String((e as Error)?.message || "");
  for (const code of ["invalid_mac", "client_not_found", "pos_not_enabled", "network_not_found"]) {
    if (msg.includes(code)) {
      const status = code === "client_not_found" || code === "network_not_found" ? 404 : (code === "pos_not_enabled" ? 409 : 400);
      return json({ success: false, error: code }, status, req);
    }
  }
  return null;
}
async function handlePos(req: Request, slug: string, action: string | undefined, session: any): Promise<Response> {
  const rows = await sbGet("mkd_networks", { slug: `eq.${slug}`, select: "*", limit: "1" });
  const network = rows[0];
  if (!network || network.status !== "active") return json({ success: false, error: "network_not_found" }, 404, req);
  const enabled = !!network.pos_enabled;
  const netInfo = {
    id: network.id,
    name: network.name,
    slug: network.slug,
    pos_enabled: enabled,
    pos_price: Number(network.pos_price || 0),
    pos_last_sync: network.pos_last_sync || null,
  };

  if (req.method === "GET" && !action) {
    if (!enabled) {
      return json({
        success: true,
        network: netInfo,
        stats: posStatNumbers(null),
        clients: [],
        payments: [],
        total: 0,
        page: 1,
        pages: 1,
        server_time: new Date().toISOString(),
      }, 200, req);
    }
    const q = new URL(req.url).searchParams;
    const search = cleanField(q.get("search") || "", 100);
    const statusRaw = String(q.get("status") || "all");
    const status = ["all", "active", "pending", "expired", "stopped", "online"].includes(statusRaw) ? statusRaw : "all";
    const limit = Math.min(100, Math.max(10, parseInt(q.get("limit") || "50", 10) || 50));
    const page = Math.max(1, parseInt(q.get("page") || "1", 10) || 1);
    const offset = (page - 1) * limit;
    const [data, statsRows, payments] = await Promise.all([
      sbRpc("mkd_pos_clients", {
        p_network: network.id,
        p_search: search,
        p_status: status,
        p_limit: limit,
        p_offset: offset,
      }),
      sbRpc("mkd_pos_stats", { p_network: network.id }),
      recentPosPayments(network.id, 25),
    ]);
    const total = Number(data?.[0]?.total_count || 0);
    return json({
      success: true,
      network: netInfo,
      stats: posStatNumbers(statsRows?.[0]),
      clients: (data || []).map((r: any) => ({
        id: r.id,
        mac: r.mac_address,
        ip: r.ip_address || "",
        hostname: r.hostname || "",
        display_name: r.display_name || "",
        first_seen: r.first_seen,
        last_seen: r.last_seen,
        expires_at: r.expires_at,
        stopped_at: r.stopped_at,
        last_activated_at: r.last_activated_at,
        status: r.status,
        online: !!r.online,
      })),
      payments,
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      server_time: new Date().toISOString(),
    }, 200, req);
  }

  if (!enabled) return json({ success: false, error: "pos_not_enabled" }, 409, req);

  if (req.method === "GET" && action === "payments") {
    const q = new URL(req.url).searchParams;
    const limit = Math.min(200, Math.max(1, parseInt(q.get("limit") || "50", 10) || 50));
    const payments = await recentPosPayments(network.id, limit);
    return json({ success: true, payments, server_time: new Date().toISOString() }, 200, req);
  }

  if (req.method === "POST" && (action === "activate" || action === "stop" || action === "rename" || action === "price")) {
    const body = await req.json().catch(() => ({}));
    const by = session?.username || "dashboard";
    try {
      if (action === "price") {
        const price = Number(body.price);
        if (!Number.isInteger(price) || price < 0 || price > 1000000) {
          return json({ success: false, error: "invalid_price" }, 400, req);
        }
        await sbPatch(`mkd_networks?id=eq.${encodeURIComponent(network.id)}`, { pos_price: price });
        await logPos(network.id, session, `POS price set to ${price} naira per 30 days`, "");
        return json({ success: true, pos_price: price }, 200, req);
      }
      const mac = normalizeMac(body.mac);
      if (!mac) return json({ success: false, error: "invalid_mac" }, 400, req);
      if (action === "activate") {
        const r = await sbRpc("mkd_pos_activate", { p_network: network.id, p_mac: mac, p_by: by });
        const label = cleanField(r?.name || mac, 60);
        await logPos(network.id, session, `POS activated — ${label} (${mac}) · ${Number(r?.amount || 0)} naira for 30 days`, mac);
        return json({ ...(r || {}), success: true }, 200, req);
      }
      if (action === "stop") {
        const reason = cleanField(body.reason || "", 160) || "Stopped from dashboard";
        const r = await sbRpc("mkd_pos_stop", { p_network: network.id, p_mac: mac, p_by: by, p_reason: reason });
        const label = cleanField(r?.name || mac, 60);
        if (!r?.already_stopped) {
          await logPos(network.id, session, `POS stopped — ${label} (${mac})`, mac);
        }
        return json({ ...(r || {}), success: true }, 200, req);
      }
      const name = cleanField(body.name ?? "", 60);
      const r = await sbRpc("mkd_pos_rename", { p_network: network.id, p_mac: mac, p_name: name, p_by: by });
      if (name) await logPos(network.id, session, `POS renamed — ${mac} → ${name}`, mac);
      return json({ ...(r || {}), success: true }, 200, req);
    } catch (e) {
      const mapped = posErrorResponse(e, req);
      if (mapped) return mapped;
      throw e;
    }
  }

  return json({ success: false, error: "not_found" }, 404, req);
}

// Router-authenticated POS client sync: stores every seen client forever and
// returns the complete allow policy so the router can rebuild it atomically.
async function handlePosSync(req: Request): Promise<Response> {
  const network = await networkByKey(req);
  if (!network) return json({ error: "Invalid API key" }, 401, req);
  const wantText = (req.headers.get("accept") || "").includes("text/plain") ||
    new URL(req.url).searchParams.get("format") === "text";
  const fail = (code: string, status: number) =>
    wantText ? text(`ERROR|${code}`, status) : json({ success: false, error: code }, status, req);
  if (network.status !== "active") return fail("network_disabled", 403);
  if (!network.pos_enabled) return fail("pos_not_enabled", 409);

  const raw = await req.text();
  const isJson = (req.headers.get("content-type") || "").includes("json");
  let clients: PosClientInput[];
  try {
    clients = parsePosClients(raw, isJson);
  } catch {
    return fail("invalid_payload", 400);
  }
  const now = new Date();
  const nowIso = now.toISOString();
  const serverEpoch = Math.floor(now.getTime() / 1000);
  if (clients.length) {
    const rows = clients.map((c) => ({
      network_id: network.id,
      mac_address: c.mac,
      ip_address: c.ip || null,
      hostname: c.hostname || null,
      last_seen: nowIso,
      updated_at: nowIso,
    }));
    for (let i = 0; i < rows.length; i += 400) {
      await sbPost("mkd_pos_clients", rows.slice(i, i + 400), {
        onConflict: "network_id,mac_address",
        prefer: "resolution=merge-duplicates,return=minimal",
      });
    }
  }
  await sbPatch(`mkd_networks?id=eq.${encodeURIComponent(network.id)}`, { pos_last_sync: nowIso });

  // Full current allow policy: only unstopped, unexpired clients.
  const graceIso = new Date(now.getTime() - 5000).toISOString();
  const policyRows = await sbGet("mkd_pos_clients", {
    network_id: `eq.${network.id}`,
    stopped_at: "is.null",
    expires_at: `gt.${graceIso}`,
    select: "mac_address,display_name,hostname,expires_at",
    order: "expires_at.asc",
    limit: "2000",
  });
  const policy = (policyRows || []).map((r: any) => ({
    mac: r.mac_address,
    name: cleanField(r.display_name || r.hostname || "", 60),
    expires_at: r.expires_at,
    expires_epoch: Math.floor(new Date(r.expires_at).getTime() / 1000),
  })).filter((p: any) => Number.isFinite(p.expires_epoch));

  if (wantText) {
    const lines = [`OK|${serverEpoch}|${clients.length}|${policy.length}`];
    for (const p of policy) lines.push(`M|${p.mac}|${p.expires_epoch}|${p.name}`);
    return text(lines.join("\n") + "\n", 200);
  }
  return json({
    success: true,
    received: clients.length,
    stored: clients.length,
    policy,
    server_time: nowIso,
  }, 200, req);
}

// ---------- voucher sync (mkd-sync.rsc) ----------
async function handleSync(req: Request): Promise<Response> {
  const network = await networkByKey(req);
  if (!network) return json({ error: "Invalid API key" }, 401, req);
  if (network.status !== "active") return json({ error: "Network disabled" }, 403, req);

  const raw = await req.text();
  const isJson = (req.headers.get("content-type") || "").includes("json");
  let payload: { users: SyncUser[]; active: SyncActive[]; full: boolean };
  try {
    payload = parseSyncBody(raw, isJson);
  } catch (e) {
    return json({ error: "Invalid payload: " + (e as Error).message }, 400, req);
  }
  if (payload.users.length === 0 && payload.active.length === 0) {
    return json({ success: true, received: 0, created: 0, updated: 0, expired: 0 }, 200, req);
  }

  const existing = await sbGet("mkd_mikrotik_users", {
    network_id: `eq.${network.id}`,
    select: "id,username,first_login_at,last_seen,expires_at,status,used,mac_address",
    limit: "10000",
  });
  const byName = new Map<string, any>(existing.map((r: any) => [String(r.username), r]));
  const activeInfo = new Map(payload.active.map((x) => [x.name, x]));
  const now = new Date();
  const nowIso = now.toISOString();
  const rows: any[] = [];
  let skipped = 0;

  for (const u of payload.users) {
    if (u.profile === "default" || !u.profile) { skipped++; continue; }
    const old = byName.get(u.name);
    const plan = mapPlan(u.profile);
    const info = activeInfo.get(u.name);
    const seen = !!info;
    const activeMac = info?.mac && /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(info.mac) ? info.mac : null;
    const idleSec = info?.idle ? routerSeconds(info.idle) : null;
    const commentExpiry = parseMikhmonExpiry(u.comment);
    const oldUsed = !!old?.used || !!old?.first_login_at;

    let expires: string | null = commentExpiry || old?.expires_at || null;
    if (!expires && (seen || oldUsed) && u.limit) {
      const limit = routerSeconds(u.limit);
      const uptime = routerSeconds(u.uptime);
      if (limit !== null && uptime !== null && limit > 0) {
        expires = new Date(now.getTime() + Math.max(0, limit - uptime) * 1000).toISOString();
      }
    }

    const used = seen || !!commentExpiry || oldUsed;
    const disabled = u.disabled || u.limit === "1s";
    const expired = used && (disabled ||
      (expires !== null && new Date(expires).getTime() <= now.getTime()));

    let first: string | null = old?.first_login_at || null;
    const hours = PLAN_HOURS[plan];
    if (used && expires && hours) {
      first = new Date(new Date(expires).getTime() - hours * 3600 * 1000).toISOString();
    }
    if (used && !first) first = nowIso;

    rows.push({
      network_id: network.id,
      username: u.name,
      password: u.password,
      profile: u.profile,
      plan,
      mac_address: activeMac || u.mac || old?.mac_address || null,
      expires_at: used ? expires : null,
      status: expired ? "expired" : "active",
      used,
      first_login_at: used ? first : null,
      last_seen: seen
        ? (idleSec !== null ? new Date(now.getTime() - idleSec * 1000).toISOString() : nowIso)
        : (old?.last_seen ?? null),
      disabled,
      comment: u.comment,
      updated_at: nowIso,
    });
  }

  let created = 0;
  let updated = 0;
  for (const r of rows) {
    if (byName.has(r.username)) updated++;
    else created++;
  }
  for (let i = 0; i < rows.length; i += 400) {
    await sbPost("mkd_mikrotik_users", rows.slice(i, i + 400), {
      onConflict: "network_id,username",
      prefer: "resolution=merge-duplicates,return=minimal",
    });
  }

  const expiredByTime = await sbRpc("mkd_expire_users");
  await sbPatch(`mkd_networks?id=eq.${encodeURIComponent(network.id)}`, { last_sync: nowIso });

  if (created > 0 || Number(expiredByTime) > 0) {
    await sbPost("mkd_activity_log", {
      network_id: network.id,
      level: "sync",
      message: `Sync — +${created} new, 0 removed, ${Number(expiredByTime)} expired`,
      ref: null,
    });
  }

  return json({
    success: true,
    received: payload.users.length,
    eligible: rows.length,
    skipped,
    created,
    updated,
    expired: Number(expiredByTime),
  }, 200, req);
}

// ---------- licence status (shared with the optional router kill-switch) ----------
async function handleLicence(req: Request): Promise<Response> {
  const network = await networkByKey(req);
  if (!network) return json({ error: "Invalid API key" }, 401, req);
  const sub = await getSubscription();
  const paid = subscriptionActive(sub);
  const amount = Math.round(subscriptionAmount(sub) / 100);
  return json({
    active: paid && network.status === "active",
    subscription_status: paid ? "active" : (sub.status === "locked" ? "locked" : "expired"),
    paid_until: sub.paid_until,
    monthly_amount: amount,
    amount_due: amount,
    billing_day: "1st of every month, 00:00 WAT",
    network: network.name,
    slug: network.slug,
    server_time: new Date().toISOString(),
  }, 200, req);
}

// ---------- auth ----------
async function handleLogin(req: Request): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const username = String(body.username || "").trim();
  const password = String(body.password || "");
  if (!username || !password) return json({ error: "Username and password required" }, 400, req);
  const rows = await sbGet("mkd_admin_users", { username: `eq.${username}`, select: "*", limit: "1" });
  const user = rows[0];
  const ok = user ? await verifyPassword(password, user.password_hash) : false;
  if (!ok) {
    await new Promise((r) => setTimeout(r, 350));
    return json({ success: false, error: "Invalid credentials" }, 401, req);
  }
  const sid = randHex(32);
  await sbPost("mkd_admin_sessions", {
    session_id: sid,
    username: user.username,
    role: user.role,
    ip: clientIp(req),
    user_agent: req.headers.get("user-agent") || "",
  });
  return json({ success: true, sessionId: sid, username: user.username, role: user.role }, 200, req);
}
async function handleLogout(req: Request, session: any): Promise<Response> {
  await sbPatch(`mkd_admin_sessions?session_id=eq.${encodeURIComponent(session.session_id)}`, {
    revoked: true,
  });
  return json({ success: true }, 200, req);
}
async function handleChangePassword(req: Request, session: any): Promise<Response> {
  const body = await req.json().catch(() => ({}));
  const current = String(body.currentPassword || "");
  const next = String(body.newPassword || "");
  if (next.length < 8) return json({ error: "New password must be at least 8 characters" }, 400, req);
  const rows = await sbGet("mkd_admin_users", {
    username: `eq.${session.username}`,
    select: "id,password_hash",
    limit: "1",
  });
  if (!rows[0] || !(await verifyPassword(current, rows[0].password_hash))) {
    return json({ error: "Current password is incorrect" }, 401, req);
  }
  await sbPatch(`mkd_admin_users?id=eq.${encodeURIComponent(rows[0].id)}`, {
    password_hash: await makePasswordHash(next),
    updated_at: new Date().toISOString(),
  });
  await sbPatch(`mkd_admin_sessions?username=eq.${encodeURIComponent(session.username)}&session_id=neq.${encodeURIComponent(session.session_id)}`, {
    revoked: true,
  });
  return json({ success: true }, 200, req);
}

// ---------- router ----------
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
  const url = new URL(req.url);
  const marker = "/mkd";
  const idx = url.pathname.indexOf(marker);
  const path = idx >= 0 ? (url.pathname.slice(idx + marker.length) || "/") : url.pathname;

  try {
    if (path === "/health" && req.method === "GET") {
      const nets = await activeNetworks();
      const sub = await getSubscription();
      return json({
        status: "OK",
        service: "MKD-WiFi dashboard",
        tenant: "MKD",
        networks: nets.length,
        subscription_active: subscriptionActive(sub),
        paid_until: sub.paid_until,
        server_time: new Date().toISOString(),
      }, 200, req);
    }
    if (path === "/api/login" && req.method === "POST") return await handleLogin(req);
    if (path === "/api/subscription/status" && req.method === "GET") return await subscriptionStatus(req);
    if (path === "/api/subscription-webhook" && req.method === "POST") return await subscriptionWebhook(req);
    if (path === "/api/subscription/reconcile" && req.method === "POST") return await subscriptionReconcile(req);
    if (path === "/subscription-callback" && req.method === "GET") return await subscriptionCallback(req);

    if (path === "/api/mikhmon-sync" && req.method === "POST") return await handleSync(req);
    if (path === "/api/pos/sync" && req.method === "POST") return await handlePosSync(req);
    if (path === "/api/licence" && req.method === "GET") return await handleLicence(req);

    // everything below needs an MKD session
    const session = await currentSession(req);
    if (!session) return json({ error: "Unauthorized" }, 401, req);

    // Logout and starting a subscription checkout must work while expired.
    if (path === "/api/logout" && req.method === "POST") return await handleLogout(req, session);
    if (path === "/api/subscription/initiate" && req.method === "POST") {
      return await subscriptionInitiate(req, session);
    }

    // Hard subscription gate: no grace period after paid_until.
    const sub = await getSubscription();
    if (!subscriptionActive(sub)) return json(subscriptionGate(sub), 402, req);

    if (path === "/api/networks" && req.method === "GET") return await handleNetworks(req, sub);
    if (path === "/api/change-password" && req.method === "POST") {
      return await handleChangePassword(req, session);
    }

    const mp = path.match(/^\/api\/network\/([^/]+)\/pos(?:\/(activate|stop|rename|price|payments))?$/);
    if (mp) {
      const allowed = !mp[2] ? req.method === "GET" : (mp[2] === "payments" ? req.method === "GET" : req.method === "POST");
      if (allowed) return await handlePos(req, decodeURIComponent(mp[1]), mp[2], session);
      return json({ error: "Method not allowed" }, 405, req);
    }

    const m = path.match(/^\/api\/network\/([^/]+)(?:\/(users|activity))?$/);
    if (m && req.method === "GET") {
      return await handleNetwork(req, decodeURIComponent(m[1]), m[2]);
    }

    return json({ error: "Not found" }, 404, req);
  } catch (e) {
    console.error("mkd error", e);
    return json({ error: (e as Error).message || "Server error" }, 500, req);
  }
});
