// Custom domains: an app of a company (usually the website, the main app
// "site") on the founder's own hostname (e.g. www.mybusiness.com) through
// Cloudflare for SaaS. An app environment (production: the live version;
// preview: the latest preview, e.g. preview.mybusiness.com, never indexed)
// can have several hostnames, as a Cloudflare Worker has several custom
// domains: each serves it directly (same response, no redirect), e.g.
// example.com and api.example.com. One of them is its main address
// (is_primary, migration 0110): links, the dashboard, emails, the
// openpolsia.app redirect and the others' canonical. The first hostname
// is the main one; connectDomain's `primary` makes another one main;
// removing the main one makes the oldest other one main.
//
// 1. Only when the hostname was connected on OpenPolsia before by a
//    different company (see domain_history), the founder first proves
//    ownership with a TXT record _openpolsia.<hostname> =
//    openpolsia-verify=<token> (checked over DNS-over-HTTPS). Until then
//    nothing is created at Cloudflare and the hostname isn't served, so a
//    CNAME to us left over from the earlier owner can't be claimed by
//    someone else. A new hostname only needs the CNAME.
// 2. Then the Cloudflare custom hostname is created. With the CNAME to
//    fallback.openpolsia.com in place Cloudflare validates the hostname and
//    issues the certificate (HTTP DCV, served by Cloudflare's edge), and the
//    traffic reaches this worker through the "*/*" route on the zone.
// 3. An address that still serves a site elsewhere moves without downtime
//    instead (move = 'waiting', see domain-move.ts): its hostname is made
//    with TXT certificate validation, the founder adds the records Cloudflare
//    gives first (the certificate's delegated _acme-challenge CNAME and,
//    off Cloudflare, the hostname's pre-validation TXT), and only then
//    changes the record: hostname and certificate are ready by then. Until
//    the record reaches us its status is held at "pending" (heldStatus).
// API: https://developers.cloudflare.com/api/resources/custom_hostnames/

