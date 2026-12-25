// Making a founder's own domain easy to connect, on top of domains.ts (which
// creates and follows the Cloudflare for SaaS custom hostname):
//
// - the website address is www.<domain> by default: a bare domain typed by
//   the founder becomes www (canonicalHostname); the bare domain comes
//   along, not as a step of its own: where the provider can point it to us
//   (Cloudflare, ALIAS records) connecting www also adds it (domain_alias:
//   its own custom hostname whose visitors are sent on to www,
//   aliasRedirect) and its record is in the same table; elsewhere it's the
//   registrar's forwarding (one step) or one line (see domain-guide.ts)
// - a domain bought here is the other way round: its DNS is ours, so the
//   bare domain always works and is the address, and www is the domain_alias
//   sent on to it (bareIsMain). An explicit www stays www, and a domain
//   connected on www before stays there
// - status for the domain page, the dashboard card (domainSummary: a pill
//   and one problem line) and the AI: the Cloudflare stage plus a live DNS
//   diagnosis, cached for a few seconds
// - a read-only share link with the steps (/domain-steps/<token>)
// - a check every 15 minutes (checkPendingDomains): emails the founder when
//   the domain goes live, when it's stuck for 48 hours, and before it's
//   released (a warning after 7 days, release 7 days after that)
// - a new address starts with ticks, each on its own (setupDomain): the
//   bare domain, www, preview, email (mail-domain.ts) and "*"
//   (domain-wildcard.ts); the address's table also lists the preview's and
//   "*"'s records while they aren't working (extrasFor), so there is one
//   place for every record and one Connect with Cloudflare for all
//
// - an address that still serves a site elsewhere moves without downtime
//   (domain-move.ts): hostname and certificate first, then the record
//
// Every domain belongs to one app of a company and one of its versions:
// (company_id, app_name, env). app_name "site" is the company's main app
// (the website); env "production" is the live version, "preview" the latest
// preview (e.g. preview.example.com). An app version can have several
// addresses (example.com and api.example.com; or example.com and
// www.example.com, both serving it): each serves it directly, one is its
// main address (domains.ts, is_primary). Only a production address that is
// www.<domain> or the domain itself has the other one redirect to it
// (domain_alias); both connected as addresses of their own serve the app.

import { getDomain } from "tldts";
import { escapeHtml, type Env } from "../../platform/types";
import { b64url } from "../../platform/encode";
import { companyPath } from "../../platform/company-path";
import {
  type CustomDomainRow,
  cfConfigured,
  createCustomHostname,
  deleteCustomHostname,
  getCustomHostname,
  isLive,
  isServable,
  isNotFound,
  needsOwnershipProof,
  recordConnected,
  recordReleased,
  refreshDomain,
  releaseDomain,
  txtName,
  txtValue,
  verificationOf,
  normalizeHostname,
  connectDomain,
  heldStatus,
  patchCustomHostname,
  movedBack,
  saveFromCloudflare,
  MOVE_DONE,
  MOVE_WAITING,
  PRIMARY_ORDER,
} from "./domains";
import { advanceMove, mayNudge, moveRecords, moveText, moveView, onCloudflareDns, seenRecords, servesElsewhere, startMove, storedVerification, type MoveView } from "./domain-move";
import { behindProxy, buildGuide, detectProvider, diagnose, diagnosisText, guideText, nameField, problemLine, PROVIDERS, reachesUs, targetValue, type Diagnosis, type Guide, type ProviderKey, type RecordRow, type Stage } from "./domain-guide";
import { endingOf } from "./openprovider";
import { NEW_DOMAIN_QUIET_MS, dnsReach, dnsSnapshot, findZone, hasTxt } from "./domain-dns";
import { cfActive, ownRecord, reachesUsNow, redirectsTo, throughProxy } from "./domain-reach";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { isPrivateIp } from "../../platform/net-guard";
import { sendPlatformEmail, undeliverable } from "../email/mail";
import type { Look } from "../../platform/email-layout";
import { companyBrand } from "../../platform/brand";
import { isActiveDomain } from "../hosting/app-address";
import { addWildcard, checkPendingWildcards, companyWildcards, getWildcard, wildcardLive, wildcardName, wildcardRecords } from "./domain-wildcard";
import { createMailDomain, getMailDomain } from "../email/mail-domain";
import { alertIfMovedLapse } from "./domain-dns-move";
import { liveHereText, makeOwnRecord, ownDns, ownDnsStatus, ownDnsText, providerOf, type OwnDns } from "./domain-own-dns";
import { zoneOwner } from "./domain-catchall";
import { catchallTarget, getAliasByHostname, getRow } from "./host-routes";
import { companyDo } from "../../platform/company-region";

export const MAIN_APP = "site";
export type DomainEnv = "production" | "preview";
const DAY = 86_400_000;
/** Live DNS is checked at most this often per domain (the panel polls every 30 s) */
const DNS_CHECK_MIN_MS = 20_000;
/** Email the founder when a domain is still not live after this long */
const STUCK_AFTER_MS = 2 * DAY;
/** Warn that a domain that never went live will be released... */
const WARN_AFTER_MS = 7 * DAY;
/** ...and release it this long after the warning */
const RELEASE_GRACE_MS = 7 * DAY;
/** "It's live" emails only for domains that went live this recently (not for old ones) */
const LIVE_EMAIL_WINDOW_MS = 2 * DAY;
/** A new domain's first day (domain-dns.ts): platform emails name a domain
 *  bought here only after it (maybeEmailLive). */
export { NEW_DOMAIN_QUIET_MS };
const ALIAS_REFRESH_MIN_MS = 30_000;
const ALIAS_ACTIVE_REFRESH_MS = 10 * 60_000;
/** A bare domain added with www that never went live this long after: released */
const BARE_GIVE_UP_MS = 7 * DAY;

export interface DomainRow extends CustomDomainRow {
  zone?: string | null;
  provider?: string | null;
  setup_method?: string | null;
  share_token?: string | null;
  diagnosis?: string | null;
  dns_checked_at?: string | null;
  live_emailed_at?: string | null;
  stuck_emailed_at?: string | null;
  expiry_warned_at?: string | null;
  /** First failed check of a domain that was live (recheckLiveDomains) */
  lapsed_at?: string | null;
  lapse_emailed_at?: string | null;
}

export interface AliasRow {
  hostname: string;
  primary_hostname: string;
  company_id: string;
  verified_at: string | null;
  cf_id: string | null;
  status: string | null;
  ssl_status: string | null;
  verification: string | null;
  active_at: string | null;
  created_at: string;
  updated_at: string;
  /** Move without downtime (domain-move.ts), as for the www address */
  move?: string | null;
}

/** The version a domain row serves. */
export function envOf(row: { env?: string | null }): DomainEnv {
  return row.env === "preview" ? "preview" : "production";
}

export function cleanEnv(input: unknown): DomainEnv | null {
  if (input === undefined || input === null || input === "" || input === "production") return "production";
  return input === "preview" ? "preview" : null;
}

/** A valid app name from a route or a tool, or null. */
export function cleanAppName(input: unknown): string | null {
  const s = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!s) return MAIN_APP;
  // Same rule as validAppName in apps.ts (not imported: apps.ts pulls in the Workers runtime)
  return /^[a-z0-9-]{2,30}$/.test(s) && !s.includes("--") && !s.startsWith("-") && !s.endsWith("-") ? s : null;
}

// --- Rows ---

export async function getAppDomain(db: D1Database, companyId: string, app: string, env: DomainEnv = "production"): Promise<DomainRow | null> {
  return db
    .prepare(
      `SELECT * FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = ? AND added_by IS NULL ORDER BY ${PRIMARY_ORDER} LIMIT 1`
    )
    .bind(companyId, app, env)
    .first<DomainRow>();
}

export async function getAlias(db: D1Database, primaryHostname: string): Promise<AliasRow | null> {
  return db.prepare(`SELECT * FROM domain_alias WHERE primary_hostname = ?`).bind(primaryHostname).first<AliasRow>();
}

// --- The website address: www by default, the bare domain when bought here ---

/** A domain typed without www is its own address: bought here (the zone is
 *  ours, so the bare domain can always point to us; not one moved in or
 *  registered elsewhere; bought by another company, only where the address
 *  has moved to this one), or set up that way already. Never when its www is
 *  an address of the company: a connected domain stays as it is. */
export async function bareIsMain(db: D1Database, companyId: string, domain: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT 1 AS x WHERE NOT EXISTS (SELECT 1 FROM custom_domain WHERE hostname = 'www.' || ?1 AND company_id = ?2 AND added_by IS NULL)
         AND (EXISTS (SELECT 1 FROM domain_registration WHERE domain = ?1 AND state = 'registered' AND sandbox = 0 AND imported_at IS NULL
             AND (company_id = ?2 OR EXISTS (SELECT 1 FROM custom_domain WHERE hostname = ?1 AND company_id = ?2 AND verified_at IS NOT NULL)))
           OR EXISTS (SELECT 1 FROM domain_alias WHERE hostname = 'www.' || ?1 AND primary_hostname = ?1 AND company_id = ?2))`
    )
    .bind(domain, companyId)
    .first();
  return !!r;
}

/** What the founder typed, as the hostname to connect: a bare domain
 *  (example.com) becomes www.example.com (preview.example.com for a preview
 *  address); a subdomain (shop.example.com or www.example.com) stays as it
 *  is. Also returns the zone and the provider, for the guide. DNS decides
 *  what the bare domain is (example.co.uk too). */
export async function canonicalHostname(
  input: unknown,
  env: DomainEnv = "production"
): Promise<{ hostname: string; zone: string; provider: ProviderKey; bareTyped: boolean } | { error: string }> {
  const n = normalizeHostname(input);
  if ("error" in n) return n;
  const z = await findZone(n.hostname);
  const provider = detectProvider(z.nameservers);
  if (n.hostname === z.zone) {
    const www = normalizeHostname((env === "preview" ? "preview." : "www.") + z.zone);
    if ("error" in www) return www;
    return { hostname: www.hostname, zone: z.zone, provider, bareTyped: true };
  }
  return { hostname: n.hostname, zone: z.zone, provider, bareTyped: false };
}

/** Connect a hostname for one app version: www by default (the bare domain
 *  when bareIsMain), then the existing connect (domains.ts: ownership rule,
 *  Cloudflare hostname, added next to the addresses the app version has;
 *  primary: its main address; replace: instead of its main address).
 *  Remembers zone and provider. The
 *  other one of www and the bare domain is not a custom_domain row of its
 *  own but a domain_alias row (it redirects to the address). */
export async function connectAppDomain(
  env: Env,
  companyId: string,
  app: string,
  domainEnv: DomainEnv,
  input: unknown,
  /** other: the bare domain of a www address comes along, or www of the
   *  bare one (default); false: not, and one that's there stops; "keep":
   *  neither added nor stopped; exact: connect the hostname as typed (a bare
   *  domain stays bare, not www); move: move
   *  without downtime (default: when the address serves a site elsewhere
   *  now); primary, replace: see connectDomain */
  opts: { other?: boolean | "keep"; exact?: boolean; move?: boolean; primary?: boolean; replace?: boolean } = {}
): Promise<{ ok: true; row: DomainRow | null; own?: OwnDns | null } | { ok: false; error: string; status: number }> {
  let c = await canonicalHostname(input, domainEnv);
  if ("error" in c) return { ok: false, error: c.error, status: 400 };
  // The zone is the company's here: Cloudflare, whatever a resolver remembers
  c = { ...c, provider: await providerOf(env, companyId, c.zone, c.provider) };
  if (opts.exact && c.bareTyped) {
    // The bare domain itself as the address: only where the provider can point it to us
    const p = PROVIDERS[c.provider] || PROVIDERS.other;
    if (p.apex !== "flatten" && p.apex !== "alias") {
      return { ok: false, error: `${p.key === "other" ? "Your provider" : p.name} can't point ${c.zone} itself to us. Tick www too.`, status: 400 };
    }
    c = { ...c, hostname: c.zone };
  } else if (domainEnv === "production" && c.bareTyped && (await bareIsMain(env.DB, companyId, c.zone))) {
    c = { ...c, hostname: c.zone };
  }
  // Still serving a site elsewhere: hostname and certificate first, then
  // the record (domain-move.ts); else the usual way (point the record first)
  const move = opts.move ?? (await servesElsewhere(c.hostname));
  const r = await connectDomain(env, companyId, c.hostname, { app, env: domainEnv }, { move, primary: opts.primary, replace: opts.replace });
  if (!r.ok) return r;
  await saveZone(env.DB, c.hostname, c.zone, c.provider);
  let row = await getRow(env.DB, c.hostname);
  // Connected before, not live yet, and serving elsewhere: it moves now
  if (row && move && !row.move && !row.active_at) row = (await startMove(env, row)) as DomainRow;
  // The bare domain comes along (not a step of its own) where the provider
  // can point it to us, www of a bare address anywhere; addAlias keeps its
  // own checks (in use elsewhere, TXT proof when it was another company's).
  // When it can't, the domain page says so in one line.
  const alias = row ? await getAlias(env.DB, row.hostname) : null;
  // The record we made or couldn't make here (OwnDns), for the answer
  let own: OwnDns | null = null;
  if (opts.other === false) {
    if (alias) await releaseAlias(env, alias, true);
  } else if (opts.other !== "keep" && row && (alias ? !isLive(alias) : bareCanPoint(row) || (await wwwOffer(env.DB, row)))) {
    // (One added before and not live yet: checked again, its record too)
    const b = await addAlias(env, row);
    if (!b.ok) console.log(`${bareOf(row) ? "bare domain with www" : "www with the bare domain"} skipped`, b.status);
    else if (b.own?.state === "failed") own = b.own;
  }
  const now = row && (await getRow(env.DB, row.hostname));
  // A preview's address, or the domain itself, in a zone that is here: its
  // record too, by every way in (the domain page, ticks, the AI)
  if (now && (domainEnv === "preview" || now.hostname === now.zone)) own = await pointPreview(env, now);
  return { ok: true, row: now, own };
}

