// Google Search Console for founders' domains: what people searched on
// Google before they came, in getAnalytics, with nothing for the founder to
// sign up for. Off unless GSC_SERVICE_ACCOUNTS is set (gsc-google.ts).
//
// Per registrable domain of a company's live addresses (custom_domain,
// active_at set; www.example.com -> example.com), one Search Console domain
// property (sc-domain:example.com), owned by one of our service accounts:
// - The pool: each property is assigned to one account (gsc_property.account,
//   its client_email); a new one goes to the account with the most room,
//   ACCOUNT_LIMIT properties each. Above WARN_SHARE of it, /admin/metrics
//   warns (more keys go in the secret). All full: new domains wait as
//   'full' with a note, no error for anyone; they start once there is room.
// - Verification: Google's DNS TXT value (webResource.getToken). Where the
//   domain's DNS is in our own Cloudflare account (bought or moved here, an
//   admin's grant: zoneOwner, the same company), we add the record; else it
//   is an optional step in the domain's steps (domainStatus steps:
//   googleSearch). Then webResource.insert, sites.add and the sitemap
//   (https://<main address>/sitemap.xml, sitemaps.submit). Tried daily
//   (DNS here: again within the hour); after GIVE_UP_DAYS, it stops with a
//   note.
// - Data: once a day per verified property, searchanalytics.query (the
//   last 28 days: per day, top queries, top pages) into gsc_day and gsc_top.
// - Quotas: a few properties per 15-minute tick (VERIFY_PER_TICK,
//   PULL_PER_TICK), the ones waiting longest first.
// - Whose: the company it was set up for (gsc_property.company_id). Its data
//   is shown only to that company, and only while that company is the only
//   one with live addresses under the domain (searchForCompany): a domain
//   shared with another company shows no data to either. Only live
//   addresses count (custom_domain.active_at, and bare-domain redirects of
//   live ones): an address someone typed but never proved hides nothing. A move (applyDomainMove)
//   hands the property on when the whole domain went (followDomainMove).
//   Gone from the company (removed, or someone else's now): the property
//   is deleted from Search Console, the pool's slot freed and its data
//   deleted on the next tick.
import { requireDpa } from "../../platform/subprocessors";
import { getDomain } from "tldts";
import type { Env } from "../../platform/types";
import { edgeAccount, edgeCall, zoneOwner } from "../domains/domain-catchall";
import { hasTxt } from "../domains/domain-dns";
import {
  usableAccounts,
  addSite,
  deleteSite,
  searchRows,
  serviceAccounts,
  submitSitemap,
  type GoogleResult,
  unverifyDomain,
  verificationToken,
  verifyDomain,
  type SearchRow,
  type ServiceAccount
} from "./gsc-google";

/** Properties per service account (Search Console's own limit is about this) */
export const ACCOUNT_LIMIT = 1000;
/** Above this share of an account's room, /admin/metrics warns */
export const WARN_SHARE = 0.8;
/** Verifications (each a few Google calls) per tick */
export const VERIFY_PER_TICK = 5;
/** Daily pulls (3 queries each) per tick */
export const PULL_PER_TICK = 5;
/** New properties written per tick (D1 only) */
const ADD_PER_TICK = 50;
/** Verification stops after this many days */
export const GIVE_UP_DAYS = 30;
/** Rows asked per query, and kept per kind */
const ROW_LIMIT = 250;
const TOP_KEPT = 100;
/** Days of gsc_day kept */
const DAYS_KEPT = 90;
const DAY = 86_400_000;
/** With the record in our own DNS: tried again after this long, a few times, before going daily */
const OURS_RETRY_MS = 15 * 60_000;
const OURS_FAST_TRIES = 3;