import { DNS_CHANGES_PER_DAY, reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import type { Env } from "../../platform/types";
import { MAIN_APP, type AppEnv } from "../hosting/apps";
import { ADDED_BY_APP, ADDED_BY_APP_OFF, FOUNDER_ROW, normalizeHostname, targetOf } from "./hostname";
import { reachesUsNow, type ReachRow } from "./domain-reach";
import { catchallBlocks, removeCompanyCatchalls } from "./domain-catchall";
import { beforeMigration } from "./host-routes";

export { FOUNDER_ROW, MAX_HOSTNAME_LENGTH, isPlatformHost, isServable, normalizeHostname, targetOf } from "./hostname";

/** Which app and environment a domain serves. */
export interface DomainTarget {
  app: string;
  env: AppEnv;
}

/** Don't call Cloudflare for a row refreshed less than this long ago. */
const REFRESH_MIN_MS = 30_000;
/** Active domains are re-read from Cloudflare at most this often. */
const ACTIVE_REFRESH_MS = 10 * 60_000;

export interface CustomDomainRow {
  hostname: string;
  company_id: string;
  /** The app it serves ("site": the website) */
  app_name: string;
  /** production or preview */
  env: string;
  token: string;
  verified_at: string | null;
  cf_id: string | null;
  status: string | null;
  ssl_status: string | null;
  verification: string | null;
  active_at: string | null;
  created_at: string;
  updated_at: string;
  /** Move without downtime (domain-move.ts): null, 'waiting' or 'done' */
  move?: string | null;
  /** 1: the app environment's main address (at most one; none marked: the oldest) */
  is_primary?: number | null;
  /** 1: page loads go on to its twin (x <-> www.x) of the same app
   *  environment, also when that one isn't main (kept by a move: migration 0139) */
  to_twin?: number | null;
  /** Read with the row when serving (host-lookup.ts): its twin, when that
   *  is a live address of the same app environment */
  twin?: string | null;
  /** 'app': a hostname an app added for one of its own users
   *  (app-user-domains.ts, migration 0146); NULL: the founder's */
  added_by?: string | null;
}

/** SQL ORDER BY of an app environment's hostnames: the main address first
 *  (marked, else the oldest), then the others by age. */
export const PRIMARY_ORDER = "COALESCE(is_primary, 0) DESC, created_at, hostname";

/** move: the address still serves a site elsewhere; hostname and
 *  certificate are made before its record is changed (domain-move.ts) */
export const MOVE_WAITING = "waiting";
/** move: its record reaches us now (switched) */
export const MOVE_DONE = "done";

/** What Cloudflare returns for a custom hostname (the fields we use). */
interface CfCustomHostname {
  id: string;
  hostname: string;
  status?: string;
  verification_errors?: string[];
  ownership_verification?: { type?: string; name?: string; value?: string };
  ownership_verification_http?: { http_url?: string; http_body?: string };
  ssl?: {
    status?: string;
    method?: string;
    validation_records?: {
      txt_name?: string;
      txt_value?: string;
      http_url?: string;
      http_body?: string;
      cname?: string;
      cname_target?: string;
      status?: string;
    }[];
    /** Delegated DCV: _acme-challenge.<hostname> CNAME <cname_target> (made
     *  once, then Cloudflare renews by itself) */
    dcv_delegation_records?: { cname?: string; cname_target?: string }[];
    validation_errors?: { message?: string }[];
  };
}

/** The hostname status kept in D1. A move that hasn't switched yet keeps
 *  "pending" while Cloudflare says active: the address isn't the app's
 *  until its record reaches us (no redirect, no "is live" email, not
 *  live on the page), yet still served (SERVE_STATUSES), so the first
 *  visitor after the switch gets the site. Cloudflare's own status stays
 *  in the verification (cf_status). */
export function heldStatus(status: string | null | undefined, move: string | null | undefined): string | null {
  if (move === MOVE_WAITING && (status === "active" || status === "active_redeploying")) return "pending";
  return status || null;
}

export function isLive(row: Pick<CustomDomainRow, "status" | "ssl_status">): boolean {
  return row.status === "active" && row.ssl_status === "active";
}

// --- Ownership proof (TXT record over DNS-over-HTTPS) ---

export function txtName(hostname: string): string {
  return "_openpolsia." + hostname;
}

export function txtValue(token: string): string {
  return "openpolsia-verify=" + token;
}

export function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** True when _openpolsia.<hostname> has the TXT record with this token.
 *  Asks Cloudflare's resolver, then Google's (a second chance when one
 *  still has an old negative answer cached). */
export async function hasOwnershipTxt(hostname: string, token: string): Promise<boolean> {
  const want = txtValue(token);
  const name = encodeURIComponent(txtName(hostname));
  for (const url of [
    `https://cloudflare-dns.com/dns-query?name=${name}&type=TXT`,
    `https://dns.google/resolve?name=${name}&type=TXT`,
  ]) {
    try {
      const res = await fetch(url, { headers: { Accept: "application/dns-json" } });
      if (!res.ok) continue;
      const data = (await res.json()) as { Answer?: { type?: number; data?: string }[] };
      for (const a of data.Answer || []) {
        if (a.type !== 16 || typeof a.data !== "string") continue;
        // TXT data comes quoted, long values split into several strings
        const value = a.data.trim().replace(/"\s+"/g, "").replace(/^"|"$/g, "").trim();
        if (value === want) return true;
      }
    } catch (e) {
      console.log("dns txt lookup failed", String(e).slice(0, 120));
    }
  }
  return false;
}

// --- Cloudflare API ---

export function cfConfigured(env: Env): boolean {
  return !!env.CF_SAAS_TOKEN && !!env.CF_ZONE_ID;
}

type CfResult<T> = { ok: true; result: T } | { ok: false; error: string; httpStatus: number };

async function cf<T>(env: Env, method: string, path: string, body?: unknown): Promise<CfResult<T>> {
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server.", httpStatus: 0 };
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/custom_hostnames${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.CF_SAAS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as { success?: boolean; result?: T; errors?: { code?: number; message?: string }[] } | null;
    if (!res.ok || !data?.success) {
      const err = data?.errors?.[0];
      console.log("cloudflare custom hostname error", method, res.status, err?.code);
      return { ok: false, error: err?.message || `Cloudflare returned ${res.status}`, httpStatus: res.status };
    }
    return { ok: true, result: data.result as T };
  } catch (e) {
    console.log("cloudflare custom hostname request failed", method, String(e).slice(0, 120));
    return { ok: false, error: "Couldn't reach Cloudflare, please try again.", httpStatus: 0 };
  }
}

export function isNotFound(r: { ok: false; error: string; httpStatus: number }): boolean {
  return r.httpStatus === 404 || /not found|does not exist/i.test(r.error);
}

/** The certificate's settings: DV, TLS 1.2+; HTTP DCV, or TXT DCV for a
 *  move without downtime (the founder delegates _acme-challenge with one
 *  CNAME, so the certificate is made before the record points to us). */
function sslOf(method: "http" | "txt") {
  return { method, type: "dv", settings: { min_tls_version: "1.2" } };
}

/** POST /zones/{zone}/custom_hostnames (HTTP DCV, or TXT with `move`). */
export function createCustomHostname(env: Env, hostname: string, opts: { move?: boolean } = {}) {
  return cf<CfCustomHostname>(env, "POST", "", { hostname, ssl: sslOf(opts.move ? "txt" : "http") });
}

/** PATCH /zones/{zone}/custom_hostnames/{id} with the certificate's
 *  settings: Cloudflare checks the hostname and the certificate again now
 *  (not at its next retry), and with another method switches to it. */
export function patchCustomHostname(env: Env, id: string, method: "http" | "txt") {
  return cf<CfCustomHostname>(env, "PATCH", "/" + encodeURIComponent(id), { ssl: sslOf(method) });
}

/** GET /zones/{zone}/custom_hostnames/{id} */
export function getCustomHostname(env: Env, id: string) {
  return cf<CfCustomHostname>(env, "GET", "/" + encodeURIComponent(id));
}

/** DELETE /zones/{zone}/custom_hostnames/{id} */
export function deleteCustomHostname(env: Env, id: string) {
  return cf<{ id: string }>(env, "DELETE", "/" + encodeURIComponent(id));
}

/** The validation details worth keeping (and showing) from a Cloudflare result. */
export function verificationOf(h: CfCustomHostname) {
  return {
    ownership_verification: h.ownership_verification || null,
    ownership_verification_http: h.ownership_verification_http || null,
    ssl_method: h.ssl?.method || null,
    validation_records: h.ssl?.validation_records || [],
    dcv_delegation_records: h.ssl?.dcv_delegation_records || [],
    // Cloudflare's own statuses (status in D1 may be held, heldStatus)
    cf_status: h.status || null,
    errors: [
      ...(h.verification_errors || []),
      ...(h.ssl?.validation_errors || []).map((e) => e.message || "").filter(Boolean),
    ],
  };
}

// --- D1 ---

/** The main address of one app environment of a company (never one of the
 *  app's users' own hostnames). */
export async function getTargetDomain(env: Env, companyId: string, target: DomainTarget): Promise<CustomDomainRow | null> {
  return env.DB.prepare(`SELECT * FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = ? AND ${FOUNDER_ROW()} ORDER BY ${PRIMARY_ORDER} LIMIT 1`)
    .bind(companyId, target.app, target.env)
    .first<CustomDomainRow>();
}

/** Every hostname the founder connected to one app environment of a
 *  company, the main one first (not its users' own: app-user-domains.ts). */
export async function getTargetDomains(env: Env, companyId: string, target: DomainTarget): Promise<CustomDomainRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = ? AND ${FOUNDER_ROW()} ORDER BY ${PRIMARY_ORDER}`)
    .bind(companyId, target.app, target.env)
    .all<CustomDomainRow>();
  return results || [];
}

/** After a hostname left an app environment: when none of the others is
 *  marked main, the oldest one the founder connected becomes the main
 *  address (never one of the app's users' own). */
export async function promotePrimary(db: D1Database, companyId: string, target: DomainTarget): Promise<void> {
  await db
    .prepare(
      `UPDATE custom_domain SET is_primary = 1 WHERE hostname = (
         SELECT hostname FROM custom_domain WHERE company_id = ?1 AND app_name = ?2 AND env = ?3 AND ${FOUNDER_ROW()} ORDER BY created_at, hostname LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM custom_domain WHERE company_id = ?1 AND app_name = ?2 AND env = ?3 AND is_primary = 1)`
    )
    .bind(companyId, target.app, target.env)
    .run()
    .catch((e) => console.log("main address not promoted", String(e).slice(0, 120)));
}

/** Make this hostname its app environment's main address (the other ones
 *  stay, as other addresses). One batch: never two main ones. */
export async function setPrimary(db: D1Database, row: Pick<CustomDomainRow, "hostname" | "company_id" | "app_name" | "env">): Promise<void> {
  const t = targetOf(row);
  await db.batch([
    db.prepare(`UPDATE custom_domain SET is_primary = NULL WHERE company_id = ? AND app_name = ? AND env = ? AND hostname != ? AND is_primary = 1`).bind(row.company_id, t.app, t.env, row.hostname),
    db.prepare(`UPDATE custom_domain SET is_primary = 1 WHERE hostname = ? AND company_id = ? AND ${FOUNDER_ROW()}`).bind(row.hostname, row.company_id)
  ]);
  // Made main: its own page loads stay here, also once another one is main
  // (a redirect to its twin that a move kept is the founder's choice no more)
  await db
    .prepare(`UPDATE custom_domain SET to_twin = NULL WHERE hostname = ? AND company_id = ? AND to_twin IS NOT NULL`)
    .bind(row.hostname, row.company_id)
    .run()
    .catch((e) => console.log("twin redirect not cleared", String(e).slice(0, 120)));
}

/** x and www.x: the other one of the two (the pair whose page loads go on
 *  to one of them, company-host.ts). Not in hostname.ts: what every server
 *  starts doesn't need it (host-lookup.ts writes it in SQL). */
export function twinHostname(hostname: string): string {
  return hostname.startsWith("www.") ? hostname.slice(4) : "www." + hostname;
}

/** The same in SQL, of a column or parameter `h` */
export const TWIN_SQL = (h: string) => `(CASE WHEN substr(${h}, 1, 4) = 'www.' THEN substr(${h}, 5) ELSE 'www.' || ${h} END)`;

/** An address went: its twin (x <-> www.x) no longer sends page loads on
 *  to it (to_twin; also when it is connected again later) */
async function forgetTwin(db: D1Database, row: Pick<CustomDomainRow, "hostname" | "company_id">): Promise<void> {
  await db
    .prepare(`UPDATE custom_domain SET to_twin = NULL WHERE hostname = ? AND company_id = ? AND to_twin IS NOT NULL`)
    .bind(twinHostname(row.hostname), row.company_id)
    .run()
    .catch((e) => console.log("twin redirect not cleared", String(e).slice(0, 120)));
}

/** Every domain the founder connected to a company (all apps, both
 *  environments; not its apps' users' own: app-user-domains.ts). */
export async function getCompanyDomains(env: Env, companyId: string): Promise<CustomDomainRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM custom_domain WHERE company_id = ? AND ${FOUNDER_ROW()} ORDER BY created_at`).bind(companyId).all<CustomDomainRow>();
  return results || [];
}

