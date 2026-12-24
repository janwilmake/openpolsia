// Email on the founder's own domains (hello@example.com), sending and
// receiving through Resend. Only while the owner passes the gate
// (pricing.ts): up to MAIL_DOMAINS_PER_COMPANY email domains per company (3; the var of the same name changes it), one
// company per domain. The company sends from any address on a verified one
// (resolveFrom in mail.ts); one domain is the default, and its local_part
// (hello by default) is the address used when no other is asked for.
// Inbound routing on them (inbox, forward, an app, drop): mail-routes.ts.
//
// 1. Set up (domain page, mail-domain-routes.ts, setupMailDomain): the
//    founder picks the domain itself (example.com; www. is dropped, other
//    subdomains are refused) and the default part before the @ (hello by
//    default). The row is claimed in D1 first (the domain is its key, and
//    the INSERT itself checks the plan and the per-company cap), then the
//    domain is created at Resend; it becomes the company's default when it
//    has none, unless it is only the domain of another of its apps
//    (MAY_BE_DEFAULT_SQL: grokmake.com for the app on www.grokmake.com; the
//    founder's makeDefault can still pick it). Without a default the company
//    sends from its shared address; the website put on a domain with email
//    later makes that one the default (domains.ts promoteSiteMailDomain). What an earlier
//    set-up left of that name in our own Resend account is deleted before the
//    new one is made, never adopted (it may still be verified with an earlier
//    owner's DKIM; a new one has new keys, so new DNS records). A verified one
//    that no set-up of ours made stays: the set-up is refused and the owner
//    gets an alert (clearAtResend). A delete at Resend that fails is queued
//    (mail_domain_orphan) and tried again by the cron until Resend confirms,
//    so nothing lingers at Resend without a row. Another company's claim that never got
//    verified can be taken over by a company that proves the domain: its
//    website runs on it, or Connect with Cloudflare shows the zone is theirs
//    (the old claim is deleted at Resend). Receiving is asked for only when the
//    domain has no MX records at all: a domain with its own mail (Google
//    Workspace, ...) keeps it, and replies reach the AI through Reply-To
//    (<slug>@openpolsia.app, or <slug>@firmkit.cloud for a Firmkit company,
//    see mailIdentity in mail.ts).
// 2. The records Resend asks for (DKIM, the SPF records of the send
//    subdomain, and the MX at the domain when receiving) are added with
//    Connect with Cloudflare (purpose "mail", domain-cloudflare.ts; never over
//    an existing record, never the domain's own MX or SPF) or by hand from
//    the list on the domain page (the provider's own field names).
// 3. Every 15 minutes (checkMailDomains) a pending domain is checked at
//    Resend and verification is started again. Verified: the founder gets
//    an email, and the AI can send from the new address (by default when
//    it is the default domain). Not verified within
//    72 hours: deleted at Resend (an unverified domain uses a slot of the
//    Resend plan too), marked failed, and the founder gets an email.
// 4. The owner lost the gate (KEEPS_SQL: no saved card with auto-recharge
//    or a monthly top-up; a paused monthly top-up counts as none): the company's email domains are paused, as phone is
//    (mailDomainGate, every 15 minutes). The AI sends from its brand's address (<slug>@openpolsia.app
//    or <slug>@firmkit.cloud; verifiedMailDomains in mail.ts), mail to the
//    domain still arrives, and the founder gets one email saying until when.
//    Back within 15 minutes once the owner passes again. Still paused after
//    GATE_GRACE_DAYS (14, pricing.ts; phone's too): the daily sweep
//    (sweepMailDomains) deletes every one of its domains at Resend and here,
//    with its routing rules (removeMailDomain), and the founder gets an
//    email per domain, naming the MX record to remove (mail to the domain
//    bounces while it points to Resend). A deleted company's: at once.
//    Removing the default domain, or its failing, makes another the default
//    (and so does a domain getting verified while there is none)
//    (promoteDefaultMailDomain: the website's first; never one that is only
//    another app's); else there is none.
// 5. Resend's domain limit (RESEND_DOMAIN_LIMIT, the plan's: Pro 10,
//    Scale 1000, +100 per domains add-on) is counted here before Resend is
//    asked (resendDomainUse: every company domain at Resend, the deletes
//    still queued, and the brands' own five: openpolsia.com, openpolsia.app,
//    firmkit.ai, firmkit.cc (the former one) and firmkit.cloud, PLATFORM_RESEND_DOMAINS). At 80% the
//    owner gets an alert; at the limit the founder sees "temporarily unavailable" and the owner an alert too
//    (owner-alert.ts), as when Resend itself refuses. Unverified domains
//    hold a slot too: a founder has at most one waiting for its records at
//    a time (all their companies together; WAITING_SQL).
// The Resend account must hold nothing but these and the brands' own
// domains: a verified one made there by hand stops a founder's set-up of
// that name (clearAtResend).
// Inbound mail on these domains: inbound-mail.ts (Resend webhook).

import { requireDpa } from "../../platform/subprocessors";
import { escapeHtml, type Env } from "../../platform/types";
import { AUTO_CHARGE_READY_SQL, CARD_GATE, GATE_GRACE_DAYS } from "../../platform/pricing";
import { COVERED_SQL, payersReady } from "../payments/payer-of";
import { boughtBy, normalizeHostname } from "../domains/domains";
import { findZone, mxHosts } from "../domains/domain-dns";
import { detectProvider, nameField, PROVIDERS, type ProviderKey } from "../domains/domain-guide";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { checkLocalPart, isSharedMailDomain, mailIdentity, mailPausedAt, sendPlatformEmail, undeliverable, verifiedMailDomain } from "./mail";
import { ALL_BRANDS, brandMail, companyBrand } from "../../platform/brand";
import { companyAddress } from "../../platform/hosts";
import { alertOwner } from "../../platform/owner-alert";
import { companyRegion } from "../../platform/company-region";
import { RESEND_EU_REGION, euTwinsOn, resendRegionFor } from "./eu-mail";

const RESEND = "https://api.resend.com";
const HOUR = 3600_000;
/** Give up on a domain that isn't verified this long after it was added */
export const VERIFY_WINDOW_MS = 72 * HOUR;
/** Resend's domains in all when RESEND_DOMAIN_LIMIT isn't set (the Pro plan) */
export const RESEND_DOMAIN_LIMIT_DEFAULT = 10;
/** Domains of the platform itself in the same Resend account: each
 *  brand's noreply@ domain and company mail domain (brand.ts brandMail:
 *  openpolsia.com, openpolsia.app, firmkit.ai, firmkit.cc, firmkit.cloud) */
export const PLATFORM_RESEND_DOMAINS = new Set(ALL_BRANDS.flatMap((b) => [b.mailDomain, brandMail(b).companyMailDomain, ...b.formerSiteDomains])).size;
/** The owner is warned from this share of the limit */
export const RESEND_DOMAIN_WARN_SHARE = 0.8;
/** Own email domains per company when MAIL_DOMAINS_PER_COMPANY isn't set */
export const MAIL_DOMAINS_PER_COMPANY = 3;
export const DEFAULT_LOCAL_PART = "hello";
/** createMailDomain per company and UTC day */
export const MAIL_DOMAIN_SETUPS_PER_DAY = 10;
export const UNAVAILABLE = "Email on your own domain is temporarily unavailable, we've been notified.";

export type MailDomainStatus = "pending" | "verified" | "failed";

/** One DNS record Resend asks for, as we store and show it. */
export interface MailRecord {
  /** Resend's word for what it is: DKIM, SPF, Receiving */
  purpose: string;
  type: string;
  /** The full name, e.g. resend._domainkey.example.com */
  fqdn: string;
  value: string;
  priority?: number;
  /** Resend's status for this record (not_started, pending, verified, failed, ...) */
  status: string;
}

export interface MailDomainRow {
  company_id: string;
  domain: string;
  resend_domain_id: string | null;
  local_part: string;
  /** 1: the company's default sending domain */
  is_default: number;
  status: MailDomainStatus;
  receiving: number;
  records: string | null;
  created_at: string;
  /** When it was last verified: again after a failure or a pause (an email
   *  test counts only from then, mail-test.ts) */
  verified_at: string | null;
  last_checked_at: string | null;
  /** Mail to an address without a rule (mail-routes.ts) */
  catch_all: string;
  catch_all_forward: string | null;
  /** With catch_all app: its name (migration 0182) */
  catch_all_app: string | null;
  /** When we wrote its DMARC policy, once (mail-dns.ts) */
  dmarc_set_at?: string | null;
  /** The DMARC value meant while the old host's is gone and ours not in yet (mail-dns.ts) */
  dmarc_pending?: string | null;
  /** When we cleaned its SPF, once (mail-dns.ts) */
  spf_set_at?: string | null;
  /** The daily mail record check's cursor (mail-dns.ts) */
  mail_dns_checked_at?: string | null;
}

/** Own email domains a company may have (MAIL_DOMAINS_PER_COMPANY). */
export function mailDomainCap(env: { MAIL_DOMAINS_PER_COMPANY?: string }): number {
  const n = Math.floor(Number(env.MAIL_DOMAINS_PER_COMPANY));
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : MAIL_DOMAINS_PER_COMPANY;
}

/** Domains the Resend plan allows in all (RESEND_DOMAIN_LIMIT). */
export function resendDomainLimit(env: { RESEND_DOMAIN_LIMIT?: string }): number {
  const n = Math.floor(Number(env.RESEND_DOMAIN_LIMIT));
  return Number.isFinite(n) && n >= 1 ? n : RESEND_DOMAIN_LIMIT_DEFAULT;
}

// --- Input ---

/** The default part before the @ of a domain (hello when not given), with
 *  the same rules as any address the company sends from (checkLocalPart). */
export function cleanLocalPart(input: unknown): { localPart: string } | { error: string } {
  if (input === undefined || input === null || input === "") return { localPart: DEFAULT_LOCAL_PART };
  return checkLocalPart(input);
}

/** The domain the founder typed, as the email domain: the domain itself
 *  (www. dropped). A subdomain is refused, so every record name is plain
 *  (send.example.com, not send.mail.example.com). DNS decides what the
 *  domain is (example.co.uk too). */
