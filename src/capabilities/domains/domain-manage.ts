// The founder manages the domains bought or imported here (domain-sales.ts,
// domain-admin.ts) without any other tool: the domains MCP tool
// (mcp-domains.ts) and the domains page (domain-sales-routes.ts) call these.
// - listOwnerDomains: every live domain of the companies the founder owns,
//   with expiry, auto-renew, the renewal price and the addresses on apps.
// - setDomainAutoRenew: off any time ("cancel": the domain ends on its
//   date; Cloudflare's API can't delete a registration), except when this
//   year's renewal is paid already. On needs a card saved for the renewals
//   (the page's "Add a card for renewals"; never a card saved for something
//   else) and time for the charge (RENEW_DAYS before the end; later, the
//   renewal is paid by hand on the page, which turns it on).
// - planDomainMove / applyDomainMove: to another company of the same owner
//   (the move tool, mcp-move.ts; the card and the registrant stay: they
//   are the owner's), with the addresses on it and its email setup
//   (mail-move.ts) and its "*" (domain-wildcard.ts), no downtime. An app's
//   move takes the catch-alls that go to it (domain-catchall.ts). Within
//   one company: one address to another app (onlyAddress), no downtime
//   either.
// Owner only: the caller must own the company the domain is in (and the
// target company).
import type { Env } from "../../platform/types";
import { mayMoveSql } from "../../platform/company-lock";
import { pricingV3BillingOn } from "../../platform/pricing";
import { MAIN_APP } from "./domain-setup";
import { DOMAIN_SALES, TRANSFERRING_OUT, connectBought, getReg, nextRenewalPriceCents, regView, transferringOut, type DnsRow, type RegRow } from "./domain-sales";
import { registrarOf } from "./openprovider";
import { companyPath, companySlug } from "../../platform/company-path";
import { setAutoRenew } from "./registrar";
import { FOUNDER_ROW, TWIN_SQL, promotePrimary, twinHostname } from "./domains";
import { ADDED_BY_APP } from "./hostname";
import { appCatchalls } from "./domain-catchall";
import { followDomainMove } from "../analytics/gsc";
import { afterMailMove, mailApps, mailMoveStatements, mapMailApps, type MailMovePlan } from "../email/mail-move";

const DAY = 86_400_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();
const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : null);

export function domainsPageUrl(origin: string, company: { slug: string }): string {
  return origin.replace(/\/$/, "") + companyPath(company, "domains");
}

/** Whose a domain is: its company's owner's; once the company is deleted,
 *  the one's who paid for it (it stays registered until its end). */
const MINE = `(c.user_id = ?1 OR (c.id IS NULL AND r.user_id = ?1))`;

/** A domain's live row in a company the user owns, with that company
 *  (slug null: that company is deleted). */
export async function ownedReg(db: D1Database, userId: string, domain: string): Promise<{ row: RegRow; company: { id: string; slug: string | null; name: string } } | null> {
  const d = String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "").replace(/\.$/, "");
  if (!d) return null;
  const r = await db
    .prepare(
      `SELECT r.*, c.slug AS co_slug, c.name AS co_name FROM domain_registration r LEFT JOIN "company" c ON c.id = r.company_id
       WHERE r.domain = ?2 AND ${MINE} AND r.state IN ('paid', 'registering', 'registered') LIMIT 1`
    )
    .bind(userId, d)
    .first<RegRow & { co_slug: string | null; co_name: string | null }>();
  if (!r) return null;
  const { co_slug, co_name, ...row } = r;
  return { row: row as RegRow, company: { id: row.company_id, slug: co_slug, name: co_name || "a deleted company" } };
}

/** SQL: no other company has this zone's live registration here (an import,
 *  or a move of the registration before its zone went along, leaves the old
 *  owned_zone row): then the DNS is that company's, not this one's. */
export const STILL_THEIRS = `NOT EXISTS (SELECT 1 FROM domain_registration x WHERE x.domain = o.zone AND x.company_id != o.company_id AND x.state IN ('paid', 'registering', 'registered'))`;

/** A domain registered elsewhere whose DNS was moved here (Use Firmkit DNS,
 *  domain-dns-move.ts), in a company the founder owns: only its DNS records
 *  are managed here. The same ownership as ownedReg (the company's owner),
 *  read from owned_zone (written only once Cloudflare saw the nameservers). */
export async function ownedDnsZone(db: D1Database, userId: string, domain: string): Promise<{ row: DnsRow; company: { id: string; slug: string; name: string } } | null> {
  const d = String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "").replace(/\.$/, "");
  if (!d) return null;
  const r = await db
    .prepare(
      `SELECT o.zone, o.zone_id, o.company_id, c.slug, c.name FROM owned_zone o JOIN "company" c ON c.id = o.company_id
       WHERE o.zone = ? AND o.source = 'dns-move' AND o.account = 'registrar' AND c.user_id = ? AND ${STILL_THEIRS} LIMIT 1`
    )
    .bind(d, userId)
    .first<{ zone: string; zone_id: string; company_id: string; slug: string; name: string }>()
    .catch(() => null);
  if (!r) return null;
  return { row: { domain: r.zone, zone_id: r.zone_id, state: "registered", sandbox: 0, company_id: r.company_id }, company: { id: r.company_id, slug: r.slug, name: r.name } };
}

/** A domain whose DNS is here (bought or moved in, or Use Firmkit DNS) in a
 *  company the user is an admin of: its DNS records only (Jan, 18 Dec 2026).
 *  Renewals, transfers, moves and the registrant's details stay the owner's. */
export async function adminDnsZone(db: D1Database, userId: string, domain: string): Promise<{ row: DnsRow; company: { id: string; slug: string; name: string } } | null> {
  const d = String(domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "").replace(/\.$/, "");
  if (!d || !userId) return null;
  const admin = `JOIN company_member m ON m.company_id = c.id AND m.user_id = ?2 AND m.role = 'admin'`;
  const r = await db
    .prepare(
      `SELECT r.domain, r.zone_id, r.state, r.sandbox, c.id, c.slug, c.name FROM domain_registration r JOIN "company" c ON c.id = r.company_id ${admin}
       WHERE r.domain = ?1 AND r.state = 'registered'
       UNION ALL
       SELECT o.zone, o.zone_id, 'registered', 0, c.id, c.slug, c.name FROM owned_zone o JOIN "company" c ON c.id = o.company_id ${admin}
       WHERE o.zone = ?1 AND o.source = 'dns-move' AND o.account = 'registrar' AND ${STILL_THEIRS} LIMIT 1`
    )
    .bind(d, userId)
    .first<{ domain: string; zone_id: string | null; state: "registered"; sandbox: number; id: string; slug: string; name: string }>()
    .catch(() => null);
  if (!r) return null;
  return { row: { domain: r.domain, zone_id: r.zone_id, state: r.state, sandbox: r.sandbox, company_id: r.id }, company: { id: r.id, slug: r.slug, name: r.name } };
}

