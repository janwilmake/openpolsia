// Sending email from a company address through Resend. Used by the AI's
// sendMail tool, approved email_reply cards and the replies to the founder's
// own emails. Every sent email is stored in the company's email table, with
// the address it really went out from.
//
// The address (mailIdentity, resolveFrom): with no `from` asked for, the
// default: <local>@<default domain> once the company's default email domain
// (is_default: its first, unless that is only another app's domain, or the
// one the founder made the default; mail-domain.ts) is verified at Resend,
// else the address on its brand's mail domain (brand.ts brandMail):
// <slug>@openpolsia.app, or <slug>@firmkit.cloud for a Firmkit company.
// Never another verified domain by itself: a domain set up for one app
// doesn't become everyone's sender.
// An app's default is on the domain it is served from when that is one of
// the verified domains (appMailRows). A `from` may be any address on one of the company's
// verified own domains (checkLocalPart: a plain ASCII subset, no reserved
// or platform names), or one of the company's own brand addresses
// (<slug>@openpolsia.app, <slug>@firmkit.cloud: both receive); never
// another address on a shared domain (openpolsia.app, firmkit.cloud,
// openpolsia.com, firmkit.ai). On an own domain without receiving (it has
// its own mail, e.g. Google Workspace) Reply-To is the brand address, so
// replies still reach the AI; with receiving there is no Reply-To. A reply
// to a customer goes out from the address the customer wrote to, when that
// is on a verified own domain (replyFromFor).
//
// A brand's sending domain that Resend refuses as not verified (a Firmkit
// domain whose records are gone): sendMail, reply cards (sendCompanyEmail)
// and platform mail (sendPlatformEmail) go out once more from OpenPolsia's
// address (<slug>@openpolsia.app, noreply@openpolsia.com), and the log says
// so. Both brands' company addresses receive, so replies still reach the AI.
// App email, newsletters, forwards and notices don't fall back: they fail
// like any other refusal.
//
// The daily limit is reserved in the company's SQLite before the send (one
// synchronous UPDATE ... WHERE n < limit), so two sends running at the same
// time can't both take the last place. A failed send gives its place back.
// The limit is the company's, whatever address a mail goes out from.
// The same table (mail_quota) holds other daily per-company counts (app
// visits, Git commits and links).
//
// No cold email (outreach.ts): before any of this, recipientGate refuses
// someone who never wrote to the company, signed up or contacted the
// founder elsewhere.
//
// A reply to a copy of someone's own mailbox (copied-mail.ts) is refused:
// its recipient and subject answer a received copy, or its card's
// inReplyToEmailId is a copy.
import { late } from "../../late";
import { requireResend } from "../../platform/dpa-waits";
import { sha256Hex } from "../../platform/encode";
import type { Env } from "../../platform/types";
import { GATE_GRACE_DAYS } from "../../platform/pricing";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { recordDomain, recordRefused, recordSent } from "./mail-record";
import { COMPANY_MAIL_KIND, countCompanyMailSent, optOutExtras, recipientGate } from "./outreach";

import { companyAddress, companyAddresses, PLATFORM_DOMAINS, SITES_DOMAINS } from "../../platform/hosts";
import { DEFAULT_BRAND, brandMail, brandText, companyBrand, type Brand } from "../../platform/brand";
import type { LaidOutHtml, Look } from "../../platform/email-layout";
import { firstAddress, singleAddress } from "./address";
import { copyRefusal, repliedCopy } from "./copied-mail";

/** Max emails a day per company (AI email and approved replies), to protect
 *  deliverability for all. */
export const DAILY_EMAIL_LIMIT = 20;

export const MAIL_QUOTA_TABLE_SQL = `CREATE TABLE IF NOT EXISTS mail_quota (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
)`;

export interface MailSender {
  sql: any;
  resendApiKey: string;
  companySlug: string;
  companyName: string;
  /** Eval companies (evals.ts): the email is stored as sent but never
   *  leaves OpenPolsia */
  mailDryRun?: boolean;
  /** With both: the company's own email domain is used once verified, and
   *  the company's brand is read when not given */
  db?: D1Database;
  companyId?: string;
  /** The company's brand (company.brand): its address's mail domain */
  brand?: Brand;
  /** The founder's address (mail to it always goes); else read from D1
   *  when needed */
  userEmail?: string;
  /** outreach.ts: the opt-out link's secret, the lists' hash key */
  env?: Partial<Pick<Env, "BETTER_AUTH_SECRET" | "OUTREACH_HASH_KEY">>;
}

/** The company's own email domain as mail_domain stores it (mail-domain.ts). */
export interface MailDomainIdentityRow {
  domain: string;
  local_part: string;
  status: string;
  receiving: number;
  /** 1: the company's default sending domain (senderRow) */
  is_default?: number;
}