export async function getDomainByHostname(env: Env, hostname: string): Promise<CustomDomainRow | null> {
  return env.DB.prepare(`SELECT * FROM custom_domain WHERE hostname = ?`).bind(hostname.toLowerCase()).first<CustomDomainRow>();
}

export async function saveFromCloudflare(env: Env, row: CustomDomainRow, h: CfCustomHostname) {
  const now = new Date().toISOString();
  const status = heldStatus(h.status, row.move);
  const live = status === "active" && h.ssl?.status === "active";
  await env.DB.prepare(
    `UPDATE custom_domain SET cf_id = ?, status = ?, ssl_status = ?, verification = ?,
       active_at = COALESCE(active_at, ?), updated_at = ? WHERE hostname = ?`
  )
    .bind(h.id, status, h.ssl?.status || null, JSON.stringify(verificationOf(h)), live ? now : null, now, row.hostname)
    .run();
}

/** A certificate made with TXT validation (a move) that waits for its
 *  renewal's TXT while the address points to us (its _acme-challenge
 *  CNAME was deleted): switched to HTTP validation, which works on its
 *  own there. Cloudflare renews such a hostname over HTTP by itself when
 *  it can; this is the fallback. Returns Cloudflare's fresh answer when it
 *  switched. */
export async function renewalFallback(env: Env, row: ReachRow & Pick<CustomDomainRow, "active_at" | "move">, h: CfCustomHostname): Promise<CfCustomHostname | null> {
  if (!row.active_at || row.move === MOVE_WAITING || h.ssl?.method !== "txt") return null;
  if (h.ssl?.status !== "pending_validation") return null;
  if ((await reachesUsNow(env, row)) !== true) return null;
  const r = await patchCustomHostname(env, h.id, "http");
  if (!r.ok) return null;
  console.log("certificate renewal switched to http validation");
  return r.result;
}

