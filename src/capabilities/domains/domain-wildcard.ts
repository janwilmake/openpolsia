// "*" on the domain page: one CNAME *.<zone> -> fallback.openpolsia.com at
// the founder's DNS. Once it is live (the zone proven for the company and
// the CNAME seen), the AI puts new apps on subdomains of the zone by itself
// (assignSubdomain, the AI's assignDomain tool), with no step for the
// founder: we create the Cloudflare for SaaS custom hostname through our
// own API (domains.ts, connectDomain) like for any other own domain.
//
// Cloudflare for SaaS: a wildcard custom hostname (`wildcard: true`) is for
// Enterprise plans only and needs TXT certificate validation. We don't use
// it: each subdomain gets its own custom hostname with HTTP validation,
// which works as soon as the name resolves to our fallback origin, and the
// founder's *.<zone> CNAME makes every subdomain do that.
//
// Ownership:
// - "*" only on a registrable domain (example.com, example.co.uk), never on
//   a public suffix (co.uk, github.io): the Public Suffix List (tldts).
// - Several companies may tick "*" on a zone; only one row is live. Proven
//   means: no other company had a hostname or a claim in the zone before
//   (proof "new", kept only while it is the only claim: a second claim
//   takes it back from a "new" claim that wasn't seen live yet, and then
//   only TXT or Cloudflare proves), or the TXT record _openpolsia.<zone>
//   with the row's token ("txt"), or Connect with Cloudflare's zone check
//   ("cloudflare"). A TXT or Cloudflare proof shows control of the zone's
//   DNS now, so the newest one wins: it removes every other company's claim
//   on the zone (a former owner's too, proven or not, whose record may still
//   look like it reaches us: a CNAME to us doesn't say whose it is) and
//   releases their addresses in the zone that weren't proven with a TXT
//   record (those their AI made with "*", and any connected with only the
//   CNAME, which "*"'s record may have made reach us; they get an email),
//   so no claim can lock the real owner out; it also covers every name in
//   the zone (needsOwnershipProof).
//   At most MAX_OPEN_CLAIMS claims per company that aren't live; an
//   unproven claim older than 14 days counts for nothing.
// - Only a row live now (proven, and its record seen at the last check)
//   keeps other companies out of the zone (wildcardOwner in domains.ts);
//   the cron reads live rows again about hourly, so a former owner's row
//   whose record is gone stops holding the zone. Any claim that counts
//   (live or not, proven or not) makes other companies prove each name in
//   the zone with the TXT record (needsOwnershipProof): the founder may add
//   the *.<zone> record before the claim is live, and then every name in
//   the zone reaches us.
// - "*.<zone>" goes into domain_history when "*" is ticked (contested,
//   last_company_id NULL, when another company had it there and its "*"
//   isn't live; not in a domain bought here, where the registration
//   decides) and for the company once it proved the zone or
//   its "*" is live: after "*" is removed or dropped, another company needs
//   the TXT proof for the zone and for every name in it
//   (needsOwnershipProof), so a CNAME the founder leaves behind can't be
//   used by someone else.
// - A subdomain that another company had before still needs its own TXT
//   proof, so the AI can't assign it.

import type { Env } from "../../platform/types";
import { getDomain } from "tldts";
import { isOpenPolsiaHost } from "../../platform/hosts";
import {
  COMPANY_EXISTS_SQL,
  NO_SUCH_COMPANY,
  FOUNDER_ROW,
  USED_BY_OTHER_SQL,
  WILDCARD_CLAIM_DAYS,
  boughtBy,
  cfConfigured,
  connectDomain,
  deleteCustomHostname,
  isNotFound,
  recordReleased,
  getDomainByHostname,
  getTargetDomain,
  needsOwnershipProof,
  newToken,
  normalizeHostname,
  releaseDomain,
  setPrimary,
  targetOf,
  txtName,
  txtValue,
  type CustomDomainRow,
} from "./domains";
import { cnamesToUs, findZone, hasTxt } from "./domain-dns";
import { catchallTarget } from "./host-routes";
import { providerOf } from "./domain-own-dns";
import { detectProvider, nameField, PROVIDERS, targetValue, type ProviderKey, type RecordRow } from "./domain-guide";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { sendPlatformEmail } from "../email/mail";
import { companyBrand } from "../../platform/brand";
import { ASSIGN_DAILY_LIMIT } from "../hosting/app-address";

const DAY = 86_400_000;
/** DNS is checked at most this often per row (the page polls every 30 s) */
const CHECK_MIN_MS = 20_000;
/** A live "*" is read again in DNS once its last check is this old (the cron) */
const LIVE_RECHECK_MS = 60 * 60_000;
/** "*" whose record was never seen this long after it was ticked: dropped */
export const WILDCARD_GIVE_UP_MS = WILDCARD_CLAIM_DAYS * DAY;