/** The row the company sends from when it asks for no address: its
 *  verified default domain, else null (its brand's shared address). */
export function senderRow<T extends MailDomainIdentityRow>(rows: readonly T[]): T | null {
  return rows.find((r) => r.is_default === 1 && r.status === "verified" && r.domain && r.local_part) || null;
}

/** verifiedMailDomains' answer: the rows, and when the company's email is
 *  paused (the owner lost the gate: mail-domain.ts mailDomainGate) the
 *  verified domains it holds back and the day they are removed (then the
 *  rows are []). */
export type VerifiedMailDomains = MailDomainIdentityRow[] & { paused?: { domains: string[]; removeOn: string } };

/** Days paused email on own domains waits before it is removed (pricing.ts GATE_GRACE_DAYS). */
const PAUSE_DAYS_MS = GATE_GRACE_DAYS * 86_400_000;

/** The From address and Reply-To for a company: the own domain only once
 *  verified, else the address on the brand's mail domain; Reply-To (the
 *  brand's address) only when replies can't come back to the own domain. */
export function mailIdentity(slug: string, row: MailDomainIdentityRow | null, brand: Brand = DEFAULT_BRAND): { address: string; replyTo: string | null } {
  const platform = companyAddress(slug, brand);
  if (!row || row.status !== "verified" || !row.domain || !row.local_part) return { address: platform, replyTo: null };
  return { address: `${row.local_part}@${row.domain}`, replyTo: row.receiving === 1 ? null : platform };
}

/** The longest part before the @ (RFC 5321 allows 64). */
export const LOCAL_PART_MAX = 64;

/** Parts before the @ nobody sends from: the domain operator's addresses
 *  (RFC 2142: postmaster, abuse, hostmaster) and the mail system's own
 *  (mailer-daemon, root). Mail from them reads as a notice of the mail
 *  system (a bounce, an abuse report), which phishing likes to imitate.
 *  Mail TO them still arrives (the routing rules decide where it goes). */
export const RESERVED_LOCAL_PARTS: readonly string[] = ["postmaster", "abuse", "hostmaster", "mailer-daemon", "root"];

/** The part before the @ as a company may send from it, or why not:
 *  lowercase ASCII letters, digits, dots, hyphens and underscores, starting
 *  and ending with a letter or digit, no two dots in a row, at most
 *  LOCAL_PART_MAX; not reserved (RESERVED_LOCAL_PARTS), and never the
 *  platform's names (openpolsia, firmkit: mail that passes for ours).
 *  Uppercase is taken as lowercase; anything else (a +tag, quotes, Unicode
 *  lookalikes such as a Cyrillic a or a full-width @) is refused, never
 *  changed into something else. */
export function checkLocalPart(input: unknown): { localPart: string } | { error: string } {
  const s = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (!s || s.length > LOCAL_PART_MAX || !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(s) || s.includes("..")) {
    return { error: "Use letters, numbers, dots or hyphens before the @, for example hello." };
  }
  if (RESERVED_LOCAL_PARTS.includes(s)) return { error: `${s}@ is reserved for the mail system: use another address, for example hello.` };
  const flat = s.replace(/[^a-z0-9]/g, "");
  if (flat.includes("openpolsia") || flat.includes("firmkit")) return { error: "The address can't contain OpenPolsia's or Firmkit's name: use the company's own words." };
  return { localPart: s };
}

/** A shared domain: the apps domains (openpolsia.app, firmkit.cloud) and
 *  the platform's own (openpolsia.com, firmkit.ai, firmkit.cc), or a host under one. */
export function isSharedMailDomain(domain: string): boolean {
  const d = String(domain || "").toLowerCase().replace(/\.$/, "");
  return [...SITES_DOMAINS, ...PLATFORM_DOMAINS].some((s) => d === s || d.endsWith("." + s));
}

/** The address to send from: `from` when the company may use it, else why
 *  not; with no `from`, the default (mailIdentity of senderRow).
 *  `rows`: the company's verified own domains, the default first
 *  (verifiedMailDomains). brand: the company's (its default address's mail
 *  domain); every brand's address of the company may be asked for.
 *  custom: a `from` was asked for and is used. */