/** A hostname Cloudflare marked "moved" (its DNS stopped pointing at us,
 *  e.g. while the domain's DNS moved) is never checked again by Cloudflare
 *  on its own: once it points to us again it is asked to check now, so it
 *  serves again without the founder removing and adding it. At most once
 *  per MOVED_RECHECK_MS per isolate and MOVED_RECHECKS_PER_DAY per hostname
 *  (the domain page polls; public DNS can show our addresses while
 *  Cloudflare still disagrees). An active certificate keeps its method;
 *  otherwise HTTP (it points to us, so HTTP validation works). Returns
 *  Cloudflare's fresh answer when it asked. */
const MOVED_RECHECK_MS = 10 * 60_000;
const MOVED_RECHECKS_PER_DAY = 48;
const movedAsked = new Map<string, number>();
export async function movedBack(env: Env, row: ReachRow, h: CfCustomHostname): Promise<CfCustomHostname | null> {
  if (h.status !== "moved") return null;
  if (Date.now() - (movedAsked.get(row.hostname) || 0) < MOVED_RECHECK_MS) return null;
  // "maybe" (behind Cloudflare's proxy): Cloudflare itself knows, so it is asked
  if (!(await reachesUsNow(env, row))) return null;
  movedAsked.set(row.hostname, Date.now());
  if (movedAsked.size > 2000) movedAsked.clear();
  if (!(await reserveDailyLimit(env.DB, `moved-recheck:${row.hostname}`, MOVED_RECHECKS_PER_DAY))) return null;
  const r = await patchCustomHostname(env, h.id, h.ssl?.status === "active" && h.ssl?.method === "txt" ? "txt" : "http");
  if (!r.ok) return null;
  console.log("moved hostname points to us again: checked again,", r.result.status);
  return r.result;
}

async function touch(env: Env, hostname: string, errors?: string[]) {
  const now = new Date().toISOString();
  if (errors) {
    await env.DB.prepare(`UPDATE custom_domain SET verification = ?, updated_at = ? WHERE hostname = ?`)
      .bind(JSON.stringify({ errors }), now, hostname)
      .run();
  } else {
    await env.DB.prepare(`UPDATE custom_domain SET updated_at = ? WHERE hostname = ?`).bind(now, hostname).run();
  }
}

// --- "*" (domain_wildcard, see domain-wildcard.ts) ---

/** The hostname and every parent domain of it (shop.example.com,
 *  example.com, com). */
function suffixesOf(hostname: string): string[] {
  const labels = hostname.toLowerCase().split(".");
  return labels.map((_, i) => labels.slice(i).join("."));
}

/** The company whose "*" holds this hostname's domain (any of its parent
 *  domains, or the hostname itself): proven, and its record seen at the
 *  last check. A claim that isn't live now holds nothing (a former owner's
 *  whose record is gone locks nobody out; the history still asks the next
 *  company for the TXT proof). A zone held this way belongs to that
 *  company: no other company gets a hostname in it. */
export async function wildcardOwner(db: D1Database, hostname: string): Promise<string | null> {
  const zones = suffixesOf(hostname);
  const row = await db
    .prepare(
      `SELECT company_id FROM domain_wildcard WHERE zone IN (${zones.map(() => "?").join(", ")}) AND verified_at IS NOT NULL AND dns_ok_at IS NOT NULL
       ORDER BY CASE WHEN proof IN ('txt', 'cloudflare') THEN 0 ELSE 1 END LIMIT 1`
    )
    .bind(...zones)
    .first<{ company_id: string }>();
  return row?.company_id || null;
}

// --- Hostname history (permanent; decides whether the TXT proof is needed) ---

/** A hostname was created at Cloudflare for this company. */
export async function recordConnected(env: Env, hostname: string, companyId: string) {
  // (Only while it is: released meanwhile, the history stays as it is)
  await env.DB.prepare(
    `INSERT INTO domain_history (hostname, last_company_id, first_connected_at) SELECT ?1, ?2, ?3
     WHERE EXISTS (SELECT 1 FROM custom_domain WHERE hostname = ?1 AND company_id = ?2) OR EXISTS (SELECT 1 FROM domain_alias WHERE hostname = ?1 AND company_id = ?2)
     ON CONFLICT(hostname) DO UPDATE SET last_company_id = excluded.last_company_id`
  )
    .bind(hostname, companyId, new Date().toISOString())
    .run();
}

/** A hostname was released (remove, company delete, sweep, subscription end). */
export async function recordReleased(env: Env, hostname: string) {
  await env.DB.prepare(`UPDATE domain_history SET last_released_at = ? WHERE hostname = ?`)
    .bind(new Date().toISOString(), hostname)
    .run();
}