export interface WildcardRow {
  zone: string;
  company_id: string;
  token: string;
  verified_at: string | null;
  proof: string | null;
  dns_ok_at: string | null;
  seen_at: string | null;
  setup_method: string | null;
  checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export const wildcardName = (zone: string) => "*." + zone;

/** Proven for the company and its record seen at the last check: the AI may assign subdomains. */
export function wildcardLive(row: Pick<WildcardRow, "verified_at" | "dns_ok_at">): boolean {
  return !!row.verified_at && !!row.dns_ok_at;
}

export async function getWildcard(db: D1Database, zone: string, companyId: string): Promise<WildcardRow | null> {
  return db.prepare(`SELECT * FROM domain_wildcard WHERE zone = ? AND company_id = ?`).bind(zone.toLowerCase(), companyId).first<WildcardRow>();
}

export async function companyWildcards(db: D1Database, companyId: string): Promise<WildcardRow[]> {
  const { results } = await db.prepare(`SELECT * FROM domain_wildcard WHERE company_id = ? ORDER BY created_at`).bind(companyId).all<WildcardRow>();
  return results || [];
}

/** Another company's row on the zone that holds it now (proven, and its record seen at the last check). */
async function heldByOther(db: D1Database, zone: string, companyId: string): Promise<WildcardRow | null> {
  return db
    .prepare(`SELECT * FROM domain_wildcard WHERE zone = ? AND company_id != ? AND verified_at IS NOT NULL AND dns_ok_at IS NOT NULL ORDER BY verified_at LIMIT 1`)
    .bind(zone, companyId)
    .first<WildcardRow>();
}


/** The zone (example.com) of what the founder typed, when it is a
 *  registrable domain: never a public suffix (co.uk) or a private one
 *  (github.io), and not a zone below the registrable domain. */
export async function zoneOf(input: unknown): Promise<{ zone: string; provider: ProviderKey } | { error: string }> {
  const n = normalizeHostname(input);
  if ("error" in n) return n;
  const z = await findZone(n.hostname);
  // Never OpenPolsia's own zones (normalizeHostname refused the name
  // already; this holds whatever DNS says the zone is)
  if (isOpenPolsiaHost(z.zone)) return { error: `"*" works on a domain you own, like example.com (not on ${z.zone}).` };
  const registrable = getDomain(z.zone, { allowPrivateDomains: true });
  if (!registrable || registrable !== z.zone) return { error: `"*" works on a domain you own, like example.com (not on ${z.zone}).` };
  return { zone: z.zone, provider: detectProvider(z.nameservers) };
}

/** Another company has a hostname in this zone now, other than one its AI
 *  made under its own "*" (those go when this company proves the zone,
 *  markWildcardProven). */
async function usedByOther(db: D1Database, zone: string, companyId: string): Promise<boolean> {
  const like = "%." + zone;
  const row = await db
    .prepare(
      `SELECT 1 FROM custom_domain WHERE (hostname = ?1 OR hostname LIKE ?2) AND company_id != ?3 AND COALESCE(setup_method, '') != 'wildcard'
       UNION ALL SELECT 1 FROM domain_alias WHERE (hostname = ?1 OR hostname LIKE ?2) AND company_id != ?3 LIMIT 1`
    )
    .bind(zone, like, companyId)
    .first();
  return !!row;
}

/** Other companies' claims on the zone that count: proven ones, and
 *  unproven ones younger than WILDCARD_GIVE_UP_MS (older ones are about to
 *  be dropped and change nothing). */
const OTHER_CLAIMS_SQL = `SELECT 1 FROM domain_wildcard WHERE zone = ?1 AND company_id != ?3 AND (verified_at IS NOT NULL OR created_at > ?4)`;

/** Another company had a hostname (or "*") in this zone before, or claims "*" on it now: the TXT proof is needed. Bought here
 *  by someone else: always; by the same owner (boughtBy): their own companies don't count in what was before. */
async function zoneNeedsProof(db: D1Database, zone: string, companyId: string): Promise<boolean> {
  const bought = await boughtBy(db, zone, companyId);
  if (bought === "theirs") return true;
  const row = await db
    .prepare(
      `SELECT 1 FROM domain_history WHERE (hostname = ?1 OR hostname LIKE ?2) AND ${USED_BY_OTHER_SQL("?3", "?5")}
       UNION ALL ${OTHER_CLAIMS_SQL} LIMIT 1`
    )
    .bind(zone, "%." + zone, companyId, new Date(Date.now() - WILDCARD_GIVE_UP_MS).toISOString(), bought ? 1 : 0)
    .first();
  return !!row;
}

/** Another company claims "*" on the zone (a claim that counts). */
async function otherClaims(db: D1Database, zone: string, companyId: string): Promise<boolean> {
  return !!(await db.prepare(`${OTHER_CLAIMS_SQL} LIMIT 1`).bind(zone, null, companyId, new Date(Date.now() - WILDCARD_GIVE_UP_MS).toISOString()).first());
}

/** A second claim on the zone: a "new" proof holds only while a claim is
 *  the only one, so every "new" claim that wasn't seen live yet goes back
 *  to unproven (from now on only TXT or Cloudflare proves the zone). */
async function demoteNewClaims(db: D1Database, zone: string, exceptCompanyId: string) {
  await db
    .prepare(`UPDATE domain_wildcard SET verified_at = NULL, proof = NULL, dns_ok_at = NULL WHERE zone = ? AND company_id != ? AND proof = 'new' AND seen_at IS NULL`)
    .bind(zone, exceptCompanyId)
    .run();
}

/** A company may have at most this many "*" claims that aren't live. */
export const MAX_OPEN_CLAIMS = 5;
/** New "*" claims a company may make a day (paid: paidCeiling) */
export const WILDCARD_TICKS_PER_DAY = 10;

/** Tick "*" for a zone: the row (proven at once only when nobody else had
 *  or claims the zone; `proven`: Connect with Cloudflare's zone check), then
 *  a first DNS check. */
export async function addWildcard(
  env: Env,
  companyId: string,
  input: unknown,
  opts: { proven?: boolean } = {}
): Promise<{ ok: true; row: WildcardRow } | { ok: false; error: string; status: number }> {
  if (!cfConfigured(env)) return { ok: false, error: "Custom domains are not configured on this server.", status: 503 };
  const z = await zoneOf(input);
  if ("error" in z) return { ok: false, error: z.error, status: 400 };
  const zone = z.zone;
  // Held by another company now: this claim needs a TXT or Cloudflare
  // proof, which then takes the zone over (markWildcardProven)
  const held = await heldByOther(env.DB, zone, companyId);
  const own = await getWildcard(env.DB, zone, companyId);
  if (own) {
    if (opts.proven) await markWildcardProven(env, zone, companyId, "cloudflare");
    return { ok: true, row: await checkWildcard(env, (await getWildcard(env.DB, zone, companyId)) || own, true) };
  }
  if (!opts.proven && (await usedByOther(env.DB, zone, companyId))) return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM domain_wildcard WHERE company_id = ? AND (verified_at IS NULL OR seen_at IS NULL)`)
    .bind(companyId)
    .first<{ n: number }>();
  if ((open?.n || 0) >= MAX_OPEN_CLAIMS) return { ok: false, error: `Finish or remove one of your other "*" first (at most ${MAX_OPEN_CLAIMS} waiting at a time).`, status: 429 };
  // New claims a day (each one writes the history of a zone): Connect with
  // Cloudflare's proven ones don't count
  if (!opts.proven) {
    const paid = await isPaidCompany(env.DB, companyId);
    if (!(await reserveDailyLimit(env.DB, `wildcard_tick:${companyId}`, paidCeiling(WILDCARD_TICKS_PER_DAY, paid)))) {
      return { ok: false, error: `This company ticked "*" on ${paidCeiling(WILDCARD_TICKS_PER_DAY, paid)} domains today. Try again tomorrow (UTC).${paid ? "" : payLifts(null, false, true)}`, status: 429 };
    }
  }
  const now = new Date().toISOString();
  const proof = opts.proven ? "cloudflare" : held || (await zoneNeedsProof(env.DB, zone, companyId)) ? null : "new";
  try {
    const r = await env.DB.prepare(
      `INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6 WHERE ${COMPANY_EXISTS_SQL}`
    )
      .bind(zone, companyId, newToken(), proof ? now : null, proof, now)
      .run();
    if (!r.meta.changes) return { ok: false, error: NO_SUCH_COMPANY, status: 403 };
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "Another change is in progress. Please try again.", status: 409 };
    throw e;
  }
  // Another company connected a name in the zone while this was being
  // ticked (its own check ran before this row was there): this claim goes
  if (!opts.proven && (await usedByOther(env.DB, zone, companyId))) {
    await env.DB.prepare(`DELETE FROM domain_wildcard WHERE zone = ? AND company_id = ? AND created_at = ?`).bind(zone, companyId, now).run();
    return { ok: false, error: "That domain is already connected to another company.", status: 409 };
  }
  // Ticked: from now on another company proves every name in the zone,
  // also once this claim is gone (its record may be left at the DNS)
  // (Not in a domain bought here: there the registration decides, boughtBy)
  if ((await boughtBy(env.DB, zone, companyId)) === null) await recordWildcardTicked(env.DB, zone, companyId);
  // Bought by someone else meanwhile: no longer new
  if (proof === "new" && (await boughtBy(env.DB, zone, companyId)) === "theirs") {
    await env.DB.prepare(`UPDATE domain_wildcard SET verified_at = NULL, proof = NULL WHERE zone = ? AND company_id = ? AND proof = 'new'`).bind(zone, companyId).run();
  }
  // Now there are two claims: a "new" proof of another company no longer counts
  await demoteNewClaims(env.DB, zone, companyId);
  if (opts.proven) await markWildcardProven(env, zone, companyId, "cloudflare");
  return { ok: true, row: await checkWildcard(env, (await getWildcard(env.DB, zone, companyId))!, true) };
}

/** A name under the zone that nobody uses: answered by *.<zone> only.
 *  New each time, so no resolver has an old "no such name" cached. */
function probeName(zone: string): string {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return "op-" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("") + "." + zone;
}

/** "*.<zone>" in domain_history for a company that ticked "*". A claim
 *  proves nothing, so it never gives the history to this company when
 *  another company has it: then the row is contested (last_company_id
 *  NULL: every company proves each name in the zone), unless that company's
 *  "*" is live now (its record is what is at the DNS). A company that
 *  proves the zone, or whose "*" goes live, gets it (recordWildcardConnected). */
async function recordWildcardTicked(db: D1Database, zone: string, companyId: string) {
  await db
    .prepare(
      `INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(hostname) DO UPDATE SET last_company_id = NULL
       WHERE domain_history.last_company_id IS NOT excluded.last_company_id
         AND NOT EXISTS (SELECT 1 FROM domain_wildcard w WHERE w.zone = ?4 AND w.company_id = domain_history.last_company_id AND w.verified_at IS NOT NULL AND w.dns_ok_at IS NOT NULL)`
    )
    .bind(wildcardName(zone), companyId, new Date().toISOString(), zone)
    .run();
}

/** "*.<zone>" in domain_history for this company (it proved the zone, or
 *  its "*" is live): from now on another company needs the TXT proof for
 *  the zone and every name in it. */
async function recordWildcardConnected(db: D1Database, zone: string, companyId: string) {
  await db
    .prepare(
      `INSERT INTO domain_history (hostname, last_company_id, first_connected_at) VALUES (?, ?, ?)
       ON CONFLICT(hostname) DO UPDATE SET last_company_id = excluded.last_company_id`
    )
    .bind(wildcardName(zone), companyId, new Date().toISOString())
    .run();
}

/** The zone is proven for this company with a TXT record or Connect with
 *  Cloudflare: other companies' claims on it go, and so do their addresses
 *  in the zone that weren't proven with a TXT record: the ones their AI made
 *  with "*", and any connected with only the CNAME (verified when it was
 *  added: "*"'s record, this company's or a former one's, may be what made it
 *  reach us), at Cloudflare too; their founders get an email. */
export async function markWildcardProven(env: Env, zone: string, companyId: string, kind: "txt" | "cloudflare") {
  const db = env.DB;
  const now = new Date().toISOString();
  // Its claim may have moved with the domain while the proof was read
  // (domain-manage.ts): then this proves nothing for this company, and
  // nobody's claim or address goes
  const mine = `EXISTS (SELECT 1 FROM domain_wildcard mine WHERE mine.zone = ?1 AND mine.company_id = ?3)`;
  const proven = await db
    .prepare(`UPDATE domain_wildcard SET verified_at = COALESCE(verified_at, ?), proof = ?, updated_at = ? WHERE zone = ? AND company_id = ?`)
    .bind(now, kind, now, zone, companyId)
    .run();
  if ((proven.meta?.changes ?? 1) === 0) return;
  await recordWildcardConnected(db, zone, companyId);
  // Its own names under the zone that waited for their TXT proof (asked
  // while another company claimed "*" here): the zone's proof covers them
  // (the founder's own; an app's users' own prove theirs: app-user-domains.ts)
  const under = "%." + zone;
  await db.batch([
    db.prepare(`UPDATE custom_domain SET verified_at = ?1, updated_at = ?1 WHERE company_id = ?2 AND hostname LIKE ?3 AND verified_at IS NULL AND ${FOUNDER_ROW()}`).bind(now, companyId, under),
    db.prepare(`UPDATE domain_alias SET verified_at = ?1, updated_at = ?1 WHERE company_id = ?2 AND hostname LIKE ?3 AND verified_at IS NULL`).bind(now, companyId, under)
  ]);
  // The newest proof of control wins: every other company's claim goes
  await db.prepare(`DELETE FROM domain_wildcard WHERE zone = ?1 AND company_id != ?2 AND ${mine.replace("?3", "?2")}`).bind(zone, companyId).run();
  const { results: unproven } = await db
    .prepare(
      `SELECT * FROM custom_domain WHERE (hostname = ?1 OR hostname LIKE ?2) AND company_id != ?3
       AND (setup_method = 'wildcard' OR verified_at IS NULL OR verified_at = created_at) AND ${mine}`
    )
    .bind(zone, "%." + zone, companyId)
    .all<CustomDomainRow>();
  const byCompany = new Map<string, string[]>();
  for (const row of unproven || []) {
    await releaseDomain(env, row, true);
    byCompany.set(row.company_id, [...(byCompany.get(row.company_id) || []), row.hostname]);
  }
  // The bare or www twins they still have in the zone (those of an address
  // released above went with it), not proven with their own TXT
  const { results: aliases } = await db
    .prepare(
      `SELECT hostname, company_id, cf_id FROM domain_alias WHERE (hostname = ?1 OR hostname LIKE ?2) AND company_id != ?3
       AND (verified_at IS NULL OR verified_at = created_at) AND ${mine}`
    )
    .bind(zone, "%." + zone, companyId)
    .all<{ hostname: string; company_id: string; cf_id: string | null }>();
  for (const a of aliases || []) {
    if (a.cf_id) {
      const r = await deleteCustomHostname(env, a.cf_id);
      if (!r.ok && !isNotFound(r)) console.log("bare domain delete failed", r.httpStatus, "(row removed anyway)");
    }
    await db.prepare(`DELETE FROM domain_alias WHERE hostname = ?`).bind(a.hostname).run();
    await recordReleased(env, a.hostname);
    byCompany.set(a.company_id, [...(byCompany.get(a.company_id) || []), a.hostname]);
  }
  for (const [company, hosts] of byCompany) await emailReleased(env, company, zone, hosts).catch((e) => console.log("wildcard release email failed", String(e).slice(0, 120)));
}

function founderOf(db: D1Database, companyId: string) {
  return db
    .prepare(`SELECT u.email AS email, u.name AS user_name, c.name AS company_name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(companyId)
    .first<{ email: string; user_name: string | null; company_name: string }>();
}

/** "*" seen live for the first time (seen_at still empty): claimed in one
 *  step, so two checks at once send one email. The one email for "*": its
 *  addresses get none of their own (underOwnLiveWildcard in domain-setup.ts). */
async function noteFirstSeen(env: Env, zone: string, companyId: string, at: string) {
  const claimed = await env.DB.prepare(`UPDATE domain_wildcard SET seen_at = ? WHERE zone = ? AND company_id = ? AND seen_at IS NULL RETURNING zone`)
    .bind(at, zone, companyId)
    .first();
  if (claimed) await emailWildcardLive(env, companyId, zone).catch((e) => console.log("wildcard live email failed", String(e).slice(0, 120)));
}

/** "*.<zone> is live": new apps get an address there by themselves. */
async function emailWildcardLive(env: Env, companyId: string, zone: string) {
  const f = await founderOf(env.DB, companyId);
  if (!f?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "domain_email"))) return;
  const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      brand: await companyBrand(env.DB, companyId),
      to: f.email,
      subject: `${wildcardName(zone)} is live`,
      text: [
        `Hi ${first},`,
        "",
        `New apps of ${f.company_name} now get their own address on ${zone} by themselves, like shop.${zone}.`,
        "The AI tells you each address in the chat, so there's no email for each one.",
        "",
        "OpenPolsia",
      ].join("\n"),
    },
    `wildcard-live-${companyId}-${zone}`
  );
}