/** The bare domain that redirects to www, in a zone that is the company's
 *  here, with no record at all: its Cloudflare hostname (unless made
 *  already), then its record (a CNAME at the apex, flattened). Tried again
 *  on every connect while it has none. One with records stays as it is.
 *  Only the domain itself (the zone, as registered): a name DNS once showed
 *  delegated below it isn't, and a "*" may serve it. */
async function pointBare(env: Env, alias: AliasRow | null, primary: DomainRow): Promise<{ alias: AliasRow | null; own?: OwnDns | null }> {
  const zone = bareOf(primary);
  if (!alias?.verified_at || !zone || alias.hostname !== zone) return { alias };
  const d = await ownDns(env, { ...alias, zone });
  if (d?.state !== "missing") return { alias };
  const made = alias.cf_id ? alias : await refreshAlias(env, alias, primary, true, { pointed: true });
  const own = made?.cf_id ? await makeOwnRecord(env, { ...made, zone }) : { ...d, state: "failed" as const, why: "its hostname isn't made at Cloudflare yet" };
  if (own?.state === "made") await checkNow(env, [zone]);
  else console.log("bare domain: record not made", String(own?.why || own?.state).slice(0, 120));
  return { alias: made, own };
}

/** A production www address whose provider can point the bare domain to us
 *  with a record (Cloudflare's flattening, or an ALIAS record). Elsewhere
 *  the bare domain is the registrar's forwarding, or nothing. */
export function bareCanPoint(row: { hostname: string; zone?: string | null; env?: string | null; provider?: string | null }): boolean {
  const p = PROVIDERS[(row.provider as ProviderKey) || "other"] || PROVIDERS.other;
  return !!bareOf(row) && (p.apex === "flatten" || p.apex === "alias");
}

/** What the founder ticked when setting up a domain (each on its own).
 *  www or bare alone: the other one stops only when it is false (unticked),
 *  not when it isn't given. */
export interface Ticks {
  /** example.com itself */
  bare?: boolean;
  www?: boolean;
  /** preview.example.com (the app's latest preview) */
  preview?: boolean;
  /** hello@example.com (the company's email, website page only) */
  email?: boolean;
  /** *.example.com: the AI puts apps on subdomains by itself */
  wildcard?: boolean;
}

/** Set up the ticked parts of one domain for an app. Each part on its own:
 *  one that fails says why and the others still go ahead. `limited`: no
 *  part was set up, and a daily limit (429) is why (the first such
 *  message): the AI's tool answers it as an error, not a note. The address
 *  is added next to the ones the app has; `primary`: it becomes the app's
 *  main address (the first one is main anyway). `env: "preview"`: the
 *  hostname typed is the address of the app's preview, exactly, and nothing
 *  else is set up (the ticks don't count); never the bare domain or www, and
 *  never an address that serves a live version. In a zone that is here its
 *  record is made too (domain-own-dns.ts). `notice`: what was at that name. */
export async function setupDomain(
  env: Env,
  companyId: string,
  app: string,
  input: unknown,
  ticks: Ticks,
  opts: { primary?: boolean; env?: DomainEnv } = {}
): Promise<{ ok: true; zone: string; errors: string[]; limited?: string; notice?: string } | { ok: false; error: string; status: number }> {
  const n = normalizeHostname(input);
  if ("error" in n) return { ok: false, error: n.error, status: 400 };
  const c = await canonicalHostname(n.hostname);
  if ("error" in c) return { ok: false, error: c.error, status: 400 };
  const zone = c.zone;
  if (opts.env === "preview") return setupPreview(env, companyId, app, n.hostname, zone, !!opts.primary);
  if (!ticks.bare && !ticks.www && !ticks.preview && !ticks.email && !ticks.wildcard) return { ok: false, error: "Tick what you want to use.", status: 400 };
  const errors: string[] = [];
  let tried = 0;
  let failed = 0;
  let limit: string | null = null;
  const note = (r: { ok: boolean; error?: string; status?: number; own?: OwnDns | null }) => {
    tried++;
    // Set up, but its record here couldn't be made: said, not counted as failed
    const o = r.ok ? r.own : null;
    if (o?.state === "failed") errors.push(`${o.hostname}'s record here couldn't be made${o.why ? ` (${o.why.slice(0, 200)})` : ""}: run setupDomain again in a minute.`);
    if (r.ok) return;
    failed++;
    if (r.status === 429 && r.error && limit === null) limit = r.error;
    if (r.error && !errors.includes(r.error)) errors.push(r.error);
  };
  // A subdomain typed (shop.example.com): that name is the address, as
  // typed, without www or the bare domain; its preview is preview-shop.example.com
  const sub = n.hostname !== zone && n.hostname !== "www." + zone ? n.hostname : null;
  const primary = !!opts.primary;
  if (sub) {
    if (ticks.bare || ticks.www) note(await connectAppDomain(env, companyId, app, "production", sub, { primary }));
  } else if (ticks.www) {
    // Both, typed without www: connectAppDomain picks which one is the address
    const typed = ticks.bare ? n.hostname : "www." + zone;
    note(await connectAppDomain(env, companyId, app, "production", typed, { other: ticks.bare ?? "keep", primary }));
  } else if (ticks.bare) note(await connectAppDomain(env, companyId, app, "production", zone, { exact: true, other: ticks.www ?? "keep", primary }));
  if (ticks.preview) note(await connectAppDomain(env, companyId, app, "preview", sub ? previewOf(sub, zone) : "preview." + zone));
  if (ticks.wildcard) note(await addWildcard(env, companyId, zone));
  if (ticks.email) {
    const mine = await getMailDomain(env.DB, companyId, zone);
    if (!mine || mine.status === "failed") note(await createMailDomain(env, companyId, { domain: zone }));
  }
  return { ok: true, zone, errors, ...(limit !== null && tried > 0 && failed === tried ? { limited: limit } : {}) };
}

/** The app's preview on exactly the address typed (setupDomain env "preview"). */
async function setupPreview(env: Env, companyId: string, app: string, hostname: string, zone: string, primary: boolean): ReturnType<typeof setupDomain> {
  // DNS decides the zone; the domain as registered counts too (DNS may not answer)
  const bare = [...new Set([zone, getDomain(hostname, { allowPrivateDomains: true }) || zone])];
  if (bare.some((z) => hostname === z || hostname === "www." + z)) {
    return { ok: false, error: `${hostname} is for the live version. Give a subdomain for the preview, e.g. test.${hostname.replace(/^www\./, "")}.`, status: 400 };
  }
  const had = await getRow(env.DB, hostname);
  if (had && had.company_id === companyId && envOf(had) === "production") {
    const what = had.app_name === MAIN_APP || !had.app_name ? "your website" : `the app ${had.app_name}`;
    return { ok: false, error: `${hostname} serves the live version of ${what}. To show a preview there, remove it first (setupDomain remove ${hostname}), on the founder's word: the live version stops there.`, status: 409 };
  }
  const r = await connectAppDomain(env, companyId, app, "preview", hostname, { primary });
  if (!r.ok) return r.status === 429 ? { ok: true, zone, errors: [r.error], limited: r.error } : r;
  if (!r.row) return { ok: true, zone, errors: [] };
  // "*" sent it to a site elsewhere (a move, domain-move.ts) or to an app here
  const all = had ? null : await catchallTarget(env.DB, hostname).catch(() => null);
  const elsewhere = !had && !all && r.row.move === MOVE_WAITING;
  const d = r.own;
  const here = all && all.companyId === companyId;
  return {
    ok: true,
    zone,
    errors: d?.state === "failed" && d.why ? [`Cloudflare refused the record of ${hostname}: ${d.why.slice(0, 200)}`] : [],
    ...(here
      ? { notice: `Until now ${hostname} went to the live version of ${all.app} (the catch-all *.${zone}); from now on it shows the preview of ${app}.` }
      : elsewhere && d?.state === "made"
        ? { notice: `Until now ${hostname} showed another site, through a "*" record in ${zone}'s DNS; from now on it shows the preview of ${app}. setupDomain remove and then deleting its record undo it.` }
        : {}),
  };
}

/** A preview's address just connected, in a zone that is the company's here
 *  and in use: the zone proves the ownership (as Connect with Cloudflare
 *  does), then the Cloudflare hostname, and only then the record. Nothing is
 *  proven or made when the zone couldn't be read. null: its DNS is elsewhere. */
async function pointPreview(env: Env, row: DomainRow): Promise<OwnDns | null> {
  const d = await ownDns(env, row);
  if (!d || d.state === "failed" || d.state === "taken") return d;
  const at = new Date().toISOString();
  await env.DB.prepare(`UPDATE custom_domain SET verified_at = COALESCE(verified_at, ?1), setup_method = COALESCE(setup_method, 'cloudflare') WHERE hostname = ?2 AND company_id = ?3`).bind(at, row.hostname, row.company_id).run();
  let now = await getRow(env.DB, row.hostname);
  if (now && !now.cf_id) now = (await refreshDomain(env, now, true)) as DomainRow | null;
  if (!now?.cf_id || d.state !== "missing") return d;
  const made = await makeOwnRecord(env, now);
  if (made?.state === "made") await checkNow(env, [now.hostname]);
  return made;
}

/** A preview's address that isn't live, in a zone that is the company's
 *  here: what is left to do, for the AI. null: its DNS is elsewhere, or it
 *  is a live version's (liveHere). */
export async function previewHere(env: Env, row: DomainRow): Promise<{ status: string; steps: string } | null> {
  const d = envOf(row) === "preview" ? await ownDns(env, row) : null;
  return d && { status: ownDnsStatus(d), steps: ownDnsText(d, row) };
}

/** A live version's address when its DNS is here: its status when nothing is
 *  left to do, and its steps (the usual ones, with where the records go in on
 *  top). null: its DNS is elsewhere, or couldn't be read. */
export async function liveHere(env: Env, row: DomainRow, usual: string): Promise<{ status?: string; steps: string } | null> {
  const d = envOf(row) === "production" ? await ownDns(env, row) : null;
  if (!d || d.state === "failed") return null;
  const { text, done } = liveHereText(d);
  return done ? { status: ownDnsStatus(d), steps: text } : { steps: text + usual };
}

/** The preview address next to a subdomain address: shop.example.com gets
 *  preview-shop.example.com (one more label would need its own record under shop). */
export function previewOf(hostname: string, zone: string): string {
  const head = hostname.slice(0, -(zone.length + 1));
  const label = ("preview-" + head.split(".")[0]).slice(0, 63).replace(/-+$/, "");
  return [label, ...head.split(".").slice(1), zone].join(".");
}

/** Remember the zone and provider on a new row (connect calls this). */
export async function saveZone(db: D1Database, hostname: string, zone: string, provider: ProviderKey) {
  await db.prepare(`UPDATE custom_domain SET zone = ?, provider = ? WHERE hostname = ?`).bind(zone, provider, hostname).run();
}

/** The bare domain of a production www address, or null (shop.example.com
 *  and preview addresses have none). */
export function bareOf(row: { hostname: string; zone?: string | null; env?: string | null }): string | null {
  return row.zone && envOf(row) === "production" && row.hostname === "www." + row.zone ? row.zone : null;
}

/** www of a bare domain that is the address (bareIsMain), when it isn't
 *  used now; null for any other address. */
export async function wwwOffer(db: D1Database, row: { hostname: string; company_id: string; zone?: string | null; env?: string | null }): Promise<string | null> {
  if (!row.zone || envOf(row) !== "production" || row.hostname !== row.zone) return null;
  return (await bareIsMain(db, row.company_id, row.zone)) && !(await getAlias(db, row.hostname)) ? "www." + row.zone : null;
}