/** Whose a name in a domain bought here is, for this company; null: it isn't
 *  in one. "ours": bought for this company, or for another company of the
 *  same owner (the account that owns both now, never a member or admin) with
 *  that owner as the registrant, not a client. "theirs": anyone else's. Read
 *  from D1 each time: after a handover it is the new owner's. */
export async function boughtBy(db: D1Database, hostname: string, companyId: string): Promise<"ours" | "theirs" | null> {
  const names = suffixesOf(hostname);
  const r = await db
    .prepare(
      `SELECT r.company_id = ?1 OR EXISTS (
           SELECT 1 FROM "company" b JOIN "company" a ON a.user_id = b.user_id JOIN "user" u ON u.id = b.user_id
           WHERE b.id = ?1 AND a.id = r.company_id AND r.user_id = b.user_id AND (r.registrant_email IS NULL OR lower(r.registrant_email) = lower(u.email))
         ) AS ours
       FROM domain_registration r WHERE r.domain IN (${names.map((_, i) => `?${i + 2}`).join(", ")}) AND r.state = 'registered' AND r.sandbox = 0 AND r.imported_at IS NULL LIMIT 1`
    )
    .bind(companyId, ...names)
    .first<{ ours: number }>()
    .catch(beforeMigration(null));
  return r && (r.ours ? "ours" : "theirs");
}

/** SQL: domain_history's last company isn't company `c`; in a domain that is
 *  "ours" (boughtBy, `ours` = 1) another company of the same owner doesn't
 *  count either. */
export const USED_BY_OTHER_SQL = (c: string, ours: string) =>
  `(last_company_id IS NULL OR (last_company_id != ${c} AND NOT (${ours} = 1 AND last_company_id IN (SELECT o.id FROM "company" o JOIN "company" m ON m.user_id = o.user_id WHERE m.id = ${c}))))`;

/** An unproven "*" claim older than this counts for nothing (domain-wildcard.ts
 *  drops it then: WILDCARD_GIVE_UP_MS) */
export const WILDCARD_CLAIM_DAYS = 14;

/** The TXT ownership record is needed only when the hostname, or "*" of
 *  one of its parent domains, was connected (or "*" ticked) on OpenPolsia
 *  before by a different company (a CNAME to us may be left over from
 *  them: a "*" record makes every name under it reach us), when another
 *  company claims "*" on the hostname's domain now, in any state (its
 *  "*" record may reach us before its claim is live or proven: no name
 *  under it without the TXT proof; not in a domain bought here for this
 *  owner), or when it is in a domain bought here by someone else (boughtBy). New hostnames, or ones coming back to the
 *  same company, (in a domain bought here: to the same owner) only need
 *  the CNAME. A company that proved a parent domain with a TXT record or
 *  Connect with Cloudflare ("*", domain-wildcard.ts) needs nothing more for
 *  the names under it. Asked by every way a hostname comes in: connectDomain,
 *  the bare or www twin (domain-setup.ts addAlias), "*"'s own addresses
 *  (assignSubdomain) and an app's users' own (app-user-domains.ts needsTxt). */
export async function needsOwnershipProof(env: Env, hostname: string, companyId: string): Promise<boolean> {
  const zones = suffixesOf(hostname);
  const parents = zones.slice(1);
  if (parents.length) {
    const proven = await env.DB.prepare(
      `SELECT 1 FROM domain_wildcard WHERE company_id = ? AND proof IN ('txt', 'cloudflare') AND zone IN (${parents.map(() => "?").join(", ")}) LIMIT 1`
    )
      .bind(companyId, ...parents)
      .first();
    if (proven) return false;
  }
  const bought = await boughtBy(env.DB, hostname, companyId);
  if (bought === "theirs") return true;
  const names = [hostname.toLowerCase(), ...parents.map((z) => "*." + z)];
  // ?1 company, ?2 ours, ?3 a claim's oldest counted start, then the names, then the zones
  const n = (i: number) => `?${i + 4}`;
  const z = (i: number) => `?${i + 4 + names.length}`;
  // (In a domain bought here for this owner nobody else's "*" record can be
  // at its DNS: others' claims there don't count; they need a proof anyway)
  const h = await env.DB.prepare(
    `SELECT 1 FROM domain_history WHERE hostname IN (${names.map((_, i) => n(i)).join(", ")}) AND ${USED_BY_OTHER_SQL("?1", "?2")}
     UNION ALL SELECT 1 FROM (SELECT company_id AS last_company_id FROM domain_wildcard WHERE ?2 = 0 AND zone IN (${zones.map((_, i) => z(i)).join(", ")}) AND (verified_at IS NOT NULL OR created_at > ?3))
       WHERE ${USED_BY_OTHER_SQL("?1", "?2")} LIMIT 1`
  )
    .bind(companyId, bought ? 1 : 0, new Date(Date.now() - WILDCARD_CLAIM_DAYS * 86_400_000).toISOString(), ...names, ...zones)
    .first();
  return !!h;
}

// --- Lifecycle ---

/** Bring a row up to date: check the TXT record until it's proven, then
 *  create the Cloudflare hostname, then follow its status. Rate limited
 *  (see REFRESH_MIN_MS / ACTIVE_REFRESH_MS) unless `force`. Returns the
 *  fresh row, or null when Cloudflare no longer knows the hostname (the
 *  row is then deleted). */