export function resolveFrom(
  slug: string,
  rows: VerifiedMailDomains,
  from?: string | null,
  brand: Brand = DEFAULT_BRAND
): { address: string; replyTo: string | null; custom: boolean } | { error: string } {
  const verified = rows.filter((r) => r.status === "verified" && r.domain && r.local_part);
  const platform = companyAddress(slug, brand);
  if (from === undefined || from === null || String(from).trim() === "") return { ...mailIdentity(slug, senderRow(verified), brand), custom: false };
  const raw = String(from).trim();
  // Only plain ASCII (a full-width @ or a Cyrillic letter is no address of ours)
  if (raw.length > 320 || !/^[\x20-\x7e]+$/.test(raw)) return { error: "`from` is one plain email address, like hello@example.com." };
  const a = addressIn(raw);
  const at = a.lastIndexOf("@");
  if (at < 1 || a.length > 254) return { error: "`from` is one email address, like hello@example.com." };
  const domain = a.slice(at + 1).replace(/\.$/, "");
  if (companyAddresses(slug).includes(a)) return { address: a, replyTo: null, custom: true };
  if (isSharedMailDomain(domain)) {
    const own = companyAddresses(slug).find((x) => x.endsWith("@" + domain));
    return { error: `On ${domain} the company sends only from ${own || platform}: other addresses need the company's own domain (setupEmail domain).` };
  }
  const row = verified.find((r) => r.domain === domain);
  if (!row && rows.paused?.domains.includes(domain)) {
    return {
      error: `Email from ${domain} is paused: the account has no saved card with auto-recharge or a monthly top-up. The founder adds one on /billing and sending from ${domain} resumes within 15 minutes; otherwise email on ${domain} is removed on ${rows.paused.removeOn.slice(0, 10)}. Leave out \`from\` to send from ${platform} meanwhile.`
    };
  }
  if (!row) {
    const own = verified.map((r) => r.domain);
    return { error: `${domain} isn't a verified email domain of this company${own.length ? ` (verified: ${own.join(", ")})` : ""}. emailSetupStatus shows them; setupEmail domain adds one.` };
  }
  const lp = checkLocalPart(a.slice(0, at));
  if ("error" in lp) return lp;
  return { address: `${lp.localPart}@${row.domain}`, replyTo: row.receiving === 1 ? null : platform, custom: true };
}

/** The most specific of `domains` that `host` is or is under
 *  (www.grokmake.com: grokmake.com), or null. */
export function mailDomainOfHost(host: string, domains: readonly string[]): string | null {
  const h = String(host || "").toLowerCase().replace(/\.$/, "");
  let best: string | null = null;
  for (const d of domains) if ((h === d || h.endsWith("." + d)) && (!best || d.length > best.length)) best = d;
  return best;
}

/** An app sends from the domain it is served from: `rows` (verifiedMailDomains)
 *  with the verified domain one of the app's hostnames is on first and as
 *  its default (senderRow; of several, the one that came first: the
 *  default, then the oldest), so resolveFrom's default is <its
 *  address>@<that domain>; unchanged when the app has none (the company's
 *  default domain, else its shared address). */
export function appMailRows(rows: VerifiedMailDomains, hosts: readonly string[]): VerifiedMailDomains {
  if (!rows.length || !hosts.length) return rows;
  const domains = rows.map((r) => r.domain);
  const its = new Set(hosts.map((h) => mailDomainOfHost(h, domains)));
  const i = rows.findIndex((r) => its.has(r.domain));
  if (i < 0) return rows;
  // (A paused company has no rows: nothing to keep)
  return [{ ...rows[i], is_default: 1 }, ...rows.filter((_, k) => k !== i).map((r) => ({ ...r, is_default: 0 }))];
}

/** Whether an app's hostnames can change its sender: some verified domain
 *  isn't the default (else the app would send from the default anyway, and
 *  its hostnames needn't be read). */
export const appMayHaveOwnSender = (rows: VerifiedMailDomains): boolean => rows.some((r) => r.is_default !== 1);

/** The company's verified own domains, the default first (the default
 *  domain, then the oldest verified; senderRow says which one sends by
 *  default, if any); [] when none, paused (the owner lost
 *  the gate: mail-domain.ts mailDomainGate), no table yet, or D1 failed
 *  (then the openpolsia.app address is used). */
