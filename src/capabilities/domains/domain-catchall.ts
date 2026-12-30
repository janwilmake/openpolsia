// The catch-all: one setting per domain, "every subdomain -> app X"
// (anything.example.com, production), like a *.example.com/* route on
// Cloudflare. Different from "*" (domain-wildcard.ts), which lets the AI
// put apps on single subdomains through Cloudflare for SaaS one at a time:
// a wildcard custom hostname in Cloudflare for SaaS is Enterprise only, so
// a real catch-all can't go through SaaS.
//
// How: only on a zone in one of OUR Cloudflare accounts (the DNS is ours):
// - "registrar": the domains bought or moved here (domain_registration,
//   state registered, not the sandbox; CF_REGISTRAR_ACCOUNT_ID with
//   CF_REGISTRAR_TOKEN);
// - "platform": zones in the platform's own account, given to a company by
//   an admin (owned_zone; POST /admin/api/domains/zone-grant;
//   CF_EDGE_PLATFORM_ACCOUNT_ID with CF_EDGE_PLATFORM_TOKEN).
// That row is the ownership proof: it is stronger than a TXT record, and it
// is read again on every request (catchallTarget), so a domain that goes to
// another owner or ends stops at once; the cron then removes the rest. The
// zone and the app may be in two companies of one owner: a catch-all moves
// with its app (domain-manage.ts), the domain's registration on its own.
//
// Per zone: a route *.<zone>/* to the account's edge worker (EDGE_SCRIPT,
// edge-forward.ts), which forwards to the platform with a signed host, and
// a proxied "*" record when the zone has none (an AAAA to 100::, the
// address Cloudflare documents for a Worker with no origin). A proxied
// record of its own under the zone (api.example.com to a server elsewhere)
// gets a route without a worker (skip_routes), so it keeps reaching its
// own origin; DNS-only records never meet the route. Removal deletes the
// routes and the "*" record only when we made it (one we turned proxied
// goes back to DNS only).
//
// Routing (worker.ts resolveCompanyHost): an address assigned explicitly
// (custom_domain, a bare domain) always wins, even before it is live; then
// the catch-all; anything else: as before (404). Only one level below the
// zone (Universal SSL covers *.example.com, not a.b.example.com), never www
// or the zone itself. Another company (of another account) can't connect
// an address in a zone with a catch-all (connectDomain, catchallBlocks).
// Owners and admins only (assignDomain, the domain page's admin routes);
// the company must exist (COMPANY_EXISTS_SQL); catch-all traffic is metered
// like any app request (app-edge.ts).
//
// Token permissions per account: Zone Read, DNS Edit, Workers Routes Edit
// (zones) and Workers Scripts Edit (account, for the edge worker). A 403
// names the one missing.