/** "We removed these addresses": the owner of the domain proved it. */
async function emailReleased(env: Env, companyId: string, zone: string, hostnames: string[]) {
  const f = await founderOf(env.DB, companyId);
  if (!f?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "domain_email"))) return;
  const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
  await sendPlatformEmail(
    env.RESEND_API_KEY,
    {
      brand: await companyBrand(env.DB, companyId),
      to: f.email,
      subject: `We removed ${hostnames.length === 1 ? hostnames[0] : `${hostnames.length} addresses on ${zone}`}`,
      text: [
        `Hi ${first},`,
        "",
        `The owner of ${zone} proved that the domain is theirs, so ${f.company_name} can't use these addresses anymore:`,
        ...hostnames.map((h) => `- ${h}`),
        "",
        "Your apps keep working on their openpolsia.app addresses.",
        "",
        "OpenPolsia",
      ].join("\n"),
    },
    `wildcard-released-${companyId}-${zone}-${hostnames.join(",")}`
  );
}

/** Check the TXT proof (until proven) and whether *.<zone> is a CNAME to
 *  us now. A "new" proof counts only while no other company claims the
 *  zone (else it goes back to unproven: only TXT or Cloudflare proves it
 *  then). Only one company's "*" is live on a zone: while another
 *  company's row holds it, this one isn't counted as seen; an unproven row
 *  is never counted as seen either. At most every 20 s unless `force`. */
