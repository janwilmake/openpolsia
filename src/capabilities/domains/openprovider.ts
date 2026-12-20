// Openprovider: the registrar of the endings Cloudflare doesn't have (.nl;
// OP_ENDINGS). Its answers come back in the shape of registrar.ts (CfAnswer,
// Registration), and registrar.ts picks the registrar by a domain's ending,
// so renewals, the daily refresh, reconcile and the import work on both.
// REST API v1 (api.openprovider.eu; v1beta ends 30 June 2027):
// https://developer.openprovider.com/
//
// - Login: OPENPROVIDER_USERNAME and OPENPROVIDER_PASSWORD (secrets: a
//   contact person with API access) give a token of 48 hours, kept in the
//   isolate. Never logged, like the auth codes of domains.
// - Money: a prepaid balance. A domain with auto-renew on but too little
//   balance is dropped on its date, so a renewal a founder paid is carried
//   out at once (carryOutRenewals, domain-openprovider.ts), and the owner
//   hears of a low balance.
// - Dates: renewal_date is the one that counts (for .nl some days before the
//   registry's own), so that is expires_at here.
// - Error codes: https://openprovider.help/books/api-integrations/page/api-error-codes
import type { Env } from "../../platform/types";
import { usdPerUnit } from "../ads/ads-fx";
import type { CfAnswer, Registration, Workflow } from "./registrar";

const API = "https://api.openprovider.eu/v1";

/** The endings registered at Openprovider. One that is added here needs its
 *  registry's rules checked first (who may own one, what the holder accepts). */
export const OP_ENDINGS = new Set(["nl"]);

/** A domain of one of those endings (the registrable name itself). */
export const atOpenprovider = (domain: string): boolean => {
  const l = String(domain || "").toLowerCase().split(".");
  return l.length === 2 && !!l[0] && OP_ENDINGS.has(l[1]);
};

export function openproviderConfigured(env: Pick<Env, "OPENPROVIDER_USERNAME" | "OPENPROVIDER_PASSWORD">): boolean {
  return !!env.OPENPROVIDER_USERNAME && !!env.OPENPROVIDER_PASSWORD;
}

/** The registrar of a domain, for texts. */
export const registrarOf = (domain: string): "Openprovider" | "Cloudflare" => (atOpenprovider(domain) ? "Openprovider" : "Cloudflare");
/** The company behind it, for invoices and agreements. */
export const registrarCompany = (domain: string): string => (atOpenprovider(domain) ? "Openprovider (Hosting Concepts B.V.)" : "Cloudflare, Inc.");

const split = (domain: string) => {
  const i = domain.indexOf(".");
  return { name: domain.slice(0, i), extension: domain.slice(i + 1) };
};

// ---------- The API ----------

/** Not in our account (320, 365, 500: not with Openprovider) */
const NOT_OURS = new Set([320, 365, 500]);
/** The registry or Openprovider is down for now (10, 17, 11, 502, 4005) */
const DOWN = new Set([10, 11, 17, 502, 4005]);
/** Too many calls (50, 4007: blocked for 20 minutes) */
const LIMITED = new Set([50, 4007]);
/** The prepaid balance is too low */
export const OP_NO_BALANCE = new Set([310, 920]);
/** Can't be renewed yet (324), renewed already (325, 342: seconds ago) */
export const OP_TOO_EARLY = 324;
const RENEWED = new Set([325, 342]);
/** Nothing changed: the setting was so already */
const UNCHANGED = new Set([1, 18]);

/** After a call that hung: no calls until then, so a daily run over many
 *  domains doesn't wait for each (Cloudflare's come in the same run). */
let silentUntil = 0;
const SILENT_MS = 5 * 60_000;

let token: { value: string; user: string; until: number } | null = null;
/** For the checks: forget the login. */
export function forgetOpenproviderLogin(): void {
  token = null;
  silentUntil = 0;
}