// --- The other one of www and the bare domain (domain_alias) ---

/** Add the bare domain of a www address, or www of a bare one (wwwOffer):
 *  with the address, "Use it too", or by Connect with Cloudflare.
 *  `verified`: ownership is already proven (the founder's Cloudflare
 *  account has the zone). `pointed`: its record to us
 *  was just made, so its Cloudflare hostname can be created now; otherwise
 *  that waits until DNS shows the record (refreshAlias). */
export async function addAlias(
  env: Env,
  primary: DomainRow,
  opts: { verified?: boolean; pointed?: boolean } = {}
): Promise<{ ok: true; alias: AliasRow | null; own?: OwnDns | null } | { ok: false; error: string; status: number }> {
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server.", status: 503 };
  // In a zone that is here, a bare domain without a record gets ours (pointBare)
  const point = async (a: AliasRow | null) => ({ ok: true as const, ...(opts.pointed ? { alias: a } : await pointBare(env, a, primary)) });
  const added = await getAlias(env.DB, primary.hostname);
  if (added) return point(await refreshAlias(env, added, primary, true, { pointed: opts.pointed }));
  const other = bareOf(primary) || (await wwwOffer(env.DB, primary));
  if (!other) return { ok: false, error: "Only a www address has a bare domain to add.", status: 400 };
  if (await getAliasByHostname(env.DB, other)) return { ok: false, error: `${other} is already connected to another website.`, status: 409 };
  if (await getRow(env.DB, other)) return { ok: false, error: `${other} is already connected on OpenPolsia.`, status: 409 };
  const now = new Date().toISOString();
  const verifiedAt = opts.verified || !(await needsOwnershipProof(env, other, primary.company_id)) ? now : null;
  // The address moves without downtime and the other one serves a site
  // elsewhere too: it moves the same way (made now, switched with it)
  const move = primary.move === MOVE_WAITING && !opts.pointed && (await servesElsewhere(other)) ? MOVE_WAITING : null;
  try {
    await env.DB.prepare(
      `INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, created_at, updated_at, move) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)`
    )
      .bind(other, primary.hostname, primary.company_id, verifiedAt, now, move)
      .run();
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    throw e;
  }
  const alias = (await getAliasByHostname(env.DB, other))!;
  return point(await refreshAlias(env, alias, primary, true, { pointed: opts.pointed }));
}

/** Mark the bare domain as proven (Connect with Cloudflare). */
export async function markAliasVerified(db: D1Database, hostname: string) {
  const now = new Date().toISOString();
  await db.prepare(`UPDATE domain_alias SET verified_at = COALESCE(verified_at, ?), updated_at = ? WHERE hostname = ?`).bind(now, now, hostname).run();
}

/** Same steps as refreshDomain (TXT proof when needed, then create at
 *  Cloudflare, then follow its status), for a bare domain. Its Cloudflare
 *  hostname is only created once its record reaches us (DNS, or `pointed`):
 *  a bare domain the founder never points costs nothing at Cloudflare.
 *  Every check moves updated_at, so the cron's queue keeps turning. Returns
 *  null when Cloudflare no longer knows it (the row is then deleted). */
export async function refreshAlias(env: Env, alias: AliasRow, primary: DomainRow, force = false, opts: { pointed?: boolean } = {}): Promise<AliasRow | null> {
  const age = Date.now() - Date.parse(alias.updated_at || "");
  if (!force && age < ALIAS_REFRESH_MIN_MS) return alias;
  if (!force && isLive(alias) && age < ALIAS_ACTIVE_REFRESH_MS) return alias;
  const now = new Date().toISOString();
  const touch = (errors?: string[]) =>
    env.DB.prepare(`UPDATE domain_alias SET updated_at = ?${errors ? ", verification = ?" : ""} WHERE hostname = ?`)
      .bind(...(errors ? [now, JSON.stringify({ errors }), alias.hostname] : [now, alias.hostname]))
      .run();

  if (!alias.verified_at) {
    if (!(await hasTxt(txtName(alias.hostname), txtValue(primary.token)))) {
      await touch();
      return getAliasByHostname(env.DB, alias.hostname);
    }
    await env.DB.prepare(`UPDATE domain_alias SET verified_at = ?, updated_at = ? WHERE hostname = ?`).bind(now, now, alias.hostname).run();
    alias = { ...alias, verified_at: now };
  }
  if (!alias.cf_id) {
    // Wait for the founder's record (nothing at Cloudflare until then; behind
    // Cloudflare's proxy it can't answer before it is made, so "maybe" will do); a
    // move without downtime is made now (its records come first). A record
    // that leads here already while its hostname isn't made is what
    // visitors see as Cloudflare's error 1014: made at once (leadsHere)
    if (alias.move !== MOVE_WAITING && !opts.pointed && !(await leadsHere(env, alias))) {
      await touch();
      return getAliasByHostname(env.DB, alias.hostname);
    }
    const r = await createCustomHostname(env, alias.hostname, { move: alias.move === MOVE_WAITING });
    if (!r.ok) {
      await touch([/duplicate|already exists/i.test(r.error) ? "That domain is already in use on OpenPolsia." : "Cloudflare couldn't add that domain: " + r.error]);
      return getAliasByHostname(env.DB, alias.hostname);
    }
    await saveAlias(env.DB, alias.hostname, r.result, alias.move);
    await recordConnected(env, alias.hostname, alias.company_id);
    return getAliasByHostname(env.DB, alias.hostname);
  }
  const r = await getCustomHostname(env, alias.cf_id);
  if (!r.ok) {
    if (isNotFound(r)) {
      await env.DB.prepare(`DELETE FROM domain_alias WHERE hostname = ?`).bind(alias.hostname).run();
      await recordReleased(env, alias.hostname);
      return null;
    }
    // Cloudflare can't answer now: next in line later, not first again
    await touch();
    return alias;
  }
  let h = r.result;
  // A move: switched once its record reaches us
  const switched = alias.move === MOVE_WAITING && (await reachesUsNow(env, alias)) === true;
  if (switched) {
    await env.DB.prepare(`UPDATE domain_alias SET move = ? WHERE hostname = ? AND move = ?`).bind(MOVE_DONE, alias.hostname, MOVE_WAITING).run();
    alias = { ...alias, move: MOVE_DONE };
  }
  // ...and Cloudflare checks now, not at its next retry: at the switch (HTTP
  // validation when the certificate isn't there yet), while the switched
  // address isn't live yet, and while step 1's records wait for Cloudflare
  const v = verificationOf(h);
  const cfDns = onCloudflareDns(primary.provider, v);
  // Waiting for Cloudflare: asked only once a record of step 1 is in DNS, at most every 20 s
  const waits =
    alias.move === MOVE_WAITING &&
    (h.ssl?.status !== "active" || (h.status !== "active" && !cfDns)) &&
    Object.values(await seenRecords(moveRecords(alias.hostname, v, cfDns))).some(Boolean) &&
    mayNudge(alias.hostname);
  if (switched || (alias.move === MOVE_DONE && !alias.active_at && h.status !== "active") || waits) {
    const p = await patchCustomHostname(env, alias.cf_id!, alias.move === MOVE_WAITING || h.ssl?.status === "active" ? "txt" : "http");
    if (p.ok) h = p.result;
  } else {
    // "moved" (its DNS stopped pointing at us for a while): checked again once it points back
    h = (await movedBack(env, alias, h)) || h;
  }
  await saveAlias(env.DB, alias.hostname, h, alias.move);
  return getAliasByHostname(env.DB, alias.hostname);
}

/** A bare domain's record leads to us now. In a zone of ours the record
 *  itself says so (public DNS may not show it yet, or not answer: then the
 *  name already reaches Cloudflare's edge with no hostname of ours, error
 *  1014); else what public DNS shows, or the proxy's answer ("maybe" counts). */
async function leadsHere(env: Env, alias: AliasRow): Promise<boolean> {
  const own = await ownRecord(env, alias).catch(() => null);
  if (own?.toUs === true) return true;
  return !!(await reachesUsNow(env, alias));
}

/** We just made these addresses' records to us (a domain bought here, a
 *  preview's address): their hostnames were made before (so a record never
 *  leads to nothing of ours), but Cloudflare checked them then, without the
 *  record, and would only look again at its next retry. Until it does,
 *  visitors get Cloudflare's error 1014. So it is asked to check now: one
 *  PATCH each, no waiting here, at most every 20 s per name (mayNudge); the
 *  domain page and the 15-minute cron follow it from there. */
export async function checkNow(env: Env, names: string[]): Promise<void> {
  for (const hostname of names) {
    for (const table of ["custom_domain", "domain_alias"] as const) {
      const r = await env.DB.prepare(`SELECT hostname, cf_id, ssl_status, verification, move FROM ${table} WHERE hostname = ?`)
        .bind(hostname)
        .first<{ hostname: string; cf_id: string | null; ssl_status: string | null; verification: string | null; move: string | null }>();
      if (!r?.cf_id || !mayNudge(r.hostname)) continue;
      let txt = false;
      try {
        txt = JSON.parse(r.verification || "{}")?.ssl_method === "txt";
      } catch {}
      // A certificate validated over TXT stays so (a move's, or one already made)
      const p = await patchCustomHostname(env, r.cf_id, r.move === MOVE_WAITING || txt ? "txt" : "http");
      // Cloudflare didn't answer, or with no status: nothing to go by
      if (!p.ok || !p.result.status) continue;
      if (table === "custom_domain") {
        const row = await getRow(env.DB, r.hostname);
        if (row) await saveFromCloudflare(env, row, p.result);
      } else await saveAlias(env.DB, r.hostname, p.result, r.move);
    }
  }
}

async function saveAlias(db: D1Database, hostname: string, h: Parameters<typeof verificationOf>[0], move?: string | null) {
  const now = new Date().toISOString();
  const status = heldStatus(h.status, move);
  const live = status === "active" && h.ssl?.status === "active";
  await db
    .prepare(
      `UPDATE domain_alias SET cf_id = ?, status = ?, ssl_status = ?, verification = ?, active_at = COALESCE(active_at, ?), updated_at = ? WHERE hostname = ?`
    )
    .bind(h.id, status, h.ssl?.status || null, JSON.stringify(verificationOf(h)), live ? now : null, now, hostname)
    .run();
}

/** How often, and how many times, Cloudflare is asked to check a moved
 *  address right after we changed its record ourselves (Connect with
 *  Cloudflare). On Cloudflare DNS the hostname activates only once its
 *  record points to us, usually within a few seconds of asking. */
const SWITCH_TRIES = 8;
const SWITCH_EVERY_MS = 1500;

/** Move without downtime: the records of `names` were just made ours
 *  (Connect with Cloudflare). Each moving address (www and bare domain) is
 *  switched (move = 'done') and Cloudflare is asked to check at once, again
 *  every SWITCH_EVERY_MS until it is active (at most SWITCH_TRIES). The
 *  certificate is there already (Replace waited for it). */
export async function switchMoves(env: Env, companyId: string, names: string[]): Promise<void> {
  const pending: { table: "custom_domain" | "domain_alias"; hostname: string; cfId: string; ssl: string | null }[] = [];
  for (const n of names) {
    for (const table of ["custom_domain", "domain_alias"] as const) {
      const row = await env.DB.prepare(`SELECT hostname, cf_id, ssl_status FROM ${table} WHERE hostname = ? AND company_id = ? AND move = ?`)
        .bind(n, companyId, MOVE_WAITING)
        .first<{ hostname: string; cf_id: string | null; ssl_status: string | null }>();
      if (!row?.cf_id) continue;
      const done = await env.DB.prepare(`UPDATE ${table} SET move = ? WHERE hostname = ? AND move = ?`).bind(MOVE_DONE, row.hostname, MOVE_WAITING).run();
      if (done.meta.changes) pending.push({ table, hostname: row.hostname, cfId: row.cf_id, ssl: row.ssl_status });
    }
  }
  for (let i = 0; i < SWITCH_TRIES && pending.length; i++) {
    if (i) await new Promise((r) => setTimeout(r, SWITCH_EVERY_MS));
    for (const m of [...pending]) {
      const r = await patchCustomHostname(env, m.cfId, m.ssl === "active" ? "txt" : "http");
      if (!r.ok) continue;
      if (m.table === "custom_domain") {
        const row = await getRow(env.DB, m.hostname);
        if (row) await saveFromCloudflare(env, row, r.result);
      } else await saveAlias(env.DB, m.hostname, r.result, MOVE_DONE);
      if (r.result.status === "active") pending.splice(pending.indexOf(m), 1);
    }
  }
  if (pending.length) console.log("domain move: not active yet after the switch", pending.length);
  // One live email for the moved addresses (emailLive)
  const moved: DomainRow[] = [];
  for (const n of names) {
    const row = await getRow(env.DB, n);
    if (row && row.company_id === companyId) moved.push(row);
  }
  await emailLive(env, moved).catch((e) => console.log("live email failed", String(e).slice(0, 120)));
}