export async function cleanMailDomain(input: unknown): Promise<{ domain: string } | { error: string }> {
  const n = normalizeHostname(input);
  if ("error" in n) return { error: n.error.replace(/www\.mybusiness\.com/g, "mybusiness.com") };
  // Never the platform's own domains: they are in the same Resend account,
  // and clearAtResend deletes an unverified one there that no row owns
  if (isSharedMailDomain(n.hostname)) return { error: "That domain belongs to the platform: use your own domain." };
  const z = await findZone(n.hostname);
  if (!z.found) return { error: `We can't find ${z.zone} in DNS. Check the spelling.` };
  if (isSharedMailDomain(z.zone)) return { error: "That domain belongs to the platform: use your own domain." };
  if (n.hostname !== z.zone && n.hostname !== "www." + z.zone) {
    return { error: `Use the domain itself, ${z.zone}, not a subdomain.` };
  }
  return { domain: z.zone };
}

// --- Resend's API ---

type ResendResult<T> = { ok: true; data: T } | { ok: false; status: number; name: string; message: string };

async function resendApi<T>(key: string, method: string, path: string, body?: unknown): Promise<ResendResult<T>> {
  try {
    const res = await fetch(RESEND + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000)
    });
    const data = (await res.json().catch(() => null)) as any;
    if (!res.ok) {
      return { ok: false, status: res.status, name: String(data?.name || ""), message: String(data?.message || `Resend returned ${res.status}`).slice(0, 300) };
    }
    return { ok: true, data: data as T };
  } catch {
    return { ok: false, status: 0, name: "network", message: "Couldn't reach Resend." };
  }
}

interface ResendDomain {
  id: string;
  name: string;
  status?: string;
  /** Where Resend sends it from: us-east-1 (its default), eu-west-1, ... */
  region?: string;
  capabilities?: { sending?: string; receiving?: string };
  records?: { record?: string; name?: string; type?: string; value?: string; priority?: number; status?: string }[];
}

/** Resend refused because the plan's domains are all used. Resend doesn't
 *  document this error's name, so it's recognised by its words (and not
 *  confused with "already registered", or with the inbox limit). */
export function isDomainLimitError(status: number, message: string): boolean {
  if (status !== 403 && status !== 422 && status !== 429) return false;
  if (/registered already|already (been )?registered|inbox/i.test(message)) return false;
  return /domain/i.test(message) && /limit|maximum|reached|upgrade|quota|plan/i.test(message);
}

/** Full name of a record name from Resend: relative to the domain (send,
 *  resend._domainkey), the domain itself (@ or empty), or already full. */
export function recordFqdn(name: unknown, domain: string): string {
  const n = String(name ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!n || n === "@") return domain;
  if (n === domain || n.endsWith("." + domain)) return n;
  return `${n}.${domain}`;
}

/** TXT values come quoted sometimes ("v=spf1 ..."), or split in parts. */
export function txtContent(v: unknown): string {
  return String(v ?? "")
    .trim()
    .replace(/"\s+"/g, "")
    .replace(/^"|"$/g, "")
    .trim();
}

const hostValue = (v: unknown) => String(v ?? "").trim().toLowerCase().replace(/\.$/, "");

/** The records we keep from Resend's answer (open/click tracking is never
 *  set up, so its record is left out). */
export function parseRecords(domain: string, d: Pick<ResendDomain, "records">): MailRecord[] {
  return (d.records || [])
    .filter((r) => r && r.record !== "Tracking" && typeof r.type === "string" && typeof r.value === "string")
    .slice(0, 20)
    .map((r) => {
      const type = String(r.type).toUpperCase();
      return {
        purpose: String(r.record || type).slice(0, 20),
        type,
        fqdn: recordFqdn(r.name, domain),
        value: type === "TXT" ? txtContent(r.value).slice(0, 2048) : hostValue(r.value).slice(0, 253),
        ...(typeof r.priority === "number" ? { priority: r.priority } : {}),
        status: String(r.status || "not_started").slice(0, 30)
      };
    });
}

/** The MX record that brings mail for the domain to Resend. */
export function isReceivingRecord(r: MailRecord, domain: string): boolean {
  return r.purpose === "Receiving" || (r.type === "MX" && r.fqdn === domain);
}