async function login(env: Env): Promise<string | null> {
  if (token && token.user === env.OPENPROVIDER_USERNAME && token.until > Date.now()) return token.value;
  const res = await fetch(`${API}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: env.OPENPROVIDER_USERNAME, password: env.OPENPROVIDER_PASSWORD, ip: "0.0.0.0" }),
    signal: AbortSignal.timeout(10_000)
  });
  const d = (await res.json().catch(() => null)) as { code?: number; data?: { token?: string } } | null;
  if (!d?.data?.token) {
    console.log("openprovider login refused", res.status, d?.code);
    return null;
  }
  // 48 hours there; a day here
  token = { value: d.data.token, user: env.OPENPROVIDER_USERNAME!, until: Date.now() + 86_400_000 };
  return token.value;
}

const answer = <T>(status: number, code: number | undefined, message: string): CfAnswer<T> => ({ ok: false, status, result: null, error: { code, message } });

/** Code of an answer of ours: the call never left (no login, or Openprovider
 *  hung a moment ago), so nothing can have started there. */
export const OP_NOT_SENT = -1;

async function call<T>(env: Env, method: string, path: string, body?: unknown, again = true): Promise<CfAnswer<T>> {
  if (!openproviderConfigured(env)) return answer(0, OP_NOT_SENT, "Openprovider isn't configured.");
  if (silentUntil > Date.now()) return answer(0, OP_NOT_SENT, "Openprovider didn't answer a moment ago.");
  // Only the path's shape in the log: no names, ids or codes
  const shape = path.split("?")[0].replace(/\d+/g, ":id");
  let sent = false;
  try {
    const t = await login(env);
    if (!t) return answer(0, OP_NOT_SENT, "Openprovider refused our login.");
    sent = true;
    const res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(method === "GET" ? 15_000 : 60_000)
    });
    const d = (await res.json().catch(() => null)) as { code?: number; data?: T; desc?: string } | null;
    const code = typeof d?.code === "number" ? d.code : undefined;
    // The token ended, or the password changed: one new login
    if ((code === 196 || res.status === 401) && again) {
      token = null;
      return call(env, method, path, body, false);
    }
    if (res.ok && code === 0) return { ok: true, status: res.status, result: (d!.data as T) ?? null };
    console.log("openprovider api error", method, shape, res.status, code);
    // With a code it is a clear answer, also when the HTTP status is 500 (how
    // Openprovider sends its refusals): 400. Without one nothing is known
    const status = code === undefined || code === 0 ? (res.status === 429 ? 429 : 502) : NOT_OURS.has(code) ? 404 : DOWN.has(code) ? 503 : LIMITED.has(code) ? 429 : 400;
    return answer(status, code, String(d?.desc || `Openprovider returned ${res.status}`).slice(0, 300));
  } catch (e) {
    if ((e as Error)?.name === "TimeoutError") silentUntil = Date.now() + SILENT_MS;
    console.log("openprovider request failed", method, shape, String((e as Error)?.name || "error"));
    return answer(0, sent ? undefined : OP_NOT_SENT, "Couldn't reach Openprovider.");
  }
}

// ---------- Domains ----------

interface OpDomain {
  id: number;
  domain?: { name?: string; extension?: string };
  /** ACT, REQ (asked for), PEN (waits for information), SCH (a later transfer), RRQ (restore asked), FAI, DEL */
  status?: string;
  autorenew?: string;
  renewal_date?: string;
  creation_date?: string;
  active_date?: string;
}

/** "2027-03-29 23:59:59" as ISO (UTC: the same day must always be the same
 *  string, renewals are keyed by it), or undefined. */
export function opDate(v: unknown): string | undefined {
  const m = String(v ?? "").match(/^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d:\d\d))?/);
  if (!m || m[1].startsWith("0000")) return undefined;
  const t = Date.parse(`${m[1]}T${m[2] || "00:00:00"}Z`);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
}

const nameOf = (d: OpDomain) => `${d.domain?.name || ""}.${d.domain?.extension || ""}`.toLowerCase();
/** Deleted or a request that failed: not a domain we have. */
const gone = (d: OpDomain) => d.status === "DEL" || d.status === "FAI";

function registrationOf(d: OpDomain): Registration {
  return {
    domain_name: nameOf(d),
    status: d.status === "ACT" ? "active" : d.status === "REQ" || d.status === "PEN" || d.status === "SCH" ? "registration_pending" : d.status === "RRQ" ? "redemption_period" : d.status,
    created_at: opDate(d.creation_date) || opDate(d.active_date),
    // Only the renewal date: the registry's own (expiration_date) is another
    // day, and renewals are keyed by this one. Not given: not known
    expires_at: opDate(d.renewal_date) || null,
    // "default" is the account's own setting: not known here
    auto_renew: d.autorenew === "on" ? true : d.autorenew === "off" ? false : undefined
  };
}

/** A domain in our account. 404: not there (also deleted, or a request that failed). */
async function find(env: Env, domain: string): Promise<CfAnswer<OpDomain>> {
  const n = split(domain);
  const r = await call<{ results?: OpDomain[] | null; total?: number }>(env, "GET", `/domains?domain_name_pattern=${encodeURIComponent(n.name)}&extension=${encodeURIComponent(n.extension)}&limit=100`);
  if (!r.ok) return { ...r, result: null };
  const mine = (r.result?.results || []).filter((d) => nameOf(d) === domain);
  const d = mine.find((x) => !gone(x));
  return d ? { ok: true, status: 200, result: d } : answer(404, undefined, `${domain} isn't in our account.`);
}

export async function opRegistration(env: Env, domain: string): Promise<CfAnswer<Registration>> {
  const r = await find(env, domain);
  return r.ok && r.result ? { ok: true, status: 200, result: registrationOf(r.result) } : { ...r, result: null };
}

/** Every domain in our account. complete: as many as Openprovider counts. null: no answer. */
export async function opRegistrations(env: Env): Promise<{ items: Registration[]; complete: boolean } | null> {
  const all: OpDomain[] = [];
  let total: number | null = null;
  for (let page = 0; page < 50; page++) {
    const r = await call<{ results?: OpDomain[] | null; total?: number }>(env, "GET", `/domains?limit=500&offset=${page * 500}`);
    if (!r.ok) return null;
    const list = r.result?.results || [];
    all.push(...list);
    if (typeof r.result?.total === "number") total = r.result.total;
    if (list.length < 500) break;
  }
  return { items: all.filter((d) => !gone(d)).map(registrationOf), complete: total !== null && all.length === total };
}

/** Auto-renew at Openprovider: from the balance, on the renewal date. */
export async function opSetAutoRenew(env: Env, domain: string, on: boolean): Promise<CfAnswer<Workflow>> {
  const f = await find(env, domain);
  if (!f.ok || !f.result) return { ...f, result: null };
  const r = await call<{ status?: string }>(env, "PUT", `/domains/${f.result.id}`, { id: f.result.id, autorenew: on ? "on" : "off" });
  return r.ok || (r.error?.code !== undefined && UNCHANGED.has(r.error.code)) ? { ok: true, status: 200, result: { state: "succeeded" } } : { ...r, result: null };
}

/** What a year's renewal costs us, as registrar.ts domainRenewalFee reads it
 *  (USD; a price in euros at the ECB's rate of the day, rounded up). */
export async function opRenewalFee(env: Env, domain: string): Promise<CfAnswer<Record<string, unknown>>> {
  const n = split(domain);
  const r = await call<{ is_premium?: boolean; price?: { reseller?: { currency?: string; price?: number }; product?: { currency?: string; price?: number } } }>(
    env,
    "GET",
    `/domains/prices?domain.name=${encodeURIComponent(n.name)}&domain.extension=${encodeURIComponent(n.extension)}&operation=renew&period=1`
  );
  if (!r.ok) return { ...r, result: null };
  const p = r.result?.price;
  // What we pay (reseller), in our account's currency; never a guess
  const of = p?.reseller?.price && p.reseller.currency ? p.reseller : null;
  if (!of || !(Number(of.price) > 0)) return answer(404, undefined, "Openprovider gives no renewal price.");
  const rate = await usdPerUnit(of.currency!).catch(() => 0);
  if (!(rate > 0)) return answer(503, undefined, "The exchange rate isn't available right now.");
  return { ok: true, status: 200, result: { fees: { renewal_fee: Math.ceil(Number((Number(of.price) * rate * 100).toFixed(4))) / 100, currency: "USD" } } };
}

/** Renew for a year, now (paid from our balance; can't be undone). */
export async function opRenew(env: Env, domain: string): Promise<CfAnswer<{ status?: string }>> {
  const f = await find(env, domain);
  if (!f.ok || !f.result) return { ...f, result: null };
  const r = await call<{ status?: string }>(env, "POST", `/domains/${f.result.id}/renew`, { id: f.result.id, domain: split(domain), period: 1 });
  return r.error?.code !== undefined && RENEWED.has(r.error.code) ? { ok: true, status: 200, result: { status: "ACT" } } : r;
}

/** Move a domain in from another registrar. The holder's details and the
 *  nameservers stay as the registry has them (.nl gives both), so the
 *  website and the email don't notice, and no details are typed over. */
export async function opTransferIn(env: Env, domain: string, authCode: string): Promise<CfAnswer<{ status?: string }>> {
  return call(env, "POST", "/domains/transfer", {
    domain: split(domain),
    auth_code: authCode,
    autorenew: "on",
    import_contacts_from_registry: true,
    import_nameservers_from_registry: true
  });
}

/** Our prepaid balance, and its currency when the account says it. */
export async function opBalance(env: Env): Promise<number | null> {
  const r = await call<{ balance?: number }>(env, "GET", "/resellers");
  return r.ok && typeof r.result?.balance === "number" ? r.result.balance : null;
}