/** Remove a bare domain at Cloudflare and in D1 (force: even when Cloudflare fails). */
export async function releaseAlias(env: Env, alias: AliasRow, force = true): Promise<{ ok: true } | { ok: false; error: string }> {
  if (alias.cf_id) {
    const r = await deleteCustomHostname(env, alias.cf_id);
    if (!r.ok && !isNotFound(r)) {
      console.log("bare domain delete failed", r.httpStatus, force ? "(row removed anyway)" : "");
      if (!force) return { ok: false, error: r.error };
    }
  }
  await env.DB.prepare(`DELETE FROM domain_alias WHERE hostname = ?`).bind(alias.hostname).run();
  await recordReleased(env, alias.hostname);
  return { ok: true };
}


// --- Status: Cloudflare stage + live DNS diagnosis ---

function cfErrors(verification: string | null): string[] {
  try {
    const v = verification ? JSON.parse(verification) : {};
    return Array.isArray(v.errors) ? v.errors.filter((e: unknown) => typeof e === "string").slice(0, 3) : [];
  } catch {
    return [];
  }
}

function storedDiagnosis(row: DomainRow): Diagnosis | null {
  try {
    return row.diagnosis ? (JSON.parse(row.diagnosis) as Diagnosis) : null;
  } catch {
    return null;
  }
}

/** The guide for a row (steps for its provider). `offer`: www could be added (wwwOffer) */
export function guideFor(row: DomainRow, alias: AliasRow | null, extra: RecordRow[] = [], offer: string | null = null): Guide {
  return buildGuide({
    extra,
    hostname: row.hostname,
    zone: row.zone || row.hostname,
    provider: (row.provider as ProviderKey) || "other",
    txt: row.verified_at ? null : { name: txtName(row.hostname), value: txtValue(row.token) },
    apexTxt: alias && !alias.verified_at ? { name: txtName(alias.hostname), value: txtValue(row.token) } : null,
    // Only a production www address has a bare domain
    bare: envOf(row) === "production",
    www: !!offer || alias?.hostname === "www." + row.hostname,
    // Its record (and "delete what's at @") only when it's ours to point:
    // added for this address (not stopped, not connected elsewhere)
    bareInTable: !!alias && alias.primary_hostname === row.hostname,
  });
}

/** The other ticked names of the same domain whose records go in the same
 *  table as the website address (one place for every record, and one
 *  Connect with Cloudflare for all): the preview address of the same app,
 *  and "*", while they aren't working yet. Only for a production address
 *  that isn't live (once it is, the preview panel and "*" show their own). */
export interface Extras {
  records: RecordRow[];
  /** Email on this domain waits for its records (Connect with Cloudflare adds them too) */
  email?: boolean;
  /** The preview address is in this table */
  preview: string | null;
  /** "*" is in this table */
  wildcard: string | null;
}

/** Whether an app's preview address shows its records with the website's:
 *  only the name we pick. One the founder typed (setupDomain env "preview")
 *  can be in use, and the website's steps say to delete what is there; with
 *  the DNS here, its record is ours to make. */
export async function previewWithMain(db: D1Database, prod: DomainRow, pv: DomainRow): Promise<boolean> {
  const zone = prod.zone;
  if (!zone || pv.zone !== zone) return false;
  if (pv.hostname !== "preview." + zone && (prod.hostname === zone || pv.hostname !== previewOf(prod.hostname, zone))) return false;
  const owner = await zoneOwner(db, zone).catch(() => null);
  return owner?.companyId !== prod.company_id;
}

export async function extrasFor(db: D1Database, row: DomainRow): Promise<Extras> {
  const none: Extras = { records: [], preview: null, wildcard: null };
  if (envOf(row) !== "production" || !row.zone || isActiveDomain(row)) return none;
  const p = PROVIDERS[(row.provider as ProviderKey) || "other"] || PROVIDERS.other;
  const out: Extras = { records: [], preview: null, wildcard: null };
  const pv = await getAppDomain(db, row.company_id, row.app_name, "preview");
  if (pv && !isActiveDomain(pv) && (await previewWithMain(db, row, pv))) {
    out.preview = pv.hostname;
    out.records.push({ type: "CNAME", name: nameField(pv.hostname, row.zone, p), value: targetValue(p), fqdn: pv.hostname });
    if (!pv.verified_at) out.records.push({ type: "TXT", name: nameField(txtName(pv.hostname), row.zone, p), value: txtValue(pv.token), fqdn: txtName(pv.hostname) });
  }
  const mail = await getMailDomain(db, row.company_id, row.zone).catch(() => null);
  if (mail && mail.status === "pending") out.email = true;
  const w = await getWildcard(db, row.zone, row.company_id);
  if (w && !wildcardLive(w)) {
    out.wildcard = wildcardName(w.zone);
    out.records.push(...wildcardRecords(w, p.key));
  }
  return out;
}

/** The production address of the same app shows this preview address's records. */
async function inMainTable(db: D1Database, row: DomainRow): Promise<boolean> {
  if (envOf(row) !== "preview" || isActiveDomain(row)) return false;
  const prod = await getAppDomain(db, row.company_id, row.app_name, "production");
  return !!prod && !isActiveDomain(prod) && (await previewWithMain(db, prod, row));
}

/** Check DNS now (unless checked in the last 20 s, or `force`) and store the
 *  diagnosis, zone and provider on the row. A name behind Cloudflare's
 *  proxy is looked up further (throughProxy). */
export async function diagnoseRow(env: Env, row: DomainRow, alias: AliasRow | null, force = false): Promise<{ row: DomainRow; diagnosis: Diagnosis }> {
  const cached = storedDiagnosis(row);
  if (!force && cached && row.dns_checked_at && Date.now() - Date.parse(row.dns_checked_at) < DNS_CHECK_MIN_MS) {
    return { row, diagnosis: cached };
  }
  const snap = await dnsSnapshot({
    hostname: row.hostname,
    zone: row.zone,
    apexHostname: alias?.hostname || null,
    txt: row.verified_at ? null : { name: txtName(row.hostname), value: txtValue(row.token) },
    apexTxt: alias && !alias.verified_at ? { name: txtName(alias.hostname), value: txtValue(row.token) } : null,
  });
  // A zone that isn't found (yet) keeps the provider we knew; one that is the company's here is ours
  const zone = snap.zoneFound ? snap.zone : row.zone || snap.zone;
  const provider = await providerOf(env, row.company_id, zone, snap.zoneFound ? snap.provider : ((row.provider as ProviderKey) || "other"));
  const h = snap.host;
  const behind = behindProxy(h, snap, provider) ? await throughProxy(env, row) : null;
  // Not behind it, and not us either: it may still send visitors to the company
  const elsewhere = !behind && (h.cname || h.a.length || h.aaaa.length) && !reachesUs(h, snap.ours) && ![...h.a, ...h.aaaa].some(isPrivateIp);
  const redirect = behind ? behind.to : elsewhere ? await redirectsTo(env, row) : null;
  const proxied = behind?.proxied || null;
  const apexProxied = alias && behindProxy(snap.apex, snap, provider) ? (await throughProxy(env, alias)).proxied : null;
  const diagnosis = diagnose({
    hostname: row.hostname,
    snap,
    provider,
    cfStatus: row.verified_at ? row.status : null,
    sslStatus: row.ssl_status,
    cfErrors: cfErrors(row.verification),
    apexHostname: alias?.hostname || null,
    proxied,
    apexProxied,
    redirectsTo: redirect,
  });
  // The bare domain's own Cloudflare stage
  if (diagnosis.apex && alias) diagnosis.apex.ok = diagnosis.apex.ok && isLive(alias);
  // A move: which of step 1's records DNS shows
  const moving = [row, alias].filter((r): r is DomainRow | AliasRow => !!r && r.move === MOVE_WAITING);
  if (moving.length) {
    const recs = moving.flatMap((r) => {
      const v = storedVerification(r.verification);
      return moveRecords(r.hostname, v, onCloudflareDns(provider, v));
    });
    diagnosis.moveSeen = await seenRecords(recs);
    // Our ownership TXT comes first in step 1 while it's needed
    if (!row.verified_at) diagnosis.moveSeen[txtName(row.hostname)] = await hasTxt(txtName(row.hostname), txtValue(row.token));
    if (alias && !alias.verified_at) diagnosis.moveSeen[txtName(alias.hostname)] = await hasTxt(txtName(alias.hostname), txtValue(row.token));
  }
  const now = new Date().toISOString();
  await env.DB
    .prepare(`UPDATE custom_domain SET zone = ?, provider = ?, diagnosis = ?, dns_checked_at = ? WHERE hostname = ?`)
    .bind(zone, provider, JSON.stringify(diagnosis), now, row.hostname)
    .run();
  return { row: { ...row, zone, provider, diagnosis: JSON.stringify(diagnosis), dns_checked_at: now }, diagnosis };
}

export const STAGE_LABELS: Record<Stage, string> = {
  record: "Waiting for the record.",
  ssl: "Record found. Securing the connection (padlock), usually a few minutes.",
  live: "Live.",
};

/** The pill on the dashboard card: Live, Setting up (we're on it), Needs
 *  action (the founder has to add or fix a record). */
export type DomainBadge = "live" | "setting_up" | "action";

/** Everything the domain page shows for one app's domain. No secrets: the
 *  TXT token is meant to be published in DNS anyway. */
export interface DomainStatus {
  app: string;
  env: DomainEnv;
  hostname: string;
  zone: string;
  provider: { key: ProviderKey; name: string };
  live: boolean;
  stage: Stage;
  stageLabel: string;
  verified: boolean;
  status: string;
  sslStatus: string;
  setupMethod: string | null;
  guide: Guide;
  diagnosis: Diagnosis | null;
  /** The other one of www and the bare domain: the bare domain of a www
   *  address, www of a bare one. `possible`: this address has one; `added`:
   *  it is connected (redirects here); `note`: why it isn't, in one line */
  bare: { possible: boolean; hostname: string | null; added: boolean; live: boolean; ok: boolean; mode: string | null; note?: string | null };
  /** For the dashboard card: the status pill, and what's wrong in one line */
  badge: DomainBadge;
  problem: string | null;
  checkedAt: string | null;
  createdAt: string;
  /** When an unconnected domain will be released (after the warning email) */
  releaseAt: string | null;
  /** Other names whose records are in this table (production): the preview
   *  address, "*"; email: Connect with Cloudflare adds the email records too */
  extra?: { preview: string | null; wildcard: string | null; email?: boolean };
  /** This (preview) address's record is in the production address's table */
  inMain?: boolean;
  /** Move without downtime (domain-move.ts): step 1 (records) or 2 (switch) */
  move?: MoveView | null;
}

/** Status of a row: refresh from Cloudflare (rate limited in refreshDomain)
 *  and check DNS when something isn't live yet. null when the row is gone. */
export async function domainStatus(env: Env, row: DomainRow, opts: { refresh?: boolean; forceDns?: boolean } = {}): Promise<DomainStatus | null> {
  let r: DomainRow | null = row;
  if (opts.refresh) {
    r = (await refreshDomain(env, row, false)) as DomainRow | null;
    if (!r) return null;
    await maybeEmailLive(env, r);
  }
  let alias = await getAlias(env.DB, r.hostname);
  if (alias && opts.refresh) alias = await refreshAlias(env, alias, r);
  const live = isLive(r);
  let diagnosis: Diagnosis | null = storedDiagnosis(r);
  if (!live || (alias && !isLive(alias)) || !r.zone) {
    const d = await diagnoseRow(env, r, alias, !!opts.forceDns);
    r = d.row;
    diagnosis = d.diagnosis;
  } else if (r.provider !== "cloudflare") {
    // Live, so not checked: its zone moved here since keeps no old provider's steps (the bare domain's)
    const p = await providerOf(env, r.company_id, r.zone, (r.provider as ProviderKey) || "other");
    if (p !== r.provider) await saveZone(env.DB, r.hostname, r.zone, p);
    r = { ...r, provider: p };
  }
  // A move: switched once the record reaches us (looked at on every check,
  // so the page sees it within seconds), Cloudflare asked to check at once
  if (opts.refresh && (r.move === MOVE_WAITING || (r.move === MOVE_DONE && !r.active_at && r.status === "pending"))) {
    // Behind Cloudflare's proxy: the diagnosis just asked
    const reaches = r.move !== MOVE_WAITING ? undefined : diagnosis?.proxied ? diagnosis.proxied === "us" : (await reachesUsNow(env, r)) === true;
    const moved = (await advanceMove(env, r, { reaches, seen: diagnosis?.moveSeen })) as DomainRow;
    if (moved.move !== r.move || moved.status !== r.status || moved.ssl_status !== r.ssl_status) {
      r = { ...moved, diagnosis: r.diagnosis, dns_checked_at: r.dns_checked_at };
      await maybeEmailLive(env, r);
    }
  }
  const s = statusOf(r, alias, diagnosis, await extrasFor(env.DB, r), await wwwOffer(env.DB, r));
  s.inMain = await inMainTable(env.DB, r);
  if (s.bare.possible && !s.bare.added && s.bare.hostname) s.bare.note = await bareNote(env.DB, r, s.bare.hostname);
  return s;
}