export function storedRecords(row: Pick<MailDomainRow, "records">): MailRecord[] {
  try {
    const list = JSON.parse(row.records || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** We asked Resend for receiving (the domain had no MX records). */
export function receivingPlanned(row: Pick<MailDomainRow, "records" | "domain">): boolean {
  return storedRecords(row).some((r) => isReceivingRecord(r, row.domain));
}

/** What Resend's answer means for us. Sending: the domain is verified, or
 *  every DKIM record and an SPF record are (a domain that also receives is
 *  only "partially verified" until its MX is). Receiving: receiving is on
 *  and its MX record is verified. */
export function evaluate(domain: string, d: Pick<ResendDomain, "status" | "capabilities">, records: MailRecord[]): { sending: boolean; receiving: boolean } {
  const ok = (r: MailRecord) => r.status === "verified";
  const dkim = records.filter((r) => r.purpose === "DKIM");
  const spf = records.filter((r) => r.purpose === "SPF");
  const sending = d.status === "verified" || (dkim.length > 0 && dkim.every(ok) && spf.some(ok));
  const rec = records.find((r) => isReceivingRecord(r, domain));
  const receiving = d.capabilities?.receiving === "enabled" && !!rec && ok(rec);
  return { sending, receiving };
}

/** The next state of a row after a check at Resend. */
export function nextState(
  row: Pick<MailDomainRow, "status" | "created_at">,
  seen: { sending: boolean; receiving: boolean },
  now = Date.now()
): { status: MailDomainStatus; receiving: boolean; justVerified: boolean; fail: boolean } {
  if (row.status === "failed") return { status: "failed", receiving: false, justVerified: false, fail: false };
  if (row.status === "verified") return { status: "verified", receiving: seen.receiving, justVerified: false, fail: false };
  if (seen.sending) return { status: "verified", receiving: seen.receiving, justVerified: true, fail: false };
  if (now - Date.parse(row.created_at) > VERIFY_WINDOW_MS) return { status: "failed", receiving: false, justVerified: false, fail: true };
  return { status: "pending", receiving: false, justVerified: false, fail: false };
}

// --- Rows ---

/** The order of a company's domains: the default first, then verified
 *  before the rest, the oldest first. (Only is_default = 1 is the sender:
 *  mail.ts senderRow.) */
const DOMAIN_ORDER = `ORDER BY is_default DESC, (status = 'verified') DESC, (status = 'failed') ASC, created_at ASC, domain ASC`;

/** SQL: a hostname the founder added (not an app's users) for company `c`
 *  is mail domain `d` (a column or parameter) or under it, and `which`. */
const HOST_ON_SQL = (c: string, d: string, which: string) =>
  `EXISTS (SELECT 1 FROM custom_domain s WHERE s.company_id = ${c} AND s.added_by IS NULL AND ${which} AND (s.hostname = ${d} OR s.hostname LIKE '%.' || ${d}))`;

/** SQL: `d` is the domain of the company's website (the live "site"). */
export const SITE_DOMAIN_SQL = (c: string, d: string) => HOST_ON_SQL(c, d, `COALESCE(s.app_name, 'site') = 'site' AND COALESCE(s.env, 'production') = 'production'`);

/** SQL: `d` may be the company's default by itself: it isn't the domain of
 *  another of its apps only (grokmake.com, set up for the app on
 *  www.grokmake.com, never sends everything the company sends). A domain
 *  with no app on it (the founder's site lives elsewhere) may. */
export const MAY_BE_DEFAULT_SQL = (c: string, d: string) =>
  `(NOT ${HOST_ON_SQL(c, d, `COALESCE(s.app_name, 'site') != 'site'`)} OR ${SITE_DOMAIN_SQL(c, d)})`;

/** A new default when the company has none (its default was removed or
 *  failed): of its domains that may be (MAY_BE_DEFAULT_SQL), the website's
 *  first, then verified, the oldest. None: its shared address sends. */
export const promoteDefaultMailDomain = (db: D1Database, companyId: string) =>
  db
    .prepare(
      `UPDATE mail_domain SET is_default = 1 WHERE company_id = ?1
       AND domain = (SELECT domain FROM mail_domain m WHERE company_id = ?1 AND status != 'failed' AND ${MAY_BE_DEFAULT_SQL("?1", "m.domain")}
         ORDER BY ${SITE_DOMAIN_SQL("?1", "m.domain")} DESC, (status = 'verified') DESC, created_at ASC, domain ASC LIMIT 1)
       AND NOT EXISTS (SELECT 1 FROM mail_domain WHERE company_id = ?1 AND is_default = 1 AND status != 'failed')`
    )
    .bind(companyId);

/** One of the company's email domains: `domain`, or with none given the
 *  default (DOMAIN_ORDER's first). Never another company's row. */
export async function getMailDomain(db: D1Database, companyId: string, domain?: string | null): Promise<MailDomainRow | null> {
  if (domain) return db.prepare(`SELECT * FROM mail_domain WHERE company_id = ? AND domain = ?`).bind(companyId, String(domain).toLowerCase()).first<MailDomainRow>();
  return db.prepare(`SELECT * FROM mail_domain WHERE company_id = ? ${DOMAIN_ORDER} LIMIT 1`).bind(companyId).first<MailDomainRow>();
}

/** Whether one of the company's apps other than the website is served on
 *  `domain` (or under it) through a hostname the founder added. */
async function appOnDomain(db: D1Database, companyId: string, domain: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x WHERE ${HOST_ON_SQL("?1", "?2", `COALESCE(s.app_name, 'site') != 'site'`)}`).bind(companyId, domain).first().catch(() => null));
}

/** The company's default email domain (is_default), in any state, or null. */
export async function defaultMailDomain(db: D1Database, companyId: string): Promise<MailDomainRow | null> {
  return db.prepare(`SELECT * FROM mail_domain WHERE company_id = ? AND is_default = 1 AND status != 'failed' LIMIT 1`).bind(companyId).first<MailDomainRow>();
}

/** All of the company's email domains (DOMAIN_ORDER). */
export async function listMailDomains(db: D1Database, companyId: string): Promise<MailDomainRow[]> {
  const { results } = await db.prepare(`SELECT * FROM mail_domain WHERE company_id = ? ${DOMAIN_ORDER} LIMIT 100`).bind(companyId).all<MailDomainRow>();
  return results || [];
}

/** Make `domain` the company's default sending domain (any state: until it
 *  is verified, the company sends from its shared address). */
export async function setDefaultMailDomain(db: D1Database, companyId: string, domain: string): Promise<{ ok: true } | Fail> {
  const row = await getMailDomain(db, companyId, domain);
  if (!row || row.status === "failed") return { ok: false, error: `${domain} isn't one of this company's email domains.`, status: 404 };
  await db.batch([
    db.prepare(`UPDATE mail_domain SET is_default = 0 WHERE company_id = ? AND domain != ?`).bind(companyId, row.domain),
    db.prepare(`UPDATE mail_domain SET is_default = 1 WHERE company_id = ? AND domain = ?`).bind(companyId, row.domain)
  ]);
  return { ok: true };
}

/** SQL: company ?1 may have email on own domains (KEEPS_SQL); checked again inside the INSERT. */
const ELIGIBLE_SQL = (payers: boolean) => `EXISTS (SELECT 1 FROM "company" c WHERE c.id = ?1 AND ${KEEPS_SQL(payers)})`;

type Fail = { ok: false; error: string; status: number };

type CreateFail = Fail & {
  /** Another company's unverified claim: this company may take it over by
   *  proving the domain (Connect with Cloudflare) */
  takeover?: boolean;
};

/** This company's website runs on the domain (its own address is live there),
 *  which proves it controls the domain's DNS. */
async function websiteOnDomain(db: D1Database, companyId: string, domain: string): Promise<boolean> {
  const r = await db
    .prepare(
      `SELECT 1 AS ok FROM custom_domain WHERE company_id = ?1 AND active_at IS NOT NULL AND added_by IS NULL
         AND (hostname = ?2 OR substr(hostname, -length(?2) - 1) = '.' || ?2)
       UNION ALL SELECT 1 FROM domain_alias WHERE company_id = ?1 AND active_at IS NOT NULL AND hostname = ?2
       LIMIT 1`
    )
    .bind(companyId, domain)
    .first()
    .catch(() => null);
  return !!r;
}

/** Every domain of that name in our own Resend account (Resend lets one
 *  account have a name twice). Null when Resend doesn't give the whole list:
 *  then we can't say there is none. */
async function findAtResend(key: string, domain: string): Promise<ResendDomain[] | null> {
  const found: ResendDomain[] = [];
  let after = "";
  // 100 a page (Resend's maximum); 20 pages is twice its largest plan
  for (let page = 0; page < 20; page++) {
    const list = await resendApi<{ data?: ResendDomain[]; has_more?: boolean }>(key, "GET", `/domains?limit=100${after && `&after=${encodeURIComponent(after)}`}`);
    if (!list.ok || !Array.isArray(list.data?.data)) return null;
    const rows = list.data.data.filter((d) => typeof d?.id === "string");
    found.push(...rows.filter((d) => String(d.name || "").toLowerCase() === domain));
    if (!list.data.has_more) return found;
    const last = rows[rows.length - 1]?.id;
    if (!last || last === after) return null;
    after = last;
  }
  return null;
}

/** After this many failed deletes of one domain, the owner gets an alert
 *  (once for that domain; the cron keeps trying) */
export const ORPHAN_ALERT_AT = 50;

/** Delete a domain at Resend. When Resend fails it's queued
 *  (mail_domain_orphan, with the attempts) and the cron tries again
 *  (retryOrphans); false then. */
export async function deleteAtResend(env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">, id: string, domain: string): Promise<boolean> {
  const r = await resendApi(env.RESEND_API_KEY, "DELETE", `/domains/${encodeURIComponent(id)}`);
  if (r.ok || r.status === 404) {
    await env.DB.prepare(`DELETE FROM mail_domain_orphan WHERE resend_domain_id = ?`).bind(id).run().catch(() => null);
    return true;
  }
  console.log("resend domain delete failed, queued", r.status);
  const now = new Date().toISOString();
  const q = await env.DB.prepare(
    `INSERT INTO mail_domain_orphan (resend_domain_id, domain, created_at, attempts, last_tried_at) VALUES (?1, ?2, ?3, 1, ?3)
     ON CONFLICT(resend_domain_id) DO UPDATE SET attempts = attempts + 1, last_tried_at = excluded.last_tried_at
     RETURNING attempts`
  )
    .bind(id, domain, now)
    .first<{ attempts: number }>()
    .catch((e) => {
      console.log("mail domain orphan queue failed", String(e).slice(0, 120));
      return null;
    });
  if (q?.attempts === ORPHAN_ALERT_AT) {
    await alertOwner(
      env,
      "mail_domain_orphan",
      "⚠️ A domain can't be deleted at Resend",
      `<p>Deleting an email domain at Resend failed ${ORPHAN_ALERT_AT} times (id ${escapeHtml(id)}). Please delete it in the Resend dashboard: no company uses it any more. Resend said: ${escapeHtml(r.message)}</p>`
    ).catch(() => null);
  }
  return false;
}

/** The cron: deletes at Resend that failed before, again. The least
 *  recently tried first (each try moves it back), so a few that keep
 *  failing never keep the others waiting. */
export async function retryOrphans(env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT resend_domain_id, domain FROM mail_domain_orphan ORDER BY COALESCE(last_tried_at, '') ASC, created_at ASC LIMIT 10`).all<{
    resend_domain_id: string;
    domain: string;
  }>();
  for (const o of results) {
    // Never one a row took meanwhile
    const owned = await env.DB.prepare(`SELECT 1 AS ok FROM mail_domain WHERE resend_domain_id = ?`).bind(o.resend_domain_id).first();
    if (owned) await env.DB.prepare(`DELETE FROM mail_domain_orphan WHERE resend_domain_id = ?`).bind(o.resend_domain_id).run();
    else await deleteAtResend(env, o.resend_domain_id, o.domain);
  }
}

/** The row a set-up made for itself; it's still ours while the Resend id is empty. */
interface Claim {
  companyId: string;
  domain: string;
  createdAt: string;
}

/** Why createAtResend made nothing: Resend's own refusal, a domain at Resend
 *  that someone uses, our claim that went meanwhile, or only "not now". */
type NotMade = { ok: false; why: "refused" | "in_use" | "superseded" | "later"; status: number; message: string };

const later = (message: string): NotMade => ({ ok: false, why: "later", status: 502, message });

/** Statuses at Resend of a domain that can't send (yet). Any other one, or
 *  one we don't know, may be in use. */
const NOT_SENDING = new Set(["not_started", "pending", "failed"]);

/** Delete what earlier set-ups left of that name in our own Resend account;
 *  how many there were. Only a leftover goes: one queued to be deleted
 *  (mail_domain_orphan), or one that never got verified, and no row owns it.
 *  A verified one without a row was made by hand and may be sending: the
 *  owner hears it, and nothing is deleted. */
async function clearAtResend(env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">, claim: Claim): Promise<{ ok: true; deleted: number } | NotMade> {
  const found = await findAtResend(env.RESEND_API_KEY, claim.domain);
  if (!found) return later("the list of domains couldn't be read");
  const look = (id: string) =>
    env.DB.prepare(
      `SELECT EXISTS (SELECT 1 FROM mail_domain WHERE company_id = ?1 AND domain = ?2 AND created_at = ?3 AND resend_domain_id IS NULL) AS ours,
              EXISTS (SELECT 1 FROM mail_domain WHERE resend_domain_id = ?4) AS owned,
              EXISTS (SELECT 1 FROM mail_domain_orphan WHERE resend_domain_id = ?4) AS queued`
    )
      .bind(claim.companyId, claim.domain, claim.createdAt, id)
      .first<{ ours: number; owned: number; queued: number }>();
  const superseded: NotMade = { ok: false, why: "superseded", status: 409, message: "the claim went meanwhile" };
  const leftovers: ResendDomain[] = [];
  // All of them first: nothing is deleted when one of them is in use
  for (const d of found) {
    const l = await look(d.id);
    if (!l?.ours) return superseded;
    if (!l.owned && !l.queued && !NOT_SENDING.has(String(d.status))) {
      // The list can be behind: one deleted just now is no reason to refuse
      const still = await resendApi(env.RESEND_API_KEY, "GET", `/domains/${encodeURIComponent(d.id)}`);
      if (!still.ok && still.status === 404) continue;
    }
    if (l.owned || !(l.queued || NOT_SENDING.has(String(d.status)))) {
      await alertOwner(
        env,
        `mail_domain_in_use:${claim.domain}`,
        "⚠️ A founder's email domain is already in our Resend account",
        `<p>A founder tried to set up email on ${escapeHtml(claim.domain)}, but our Resend account has that domain already (id ${escapeHtml(d.id)}, status ${escapeHtml(String(d.status))}) and we have no record of it. We deleted nothing. If nobody uses it, delete it in the Resend dashboard; then the founder can try again.</p>`
      ).catch(() => null);
      return { ok: false, why: "in_use", status: 409, message: "in use at Resend without a set-up of ours" };
    }
    leftovers.push(d);
  }
  for (const d of leftovers) {
    // Our claim may be taken over meanwhile: then this can be the new
    // owner's, whose row doesn't have the id yet
    const l = await look(d.id);
    if (!l?.ours || l.owned) return superseded;
    if (!(await deleteAtResend(env, d.id, claim.domain))) return later("the old domain couldn't be deleted");
  }
  return { ok: true, deleted: leftovers.length };
}

/** Create the domain at Resend. An earlier set-up may have left one of that
 *  name in our own account (a delete that failed, a request that timed out).
 *  It's never adopted: it may still be verified with an earlier owner's DKIM
 *  keys. And it goes BEFORE the new one is made: Resend accepts a second one
 *  of the same name and keeps signing with the old one's key, so every email
 *  fails DKIM; and deleting the old one afterwards makes the domain bounce
 *  incoming mail for some minutes (both seen on 19 Dec 2026). When Resend
 *  timed out or says it's registered already, we look once more, delete and
 *  make it again. */
async function createAtResend(env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">, claim: Claim, receive: boolean, region?: string): Promise<{ ok: true; data: ResendDomain } | NotMade> {
  const before = await clearAtResend(env, claim);
  if (!before.ok) return before;
  // An EU company's domain in Resend's EU region (eu-mail.ts); else Resend's default
  const body = { name: claim.domain, ...(region ? { region } : {}), capabilities: { sending: "enabled", receiving: receive ? "enabled" : "disabled" } };
  const make = async (): Promise<{ ok: true; data: ResendDomain } | (NotMade & { registered: boolean })> => {
    const r = await resendApi<ResendDomain>(env.RESEND_API_KEY, "POST", "/domains", body);
    if (r.ok && r.data?.id) return { ok: true, data: r.data };
    const message = r.ok ? "no domain id" : r.message;
    return { ok: false, why: "refused", status: r.ok ? 502 : r.status, message, registered: /registered already|already (been )?registered|already exists/i.test(message) };
  };
  const first = await make();
  if (first.ok || !(first.registered || first.status === 0 || first.status >= 500)) return first;
  const after = await clearAtResend(env, claim);
  if (!after.ok) return after;
  // Nothing of that name in our account. Deleted just now: Resend may still
  // call the name taken, so one more try. Not after a timeout: the domain may
  // be made and not listed yet, and a second try would make it twice
  if (!after.deleted && !(first.registered && before.deleted)) return first;
  const again = await make();
  // Still taken right after our own delete: not another account's
  return again.ok || !again.registered ? again : later("still registered after our delete");
}

/** SQL: a domain of any company of the founder of company ?1 that still
 *  waits for its records (pending). */
const WAITING_SQL = `SELECT 1 FROM mail_domain m JOIN "company" c ON c.id = m.company_id
  WHERE c.user_id = (SELECT user_id FROM "company" WHERE id = ?1) AND m.status = 'pending' LIMIT 1`;

const pendingFirst = (domain: string) =>
  ({
    ok: false,
    error: `${domain} is still waiting for its DNS records: one email domain is set up at a time. Finish it (emailSetupStatus) or remove it first (setupEmail removeDomain).`,
    status: 409
  }) as const;

/** What createMailDomain needs of the worker's bindings. */
type CreateEnv = Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS"> & Partial<Pick<Env, "MAIL_DOMAINS_PER_COMPANY" | "RESEND_DOMAIN_LIMIT">>;

/** Add an email domain of the company: claim the row, create the domain at
 *  Resend (receiving only when the domain has no MX), start verification.
 *  Up to mailDomainCap domains per company (failed ones don't count); the
 *  company's first is its default. A failed row of this domain (this
 *  company's or another's) is replaced. Another company's pending claim is
 *  taken over only when this company proves the domain (`proven`: Connect
 *  with Cloudflare checked the zone; or its website runs on the domain);
 *  the old claim is deleted at Resend. */
export async function createMailDomain(
  env: CreateEnv,
  companyId: string,
  input: { domain?: unknown; localPart?: unknown },
  opts: { proven?: boolean } = {}
): Promise<{ ok: true; row: MailDomainRow } | CreateFail> {
  const lp = cleanLocalPart(input.localPart);
  if ("error" in lp) return { ok: false, error: lp.error, status: 400 };
  const d = await cleanMailDomain(input.domain);
  if ("error" in d) return { ok: false, error: d.error, status: 400 };
  const domain = d.domain;
  if (!env.RESEND_API_KEY) return { ok: false, error: UNAVAILABLE, status: 503 };
  // A company that holds customer data: Resend only with a DPA (subprocessors.ts)
  const noDpa = await requireDpa(env.DB, companyId, "resend");
  if (noDpa) return { ok: false, error: noDpa, status: 403 };
  const cap = mailDomainCap(env);
  const busy = () => ({ ok: false, error: `Email on ${domain} is already being set up for this company.`, status: 409 }) as const;
  const full = (n: number) => ({ ok: false, error: `This company has ${n} email domains, the most it can have. Remove one first (setupEmail removeDomain).`, status: 409 }) as const;

  const mine = await getMailDomain(env.DB, companyId, domain);
  if (mine && mine.status !== "failed") return busy();
  const others = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = ? AND domain != ? AND status != 'failed'`)
    .bind(companyId, domain)
    .first<{ n: number }>();
  if ((others?.n ?? 0) >= cap) return full(others!.n);
  // One domain waiting for its records at a time, per company and per
  // founder (all their companies; a trial is "active" too, stripe.ts): an
  // unverified domain holds a slot of the shared Resend plan for up to 72
  // hours, so nobody can hold many with domains they never verify
  const waiting = await env.DB.prepare(WAITING_SQL.replace("SELECT 1", "SELECT m.domain")).bind(companyId).first<{ domain: string }>();
  if (waiting) return pendingFirst(waiting.domain);
  // Bought here by someone else (boughtBy): theirs, unless this company proved it
  const notYours = async () =>
    !opts.proven && (await boughtBy(env.DB, domain, companyId)) === "theirs" && !(await websiteOnDomain(env.DB, companyId, domain))
      ? ({ ok: false, error: "Another company bought this domain here. If it is yours too, prove it: connect it to your website first, or use Connect with Cloudflare.", status: 409, takeover: true } as const)
      : null;
  const refused = await notYours();
  if (refused) return refused;
  const taken = await env.DB.prepare(`SELECT * FROM mail_domain WHERE domain = ?`).bind(domain).first<MailDomainRow>();
  const theirs = taken && taken.company_id !== companyId ? taken : null;
  if (theirs) {
    if (theirs.status === "verified") return { ok: false, error: "That domain is already used for email by another company.", status: 409 };
    if (theirs.status === "pending") {
      if (!opts.proven && !(await websiteOnDomain(env.DB, companyId, domain))) {
        return {
          ok: false,
          error: "Another company started setting up email on this domain but never finished. If the domain is yours, prove it: connect it to your website first, or use Connect with Cloudflare.",
          status: 409,
          takeover: true
        };
      }
    }
  }

  // Where Resend sends it from: an EU company's in its EU region. Never a
  // guess: a region that can't be known now is a "try again" (checked before anything changes)
  let region: string | undefined;
  try {
    region = resendRegionFor(await companyRegion(env, companyId));
  } catch (e) {
    console.log("mail domain: region not known", String(e).slice(0, 120));
    return { ok: false, error: "Email on your own domain couldn't be set up just now. Please try again in a minute.", status: 503 };
  }

  // Resend's domain limit, counted here: at the limit Resend isn't asked
  // (checked before anything changes, so a refusal takes nobody's claim)
  const use = await resendDomainUse(env).catch(() => null);
  if (use && use.used >= use.limit) {
    await limitAlert(env, use, "A founder tried to set up email on their own domain, but every domain of the Resend plan is in use.");
    return { ok: false, error: UNAVAILABLE, status: 503 };
  }

  // Each set-up reaches Resend (the platform's shared rate limit): a limit
  // per company and day, for the dashboard and MCP alike
  if (!(await reserveDailyLimit(env.DB, `mail_domain_setup:${companyId}`, MAIL_DOMAIN_SETUPS_PER_DAY))) {
    return { ok: false, error: `This company set up email domains ${MAIL_DOMAIN_SETUPS_PER_DAY} times today. Try again tomorrow (UTC).`, status: 429 };
  }

  if (theirs) {
    const taken = theirs;
    // Theirs never got verified (pending, this company proved the domain;
    // or failed): the row goes first, only in the state we checked (not
    // verified or made again meanwhile), and only when it really went, its
    // domain at Resend too
    const gone = await env.DB.prepare(`DELETE FROM mail_domain WHERE domain = ? AND company_id = ? AND status = ? RETURNING resend_domain_id`)
      .bind(domain, taken.company_id, taken.status)
      .first<{ resend_domain_id: string | null }>();
    if (!gone) {
      const still = await env.DB.prepare(`SELECT status FROM mail_domain WHERE domain = ?`).bind(domain).first<{ status: string }>();
      if (still) return { ok: false, error: "That domain is already used for email by another company.", status: 409 };
    } else {
      if (taken.status === "pending") console.log("mail domain claim taken over");
      // Its routing rules were theirs
      await env.DB.prepare(`DELETE FROM mail_route WHERE domain = ? AND company_id = ?`).bind(domain, taken.company_id).run().catch(() => null);
      await env.DB.prepare(`DELETE FROM mail_sent_from WHERE company_id = ?1 AND substr(address, -length(?2) - 1) = '@' || ?2`).bind(taken.company_id, domain).run().catch(() => null);
      await pruneForwardDests(env.DB, taken.company_id).catch(() => null);
      if (gone.resend_domain_id) await deleteAtResend(env, gone.resend_domain_id, domain);
    }
  }
  if (mine) await env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND domain = ? AND status = 'failed'`).bind(companyId, domain).run();

  // Receiving only on a domain without any mail of its own; when DNS gives
  // no clear answer, the domain is left alone too
  const mx = await mxHosts(domain);
  const receive = mx !== null && mx.length === 0;

  const now = new Date().toISOString();
  try {
    // The plan, the cap and "one waiting at a time" are checked again inside
    // the INSERT (two set-ups at once can't pass them); the default when
    // there is none, unless it is only another app's domain
    const claimed = await env.DB.prepare(
      `INSERT INTO mail_domain (company_id, domain, local_part, is_default, status, receiving, created_at)
       SELECT ?1, ?2, ?3, ${MAY_BE_DEFAULT_SQL("?1", "?2")} AND NOT EXISTS (SELECT 1 FROM mail_domain WHERE company_id = ?1 AND status != 'failed' AND is_default = 1), 'pending', 0, ?4
       WHERE ${ELIGIBLE_SQL(await payersReady(env))} AND (SELECT COUNT(*) FROM mail_domain WHERE company_id = ?1 AND status != 'failed') < ?5
         AND NOT EXISTS (${WAITING_SQL})`
    )
      .bind(companyId, domain, lp.localPart, now, cap)
      .run();
    if (!claimed.meta.changes) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM mail_domain WHERE company_id = ? AND status != 'failed'`).bind(companyId).first<{ n: number }>();
      if ((n?.n ?? 0) >= cap) return full(n!.n);
      const w = await env.DB.prepare(WAITING_SQL.replace("SELECT 1", "SELECT m.domain")).bind(companyId).first<{ domain: string }>();
      // (This domain: a set-up of it at the same time won)
      if (w) return w.domain === domain ? busy() : pendingFirst(w.domain);
      return { ok: false, error: `Email on your own domain needs ${CARD_GATE}.`, status: 403 };
    }
  } catch (e) {
    if (!/UNIQUE|constraint/i.test(String(e))) throw e;
    // Two set-ups at once: this company's other one won, or another company's
    return (await getMailDomain(env.DB, companyId, domain)) ? busy() : { ok: false, error: "That domain is already used for email by another company.", status: 409 };
  }
  const unclaim = () =>
    env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND domain = ? AND resend_domain_id IS NULL AND created_at = ?`).bind(companyId, domain, now).run();

  // Bought by someone else since the check above
  const late = await notYours();
  if (late) {
    await unclaim();
    return late;
  }

  const created = await createAtResend(env, { companyId, domain, createdAt: now }, receive, region).catch((e) => later(String(e)));
  if (!created.ok) {
    await unclaim();
    const { why, status, message } = created;
    if (why === "in_use") {
      return { ok: false, error: `${domain} is already in use for email on our side, outside this company, so we left it as it is. We've been told and will look at it.`, status: 409 };
    }
    if (why === "superseded") return { ok: false, error: "Something changed while we set it up. Please try again.", status: 409 };
    if (isDomainLimitError(status, message)) {
      await limitAlert(env, use, `A founder tried to set up email on their own domain, but Resend refused: the plan's domains are all used. Resend said: ${message}`);
      return { ok: false, error: UNAVAILABLE, status: 503 };
    }
    console.log("resend domain create failed", status, message.slice(0, 120));
    if (why === "refused" && /registered already|already (been )?registered|already exists/i.test(message)) {
      // Not in our account (we looked): another Resend account has it
      return { ok: false, error: `${domain} is already used with another Resend account. Remove it from that account first. If it was removed here just now, try again in a few minutes.`, status: 409 };
    }
    return { ok: false, error: "Resend couldn't add the domain right now. Please try again later.", status: 502 };
  }
  const resendId = String(created.data.id).slice(0, 100);
  const records = parseRecords(domain, created.data);
  // The row must take the Resend domain; otherwise nothing may stay at Resend
  const saved = await env.DB.prepare(`UPDATE mail_domain SET resend_domain_id = ?, records = ? WHERE company_id = ? AND domain = ? AND resend_domain_id IS NULL AND created_at = ?`)
    .bind(resendId, JSON.stringify(records), companyId, domain, now)
    .run()
    .then((r) => r.meta.changes > 0)
    .catch((e) => {
      console.log("mail domain save failed", String(e).slice(0, 120));
      return false;
    });
  if (!saved) {
    await deleteAtResend(env, resendId, domain);
    await unclaim().catch(() => null);
    return { ok: false, error: "Something changed while we set it up. Please try again.", status: 409 };
  }
  // Near the limit now: the owner hears it before founders do
  if (use && use.used + 1 >= use.warnAt) {
    await limitAlert(env, { ...use, used: use.used + 1 }, "Email domains at Resend are near the plan's limit.", "mail_domain_near_limit");
  }
  // Start Resend's verification (it stays not_started otherwise); the
  // records usually aren't there yet, the cron starts it again
  await startVerify(env.RESEND_API_KEY, resendId);
  return { ok: true, row: (await getMailDomain(env.DB, companyId, domain))! };
}

/** Resend's domains in use: the companies' (a row with a Resend id), the
 *  deletes still queued (they hold a slot until Resend confirms) and the
 *  platform's own; the plan's limit and where the owner is warned. */
export interface ResendDomainUse {
  used: number;
  limit: number;
  warnAt: number;
  companies: number;
  verified: number;
  orphans: number;
}

export async function resendDomainUse(env: Pick<Env, "DB"> & Partial<Pick<Env, "RESEND_DOMAIN_LIMIT" | "RESEND_EU_DOMAINS">>): Promise<ResendDomainUse> {
  const r = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM mail_domain WHERE resend_domain_id IS NOT NULL) AS n,
            (SELECT COUNT(*) FROM mail_domain WHERE resend_domain_id IS NOT NULL AND status = 'verified') AS v,
            (SELECT COUNT(*) FROM mail_domain_orphan) AS o`
  ).first<{ n: number; v: number; o: number }>();
  const limit = resendDomainLimit(env);
  const companies = r?.n ?? 0;
  const orphans = r?.o ?? 0;
  return {
    // (the EU twins that are on are the platform's too: eu-mail.ts)
    used: companies + orphans + PLATFORM_RESEND_DOMAINS + euTwinsOn(env).size,
    limit,
    warnAt: Math.max(1, Math.ceil(limit * RESEND_DOMAIN_WARN_SHARE)),
    companies,
    verified: r?.v ?? 0,
    orphans
  };
}

/** The owner's alert about Resend's domain limit (each kind at most every
 *  6 hours): at the limit (mail_domain_limit) or at 80% of it
 *  (mail_domain_near_limit). */
async function limitAlert(
  env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">,
  use: ResendDomainUse | null,
  what: string,
  kind: "mail_domain_limit" | "mail_domain_near_limit" = "mail_domain_limit"
): Promise<void> {
  const numbers = use ? ` In use: ${use.used} of ${use.limit} (${use.companies} company domains, ${use.orphans} deletes queued, ${PLATFORM_RESEND_DOMAINS} of the platform, and its EU twins when on).` : "";
  await alertOwner(
    env,
    kind,
    kind === "mail_domain_limit" ? "⚠️ Resend domain limit reached" : "⚠️ Resend domains at 80%",
    `<p>${escapeHtml(what + numbers)}</p><p>Upgrade the Resend plan (Pro: 10 domains, Scale: 1,000) or add the domains add-on (+100 for $20 a month), then raise RESEND_DOMAIN_LIMIT. More than that: contact Resend.</p>`
  ).catch((e) => console.error("mail domain limit alert failed", String(e).slice(0, 120)));
}

/** Ask Resend to check the domain's records again (asynchronous at Resend). */
export async function startVerify(key: string, id: string): Promise<void> {
  const r = await resendApi(key, "POST", `/domains/${encodeURIComponent(id)}/verify`);
  if (!r.ok) console.log("resend domain verify failed", r.status);
}

/** Change the default part before the @ of one of the company's domains
 *  (the default domain when none is given; any time, the domain stays). */
export async function setLocalPart(db: D1Database, companyId: string, input: unknown, domain?: string | null): Promise<{ ok: true } | Fail> {
  const lp = cleanLocalPart(input);
  if ("error" in lp) return { ok: false, error: lp.error, status: 400 };
  const row = await getMailDomain(db, companyId, domain);
  if (!row) return { ok: false, error: "Set up your email domain first.", status: 404 };
  const r = await db.prepare(`UPDATE mail_domain SET local_part = ? WHERE company_id = ? AND domain = ?`).bind(lp.localPart, companyId, row.domain).run();
  return r.meta.changes ? { ok: true } : { ok: false, error: "Set up your email domain first.", status: 404 };
}

/** Delete the company's email domains at Resend and here, with their
 *  routing rules: opts.domain only, or every one of the company's. `force`:
 *  a row goes even when Resend fails (plan ended, company deleted; the
 *  delete is queued). `planEnded`: the founder gets an email per domain
 *  (what changes, and the MX record to remove). When the default domain
 *  went, another becomes it (promoteDefaultMailDomain). */
export async function removeMailDomain(
  env: Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string },
  companyId: string,
  force = false,
  opts: { planEnded?: boolean; domain?: string } = {}
): Promise<{ ok: true; removed: string[] } | Fail> {
  const rows = opts.domain ? [await getMailDomain(env.DB, companyId, opts.domain)].filter((r): r is MailDomainRow => !!r) : await listMailDomains(env.DB, companyId);
  const removed: string[] = [];
  for (const row of rows) {
    if (row.resend_domain_id) {
      if (force) {
        // The row goes now; a failed delete at Resend is queued and tried again
        await deleteAtResend(env, row.resend_domain_id, row.domain);
      } else {
        const r = await resendApi(env.RESEND_API_KEY, "DELETE", `/domains/${encodeURIComponent(row.resend_domain_id)}`);
        if (!r.ok && r.status !== 404) return { ok: false, error: "Resend couldn't remove the domain right now. Please try again.", status: 502 };
      }
    }
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND domain = ?`).bind(companyId, row.domain),
      env.DB.prepare(`DELETE FROM mail_route WHERE company_id = ? AND domain = ?`).bind(companyId, row.domain),
      env.DB.prepare(`DELETE FROM mail_sent_from WHERE company_id = ?1 AND substr(address, -length(?2) - 1) = '@' || ?2`).bind(companyId, row.domain)
    ]);
    removed.push(row.domain);
    if (opts.planEnded && row.status !== "failed") await emailFounder(env, row, "removed");
  }
  if (removed.length) {
    // A new default when the default went
    await promoteDefaultMailDomain(env.DB, companyId).run().catch(() => null);
    // Outside addresses no rule forwards to any more are forgotten
    await pruneForwardDests(env.DB, companyId).catch(() => null);
  }
  return { ok: true, removed };
}