export async function checkWildcard(env: Env, row: WildcardRow, force = false): Promise<WildcardRow> {
  const db = env.DB;
  if (!force && row.checked_at && Date.now() - Date.parse(row.checked_at) < CHECK_MIN_MS) return row;
  const now = new Date().toISOString();
  if (row.proof === "new" && !row.seen_at && (await otherClaims(db, row.zone, row.company_id))) {
    await db.prepare(`UPDATE domain_wildcard SET verified_at = NULL, proof = NULL WHERE zone = ? AND company_id = ?`).bind(row.zone, row.company_id).run();
    row = { ...row, verified_at: null, proof: null };
  }
  if (!row.verified_at && (await hasTxt(txtName(row.zone), txtValue(row.token)))) {
    await markWildcardProven(env, row.zone, row.company_id, "txt");
    row = (await getWildcard(db, row.zone, row.company_id)) || row;
  }
  const held = await heldByOther(db, row.zone, row.company_id);
  const dnsOk = row.verified_at && !held && (await cnamesToUs(probeName(row.zone))) ? now : null;
  if (dnsOk && !row.seen_at) await noteFirstSeen(env, row.zone, row.company_id, now);
  const seen = await db
    .prepare(`UPDATE domain_wildcard SET dns_ok_at = ?, seen_at = COALESCE(seen_at, ?), checked_at = ?, updated_at = ? WHERE zone = ? AND company_id = ?`)
    .bind(dnsOk, dnsOk, now, now, row.zone, row.company_id)
    .run();
  if (dnsOk && (seen.meta?.changes ?? 1) > 0) await recordWildcardConnected(db, row.zone, row.company_id);
  return { ...row, dns_ok_at: dnsOk, seen_at: row.seen_at || dnsOk, checked_at: now, updated_at: now };
}