export interface GscProperty {
  domain: string;
  company_id: string;
  account: string | null;
  state: "pending" | "verified" | "failed" | "full" | "removing";
  token: string | null;
  dns: "ours" | "founder" | null;
  dns_record_id: string | null;
  note: string | null;
  attempts: number;
  started_at: string | null;
  tried_at: string | null;
  verified_at: string | null;
  sitemap_at: string | null;
  pulled_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Search Console is on (the secret has at least one key). */
export function gscConfigured(env: Pick<Env, "GSC_SERVICE_ACCOUNTS">): boolean {
  return serviceAccounts(env.GSC_SERVICE_ACCOUNTS).length > 0;
}

/** The registrable domain of an address (www.example.co.uk -> example.co.uk), or null. */
export function registrable(hostname: string): string | null {
  const h = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  return getDomain(h, { allowPrivateDomains: true }) || null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ymd = (ms: number) => iso(ms).slice(0, 10);
const missingTable = (e: unknown) => /no such table/i.test(String(e));

/** Live addresses only: a connected address that went live (it was
 *  proven, and served), and bare-domain redirects to one. A pending,
 *  unproven address anyone can type never counts, nor one an app added for
 *  one of its own users (added_by, app-user-domains.ts: that domain is the
 *  user's, its search data never the founder's). */
const LIVE_ADDRESSES = `SELECT hostname, company_id FROM custom_domain WHERE active_at IS NOT NULL AND added_by IS NULL
  UNION ALL SELECT a.hostname, a.company_id FROM domain_alias a JOIN custom_domain d ON d.hostname = a.primary_hostname AND d.company_id = a.company_id WHERE d.active_at IS NOT NULL AND d.added_by IS NULL`;

/** Every domain with live addresses here: the companies with one under it. */
async function domainsHere(db: D1Database): Promise<Map<string, Set<string>>> {
  const { results } = await db.prepare(LIVE_ADDRESSES).all<{ hostname: string; company_id: string }>();
  const out = new Map<string, Set<string>>();
  for (const r of results || []) {
    const d = registrable(r.hostname);
    if (!d) continue;
    out.set(d, (out.get(d) || new Set<string>()).add(r.company_id));
  }
  return out;
}

/** The companies with a live address under one domain. */
async function ownersOf(db: D1Database, domain: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT company_id FROM (${LIVE_ADDRESSES}) WHERE hostname = ?1 OR substr(hostname, -length(?2)) = ?2`)
    .bind(domain, "." + domain)
    .all<{ company_id: string }>();
  return [...new Set((results || []).map((r) => r.company_id))];
}

/** Properties per account in use now (a stopped one never went in). */
async function usedPerAccount(db: D1Database): Promise<Map<string, number>> {
  const { results } = await db
    .prepare(`SELECT account, COUNT(*) AS n FROM gsc_property WHERE account IS NOT NULL AND state IN ('pending', 'verified', 'removing') GROUP BY account`)
    .all<{ account: string; n: number }>();
  return new Map((results || []).map((r) => [r.account, Number(r.n)]));
}

/** The account with the most room, or null: all full. */
export function pickAccount(accounts: ServiceAccount[], used: Map<string, number>, limit = ACCOUNT_LIMIT): string | null {
  let best: string | null = null;
  let room = 0;
  for (const a of accounts) {
    const r = limit - (used.get(a.client_email) || 0);
    if (r > room) (best = a.client_email), (room = r);
  }
  return best;
}

const FULL_NOTE = "Search Console has no room for new domains right now: it starts by itself once there is (nothing to do).";

/** The domain's zone in our own Cloudflare account, when it is this company's. */
async function ourZone(env: Env, domain: string, companyId: string) {
  const owner = await zoneOwner(env.DB, domain).catch(() => null);
  if (!owner || owner.companyId !== companyId || !owner.zoneId) return null;
  const acct = edgeAccount(env, owner.account);
  if (!acct) return null;
  return { which: owner.account, token: acct.token, zoneId: owner.zoneId };
}

/** Our TXT record in our zone: the one we made (by the id we stored), else
 *  a new one. Never a record someone else made with the same value. Its
 *  id, or null (Cloudflare failed; transient). */
async function ensureOurTxt(z: NonNullable<Awaited<ReturnType<typeof ourZone>>>, domain: string, value: string, knownId: string | null): Promise<{ id: string | null; transient: boolean }> {
  const path = `/zones/${encodeURIComponent(z.zoneId)}/dns_records`;
  if (knownId) {
    const got = await edgeCall<{ id: string; type: string; name: string; content: string }>(z.which, z.token, "GET", `${path}/${encodeURIComponent(knownId)}`);
    if (got.ok && got.result?.type === "TXT" && String(got.result.name).toLowerCase() === domain && String(got.result.content).replace(/^"|"$/g, "") === value) return { id: knownId, transient: false };
    // Gone (deleted by hand) or changed: a new one; Cloudflare didn't answer: next time
    if (!got.ok && got.status !== 404) return { id: null, transient: true };
  }
  const made = await edgeCall<{ id: string }>(z.which, z.token, "POST", path, { type: "TXT", name: domain, content: value, ttl: 1, comment: "Firmkit: Google Search Console" });
  return made.ok ? { id: made.result.id, transient: false } : { id: null, transient: true };
}

/** The main live address under the domain (the website's first), for its sitemap. */
async function mainHost(db: D1Database, companyId: string, domain: string): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT hostname FROM custom_domain WHERE company_id = ?1 AND env = 'production' AND active_at IS NOT NULL AND added_by IS NULL AND (hostname = ?2 OR substr(hostname, -length(?3)) = ?3)
       ORDER BY (app_name = 'site') DESC, COALESCE(is_primary, 0) DESC, created_at, hostname LIMIT 1`
    )
    .bind(companyId, domain, "." + domain)
    .first<{ hostname: string }>();
  return row?.hostname || null;
}

async function save(db: D1Database, domain: string, fields: Partial<GscProperty>, now: number) {
  const keys = Object.keys(fields);
  await db
    .prepare(`UPDATE gsc_property SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE domain = ?`)
    .bind(...keys.map((k) => (fields as Record<string, unknown>)[k] ?? null), iso(now), domain)
    .run();
}

/** Not verified this time: daily again, or given up GIVE_UP_DAYS after it
 *  got its account. transient (no answer, Google's or Cloudflare's own
 *  error, a rate limit): not an attempt, never a reason to give up. */
async function notYet(env: Env, p: GscProperty, acct: ServiceAccount, note: string, now: number, transient = false) {
  if (transient) {
    await save(env.DB, p.domain, { tried_at: iso(now), note }, now);
    return;
  }
  const attempts = (p.attempts || 0) + 1;
  if (now - Date.parse(p.started_at || p.created_at) > GIVE_UP_DAYS * DAY) {
    // No longer an owner at Google (verified, but sites.add failed, also counts); our record out
    if (p.token) await unverifyDomain(acct, p.domain).catch(() => null);
    const txtGone = await removeOurTxt(env, p);
    await save(env.DB, p.domain, { state: "failed", attempts, tried_at: iso(now), ...(txtGone ? { dns_record_id: null } : {}), note: `Stopped after ${GIVE_UP_DAYS} days: ${note}` }, now);
    return;
  }
  await save(env.DB, p.domain, { attempts, tried_at: iso(now), note }, now);
}

/** Our TXT record deleted. true: gone (deleted, not there, never made, or
 *  the zone is no longer in our account); false: Cloudflare didn't, try again. */
async function removeOurTxt(env: Env, p: Pick<GscProperty, "domain" | "dns" | "dns_record_id">): Promise<boolean> {
  if (p.dns !== "ours" || !p.dns_record_id) return true;
  const owner = await zoneOwner(env.DB, p.domain).catch(() => undefined);
  if (owner === undefined) return false;
  const acct = owner?.zoneId ? edgeAccount(env, owner.account) : null;
  if (!owner?.zoneId || !acct) return true;
  const r = await edgeCall(owner.account, acct.token, "DELETE", `/zones/${encodeURIComponent(owner.zoneId)}/dns_records/${encodeURIComponent(p.dns_record_id)}`);
  return r.ok || r.status === 404;
}

/** One verification attempt. */
async function verify(env: Env, p: GscProperty, acct: ServiceAccount, now: number): Promise<"verified" | "waiting"> {
  let token = p.token;
  if (!token) {
    const t = await verificationToken(acct, p.domain);
    if (!t.ok || !t.body.token) {
      await notYet(env, p, acct, `Google gave no verification value (${t.ok ? "empty" : t.status}).`, now, !t.ok && t.transient);
      return "waiting";
    }
    token = String(t.body.token).slice(0, 300);
    await save(env.DB, p.domain, { token }, now);
  }
  const zone = await ourZone(env, p.domain, p.company_id);
  let dns: GscProperty["dns"] = zone ? "ours" : "founder";
  let recordId = p.dns === "ours" ? p.dns_record_id : null;
  if (zone) {
    const r = await ensureOurTxt(zone, p.domain, token, recordId);
    if (!r.id) {
      await save(env.DB, p.domain, { dns }, now);
      await notYet(env, { ...p, token, dns }, acct, "Couldn't add the TXT record to our DNS (Cloudflare).", now, r.transient);
      return "waiting";
    }
    if (r.id !== p.dns_record_id || p.dns !== "ours") await save(env.DB, p.domain, { dns, dns_record_id: r.id }, now);
    recordId = r.id;
  } else {
    if (p.dns !== "founder") await save(env.DB, p.domain, { dns }, now);
    // Asked of public DNS first: no Google call while the record isn't there
    if (!(await hasTxt(p.domain, token))) {
      await notYet(env, { ...p, token, dns }, acct, "Waiting for the TXT record (optional, in the domain's steps).", now);
      return "waiting";
    }
  }
  const tried = { ...p, token, dns, dns_record_id: recordId };
  const v = await verifyDomain(acct, p.domain);
  if (!v.ok) {
    await notYet(env, tried, acct, v.status === 400 ? "Google didn't find the TXT record yet." : `Google answered ${v.status || "nothing"}.`, now, v.transient);
    return "waiting";
  }
  const added = await addSite(acct, p.domain);
  if (!added.ok) {
    await notYet(env, tried, acct, `Verified, but Search Console didn't add it (${added.status}).`, now, added.transient);
    return "waiting";
  }
  await save(env.DB, p.domain, { state: "verified", verified_at: iso(now), tried_at: iso(now), attempts: (p.attempts || 0) + 1, note: null }, now);
  await sitemap(env.DB, { ...p, state: "verified" }, acct, now);
  return "verified";
}

/** The main address's sitemap, told to Google once. */
async function sitemap(db: D1Database, p: GscProperty, acct: ServiceAccount, now: number): Promise<boolean> {
  const host = await mainHost(db, p.company_id, p.domain);
  if (!host) return false;
  const r = await submitSitemap(acct, p.domain, `https://${host}/sitemap.xml`);
  if (r.ok) await save(db, p.domain, { sitemap_at: iso(now) }, now);
  return r.ok;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** The last 28 days from Google, into gsc_day and gsc_top. */
async function pull(db: D1Database, p: GscProperty, acct: ServiceAccount, now: number): Promise<boolean> {
  const from = ymd(now - 28 * DAY);
  const to = ymd(now - DAY);
  const [days, queries, pages] = [
    await searchRows(acct, p.domain, { from, to, dimension: "date", rowLimit: 40 }),
    await searchRows(acct, p.domain, { from, to, dimension: "query", rowLimit: ROW_LIMIT }),
    await searchRows(acct, p.domain, { from, to, dimension: "page", rowLimit: ROW_LIMIT })
  ];
  if (!days.ok || !queries.ok || !pages.ok) {
    const bad = [days, queries, pages].find((r) => !r.ok) as { status: number };
    await save(db, p.domain, { pulled_at: iso(now), note: `Google's search data didn't come (${bad.status || "no answer"}); tried again tomorrow.` }, now);
    return false;
  }
  const stmts: D1PreparedStatement[] = [];
  for (const r of (days.body.rows || []) as SearchRow[]) {
    const day = String(r.keys?.[0] || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    stmts.push(
      db
        .prepare(`INSERT INTO gsc_day (domain, day, clicks, impressions, ctr, position) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(domain, day) DO UPDATE SET clicks = excluded.clicks, impressions = excluded.impressions, ctr = excluded.ctr, position = excluded.position`)
        .bind(p.domain, day, Math.round(num(r.clicks)), Math.round(num(r.impressions)), num(r.ctr), num(r.position))
    );
  }
  stmts.push(db.prepare(`DELETE FROM gsc_day WHERE domain = ? AND day < ?`).bind(p.domain, ymd(now - DAYS_KEPT * DAY)));
  stmts.push(db.prepare(`DELETE FROM gsc_top WHERE domain = ?`).bind(p.domain));
  for (const [kind, res] of [["query", queries], ["page", pages]] as const) {
    const rows = ((res.body.rows || []) as SearchRow[])
      .filter((r) => typeof r.keys?.[0] === "string" && r.keys[0])
      .sort((a, b) => num(b.clicks) - num(a.clicks) || num(b.impressions) - num(a.impressions))
      .slice(0, TOP_KEPT);
    for (const r of rows) {
      stmts.push(
        db
          .prepare(`INSERT OR REPLACE INTO gsc_top (domain, kind, key, clicks, impressions, ctr, position) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(p.domain, kind, String(r.keys![0]).slice(0, 300), Math.round(num(r.clicks)), Math.round(num(r.impressions)), num(r.ctr), num(r.position))
      );
    }
  }
  stmts.push(db.prepare(`UPDATE gsc_property SET pulled_at = ?, note = NULL, updated_at = ? WHERE domain = ?`).bind(iso(now), iso(now), p.domain));
  await db.batch(stmts);
  return true;
}

/** Out of Search Console and the pool; its data deleted. true: done (the
 *  row is gone); false: Google didn't answer, tried again next tick. */
async function remove(env: Env, p: GscProperty, acct: ServiceAccount | null, now: number): Promise<boolean> {
  const db = env.DB;
  // Its data first: nobody reads it from here on
  await db.batch([db.prepare(`DELETE FROM gsc_day WHERE domain = ?`).bind(p.domain), db.prepare(`DELETE FROM gsc_top WHERE domain = ?`).bind(p.domain)]);
  const later = async (note: string) => {
    if (p.state !== "removing" || p.note !== note) await save(db, p.domain, { state: "removing", note }, now);
    return false;
  };
  // At Google: out of Search Console and no longer an owner. Gone means
  // done or a final answer (not there, not ours); a limit or no answer: again
  if (acct && googleCalls(p)) {
    const gone = (r: GoogleResult<unknown>) => r.ok || !r.transient;
    const s = await deleteSite(acct, p.domain);
    if (!gone(s)) return later("Being removed from Search Console.");
    const w = await unverifyDomain(acct, p.domain);
    if (!gone(w)) return later("Being removed from Search Console.");
  }
  // Our TXT record: the row stays until it is deleted
  if (!(await removeOurTxt(env, p).catch(() => false))) return later("Our TXT record is being removed.");
  await db.prepare(`DELETE FROM gsc_property WHERE domain = ? AND company_id = ?`).bind(p.domain, p.company_id).run();
  return true;
}

/** Google may hold something of it: verified, being removed, or a value it gave (it may have verified it) */
const googleCalls = (p: GscProperty) => p.state === "verified" || p.state === "removing" || !!p.token;

export interface TickResult {
  added: number;
  full: number;
  verified: number;
  waiting: number;
  pulled: number;
  removed: number;
}

/** The 15-minute tick: new domains in, gone ones out, a few verified and
 *  a few pulled. Nothing without GSC_SERVICE_ACCOUNTS. */
export async function gscTick(env: Env, now = Date.now()): Promise<TickResult> {
  const out: TickResult = { added: 0, full: 0, verified: 0, waiting: 0, pulled: 0, removed: 0 };
  if (!serviceAccounts(env.GSC_SERVICE_ACCOUNTS).length) return out;
  // Keys that don't import are left out: never given a domain, never counted for room
  const { accounts } = await usableAccounts(env.GSC_SERVICE_ACCOUNTS);
  if (!accounts.length) return out;
  const db = env.DB;
  const byEmail = new Map(accounts.map((a) => [a.client_email, a]));
  let props: GscProperty[];
  try {
    props = ((await db.prepare(`SELECT * FROM gsc_property`).all<GscProperty>()).results || []) as GscProperty[];
  } catch (e) {
    if (missingTable(e)) return out;
    throw e;
  }
  const here = await domainsHere(db);

  // Gone from the company it was set up for: out (a few Google calls each, within the verify budget)
  let budget = VERIFY_PER_TICK;
  const kept: GscProperty[] = [];
  /** Gone, but still being removed: no new property for it yet */
  const stays = new Set<string>();
  for (const p of props) {
    const gone = p.state === "removing" || !here.get(p.domain)?.has(p.company_id);
    if (!gone) {
      kept.push(p);
      continue;
    }
    const acct = p.account ? byEmail.get(p.account) || null : null;
    const calls = acct && googleCalls(p);
    if (calls && budget <= 0) {
      stays.add(p.domain);
      continue;
    }
    if (calls) budget--;
    if (await remove(env, p, acct, now).catch((e) => (console.log("gsc: remove failed", String(e).slice(0, 120)), false))) out.removed++;
    else stays.add(p.domain);
  }

  // New live domains of one company each
  const used = await usedPerAccount(db);
  const have = new Set([...kept.map((p) => p.domain), ...stays]);
  let adds = 0;
  for (const [domain, owners] of here) {
    if (adds >= ADD_PER_TICK) break;
    if (have.has(domain) || owners.size !== 1) continue;
    const companyId = [...owners][0];
    // A company that holds customer data: Google's APIs only with a DPA (subprocessors.ts)
    if (await requireDpa(db, companyId, "google-apis")) continue;
    const account = pickAccount(accounts, used);
    if (account) used.set(account, (used.get(account) || 0) + 1);
    const row: GscProperty = {
      domain,
      company_id: companyId,
      account,
      state: account ? "pending" : "full",
      token: null,
      dns: null,
      dns_record_id: null,
      note: account ? null : FULL_NOTE,
      attempts: 0,
      started_at: account ? iso(now) : null,
      tried_at: null,
      verified_at: null,
      sitemap_at: null,
      pulled_at: null,
      created_at: iso(now),
      updated_at: iso(now)
    };
    const r = await db
      .prepare(`INSERT INTO gsc_property (domain, company_id, account, state, note, started_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(domain) DO NOTHING`)
      .bind(domain, companyId, account, row.state, row.note, row.started_at, row.created_at, row.updated_at)
      .run();
    adds++;
    // A new 'full' one isn't "waiting for room" below: it was just told there is none
    if (r.meta?.changes && account) kept.push(row);
    if (account) out.added++;
    else out.full++;
  }
  // Waiting for room, or its account's key is gone from the pool: in (again) once there is.
  // A new account has its own TXT value: the old one (and our record of it) goes, a new one is made
  for (const p of kept.filter((p) => p.state === "full" || (p.account && !byEmail.has(p.account) && p.state === "pending"))) {
    const account = pickAccount(accounts, used);
    if (!account) break;
    if (!(await removeOurTxt(env, p).catch(() => false))) continue;
    used.set(account, (used.get(account) || 0) + 1);
    if (p.account) used.set(p.account, Math.max(0, (used.get(p.account) || 1) - 1));
    const fresh = { account, state: "pending" as const, note: null, token: null, dns: null, dns_record_id: null, attempts: 0, tried_at: null, started_at: iso(now) };
    await save(db, p.domain, fresh, now);
    Object.assign(p, fresh);
  }

  // Verification: the ones waiting longest first; with the record in our DNS, soon again
  const due = (p: GscProperty) => {
    if (p.state !== "pending" || !p.account || !byEmail.has(p.account)) return false;
    if (!p.tried_at) return true;
    const since = now - Date.parse(p.tried_at);
    return since >= DAY || (p.dns === "ours" && (p.attempts || 0) < OURS_FAST_TRIES && since >= OURS_RETRY_MS);
  };
  const toVerify = kept.filter(due).sort((a, b) => (a.tried_at || "").localeCompare(b.tried_at || ""));
  for (const p of toVerify) {
    if (budget <= 0) break;
    budget--;
    const r = await verify(env, p, byEmail.get(p.account!)!, now).catch((e) => (console.log("gsc: verify failed", String(e).slice(0, 120)), "waiting" as const));
    if (r === "verified") out.verified++;
    else out.waiting++;
  }

  // Daily data, the oldest pull first; a sitemap that didn't go in, again
  const toPull = kept
    .filter((p) => p.state === "verified" && p.account && byEmail.has(p.account) && (!p.pulled_at || now - Date.parse(p.pulled_at) >= DAY) && here.get(p.domain)?.size === 1)
    .sort((a, b) => (a.pulled_at || "").localeCompare(b.pulled_at || ""))
    .slice(0, PULL_PER_TICK);
  for (const p of toPull) {
    if (await requireDpa(db, p.company_id, "google-apis")) continue;
    const acct = byEmail.get(p.account!)!;
    if (!p.sitemap_at) await sitemap(db, p, acct, now).catch(() => false);
    if (await pull(db, p, acct, now).catch((e) => (console.log("gsc: pull failed", String(e).slice(0, 120)), false))) out.pulled++;
  }
  return out;
}

/** After applyDomainMove: a property whose domain is now all the new
 *  company's goes with it (its data too). */
export async function followDomainMove(db: D1Database, from: string, to: string, hostnames: string[]): Promise<number> {
  let moved = 0;
  for (const domain of new Set(hostnames.map(registrable).filter((d): d is string => !!d))) {
    const owners = await ownersOf(db, domain);
    if (owners.length !== 1 || owners[0] !== to) continue;
    const r = await db
      .prepare(`UPDATE gsc_property SET company_id = ?, updated_at = ? WHERE domain = ? AND company_id = ?`)
      .bind(to, iso(Date.now()), domain, from)
      .run()
      .catch((e) => (missingTable(e) ? null : Promise.reject(e)));
    moved += r?.meta?.changes ? 1 : 0;
  }
  return moved;
}

// ---------- What the company reads ----------

export interface SearchMetrics {
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
}
export interface SearchView {
  domain: string;
  status: "verified" | "waiting" | "stopped" | "no room" | "shared" | "removing";
  note?: string;
  /** dns: 'founder', waiting: the optional TXT record */
  record?: { type: "TXT"; name: string; value: string };
  from?: string;
  to?: string;
  totals?: SearchMetrics;
  daily?: ({ day: string } & SearchMetrics)[];
  queries?: ({ key: string } & SearchMetrics)[];
  pages?: ({ key: string } & SearchMetrics)[];
}

const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
const metrics = (r: { clicks: number; impressions: number; ctr: number; position: number }): SearchMetrics => ({
  clicks: num(r.clicks),
  impressions: num(r.impressions),
  ctr: round(num(r.ctr), 4),
  position: round(num(r.position), 1)
});

/** The company's own Search Console domains and their data: for an app's
 *  live addresses (app given), else every one of the company's. Never a
 *  domain set up for another company, nor one another company also has
 *  addresses under. [] when there is none (or before the migration). */
export async function searchForCompany(db: D1Database, companyId: string, o: { app?: string; days?: number; top?: number; now?: number } = {}): Promise<SearchView[]> {
  const now = o.now ?? Date.now();
  const days = Math.min(Math.max(o.days ?? 28, 1), 90);
  const top = Math.min(Math.max(o.top ?? 10, 1), 50);
  const { results: hosts } = await db
    .prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND env = 'production' AND added_by IS NULL${o.app ? " AND app_name = ?" : ""}`)
    .bind(...(o.app ? [companyId, o.app] : [companyId]))
    .all<{ hostname: string }>();
  const domains = [...new Set((hosts || []).map((h) => registrable(h.hostname)).filter((d): d is string => !!d))];
  if (!domains.length) return [];
  let props: GscProperty[];
  try {
    props = ((await db
      .prepare(`SELECT * FROM gsc_property WHERE company_id = ? AND domain IN (${domains.map(() => "?").join(", ")}) ORDER BY domain`)
      .bind(companyId, ...domains)
      .all<GscProperty>()).results || []) as GscProperty[];
  } catch (e) {
    if (missingTable(e)) return [];
    throw e;
  }
  const out: SearchView[] = [];
  for (const p of props) {
    // The company's alone: another company with an address under it sees nothing, nor does this one
    const owners = await ownersOf(db, p.domain);
    if (owners.length !== 1 || owners[0] !== companyId || p.company_id !== companyId) {
      if (owners.includes(companyId)) out.push({ domain: p.domain, status: "shared", note: "Another company has addresses on this domain too, so its Google search data isn't shown here." });
      continue;
    }
    if (p.state !== "verified") {
      out.push({
        domain: p.domain,
        status: p.state === "pending" ? "waiting" : p.state === "failed" ? "stopped" : p.state === "full" ? "no room" : "removing",
        ...(p.note ? { note: p.note } : {}),
        ...(p.state === "pending" && p.dns === "founder" && p.token ? { record: { type: "TXT" as const, name: "@", value: p.token } } : {})
      });
      continue;
    }
    const from = ymd(now - days * DAY);
    const { results: daily } = await db
      .prepare(`SELECT day, clicks, impressions, ctr, position FROM gsc_day WHERE domain = ? AND day >= ? ORDER BY day`)
      .bind(p.domain, from)
      .all<{ day: string; clicks: number; impressions: number; ctr: number; position: number }>();
    const rows = daily || [];
    const clicks = rows.reduce((n, r) => n + num(r.clicks), 0);
    const impressions = rows.reduce((n, r) => n + num(r.impressions), 0);
    const position = impressions ? rows.reduce((n, r) => n + num(r.position) * num(r.impressions), 0) / impressions : 0;
    const topOf = async (kind: "query" | "page") =>
      (
        (
          await db
            .prepare(`SELECT key, clicks, impressions, ctr, position FROM gsc_top WHERE domain = ? AND kind = ? ORDER BY clicks DESC, impressions DESC, key LIMIT ?`)
            .bind(p.domain, kind, top)
            .all<{ key: string; clicks: number; impressions: number; ctr: number; position: number }>()
        ).results || []
      ).map((r) => ({ key: String(r.key), ...metrics(r) }));
    out.push({
      domain: p.domain,
      status: "verified",
      ...(p.note ? { note: p.note } : {}),
      from,
      to: rows.at(-1)?.day || ymd(now - DAY),
      totals: metrics({ clicks, impressions, ctr: impressions ? clicks / impressions : 0, position }),
      daily: rows.map((r) => ({ day: r.day, ...metrics(r) })),
      queries: await topOf("query"),
      pages: await topOf("page")
    });
  }
  return out;
}

/** The optional TXT record of a company's domain whose DNS is the
 *  founder's (domainStatus steps), or null. */
export async function searchRecordOf(db: D1Database, companyId: string, domains: string[]): Promise<{ domain: string; type: "TXT"; name: string; value: string; note: string } | null> {
  const list = [...new Set(domains.map(registrable).filter((d): d is string => !!d))];
  if (!list.length) return null;
  const p = await db
    .prepare(`SELECT domain, token FROM gsc_property WHERE company_id = ? AND state = 'pending' AND dns = 'founder' AND token IS NOT NULL AND domain IN (${list.map(() => "?").join(", ")}) LIMIT 1`)
    .bind(companyId, ...list)
    .first<{ domain: string; token: string }>()
    .catch((e) => (missingTable(e) ? null : Promise.reject(e)));
  if (!p) return null;
  return {
    domain: p.domain,
    type: "TXT",
    name: "@",
    value: p.token,
    note: `Optional: gives this company Google search data for all of ${p.domain}, including names not on Firmkit. A TXT record on ${p.domain} itself (name @); getAnalytics then shows what people search on Google before they come. The website works without it.`
  };
}

// ---------- /admin ----------

export interface PoolReport {
  accounts: { email: string; used: number; limit: number }[];
  /** Keys in the secret that don't import (left out of the pool) */
  bad: string[];
  /** Domains waiting for room */
  waiting: number;
  /** An account above WARN_SHARE, or every one full */
  warn: boolean;
}

/** The pool's use, for /admin/metrics. null: Search Console is off. */
export async function gscPoolReport(env: Env): Promise<PoolReport | null> {
  if (!serviceAccounts(env.GSC_SERVICE_ACCOUNTS).length) return null;
  const { accounts, bad } = await usableAccounts(env.GSC_SERVICE_ACCOUNTS);
  let used: Map<string, number>;
  let waiting = 0;
  try {
    used = await usedPerAccount(env.DB);
    waiting = Number((await env.DB.prepare(`SELECT COUNT(*) AS n FROM gsc_property WHERE state = 'full'`).first<{ n: number }>())?.n || 0);
  } catch (e) {
    if (missingTable(e)) return null;
    throw e;
  }
  const list = accounts.map((a) => ({ email: a.client_email, used: used.get(a.client_email) || 0, limit: ACCOUNT_LIMIT }));
  return { accounts: list, bad, waiting, warn: waiting > 0 || bad.length > 0 || !list.length || list.some((a) => a.used > a.limit * WARN_SHARE) };
}