/** Forget the company's forward destinations that no rule or catch-all
 *  uses (mail-routes.ts lists and confirms them). */
export async function pruneForwardDests(db: D1Database, companyId: string): Promise<void> {
  await db
    .prepare(
      `DELETE FROM mail_forward_dest WHERE company_id = ?1
       AND address NOT IN (SELECT forward_to FROM mail_route WHERE company_id = ?1 AND forward_to IS NOT NULL)
       AND address NOT IN (SELECT catch_all_forward FROM mail_domain WHERE company_id = ?1 AND catch_all_forward IS NOT NULL)`
    )
    .bind(companyId)
    .run();
}

/** SQL: company row c may have email on own domains, and keeps it: its
 *  owner's auto-charge is ready (pricing.ts), or someone in the team pays
 *  (payer-of.ts). */
const KEEPS_SQL = (payers: boolean) => `(${AUTO_CHARGE_READY_SQL("c.user_id")} OR ${COVERED_SQL(payers)})`;

const DAY_MS = 86_400_000;
/** Tries a day per company to send the paused email (mailDomainGate) */
const PAUSE_WARN_TRIES_PER_DAY = 6;

/** When paused email on the company's own domains is removed, or null
 *  (not paused). */
export async function mailRemoveOn(db: D1Database, companyId: string): Promise<string | null> {
  const at = await mailPausedAt(db, companyId);
  return at ? new Date(Date.parse(at) + GATE_GRACE_DAYS * DAY_MS).toISOString() : null;
}