/** Connect with Cloudflare made the record in the founder's proven zone. */
export async function markWildcardDone(env: Env, zone: string, companyId: string) {
  await markWildcardProven(env, zone, companyId, "cloudflare");
  const now = new Date().toISOString();
  await noteFirstSeen(env, zone, companyId, now);
  const done = await env.DB
    .prepare(`UPDATE domain_wildcard SET dns_ok_at = ?, seen_at = COALESCE(seen_at, ?), setup_method = 'cloudflare', checked_at = ?, updated_at = ? WHERE zone = ? AND company_id = ?`)
    .bind(now, now, now, now, zone, companyId)
    .run();
  if ((done.meta?.changes ?? 1) > 0) await recordWildcardConnected(env.DB, zone, companyId);
}

/** Stop using "*" (the founder, or the cleanup): its history stays, so the
 *  record left at the founder's DNS can't be used by another company. */
export async function removeWildcard(db: D1Database, companyId: string, zone: string): Promise<void> {
  await db.prepare(`DELETE FROM domain_wildcard WHERE zone = ? AND company_id = ?`).bind(zone, companyId).run();
  await db.prepare(`UPDATE domain_history SET last_released_at = ? WHERE hostname = ? AND last_company_id = ?`).bind(new Date().toISOString(), wildcardName(zone), companyId).run();
}