/** The domains whose DNS the user may change as an admin (domains list) */
export async function adminDnsZones(db: D1Database, userId: string): Promise<{ domain: string; company: string }[]> {
  const admin = `JOIN company_member m ON m.company_id = c.id AND m.user_id = ?1 AND m.role = 'admin'`;
  const { results } = await db
    .prepare(
      `SELECT r.domain, c.slug FROM domain_registration r JOIN "company" c ON c.id = r.company_id ${admin} WHERE r.state = 'registered'
       UNION SELECT o.zone, c.slug FROM owned_zone o JOIN "company" c ON c.id = o.company_id ${admin} WHERE o.source = 'dns-move' AND o.account = 'registrar' AND ${STILL_THEIRS} ORDER BY 1 LIMIT 500`
    )
    .bind(userId)
    .all<{ domain: string; slug: string }>()
    .catch(() => ({ results: [] as { domain: string; slug: string }[] }));
  return (results || []).map((r) => ({ domain: r.domain, company: r.slug }));
}

/** The founder's zones moved here by Use Firmkit DNS (domains list) */
export async function ownerDnsZones(db: D1Database, userId: string): Promise<{ domain: string; company: string }[]> {
  const { results } = await db
    .prepare(`SELECT o.zone, c.slug FROM owned_zone o JOIN "company" c ON c.id = o.company_id WHERE o.source = 'dns-move' AND c.user_id = ? AND ${STILL_THEIRS} ORDER BY o.zone`)
    .bind(userId)
    .all<{ zone: string; slug: string }>()
    .catch(() => ({ results: [] as { zone: string; slug: string }[] }));
  return (results || []).map((r) => ({ domain: r.zone, company: r.slug }));
}

/** The app addresses of a company under a domain (custom hostnames and bare domains). */
async function appsOn(db: D1Database, companyId: string, domain: string): Promise<{ hostname: string; app: string; env: string }[]> {
  const { results } = await db
    .prepare(`SELECT hostname, app_name, env FROM custom_domain WHERE company_id = ?1 AND (hostname = ?2 OR hostname LIKE ?3) AND ${FOUNDER_ROW()} ORDER BY hostname`)
    .bind(companyId, domain, "%." + domain)
    .all<{ hostname: string; app_name: string | null; env: string | null }>()
    .catch(() => ({ results: [] as { hostname: string; app_name: string | null; env: string | null }[] }));
  return (results || []).map((r) => ({ hostname: r.hostname, app: r.app_name || MAIN_APP, env: r.env || "production" }));
}

/** Every live domain of the companies the user owns (bought or imported
 *  here), and of one they deleted (company null). chatgpt: without the
 *  domains page, which sells renewals (mcp-chatgpt.ts). */
export async function listOwnerDomains(env: Env, userId: string, origin: string, chatgpt = false) {
  const { results } = await env.DB.prepare(
    `SELECT r.*, c.slug AS co_slug, c.name AS co_name FROM domain_registration r LEFT JOIN "company" c ON c.id = r.company_id
     WHERE ${MINE} AND r.state IN ('paid', 'registering', 'registered') ORDER BY COALESCE(r.expires_at, '9999'), r.domain LIMIT 500`
  )
    .bind(userId)
    .all<RegRow & { co_slug: string | null; co_name: string | null }>();
  const out = [];
  for (const r of results || []) {
    const v = regView(r, Date.now(), pricingV3BillingOn(env));
    const apps = await appsOn(env.DB, r.company_id, r.domain);
    out.push({
      domain: r.domain,
      company: r.co_slug,
      ...(r.co_slug ? {} : { note: "Its company was deleted: it isn't renewed. transferOut takes it to another registrar." }),
      state: r.state,
      ...(v.sandbox ? { sandbox: true } : {}),
      expiresAt: v.expiresAt,
      autoRenew: v.autoRenew,
      renewalPerYearUsd: nextRenewalPriceCents(r) / 100,
      renewal: v.renewal,
      ...(r.imported_at ? { imported: day(r.imported_at) } : {}),
      apps: apps.length ? apps.map((a) => `${a.hostname} -> ${a.app}${a.env === "preview" ? " (preview)" : ""}`) : [],
      ...(v.transferOut ? { transferOut: v.transferOut } : {}),
      ...(r.co_slug && !chatgpt ? { page: domainsPageUrl(origin, { slug: r.co_slug }) } : {})
    });
  }
  return out;
}

export type ManageResult = { ok: true; [k: string]: unknown } | { ok: false; error: string; [k: string]: unknown };

/** Auto-renew on or off at Cloudflare, and on the row. */
export async function setDomainAutoRenew(env: Env, row: RegRow, on: boolean, origin: string, now = Date.now()): Promise<ManageResult> {
  if (row.state !== "registered") return { ok: false, error: `${row.domain} isn't registered yet (${row.state}).` };
  // (only in a refusal: its slug read then, company-path.ts)
  const page = async () => domainsPageUrl(origin, { slug: await companySlug(env.DB, row.company_id) });
  const exp = row.expires_at;
  const paid = !!exp && row.renewal_paid_for === exp;
  if (!on) {
    if (paid) return { ok: false, error: `This year's renewal of ${row.domain} is paid already: it renews at ${registrarOf(row.domain)}. Turn auto-renew off after it renewed (the end date moves on), or reply to one of our emails to cancel it with a refund.` };
  } else {
    if (transferringOut(row, now)) return { ok: false, error: TRANSFERRING_OUT };
    if (exp && Date.parse(exp) <= now) return { ok: false, error: `${row.domain} ended on ${day(exp)}: reply to one of our emails to get it back.` };
    if (!row.sandbox) {
      if (exp && row.renewal_failed_for === exp && !paid) return { ok: false, error: `This year's renewal charge failed: pay it on the domains page (it turns auto-renew on again).`, payUrl: `${await page()}?renew=${encodeURIComponent(row.domain)}` };
      // No card per domain (pricing v3): the owner's wallet pays the renewal
      // Too late for the automatic charge: by hand on the page (that turns it on)
      if (exp && !paid && Date.parse(exp) - now <= DOMAIN_SALES.autoRenewOffDays * DAY) {
        return { ok: false, error: `${row.domain} ends ${day(exp)}: too close for the automatic charge. Pay the renewal on the domains page; that turns auto-renew on.`, payUrl: `${await page()}?renew=${encodeURIComponent(row.domain)}` };
      }
    }
  }
  // The owner's choice is kept (auto_renew_off_at): the daily refresh sends
  // an off again if it didn't stick at Cloudflare, and the renewal cron
  // never charges it
  const offAt = on ? null : row.auto_renew_off_at || nowIso(now);
  if ((row.auto_renew === 1) === on && (row.auto_renew_off_at || null) === offAt) return { ok: true, domain: row.domain, autoRenew: on, unchanged: true };
  const r = await setAutoRenew(env, row.sandbox === 1, row.domain, on);
  if (!r.ok && on) return { ok: false, error: `${registrarOf(row.domain)} didn't change it (${r.error?.message || r.status}). Try again in a minute.` };
  await env.DB.prepare(`UPDATE domain_registration SET auto_renew = ?, auto_renew_off_at = ?, updated_at = ? WHERE id = ?`).bind(on ? 1 : 0, offAt, nowIso(now), row.id).run();
  const fresh = (await getReg(env.DB, row.id)) || row;
  const v = regView(fresh, now, pricingV3BillingOn(env));
  return {
    ok: true,
    domain: row.domain,
    autoRenew: on,
    expiresAt: v.expiresAt,
    renewal: v.renewal,
    note: on
      ? `It renews every year: ${v.renewal}.`
      : `Auto-renew is off: ${row.domain} ends on ${v.expiresAt} and isn't renewed (website and email on it stop then; after the registry's grace period anyone can register it). Turning it on again is possible until ${exp ? day(new Date(Date.parse(exp) - DOMAIN_SALES.autoRenewOffDays * DAY).toISOString()) : "near its end"} with a card saved, later by paying the renewal on the page.`
  };
}