/** Email on own domains follows the owner's gate (KEEPS_SQL), as phone
 *  does (phone.ts suspendPhone): companies whose owner passes again are
 *  back; companies with an email domain whose owner doesn't are paused (the
 *  AI sends from its brand's address, mail to the domain still arrives) and
 *  the founder hears once, with the day it is removed (sweepMailDomains).
 *  Every 15 minutes (worker.ts) and before the daily sweep. Answers how
 *  many companies were paused now. */
export async function mailDomainGate(env: Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string }, opts: { now?: number } = {}): Promise<number> {
  const now = opts.now ?? Date.now();
  const at = new Date(now).toISOString();
  const keeps = KEEPS_SQL(await payersReady(env));
  // Back: the owner passes again, the company has another owner since (a
  // handover: the clock starts again for them), or its domains are gone
  await env.DB.prepare(
    `DELETE FROM mail_domain_pause WHERE EXISTS (SELECT 1 FROM "company" c WHERE c.id = mail_domain_pause.company_id
         AND (c.user_id != mail_domain_pause.user_id OR ${keeps}))
       OR NOT EXISTS (SELECT 1 FROM mail_domain m WHERE m.company_id = mail_domain_pause.company_id)`
  ).run();
  // Paused: once (a row already there keeps its day)
  const { results } = await env.DB.prepare(
    `INSERT INTO mail_domain_pause (company_id, user_id, paused_at)
     SELECT DISTINCT m.company_id, c.user_id, ?1 FROM mail_domain m JOIN "company" c ON c.id = m.company_id
     WHERE NOT ${keeps}
     ON CONFLICT (company_id) DO NOTHING RETURNING company_id`
  )
    .bind(at)
    .all<{ company_id: string }>();
  if (results?.length) console.log("mail domains paused", results.length);
  // The founder's email: until it went out (the daily cap, Resend down), tried again on every run
  const { results: todo } = await env.DB.prepare(
    `SELECT p.company_id, p.paused_at FROM mail_domain_pause p JOIN "company" c ON c.id = p.company_id
     WHERE p.warned_at IS NULL AND c.user_id = p.user_id LIMIT 50`
  ).all<{ company_id: string; paused_at: string }>();
  for (const r of todo || []) {
    if (await emailPaused(env, r.company_id, r.paused_at)) {
      await env.DB.prepare(`UPDATE mail_domain_pause SET warned_at = ? WHERE company_id = ? AND paused_at = ?`).bind(at, r.company_id, r.paused_at).run();
    }
  }
  return results?.length || 0;
}