export async function verifiedMailDomains(db: D1Database | undefined, companyId: string | undefined): Promise<VerifiedMailDomains> {
  if (!db || !companyId) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT domain, local_part, status, receiving, is_default FROM mail_domain WHERE company_id = ? AND status = 'verified'
         ORDER BY is_default DESC, verified_at ASC, created_at ASC LIMIT 20`
      )
      .bind(companyId)
      .all<MailDomainIdentityRow>();
    const pausedAt = results?.length ? await mailPausedAt(db, companyId) : null;
    if (pausedAt) return Object.assign([] as MailDomainIdentityRow[], { paused: { domains: results.map((r) => r.domain), removeOn: new Date(Date.parse(pausedAt) + PAUSE_DAYS_MS).toISOString() } });
    return results || [];
  } catch {
    return [];
  }
}

/** When email on the company's own domains was paused (mail_domain_pause),
 *  or null: not paused, or the table isn't there yet (migration 0109). */
export async function mailPausedAt(db: D1Database, companyId: string): Promise<string | null> {
  const r = await db
    .prepare(`SELECT paused_at FROM mail_domain_pause WHERE company_id = ?`)
    .bind(companyId)
    .first<{ paused_at: string }>()
    .catch(() => null);
  return r?.paused_at || null;
}

/** The company's default verified email domain row, or null (no default,
 *  not verified, no table yet, or D1 failed: then its brand's shared
 *  address is used). */
export async function verifiedMailDomain(db: D1Database | undefined, companyId: string | undefined): Promise<MailDomainIdentityRow | null> {
  return senderRow(await verifiedMailDomains(db, companyId));
}

/** Remember an address on an own domain the company sent from (not the
 *  default one; mail_sent_from), so mail from it counts as its own
 *  (inbound-mail.ts ownAddresses: never answered or forwarded, no loops).
 *  Written at most once an hour per address; never throws. */
export async function recordSentFrom(db: D1Database | undefined, companyId: string | undefined, address: string): Promise<void> {
  if (!db || !companyId || !address || isSharedMailDomain(address.slice(address.lastIndexOf("@") + 1))) return;
  const now = new Date();
  await db
    .prepare(
      `INSERT INTO mail_sent_from (company_id, address, last_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(company_id, address) DO UPDATE SET last_at = excluded.last_at WHERE mail_sent_from.last_at < ?4`
    )
    .bind(companyId, address.toLowerCase(), now.toISOString(), new Date(now.getTime() - 3600_000).toISOString())
    .run()
    .catch((e) => console.log("sent-from not recorded", String(e).slice(0, 120)));
}

/** The company's default address on its own domain once verified, else
 *  null (whoami). */
export async function ownDomainAddress(db: D1Database | undefined, companyId: string | undefined): Promise<string | null> {
  const row = await verifiedMailDomain(db, companyId);
  return row ? mailIdentity("", row).address : null;
}

/** The address a reply to an inbound email goes out from: the address the
 *  customer wrote to when that is on an own domain (resolveFrom still
 *  checks it is verified and the company's), else undefined (the default).
 *  Mail to <slug>@openpolsia.app is answered from the default: it mostly
 *  got there as the Reply-To of mail from an own domain without receiving. */
export function replyFromFor(toAddr: unknown): string | undefined {
  const a = addressIn(String(toAddr || ""));
  const at = a.lastIndexOf("@");
  if (at < 1 || isSharedMailDomain(a.slice(at + 1))) return undefined;
  return a;
}

export type SendResult =
  | { sent: true; resend_id: string; email_id: string; dryRun?: true; note?: string }
  | { error: string; details?: string };

// ---------- Replies also to the sender's own mailbox ----------
//
// An own domain that keeps its own mail (its MX at Google or Microsoft,
// not receiving here) gets Reply-To the company's brand address, so replies
// reach the company inbox. With the option
// on for one address (setReplyCopy), mail from it has two Reply-To
// addresses: the brand address and the address itself, so a reply lands in
// the company inbox and in that person's own mailbox. Only the sending
// address itself can be added: it is on the company's DNS-verified domain,
// so no confirmation is needed and no outside address gets the replies.

export const REPLY_COPY_SQL = `CREATE TABLE IF NOT EXISTS mail_reply_copy (address TEXT PRIMARY KEY, at TEXT NOT NULL)`;

/** Whether replies to mail from this address also go to the address itself. */
export function replyCopyOn(sql: any, address: string): boolean {
  try {
    sql.exec(REPLY_COPY_SQL);
    return [...sql.exec("SELECT 1 AS ok FROM mail_reply_copy WHERE address = ?", String(address || "").toLowerCase())].length > 0;
  } catch {
    return false;
  }
}

/** The addresses with the option on. */
export function replyCopyList(sql: any): string[] {
  sql.exec(REPLY_COPY_SQL);
  return ([...sql.exec("SELECT address FROM mail_reply_copy ORDER BY address LIMIT 200")] as { address: string }[]).map((r) => r.address);
}

/** Turn the option on or off for one address on a verified own domain that
 *  doesn't receive here; or why not. */
export function setReplyCopy(
  sql: any,
  slug: string,
  rows: MailDomainIdentityRow[],
  address: string,
  on: boolean,
  brand: Brand = DEFAULT_BRAND
): { address: string; on: boolean; replyTo: string[] } | { error: string } {
  const r = resolveFrom(slug, rows, address, brand);
  if ("error" in r) return r;
  const domain = r.address.slice(r.address.lastIndexOf("@") + 1);
  if (isSharedMailDomain(domain)) return { error: `${r.address} is the company's shared address: replies to it already reach the company inbox. Use an address on the company's own email domain.` };
  if (!r.replyTo) {
    return {
      error: `Mail to ${r.address} already comes to the company inbox (${domain} receives here). To get it in another mailbox instead, forward it: setupEmail address with forward.`
    };
  }
  sql.exec(REPLY_COPY_SQL);
  if (on) sql.exec("INSERT INTO mail_reply_copy (address, at) VALUES (?, ?) ON CONFLICT(address) DO NOTHING", r.address, new Date().toISOString());
  else sql.exec("DELETE FROM mail_reply_copy WHERE address = ?", r.address);
  return { address: r.address, on, replyTo: on ? [r.replyTo, r.address] : [r.replyTo] };
}

export { singleAddress } from "./address";

/** An address that must never be sent to: a .invalid domain (RFC 2606),
 *  such as an agent trial's placeholder founder (mcp-trial.ts). Sending
 *  there would only bounce and hurt the sending domain's reputation. */
export function undeliverable(to: string): boolean {
  return /\.invalid>?\s*$/i.test(String(to || "").trim());
}

const GMAIL = new Set(["gmail.com", "googlemail.com"]);

/** The key of an address for the suppression lists, unsubscribes and the
 *  per-recipient caps: lowercase, without a +tag, and for Gmail without
 *  dots (googlemail.com is gmail.com). Email goes to the address as given. */
export function addressKey(address: string): string {
  const a = String(address || "").trim().toLowerCase();
  const at = a.lastIndexOf("@");
  if (at <= 0) return a;
  let local = a.slice(0, at);
  let domain = a.slice(at + 1).replace(/\.$/, "");
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL.has(domain)) {
    local = local.replace(/\./g, "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** The first address in a header such as From or Reply-To. */
export function addressIn(header: string | null | undefined): string {
  return firstAddress(String(header || "")).toLowerCase();
}

/** Decode RFC 2047 encoded words in a header (=?UTF-8?B?...?= and ?Q?). */
export function decodeMimeWords(s: string): string {
  const decode = (charset: string, bytes: Uint8Array) => {
    try {
      return new TextDecoder(charset.toLowerCase()).decode(bytes);
    } catch {
      return /^(iso-8859-1|latin1|us-ascii|windows-1252)$/i.test(charset)
        ? String.fromCharCode(...bytes)
        : new TextDecoder().decode(bytes);
    }
  };
  return String(s || "")
    .replace(/(=\?[^?\s]+\?[bq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bq]\?)/gi, "$1")
    .replace(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?\s]*)\?=/gi, (whole, charset: string, enc: string, text: string) => {
      try {
        let bytes: Uint8Array;
        if (enc.toLowerCase() === "b") {
          const bin = atob(text);
          bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        } else {
          const raw = text.replace(/_/g, " ");
          const out: number[] = [];
          for (let i = 0; i < raw.length; i++) {
            if (raw[i] === "=" && /^[0-9a-f]{2}$/i.test(raw.slice(i + 1, i + 3))) {
              out.push(parseInt(raw.slice(i + 1, i + 3), 16));
              i += 2;
            } else out.push(raw.charCodeAt(i));
          }
          bytes = Uint8Array.from(out);
        }
        return decode(charset, bytes);
      } catch {
        return whole;
      }
    });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Take one of today's `limit` places for `kind` in the company's SQLite
 *  (one UPDATE, so it can't race); false when they are used up. */
export function reserveDailyCount(sql: any, kind: string, limit: number): boolean {
  const day = today();
  sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, ?, 0) ON CONFLICT(day, kind) DO NOTHING", day, kind);
  return [...sql.exec("UPDATE mail_quota SET n = n + 1 WHERE day = ? AND kind = ? AND n < ? RETURNING n", day, kind, limit)].length > 0;
}

/** Today's count of this kind. */
export function dailyCount(sql: any, kind: string): number {
  const row = [...sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = ?", today(), kind)][0] as { n: number } | undefined;
  return Number(row?.n) || 0;
}

/** Add k to today's count (counted after the fact, e.g. app requests
 *  served at the edge, see app-edge.ts) and return the new count; unlike
 *  reserveDailyCount it may pass the limit. */
export function addDailyCount(sql: any, kind: string, k: number): number {
  const day = today();
  sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, ?, 0) ON CONFLICT(day, kind) DO NOTHING", day, kind);
  const row = [...sql.exec("UPDATE mail_quota SET n = n + ? WHERE day = ? AND kind = ? RETURNING n", k, day, kind)][0] as { n: number } | undefined;
  return Number(row?.n) || 0;
}

/** Give back a place taken with reserveDailyCount. */
export function releaseDailyCount(sql: any, kind: string) {
  sql.exec("UPDATE mail_quota SET n = n - 1 WHERE day = ? AND kind = ? AND n > 0", today(), kind);
}

/** Take one place of today's email budget (and drop rows older than a
 *  week); false when it is used up. */
function reserveMailQuota(sql: any, limit: number): boolean {
  sql.exec("DELETE FROM mail_quota WHERE day < ?", new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10));
  return reserveDailyCount(sql, "mail", limit);
}

/** Resend refused the From because its domain isn't a verified sending
 *  domain of ours ("The firmkit.cloud domain is not verified. Please, add
 *  and verify your domain ..."). Only then is OpenPolsia's address tried. */
export function isUnverifiedDomainRefusal(status: number, body: string): boolean {
  return (status === 403 || status === 422) && /\bdomain is not verified\b/i.test(String(body || ""));
}

/** The key of the second try from OpenPolsia's address: another email to
 *  Resend, so it doesn't clash with the refused one, and the same on every
 *  retry, so it is still sent only once. */
export const fallbackKey = (key: string | undefined) => (key ? `${key.slice(0, 240)}:openpolsia` : undefined);

/** A short stable hash, e.g. for Resend idempotency keys. */
export async function shortHash(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 24);
}

/** The company whose mail a mail app shows (mailbox.ts): only its emails are
 *  kept in threads, and only its answers name the email they answer */
export const MAILBOX_COMPANY = "firmkit";

/** Send one email from the company. mail.from: the address to send from
 *  (resolveFrom), refused when the company may not use it; with
 *  opts.fromFallback (a reply) the default address instead. Refused to
 *  someone who never wrote or signed up (outreach.ts recipientGate);
 *  opts.callGuest: the follow-up card of a call; opts.contactedVia: how
 *  they contacted the company or founder elsewhere (sendMail); opts.emailId:
 *  the id it is stored under (a reply card's own, so a draft keeps its id
 *  once it is sent), unless an email has it already. */
export async function sendCompanyEmail(
  from: MailSender,
  mail: { to: string; subject: string; body: string; from?: string },
  opts: { headers?: Record<string, string>; idempotencyKey?: string; fromFallback?: boolean; inReplyToEmailId?: string; callGuest?: boolean; contactedVia?: string; emailId?: string } = {}
): Promise<SendResult> {
  const sql = from.sql;
  // A company that holds customer data: Resend only with a DPA (subprocessors.ts)
  const noDpa = from.db && from.companyId ? await requireResend(from.db, from.companyId) : null;
  if (noDpa) return { error: `Not sent: ${noDpa}` };
  const rows = await verifiedMailDomains(from.db, from.companyId);
  const brand = from.brand || (await companyBrand(from.db, from.companyId));
  let identity = resolveFrom(from.companySlug, rows, mail.from, brand);
  if ("error" in identity && opts.fromFallback) identity = resolveFrom(from.companySlug, rows, undefined, brand);
  if ("error" in identity) return { error: `Not sent: ${identity.error}` };
  let fromAddr = identity.address;
  if (identity.custom) await recordSentFrom(from.db, from.companyId, fromAddr);

  const to = singleAddress(mail.to);
  if (!to) return { error: "Not sent: give exactly one valid recipient address." };
  if (undeliverable(to)) return { error: "Not sent: this address can't receive email." };
  // A reply to a copy of someone's own mailbox (copied-mail.ts): Firmkit
  // can't send as that mailbox, and never answers it from the company's
  const copy = repliedCopy(sql, to, mail.subject, opts.inReplyToEmailId);
  if (copy) return { error: `Not sent: ${copyRefusal(copy, companyAddress(from.companySlug))}` };
  const gate = await recipientGate(from, to, { callGuest: opts.callGuest === true, replyTo: opts.inReplyToEmailId, contactedVia: opts.contactedVia });
  if ("error" in gate) return { error: gate.error };
  const giveBack = () => {
    releaseDailyCount(sql, "mail");
    gate.release?.();
  };
  const paid = from.db ? await isPaidCompany(from.db, from.companyId) : false;
  const limit = paidCeiling(DAILY_EMAIL_LIMIT, paid);
  if (!reserveMailQuota(sql, limit)) {
    gate.release?.();
    return { error: `Not sent: this company already sent ${limit} emails today (the daily limit). Try again tomorrow.${paid ? "" : payLifts(null, false, true)}` };
  }
  let body = mail.body;
  let headers = opts.headers;
  // Every company email carries its company, so a complaint about it is
  // known (outreach.ts: the pair is blocked)
  const tags = from.companyId
    ? [
        { name: "op_company", value: from.companyId },
        { name: "op_kind", value: COMPANY_MAIL_KIND }
      ]
    : undefined;
  if (gate.optOut) {
    const extras = await optOutExtras(from, to, mail.body);
    body = extras.body;
    headers = { ...(headers || {}), ...extras.headers };
  }
  const mailbox = from.companySlug === MAILBOX_COMPANY ? await late().catch(() => null) : null;
  if (mailbox && opts.inReplyToEmailId) {
    try {
      headers = { ...headers, ...mailbox.answerHeaders(sql, opts.inReplyToEmailId) };
    } catch (e) {
      console.error("answer sent without its thread's headers", String(e).slice(0, 200));
    }
  }
  const kind = gate.elsewhere ? "first_contact" : "reply";
  const note = gate.optOut ? { note: "OpenPolsia added a link to stop email from the company." } : {};
  // Replies also to the sender's own mailbox (setReplyCopy)
  const replyTo: string | string[] | null = identity.replyTo && replyCopyOn(sql, fromAddr) ? [identity.replyTo, fromAddr] : identity.replyTo;
  const store = async (resendId?: string) => {
    const used = [...sql.exec("SELECT id FROM email WHERE id = ?", opts.emailId || "")].length;
    const emailId = (!used && opts.emailId) || crypto.randomUUID();
    sql.exec(
      "INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, ?, ?, ?, 'sent', ?)",
      emailId,
      mail.subject,
      body,
      fromAddr,
      to,
      new Date().toISOString()
    );
    try {
      mailbox?.threadMail(sql, emailId, { resendId, answers: opts.inReplyToEmailId, toAll: [to] });
    } catch (e) {
      console.error("email not put in a thread", String(e).slice(0, 200));
    }
    if (from.db && !from.mailDryRun) await countCompanyMailSent(from.db, from.companyId);
    return emailId;
  };

  if (from.mailDryRun) {
    return { sent: true, resend_id: "dry-run", email_id: await store(), dryRun: true, ...note };
  }

  const payload = (address: string, replyTo: string | string[] | null) => ({
    from: `${from.companyName} <${address}>`,
    to: [to],
    subject: mail.subject,
    text: body,
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(headers ? { headers } : {}),
    ...(tags ? { tags } : {})
  });
  // A brand address whose mail domain isn't (any more) verified at
  // Resend: from <slug>@openpolsia.app instead (it receives too, so no
  // Reply-To). The same key within 24 hours is sent only once by Resend
  const fallback = companyAddress(from.companySlug);
  const mayFallBack = fromAddr !== fallback && companyAddresses(from.companySlug).includes(fromAddr);
  const sent = await resendSend(from.resendApiKey, payload(fromAddr, replyTo), opts.idempotencyKey, mayFallBack ? { fallback: payload(fallback, null) } : {});
  if (sent.fellBack) {
    console.log(`company email: ${fromAddr.slice(fromAddr.lastIndexOf("@") + 1)} not verified at Resend, sent from ${brandMail(DEFAULT_BRAND).companyMailDomain}`);
    fromAddr = fallback;
  }
  if (!sent.ok && sent.status === 0) {
    giveBack();
    return { error: "Failed to send email", details: sent.message };
  }

  const domain = recordDomain(from.companySlug, fromAddr);
  if (!sent.ok) {
    giveBack();
    recordRefused(sql, kind, domain);
    return { error: "Failed to send email", details: sent.message };
  }

  const resendId = sent.id;
  recordSent(sql, { resendId, kind, domain, to });
  return { sent: true, resend_id: resendId, email_id: await store(resendId), ...note };
}

/** What Resend answered to one send (resendSend). fellBack: sent (or
 *  refused) from ResendTries.fallback. */
export type ResendAnswer =
  | { ok: true; id: string; fellBack?: true }
  | { ok: false; status: number; message: string; retryAfter?: number; fellBack?: true };

/** What resendSend tries more than once. retry429: Resend's rate limit is
 *  the account's (all our mail shares it): once more after its Retry-After,
 *  at most this many seconds (1 when it gives none). fallback: the same mail
 *  from another address, sent once when Resend refuses the From's domain
 *  as not verified (isUnverifiedDomainRefusal), with fallbackKey. */
export interface ResendTries {
  retry429?: number;
  fallback?: Record<string, unknown>;
}

/** One POST to Resend (/emails, /emails/batch): the only fetch that sends
 *  our mail (email-layout-test). json: its answer, parsed when it is JSON.
 *  Never throws: a network error is status 0. */
export async function resendPost(apiKey: string, path: "/emails" | "/emails/batch", body: unknown, idempotencyKey?: string): Promise<{ ok: boolean; status: number; json: any; message: string; retryAfter?: number }> {
  let res: Response;
  try {
    res = await fetch(`https://api.resend.com${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify(body)
    });
  } catch (e) {
    return { ok: false, status: 0, json: null, message: String((e as Error)?.message || e).slice(0, 300) };
  }
  const text = await res.text().catch(() => "");
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (res.ok) return { ok: true, status: res.status, json: j, message: "" };
  const retry = Number(res.headers.get("retry-after"));
  return {
    ok: false,
    status: res.status,
    json: j,
    message: String(j?.message || text || `HTTP ${res.status}`).slice(0, 500),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.min(retry, 60) } : {})
  };
}