// ---------- Moving a domain to another company (the move tool, mcp-move.ts) ----------
//
// Our own routing rows are pointed at the other company: the address keeps
// its Cloudflare hostname, certificate and DNS (nothing is deleted and made
// again), and the worker reads custom_domain on every request, so it serves
// the new company's app from the next request on. That is why the app it
// goes to must serve already (a live version for a live address): no
// downtime. A domain bought here moves with every address on it and with
// its email setup (mail-move.ts: the same Resend domain and DNS records,
// its rules and forward addresses; the mail history stays) and with its "*"
// (the claim that lets the company's AI use names under it, as proven as it
// was). A catch-all (every subdomain to one app) goes with that app.

/** One address (custom_domain) that moves, and the app it goes to. */
export interface HostnameMove {
  hostname: string;
  env: "production" | "preview";
  fromApp: string;
  toApp: string;
  live: boolean;
  /** It was its app environment's main address (it stays main where it goes
   *  unless that app environment has a main address already) */
  primary: boolean;
}

export interface DomainMovePlan {
  name: string;
  hostnames: HostnameMove[];
  /** Moving addresses whose page loads go on to their twin (x <-> www.x),
   *  also moving: they keep that where they go (to_twin), when the twin
   *  isn't main there */
  toTwin?: string[];
  /** The moving addresses marked to_twin before the move (a move undone
   *  puts exactly these back) */
  twinsBefore?: string[];
  /** Bare domains (or www) that redirect to a moving address (domain_alias) */
  aliases: string[];
  /** An app's move: the zones whose every subdomain goes to it
   *  (domain-catchall.ts); the route at Cloudflare stays as it is */
  catchalls?: { zone: string; fromApp: string; toApp: string }[];
  /** The registration (bought or moved here), when the name is one */
  registration: RegRow | null;
  /** A domain registered elsewhere, all of it (outsideDomain): its DNS
   *  zones here (owned_zone), each with its DNS move's row when it has one */
  zones?: { zone: string; dnsMove: boolean }[];
  /** With the whole domain: the zones on it with a "*" (domain-wildcard.ts) */
  wildcards?: string[];
  /** What stays in the old company, said to the founder */
  stays: string[];
  /** A move that can't finish, undone (reverseDomainMove); holder: the
   *  delete it ran for (company-lock.ts) */
  back?: { holder?: string };
  /** An app's move: the hostnames it added for its own users
   *  (app-user-domains.ts) go along, all at once, to the app it becomes */
  appUsers?: { fromApp: string; toApp: string; count: number };
  /** The email on a bought domain, going along (mail-move.ts) */
  mail?: MailMovePlan;
}

/** A host name as typed: lower case, no scheme, path or final dot (www
 *  stays: www.example.com and example.com are different addresses). */