/** Daily: email domains of deleted companies, and of companies paused
 *  (mailDomainGate) for GATE_GRACE_DAYS whose owner still doesn't pass:
 *  deleted at Resend and here, the founder emailed per domain. */
export async function sweepMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string }, now = Date.now()): Promise<number> {
  await mailDomainGate(env, { now });
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT m.company_id, c.id IS NOT NULL AS company_exists FROM mail_domain m
     LEFT JOIN "company" c ON c.id = m.company_id
     LEFT JOIN mail_domain_pause p ON p.company_id = m.company_id
     WHERE c.id IS NULL OR (p.paused_at <= ?1 AND p.user_id = c.user_id AND NOT ${KEEPS_SQL(await payersReady(env))})`
  )
    .bind(new Date(now - GATE_GRACE_DAYS * DAY_MS).toISOString())
    .all<{ company_id: string; company_exists: number }>();
  let n = 0;
  for (const r of results) {
    const out = await removeMailDomain(env, r.company_id, true, { planEnded: r.company_exists === 1 });
    if (out.ok) n += out.removed.length;
    await env.DB.prepare(`DELETE FROM mail_domain_pause WHERE company_id = ?`).bind(r.company_id).run();
  }
  if (n) console.log("mail domains released", n);
  return n;
}

// --- Checking ---

/** Check one domain at Resend now: store the records' status, move the
 *  state (verified: email the founder; 72 hours without: delete at Resend,
 *  failed, email the founder) and start verification again while needed. */
export async function checkMailDomain(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_URL">, row: MailDomainRow, now = Date.now()): Promise<MailDomainRow | null> {
  if (!row.resend_domain_id || row.status === "failed") return row;
  const at = new Date(now).toISOString();
  const got = await resendApi<ResendDomain>(env.RESEND_API_KEY, "GET", `/domains/${encodeURIComponent(row.resend_domain_id)}`);
  const touch = () => env.DB.prepare(`UPDATE mail_domain SET last_checked_at = ? WHERE company_id = ? AND domain = ?`).bind(at, row.company_id, row.domain).run();
  if (!got.ok && got.status !== 404) {
    await touch();
    return row;
  }
  // Gone at Resend (deleted there): as good as failed
  const records = got.ok ? parseRecords(row.domain, got.data) : storedRecords(row);
  const seen = got.ok ? evaluate(row.domain, got.data, records) : { sending: false, receiving: false };
  const next = got.ok ? nextState(row, seen, now) : { status: "failed" as const, receiving: false, justVerified: false, fail: true };

  if (next.fail) {
    if (got.ok) {
      const del = await resendApi(env.RESEND_API_KEY, "DELETE", `/domains/${encodeURIComponent(row.resend_domain_id)}`);
      if (!del.ok && del.status !== 404) {
        console.log("resend domain delete failed", del.status);
        await touch();
        return row;
      }
    }
    // Once (the status moves only from what we read)
    const moved = await env.DB.prepare(
      `UPDATE mail_domain SET status = 'failed', is_default = 0, resend_domain_id = NULL, receiving = 0, records = ?, last_checked_at = ?
       WHERE company_id = ? AND domain = ? AND status = ? AND resend_domain_id = ? RETURNING company_id`
    )
      // The same domain at Resend as we read: a row read earlier by the cron
      // never marks a domain added since then failed (nor orphans it)
      .bind(JSON.stringify(records), at, row.company_id, row.domain, row.status, row.resend_domain_id)
      .first();
    // A failed default isn't one: another takes over, as on removal (always
    // asked: nothing when there is a default, and a makeDefault meanwhile
    // can't leave the company without one)
    if (moved) await promoteDefaultMailDomain(env.DB, row.company_id).run().catch(() => null);
    // The founder hears about a setup that ran out of time (not about a
    // domain someone deleted at Resend after it worked)
    if (moved && row.status === "pending") await emailFounder(env, row, "failed");
    return getMailDomain(env.DB, row.company_id, row.domain);
  }

  // verified_at: when it was last verified (again after a failure or a
  // pause: an email test from before then doesn't count, mail-test.ts)
  const moved = await env.DB.prepare(
    `UPDATE mail_domain SET status = ?1, receiving = ?2, records = ?3, last_checked_at = ?4, verified_at = CASE WHEN ?5 IS NULL THEN verified_at WHEN status = 'verified' THEN COALESCE(verified_at, ?5) ELSE ?5 END
     WHERE company_id = ?6 AND domain = ?7 AND status = ?8 AND resend_domain_id = ?9 RETURNING company_id`
  )
    .bind(next.status, next.receiving ? 1 : 0, JSON.stringify(records), at, next.status === "verified" ? at : null, row.company_id, row.domain, row.status, row.resend_domain_id)
    .first();
  if (moved && next.justVerified) {
    // No default yet: this one may be it now (the website was put on its
    // domain while it waited for its records, so connectDomain passed it by)
    await promoteDefaultMailDomain(env.DB, row.company_id).run().catch(() => null);
    const isDefault = (await getMailDomain(env.DB, row.company_id, row.domain).catch(() => null))?.is_default ?? row.is_default;
    await emailFounder(env, { ...row, is_default: isDefault, receiving: next.receiving ? 1 : 0 }, "verified");
  }
  // Not done yet (sending, or receiving we asked for): verify again
  if (next.status === "pending" || (receivingPlanned({ ...row, records: JSON.stringify(records) }) && !next.receiving)) {
    await startVerify(env.RESEND_API_KEY, row.resend_domain_id);
  }
  return getMailDomain(env.DB, row.company_id, row.domain);
}

/** The cron (every 15 minutes): deletes at Resend that failed before
 *  (retryOrphans), pending domains, and verified ones whose receiving we
 *  asked for but isn't working yet (within the 72 hours). The longest
 *  unchecked first. */
export async function checkMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_URL">, now = Date.now()): Promise<void> {
  if (!env.RESEND_API_KEY) return;
  await retryOrphans(env).catch((e) => console.log("mail domain orphan retry failed", String(e).slice(0, 120)));
  const { results } = await env.DB.prepare(
    `SELECT * FROM mail_domain WHERE resend_domain_id IS NOT NULL
     AND (status = 'pending' OR (status = 'verified' AND receiving = 0 AND created_at > ?))
     ORDER BY COALESCE(last_checked_at, '') ASC LIMIT 20`
  )
    .bind(new Date(now - VERIFY_WINDOW_MS).toISOString())
    .all<MailDomainRow>();
  for (const row of results) {
    if (row.status === "verified" && !receivingPlanned(row)) continue;
    await checkMailDomain(env, row, now).catch((e) => console.log("mail domain check failed", String(e).slice(0, 120)));
  }
}

// --- EU companies' domains made in the US region (eu-mail.ts) ---

/** One EU company's email domain at Resend, and where Resend sends it from. */
export interface EuMailDomain {
  company_id: string;
  slug: string;
  domain: string;
  status: MailDomainStatus;
  receiving: number;
  resend_domain_id: string;
  /** Resend's region for it (us-east-1 when Resend names none), or null: Resend didn't answer */
  region: string | null;
  /** In another region than Resend's EU one: moveMailDomainToEu makes it there */
  move: boolean;
}

/** The admin's list (GET /admin/api/eu-mail-domains): every email domain of
 *  an EU company that has one at Resend, with Resend's region for it. Only
 *  reads: D1, and Resend's GET of each domain. */
export async function euMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY">): Promise<EuMailDomain[]> {
  const { results } = await env.DB.prepare(
    `SELECT m.company_id, c.slug, m.domain, m.status, m.receiving, m.resend_domain_id FROM mail_domain m JOIN "company" c ON c.id = m.company_id
     WHERE c.region = 'eu' AND m.resend_domain_id IS NOT NULL ORDER BY m.created_at LIMIT 200`
  ).all<Omit<EuMailDomain, "region" | "move">>();
  const out: EuMailDomain[] = [];
  for (const r of results || []) {
    const got = await resendApi<ResendDomain>(env.RESEND_API_KEY, "GET", `/domains/${encodeURIComponent(r.resend_domain_id)}`);
    const region = got.ok ? String(got.data?.region || "us-east-1") : null;
    out.push({ ...r, region, move: region !== null && region !== RESEND_EU_REGION });
  }
  return out;
}

/** What moveMailDomainToEu did, or would do (apply false). */
export type EuMove =
  | { ok: true; domain: string; company_id: string; from: string; dryRun: true; receiving: boolean; note: string }
  | { ok: true; domain: string; company_id: string; from: string; moved: true; records: MailRecord[]; note: string }
  | { ok: true; domain: string; company_id: string; already: true }
  | { ok: false; error: string; status: number };

/** Make one EU company's email domain again in Resend's EU region (POST
 *  /admin/api/eu-mail-domains {domain, apply}). A domain's region can't be
 *  changed at Resend: it is deleted and added again (resend.com/docs/
 *  dashboard/domains/regions). The new one has new DKIM keys (and, when it
 *  receives, an EU MX), so until the founder's DNS has the new records the
 *  domain is pending: the company sends from its shared address, and mail
 *  to the domain isn't delivered. The cron verifies it as any new domain
 *  (72 hours from now, the founder's email when verified). The old one goes
 *  first: two of one name make Resend sign with the old key (createAtResend).
 *  Without apply: only what it would do. */
export async function moveMailDomainToEu(env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">, domainInput: unknown, apply: boolean, now = Date.now()): Promise<EuMove> {
  const domain = String(domainInput || "").trim().toLowerCase().replace(/\.$/, "");
  if (!domain) return { ok: false, error: "domain: one email domain of an EU company", status: 400 };
  const row = await env.DB.prepare(`SELECT m.*, c.region AS company_region FROM mail_domain m JOIN "company" c ON c.id = m.company_id WHERE m.domain = ?`)
    .bind(domain)
    .first<MailDomainRow & { company_region: string | null }>();
  if (!row) return { ok: false, error: `${domain} isn't a company's email domain.`, status: 404 };
  if (row.company_region !== "eu") return { ok: false, error: `${domain} is a domain of a company outside the EU: it stays where it is.`, status: 409 };
  if (row.status === "failed" || !row.resend_domain_id) return { ok: false, error: `${domain} has no domain at Resend (${row.status}): a new set-up makes it in the EU.`, status: 409 };
  const oldId = row.resend_domain_id;
  const got = await resendApi<ResendDomain>(env.RESEND_API_KEY, "GET", `/domains/${encodeURIComponent(oldId)}`);
  if (!got.ok) return { ok: false, error: `Resend didn't show the domain (${got.status}): ${got.message}`, status: 502 };
  const from = String(got.data?.region || "us-east-1");
  if (from === RESEND_EU_REGION) return { ok: true, domain, company_id: row.company_id, already: true };
  const receive = row.receiving === 1 || receivingPlanned(row);
  const note = `New DNS records for ${domain} (new DKIM${receive ? ", and the MX: mail to the domain doesn't arrive until it points to the new one" : ""}): until they are in and verified, the company sends from its shared address. Tell the founder first; the cron verifies it within 72 hours, else it fails and the founder is emailed.`;
  if (!apply) return { ok: true, domain, company_id: row.company_id, from, dryRun: true, receiving: receive, note };

  const del = await resendApi(env.RESEND_API_KEY, "DELETE", `/domains/${encodeURIComponent(oldId)}`);
  if (!del.ok && del.status !== 404) return { ok: false, error: `Resend didn't delete the old domain (${del.status}): nothing changed.`, status: 502 };
  const body = { name: domain, region: RESEND_EU_REGION, capabilities: { sending: "enabled", receiving: receive ? "enabled" : "disabled" } };
  const made = await resendApi<ResendDomain>(env.RESEND_API_KEY, "POST", "/domains", body);
  const at = new Date(now).toISOString();
  if (!made.ok || !made.data?.id) {
    // The old one is gone: the row is failed, as when it expires (a new set-up makes it in the EU)
    await env.DB.prepare(`UPDATE mail_domain SET status = 'failed', is_default = 0, resend_domain_id = NULL, receiving = 0, last_checked_at = ? WHERE domain = ? AND resend_domain_id = ?`)
      .bind(at, domain, oldId)
      .run();
    await promoteDefaultMailDomain(env.DB, row.company_id).run().catch(() => null);
    return { ok: false, error: `The old domain was deleted, but Resend didn't make it in ${RESEND_EU_REGION}: ${made.ok ? "no domain id" : made.message}. ${domain} is failed now: setupEmail domain sets it up again (in the EU).`, status: 502 };
  }
  const newId = String(made.data.id).slice(0, 100);
  const records = parseRecords(domain, made.data);
  // The 72 hours start again; the default stays the default once verified
  const saved = await env.DB.prepare(
    `UPDATE mail_domain SET resend_domain_id = ?, records = ?, status = 'pending', receiving = 0, created_at = ?, last_checked_at = NULL WHERE domain = ? AND resend_domain_id = ?`
  )
    .bind(newId, JSON.stringify(records), at, domain, oldId)
    .run()
    .then((r) => r.meta.changes > 0);
  if (!saved) {
    await deleteAtResend(env, newId, domain);
    return { ok: false, error: `${domain} changed meanwhile: the new domain was deleted again. Look at it and try again.`, status: 409 };
  }
  await startVerify(env.RESEND_API_KEY, newId);
  return { ok: true, domain, company_id: row.company_id, from, moved: true, records, note };
}