/** One email to Resend's POST /emails, as the caller built it (company
 *  mail, platform mail, app email, forwards, notices): the 429 retry and
 *  the unverified-domain fallback (tries) are here, the sender, key and
 *  what is stored stay with the caller. Never throws. */
export async function resendSend(apiKey: string, payload: Record<string, unknown>, idempotencyKey?: string, tries: ResendTries = {}): Promise<ResendAnswer> {
  const recipients = Array.isArray(payload.to) ? payload.to : [payload.to];
  if (recipients.some((r) => typeof r === "string" && undeliverable(r))) return { ok: false, status: 422, message: "This address can't receive email." };
  const once = async (body: Record<string, unknown>, key: string | undefined): Promise<ResendAnswer> => {
    let r = await resendPost(apiKey, "/emails", body, key);
    if (!r.ok && r.status === 429 && tries.retry429) {
      await new Promise((ok) => setTimeout(ok, Math.min(r.retryAfter || 1, tries.retry429!) * 1000));
      r = await resendPost(apiKey, "/emails", body, key);
    }
    if (r.ok) return { ok: true, id: String(r.json?.id ?? "") };
    return { ok: false, status: r.status, message: r.message, ...(r.retryAfter ? { retryAfter: r.retryAfter } : {}) };
  };
  const first = await once(payload, idempotencyKey);
  if (first.ok || !tries.fallback || !isUnverifiedDomainRefusal(first.status, first.message)) return first;
  return { ...(await once(tries.fallback, fallbackKey(idempotencyKey))), fellBack: true };
}