/** Why an address has no bare domain (or www) next to it, when that's not
 *  by choice: it's connected somewhere else. null: it can simply be added. */
async function bareNote(db: D1Database, row: DomainRow, bare: string): Promise<string | null> {
  const other = await getAliasByHostname(db, bare);
  if ((other && other.primary_hostname !== row.hostname) || (await getRow(db, bare))) {
    return `${bare} is connected to another website on OpenPolsia, so only ${row.hostname} is used.`;
  }
  return null;
}

/** Every domain of a company as stored (no Cloudflare or DNS calls), for
 *  the first render of the domain page. */
export async function storedDomainStatuses(db: D1Database, companyId: string): Promise<DomainStatus[]> {
  // (not the ones an app added for its users: app-user-domains.ts)
  const { results } = await db.prepare(`SELECT * FROM custom_domain WHERE company_id = ? AND added_by IS NULL ORDER BY created_at`).bind(companyId).all<DomainRow>();
  const out: DomainStatus[] = [];
  for (const row of results || []) {
    const s = statusOf(row, await getAlias(db, row.hostname), storedDiagnosis(row), await extrasFor(db, row), await wwwOffer(db, row));
    s.inMain = await inMainTable(db, row);
    out.push(s);
  }
  return out;
}

/** What the dashboard card shows of a domain (one line: hostname, pill,
 *  Configure). Same fields as in DomainStatus. */
export interface DomainSummary {
  app: string;
  env: DomainEnv;
  hostname: string;
  live: boolean;
  badge: DomainBadge;
  problem: string | null;
}

export function domainSummary(s: DomainStatus): DomainSummary {
  return { app: s.app, env: s.env, hostname: s.hostname, live: s.live, badge: s.badge, problem: s.problem };
}

/** The company's domains for the dashboard cards, as stored. */
export async function storedDomainSummaries(db: D1Database, companyId: string): Promise<DomainSummary[]> {
  return (await storedDomainStatuses(db, companyId)).map(domainSummary);
}

/** The status line of a move (domain-move.ts). */
export const MOVE_LABELS = {
  records: "Step 1 of 2: add the records below. Your site stays up meanwhile.",
  switch: "Ready. Step 2: change the record now.",
};

function statusOf(r: DomainRow, alias: AliasRow | null, diagnosis: Diagnosis | null, extras?: Extras, offer: string | null = null): DomainStatus {
  // The same rule as the redirect (app-address.ts): the card and the
  // openpolsia.app address agree on whether this is the app's address
  const live = isActiveDomain(r);
  const sendsTo = (!live && diagnosis?.redirectsTo) || null;
  const move = live || sendsTo ? null : moveView(r, alias, diagnosis?.moveSeen);
  const stage: Stage = live ? "live" : !move && r.verified_at && (r.status === "active" || diagnosis?.recordOk) ? "ssl" : "record";
  const guide = guideFor(r, alias, extras?.records || [], offer);
  if (move) {
    // Not proven yet: our ownership TXT is the first record of step 1 (its
    // Cloudflare hostname, and so the other records, come after it)
    const seen = diagnosis?.moveSeen || null;
    const own = guide.table.filter((x) => x.type === "TXT" && !!x.fqdn && x.fqdn.startsWith("_openpolsia."));
    move.records.unshift(...own.map((x) => ({ ...x, note: undefined, seen: seen && x.fqdn! in seen ? !!seen[x.fqdn!] : null })));
    if (own.length) move.step = "records";
  }
  const bare = bareOf(r) || alias?.hostname || offer;
  // A move's address still points elsewhere on purpose: no problem line for that
  const problem = live || move ? null : problemLine(diagnosis);
  // Its record couldn't be read just now (our side): nothing to ask for
  const checking = !move && diagnosis?.proxied === "unknown";
  const badge: DomainBadge = live || sendsTo
    ? "live"
    : move
      ? move.step === "records" && move.records.length > 0 && move.records.every((x) => x.seen) ? "setting_up" : "action"
      : checking || stage === "ssl" || (!problem && (r.setup_method === "cloudflare" || r.setup_method === "wildcard"))
        ? "setting_up"
        : "action";
  return {
    move,
    badge,
    problem,
    app: r.app_name,
    env: envOf(r),
    hostname: r.hostname,
    zone: r.zone || r.hostname,
    provider: { key: guide.provider.key, name: guide.provider.name },
    live,
    stage,
    stageLabel: sendsTo ? `Sends visitors to ${sendsTo}: that works.` : move ? MOVE_LABELS[move.step] : checking ? "Checking the record. Nothing to do." : STAGE_LABELS[stage],
    verified: !!r.verified_at,
    status: r.verified_at ? r.status || "pending" : "unverified",
    sslStatus: r.ssl_status || "initializing",
    setupMethod: r.setup_method || null,
    guide,
    diagnosis: live && (!alias || isLive(alias)) ? null : diagnosis,
    bare: {
      possible: !!bare,
      hostname: bare,
      added: !!alias,
      live: !!alias && isLive(alias),
      ok: !!alias && isLive(alias),
      mode: guide.apex?.mode || null,
    },
    checkedAt: r.dns_checked_at || null,
    createdAt: r.created_at,
    releaseAt: r.expiry_warned_at && !r.active_at && !sendsTo && (!diagnosis?.proxied || diagnosis.proxied === "unclear") ? new Date(Date.parse(r.expiry_warned_at) + RELEASE_GRACE_MS).toISOString() : null,
    extra: extras && (extras.preview || extras.wildcard || extras.email) ? { preview: extras.preview, wildcard: extras.wildcard, email: !!extras.email } : undefined,
  };
}

// --- Share link (read-only steps for whoever manages the domain) ---

function randomToken(bytes = 24): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

/** The row's share token (made on first use). */
export async function shareToken(db: D1Database, row: DomainRow): Promise<string> {
  if (row.share_token) return row.share_token;
  const t = randomToken(24);
  await db.prepare(`UPDATE custom_domain SET share_token = ? WHERE hostname = ? AND share_token IS NULL`).bind(t, row.hostname).run();
  const again = await getRow(db, row.hostname);
  return again?.share_token || t;
}

export async function rowByShareToken(db: D1Database, token: string): Promise<DomainRow | null> {
  if (!SHARE_TOKEN_RE.test(token)) return null;
  return db.prepare(`SELECT * FROM custom_domain WHERE share_token = ?`).bind(token).first<DomainRow>();
}

/** What the share page may show: the domain, the steps and the DNS checks.
 *  Nothing about the company. */
export interface ShareView {
  hostname: string;
  live: boolean;
  stage: Stage;
  stageLabel: string;
  guide: Guide;
  text: string;
  checks: Diagnosis["checks"];
  bare: Diagnosis["apex"];
  /** Move without downtime: records first, then the switch */
  move?: MoveView | null;
}

export async function shareView(env: Env, row: DomainRow, checkDns: boolean): Promise<ShareView> {
  const alias = await getAlias(env.DB, row.hostname);
  let diagnosis = storedDiagnosis(row);
  let r = row;
  if (checkDns && !isLive(row)) {
    const d = await diagnoseRow(env, row, alias);
    r = d.row;
    diagnosis = d.diagnosis;
  }
  const s = statusOf(r, alias, diagnosis);
  return {
    hostname: s.hostname,
    live: s.live,
    stage: s.stage,
    stageLabel: s.stageLabel,
    guide: s.guide,
    text: s.move ? moveText(s.hostname, s.move, s.guide.labels, s.guide.proxy) : guideText(s.guide),
    // A move's address points elsewhere on purpose until step 2
    checks: s.live || s.move ? [] : diagnosis?.checks || [],
    move: s.move || null,
    bare: diagnosis?.apex || null,
  };
}

// --- The AI's checkDomain tool ---

/** Where founders write to us (account.ts, ads-const.ts). */
const SUPPORT_EMAIL = "support@firmkit.ai";
/** A domain bought here that isn't live this long after we connected it:
 *  ours to look into, not the founder's. */
export const BOUGHT_SETTLE_MS = 48 * 3600_000;

/** What a domain bought here that isn't live yet is doing, for the AI and
 *  the founder: we set it up; after BOUGHT_SETTLE_MS it is ours to fix. */
export function boughtSettling(hostname: string, connectedAt: string, wasLive = false, now = Date.now()): string {
  const by = new Date(Date.parse(connectedAt) + BOUGHT_SETTLE_MS);
  if (wasLive) {
    const ending = endingOf(getDomain(hostname) || hostname);
    const why = ending
      ? `The registry can stop a domain when it asked the holder something and got no answer. ${ending.after || "Look for an email about it."}`
      : "If Cloudflare emailed the registrant a link to confirm their address (it may, after the purchase) and it wasn't clicked, the domain is suspended: that link brings it back.";
    return `${hostname} was live and stopped. ${why} Otherwise email ${SUPPORT_EMAIL} with the domain's name.`;
  }
  return now > by.getTime()
    ? `${hostname} isn't live yet, ${Math.round(BOUGHT_SETTLE_MS / 3600_000)} hours after we set it up. That's on our side, not the founder's: email ${SUPPORT_EMAIL} with the domain's name.`
    : `We set up ${hostname} (bought here: we manage its DNS) and its secure connection (the padlock) is being made. That usually takes minutes, sometimes a few hours. Nothing to do. If it isn't live by ${by.toUTCString().slice(5, 22)} UTC, email ${SUPPORT_EMAIL} with the domain's name.`;
}

/** The company's registration of the row's domain when we made its
 *  records: the domain and its www, bought and connected here
 *  (domain-sales.ts connectBought), with when it was connected; else null.
 *  Other addresses on a bought domain (preview., another app's): see
 *  domain-own-dns.ts. */
export async function boughtHere(db: D1Database, companyId: string, row: { hostname: string; zone?: string | null }): Promise<{ domain: string; at: string } | null> {
  const zone = (row.zone || "").toLowerCase();
  const h = row.hostname.toLowerCase();
  if (!zone || (h !== zone && h !== "www." + zone)) return null;
  return db
    .prepare(`SELECT domain, connected_at AS at FROM domain_registration WHERE company_id = ? AND domain = ? AND state = 'registered' AND connected_at IS NOT NULL LIMIT 1`)
    .bind(companyId, zone)
    .first<{ domain: string; at: string }>()
    .catch(() => null);
}

/** SQL: custom_domain d's domain was bought here less than ?1 ago (registered
 *  since that ISO time): platform emails don't name it yet (NEW_DOMAIN_QUIET_MS). */
const FRESHLY_BOUGHT_SQL = `EXISTS (SELECT 1 FROM domain_registration g WHERE g.company_id = d.company_id AND g.domain = d.zone AND g.state = 'registered' AND g.registered_at > ?1)`;

/** The other one of www and the bare domain, for the AI: under the name of what it is. */
export function otherAddress<T>(s: Pick<DomainStatus, "bare" | "zone">, view: T): { bareDomain?: T; wwwAddress?: T } {
  return !s.bare.possible ? {} : s.bare.hostname === "www." + s.zone ? { wwwAddress: view } : { bareDomain: view };
}

/** Same diagnosis as the dashboard, for the AI (uses the stored Cloudflare
 *  status and checks DNS now). */