export async function refreshDomain(env: Env, row: CustomDomainRow, force = false): Promise<CustomDomainRow | null> {
  const age = Date.now() - Date.parse(row.updated_at || "");
  if (!force && age < REFRESH_MIN_MS) return row;
  if (!force && isLive(row) && age < ACTIVE_REFRESH_MS) return row;

  if (!row.verified_at) {
    if (!(await hasOwnershipTxt(row.hostname, row.token))) {
      await touch(env, row.hostname);
      return getDomainByHostname(env, row.hostname);
    }
    const now = new Date().toISOString();
    await env.DB.prepare(`UPDATE custom_domain SET verified_at = ?, updated_at = ? WHERE hostname = ?`)
      .bind(now, now, row.hostname)
      .run();
    row = { ...row, verified_at: now, updated_at: now };
  }

  if (!row.cf_id) {
    const r = await createCustomHostname(env, row.hostname, { move: row.move === MOVE_WAITING });
    if (!r.ok) {
      const msg = /duplicate|already exists/i.test(r.error)
        ? "That domain is already in use on OpenPolsia."
        : "Cloudflare couldn't add that domain: " + r.error;
      await touch(env, row.hostname, [msg]);
      return getDomainByHostname(env, row.hostname);
    }
    // The POST response may not include the validation records yet
    // (Cloudflare recommends a later GET): the next refresh fills them in.
    await saveFromCloudflare(env, row, r.result);
    await recordConnected(env, row.hostname, row.company_id);
    return getDomainByHostname(env, row.hostname);
  }

  const r = await getCustomHostname(env, row.cf_id);
  if (!r.ok) {
    if (isNotFound(r)) {
      await env.DB.prepare(`DELETE FROM custom_domain WHERE hostname = ?`).bind(row.hostname).run();
      await forgetTwin(env.DB, row);
      await recordReleased(env, row.hostname);
      await promotePrimary(env.DB, row.company_id, targetOf(row));
      return null;
    }
    return row;
  }
  await saveFromCloudflare(env, row, (await movedBack(env, row, r.result)) || (await renewalFallback(env, row, r.result)) || r.result);
  return getDomainByHostname(env, row.hostname);
}

/** Delete a domain at Cloudflare and in D1. With `force` the row is removed
 *  even when Cloudflare can't be reached (the failure is logged). */
export async function releaseDomain(env: Env, row: CustomDomainRow, force: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (row.cf_id) {
    const r = await deleteCustomHostname(env, row.cf_id);
    if (!r.ok && !isNotFound(r)) {
      console.log("custom hostname delete failed", r.httpStatus, force ? "(row removed anyway)" : "");
      if (!force) return { ok: false, error: r.error };
    }
  }
  await releaseBareDomains(env, row.hostname);
  await env.DB.prepare(`DELETE FROM custom_domain WHERE hostname = ?`).bind(row.hostname).run();
  await forgetTwin(env.DB, row);
  await recordReleased(env, row.hostname);
  // The main address went: the oldest other one of the app environment is main now
  await promotePrimary(env.DB, row.company_id, targetOf(row));
  return { ok: true };
}

/** The other one of www and the bare domain, sent on to this address, goes
 *  with it (domain_alias, see domain-setup.ts): its Cloudflare hostname and its row. */
async function releaseBareDomains(env: Env, primaryHostname: string) {
  const { results } = await env.DB.prepare(`SELECT hostname, cf_id FROM domain_alias WHERE primary_hostname = ?`)
    .bind(primaryHostname)
    .all<{ hostname: string; cf_id: string | null }>();
  for (const a of results || []) {
    if (a.cf_id) {
      const r = await deleteCustomHostname(env, a.cf_id);
      if (!r.ok && !isNotFound(r)) console.log("bare domain delete failed", r.httpStatus, "(row removed anyway)");
    }
    await env.DB.prepare(`DELETE FROM domain_alias WHERE hostname = ?`).bind(a.hostname).run();
    await recordReleased(env, a.hostname);
  }
}

/** Remove every hostname of one app environment from Cloudflare and D1
 *  (the app is deleted). One hostname: releaseDomain. */
export async function removeAppDomain(env: Env, companyId: string, target: DomainTarget, force = false, before?: string): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const row of await getTargetDomains(env, companyId, target)) {
    if (before && row.created_at > before) continue;
    const r = await releaseDomain(env, row, force);
    if (!r.ok) return r;
  }
  return { ok: true };
}

/** Released here per call of the hostnames a company's apps added for their
 *  users (app-user-domains.ts): the rest, switched off, by its 15-minute check */
const APP_USERS_BATCH = 50;

/** Remove every domain of a company (company deleted). Its apps' users'
 *  ones (any number) are switched off at once and released a batch at a
 *  time (app-user-domains.ts checkAppUserDomains). */
export async function removeCompanyDomains(env: Env, companyId: string, force = false): Promise<{ ok: true } | { ok: false; error: string }> {
  await env.DB.prepare(`UPDATE custom_domain SET added_by = '${ADDED_BY_APP_OFF}', updated_at = ? WHERE company_id = ? AND added_by = '${ADDED_BY_APP}'`).bind(new Date().toISOString(), companyId).run();
  const { results: users } = await env.DB.prepare(`SELECT * FROM custom_domain WHERE company_id = ? AND added_by IS NOT NULL ORDER BY created_at LIMIT ${APP_USERS_BATCH}`).bind(companyId).all<CustomDomainRow>();
  for (const row of [...(await getCompanyDomains(env, companyId)), ...(users || [])]) {
    const r = await releaseDomain(env, row, force);
    if (!r.ok) return r;
  }
  // "*" (nothing at Cloudflare to delete)
  await env.DB.prepare(`DELETE FROM domain_wildcard WHERE company_id = ?`).bind(companyId).run();
  // The catch-all: stops now; its routes go now or with the cron
  await removeCompanyCatchalls(env, companyId).catch((e) => console.log("catch-all release failed", String(e).slice(0, 120)));
  return { ok: true };
}