// --- Emails to the founder ---

function domainPageUrl(env: { BETTER_AUTH_URL?: string }, companyId: string): string {
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  return `${base}/dashboard/${encodeURIComponent(companyId)}/domain?app=site`;
}

async function emailFounder(env: Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string }, row: MailDomainRow, what: "verified" | "failed" | "removed"): Promise<void> {
  try {
    const f = await env.DB.prepare(
      `SELECT u.email AS email, u.name AS user_name, c.name AS company_name, c.slug AS slug FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`
    )
      .bind(row.company_id)
      .first<{ email: string; user_name: string | null; company_name: string; slug: string }>();
    if (!f?.email) return;
    if (!(await reserveDailyCap(env.DB, "domain_email"))) {
      console.log("mail domain email skipped: daily cap");
      return;
    }
    const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
    const brand = await companyBrand(env.DB, row.company_id);
    const address = mailIdentity(f.slug, { ...row, status: "verified" }, brand).address;
    // Where the AI emails from without the own domain (brand.ts brandMail)
    const brandAddress = companyAddress(f.slug, brand);
    // The MX we asked for at the domain (added by Connect with Cloudflare or by hand)
    const mx = storedRecords(row).find((r) => isReceivingRecord(r, row.domain));
    const text =
      what === "removed"
        ? [
            `Hi ${first},`,
            "",
            `Email on ${row.domain} stayed paused for ${GATE_GRACE_DAYS} days (no saved card with auto-recharge or a monthly top-up), so we removed it. ${company(f.company_name)}'s AI emails from ${brandAddress}.`,
            ...(mx
              ? [
                  "",
                  `If you added this record to the DNS of ${row.domain}, please remove it now, or email to ${row.domain} will bounce:`,
                  `MX ${row.domain} -> ${mx.value}${typeof mx.priority === "number" ? ` (priority ${mx.priority})` : ""}`
                ]
              : []),
            "",
            "OpenPolsia"
          ]
        : what === "verified"
        ? [
            `Hi ${first},`,
            "",
            `${company(f.company_name)}'s AI can now send email from ${address}, or any other address at ${row.domain}.`,
            row.receiving === 1
              ? "Replies come straight back to it."
              : `Your own inbox for ${row.domain} stays as it is; replies to the AI still reach it.`,
            ...(row.is_default === 1
              ? []
              : [
                  `${(await appOnDomain(env.DB, row.company_id, row.domain)) ? `Apps on ${row.domain} send from it; the rest keeps` : `${company(f.company_name)} keeps`} sending from ${mailIdentity(f.slug, await verifiedMailDomain(env.DB, row.company_id), brand).address} until you ask your AI to make ${row.domain} the default.`
                ]),
            "",
            `Your domain page: ${domainPageUrl(env, row.company_id)}`,
            "",
            "OpenPolsia"
          ]
        : [
            `Hi ${first},`,
            "",
            `We couldn't find the email records for ${row.domain} within 72 hours, so we stopped setting it up. ${company(f.company_name)}'s AI keeps emailing from ${mailIdentity(f.slug, await verifiedMailDomain(env.DB, row.company_id), brand).address}.`,
            "",
            `You can try again on your domain page: ${domainPageUrl(env, row.company_id)}`,
            "",
            "OpenPolsia"
          ];
    await sendPlatformEmail(
      env.RESEND_API_KEY,
      {
        brand,
        to: f.email,
        subject: what === "verified" ? `${address} is ready` : what === "removed" ? `Email on ${row.domain} was removed` : `Email on ${row.domain} isn't set up`,
        text: text.join("\n"),
        look: { links: [{ url: domainPageUrl(env, row.company_id), button: "Your domain page" }] }
      },
      `mail-domain-${what}-${row.domain}-${row.created_at}`
    );
  } catch (e) {
    console.log("mail domain email failed", String(e).slice(0, 120));
  }
}

const company = (name: string) => name || "Your company";