/** The records "*" needs at this provider: the CNAME, and the TXT proof while it's needed. */
export function wildcardRecords(row: Pick<WildcardRow, "zone" | "token" | "verified_at">, provider: ProviderKey): RecordRow[] {
  const p = PROVIDERS[provider] || PROVIDERS.other;
  const out: RecordRow[] = [{ type: "CNAME", name: "*", value: targetValue(p), fqdn: wildcardName(row.zone) }];
  if (!row.verified_at) {
    out.push({ type: "TXT", name: nameField(txtName(row.zone), row.zone, p), value: txtValue(row.token), fqdn: txtName(row.zone), note: "Needed once: we check that this domain is yours." });
  }
  return out;
}

/** What the domain page shows for "*". */
export interface WildcardStatus {
  zone: string;
  name: string;
  live: boolean;
  verified: boolean;
  pointing: boolean;
  provider: { key: ProviderKey; name: string };
  labels: { type: string; name: string; value: string };
  proxy: boolean;
  records: RecordRow[];
  checkedAt: string | null;
}

export async function wildcardStatus(env: Env, row: WildcardRow, opts: { refresh?: boolean; force?: boolean } = {}): Promise<WildcardStatus> {
  const r = opts.refresh && !wildcardLive(row) ? await checkWildcard(env, row, !!opts.force) : row;
  const provider = await providerOf(env, r.company_id, r.zone, detectProvider((await findZone(r.zone)).nameservers));
  const p = PROVIDERS[provider] || PROVIDERS.other;
  return {
    zone: r.zone,
    name: wildcardName(r.zone),
    live: wildcardLive(r),
    verified: !!r.verified_at,
    pointing: !!r.dns_ok_at,
    provider: { key: provider, name: p.name },
    labels: p.labels,
    proxy: provider === "cloudflare",
    records: wildcardRecords(r, provider),
    checkedAt: r.checked_at,
  };
}