/** An email from OpenPolsia itself (noreply@openpolsia.com) to a founder,
 *  e.g. "your domain is live". Not a company email: it isn't stored in the
 *  company's inbox and doesn't use the company's daily budget; the caller
 *  takes a place of a platform-wide daily cap first (caps.ts). Through
 *  Cloudflare when that is on (platform-mail.ts), else Resend. The same
 *  idempotency key is sent only once within 24 hours.
 *  brand: the company's or the user's (brand.ts companyBrand): the sender
 *  (Firmkit <noreply@firmkit.ai>, brandMail), the text and its links in
 *  that brand (a Firmkit founder reads Firmkit and firmkit.ai). Refused
 *  because that domain isn't verified at Resend: sent once more from
 *  noreply@openpolsia.com.
 *  Every one has our look (email-layout.ts): html from emailLayout (nothing
 *  else passes the typecheck), else made from the text as it is sent (look:
 *  its links: the words are the link, never an address); personal: a letter from Jan, plain. headers: e.g.
 *  List-Unsubscribe. textIsData: the subject and body are sent as given
 *  (text the model wrote: never rewritten into the brand). from: another
 *  address of ours (brandMail); then no other one is tried. sentFor: a
 *  mail one person sends another through us (an invite, a handover): from
 *  "<their name> via <brand>" at the brand's noreply, Reply-To them (a
 *  verified address only), at most 30 a day for one sender, a plain
 *  letter (no logo, button or footer) and always through Resend: a first
 *  mail to someone who never heard of us reads as a person's and goes from
 *  the sender with a history at the inbox. */