/** The founder hears that email on the company's own domains is paused
 *  (mailDomainGate), and until when. True when it is done: sent, or
 *  nothing to say (no verified domain: a pending one isn't paused for
 *  anyone); false to try again (the daily cap, Resend failed). */
async function emailPaused(env: Pick<Env, "DB" | "RESEND_API_KEY"> & { BETTER_AUTH_URL?: string }, companyId: string, pausedAt: string): Promise<boolean> {
  try {
    const f = await env.DB.prepare(
      `SELECT u.email AS email, u.name AS user_name, c.name AS company_name, c.slug AS slug FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`
    )
      .bind(companyId)
      .first<{ email: string; user_name: string | null; company_name: string; slug: string }>();
    const rows = (await listMailDomains(env.DB, companyId)).filter((r) => r.status === "verified");
    if (!f?.email || !rows.length || undeliverable(f.email)) return true;
    // At most a few tries a day (an address Resend keeps refusing doesn't eat the shared cap)
    if (!env.RESEND_API_KEY || !(await reserveDailyLimit(env.DB, `mail_pause_warn:${companyId}`, PAUSE_WARN_TRIES_PER_DAY))) return false;
    if (!(await reserveDailyCap(env.DB, "domain_email"))) {
      console.log("mail domain email skipped: daily cap");
      return false;
    }
    const first = (f.user_name || "").trim().split(/\s+/)[0] || "there";
    const brand = await companyBrand(env.DB, companyId);
    const domains = rows.map((r) => r.domain).join(", ");
    const day = new Date(Date.parse(pausedAt) + GATE_GRACE_DAYS * DAY_MS).toISOString().slice(0, 10);
    const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
    const text = [
      `Hi ${first},`,
      "",
      `${company(f.company_name)}'s AI stopped emailing from ${domains}: there is no saved card with auto-recharge or a monthly top-up anymore. It emails from ${companyAddress(f.slug, brand)} meanwhile.${rows.some((r) => r.receiving === 1) ? " Email to the domain still arrives." : ""}`,
      "",
      `Add one on the billing page and it is back within 15 minutes: ${base}/billing`,
      `Otherwise email on ${domains} is removed on ${day}.`,
      "",
      "OpenPolsia"
    ];
    return await sendPlatformEmail(env.RESEND_API_KEY, { brand, to: f.email, subject: `Email on ${rows[0].domain}${rows.length > 1 ? " and more" : ""} is paused`, text: text.join("\n"), look: { links: [{ url: `${base}/billing`, button: "Open billing" }] } }, `mail-domain-paused-${companyId}-${pausedAt}`);
  } catch (e) {
    console.log("mail domain email failed", String(e).slice(0, 120));
    return false;
  }
}


// --- Inbound: which company a recipient belongs to ---

/** The companies whose verified, receiving email domain is one of these
 *  addresses' domains (pending, failed and receiving-off rows never get
 *  mail). One row per company, with the first of the addresses on its
 *  domains (in the order given: To before Cc), whatever its part before
 *  the @: every address on a receiving domain arrives, and the routing
 *  rules (mail-routes.ts) decide where it goes. */
export async function companiesForRecipients(db: D1Database, addresses: string[]): Promise<{ company_id: string; domain: string; local_part: string; address: string }[]> {
  const byDomain = new Map<string, string>();
  for (const a of addresses) {
    const addr = String(a || "").trim().toLowerCase();
    const at = addr.lastIndexOf("@");
    if (at < 1) continue;
    const domain = addr.slice(at + 1);
    if (domain && !byDomain.has(domain)) byDomain.set(domain, addr);
  }
  const domains = [...byDomain.keys()].slice(0, 20);
  if (!domains.length) return [];
  const { results } = await db
    .prepare(
      `SELECT company_id, domain, local_part FROM mail_domain WHERE status = 'verified' AND receiving = 1 AND domain IN (${domains.map(() => "?").join(", ")})`
    )
    .bind(...domains)
    .all<{ company_id: string; domain: string; local_part: string }>();
  const order = (d: string) => domains.indexOf(d);
  const seen = new Set<string>();
  return [...results]
    .sort((a, b) => order(a.domain) - order(b.domain))
    .filter((r) => (seen.has(r.company_id) ? false : (seen.add(r.company_id), true)))
    .map((r) => ({ ...r, address: byDomain.get(r.domain)! }));
}

// --- Admin ---

/** Domains that use a slot at Resend (failed ones were deleted there), and
 *  what the plan allows (resendDomainUse). */
export async function mailDomainCount(env: Pick<Env, "DB"> & Partial<Pick<Env, "RESEND_DOMAIN_LIMIT">>): Promise<{ atResend: number; verified: number; used: number; limit: number; warn: boolean }> {
  const u = await resendDomainUse(env);
  return { atResend: u.companies, verified: u.verified, used: u.used, limit: u.limit, warn: u.used >= u.warnAt };
}

// --- Connect with Cloudflare: which records to add ---

/** A DNS record that exists already (from Cloudflare's API). */
export interface ExistingRecord {
  type: string;
  name: string;
  content: string;
  priority?: number;
}

const same = (want: MailRecord, r: ExistingRecord) =>
  r.type.toUpperCase() === want.type &&
  (want.type === "TXT" ? txtContent(r.content) === want.value : hostValue(r.content) === want.value);

/** Which of Resend's records to make, which are there already, and which
 *  we leave (something else is at that name). Never touched: the domain's
 *  own records (only the receiving MX goes at the domain, and only when it
 *  has no MX at all), an existing SPF, DKIM or DMARC value (never a second
 *  one), a CNAME, or an MX at the send name. Those are left for the
 *  founder, with the reason. */
export function planMailRecords(
  domain: string,
  wanted: MailRecord[],
  existingAt: (fqdn: string) => ExistingRecord[]
): { create: MailRecord[]; done: MailRecord[]; left: { record: MailRecord; why: string }[] } {
  const out = { create: [] as MailRecord[], done: [] as MailRecord[], left: [] as { record: MailRecord; why: string }[] };
  for (const w of wanted) {
    const here = existingAt(w.fqdn).filter((r) => String(r.name).toLowerCase().replace(/\.$/, "") === w.fqdn);
    if (here.some((r) => same(w, r))) {
      out.done.push(w);
      continue;
    }
    if (w.fqdn === domain) {
      if (!isReceivingRecord(w, domain)) out.left.push({ record: w, why: "We don't change records of the domain itself." });
      else if (here.some((r) => r.type.toUpperCase() === "MX")) out.left.push({ record: w, why: "The domain has its own email (MX): we leave it." });
      else out.create.push(w);
      continue;
    }
    const isSpf = (v: string) => /^v=spf1\b/i.test(v);
    const clash =
      (w.type === "CNAME" && here.length > 0) ||
      here.some((r) => r.type.toUpperCase() === "CNAME") ||
      (w.type === "MX" && here.some((r) => r.type.toUpperCase() === "MX")) ||
      (w.type === "TXT" && isSpf(w.value) && here.some((r) => r.type.toUpperCase() === "TXT" && isSpf(txtContent(r.content)))) ||
      (w.type === "TXT" && /_domainkey\./.test(w.fqdn) && here.some((r) => r.type.toUpperCase() === "TXT")) ||
      // One DMARC policy per domain: never a second one
      (w.type === "TXT" && (/^_dmarc\./.test(w.fqdn) || /^v=DMARC1\b/i.test(w.value)) && here.some((r) => r.type.toUpperCase() === "TXT"));
    if (clash) out.left.push({ record: w, why: `There's already a ${String(here[0]?.type || "DNS").toUpperCase()} record at ${w.fqdn}: we left it.` });
    else out.create.push(w);
  }
  return out;
}

// --- The domain page ---

export interface MailDomainView {
  domain: string;
  address: string;
  localPart: string;
  /** The company's default sending domain */
  isDefault: boolean;
  status: MailDomainStatus;
  receiving: boolean;
  /** We asked for receiving (the domain had no email of its own) */
  receivingPlanned: boolean;
  verifiedAt: string | null;
  checkedAt: string | null;
  /** When an unverified domain is given up */
  giveUpAt: string | null;
  /** Paused (the owner lost the gate: mailDomainGate): the day it is removed */
  removeOn: string | null;
  provider: { key: ProviderKey; name: string; helpUrl: string | null; open?: string };
  labels: { type: string; name: string; value: string };
  /** The records as the founder types them at their provider */
  records: { purpose: string; type: string; name: string; value: string; priority?: number; ok: boolean; note?: string }[];
}

/** Everything the domain page shows (the provider from live DNS).
 *  removeOn: mailRemoveOn of the company (paused). */
export async function mailDomainView(row: MailDomainRow, slug: string, removeOn: string | null = null): Promise<MailDomainView> {
  const z = await findZone(row.domain).catch(() => ({ zone: row.domain, found: false, nameservers: [] as string[] }));
  const p = PROVIDERS[detectProvider(z.nameservers)] || PROVIDERS.other;
  const recs = storedRecords(row);
  return {
    domain: row.domain,
    address: mailIdentity(slug, { ...row, status: "verified" }).address,
    localPart: row.local_part,
    isDefault: row.is_default === 1,
    status: row.status,
    receiving: row.receiving === 1,
    receivingPlanned: recs.some((r) => isReceivingRecord(r, row.domain)),
    verifiedAt: row.verified_at,
    checkedAt: row.last_checked_at,
    giveUpAt: row.status === "pending" ? new Date(Date.parse(row.created_at) + VERIFY_WINDOW_MS).toISOString() : null,
    // A pending domain sends nothing yet: nothing of it is paused
    removeOn: row.status === "verified" ? removeOn : null,
    provider: { key: p.key, name: p.name, helpUrl: p.helpUrl, open: p.open },
    labels: p.labels,
    records: recs.map((r) => ({
      purpose: r.purpose,
      type: r.type,
      name: nameField(r.fqdn, row.domain, p),
      value: r.type !== "TXT" && p.valueDot ? r.value + "." : r.value,
      ...(typeof r.priority === "number" ? { priority: r.priority } : {}),
      ok: r.status === "verified",
      ...(isReceivingRecord(r, row.domain) ? { note: "Brings email for this domain to the AI." } : {})
    }))
  };
}