/** The cron: "*" not live is checked again; one whose record was never
 *  seen within 14 days is dropped (a row seen once stays through a DNS
 *  hiccup). Nothing at Cloudflare to delete. */
export async function checkPendingWildcards(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare(`DELETE FROM domain_wildcard WHERE seen_at IS NULL AND created_at < ?`)
    .bind(new Date(now - WILDCARD_GIVE_UP_MS).toISOString())
    .run();
  const { results } = await env.DB.prepare(
    `SELECT * FROM domain_wildcard WHERE verified_at IS NULL OR dns_ok_at IS NULL ORDER BY COALESCE(checked_at, '') ASC LIMIT 20`
  ).all<WildcardRow>();
  // Live ones about hourly: a record that's gone stops holding the zone
  const { results: live } = await env.DB.prepare(
    `SELECT * FROM domain_wildcard WHERE verified_at IS NOT NULL AND dns_ok_at IS NOT NULL AND COALESCE(checked_at, '') < ? ORDER BY COALESCE(checked_at, '') ASC LIMIT 50`
  )
    .bind(new Date(now - LIVE_RECHECK_MS).toISOString())
    .all<WildcardRow>();
  for (const w of [...(results || []), ...(live || [])]) await checkWildcard(env, w, true).catch((e) => console.log("wildcard check failed", String(e).slice(0, 120)));
}

// --- The AI's assignDomain tool ---

/** main: the app environment's main address now (hostname itself, or the one
 *  it had). replaced: what `replace` did, for the founder. */
type Assign = { ok: true; hostname: string; app: string; env: "production" | "preview"; live: boolean; main: string; replaced?: string } | { ok: false; error: string };

/**
 * Put an app environment on a subdomain of a zone
 * with "*" (e.g. shop.example.com): the same connect as the domain page
 * (connectDomain: added next to the addresses the app has, never another
 * company's hostname), only when "*" is live for this company, the name is
 * a CNAME to us now (an own record at that name wins over "*"), and the
 * name needs no TXT proof. The app's main address stays (the new one is
 * main only when it has none); `replace` makes the new one main and
 * releases the one it had, also one the founder set up (the answer says how
 * it comes back). At most ASSIGN_DAILY_LIMIT a day per
 * company.
 */