/** connectDomain per company and UTC day (a set-up connects up to two
 *  addresses: www and preview) */
export const DOMAIN_CONNECTS_PER_DAY = 20;

/** SQL: company ?2 may have an own domain (pricing v3, pricing.ts: every
 *  company), checked again inside the INSERT. */
export const ELIGIBLE_SQL = `EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?2)`;

const NOT_ELIGIBLE = "No such company.";

/**
 * Connect a hostname to one app environment of the company, next to the
 * hostnames it has (each serves it). The first one is its main address;
 * `primary` makes this one main (the others stay); `replace` also releases
 * the main address it had (the domain page's "change": one address in, one
 * out). A new hostname (or one this company had before) is created at
 * Cloudflare right away; one that a different company connected before is
 * only created once the TXT record proves ownership (now, or on a later
 * "Check again"). A hostname of another app of the company stays there:
 * the move tool moves it (no downtime). No count cap beyond the daily
 * connects: the number of apps is limited already.
 */
export async function connectDomain(
  env: Env,
  companyId: string,
  input: unknown,
  target: DomainTarget,
  /** move: the address still serves a site elsewhere: move without downtime
   *  (domain-move.ts). Only for a new row; an existing one keeps its way.
   *  primary: this hostname becomes the main address. replace: and the main
   *  address it had is released. */
  opts: { move?: boolean; primary?: boolean; replace?: boolean } = {}
): Promise<{ ok: true; row: CustomDomainRow | null } | { ok: false; error: string; status: number }> {
  const n = normalizeHostname(input);
  if ("error" in n) return { ok: false, error: n.error, status: 400 };
  const hostname = n.hostname;
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server.", status: 503 };
  const primary = !!(opts.primary || opts.replace);

  // A bare domain (or www) that already sends its visitors on to the other
  // (domain_alias, see domain-setup.ts)
  const alias = await env.DB.prepare(`SELECT company_id, primary_hostname FROM domain_alias WHERE hostname = ?`)
    .bind(hostname)
    .first<{ company_id: string; primary_hostname: string }>();
  if (alias) {
    return alias.company_id === companyId
      ? { ok: false, error: `${hostname} already sends visitors to ${alias.primary_hostname}. Stop using it there first.`, status: 409 }
      : { ok: false, error: "That domain is already connected to another company.", status: 409 };
  }

  const zoneOwner = await wildcardOwner(env.DB, hostname);
  if (zoneOwner && zoneOwner !== companyId) return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  // A zone whose catch-all is another account's (domain-catchall.ts): its
  // names reach us through the edge worker, where an address wins
  if (await catchallBlocks(env.DB, hostname, companyId)) return { ok: false, error: "That domain is already connected to another company.", status: 409 };

  // Each connect reaches Cloudflare (the platform's shared rate limit): a
  // limit per company and day, for the dashboard and MCP alike
  const paid = await isPaidCompany(env.DB, companyId);
  if (!(await reserveDailyLimit(env.DB, `domain_connect:${companyId}`, paidCeiling(DOMAIN_CONNECTS_PER_DAY, paid)))) {
    return { ok: false, error: `This company connected domains ${paidCeiling(DOMAIN_CONNECTS_PER_DAY, paid)} times today. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };
  }

  let taken = await getDomainByHostname(env, hostname);
  // One of an app's users' own (app-user-domains.ts) that never pointed
  // here (or is switched off): the founder's own setup wins. It goes, and
  // the history it left asks the founder for the TXT proof when it was
  // another company's (needsOwnershipProof below)
  if (taken?.added_by && (!taken.active_at || taken.added_by === ADDED_BY_APP_OFF)) {
    const freed = await releaseDomain(env, taken, true);
    if (!freed.ok) return { ok: false, error: "That domain is busy, please try again in a minute.", status: 409 };
    console.log(JSON.stringify({ domain: "pending app user's hostname released for the founder's setup", company: companyId }));
    taken = null;
  }
  // One of an app's users' own, live: that app keeps it
  if (taken?.added_by) {
    return taken.company_id === companyId
      ? { ok: false, error: `${hostname} is connected by one of the users of the app ${taken.app_name}: that app manages it (its own Cloudflare calls).`, status: 409 }
      : { ok: false, error: "That domain is already connected to another company.", status: 409 };
  }
  if (taken && taken.company_id === companyId) {
    const t = targetOf(taken);
    if (t.app === target.app && t.env === target.env) {
      // Already this app's: made main when asked, and checked again. Waiting
      // for a proof it doesn't need (anymore): the same owner bought the domain
      if (!taken.verified_at && (await boughtBy(env.DB, hostname, companyId)) === "ours" && !(await needsOwnershipProof(env, hostname, companyId))) {
        await env.DB.prepare(`UPDATE custom_domain SET verified_at = ? WHERE hostname = ? AND company_id = ? AND verified_at IS NULL`).bind(new Date().toISOString(), hostname, companyId).run();
      }
      if (primary) {
        const was = await getTargetDomain(env, companyId, target);
        await setPrimary(env.DB, taken);
        if (opts.replace && was && was.hostname !== taken.hostname) {
          const removed = await releaseDomain(env, was, false);
          if (!removed.ok) return { ok: false, error: "Couldn't remove your old domain: " + removed.error, status: 502 };
        }
      }
      return { ok: true, row: await refreshDomain(env, (await getDomainByHostname(env, hostname)) || taken, true) };
    }
    return {
      ok: false,
      error: `That domain is already connected to ${t.app === MAIN_APP ? "your website" : `the app ${t.app}`}${t.env === "preview" ? " (preview)" : ""}. Remove it there first, or move it to ${target.app} without downtime (moveToCompany: kind domain, this company as from and to, app ${target.app}).`,
      status: 409
    };
  }
  if (taken) {
    const owner = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?`).bind(taken.company_id).first();
    if (owner) return { ok: false, error: "That domain is already connected to another company.", status: 409 };
    // Left behind by a deleted company: free it
    const freed = await releaseDomain(env, taken, false);
    if (!freed.ok) return { ok: false, error: "That domain is busy, please try again in a minute.", status: 409 };
  }

  // replace: the main address it had goes first (its token is kept, so a
  // TXT record the founder already added stays valid)
  const old = opts.replace ? await getTargetDomain(env, companyId, target) : null;
  if (old) {
    const removed = await releaseDomain(env, old, false);
    if (!removed.ok) return { ok: false, error: "Couldn't remove your old domain: " + removed.error, status: 502 };
  }

  const now = new Date().toISOString();
  // No TXT needed: verified from the start (the CNAME is what makes it work)
  const verifiedAt = (await needsOwnershipProof(env, hostname, companyId)) ? null : now;
  try {
    // The eligibility again, in the same statement (a plan change meanwhile).
    // Main when asked (the main one it had stays, as another address) or when
    // the app environment has none yet; the unique index
    // custom_domain_primary stops two main ones at once.
    const insert = env.DB.prepare(
      `INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at, move, is_primary)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8,
         CASE WHEN EXISTS (SELECT 1 FROM custom_domain WHERE company_id = ?2 AND app_name = ?3 AND env = ?4 AND is_primary = 1) THEN NULL ELSE 1 END
       WHERE ${ELIGIBLE_SQL}`
    ).bind(hostname, companyId, target.app, target.env, old?.token || newToken(), verifiedAt, now, opts.move ? MOVE_WAITING : null);
    const results = await env.DB.batch([
      ...(primary
        ? [env.DB.prepare(`UPDATE custom_domain SET is_primary = NULL WHERE company_id = ? AND app_name = ? AND env = ? AND is_primary = 1`).bind(companyId, target.app, target.env)]
        : []),
      insert
    ]);
    if (!results[results.length - 1].meta.changes) {
      if (primary) await promotePrimary(env.DB, companyId, target);
      return { ok: false, error: NOT_ELIGIBLE, status: 403 };
    }
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) {
      return { ok: false, error: "Another domain change is in progress. Please try again.", status: 409 };
    }
    throw e;
  }
  // Bought by someone else between the check and the row: now it needs the proof
  if (verifiedAt && (await needsOwnershipProof(env, hostname, companyId))) await env.DB.prepare(`UPDATE custom_domain SET verified_at = NULL WHERE hostname = ? AND company_id = ?`).bind(hostname, companyId).run();
  const row = await getDomainByHostname(env, hostname);
  if (row?.company_id !== companyId) return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  // The website on a domain the company already has email on, and no
  // default email domain: that one is the default now (mail-domain.ts)
  if (target.app === MAIN_APP && target.env === "production") await promoteSiteMailDomain(env.DB, companyId, hostname).catch(() => null);
  return { ok: true, row: await refreshDomain(env, row, true) };
}