import { getDomain } from "tldts";
import type { Env } from "../../platform/types";
import { reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { COMPANY_EXISTS_SQL, NO_SUCH_COMPANY, normalizeHostname, wildcardOwner } from "./domains";
import { CNAME_TARGET } from "./domain-guide";
import { OWNED_SQL, beforeMigration } from "./host-routes";
import { EDGE_SCRIPT } from "./edge-forward";
import { EDGE_WORKER_SOURCE } from "./edge-worker-source";
import { cfRequest, loggedPath } from "./cf-api";
import { addRecord, deleteRecord, getRecord, listAllRecords, patchRecord, type ZoneCall } from "./zone-records";

export type EdgeAccount = "registrar" | "platform";
export const EDGE_ACCOUNTS: EdgeAccount[] = ["registrar", "platform"];

/** Catch-all changes (set, switch, remove) per company and UTC day: each one calls Cloudflare */
export const CATCHALL_CHANGES_PER_DAY = 20;
/** A live catch-all's routes are checked against its DNS again this often (the cron) */
const RESYNC_MS = 60 * 60_000;
/** The "*" record we make: no origin, the Worker answers (Cloudflare's documented "originless" address) */
const ORIGINLESS = "100::";
const COMMENT = "Firmkit catch-all";

export interface CatchallRow {
  zone: string;
  company_id: string;
  app_name: string;
  env: string;
  account: EdgeAccount;
  zone_id: string;
  route_id: string | null;
  skip_routes: string | null;
  dns_record_id: string | null;
  dns_proxied_id: string | null;
  state: "pending" | "live" | "failed" | "removing";
  error: string | null;
  synced_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export const catchallName = (zone: string) => "*." + zone;

// ---------- Accounts and the Cloudflare API ----------

/** The account and token of one of our accounts, or null when not set. */
export function edgeAccount(env: Env, which: EdgeAccount): { id: string; token: string } | null {
  const id = which === "registrar" ? env.CF_REGISTRAR_ACCOUNT_ID : env.CF_EDGE_PLATFORM_ACCOUNT_ID;
  const token = which === "registrar" ? env.CF_REGISTRAR_TOKEN : env.CF_EDGE_PLATFORM_TOKEN;
  return id && token ? { id, token } : null;
}

type Cf<T> = { ok: true; result: T; info?: { total_pages?: number } | null } | { ok: false; status: number; error: string; denied: boolean };

/** The token permission a call needs (said when Cloudflare answers 403). */
export function permissionFor(method: string, path: string): string {
  if (/\/workers\/scripts/.test(path)) return "Account > Workers Scripts > Edit";
  if (/\/workers\/routes/.test(path)) return "Zone > Workers Routes > Edit";
  if (/\/dns_records/.test(path)) return method === "GET" ? "Zone > DNS > Read" : "Zone > DNS > Edit";
  return "Zone > Zone > Read";
}

/** One Cloudflare API call with an account's token. The token is never
 *  logged or put in an error. A 403 (or Cloudflare's auth error codes)
 *  says which permission is missing. */
async function cf<T>(which: EdgeAccount, token: string, method: string, path: string, body?: unknown | FormData): Promise<Cf<T>> {
  const r = await cfRequest<T>(token, method, path, body);
  if (!r.reached) {
    console.log("catch-all cloudflare request failed", which, method, String(r.thrown).slice(0, 120));
    return { ok: false, status: 0, denied: false, error: "Couldn't reach Cloudflare." };
  }
  if (r.ok) return { ok: true, result: r.data!.result as T, info: r.data!.result_info ?? null };
  const err = r.data?.errors?.[0];
  const denied = r.status === 403 || err?.code === 10000 || err?.code === 9109;
  console.log("catch-all cloudflare error", which, method, loggedPath(path), r.status, err?.code);
  return {
    ok: false,
    status: r.status,
    denied,
    error: denied
      ? `The ${which} account's Cloudflare token lacks "${permissionFor(method, path)}" (Cloudflare answered ${r.status}${err?.code ? `, code ${err.code}` : ""}).`
      : `Cloudflare: ${String(err?.message || r.status).slice(0, 200)}`
  };
}
/** One account's call, for zone-records.ts */
const edge = <T>(which: EdgeAccount, token: string): ZoneCall<Cf<T>> => (method, path, body) => cf<T>(which, token, method, path, body);
/** For the records of connected hostnames in our zones (domain-reach.ts) */
export { cf as edgeCall, edge as edgeZoneCall, findZone as edgeZone, listRoutes as edgeRoutes };

export interface DnsRec {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
}
interface RouteRec {
  id: string;
  pattern: string;
  script?: string | null;
}

async function listRecords(which: EdgeAccount, token: string, zoneId: string): Promise<Cf<DnsRec[]>> {
  const r = await listAllRecords<DnsRec, Cf<DnsRec[]>>(edge<DnsRec[]>(which, token), zoneId);
  return r.ok ? { ok: true, result: r.records } : r.refused;
}

async function listRoutes(which: EdgeAccount, token: string, zoneId: string): Promise<Cf<RouteRec[]>> {
  return cf<RouteRec[]>(which, token, "GET", `/zones/${encodeURIComponent(zoneId)}/workers/routes`);
}

/** The zone in that account: its id and whether it is active. */
async function findZone(which: EdgeAccount, acct: { id: string; token: string }, zone: string): Promise<Cf<{ id: string; status?: string } | null>> {
  const r = await cf<{ id: string; name: string; status?: string }[]>(which, acct.token, "GET", `/zones?name=${encodeURIComponent(zone)}&account.id=${encodeURIComponent(acct.id)}&per_page=5`);
  if (!r.ok) return r;
  const z = (r.result || []).find((x) => String(x.name).toLowerCase() === zone);
  return { ok: true, result: z ? { id: z.id, status: z.status } : null };
}

// ---------- Ownership ----------

/** The registrable domain (example.com) of what was typed (example.com,
 *  *.example.com, https://example.com/), or an error. */
export function cleanZone(input: unknown): { zone: string } | { error: string } {
  const raw = String(input ?? "").trim().toLowerCase().replace(/^\*\./, "");
  const n = normalizeHostname(raw);
  if ("error" in n) return n;
  const reg = getDomain(n.hostname, { allowPrivateDomains: true });
  if (!reg || reg !== n.hostname) return { error: `The catch-all is set on the domain itself, like example.com (${reg ? `${reg}, not ${n.hostname}` : "not a public suffix"}).` };
  return { zone: n.hostname };
}

export interface ZoneOwner {
  companyId: string;
  account: EdgeAccount;
  zoneId: string | null;
  source: "registration" | "grant";
}

/** Who owns a zone in one of our accounts: a live registration here (not
 *  the sandbox), else an admin's grant. null: not ours. */
export async function zoneOwner(db: D1Database, zone: string): Promise<ZoneOwner | null> {
  const reg = await db
    .prepare(`SELECT company_id, zone_id FROM domain_registration WHERE domain = ? AND state = 'registered' AND sandbox = 0 ORDER BY created_at DESC LIMIT 1`)
    .bind(zone)
    .first<{ company_id: string; zone_id: string | null }>();
  if (reg) return { companyId: reg.company_id, account: "registrar", zoneId: reg.zone_id, source: "registration" };
  const g = await db.prepare(`SELECT company_id, account, zone_id FROM owned_zone WHERE zone = ?`).bind(zone).first<{ company_id: string; account: string; zone_id: string }>();
  if (g) return { companyId: g.company_id, account: g.account === "registrar" ? "registrar" : "platform", zoneId: g.zone_id, source: "grant" };
  return null;
}

/** The zones of a company that may have a catch-all (the domain page). */
export async function companyCatchallZones(db: D1Database, companyId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT domain AS zone FROM domain_registration WHERE company_id = ?1 AND state = 'registered' AND sandbox = 0
       UNION SELECT zone FROM owned_zone WHERE company_id = ?1 ORDER BY zone`
    )
    .bind(companyId)
    .all<{ zone: string }>()
    .catch(beforeMigration({ results: [] as { zone: string }[] } as D1Result<{ zone: string }>));
  return (results || []).map((r) => r.zone);
}

export async function getCatchall(db: D1Database, zone: string): Promise<CatchallRow | null> {
  return db.prepare(`SELECT * FROM domain_catchall WHERE zone = ?`).bind(zone).first<CatchallRow>();
}

export async function companyCatchalls(db: D1Database, companyId: string): Promise<CatchallRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM domain_catchall WHERE company_id = ? AND state != 'removing' ORDER BY zone`)
    .bind(companyId)
    .all<CatchallRow>()
    .catch(beforeMigration({ results: [] as CatchallRow[] } as D1Result<CatchallRow>));
  return results || [];
}

/** The parent zones of a hostname that can hold a catch-all */
function parentsOf(hostname: string): string[] {
  const labels = hostname.toLowerCase().split(".");
  return labels.slice(1, -1).map((_, i) => labels.slice(i + 1).join("."));
}

/** connectDomain: a hostname in a zone whose catch-all belongs to a company
 *  of another account. Its traffic reaches the platform through the edge
 *  worker, where an explicit address wins: so nobody else may claim one. */
export async function catchallBlocks(db: D1Database, hostname: string, companyId: string): Promise<boolean> {
  const zones = [hostname.toLowerCase(), ...parentsOf(hostname)];
  const row = await db
    .prepare(
      `SELECT 1 FROM domain_catchall c JOIN "company" a ON a.id = c.company_id
       WHERE c.zone IN (${zones.map(() => "?").join(", ")}) AND c.state != 'removing' AND c.company_id != ?
         AND a.user_id IS NOT (SELECT user_id FROM "company" WHERE id = ?) LIMIT 1`
    )
    .bind(...zones, companyId, companyId)
    .first()
    .catch(beforeMigration(null));
  return !!row;
}

// (Routing: catchallTarget, host-routes.ts)

// ---------- Set up, sync and remove ----------

type SetResult = { ok: true; zone: string; app: string; live: boolean; problem?: string } | { ok: false; error: string; status: number };

const NOT_OURS = (zone: string) =>
  `${zone} isn't a domain bought or moved here, so its DNS isn't ours: the catch-all needs that (buy it with buyDomain, or ask support to move it here).`;

/**
 * Every subdomain of the zone to one app of the company (production). The
 * zone must be the company's in one of our accounts; the app must exist
 * (the caller checks). Setting it again with another app switches it.
 * A failure that the platform must fix (a token permission, Cloudflare
 * down) keeps the setting, and the cron tries again (live: false, problem);
 * one the founder must fix (a DNS-only "*" record, a route of another
 * Worker) undoes everything and says what's in the way.
 */
export async function setCatchall(env: Env, companyId: string, input: unknown, app: string, opts: { actor?: string } = {}): Promise<SetResult> {
  const z = cleanZone(input);
  if ("error" in z) return { ok: false, error: z.error, status: 400 };
  const zone = z.zone;
  const owner = await zoneOwner(env.DB, zone);
  if (!owner) return { ok: false, error: NOT_OURS(zone), status: 404 };
  if (owner.companyId !== companyId) return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  const acct = edgeAccount(env, owner.account);
  if (!acct) return { ok: false, error: "The catch-all isn't configured on this server yet.", status: 503 };
  const held = await wildcardOwner(env.DB, zone);
  if (held && held !== companyId) return { ok: false, error: `Another company still has "*" on ${zone}. Ask support to release it.`, status: 409 };
  // Addresses of a company of another account in the zone (a former
  // owner's): they would win over the catch-all, so they go first
  const strangers = await env.DB.prepare(
    `SELECT d.hostname FROM custom_domain d JOIN "company" a ON a.id = d.company_id
     WHERE (d.hostname = ?1 OR d.hostname LIKE ?2) AND d.company_id != ?3 AND a.user_id IS NOT (SELECT user_id FROM "company" WHERE id = ?3) LIMIT 3`
  )
    .bind(zone, "%." + zone, companyId)
    .all<{ hostname: string }>();
  if ((strangers.results || []).length) return { ok: false, error: `Another company still has addresses on ${zone} (${strangers.results.map((r) => r.hostname).join(", ")}). Ask support to release them.`, status: 409 };

  const existing = await getCatchall(env.DB, zone);
  // It runs in another company of the same owner (it moved with its app, or
  // the domain moved here without it): it switches here, its route stays
  const sibling =
    existing && existing.company_id !== companyId && existing.state !== "removing" && existing.account === owner.account && (!owner.zoneId || owner.zoneId === existing.zone_id)
      ? !!(await env.DB.prepare(`SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ? AND b.id = ?`).bind(existing.company_id, companyId).first())
      : false;
  if (existing && existing.company_id !== companyId && !sibling) {
    // Left by a company that no longer owns the zone: cleaned up first
    const gone = await cleanupCatchall(env, existing);
    if (!gone.ok) return { ok: false, error: "The domain's previous catch-all is still being removed. Try again in a few minutes.", status: 409 };
  }
  const mine = existing && (sibling || existing.company_id === companyId) && existing.state !== "removing" ? existing : null;
  if (mine && !sibling && mine.app_name === app && mine.state === "live") return { ok: true, zone, app, live: true };
  if (existing && existing.company_id === companyId && existing.state === "removing") {
    const gone = await cleanupCatchall(env, existing);
    if (!gone.ok) return { ok: false, error: "The catch-all is still being removed. Try again in a few minutes.", status: 409 };
  }

  // Cloudflare's API in our accounts (shared): paid companies 10x (paid-limits.ts)
  const paid = await isPaidCompany(env.DB, companyId);
  const perDay = paidCeiling(CATCHALL_CHANGES_PER_DAY, paid);
  if (!(await reserveDailyLimit(env.DB, `catchall:${companyId}`, perDay)))
    return { ok: false, error: `That's ${perDay} catch-all changes today, the most a day. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };

  const now = new Date().toISOString();
  if (mine) {
    const r = await env.DB.prepare(
      `UPDATE domain_catchall SET company_id = ?1, app_name = ?2, updated_at = ?3 WHERE zone = ?4 AND company_id = ?5 AND state != 'removing'
       AND EXISTS (SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ?5 AND b.id = ?1)`
    )
      .bind(companyId, app, now, zone, mine.company_id)
      .run();
    if (!r.meta.changes) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    const fresh = (await getCatchall(env.DB, zone))!;
    if (fresh.state === "live") return { ok: true, zone, app, live: true };
    return finish(env, fresh, zone, app);
  }
  let zoneId = owner.zoneId;
  const found = await findZone(owner.account, acct, zone);
  if (!found.ok) return { ok: false, error: found.error, status: found.denied ? 503 : 502 };
  if (!found.result) return { ok: false, error: `${zone} has no DNS zone in our Cloudflare account.`, status: 404 };
  if (found.result.status && found.result.status !== "active") return { ok: false, error: `${zone}'s DNS isn't active at Cloudflare yet (${found.result.status}): its nameservers must be Cloudflare's first.`, status: 409 };
  zoneId = found.result.id;
  try {
    const r = await env.DB.prepare(
      `INSERT INTO domain_catchall (zone, company_id, app_name, env, account, zone_id, state, created_by, created_at, updated_at)
       SELECT ?1, ?2, ?3, 'production', ?4, ?5, 'pending', ?6, ?7, ?7 WHERE ${COMPANY_EXISTS_SQL}`
    )
      .bind(zone, companyId, app, owner.account, zoneId, opts.actor || null, now)
      .run();
    if (!r.meta.changes) return { ok: false, error: NO_SUCH_COMPANY, status: 403 };
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    throw e;
  }
  return finish(env, (await getCatchall(env.DB, zone))!, zone, app);
}

/** What an app serves on the founder's own domains: its addresses, and
 *  "*.<zone>" for a zone whose every subdomain goes to it. A move takes
 *  them along (withDomains); not those it added for its own users
 *  (app-user-domains.ts), which always go along. */
export async function appServes(db: D1Database, companyId: string, app: string): Promise<{ hosts: { hostname: string; env: string }[]; served: string[] }> {
  const hosts = (await db.prepare(`SELECT hostname, env FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by IS NULL ORDER BY hostname`).bind(companyId, app).all<{ hostname: string; env: string }>()).results || [];
  return { hosts, served: [...hosts.map((h) => h.hostname), ...(await appCatchalls(db, companyId, app)).map((z) => "*." + z)] };
}

/** The zones whose every subdomain goes to this app */
export async function appCatchalls(db: D1Database, companyId: string, app: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT zone FROM domain_catchall WHERE company_id = ? AND app_name = ? AND state != 'removing' ORDER BY zone`)
    .bind(companyId, app)
    .all<{ zone: string }>()
    .catch(beforeMigration({ results: [] as { zone: string }[] } as D1Result<{ zone: string }>));
  return (results || []).map((r) => r.zone);
}

async function finish(env: Env, row: CatchallRow, zone: string, app: string): Promise<SetResult> {
  const s = await syncCatchall(env, row);
  if (s.ok) return { ok: true, zone, app, live: true };
  if (s.removed) return { ok: false, error: s.error, status: 409 };
  if (s.retry) return { ok: true, zone, app, live: false, problem: s.error };
  // The founder's to fix: nothing of it stays
  await cleanupCatchall(env, (await getCatchall(env.DB, zone)) || row);
  return { ok: false, error: s.error, status: 409 };
}

type Sync = { ok: true } | { ok: false; error: string; retry: boolean; removed?: true };

/** Names under the zone with a proxied record of their own (not "*"): they
 *  keep their own origin (a route without a worker). */
function ownProxied(records: DnsRec[], zone: string): string[] {
  const star = catchallName(zone);
  const names = records
    .filter((r) => r.proxied && ["A", "AAAA", "CNAME"].includes(r.type))
    .map((r) => r.name.toLowerCase())
    .filter((n) => n !== zone && n !== star && n.endsWith("." + zone));
  return [...new Set(names)].sort();
}

/**
 * Make Cloudflare match the row: the route *.<zone>/* to the edge worker,
 * a route without a worker for each name with a proxied record of its own
 * (and none left for names that lost theirs), then the proxied "*" record
 * (made, or an existing DNS-only CNAME to us turned proxied). The route
 * comes before the record, so "*" never resolves without the worker.
 * What we made is written down as we go (removal deletes only that).
 */
export async function syncCatchall(env: Env, row: CatchallRow): Promise<Sync> {
  const which = row.account;
  const acct = edgeAccount(env, which);
  const fail = async (error: string, retry: boolean): Promise<Sync> => {
    const now = new Date().toISOString();
    await env.DB.prepare(`UPDATE domain_catchall SET state = CASE WHEN state = 'live' THEN 'live' ELSE 'failed' END, error = ?, updated_at = ? WHERE zone = ? AND state != 'removing'`)
      .bind(error.slice(0, 300), now, row.zone)
      .run();
    return { ok: false, error, retry };
  };
  if (!acct) return fail("The catch-all isn't configured on this server yet.", true);
  const zone = row.zone;
  // What this run made at Cloudflare, undone when the row was removed
  // meanwhile (a removal that overlaps: it deletes only what it can read)
  const undo: (() => Promise<unknown>)[] = [];
  const keep = async (column: "route_id" | "skip_routes" | "dns_record_id" | "dns_proxied_id", value: string): Promise<Sync | null> => {
    // (the setting this run read, also when it moved to another company meanwhile)
    const r = await env.DB.prepare(`UPDATE domain_catchall SET ${column} = ? WHERE zone = ? AND created_at = ? AND state != 'removing'`).bind(value, zone, row.created_at).run();
    if (r.meta.changes) return null;
    for (const u of undo.reverse()) await u().catch(() => null);
    undo.length = 0;
    return { ok: false, error: "The catch-all was removed meanwhile.", retry: false, removed: true };
  };
  const records = await listRecords(which, acct.token, row.zone_id);
  if (!records.ok) return fail(records.error, true);
  const star = catchallName(zone);
  const stars = records.result.filter((r) => r.name.toLowerCase() === star && ["A", "AAAA", "CNAME"].includes(r.type));
  const ours = stars.find((r) => r.id === row.dns_record_id || r.id === row.dns_proxied_id);
  const proxiedStar = stars.find((r) => r.proxied);
  const toUs = stars.find((r) => !r.proxied && r.type === "CNAME" && r.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET);
  if (!ours && !proxiedStar && stars.length && !toUs) {
    const s = stars[0];
    return fail(`${star} has a DNS-only record (${s.type} ${s.content}): delete it, or make it proxied, first.`, false);
  }

  // The routes
  const routes = await listRoutes(which, acct.token, row.zone_id);
  if (!routes.ok) return fail(routes.error, true);
  const pattern = `${star}/*`;
  let routeId = row.route_id && routes.result.some((r) => r.id === row.route_id) ? row.route_id : null;
  if (!routeId) {
    const same = routes.result.find((r) => r.pattern === pattern);
    if (same && same.script !== EDGE_SCRIPT) return fail(`${pattern} already ${same.script ? `runs the Worker ${same.script}` : "has a route without a Worker"}: remove that route first.`, false);
    if (same) routeId = same.id;
    else {
      const made = await cf<{ id: string }>(which, acct.token, "POST", `/zones/${encodeURIComponent(row.zone_id)}/workers/routes`, { pattern, script: EDGE_SCRIPT });
      if (!made.ok) {
        const missing = /script|10007|not found/i.test(made.error) && !made.denied;
        return fail(missing ? `The edge worker isn't deployed in the ${which} account yet (opadmin.sh edge-deploy ${which}).` : made.error, true);
      }
      routeId = made.result.id;
    }
    const id = routeId;
    undo.push(() => cf(which, acct.token, "DELETE", `/zones/${encodeURIComponent(row.zone_id)}/workers/routes/${encodeURIComponent(id)}`));
    const k = await keep("route_id", routeId);
    if (k) return k;
  }
  const skip: Record<string, string> = (() => {
    try {
      return JSON.parse(row.skip_routes || "{}") || {};
    } catch {
      return {};
    }
  })();
  const want = ownProxied(records.result, zone);
  for (const name of want) {
    if (skip[name] && routes.result.some((r) => r.id === skip[name])) continue;
    delete skip[name];
    // A route of its own on that name (anyone's): it decides already
    if (routes.result.some((r) => r.pattern === `${name}/*`)) continue;
    const made = await cf<{ id: string }>(which, acct.token, "POST", `/zones/${encodeURIComponent(row.zone_id)}/workers/routes`, { pattern: `${name}/*` });
    if (!made.ok) return fail(made.error, true);
    skip[name] = made.result.id;
    undo.push(() => cf(which, acct.token, "DELETE", `/zones/${encodeURIComponent(row.zone_id)}/workers/routes/${encodeURIComponent(made.result.id)}`));
  }
  for (const name of Object.keys(skip)) {
    if (want.includes(name)) continue;
    const del = await cf(which, acct.token, "DELETE", `/zones/${encodeURIComponent(row.zone_id)}/workers/routes/${encodeURIComponent(skip[name])}`);
    if (!del.ok && del.status !== 404) return fail(del.error, true);
    delete skip[name];
  }
  const ks = await keep("skip_routes", JSON.stringify(skip));
  if (ks) return ks;

  // The "*" record
  if (!ours && !proxiedStar) {
    if (toUs) {
      const p = await patchRecord(edge(which, acct.token), row.zone_id, toUs.id, { proxied: true });
      if (!p.ok) return fail(p.error, true);
      undo.push(() => patchRecord(edge(which, acct.token), row.zone_id, toUs.id, { proxied: false }));
      const k = await keep("dns_proxied_id", toUs.id);
      if (k) return k;
    } else {
      const made = await addRecord(edge<{ id: string }>(which, acct.token), row.zone_id, { type: "AAAA", name: star, content: ORIGINLESS, proxied: true, ttl: 1, comment: COMMENT });
      if (!made.ok) return fail(made.error, true);
      undo.push(() => deleteRecord(edge(which, acct.token), row.zone_id, made.result.id));
      const k = await keep("dns_record_id", made.result.id);
      if (k) return k;
    }
  }
  const now = new Date().toISOString();
  const live = await env.DB.prepare(`UPDATE domain_catchall SET state = 'live', error = NULL, synced_at = ?, updated_at = ? WHERE zone = ? AND created_at = ? AND state != 'removing'`)
    .bind(now, now, zone, row.created_at)
    .run();
  if (!live.meta.changes) {
    for (const u of undo.reverse()) await u().catch(() => null);
    return { ok: false, error: "The catch-all was removed meanwhile.", retry: false, removed: true };
  }
  return { ok: true };
}

/** Delete at Cloudflare what we made (routes, our "*" record; one we
 *  turned proxied back to DNS only), then the row. A 404 counts as done.
 *  When Cloudflare fails, the row stays as "removing" (never served) and
 *  the cron tries again. */
export async function cleanupCatchall(env: Env, given: CatchallRow): Promise<{ ok: boolean; error?: string }> {
  const now = new Date().toISOString();
  await env.DB.prepare(`UPDATE domain_catchall SET state = 'removing', updated_at = ? WHERE zone = ?`).bind(now, given.zone).run();
  // Read again once marked: a sync writes only before the mark (what it
  // made is here then) or not at all (it undoes what it made)
  const row = (await getCatchall(env.DB, given.zone)) || given;
  const acct = edgeAccount(env, row.account);
  if (!acct) return { ok: false, error: "The catch-all isn't configured on this server." };
  const which = row.account;
  const z = encodeURIComponent(row.zone_id);
  const errors: string[] = [];
  const gone = (r: Cf<unknown>) => r.ok || r.status === 404;
  let skip: Record<string, string> = {};
  try {
    skip = JSON.parse(row.skip_routes || "{}") || {};
  } catch {}
  // The main route first: no visitor reaches the edge worker anymore
  if (row.route_id) {
    const r = await cf(which, acct.token, "DELETE", `/zones/${z}/workers/routes/${encodeURIComponent(row.route_id)}`);
    if (gone(r)) await env.DB.prepare(`UPDATE domain_catchall SET route_id = NULL WHERE zone = ?`).bind(row.zone).run();
    else errors.push((r as { error: string }).error);
  }
  for (const [name, id] of Object.entries(skip)) {
    const r = await cf(which, acct.token, "DELETE", `/zones/${z}/workers/routes/${encodeURIComponent(id)}`);
    if (gone(r)) delete skip[name];
    else errors.push((r as { error: string }).error);
  }
  await env.DB.prepare(`UPDATE domain_catchall SET skip_routes = ? WHERE zone = ?`).bind(JSON.stringify(skip), row.zone).run();
  if (row.dns_record_id) {
    const r = await deleteRecord(edge(which, acct.token), row.zone_id, row.dns_record_id);
    if (gone(r)) await env.DB.prepare(`UPDATE domain_catchall SET dns_record_id = NULL WHERE zone = ?`).bind(row.zone).run();
    else errors.push((r as { error: string }).error);
  }
  if (row.dns_proxied_id) {
    // Back to DNS only, if it is still the CNAME to us we made proxied
    const rec = await getRecord(edge<DnsRec>(which, acct.token), row.zone_id, row.dns_proxied_id);
    const same =
      rec.ok && rec.result.type === "CNAME" && rec.result.proxied && rec.result.name.toLowerCase() === catchallName(row.zone) && rec.result.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET;
    const r = same ? await patchRecord(edge(which, acct.token), row.zone_id, row.dns_proxied_id, { proxied: false }) : rec;
    if (gone(r)) await env.DB.prepare(`UPDATE domain_catchall SET dns_proxied_id = NULL WHERE zone = ?`).bind(row.zone).run();
    else errors.push((r as { error: string }).error);
  }
  if (errors.length) {
    await env.DB.prepare(`UPDATE domain_catchall SET error = ? WHERE zone = ?`).bind(errors[0].slice(0, 300), row.zone).run();
    return { ok: false, error: errors[0] };
  }
  await env.DB.prepare(`DELETE FROM domain_catchall WHERE zone = ? AND state = 'removing'`).bind(row.zone).run();
  return { ok: true };
}

/** Stop the catch-all of a zone (the company's own): routing stops at once;
 *  Cloudflare's routes and our "*" record go now or with the cron. The
 *  DNS record stays when it wasn't ours. */
export async function removeCatchall(env: Env, companyId: string, input: unknown): Promise<{ ok: true; zone: string; pending: boolean } | { ok: false; error: string; status: number }> {
  const z = cleanZone(input);
  if ("error" in z) return { ok: false, error: z.error, status: 400 };
  const row = await getCatchall(env.DB, z.zone);
  if (!row || row.company_id !== companyId || row.state === "removing") return { ok: false, error: `${z.zone} has no catch-all in this company.`, status: 404 };
  const perDay = paidCeiling(CATCHALL_CHANGES_PER_DAY, await isPaidCompany(env.DB, companyId));
  // Removal always goes through; it only counts toward the day's changes
  await reserveDailyLimit(env.DB, `catchall:${companyId}`, perDay);
  const r = await cleanupCatchall(env, row);
  return { ok: true, zone: z.zone, pending: !r.ok };
}

/** A company deleted (or no longer allowed an own domain): its catch-alls
 *  stop now; Cloudflare's part goes now or with the cron. */
export async function removeCompanyCatchalls(env: Env, companyId: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT * FROM domain_catchall WHERE company_id = ?`).bind(companyId).all<CatchallRow>();
  for (const row of results || []) await cleanupCatchall(env, row).catch((e) => console.log("catch-all cleanup failed", String(e).slice(0, 120)));
}

/** The cron (every 15 minutes): removals left over, catch-alls whose zone
 *  isn't their owner's anymore (or whose company is gone), settings that
 *  didn't reach Cloudflare yet, and live ones about hourly (a proxied
 *  record added or deleted since). A few each run. */
export async function catchallTick(env: Env, now = Date.now()): Promise<void> {
  const { results: lost } = await env.DB.prepare(
    `SELECT c.* FROM domain_catchall c WHERE c.state != 'removing' AND (NOT ${OWNED_SQL} OR NOT EXISTS (SELECT 1 FROM "company" k WHERE k.id = c.company_id)) LIMIT 10`
  ).all<CatchallRow>();
  for (const row of lost || []) {
    console.log("catch-all removed: the zone isn't its owner's anymore");
    await cleanupCatchall(env, row).catch((e) => console.log("catch-all cleanup failed", String(e).slice(0, 120)));
  }
  const { results: removing } = await env.DB.prepare(`SELECT * FROM domain_catchall WHERE state = 'removing' ORDER BY updated_at LIMIT 10`).all<CatchallRow>();
  for (const row of removing || []) await cleanupCatchall(env, row).catch((e) => console.log("catch-all cleanup failed", String(e).slice(0, 120)));
  const { results: due } = await env.DB.prepare(
    `SELECT * FROM domain_catchall WHERE state IN ('pending', 'failed') OR (state = 'live' AND COALESCE(synced_at, '') < ?) ORDER BY COALESCE(synced_at, '') LIMIT 10`
  )
    .bind(new Date(now - RESYNC_MS).toISOString())
    .all<CatchallRow>();
  for (const row of due || []) await syncCatchall(env, row).catch((e) => console.log("catch-all sync failed", String(e).slice(0, 120)));
}

/** After a DNS change through the domains tool: the zone's routes follow
 *  its proxied records now (best effort; the cron catches up). */
export async function resyncCatchallZone(env: Env, zone: string): Promise<void> {
  const row = await getCatchall(env.DB, zone).catch(beforeMigration(null));
  if (row && row.state !== "removing") await syncCatchall(env, row).catch((e) => console.log("catch-all sync failed", String(e).slice(0, 120)));
}

/** A route pattern (host part, "*" allowed at its start) covers this hostname. */
function routeCovers(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase().replace(/^[a-z*]+:\/\//, "").split("/")[0];
  return p.startsWith("*") ? host.endsWith(p.slice(1)) : p === host;
}
/** A Worker that isn't our edge worker answers (part of) this hostname in
 *  the zone: it runs only while the hostname's record is proxied. */
export function otherWorkerOn(routes: RouteRec[], host: string): boolean {
  return routes.some((r) => !!r.script && r.script !== EDGE_SCRIPT && routeCovers(r.pattern, host));
}

/** What the domain page and the AI show for a zone */
export function catchallView(row: CatchallRow) {
  return {
    name: catchallName(row.zone),
    zone: row.zone,
    app: row.app_name,
    live: row.state === "live",
    ...(row.state !== "live" && row.error ? { problem: row.error } : {})
  };
}

// ---------- Admin: the edge worker and zones of the platform account ----------

type Out = { ok: true; [k: string]: unknown } | { ok: false; error: string; status?: number };

/** The platform's address the edge worker forwards to */
export function platformOrigin(env: Env): string {
  const v = env.EDGE_PLATFORM_ORIGIN || env.BETTER_AUTH_URL || "https://openpolsia.com";
  try {
    return new URL(v).origin;
  } catch {
    return "https://openpolsia.com";
  }
}

/** Upload the edge worker (EDGE_WORKER_SOURCE) to one of our accounts,
 *  with the platform's address and the shared secret (the platform's own
 *  EDGE_FORWARD_SECRET: nobody copies it by hand), and no workers.dev
 *  address. Needs "Workers Scripts: Edit" on that account. */
export async function deployEdge(env: Env, which: EdgeAccount): Promise<Out> {
  const acct = edgeAccount(env, which);
  if (!acct) return { ok: false, error: which === "registrar" ? "CF_REGISTRAR_ACCOUNT_ID and CF_REGISTRAR_TOKEN aren't set" : "CF_EDGE_PLATFORM_ACCOUNT_ID and CF_EDGE_PLATFORM_TOKEN aren't set", status: 400 };
  if (!env.EDGE_FORWARD_SECRET || env.EDGE_FORWARD_SECRET.length < 32) return { ok: false, error: "EDGE_FORWARD_SECRET isn't set on the platform (32+ characters)", status: 400 };
  const origin = platformOrigin(env);
  const form = new FormData();
  form.append(
    "metadata",
    new Blob(
      [
        JSON.stringify({
          main_module: "edge.js",
          compatibility_date: "2025-01-01",
          bindings: [
            { type: "plain_text", name: "PLATFORM_ORIGIN", text: origin },
            { type: "secret_text", name: "EDGE_FORWARD_SECRET", text: env.EDGE_FORWARD_SECRET }
          ]
        })
      ],
      { type: "application/json" }
    )
  );
  form.append("edge.js", new Blob([EDGE_WORKER_SOURCE], { type: "application/javascript+module" }), "edge.js");
  const put = await cf<{ id?: string; etag?: string }>(which, acct.token, "PUT", `/accounts/${encodeURIComponent(acct.id)}/workers/scripts/${EDGE_SCRIPT}`, form);
  if (!put.ok) return { ok: false, error: put.error, status: put.denied ? 403 : 502 };
  const sub = await cf(which, acct.token, "POST", `/accounts/${encodeURIComponent(acct.id)}/workers/scripts/${EDGE_SCRIPT}/subdomain`, { enabled: false });
  return { ok: true, account: which, script: EDGE_SCRIPT, origin, ...(sub.ok ? {} : { warning: `workers.dev address not turned off: ${sub.error}` }) };
}

/** Give a zone of one of our accounts (default the platform's) to a
 *  company, or take it back (remove: its catch-all stops at once). The zone
 *  must be in that account; a domain registered here belongs to its
 *  registration's company and can't be given. */
export async function grantZone(env: Env, b: Record<string, unknown>): Promise<Out> {
  const z = cleanZone(b.zone);
  if ("error" in z) return { ok: false, error: `zone: ${z.error}` };
  const zone = z.zone;
  if (b.remove === true) {
    const r = await env.DB.prepare(`DELETE FROM owned_zone WHERE zone = ? RETURNING company_id`).bind(zone).first<{ company_id: string }>();
    // Only a catch-all that stood on this grant goes: one its company still
    // owns on the same account (a registration here, after a move of the
    // zone to the registrar account) stays live
    const c = await getCatchall(env.DB, zone);
    const owner = c ? await zoneOwner(env.DB, zone) : null;
    const owned = owner?.account === c?.account && !!(await env.DB.prepare(`SELECT 1 AS x FROM domain_catchall c WHERE c.zone = ? AND ${OWNED_SQL}`).bind(zone).first());
    const orphaned = !!c && !owned;
    if (c && orphaned) await cleanupCatchall(env, c);
    return r ? { ok: true, removed: zone, catchallRemoved: orphaned } : { ok: false, error: `${zone} isn't granted`, status: 404 };
  }
  const which: EdgeAccount = b.account === "registrar" ? "registrar" : "platform";
  const ref = String(b.company ?? "").trim();
  if (!ref) return { ok: false, error: "company: its id or slug" };
  const company = await env.DB.prepare(`SELECT id, slug FROM "company" WHERE id = ?1 OR slug = lower(?1) LIMIT 1`).bind(ref).first<{ id: string; slug: string }>();
  if (!company) return { ok: false, error: `No company ${ref}`, status: 404 };
  const reg = await env.DB.prepare(`SELECT company_id FROM domain_registration WHERE domain = ? AND state = 'registered' AND sandbox = 0 LIMIT 1`).bind(zone).first<{ company_id: string }>();
  if (reg) return { ok: false, error: `${zone} is registered here (company ${reg.company_id}): it is that company's already`, status: 409 };
  // A zone moved here by Use Firmkit DNS (domain-dns-move.ts): its founder
  // edits its DNS (source 'dns-move'). Taken from a company only with force;
  // an orphaned one (its company deleted) is given with that source kept
  const move = await env.DB.prepare(`SELECT company_id, state FROM dns_move WHERE zone = ?`)
    .bind(zone)
    .first<{ company_id: string; state: string }>()
    .catch(() => null);
  if (move && move.state !== "orphaned" && move.company_id !== company.id && b.force !== true)
    return { ok: false, error: `${zone} is a DNS move of company ${move.company_id} (${move.state}): its founder manages its DNS. Add --force to take it over (they lose that).`, status: 409 };
  const acct = edgeAccount(env, which);
  if (!acct) return { ok: false, error: `The ${which} account isn't configured`, status: 400 };
  const found = await findZone(which, acct, zone);
  if (!found.ok) return { ok: false, error: found.error, status: found.denied ? 403 : 502 };
  if (!found.result) return { ok: false, error: `No zone ${zone} in the ${which} account`, status: 404 };
  // A DNS move given back (orphaned, or to its own company): it stays one, with DNS editing
  const givenBack = !!move && which === "registrar" && (move.state === "orphaned" || move.company_id === company.id);
  const now = new Date().toISOString();
  if (givenBack && found.result.status !== "active") {
    // Not active yet at Cloudflare: a pending move of that company, with a fresh 14 days; the cron makes
    // it theirs (with DNS editing) once active, and the founder gets the reminder as usual
    if (move.state === "orphaned")
      await env.DB.prepare(`UPDATE dns_move SET company_id = ?, state = 'pending', created_at = ?, checked_at = NULL, ns_away_at = NULL, reminded_at = NULL, activated_at = NULL WHERE zone = ?`)
        .bind(company.id, now, zone)
        .run();
    return { ok: true, granted: zone, company: company.slug, account: which, zoneStatus: found.result.status || null, dnsMove: "pending: the company's once its nameservers point here (DNS editing then)" };
  }
  const keepsMove = givenBack;
  await env.DB.prepare(
    `INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES (?1, ?2, ?3, ?4, ?6, ?5)
     ON CONFLICT(zone) DO UPDATE SET company_id = ?2, account = ?3, zone_id = ?4, source = ?6, created_at = ?5`
  )
    .bind(zone, company.id, which, found.result.id, now, keepsMove ? "dns-move" : "admin")
    .run();
  if (keepsMove) await env.DB.prepare(`UPDATE dns_move SET company_id = ?, state = 'active', activated_at = COALESCE(activated_at, ?), checked_at = ? WHERE zone = ?`).bind(company.id, now, now, zone).run();
  // Taken over with force: the move isn't that company's anymore
  else if (move) await env.DB.prepare(`DELETE FROM dns_move WHERE zone = ?`).bind(zone).run();
  return { ok: true, granted: zone, company: company.slug, account: which, zoneStatus: found.result.status || null, ...(keepsMove ? { dnsMove: "kept: the company's founder edits its DNS" } : {}) };
}

/** The admin's routes (admin.ts runs them, audited; scripts/opadmin.sh):
 *   POST /admin/api/domains/edge-deploy  {account: registrar | platform}
 *   POST /admin/api/domains/zone-grant   {zone, company, account?, remove?, force?}
 *   GET  /admin/api/domains/catchalls    every catch-all, its state and problem */
export async function handleCatchallAdmin(request: Request, env: Env, url: URL): Promise<Response | null> {
  const p = url.pathname;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  if (p === "/admin/api/domains/catchalls" && request.method === "GET") {
    const { results } = await env.DB.prepare(`SELECT c.*, k.slug FROM domain_catchall c LEFT JOIN "company" k ON k.id = c.company_id ORDER BY c.zone`).all<CatchallRow & { slug: string | null }>();
    const { results: zones } = await env.DB.prepare(`SELECT o.*, k.slug FROM owned_zone o LEFT JOIN "company" k ON k.id = o.company_id ORDER BY o.zone`).all();
    // Use Firmkit DNS (domain-dns-move.ts, migration 0104)
    const { results: moves } = await env.DB.prepare(`SELECT m.zone, m.state, m.name_servers, m.created_at, m.activated_at, k.slug FROM dns_move m LEFT JOIN "company" k ON k.id = m.company_id ORDER BY m.zone`)
      .all()
      .catch(() => ({ results: [] }));
    return json({
      catchalls: (results || []).map((r) => ({ zone: r.zone, company: r.slug || r.company_id, app: r.app_name, account: r.account, state: r.state, error: r.error, syncedAt: r.synced_at })),
      grantedZones: zones || [],
      dnsMoves: moves || []
    });
  }
  if (p !== "/admin/api/domains/edge-deploy" && p !== "/admin/api/domains/zone-grant") return null;
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  let b: Record<string, unknown> = {};
  try {
    const v = JSON.parse(await request.text());
    if (v && typeof v === "object" && !Array.isArray(v)) b = v;
  } catch {}
  const r =
    p === "/admin/api/domains/edge-deploy"
      ? b.account === "registrar" || b.account === "platform"
        ? await deployEdge(env, b.account)
        : ({ ok: false, error: 'account: "registrar" or "platform"' } as Out)
      : await grantZone(env, b);
  return json(r, r.ok ? 200 : (r as { status?: number }).status || 400);
}