export async function checkDomainForAi(db: D1Database, companyId: string, app?: string | null, env?: string | null, platform?: Env) {
  const appName = cleanAppName(app ?? MAIN_APP);
  if (!appName) return { error: `app "${String(app).slice(0, 80)}" isn't an app's name (listApps). A domain to buy or check goes in name.` };
  const domainEnv = cleanEnv(env);
  if (!domainEnv) return { error: "env is production or preview." };
  const row = await getAppDomain(db, companyId, appName, domainEnv);
  const subdomains = await subdomainsNote(db, companyId);
  if (!row) {
    return {
      connected: false,
      app: appName,
      env: domainEnv,
      subdomains,
      note: "No own domain is connected for this app. setupDomain connects one; the founder then adds the records it gives at their domain provider (none when the domain's DNS is here).",
    };
  }
  const alias = await getAlias(db, row.hostname);
  const { row: r, diagnosis } = await diagnoseRow(platform || ({ DB: db } as Env), row, alias, true);
  const s = statusOf(r, alias, diagnosis);
  const bought = await boughtHere(db, companyId, row);
  // Its other addresses (each serves the app too; checkDomain shows the main one)
  const { results: more } = await db
    .prepare(`SELECT hostname, verified_at, cf_id, status, ssl_status, updated_at, app_name, env FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = ? AND hostname != ? AND added_by IS NULL ORDER BY created_at`)
    .bind(companyId, appName, domainEnv, row.hostname)
    .all<DomainRow>();
  const otherAddresses = (more || []).length ? (more || []).map((m) => `${m.hostname} (${isActiveDomain(m) ? "live" : "not live yet: domainSteps " + m.hostname})`) : undefined;
  const liveLine = `${s.hostname} is live. It is the app's main address: give https://${s.hostname} in every link; the openpolsia.app address redirects there${otherAddresses ? "; its other addresses serve the same app" : ""}.`;
  if (bought) {
    // Its zone is ours (connectBought wrote the records): never DNS steps for the founder
    const settling = (h: string, wasLive: boolean) => boughtSettling(h, bought.at, wasLive);
    return {
      connected: true,
      app: s.app,
      env: s.env,
      hostname: s.hostname,
      boughtHere: true,
      stage: s.stage,
      status: s.live ? "live" : s.stageLabel,
      summary: s.live ? liveLine : settling(s.hostname, !!r.active_at),
      ...otherAddress(s, { hostname: s.bare.hostname, added: s.bare.added, live: s.bare.live, ...(s.bare.live ? {} : !s.bare.added ? { note: s.bare.note || undefined } : { note: settling(s.bare.hostname || s.hostname, !!alias?.active_at) }) }),
      ...(otherAddresses ? { otherAddresses } : {}),
      subdomains,
      note: "Bought here: we manage its DNS. Never ask the founder to change DNS records for it.",
    };
  }
  // Its DNS is here (bought or moved here): no step at a provider
  const preview = !s.live && platform ? await previewHere(platform, r) : null;
  if (preview) {
    return {
      connected: true,
      app: s.app,
      env: s.env,
      hostname: s.hostname,
      dnsHere: true,
      stage: s.stage,
      status: preview.status,
      summary: preview.steps,
      ...(otherAddresses ? { otherAddresses } : {}),
      subdomains,
      note: "The domain's DNS is here: never send the founder to a provider for it.",
    };
  }
  const here = !s.live && platform ? await liveHere(platform, r, guideText(s.guide)) : null;
  // Its zone is ours (moved or granted here), live or not: never a provider
  const ours = !here && (await zoneOwner(db, s.zone).catch(() => null))?.companyId === companyId;
  return {
    connected: true,
    app: s.app,
    env: s.env,
    hostname: s.hostname,
    provider: s.provider.name,
    stage: s.stage,
    status: s.live ? "live" : here?.status || s.stageLabel,
    summary: s.live ? liveLine : here?.status ? here.steps : diagnosis.summary,
    diagnosis: s.live || here?.status ? undefined : diagnosisText(diagnosis),
    ...otherAddress(s, { hostname: s.bare.hostname, added: s.bare.added, live: s.bare.live, howTo: s.guide.apex?.text }),
    steps: s.live ? undefined : here ? here.steps : guideText(s.guide),
    releaseAt: s.releaseAt || undefined,
    ...(otherAddresses ? { otherAddresses } : {}),
    subdomains,
    note: here
      ? "Explain in plain words. The domain's DNS is here: the records go in with setupDomain addRecord, never at a provider; domainSteps gives the same steps."
      : ours
      ? "Explain in plain words. The domain's DNS is here: its records go in here (we make most; one the steps ask for, you add with setupDomain addRecord), never at a provider; domainSteps says what is left and why."
      : "Explain in plain words. The founder fixes DNS at their provider; domainSteps gives the same steps, a Connect with Cloudflare link when the domain is at Cloudflare, and (share) a link with the steps for whoever manages the domain.",
  };
}

/** Which of the company's domains have a working "*" (the AI's assignDomain
 *  works there) and which don't (the founder ticks "*" once). */
async function subdomainsNote(db: D1Database, companyId: string): Promise<string | undefined> {
  const w = await companyWildcards(db, companyId);
  const live = w.filter(wildcardLive).map((x) => x.zone);
  const pending = w.filter((x) => !wildcardLive(x)).map((x) => x.zone);
  const { results } = await db.prepare(`SELECT DISTINCT zone FROM custom_domain WHERE company_id = ? AND zone IS NOT NULL`).bind(companyId).all<{ zone: string }>();
  const without = (results || []).map((r) => r.zone).filter((z) => !w.some((x) => x.zone === z));
  const out: string[] = [];
  if (live.length) out.push(`"*" works on ${live.join(", ")}: setupDomain address puts an app on a subdomain there; without asking only the live version of a new app the founder approved, then tell the founder.`);
  if (pending.length) out.push(`"*" is ticked on ${pending.join(", ")} but its record isn't working yet (the domain page shows it).`);
  if (without.length) out.push(`No "*" on ${without.join(", ")}: for subdomains there, turn it on with setupDomain (wildcard true, www and bare false) once.`);
  return out.length ? out.join(" ") : undefined;
}

// --- Emails to the founder ---