export const sendPlatformEmail = async (resendApiKey: string, mail: PlatformEmail, idempotencyKey?: string): Promise<boolean> => (await platformEmailOutcome(resendApiKey, mail, idempotencyKey)) === "sent";

export type PlatformEmail = { to: string; subject: string; text: string; /** Made by emailLayout, the one look (email-layout.ts) */ html?: LaidOutHtml; /** Without html: the links of the HTML made from the text (EmailLink) */ look?: Look; /** A letter from a person (jan@...): no logo, button or footer. The check email-layout lists them */ personal?: true; brand?: Brand; headers?: Record<string, string>; textIsData?: boolean; replyTo?: string; from?: string; /** The sender's name (default the brand's) */ fromName?: string; /** For Resend's webhook (owner-mail.ts); only with headers: Cloudflare takes none */ tags?: { name: string; value: string }[]; /** The person it is sent for (sendPlatformEmail); verified: their account's address is verified, only then Reply-To it */ sentFor?: { name: string | null; email: string; verified?: boolean } };

/** sendPlatformEmail, and what is known when it isn't sent: "refused", or
 *  "unknown" (no answer, or the mail provider's own trouble: it may have
 *  gone out, so only try again with the same mail and the same key). The
 *  work is in platform-email.ts, loaded when an email is sent. */
export const platformEmailOutcome = (resendApiKey: string, mail: PlatformEmail, idempotencyKey?: string): Promise<"sent" | "refused" | "unknown"> =>
  late()
    .then((l) => l.postPlatformEmail(resendApiKey, mail, idempotencyKey))
    .catch(() => "unknown");
