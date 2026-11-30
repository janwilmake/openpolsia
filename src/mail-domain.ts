// Email on the founder's own domain (hello@example.com), sending and
// receiving through Resend. Company plan only, one email domain per company.
//
// 1. Set up (domain page, mail-domain-routes.ts): the founder picks the
//    domain itself (example.com; www. is dropped, other subdomains are
//    refused) and the part before the @ (hello by default). The row is
//    claimed in D1 first (one per company, one company per domain), then the
//    domain is created at Resend. Receiving is asked for only when the
//    domain has no MX records at all: a domain with its own mail (Google
//    Workspace, ...) keeps it, and replies reach the AI through Reply-To
//    (<slug>@openpolsia.com, see mailIdentity in mail.ts).
// 2. The records Resend asks for (DKIM, the SPF records of the send
//    subdomain, and the MX at the domain when receiving) are added with
//    Connect with Cloudflare (purpose "mail", domain-cloudflare.ts; never over
//    an existing record, never the domain's own MX or SPF) or by hand from
//    the list on the domain page (the provider's own field names).
// 3. Every 15 minutes (checkMailDomains) a pending domain is checked at
//    Resend and verification is started again. Verified: the founder gets
//    an email, and the AI sends from the new address. Not verified within
//    72 hours: deleted at Resend (an unverified domain uses a slot of the
//    Resend plan too), marked failed, and the founder gets an email.
// 4. Plan ended or company deleted: deleted at Resend and here
//    (releaseUserMailDomains, sweepMailDomains, removeMailDomain); the
//    company falls back to <slug>@openpolsia.com.
// 5. Resend's domain limit reached: the founder sees "temporarily
//    unavailable", the owner gets an alert (owner-alert.ts).
// Inbound mail on these domains: inbound-mail.ts (Resend webhook).

import type { Env } from "./types";
import { normalizeHostname } from "./domains";
import { findZone, mxHosts } from "./domain-dns";
import { detectProvider, nameField, PROVIDERS, type ProviderKey } from "./domain-guide";
import { reserveDailyCap } from "./caps";
import { mailIdentity, sendPlatformEmail } from "./mail";
import { alertOwner } from "./owner-alert";

const RESEND = "https://api.resend.com";
const HOUR = 3600_000;
/** Give up on a domain that isn't verified this long after it was added */
export const VERIFY_WINDOW_MS = 72 * HOUR;
/** The daily report warns at this many domains at Resend (Pro plan: 10) */
export const MAIL_DOMAIN_WARN_AT = 8;
export const DEFAULT_LOCAL_PART = "hello";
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
  status: MailDomainStatus;
  receiving: number;
  records: string | null;
  created_at: string;
  verified_at: string | null;
  last_checked_at: string | null;
}

// --- Input ---

/** The part before the @: lowercase letters, digits, dots, hyphens and
 *  underscores, starting and ending with a letter or digit. */
export function cleanLocalPart(input: unknown): { localPart: string } | { error: string } {
  if (input === undefined || input === null || input === "") return { localPart: DEFAULT_LOCAL_PART };
  const s = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!s || s.length > 32 || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(s) || s.includes("..")) {
    return { error: "Use letters, numbers, dots or hyphens before the @, for example hello." };
  }
  return { localPart: s };
}

/** The domain the founder typed, as the email domain: the domain itself
 *  (www. dropped). A subdomain is refused, so every record name is plain
 *  (send.example.com, not send.mail.example.com). DNS decides what the
 *  domain is (example.co.uk too). */