export function moveHostname(raw: unknown): string {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split(/[/?#]/)[0]
    .replace(/\.$/, "");
}

const HOSTNAME_RE = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** What moving `name` from one company to the other would do, or why it
 *  can't. targetApps: the target company's apps (which environments serve);
 *  "pending" for an app that will serve by the switch (an app moving with
 *  its domains). */
export async function planDomainMove(
  db: D1Database,
  o: {
    userId: string;
    from: { id: string; slug: string };
    to: { id: string; slug: string };
    name: string;
    app?: string | null;
    targetApps: (names: string[]) => Promise<Record<string, { preview: boolean; production: boolean; off: boolean } | "pending" | null>>;
    /** Only the addresses of this app (an app's move withDomains) */
    ofApp?: string;
    /** One address (or the one it redirects to), never a registration
     *  with every address on it: a move to another app of the same company */
    onlyAddress?: boolean;
    /** Only the registration (renewal, DNS zone and its records): its
     *  addresses, email and "*" stay behind, for a company that is deleted
     *  next (delete-keeps.ts). setupDomain there puts an app on it. */
    onlyRegistration?: boolean;
    /** The email on the domain, planned to go along (mail-move.ts
     *  planMailMove); without it, a domain with email isn't moved */
    mail?: (domains: string[]) => Promise<MailMovePlan | { error: string }>;
  }
): Promise<DomainMovePlan | { error: string }> {
  const name = moveHostname(o.name);
  if (!HOSTNAME_RE.test(name)) return { error: `"${String(o.name).slice(0, 80)}" isn't a domain or address (e.g. example.com or app.example.com).` };
  const app = o.app ? String(o.app).trim().toLowerCase() : null;
  if (app !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(app)) return { error: `app "${app.slice(0, 80)}" isn't an app's name (listApps in the target company).` };
  const all = async <T>(sql: string, ...args: unknown[]) => ((await db.prepare(sql).bind(...args).all<T>()).results || []) as T[];
  const stays: string[] = [];
  let rows: { hostname: string; app_name: string | null; env: string | null; status: string | null; move: string | null; is_primary: number | null }[] = [];
  let registration: RegRow | null = null;
  let mailPlan: MailMovePlan | undefined;
  let wildcards: string[] = [];
  let catchalls: string[] = [];
  let zones: NonNullable<DomainMovePlan["zones"]> = [];

  if (o.ofApp) {
    catchalls = await appCatchalls(db, o.from.id, o.ofApp);
    rows = await all(`SELECT hostname, app_name, env, status, move, is_primary FROM custom_domain WHERE company_id = ? AND app_name = ? AND ${FOUNDER_ROW()} ORDER BY hostname`, o.from.id, o.ofApp);
  } else {
    registration = o.onlyAddress
      ? null
      : (await db
        .prepare(`SELECT * FROM domain_registration WHERE domain = ? AND company_id = ? AND state IN ('paid', 'registering', 'registered') LIMIT 1`)
        .bind(name, o.from.id)
        .first<RegRow>()) || null;
    const outside = registration || o.onlyAddress ? null : await outsideDomain(db, o.from, name);
    if (outside && "error" in outside) return outside;
    // (moved in from another registrar: it has its zone here too)
    zones = registration ? await zonesOn(db, o.from.id, name) : (outside?.zones ?? []);
    if (registration || outside) {
      if (registration && registration.state !== "registered") return { error: `${name} isn't registered yet (${registration.state}): move it once it is.` };
      // The card and the registrant are the payer's: the same person only
      if (registration && registration.user_id !== o.userId) return { error: `${name}'s renewals are paid by someone else: it can't move between companies here.` };
      if (o.onlyRegistration) return { name, hostnames: [], aliases: [], registration, stays: [], ...(zones.length ? { zones } : {}) };
      const like = "%." + name;
      const mail = await all<{ domain: string }>(`SELECT domain FROM mail_domain WHERE company_id = ? AND (domain = ? OR domain LIKE ?) AND status != 'failed'`, o.from.id, name, like);
      rows = await all(`SELECT hostname, app_name, env, status, move, is_primary FROM custom_domain WHERE company_id = ? AND (hostname = ? OR hostname LIKE ?) AND ${FOUNDER_ROW()} ORDER BY hostname`, o.from.id, name, like);
      // The domain's own name means all of it: its address alone moves by the
      // name that redirects to it (www.example.com, below)
      const www = await db.prepare(`SELECT hostname FROM domain_alias WHERE primary_hostname = ? AND company_id = ?`).bind(name, o.from.id).first<{ hostname: string }>();
      const byAddress = rows
        .map((r) => (r.hostname === name ? www?.hostname : r.hostname))
        .filter(Boolean)
        .map((h) => `moveToCompany {kind: "domain", name: "${h}", from: "${o.from.slug}", to: "${o.to.slug}"}`);
      // Its "*" goes along: the claim row with its proof and its place in the history
      const wild = await wildcardsToMove(db, o.from, o.to, name);
      if ("error" in wild) return wild;
      wildcards = wild.zones;
      // A catch-all whose app stays there keeps serving it (one owner: OWNED_SQL)
      for (const c of await all<{ zone: string; app_name: string }>(`SELECT zone, app_name FROM domain_catchall WHERE company_id = ? AND (zone = ? OR substr(zone, -length(?)) = ?) AND state != 'removing'`, o.from.id, name, "." + name, "." + name))
        stays.push(`Every subdomain of ${c.zone} keeps going to ${c.app_name} in ${o.from.slug} (the catch-all moves with that app, or setupDomain address "*.${c.zone}" in ${o.to.slug} sends it to an app there).`);
      // Its email goes along (mail-move.ts), when the caller can plan it
      if (mail.length && !o.mail) {
        return {
          error:
            `Email of ${o.from.slug} runs on ${mail.map((m) => m.domain).join(", ")}: the company's email moves with its own setup, so ${name} can't move while it is there. ` +
            (byAddress.length ? `Keep ${registration ? "the registration" : "the domain"} in ${o.from.slug} and move only its addresses (no downtime): ${byAddress.join("; ")}. ` : "") +
            `Or remove the email in ${o.from.slug} first (setupEmail removeDomain), move ${name}, then setupEmail domain in ${o.to.slug}.`
        };
      }
      if (mail.length && o.mail) {
        const m = await o.mail(mail.map((x) => x.domain));
        if ("error" in m) return { error: m.error };
        if (m.domains.length) mailPlan = m;
      }
    } else {
      const row = await db.prepare(`SELECT hostname, app_name, env, status, move, is_primary FROM custom_domain WHERE hostname = ? AND company_id = ? AND ${FOUNDER_ROW()}`).bind(name, o.from.id).first<(typeof rows)[number]>();
      if (row) {
        rows = [row];
        // x and www.x of one app where one sends page loads on to the other: both move (the redirect stays)
        const twin = await db
          .prepare(`SELECT hostname, app_name, env, status, move, is_primary FROM custom_domain WHERE hostname = ? AND company_id = ? AND app_name IS ? AND env = ? AND ${FOUNDER_ROW()}`)
          .bind(twinHostname(row.hostname), o.from.id, row.app_name, row.env)
          .first<(typeof rows)[number]>();
        if (twin && (row.is_primary === 1 || twin.is_primary === 1 || (await toTwinOf(db, o.from.id, [row.hostname, twin.hostname])).length)) {
          rows.push(twin);
          stays.push(`${twin.hostname} and ${row.hostname} move together (page loads on one go on to the other).`);
        }
      } else {
        // A bare domain (or www) that redirects to an address: that address moves (with it)
        const alias = await db.prepare(`SELECT primary_hostname FROM domain_alias WHERE hostname = ? AND company_id = ?`).bind(name, o.from.id).first<{ primary_hostname: string }>();
        const primary = alias
          ? await db.prepare(`SELECT hostname, app_name, env, status, move, is_primary FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(alias.primary_hostname, o.from.id).first<(typeof rows)[number]>()
          : null;
        if (primary) {
          rows = [primary];
          stays.push(`${name} redirects to ${primary.hostname}: both move together.`);
        }
      }
      if (!rows.length) {
        const there = o.to.id === o.from.id ? null : await db.prepare(`SELECT 1 AS x FROM custom_domain WHERE hostname = ? AND company_id = ?`).bind(name, o.to.id).first();
        if (there) return { error: `${name} is in ${o.to.slug} already.` };
        // One an app added for its users moves only with that app
        const users = await db.prepare(`SELECT app_name FROM custom_domain WHERE hostname = ? AND company_id = ? AND added_by IS NOT NULL`).bind(name, o.from.id).first<{ app_name: string }>();
        if (users) return { error: `${name} is a domain one of the users of the app ${users.app_name} connected: it moves with that app (moveToCompany kind app), not alone.` };
        return { error: `${name} isn't a domain or an app address of ${o.from.slug} (domainStatus list shows the domains bought here; listApps each app's address).` };
      }
      const mail = await db.prepare(`SELECT domain FROM mail_domain WHERE company_id = ? AND domain = ? AND status != 'failed'`).bind(o.from.id, name).first<{ domain: string }>();
      if (mail) stays.push(`Email on ${name} stays with ${o.from.slug} (its own records; only the web address moves).`);
    }
  }
  for (const r of rows) if (r.move && r.move !== "done") return { error: `${r.hostname} is in the middle of a move to another app (setupDomain): move it once that is done.` };

  // Which of them send page loads on to their twin now (the twin is main,
  // or a move kept it): they keep that where they go
  const flagged = new Set(await toTwinOf(db, o.from.id, rows.map((r) => r.hostname)));
  const toTwin = rows
    .filter((r) => {
      const t = rows.find((x) => x.hostname === twinHostname(r.hostname) && x.app_name === r.app_name && x.env === r.env);
      return !!t && r.is_primary !== 1 && (t.is_primary === 1 || flagged.has(r.hostname));
    })
    .map((r) => r.hostname);
  // Main addresses first: each stays main where it goes, unless that app
  // environment has one already (an app can have several addresses); one
  // that sends page loads on to its twin last, so it never becomes the main
  // address of an app that has none (its twin does)
  const last = new Set(toTwin);
  const hostnames: HostnameMove[] = rows
    .map((r) => ({
      hostname: r.hostname,
      env: (r.env === "preview" ? "preview" : "production") as HostnameMove["env"],
      fromApp: r.app_name || MAIN_APP,
      toApp: app || r.app_name || MAIN_APP,
      live: r.status === "active",
      primary: r.is_primary === 1
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary) || Number(last.has(a.hostname)) - Number(last.has(b.hostname)) || a.hostname.localeCompare(b.hostname));
  if (o.to.id === o.from.id) {
    const same = hostnames.find((h) => h.toApp === h.fromApp);
    if (same) return { error: `${same.hostname} serves ${same.toApp} already. Give app: the app of ${o.to.slug} it should serve.` };
  }
  // Mail to an app goes to the app the domain's addresses of it go to, else
  // the app of the same name; each must be live there too
  if (mailPlan) mailPlan = mapMailApps(mailPlan, (a) => hostnames.find((h) => h.fromApp === a)?.toApp);
  const toMailApps = mailPlan ? mailApps(mailPlan) : [];
  if (hostnames.length || toMailApps.length) {
    const apps = await o.targetApps([...new Set([...hostnames.map((h) => h.toApp), ...toMailApps.map((m) => m.app)])]);
    for (const h of hostnames) {
      const t = apps[h.toApp];
      if (t === "pending") continue;
      if (!t) {
        return {
          error:
            `${o.to.slug} has no app "${h.toApp}" for ${h.hostname}. ` +
            (app ? "Pick an app that exists there (listApps), " : `Give app (an app of ${o.to.slug} that serves), `) +
            `or deploy it there first${h.env === "production" ? " and put it live (deployApp, then promoteApp)" : " (deployApp)"}: the address moves only to an app that serves, so it never shows an empty page.`
        };
      }
      if (t.off) return { error: `${h.toApp} in ${o.to.slug} is turned off: turn it on there first (setAppEnabled), then move ${h.hostname}.` };
      if (h.env === "production" ? !t.production : !t.preview) {
        return {
          error: `${h.toApp} in ${o.to.slug} isn't ${h.env === "production" ? "live" : "deployed"} yet: ${h.env === "production" ? `promoteApp {app: "${h.toApp}"} there first` : `deployApp {app: "${h.toApp}"} there first`}, so ${h.hostname} never shows an empty page.`
        };
      }
    }
    for (const m of toMailApps) {
      const t = apps[m.app];
      if (t === "pending") continue;
      if (!t || t.off || !t.production) {
        const domain = m.rule.slice(m.rule.indexOf("@") + 1);
        return {
          error:
            `Mail to ${m.rule} goes to the app ${m.from} in ${o.from.slug}, and its email moves with ${name} to ${m.app} in ${o.to.slug}, which ${!t ? "isn't there" : t.off ? "is turned off" : "isn't live yet"}. ` +
            (!t ? `Move or deploy that app there first and put it live (moveToCompany kind "app", or deployApp and promoteApp)` : t.off ? `Turn it on there first (setAppEnabled)` : `promoteApp {app: "${m.app}"} there first`) +
            `, or send that mail to the inbox in ${o.from.slug} first (setupEmail address {domain: "${domain}", address: "${m.rule.startsWith("*@") ? "*" : m.rule}", goesTo: "inbox"}). Mail never goes to an app that isn't there.`
        };
      }
    }
  }
  const aliases = hostnames.length
    ? (
        await all<{ hostname: string }>(
          `SELECT hostname FROM domain_alias WHERE company_id = ? AND primary_hostname IN (${hostnames.map(() => "?").join(", ")})`,
          o.from.id,
          ...hostnames.map((h) => h.hostname)
        )
      ).map((a) => a.hostname)
    : [];
  // An app's move: its users' own hostnames go along (no check: the app it becomes serves them)
  const users = o.ofApp
    ? Number((await db.prepare(`SELECT COUNT(*) AS n FROM custom_domain WHERE company_id = ? AND app_name = ? AND added_by = '${ADDED_BY_APP}'`).bind(o.from.id, o.ofApp).first<{ n: number }>().catch(() => null))?.n) || 0
    : 0;
  const appUsers = users ? { appUsers: { fromApp: o.ofApp!, toApp: app || o.ofApp!, count: users } } : {};
  const alls = catchalls.length ? { catchalls: catchalls.map((zone) => ({ zone, fromApp: o.ofApp!, toApp: app || o.ofApp! })) } : {};
  return { name, hostnames, ...alls, ...(zones.length ? { zones } : {}), ...(wildcards.length ? { wildcards } : {}), ...(toTwin.length ? { toTwin } : {}), ...(flagged.size ? { twinsBefore: [...flagged] } : {}), aliases, registration, stays, ...appUsers, ...(mailPlan ? { mail: mailPlan } : {}) };
}

/** A domain registered elsewhere that is the company's as a whole: its DNS
 *  is here (owned_zone: Use Firmkit DNS, or given by an admin) or its email
 *  runs here. Its zones, null when it is neither (then only its address
 *  moves), refused while its DNS or registration is on its way in: what
 *  that finishes is written for the company it began in. */
export async function outsideDomain(db: D1Database, from: { id: string; slug: string }, name: string): Promise<{ zones: { zone: string; dnsMove: boolean }[] } | { error: string } | null> {
  const has = async (sql: string) => !!(await db.prepare(`SELECT 1 AS x FROM ${sql} LIMIT 1`).bind(name, from.id).first());
  const zones = await zonesOn(db, from.id, name);
  if (!zones.some((z) => z.zone === name) && !(await has(`mail_domain WHERE domain = ? AND company_id = ? AND status != 'failed'`))) return null;
  if (await has(`dns_move WHERE zone = ? AND company_id = ? AND state = 'pending'`)) {
    return { error: `The DNS of ${name} is still on its way here (domainStatus in ${from.slug}): move it once that is done.` };
  }
  if (await has(`domain_transfer_in t WHERE domain = ? AND company_id = ? AND ${MAY_ARRIVE}`)) {
    return { error: `${name} is on its way here from its registrar: move it once it is registered here, or a week after a transfer that got no answer (domainStatus in ${from.slug}).` };
  }
  return { zones };
}

/** SQL: no newer transfer in (of t's domain) that may have brought it. A newer
 *  one that was refused changes nothing: refused because the first one is
 *  under way, maybe */
export const NO_NEWER_TRANSFER = `NOT EXISTS (SELECT 1 FROM domain_transfer_in n WHERE n.domain = t.domain AND n.rowid > t.rowid AND (n.state != 'failed' OR n.no_answer = 1))`;

/** SQL: a transfer in that may still register its domain, to the company it
 *  began in (domain-openprovider.ts: one that got no answer, for a week) */
const MAY_ARRIVE = `(t.state IN ('started', 'requested') OR (t.state = 'failed' AND t.no_answer = 1 AND t.created_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days') AND ${NO_NEWER_TRANSFER}))`;

/** The company's own zones here on a domain (and under it) */
async function zonesOn(db: D1Database, companyId: string, name: string): Promise<{ zone: string; dnsMove: boolean }[]> {
  const { results } = await db
    .prepare(
      `SELECT o.zone, EXISTS (SELECT 1 FROM dns_move m WHERE m.zone = o.zone AND m.company_id = o.company_id AND m.state = 'active') AS moved FROM owned_zone o
       WHERE o.company_id = ? AND (o.zone = ? OR substr(o.zone, -length(?)) = ?) AND ${STILL_THEIRS} ORDER BY o.zone`
    )
    .bind(companyId, name, "." + name, "." + name)
    .all<{ zone: string; moved: number }>();
  return (results || []).map((z) => ({ zone: z.zone, dnsMove: !!z.moved }));
}

/** The zones on a domain that have a "*" in the old company, to go along
 *  with its registration; refused while the new one has a "*" of its own
 *  there (one row a company, each with its own proof). */
export async function wildcardsToMove(db: D1Database, from: { id: string; slug: string }, to: { id: string; slug: string }, domain: string): Promise<{ zones: string[] } | { error: string }> {
  const on = async (id: string) =>
    ((await db.prepare(`SELECT zone FROM domain_wildcard WHERE company_id = ? AND (zone = ? OR substr(zone, -length(?)) = ?) ORDER BY zone`).bind(id, domain, "." + domain, "." + domain).all<{ zone: string }>()).results || []).map((w) => w.zone);
  const zones = await on(from.id);
  const there = zones.length ? new Set(await on(to.id)) : null;
  const both = zones.find((z) => there!.has(z));
  if (both) return { error: `${from.slug} and ${to.slug} both have "*.${both}": remove it in one of them first (setupDomain remove "*.${both}" with company "${to.slug}"), then move ${domain}.` };
  return { zones };
}

/** Which of these addresses send page loads on to their twin by a move's
 *  choice (to_twin; none before migration 0139) */
async function toTwinOf(db: D1Database, companyId: string, hostnames: string[]): Promise<string[]> {
  if (!hostnames.length) return [];
  try {
    const { results } = await db
      .prepare(`SELECT hostname FROM custom_domain WHERE company_id = ? AND to_twin = 1 AND hostname IN (${hostnames.map(() => "?").join(", ")})`)
      .bind(companyId, ...hostnames)
      .all<{ hostname: string }>();
    return (results || []).map((r) => r.hostname);
  } catch (e) {
    if (!/no such column/i.test(String(e))) throw e;
    return [];
  }
}

/** After the routing rows moved: x and www.x keep their redirect where
 *  they went, marked (to_twin) only where the app there has another main
 *  address (else the main one decides, as before); a move undone puts the
 *  marks back exactly as they were. */
async function keepTwins(db: D1Database, plan: DomainMovePlan, companyId: string): Promise<void> {
  const q = (list: string[]) => (list.length ? list.map(() => "?").join(", ") : "NULL");
  const before = plan.twinsBefore || [];
  // Nothing marked or to mark (also every move before migration 0139)
  if (!plan.toTwin?.length && !before.length) return;
  const mark = plan.back ? plan.hostnames.map((h) => h.hostname) : plan.toTwin || [];
  if (!mark.length) return;
  const sql = plan.back
    ? `UPDATE custom_domain SET to_twin = CASE WHEN hostname IN (SELECT value FROM json_each(?)) THEN 1 ELSE NULL END WHERE company_id = ? AND hostname IN (${q(mark)})`
    : `UPDATE custom_domain SET to_twin = CASE WHEN EXISTS (SELECT 1 FROM custom_domain o WHERE o.company_id = custom_domain.company_id AND o.app_name IS custom_domain.app_name
        AND o.env = custom_domain.env AND o.is_primary = 1 AND o.hostname != custom_domain.hostname AND o.hostname != ${TWIN_SQL("custom_domain.hostname")}) THEN 1 ELSE NULL END
       WHERE company_id = ? AND hostname IN (${q(mark)})`;
  await db
    .prepare(sql)
    .bind(...(plan.back ? [JSON.stringify(before)] : []), companyId, ...mark)
    .run()
    .catch((e) => console.log("domain move: twin redirect not kept", String(e).slice(0, 200)));
}

/** The same addresses back where they were (a move that couldn't finish). */
export function reverseDomainMove(plan: DomainMovePlan, holder?: string): DomainMovePlan {
  return {
    ...plan,
    hostnames: plan.hostnames.map((h) => ({ ...h, fromApp: h.toApp, toApp: h.fromApp })),
    ...(plan.appUsers ? { appUsers: { ...plan.appUsers, fromApp: plan.appUsers.toApp, toApp: plan.appUsers.fromApp } } : {}),
    ...(plan.catchalls ? { catchalls: plan.catchalls.map((c) => ({ ...c, fromApp: c.toApp, toApp: c.fromApp })) } : {}),
    registration: null,
    zones: undefined,
    wildcards: undefined,
    // (Only an app's move is undone this way: its plan has no email)
    mail: undefined,
    back: { holder }
  };
}

/** Whether any of a plan's addresses is where the plan sends it: a switch
 *  that never happened (a step cut off just before it, or refused because
 *  something changed) has nothing to put back. */
export async function domainsMoved(db: D1Database, plan: DomainMovePlan, to: { id: string }): Promise<boolean> {
  const at = async (sql: string, ...args: unknown[]) => !!(await db.prepare(`SELECT 1 AS x FROM ${sql} LIMIT 1`).bind(...args).first());
  for (const h of plan.hostnames) if (await at(`custom_domain WHERE hostname = ? AND company_id = ? AND app_name = ?`, h.hostname, to.id, h.toApp)) return true;
  for (const c of plan.catchalls || []) if (await at(`domain_catchall WHERE zone = ? AND company_id = ? AND app_name = ? AND state != 'removing'`, c.zone, to.id, c.toApp)) return true;
  return !!plan.appUsers && (await at(`custom_domain WHERE company_id = ? AND app_name = ? AND added_by = '${ADDED_BY_APP}'`, to.id, plan.appUsers.toApp));
}

/** domainsMoved is asked again after these (ms) when D1 doesn't answer */
export const DOMAINS_READ = { waits: [250, 1_000, 3_000] };

/** A switch taken back, by where the addresses are and not by what it said
 *  (its answer may be lost, and an undo can change nothing): ok only when
 *  none is at the target any more. unknown: it couldn't be read, so either
 *  copy may be the one they reach: neither may go. */
export async function undoDomainMove(
  env: Env,
  plan: DomainMovePlan,
  from: { id: string },
  to: { id: string },
  holder?: string
): Promise<{ ok: true } | { ok: false; error: string; unknown?: true }> {
  const there = async (): Promise<boolean | null> => {
    for (const wait of [0, ...DOMAINS_READ.waits]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        return await domainsMoved(env.DB, plan, to);
      } catch (e) {
        console.log("domain move: where it is couldn't be read", String(e).slice(0, 200));
      }
    }
    return null;
  };
  if ((await there()) === false) return { ok: true };
  const back = await applyDomainMove(env, reverseDomainMove(plan, holder), to, from).catch((e: unknown) => ({ ok: false as const, error: String((e as Error)?.message || e).slice(0, 200) }));
  const now = await there();
  if (now === false) return { ok: true };
  const error = back.ok ? "they are still at the new company" : back.error;
  return now === null ? { ok: false, error, unknown: true } : { ok: false, error };
}