async function founderOf(db: D1Database, companyId: string) {
  return db
    .prepare(`SELECT u.email AS email, u.name AS user_name, c.name AS company_name, c.slug AS company_slug FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(companyId)
    .first<{ email: string; user_name: string | null; company_name: string; company_slug: string }>();
}

/** Send an email once: the column is claimed first (so two checks at the
 *  same time don't both send), and set back to NULL when the email isn't
 *  sent (daily cap, no address, Resend failed), so the column always means
 *  "really sent" and the next check tries again. */
async function emailOnce(
  env: Env,
  row: DomainRow,
  column: "live_emailed_at" | "stuck_emailed_at" | "expiry_warned_at",
  subject: string,
  /** slug: the company's, for its domain page (dashboardUrl) */
  body: (name: string, company: string, slug: string) => string,
  share: string
): Promise<boolean> {
  const at = new Date().toISOString();
  const claimed = await env.DB.prepare(`UPDATE custom_domain SET ${column} = ? WHERE hostname = ? AND ${column} IS NULL RETURNING hostname`)
    .bind(at, row.hostname)
    .first();
  if (!claimed) return false;
  let sent = false;
  try {
    sent = await emailFounder(env, row.company_id, subject, body, `domain-${column}-${row.hostname}-${row.created_at}`, (slug) => ({
      links: [
        { url: dashboardUrl(env, row, slug), button: "Your domain page" },
        { url: share, words: "Steps to send to whoever manages your domain" }
      ]
    }));
  } finally {
    if (!sent) {
      await env.DB.prepare(`UPDATE custom_domain SET ${column} = NULL WHERE hostname = ? AND ${column} = ?`).bind(row.hostname, at).run();
    }
  }
  return sent;
}

/** One platform email to the company's founder (counts against the daily cap). */
async function emailFounder(env: Env, companyId: string, subject: string, body: (name: string, company: string, slug: string) => string, key: string, look?: Look | ((slug: string) => Look)): Promise<boolean> {
  const f = await founderOf(env.DB, companyId);
  if (!f?.email) console.log("domain email skipped: no address");
  // (an address nothing reaches, e.g. an eval account's: no slot of the daily cap)
  else if (undeliverable(f.email)) console.log("domain email skipped: undeliverable address");
  else if (!(await reserveDailyCap(env.DB, "domain_email"))) console.log("domain email skipped: daily cap");
  else {
    const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
    return !!(await sendPlatformEmail(env.RESEND_API_KEY, { to: f.email, subject, text: body(first, f.company_name, f.company_slug), look: typeof look === "function" ? look(f.company_slug) : look, brand: await companyBrand(env.DB, companyId) }, key));
  }
  return false;
}

/** The domain page of the row's app (steps, live checks, Connect with
 *  Cloudflare), under the company's slug (read with the founder, founderOf). */
function dashboardUrl(env: Env, row: DomainRow, slug: string): string {
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  return base + companyPath({ slug: slug || row.company_id }, `domain?app=${encodeURIComponent(row.app_name)}`);
}

/** An address under the company's own live "*" (shop.example.com, its
 *  preview too), however it was connected: the AI puts apps there by itself
 *  and says so in the chat, so it gets no "is live" email of its own (20
 *  apps would be 20 emails). The zone itself and www.<zone> keep theirs;
 *  another company's "*", or one that isn't live, changes nothing. */
export async function underOwnLiveWildcard(db: D1Database, row: Pick<DomainRow, "hostname" | "company_id">): Promise<boolean> {
  const host = row.hostname.toLowerCase();
  return (await companyWildcards(db, row.company_id)).some((w) => wildcardLive(w) && host.endsWith("." + w.zone) && host !== "www." + w.zone);
}

/** A www address that went live before its bare domain (same company, still
 *  pending) waits this long at most for the bare domain's email, which then
 *  names both; after that the cron's last passes inside LIVE_EMAIL_WINDOW_MS
 *  send it alone. */
const WWW_WAITS_MS = LIVE_EMAIL_WINDOW_MS - 3600_000;

/** Could get its "is live" email now: live, not told yet, live for less than
 *  LIVE_EMAIL_WINDOW_MS, and not bought here less than a day ago (it would go
 *  to Spam: NEW_DOMAIN_QUIET_MS; the cron, justLive, sends it later). */
async function liveEmailDue(env: Env, row: DomainRow): Promise<boolean> {
  if (!isLive(row) || !row.active_at || row.live_emailed_at) return false;
  if (Date.now() - Date.parse(row.active_at) > LIVE_EMAIL_WINDOW_MS) return false;
  if (row.zone) {
    const fresh = await env.DB.prepare(`SELECT 1 AS x FROM custom_domain d WHERE d.hostname = ?2 AND ${FRESHLY_BOUGHT_SQL}`)
      .bind(new Date(Date.now() - NEW_DOMAIN_QUIET_MS).toISOString(), row.hostname)
      .first()
      .catch(() => null);
    if (fresh) return false;
  }
  return true;
}

/** Told without an email of its own (no live email is tried again for it). */
async function markLiveEmailed(db: D1Database, hostname: string): Promise<void> {
  await db.prepare(`UPDATE custom_domain SET live_emailed_at = ? WHERE hostname = ? AND live_emailed_at IS NULL`).bind(new Date().toISOString(), hostname).run();
}

/** The live app's pages, offered to search engines on this domain now
 *  (promote didn't while the domain wasn't live: apps.ts ownDomainLive). */
async function offerToSearchEngines(env: Env, row: DomainRow): Promise<void> {
  if (envOf(row) === "preview" || !env.COMPANY_DO) return;
  try {
    const stub = companyDo(env, row.company_id) as unknown as { appDomainLive(app: string): Promise<number> };
    await stub.appDomainLive(row.app_name || MAIN_APP);
  } catch (e) {
    console.log("indexnow on live domain failed", String(e).slice(0, 120));
  }
}

/** The addresses one due row is told under, the main one first: a domain
 *  with its live www.<domain> of the same company (any app), or
 *  www.<domain> with its bare domain once that is due too. null: nothing to
 *  send now (www.<domain> waits for its pending bare domain, or is marked
 *  because the bare domain's email went already). */
async function liveEntry(env: Env, row: DomainRow): Promise<DomainRow[] | null> {
  const host = row.hostname.toLowerCase();
  if (host.startsWith("www.")) {
    const bare = await getRow(env.DB, host.slice(4));
    if (bare && bare.company_id === row.company_id) {
      if (bare.live_emailed_at) {
        await offerToSearchEngines(env, row);
        await markLiveEmailed(env.DB, row.hostname);
        return null;
      }
      if (isLive(bare)) {
        if (await liveEmailDue(env, bare)) return [bare, row];
      } else if (Date.now() - Date.parse(row.active_at!) < WWW_WAITS_MS) return null;
    }
    return [row];
  }
  const www = await getRow(env.DB, "www." + host);
  return www && www.company_id === row.company_id && isLive(www) ? [row, www] : [row];
}

/** How an address is named in an email that lists several. */
function appLabel(row: DomainRow): string {
  const app = row.app_name || MAIN_APP;
  const name = app === MAIN_APP ? "the website" : `the ${app} app`;
  return envOf(row) === "preview" ? `${name}'s preview` : name;
}

/** The "is live" email for a company's entries (each: liveEntry's addresses). */
function liveEmail(entries: DomainRow[][]): { subject: string; look?: Look; body: (name: string, company: string) => string } {
  if (entries.length === 1) {
    const [main, ...more] = entries[0];
    const preview = envOf(main) === "preview";
    // An extra address next to the app's main one: the openpolsia.app address
    // keeps sending visitors to the main one.
    const extra = !preview && !entries[0].some((r) => r.is_primary === 1);
    return {
      subject: `${main.hostname} is live`,
      look: { links: entries[0].map((r, i) => ({ url: `https://${r.hostname}`, ...(i ? { show: r.hostname } : { button: `Open ${r.hostname}` }) })) },
      body: (name, company) =>
        [
          `Hi ${name},`,
          "",
          preview ? `Your preview address for ${company} works now:` : extra ? `Good news: ${company} works on another address of yours now:` : `Good news: ${company} is now live on your own domain:`,
          ...entries[0].map((r) => `https://${r.hostname}`),
          "",
          preview
            ? "It always shows the latest preview version, before you put it live. The secret preview link on openpolsia.app now opens this address too."
            : extra
            ? `It works next to ${appLabel(main)}'s main address, which stays the one your openpolsia.app address sends visitors to.`
            : `${more.length ? "Both work. Share either one" : "Share that address"} from now on. Your openpolsia.app address now sends visitors there, so old links keep working.`,
          "",
          "OpenPolsia",
        ].join("\n"),
    };
  }
  const rows = entries.flat();
  const production = rows.some((r) => envOf(r) !== "preview");
  const preview = rows.some((r) => envOf(r) === "preview");
  return {
    subject: `${entries.length} domains are live`,
    look: { links: rows.map((r) => ({ url: `https://${r.hostname}`, show: r.hostname })) },
    body: (name, company) =>
      [
        `Hi ${name},`,
        "",
        `Good news: these addresses for ${company} work now:`,
        "",
        ...rows.map((r) => `https://${r.hostname}: ${appLabel(r)}`),
        "",
        ...(production ? ["Share them from now on. Your openpolsia.app addresses now send visitors there, so old links keep working."] : []),
        ...(preview ? ["A preview address always shows the latest preview version, before you put it live."] : []),
        "",
        "OpenPolsia",
      ].join("\n"),
  };
}

/** "Your domain is live" (once, for domains that went live recently; none
 *  under the company's live "*": underOwnLiveWildcard). A domain and its
 *  www go in one email (liveEntry); a company's rows given together (the
 *  cron's pass, a move) go in one email that lists them all. */
export async function emailLive(env: Env, rows: DomainRow[]): Promise<void> {
  const entries = new Map<string, DomainRow[]>();
  const seen = (h: string) => [...entries.values()].some((e) => e.some((r) => r.hostname === h));
  for (const row of rows) {
    if (seen(row.hostname) || !(await liveEmailDue(env, row))) continue;
    const entry = await liveEntry(env, row);
    if (entry && !seen(entry[0].hostname)) entries.set(entry[0].hostname, entry);
  }
  const byCompany = new Map<string, DomainRow[][]>();
  for (const entry of entries.values()) {
    const kept: DomainRow[] = [];
    for (const r of entry) {
      if (r.live_emailed_at) {
        kept.push(r); // its own email went already: named again with its domain
        continue;
      }
      await offerToSearchEngines(env, r);
      // Under the company's live "*": no email, but marked, so the cron doesn't try again
      if (await underOwnLiveWildcard(env.DB, r).catch(() => false)) await markLiveEmailed(env.DB, r.hostname);
      else kept.push(r);
    }
    if (!kept.some((r) => !r.live_emailed_at)) continue;
    const company = kept[0].company_id;
    byCompany.set(company, [...(byCompany.get(company) || []), kept]);
  }
  for (const [company, list] of byCompany) {
    await emailLiveOnce(env, company, list).catch((e) => console.log("live email failed", String(e).slice(0, 120)));
  }
}

/** One live email (liveEmail) for a company's entries. Each address is
 *  claimed first (live_emailed_at, as emailOnce does): an entry whose first
 *  new address another check claimed is left out, so nothing is sent twice;
 *  all claims go back when the email isn't sent, and the cron tries again. */
async function emailLiveOnce(env: Env, companyId: string, entries: DomainRow[][]): Promise<boolean> {
  const at = new Date().toISOString();
  const claim = async (r: DomainRow) =>
    !!(await env.DB.prepare(`UPDATE custom_domain SET live_emailed_at = ? WHERE hostname = ? AND live_emailed_at IS NULL RETURNING hostname`).bind(at, r.hostname).first());
  const claimed: string[] = [];
  const kept: DomainRow[][] = [];
  let sent = false;
  try {
    for (const entry of entries) {
      const fresh = entry.filter((r) => !r.live_emailed_at);
      if (!(await claim(fresh[0]))) continue;
      claimed.push(fresh[0].hostname);
      for (const r of fresh.slice(1)) if (await claim(r)) claimed.push(r.hostname);
      kept.push(entry);
    }
    if (!kept.length) return false;
    const { subject, body, look } = liveEmail(kept);
    // One entry: the key it always had (a retry of the same email is one email)
    const first = kept[0][0];
    const key =
      kept.length === 1
        ? `domain-live_emailed_at-${first.hostname}-${first.created_at}`
        : `domain-live-${companyId}-${await shortHash(kept.flat().map((r) => r.hostname).sort().join(","))}`;
    sent = await emailFounder(env, companyId, subject, body, key, look);
  } finally {
    if (!sent) {
      for (const h of claimed) await env.DB.prepare(`UPDATE custom_domain SET live_emailed_at = NULL WHERE hostname = ? AND live_emailed_at = ?`).bind(h, at).run();
    }
  }
  return sent;
}

async function shortHash(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The live email for one row (a founder's own check, the dashboard): sent
 *  at once, its www folded in (emailLive). */
export async function maybeEmailLive(env: Env, row: DomainRow): Promise<void> {
  await emailLive(env, [row]).catch((e) => console.log("live email failed", String(e).slice(0, 120)));
}

async function shareUrl(env: Env, row: DomainRow): Promise<string> {
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  return `${base}/domain-steps/${await shareToken(env.DB, row)}`;
}

// --- The check every 15 minutes ---

/** Pending domains: refresh, diagnose, email (live / stuck / warning) and,
 *  only after a sent warning and a grace period, release. Also cleans up
 *  bare domains whose www domain is gone. (Expired Cloudflare sign-ins:
 *  cleanupOAuthStates in domain-cloudflare.ts.) */
export async function checkPendingDomains(env: Env): Promise<void> {
  const now = Date.now();

  // Bare domains (or www) left without the address they go to (removed, released, company deleted)
  const { results: orphans } = await env.DB.prepare(
    `SELECT a.* FROM domain_alias a LEFT JOIN custom_domain d ON d.hostname = a.primary_hostname WHERE d.hostname IS NULL LIMIT 20`
  ).all<AliasRow>();
  for (const a of orphans) await releaseAlias(env, a, true).catch((e) => console.log("orphan bare domain release failed", String(e).slice(0, 120)));

  // Just went live (noticed by someone else's refresh, or below): the email,
  // one per company for this pass (emailLive). Not those still waiting for
  // their domain to be a day old, nor a www waiting for its bare domain.
  const { results: justLive } = await env.DB.prepare(
    `SELECT * FROM custom_domain d WHERE active_at > ?2 AND live_emailed_at IS NULL AND d.added_by IS NULL AND NOT ${FRESHLY_BOUGHT_SQL}
     AND NOT (d.hostname LIKE 'www.%' AND d.active_at > ?3 AND EXISTS (SELECT 1 FROM custom_domain b WHERE b.hostname = substr(d.hostname, 5)
       AND b.company_id = d.company_id AND b.live_emailed_at IS NULL AND NOT (b.status = 'active' AND b.ssl_status = 'active')))
     ORDER BY active_at LIMIT 100`
  )
    .bind(new Date(now - NEW_DOMAIN_QUIET_MS).toISOString(), new Date(now - LIVE_EMAIL_WINDOW_MS).toISOString(), new Date(now - WWW_WAITS_MS).toISOString())
    .all<DomainRow>();
  const live: DomainRow[] = [...justLive];
  const emailTheLive = () => emailLive(env, live).catch((e) => console.log("live emails failed", String(e).slice(0, 120)));

  if (!cfConfigured(env)) return emailTheLive();

  // Never live yet (every company's: an own domain needs no plan; an app's
  // users' own are checked by app-user-domains.ts, without emails)
  const { results } = await env.DB.prepare(
    `SELECT d.* FROM custom_domain d
     JOIN "company" c ON c.id = d.company_id
     WHERE d.active_at IS NULL AND d.added_by IS NULL
     ORDER BY COALESCE(d.dns_checked_at, '') ASC LIMIT 20`
  ).all<DomainRow>();
  for (const row of results) {
    try {
      const went = await checkOne(env, row, now);
      if (went) live.push(went);
    } catch (e) {
      console.log("domain check failed", String(e).slice(0, 120));
    }
  }
  await emailTheLive();

  // "*" not working yet: checked again (and dropped after 14 days)
  await checkPendingWildcards(env, now).catch((e) => console.log("wildcard checks failed", String(e).slice(0, 120)));

  // Live domains are read again at Cloudflare (each about hourly): one
  // that stopped working is no longer redirected to (app-address.ts)
  await recheckLiveDomains(env, now).catch((e) => console.log("live domain recheck failed", String(e).slice(0, 120)));
  await recheckLiveAliases(env, now).catch((e) => console.log("live bare domain recheck failed", String(e).slice(0, 120)));

  // Bare domains that never went live within 7 days of being added (the
  // founder never pointed them): stop (the page then offers "Use it too")
  const { results: stale } = await env.DB.prepare(`SELECT * FROM domain_alias WHERE active_at IS NULL AND created_at < ? ORDER BY updated_at LIMIT 20`)
    .bind(new Date(now - BARE_GIVE_UP_MS).toISOString())
    .all<AliasRow>();
  for (const a of stale) {
    if (await notToDrop(env, a).catch(() => true)) continue;
    await releaseAlias(env, a, true).catch((e) => console.log("stale bare domain release failed", String(e).slice(0, 120)));
  }

  // Bare domains that aren't live yet (as for www above). Each check
  // moves updated_at: the queue turns.
  const { results: aliases } = await env.DB.prepare(
    `SELECT a.* FROM domain_alias a
     JOIN custom_domain d ON d.hostname = a.primary_hostname
     JOIN "company" c ON c.id = a.company_id
     WHERE a.active_at IS NULL
     ORDER BY a.updated_at ASC LIMIT 10`
  ).all<AliasRow>();
  for (const a of aliases) {
    const primary = await getRow(env.DB, a.primary_hostname);
    if (primary) await refreshAlias(env, a, primary, true).catch(() => null);
  }
}

/** A bare domain never live in time that isn't dropped: its record in our own
 *  zone points to us (ours to finish), or it is behind Cloudflare's proxy
 *  and it reaches us. When we can't tell: while Cloudflare has it active,
 *  else twice the usual time (its hostname is made and checked meanwhile). */
async function notToDrop(env: Env, row: AliasRow): Promise<boolean> {
  const own = await ownRecord(env, row);
  if (own && own.toUs !== false) return true;
  if ((await dnsReach(row.hostname)) !== "proxy") return false;
  const { proxied } = await throughProxy(env, row);
  return proxied === "unclear" ? cfActive(row) || Date.now() - Date.parse(row.created_at) < 2 * BARE_GIVE_UP_MS : !!proxied;
}

/** Live domains are read again at Cloudflare once older than this. A row's
 *  updated_at is the last time Cloudflare was read for it (a failed read
 *  leaves it), and an "active" row older than ACTIVE_TRUSTED_MS in
 *  app-address.ts is no longer redirected to, so these must keep up. */
export const LIVE_RECHECK_MS = 60 * 60_000;
/** Domains read per 15-minute run: 200 an hour, so about 1,200 live
 *  domains within ACTIVE_TRUSTED_MS (6 hours). */
const LIVE_RECHECK_BATCH = 50;
/** The founder hears about a domain that stopped serving only after a
 *  second failed check at least this long after the first. */
const LAPSE_EMAIL_AFTER_MS = 60 * 60_000;

/** The cron's look at domains that were live once (active_at): the
 *  hostname and its certificate as Cloudflare sees them now, each about
 *  hourly.
 *  - Still served (any status Cloudflare serves under, isServable, e.g.
 *    active_redeploying): fine; a lapse noted before is cleared. Whether
 *    the openpolsia.app address redirects there is isActiveDomain's
 *    (app-address.ts), from the status just saved.
 *  - Not served (a deleted record, a lapsed domain, a failed certificate):
 *    no longer redirected to (its status says so at once); the first check
 *    notes it (lapsed_at), and only a second failed check at least an hour
 *    later emails the founder, once. It keeps being checked, so it
 *    recovers without a visit to the dashboard.
 *  - Gone at Cloudflare (the row is deleted): the founder is told at once.
 *  - Cloudflare couldn't be read: nothing changes (the row ages, and after
 *    ACTIVE_TRUSTED_MS isn't redirected to). */
export async function recheckLiveDomains(env: Env, now = Date.now()): Promise<number> {
  if (!cfConfigured(env)) return 0;
  const { results } = await env.DB.prepare(
    `SELECT * FROM custom_domain WHERE active_at IS NOT NULL AND cf_id IS NOT NULL AND verified_at IS NOT NULL AND added_by IS NULL AND COALESCE(updated_at, '') < ?
     ORDER BY COALESCE(updated_at, '') ASC LIMIT ?`
  )
    .bind(new Date(now - LIVE_RECHECK_MS).toISOString(), LIVE_RECHECK_BATCH)
    .all<DomainRow>();
  let emailed = 0;
  const at = new Date(now).toISOString();
  for (const row of results) {
    try {
      const fresh = (await refreshDomain(env, row, true)) as DomainRow | null;
      // Cloudflare couldn't be read: refreshDomain hands the row back as it was
      if (fresh === row) continue;
      if (!fresh) {
        console.log("custom domain no longer live: gone at Cloudflare");
        if (await emailLapsed(env, row, null)) emailed++;
        continue;
      }
      // Its record in our own zone: a proxied one goes to DNS only
      await ownRecord(env, fresh).catch((e) => console.log("own record check failed", String(e).slice(0, 120)));
      if (isServable(fresh)) {
        if (fresh.lapsed_at || fresh.lapse_emailed_at) {
          await env.DB.prepare(`UPDATE custom_domain SET lapsed_at = NULL, lapse_emailed_at = NULL WHERE hostname = ?`).bind(fresh.hostname).run();
        }
        continue;
      }
      console.log(`custom domain not served: ${fresh.status}/${fresh.ssl_status}`);
      if (!fresh.lapsed_at) {
        await env.DB.prepare(`UPDATE custom_domain SET lapsed_at = ? WHERE hostname = ? AND lapsed_at IS NULL`).bind(at, fresh.hostname).run();
        await alertIfMovedLapse(env, fresh.hostname, `${fresh.status}/${fresh.ssl_status}`);
        continue;
      }
      if (fresh.lapse_emailed_at || now - Date.parse(fresh.lapsed_at) < LAPSE_EMAIL_AFTER_MS) continue;
      // It sends visitors to another live address of the company: it works
      if (await redirectsTo(env, fresh)) continue;
      const claimed = await env.DB.prepare(`UPDATE custom_domain SET lapse_emailed_at = ? WHERE hostname = ? AND lapse_emailed_at IS NULL RETURNING hostname`)
        .bind(at, fresh.hostname)
        .first();
      if (!claimed) continue;
      if (await emailLapsed(env, fresh, fresh)) emailed++;
      else await env.DB.prepare(`UPDATE custom_domain SET lapse_emailed_at = NULL WHERE hostname = ? AND lapse_emailed_at = ?`).bind(fresh.hostname, at).run();
    } catch (e) {
      console.log("live domain recheck failed", String(e).slice(0, 120));
    }
  }
  return emailed;
}

/** Bare domains (and www of a bare address) that were live once (they
 *  redirect to their address), read again at Cloudflare about hourly like live domains: one that
 *  stopped being served is seen (the redirect stops, aliasRedirect), and
 *  one Cloudflare marked "moved" is asked to check again once it points to
 *  us (refreshAlias, movedBack). */
export async function recheckLiveAliases(env: Env, now = Date.now()): Promise<void> {
  if (!cfConfigured(env)) return;
  const { results } = await env.DB.prepare(
    `SELECT a.* FROM domain_alias a JOIN custom_domain d ON d.hostname = a.primary_hostname
     WHERE a.active_at IS NOT NULL AND a.cf_id IS NOT NULL AND COALESCE(a.updated_at, '') < ?
     ORDER BY COALESCE(a.updated_at, '') ASC LIMIT ?`
  )
    .bind(new Date(now - LIVE_RECHECK_MS).toISOString(), LIVE_RECHECK_BATCH)
    .all<AliasRow>();
  for (const a of results) {
    try {
      const primary = await getRow(env.DB, a.primary_hostname);
      if (!primary) continue;
      const fresh = await refreshAlias(env, a, primary, true);
      if (fresh) await ownRecord(env, fresh).catch((e) => console.log("own record check failed", String(e).slice(0, 120)));
      // Not served (as aliasRedirect sees it): pending while Cloudflare checks again still serves
      if (fresh && !isServable(fresh)) await alertIfMovedLapse(env, fresh.hostname, `${fresh.status}/${fresh.ssl_status}`);
    } catch (e) {
      console.log("live bare domain recheck failed", String(e).slice(0, 120));
    }
  }
}

/** "Your domain stopped working": the openpolsia.app address serves again.
 *  True when the email went out. */
async function emailLapsed(env: Env, row: DomainRow, fresh: DomainRow | null): Promise<boolean> {
  const f = await founderOf(env.DB, row.company_id).catch(() => null);
  if (!f?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "domain_email"))) return false;
  const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
  const preview = envOf(row) === "preview";
  const brand = await companyBrand(env.DB, row.company_id);
  return sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      brand,
      to: f.email,
      subject: `${row.hostname} stopped working`,
      text: [
        `Hi ${first},`,
        "",
        fresh
          ? `${row.hostname} no longer reaches ${f.company_name}'s ${preview ? "preview" : "website"}: its DNS record may have changed, or the domain may have expired.`
          : `${row.hostname} is no longer connected to ${f.company_name}.`,
        `Until it works again, visitors use the openpolsia.app address, which shows the ${preview ? "preview" : "website"} again instead of sending them to ${row.hostname}.`,
        `If you don't use ${row.hostname} for this anymore, delete its DNS record (the one pointing to fallback.openpolsia.com) at your domain provider, so nobody else can use it.`,
        "",
        ...(fresh ? ["The domain page shows what's needed:", dashboardUrl(env, fresh, f.company_slug)] : ["You can connect a domain again any time on your dashboard."]),
        "",
        "OpenPolsia",
      ].join("\n"),
      look: { links: fresh ? [{ url: dashboardUrl(env, fresh, f.company_slug), button: "Open the domain page" }] : [] },
    },
    `domain-lapsed-${row.hostname}-${row.lapsed_at || row.updated_at}`
  )
    .then((sent) => !!sent)
    .catch((e) => {
      console.log("lapsed domain email failed", String(e).slice(0, 120));
      return false;
    });
}