export async function cleanMailDomain(input: unknown): Promise<{ domain: string } | { error: string }> {
  const n = normalizeHostname(input);
  if ("error" in n) return { error: n.error.replace(/www\.mybusiness\.com/g, "mybusiness.com") };
  const z = await findZone(n.hostname);
  if (!z.found) return { error: `We can't find ${z.zone} in DNS. Check the spelling.` };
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
      body: body === undefined ? undefined : JSON.stringify(body)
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

export async function getMailDomain(db: D1Database, companyId: string): Promise<MailDomainRow | null> {
  return db.prepare(`SELECT * FROM mail_domain WHERE company_id = ?`).bind(companyId).first<MailDomainRow>();
}

/** SQL: company ?1 is active and its owner subscribed (trial or paid), as
 *  for website domains (domains.ts), checked again inside the INSERT. */
const ELIGIBLE_SQL = `EXISTS (SELECT 1 FROM "company" c JOIN user_billing b ON b.user_id = c.user_id
  WHERE c.id = ?1 AND c.active = 1 AND b.subscription_status = 'active')`;

type Fail = { ok: false; error: string; status: number };

/** Add the company's email domain: claim the row, create the domain at
 *  Resend (receiving only when the domain has no MX), start verification.
 *  A failed row of this company is replaced; one of another company frees
 *  the domain (it never got verified). */
export async function createMailDomain(
  env: Pick<Env, "DB" | "RESEND_API_KEY" | "ADMIN_EMAILS">,
  companyId: string,
  input: { domain?: unknown; localPart?: unknown }
): Promise<{ ok: true; row: MailDomainRow } | Fail> {
  const lp = cleanLocalPart(input.localPart);
  if ("error" in lp) return { ok: false, error: lp.error, status: 400 };
  const d = await cleanMailDomain(input.domain);
  if ("error" in d) return { ok: false, error: d.error, status: 400 };
  const domain = d.domain;
  if (!env.RESEND_API_KEY) return { ok: false, error: UNAVAILABLE, status: 503 };

  const mine = await getMailDomain(env.DB, companyId);
  if (mine && mine.status !== "failed") return { ok: false, error: `Remove ${mine.domain} first.`, status: 409 };
  const taken = await env.DB.prepare(`SELECT company_id, status FROM mail_domain WHERE domain = ?`).bind(domain).first<{ company_id: string; status: string }>();
  if (taken && taken.company_id !== companyId) {
    if (taken.status !== "failed") return { ok: false, error: "That domain is already used for email by another company.", status: 409 };
    await env.DB.prepare(`DELETE FROM mail_domain WHERE domain = ? AND status = 'failed'`).bind(domain).run();
  }
  if (mine) await env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND status = 'failed'`).bind(companyId).run();

  // Receiving only on a domain without any mail of its own; when DNS gives
  // no clear answer, the domain is left alone too
  const mx = await mxHosts(domain);
  const receive = mx !== null && mx.length === 0;

  const now = new Date().toISOString();
  try {
    const claimed = await env.DB.prepare(
      `INSERT INTO mail_domain (company_id, domain, local_part, status, receiving, created_at)
       SELECT ?1, ?2, ?3, 'pending', 0, ?4 WHERE ${ELIGIBLE_SQL}`
    )
      .bind(companyId, domain, lp.localPart, now)
      .run();
    if (!claimed.meta.changes) return { ok: false, error: "Email on your own domain is available for active companies on the Company plan.", status: 403 };
  } catch (e) {
    if (/UNIQUE|constraint/i.test(String(e))) return { ok: false, error: "That domain is already used for email by another company.", status: 409 };
    throw e;
  }

  const created = await resendApi<ResendDomain>(env.RESEND_API_KEY, "POST", "/domains", {
    name: domain,
    capabilities: { sending: "enabled", receiving: receive ? "enabled" : "disabled" }
  });
  if (!created.ok || !created.data?.id) {
    await env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND resend_domain_id IS NULL`).bind(companyId).run();
    const message = created.ok ? "no domain id" : created.message;
    const status = created.ok ? 502 : created.status;
    if (isDomainLimitError(status, message)) {
      await alertOwner(
        env,
        "mail_domain_limit",
        "⚠️ Resend domain limit reached",
        `<p>A founder tried to set up email on their own domain, but Resend refused: the plan's domains are all used. Upgrade the Resend plan or add the domains add-on.</p><p>Resend said: ${escapeText(message)}</p>`
      ).catch((e) => console.error("mail domain limit alert failed", String(e).slice(0, 120)));
      return { ok: false, error: UNAVAILABLE, status: 503 };
    }
    console.log("resend domain create failed", status, message.slice(0, 120));
    if (/registered already|already (been )?registered/i.test(message)) {
      return { ok: false, error: `${domain} is already set up for email at Resend elsewhere. Remove it there first.`, status: 409 };
    }
    return { ok: false, error: "Resend couldn't add the domain right now. Please try again later.", status: 502 };
  }
  const records = parseRecords(domain, created.data);
  await env.DB.prepare(`UPDATE mail_domain SET resend_domain_id = ?, records = ? WHERE company_id = ?`)
    .bind(String(created.data.id).slice(0, 100), JSON.stringify(records), companyId)
    .run();
  // Start Resend's verification (it stays not_started otherwise); the
  // records usually aren't there yet, the cron starts it again
  await startVerify(env.RESEND_API_KEY, String(created.data.id));
  return { ok: true, row: (await getMailDomain(env.DB, companyId))! };
}

/** Ask Resend to check the domain's records again (asynchronous at Resend). */
export async function startVerify(key: string, id: string): Promise<void> {
  const r = await resendApi(key, "POST", `/domains/${encodeURIComponent(id)}/verify`);
  if (!r.ok) console.log("resend domain verify failed", r.status);
}

/** Change the part before the @ (any time; the domain stays). */
export async function setLocalPart(db: D1Database, companyId: string, input: unknown): Promise<{ ok: true } | Fail> {
  const lp = cleanLocalPart(input);
  if ("error" in lp) return { ok: false, error: lp.error, status: 400 };
  const r = await db.prepare(`UPDATE mail_domain SET local_part = ? WHERE company_id = ?`).bind(lp.localPart, companyId).run();
  return r.meta.changes ? { ok: true } : { ok: false, error: "Set up your email domain first.", status: 404 };
}