/** The plan carried out: every routing row (address, bare-domain
 *  redirect, history, registration) points at the new company in one D1
 *  batch, checked; put back when one of them changed meanwhile. Each only
 *  while one person owns both companies and the new one isn't being
 *  deleted (company-lock.ts). With
 *  connectApp and nothing on the domain: put on that app there, as after a
 *  purchase. */
export async function applyDomainMove(
  env: Env,
  plan: DomainMovePlan,
  from: { id: string },
  to: { id: string },
  connectApp?: string | null,
  now = Date.now()
): Promise<{ ok: true; connected?: string; connectError?: string; forwards?: string[] } | { ok: false; error: string }> {
  const db = env.DB;
  const at = nowIso(now);
  const forward: D1PreparedStatement[] = [];
  const back: D1PreparedStatement[] = [];
  // A statement with another rule than "changes one row"
  const checks = new Map<number, (changes: number) => boolean>();
  // Main where it goes when it was main here (or is the only address
  // there), unless that app environment has a main address already: never
  // two (custom_domain_primary). plan.hostnames has the main ones first.
  const mainThere = `CASE WHEN NOT EXISTS (SELECT 1 FROM custom_domain o WHERE o.company_id = ?1 AND o.app_name = ?2 AND o.env = ?6 AND o.is_primary = 1 AND o.hostname != ?4)
      AND (?7 = 1 OR NOT EXISTS (SELECT 1 FROM custom_domain o WHERE o.company_id = ?1 AND o.app_name = ?2 AND o.env = ?6 AND o.hostname != ?4 AND ${FOUNDER_ROW("o.")})) THEN 1 ELSE NULL END`;
  const point = `UPDATE custom_domain SET company_id = ?1, app_name = ?2, is_primary = ${mainThere}, updated_at = ?3 WHERE hostname = ?4 AND company_id = ?5 AND ${FOUNDER_ROW()}`;
  const may = mayMoveSql(`?5`, `?1`, plan.back);
  for (const h of plan.hostnames) {
    forward.push(db.prepare(`${point} AND ${may}`).bind(to.id, h.toApp, at, h.hostname, from.id, h.env, h.primary ? 1 : 0));
    back.push(db.prepare(point).bind(from.id, h.fromApp, at, h.hostname, to.id, h.env, h.primary ? 1 : 0));
  }
  for (const a of plan.aliases) {
    forward.push(db.prepare(`UPDATE domain_alias SET company_id = ?1, updated_at = ?2 WHERE hostname = ?3 AND company_id = ?4 AND ${mayMoveSql("?4", "?1", plan.back)}`).bind(to.id, at, a, from.id));
    back.push(db.prepare(`UPDATE domain_alias SET company_id = ?, updated_at = ? WHERE hostname = ? AND company_id = ?`).bind(from.id, at, a, to.id));
  }
  // Every subdomain of a zone to the app: the row alone (Cloudflare's route goes to the platform either way)
  for (const c of plan.catchalls || []) {
    const row = `UPDATE domain_catchall SET company_id = ?1, app_name = ?2, updated_at = ?3 WHERE zone = ?4 AND company_id = ?5 AND app_name = ?6 AND state != 'removing'`;
    // (put back: one stopped or set again meanwhile has nothing to put back, and holds nothing up)
    if (plan.back) checks.set(forward.length, () => true);
    forward.push(db.prepare(`${row} AND ${may}`).bind(to.id, c.toApp, at, c.zone, from.id, c.fromApp));
    back.push(db.prepare(row).bind(from.id, c.fromApp, at, c.zone, to.id, c.toApp));
  }
  const reg = plan.registration;
  const regApp = plan.hostnames[0]?.toApp || (connectApp ? String(connectApp).trim().toLowerCase() : MAIN_APP);
  if (reg) {
    // With its addresses it stays connected; alone, setupDomain (or app) connects it there
    // (a card given for it stays the old company's, by Stripe's payment: company-stripe.ts ownCards. Without
    // a customer on the row it never renews the domain for the new one: walletRenews)
    forward.push(
      plan.hostnames.length
        ? db.prepare(`UPDATE domain_registration SET company_id = ?1, app_name = ?2, stripe_customer_id = NULL, updated_at = ?3 WHERE id = ?4 AND company_id = ?5 AND state = 'registered' AND ${may}`).bind(to.id, regApp, at, reg.id, from.id)
        : db
            .prepare(`UPDATE domain_registration SET company_id = ?1, app_name = ?2, connected_at = NULL, connect_error = NULL, stripe_customer_id = NULL, updated_at = ?3 WHERE id = ?4 AND company_id = ?5 AND state = 'registered' AND ${may}`)
            .bind(to.id, regApp, at, reg.id, from.id)
    );
    back.push(
      db
        .prepare(`UPDATE domain_registration SET company_id = ?, app_name = ?, connected_at = ?, connect_error = ?, stripe_customer_id = ?, updated_at = ? WHERE id = ? AND company_id = ?`)
        .bind(from.id, reg.app_name, reg.connected_at ?? null, reg.connect_error ?? null, reg.stripe_customer_id ?? null, at, reg.id, to.id)
    );
  }
  // Its zone here, with its DNS move: nothing changes at Cloudflare, no
  // record is touched. Registered elsewhere, not once a transfer in began (it
  // ends in the company whose zone it is: domain-openprovider.ts)
  const arrives = reg ? "" : `AND NOT EXISTS (SELECT 1 FROM domain_transfer_in t WHERE t.domain = ?2 AND t.company_id = ?3 AND ${MAY_ARRIVE})`;
  for (const z of plan.zones || []) {
    const row = `UPDATE owned_zone SET company_id = ?1 WHERE zone = ?2 AND company_id = ?3`;
    forward.push(db.prepare(`${row} ${arrives} AND ${mayMoveSql("?3", "?1")}`).bind(to.id, z.zone, from.id));
    back.push(db.prepare(row).bind(from.id, z.zone, to.id));
    if (!z.dnsMove) continue;
    const move = `UPDATE dns_move SET company_id = ?1 WHERE zone = ?2 AND company_id = ?3 AND state = 'active'`;
    forward.push(db.prepare(`${move} AND ${mayMoveSql("?3", "?1")}`).bind(to.id, z.zone, from.id));
    back.push(db.prepare(move).bind(from.id, z.zone, to.id));
  }
  // Its "*": the claim as it is (its token, proof and when it was seen). One
  // the target made meanwhile stops the move (a zone has one row a company)
  for (const zone of plan.wildcards || []) {
    const row = `UPDATE domain_wildcard SET company_id = ?1, updated_at = ?2 WHERE zone = ?3 AND company_id = ?4 AND NOT EXISTS (SELECT 1 FROM domain_wildcard o WHERE o.zone = ?3 AND o.company_id = ?1)`;
    forward.push(db.prepare(`${row} AND ${mayMoveSql("?4", "?1")}`).bind(to.id, at, zone, from.id));
    back.push(db.prepare(row).bind(from.id, at, zone, to.id));
  }
  // Its email (mail-move.ts): the mail domains, their rules and forward
  // addresses, in the same batch (mail arriving now finds one company or
  // the other, never half of each)
  if (plan.mail && !plan.back) {
    for (const m of mailMoveStatements(db, plan.mail, from, to, mayMoveSql("?2", "?1"))) {
      checks.set(forward.length, m.ok);
      forward.push(m.forward);
      back.push(m.back);
    }
  }
  // The app's users' own hostnames: all of them, last (any number of rows)
  const users = plan.appUsers;
  if (users) {
    const all = `UPDATE custom_domain SET company_id = ?1, app_name = ?2, updated_at = ?3 WHERE company_id = ?4 AND app_name = ?5 AND added_by = '${ADDED_BY_APP}'`;
    forward.push(db.prepare(`${all} AND ${mayMoveSql("?4", "?1", plan.back)}`).bind(to.id, users.toApp, at, from.id, users.fromApp));
    back.push(db.prepare(all).bind(from.id, users.fromApp, at, to.id, users.toApp));
  }
  if (!forward.length) return { ok: false, error: "Nothing to move." };
  const results = await db.batch(forward);
  const many = users ? forward.length - 1 : -1;
  // (the app's users' hostnames: none moved while there were some is a change too)
  if (results.some((r, i) => (i === many ? users!.count > 0 && (r.meta?.changes ?? 1) === 0 : checks.has(i) ? !checks.get(i)!(r.meta?.changes ?? 1) : (r.meta?.changes ?? 1) !== 1))) {
    // Only what this run moved: a row another run moved there stays there
    const mine = back.filter((_, i) => (results[i].meta?.changes ?? 0) >= 1);
    const kept = !mine.length || (await db.batch(mine).then(() => true, (e) => (console.log("domain move put back failed", String(e).slice(0, 200)), false)));
    if (!kept) return { ok: false, error: `It changed meanwhile, and part of it may be in the new company now: look at both companies (domainStatus, emailSetupStatus), then move it again from the one that has it.` };
    return { ok: false, error: "It changed meanwhile (an address, or one of the companies): nothing moved. Try again." };
  }
  await keepTwins(db, plan, to.id);
  // (the forward addresses waiting there asked for its own confirmation: what that said)
  const mailAsked = plan.mail && !plan.back ? await afterMailMove(env, plan.mail, from, to, now) : [];
  const asked = mailAsked.length ? { forwards: mailAsked } : {};
  // The app environments they left: the oldest address left is main there
  // when the main one moved
  const left = new Map(plan.hostnames.map((h) => [`${h.fromApp}:${h.env}`, { app: h.fromApp, env: h.env }]));
  for (const t of left.values()) await promotePrimary(db, from.id, t);
  // Where each address was last connected: the new company (no TXT proof
  // asked when it comes back to it later)
  const names = [...plan.hostnames.map((h) => h.hostname), ...plan.aliases];
  if (names.length) {
    await db
      .prepare(`UPDATE domain_history SET last_company_id = ? WHERE hostname IN (${names.map(() => "?").join(", ")})`)
      .bind(to.id, ...names)
      .run()
      .catch((e) => console.log("domain history not updated", String(e).slice(0, 200)));
  }
  // Its "*" too, when the old company had it (contested: stays so)
  for (const zone of plan.wildcards || []) {
    await db
      .prepare(`UPDATE domain_history SET last_company_id = ? WHERE hostname = ? AND last_company_id = ?`)
      .bind(to.id, "*." + zone, from.id)
      .run()
      .catch((e) => console.log("domain history not updated", String(e).slice(0, 200)));
  }
  // The app's users' hostnames: last connected by the new company too
  if (users) {
    await db
      .prepare(`UPDATE domain_history SET last_company_id = ?1 WHERE hostname IN (SELECT hostname FROM custom_domain WHERE company_id = ?1 AND app_name = ?2 AND added_by = '${ADDED_BY_APP}')`)
      .bind(to.id, users.toApp)
      .run()
      .catch((e) => console.log("domain history not updated", String(e).slice(0, 200)));
  }
  // Google Search Console (gsc.ts): a domain now all the new company's takes its property and data along
  const whole = reg?.domain ?? (plan.zones?.length || plan.mail ? plan.name : null);
  if (names.length || whole) await followDomainMove(db, from.id, to.id, [...names, ...(whole ? [whole] : [])]).catch((e) => console.log("domain move: search console not moved", String(e).slice(0, 200)));
  // Nothing on it moved: whatever was on it before is the new company's to
  // connect again, without a TXT proof
  if (whole && !names.length) {
    await db
      .prepare(`UPDATE domain_history SET last_company_id = ?1 WHERE last_company_id = ?2 AND (hostname = ?3 OR substr(hostname, -length(?4)) = ?4)`)
      .bind(to.id, from.id, whole, "." + whole)
      .run()
      .catch((e) => console.log("domain history not updated", String(e).slice(0, 200)));
  }
  if (reg && !plan.hostnames.length && connectApp && !reg.sandbox) {
    const moved = await db.prepare(`SELECT * FROM domain_registration WHERE id = ?`).bind(reg.id).first<RegRow>();
    if (moved) {
      const c = await connectBought(env, moved);
      return c.ok ? { ok: true, connected: regApp, ...asked } : { ok: true, connectError: c.error, ...asked };
    }
  }
  return { ok: true, ...asked };
}