export async function assignSubdomain(
  env: Env,
  companyId: string,
  app: string,
  domainEnv: "production" | "preview",
  input: unknown,
  opts: { replace?: boolean; dashboardUrl?: string } = {}
): Promise<Assign> {
  const page = opts.dashboardUrl ? ` (${opts.dashboardUrl})` : "";
  const n = normalizeHostname(input);
  if ("error" in n) return { ok: false, error: n.error };
  const hostname = n.hostname;
  const mine = await companyWildcards(env.DB, companyId);
  const w = mine.filter((x) => hostname.endsWith("." + x.zone)).sort((a, b) => b.zone.length - a.zone.length)[0];
  if (!w) {
    const z = await findZone(hostname);
    const own = await env.DB.prepare(`SELECT 1 FROM custom_domain WHERE company_id = ? AND (zone = ? OR hostname = ? OR hostname LIKE ?) AND added_by IS NULL LIMIT 1`)
      .bind(companyId, z.zone, z.zone, "%." + z.zone)
      .first();
    return {
      ok: false,
      error: own
        ? `${z.zone} has no "*" yet. Turn it on yourself: setupDomain with domain "${z.zone}", wildcard true, www and bare false (one time); after that you can put apps on subdomains of ${z.zone} yourself.`
        : `${hostname} isn't under one of the company's own domains with "*". Connect the domain and turn on "*" with setupDomain (wildcard true).`,
    };
  }
  const live = wildcardLive(w) ? w : await checkWildcard(env, w, true);
  if (!wildcardLive(live)) {
    return { ok: false, error: `*.${w.zone} isn't set up yet: ${live.verified_at ? "its record doesn't reach us yet" : "the ownership record (TXT) isn't there yet"}. The domain page${page} shows what's needed.` };
  }
  // Its main address: stays, unless replace
  const current = await getTargetDomain(env, companyId, { app, env: domainEnv });
  const replacing = !!opts.replace && !!current && current.hostname !== hostname;
  const taken = await getDomainByHostname(env, hostname);
  if (taken && taken.company_id !== companyId) return { ok: false, error: `${hostname} is in use by another company.` };
  if (!taken && (await needsOwnershipProof(env, hostname, companyId))) {
    return { ok: false, error: `${hostname} was used on OpenPolsia by someone else before, so the founder has to prove it with a TXT record: pick another name, or let the founder connect it on the domain page${page}.` };
  }
  if (!(await cnamesToUs(hostname))) {
    return { ok: false, error: `${hostname} has a DNS record of its own, so "*" doesn't reach it. Pick another name, or ask the founder to delete that record.` };
  }
  // The daily cap: one atomic check-and-count before the address is made,
  // given back when it isn't made
  const counts = !(taken && taken.company_id === companyId);
  const capKey = "assign_domain:" + companyId;
  const day = new Date().toISOString().slice(0, 10);
  const paid = counts && (await isPaidCompany(env.DB, companyId));
  if (counts && !(await reserveDailyLimit(env.DB, capKey, paidCeiling(ASSIGN_DAILY_LIMIT, paid)))) {
    return { ok: false, error: `That's ${paidCeiling(ASSIGN_DAILY_LIMIT, paid)} new addresses today, the most a day. Try again tomorrow, or let the founder connect it on the domain page${page}.${paid ? "" : payLifts(null, false, true)}` };
  }
  const giveBack = () => env.DB.prepare(`UPDATE daily_cap SET n = n - 1 WHERE day = ? AND kind = ? AND n > 0`).bind(day, capKey).run();
  const r = await connectDomain(env, companyId, hostname, { app, env: domainEnv }, { primary: replacing }).catch(async (e) => {
    if (counts) await giveBack();
    throw e;
  });
  if (!r.ok) {
    if (counts) await giveBack();
    return { ok: false, error: r.error };
  }
  const provider = await providerOf(env, companyId, w.zone, detectProvider((await findZone(w.zone)).nameservers));
  await env.DB.prepare(`UPDATE custom_domain SET zone = ?, provider = ?, setup_method = 'wildcard' WHERE hostname = ? AND company_id = ?`)
    .bind(w.zone, provider, hostname, companyId)
    .run();
  const row = r.row;
  // The old one goes last: when the new one isn't made, the app keeps it
  const replaced = replacing ? await releaseReplaced(env, current!, row, w.zone) : undefined;
  const main = (await getTargetDomain(env, companyId, { app, env: domainEnv }))?.hostname || hostname;
  return { ok: true, hostname, app, env: domainEnv, live: !!row && row.status === "active" && row.ssl_status === "active", main, ...(replaced ? { replaced } : {}) };
}

/** assignDomain's replace: the main address the app had goes, with the bare
 *  domain (or www) that sent its visitors on to it. What happened, what
 *  their visitors see and how to put it back, in words. */
async function releaseReplaced(env: Env, old: CustomDomainRow, now: CustomDomainRow | null, zone: string): Promise<string> {
  const host = old.hostname;
  const { results } = await env.DB.prepare(`SELECT hostname FROM domain_alias WHERE primary_hostname = ?`).bind(host).all<{ hostname: string }>();
  const twin = (results || []).map((a) => a.hostname);
  // Read again: DNS and Cloudflare took a while, and it may have moved
  const row = await getDomainByHostname(env, host);
  if (!row) return `${host} was removed meanwhile.`;
  const [was, is] = [targetOf(old), targetOf(row)];
  if (row.company_id !== old.company_id || is.app !== was.app || is.env !== was.env) return `${host} moved meanwhile: it stays where it is now.`;
  if (!now?.cf_id) {
    await setPrimary(env.DB, row);
    return `Nothing: ${host} stays the main address, the new one isn't made yet. Try again in a few minutes.`;
  }
  const r = await releaseDomain(env, row, false);
  if (!r.ok) return `${host} still serves the app too: it couldn't be removed (${r.error}). setupDomain remove ${host} takes it away.`;
  const all = await catchallTarget(env.DB, host).catch(() => null);
  // www and the bare domain: only the one it had
  const only = twin.length ? "" : host === zone ? ", www: false" : host === "www." + zone ? ", bare: false" : "";
  const back = `setupDomain {app: "${old.app_name || "site"}", domain: "${host}"${old.env === "preview" ? ', env: "preview"' : only}, primary: true}`;
  return `It replaced ${[host, ...twin].join(" and ")}: visitors there now ${all ? `get ${all.app}, the catch-all's app` : "get an error page, no redirect"}. The new address can take a few minutes before it works. ${back} puts ${host} back as the main address.`;
}