/** Delete the company's email domain at Resend and here. `force`: the row
 *  goes even when Resend fails (plan ended, company deleted; logged). */
export async function removeMailDomain(env: Pick<Env, "DB" | "RESEND_API_KEY">, companyId: string, force = false): Promise<{ ok: true } | Fail> {
  const row = await getMailDomain(env.DB, companyId);
  if (!row) return { ok: true };
  if (row.resend_domain_id) {
    const r = await resendApi(env.RESEND_API_KEY, "DELETE", `/domains/${encodeURIComponent(row.resend_domain_id)}`);
    if (!r.ok && r.status !== 404) {
      console.log("resend domain delete failed", r.status, force ? "(row removed anyway)" : "");
      if (!force) return { ok: false, error: "Resend couldn't remove the domain right now. Please try again.", status: 502 };
    }
  }
  await env.DB.prepare(`DELETE FROM mail_domain WHERE company_id = ? AND domain = ?`).bind(companyId, row.domain).run();
  return { ok: true };
}

/** Every email domain of a user's companies (subscription ended). */
export async function releaseUserMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY">, userId: string): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT m.company_id FROM mail_domain m JOIN "company" c ON c.id = m.company_id WHERE c.user_id = ?`)
    .bind(userId)
    .all<{ company_id: string }>();
  for (const r of results) await removeMailDomain(env, r.company_id, true);
  return results.length;
}

/** Daily: email domains of deleted companies, or of companies whose owner
 *  has no Company plan any more. past_due keeps it (Stripe is still trying
 *  the payment; the subscription.deleted webhook releases it), as for
 *  website domains (sweepDomains in domains.ts). A subscriber's inactive
 *  company keeps it too. */
export async function sweepMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY">): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT m.company_id FROM mail_domain m
     LEFT JOIN "company" c ON c.id = m.company_id
     LEFT JOIN user_billing b ON b.user_id = c.user_id
     WHERE c.id IS NULL OR COALESCE(b.subscription_status, 'none') NOT IN ('active', 'past_due')`
  ).all<{ company_id: string }>();
  for (const r of results) await removeMailDomain(env, r.company_id, true);
  if (results.length) console.log("mail domains released", results.length);
  return results.length;
}

// --- Checking ---

/** Check one domain at Resend now: store the records' status, move the
 *  state (verified: email the founder; 72 hours without: delete at Resend,
 *  failed, email the founder) and start verification again while needed. */
export async function checkMailDomain(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_URL">, row: MailDomainRow, now = Date.now()): Promise<MailDomainRow | null> {
  if (!row.resend_domain_id || row.status === "failed") return row;
  const at = new Date(now).toISOString();
  const got = await resendApi<ResendDomain>(env.RESEND_API_KEY, "GET", `/domains/${encodeURIComponent(row.resend_domain_id)}`);
  if (!got.ok && got.status !== 404) {
    await env.DB.prepare(`UPDATE mail_domain SET last_checked_at = ? WHERE company_id = ?`).bind(at, row.company_id).run();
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
        await env.DB.prepare(`UPDATE mail_domain SET last_checked_at = ? WHERE company_id = ?`).bind(at, row.company_id).run();
        return row;
      }
    }
    // Once (the status moves only from what we read)
    const moved = await env.DB.prepare(
      `UPDATE mail_domain SET status = 'failed', resend_domain_id = NULL, receiving = 0, records = ?, last_checked_at = ? WHERE company_id = ? AND status = ? RETURNING company_id`
    )
      .bind(JSON.stringify(records), at, row.company_id, row.status)
      .first();
    // The founder hears about a setup that ran out of time (not about a
    // domain someone deleted at Resend after it worked)
    if (moved && row.status === "pending") await emailFounder(env, row, "failed");
    return getMailDomain(env.DB, row.company_id);
  }

  const moved = await env.DB.prepare(
    `UPDATE mail_domain SET status = ?, receiving = ?, records = ?, last_checked_at = ?, verified_at = COALESCE(verified_at, ?)
     WHERE company_id = ? AND status = ? AND resend_domain_id = ? RETURNING company_id`
  )
    .bind(next.status, next.receiving ? 1 : 0, JSON.stringify(records), at, next.status === "verified" ? at : null, row.company_id, row.status, row.resend_domain_id)
    .first();
  if (moved && next.justVerified) await emailFounder(env, { ...row, receiving: next.receiving ? 1 : 0 }, "verified");
  // Not done yet (sending, or receiving we asked for): verify again
  if (next.status === "pending" || (receivingPlanned({ ...row, records: JSON.stringify(records) }) && !next.receiving)) {
    await startVerify(env.RESEND_API_KEY, row.resend_domain_id);
  }
  return getMailDomain(env.DB, row.company_id);
}

/** The cron (every 15 minutes): pending domains, and verified ones whose
 *  receiving we asked for but isn't working yet (within the 72 hours). The
 *  longest unchecked first. */
export async function checkMailDomains(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_URL">, now = Date.now()): Promise<void> {
  if (!env.RESEND_API_KEY) return;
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

// --- Emails to the founder ---

function domainPageUrl(env: Pick<Env, "BETTER_AUTH_URL">, companyId: string): string {
  const base = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  return `${base}/dashboard/${encodeURIComponent(companyId)}/domain?app=site`;
}

async function emailFounder(env: Pick<Env, "DB" | "RESEND_API_KEY" | "BETTER_AUTH_URL">, row: MailDomainRow, what: "verified" | "failed"): Promise<void> {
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
    const address = mailIdentity(f.slug, { ...row, status: "verified" }).address;
    const text =
      what === "verified"
        ? [
            `Hi ${first},`,
            "",
            `${company(f.company_name)}'s AI now sends its email from ${address}.`,
            row.receiving === 1
              ? "Replies come straight back to it."
              : `Your own inbox for ${row.domain} stays as it is; replies to the AI still reach it.`,
            "",
            `Your domain page: ${domainPageUrl(env, row.company_id)}`,
            "",
            "OpenPolsia"
          ]
        : [
            `Hi ${first},`,
            "",
            `We couldn't find the email records for ${row.domain} within 72 hours, so we stopped setting it up. ${company(f.company_name)}'s AI keeps emailing from ${f.slug}@openpolsia.com.`,
            "",
            `You can try again on your domain page: ${domainPageUrl(env, row.company_id)}`,
            "",
            "OpenPolsia"
          ];
    await sendPlatformEmail(
      env.RESEND_API_KEY,
      { to: f.email, subject: what === "verified" ? `${address} is ready` : `Email on ${row.domain} isn't set up`, text: text.join("\n") },
      `mail-domain-${what}-${row.domain}-${row.created_at}`
    );
  } catch (e) {
    console.log("mail domain email failed", String(e).slice(0, 120));
  }
}