/** Make the company's verified email domain `hostname` is on (the most
 *  specific) its default sending domain, when it has none (mail-domain.ts:
 *  the website's domain may always be the default). */
export async function promoteSiteMailDomain(db: D1Database, companyId: string, hostname: string): Promise<void> {
  await db
    .prepare(
      `UPDATE mail_domain SET is_default = 1 WHERE company_id = ?1
       AND domain = (SELECT domain FROM mail_domain WHERE company_id = ?1 AND status = 'verified' AND (?2 = domain OR ?2 LIKE '%.' || domain) ORDER BY length(domain) DESC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM mail_domain WHERE company_id = ?1 AND is_default = 1 AND status != 'failed')`
    )
    .bind(companyId, hostname)
    .run();
}

/** Daily: release domains of deleted companies (an own domain needs no
 *  plan: pricing.ts), and their "*". */
export async function sweepDomains(env: Env): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT d.*, c.user_id AS owner_id
     FROM custom_domain d
     LEFT JOIN "company" c ON c.id = d.company_id
     WHERE ${FOUNDER_ROW("d.")}`
  ).all<CustomDomainRow & { owner_id: string | null }>();

  let released = 0;
  for (const row of results) {
    let target: CustomDomainRow = row;
    let reason = "";
    if (!row.owner_id) reason = "company deleted";
    // Domains that never went live are not released here: the domain check
    // (domain-setup.ts, checkPendingDomains) emails a warning first and
    // releases only after a further grace period, with a second email.
    if (reason) {
      await releaseDomain(env, target, true);
      console.log("custom domain released:", reason);
      released++;
    }
  }
  if (released) console.log("custom domain sweep released", released);
  // "*" of deleted companies (nothing at Cloudflare to delete)
  await env.DB.prepare(`DELETE FROM domain_wildcard WHERE company_id NOT IN (SELECT id FROM "company")`).run();
}