/** One pending domain moved forward; the row when it went live (its email:
 *  the pass's emailLive). */
async function checkOne(env: Env, row: DomainRow, now: number): Promise<DomainRow | undefined> {
  const fresh = (await refreshDomain(env, row, true)) as DomainRow | null;
  if (!fresh) return;
  if (isLive(fresh)) return fresh;
  const alias = await getAlias(env.DB, fresh.hostname);
  const { row: r0, diagnosis } = await diagnoseRow(env, fresh, alias, true);
  let r = r0;
  // A move: switched (its record reaches us), or step 1's records seen
  if ((r.move === MOVE_WAITING || (r.move === MOVE_DONE && !r.active_at && r.status === "pending"))) {
    const moved = await advanceMove(env, r, { reaches: r.move === MOVE_WAITING ? diagnosis.recordOk : undefined, seen: diagnosis.moveSeen });
    r = { ...r, ...moved, diagnosis: r.diagnosis, dns_checked_at: r.dns_checked_at } as DomainRow;
    if (isLive(r)) return r;
  }
  const age = now - Date.parse(r.created_at);
  // An earlier warning doesn't count anymore once the address works or is held:
  // one later check that sees it differently must warn again, not release at once
  const forgetWarning = async () => {
    if (r.expiry_warned_at) await env.DB.prepare(`UPDATE custom_domain SET expiry_warned_at = NULL WHERE hostname = ?`).bind(r.hostname).run();
  };
  // It sends visitors to another live address of the company: it works for
  // them, so nothing to write about, and nothing to gain from a release
  if (diagnosis.redirectsTo) {
    await forgetWarning();
    return;
  }
  // Behind Cloudflare's proxy and it reaches us, or we couldn't look: no
  // email says it doesn't work, and it is never released for that. Still
  // not live after a week: the admins look, once a week. The same for a record
  // in our own zone that leads to us without the proxy (we may have turned it
  // off just now, and the certificate is on its way): the founder can't do
  // anything. It gave no usable answer (unclear): only while Cloudflare has
  // it active. Else it doesn't work, whoever added it: no "one step left"
  // email, but the warning and the release as for any other.
  const unclear = diagnosis.proxied === "unclear";
  const held = unclear ? cfActive(r) : diagnosis.proxied || (age > STUCK_AFTER_MS && diagnosis.recordOk && (await ownRecord(env, r))?.toUs ? "us" : null);
  if (held) {
    await forgetWarning();
    if (age > WARN_AFTER_MS && Math.floor(age / DAY) % 7 === 0 && (await reserveDailyLimit(env.DB, `proxied-stuck:${r.hostname}`, 1))) {
      const at = `${storedVerification(r.verification).cf_status || r.status}/${r.ssl_status}`;
      await alertOwner(
        env,
        null,
        `${r.hostname} isn't live after 7 days${diagnosis.proxied ? ", behind Cloudflare's proxy" : ""}`,
        `<p>${escapeHtml(r.hostname)} (company ${escapeHtml(r.company_id)}): ${held === "us" ? "it reaches us" : "we can't tell whether it reaches us (no answer, or another Worker in its zone answers it)"}; its custom hostname is ${escapeHtml(at)}. The founder isn't emailed and it isn't released.</p>`
      );
    }
    return;
  }
  const why = diagnosisText(diagnosis);

  // The warning was sent 7 days ago and it's still not live: release, then
  // say so (the email is the last step: a failed email doesn't keep the domain)
  if (r.expiry_warned_at && now - Date.parse(r.expiry_warned_at) > RELEASE_GRACE_MS) {
    await releaseDomain(env, r, true); // its bare domain goes with it
    console.log("custom domain released: not live after warning");
    const f = await founderOf(env.DB, r.company_id).catch(() => null);
    if (f?.email && (await reserveDailyCap(env.DB, "domain_email"))) {
      const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
      const dash = dashboardUrl(env, r, f.company_slug);
      await sendPlatformEmail(
        env.RESEND_API_KEY,
        {
          brand: await companyBrand(env.DB, r.company_id),
          to: f.email,
          subject: `We removed ${r.hostname} from ${f.company_name}`,
          text: [
            `Hi ${first},`,
            "",
            `${r.hostname} never got connected, so we removed it from ${f.company_name}, as we said we would. Your website keeps working on its openpolsia.app address.`,
            `If you added a DNS record for it (pointing to fallback.openpolsia.com), delete it at your domain provider, so nobody else can use it.`,
            "",
            "You can connect the domain again any time on your dashboard:",
            dash,
            "",
            "OpenPolsia",
          ].join("\n"),
          look: { links: [{ url: dash, button: "Open the domain page" }] },
        },
        `domain-released-${r.hostname}-${r.created_at}`
      );
    }
    return;
  }

  // 7 days: warn first (this email also covers "stuck"). Not sent (cap,
  // failure): expiry_warned_at stays NULL, so nothing is released yet.
  if (age > WARN_AFTER_MS && !r.expiry_warned_at) {
    const share = await shareUrl(env, r);
    const releaseDate = new Date(now + RELEASE_GRACE_MS).toUTCString().slice(0, 16);
    const sent = await emailOnce(env, r, "expiry_warned_at", `${r.hostname} isn't connected yet`, (name, company, slug) =>
      [
        `Hi ${name},`,
        "",
        `${r.hostname} still doesn't reach ${company}'s website. If it isn't connected by ${releaseDate}, we'll remove it from your company (you can add it again later).`,
        "",
        "What we see right now:",
        why,
        "",
        `Your domain page: ${dashboardUrl(env, r, slug)}`,
        `Steps to send to whoever manages your domain: ${share}`,
        "",
        "OpenPolsia",
      ].join("\n"),
      share
    );
    if (sent) {
      await env.DB.prepare(`UPDATE custom_domain SET stuck_emailed_at = COALESCE(stuck_emailed_at, ?) WHERE hostname = ?`)
        .bind(new Date(now).toISOString(), r.hostname)
        .run();
    }
    return;
  }

  // 48 hours: what's wrong, once
  if (age > STUCK_AFTER_MS && !r.stuck_emailed_at && !unclear) {
    const share = await shareUrl(env, r);
    await emailOnce(env, r, "stuck_emailed_at", `${r.hostname}: one step left`, (name, company, slug) =>
      [
        `Hi ${name},`,
        "",
        `You connected ${r.hostname} to ${company} two days ago, but it doesn't reach the website yet.`,
        "",
        "What we see right now:",
        why,
        "",
        `Your domain page (with the steps for ${PROVIDERS[(r.provider as ProviderKey) || "other"]?.name || "your provider"}): ${dashboardUrl(env, r, slug)}`,
        `Steps to send to whoever manages your domain: ${share}`,
        "",
        "You can also ask the AI in the chat: \"why isn't my domain working?\"",
        "",
        "OpenPolsia",
      ].join("\n"),
      share
    );
  }
}