const company = (name: string) => name || "Your company";

function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// --- Inbound: which company a recipient belongs to ---

/** The companies whose verified, receiving email domain is one of these
 *  addresses' domains (pending, failed and receiving-off rows never get
 *  mail). One row per company. */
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
  return results.map((r) => ({ ...r, address: byDomain.get(r.domain)! }));
}

// --- Admin ---

/** Domains that use a slot at Resend (failed ones were deleted there). */
export async function mailDomainCount(db: D1Database): Promise<{ atResend: number; verified: number }> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END), 0) AS v FROM mail_domain WHERE resend_domain_id IS NOT NULL`
    )
    .first<{ n: number; v: number }>();
  return { atResend: r?.n ?? 0, verified: r?.v ?? 0 };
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
 *  has no MX at all), an existing SPF or DKIM value, a CNAME, or an MX at
 *  the send name. Those are left for the founder, with the reason. */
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
      (w.type === "TXT" && /_domainkey\./.test(w.fqdn) && here.some((r) => r.type.toUpperCase() === "TXT"));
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
  status: MailDomainStatus;
  receiving: boolean;
  /** We asked for receiving (the domain had no email of its own) */
  receivingPlanned: boolean;
  verifiedAt: string | null;
  checkedAt: string | null;
  /** When an unverified domain is given up */
  giveUpAt: string | null;
  provider: { key: ProviderKey; name: string; helpUrl: string | null; open?: string };
  labels: { type: string; name: string; value: string };
  /** The records as the founder types them at their provider */
  records: { purpose: string; type: string; name: string; value: string; priority?: number; ok: boolean; note?: string }[];
}

/** Everything the domain page shows (the provider from live DNS). */
export async function mailDomainView(row: MailDomainRow, slug: string): Promise<MailDomainView> {
  const z = await findZone(row.domain).catch(() => ({ zone: row.domain, found: false, nameservers: [] as string[] }));
  const p = PROVIDERS[detectProvider(z.nameservers)] || PROVIDERS.other;
  const recs = storedRecords(row);
  return {
    domain: row.domain,
    address: mailIdentity(slug, { ...row, status: "verified" }).address,
    localPart: row.local_part,
    status: row.status,
    receiving: row.receiving === 1,
    receivingPlanned: recs.some((r) => isReceivingRecord(r, row.domain)),
    verifiedAt: row.verified_at,
    checkedAt: row.last_checked_at,
    giveUpAt: row.status === "pending" ? new Date(Date.parse(row.created_at) + VERIFY_WINDOW_MS).toISOString() : null,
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
