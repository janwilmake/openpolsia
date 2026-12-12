// Sending email from a company address through Resend. Used by the AI's
// sendMail tool, approved email_reply cards and the replies to the founder's
// own emails. Every sent email is stored in the company's email table, with
// the address it really went out from.
//
// The address (mailIdentity, resolveFrom): with no `from` asked for, the
// default: <local>@<default domain> once one of the company's own email
// domains is verified at Resend (mail-domain.ts; the default domain, else
// the oldest verified one), else the address on its brand's mail domain
// (brand.ts brandMail): <slug>@openpolsia.app, or <slug>@firmkit.cloud for
// a Firmkit company. A `from` may be any address on one of the company's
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
// Outreach (outreach.ts): before any of this, outreachGate decides whether
// the email is a first contact (to someone the company doesn't know). A
// first contact takes a place of the outreach budget too, goes out with the
// opt-out line, List-Unsubscribe and the outreach tags, and is remembered.
// A follow-up (followUpOf) goes the same way, in the earlier email's
// thread. A paying company's follow-ups and first contacts from its own
// domain take no place of the daily limit here: the outreach caps count
// them (outreach.ts). Every other follow-up does.
//
// A reply to a copy of someone's own mailbox (copied-mail.ts) is refused:
// its recipient and subject answer a received copy, or its card's
// inReplyToEmailId is a copy.
import { sha256Hex } from "../../platform/encode";
import type { Env } from "../../platform/types";
import { sendPlatformMail } from "../../platform/platform-mail";
import { GATE_GRACE_DAYS } from "../../platform/pricing";
import { COMPANY_MAIL_KIND, countCompanyMailSent, followUpSource, followUpSubject, outreachDailyLimit, outreachExtras, outreachGate, recordOutreach, releaseOutreach, threadHeaders, outreachRecheck, type FollowUpSource } from "./outreach";

import { companyAddress, companyAddresses, PLATFORM_DOMAINS, SITES_DOMAINS } from "../../platform/hosts";
import { DEFAULT_BRAND, brandMail, brandText, companyBrand, type Brand } from "../../platform/brand";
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
  /** The founder's address (a mail to it is never outreach); else read
   *  from D1 when needed */
  userEmail?: string;
  /** Outreach (outreach.ts): the opt-out link's secret, the daily limit */
  env?: Partial<Pick<Env, "BETTER_AUTH_SECRET" | "OUTREACH_DAILY_LIMIT" | "OUTREACH_HASH_KEY">>;
}

/** The company's own email domain as mail_domain stores it (mail-domain.ts). */
export interface MailDomainIdentityRow {
  domain: string;
  local_part: string;
  status: string;
  receiving: number;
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
 *  not; with no `from`, the default (mailIdentity of the first row).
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
  if (from === undefined || from === null || String(from).trim() === "") return { ...mailIdentity(slug, verified[0] || null, brand), custom: false };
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
    return { error: `On ${domain} the company sends only from ${own || platform}: other addresses need the company's own domain (setupMailDomain).` };
  }
  const row = verified.find((r) => r.domain === domain);
  if (!row && rows.paused?.domains.includes(domain)) {
    return {
      error: `Email from ${domain} is paused: the account has no saved card with auto-recharge or a monthly top-up. The founder adds one on /billing and sending from ${domain} resumes within 15 minutes; otherwise email on ${domain} is removed on ${rows.paused.removeOn.slice(0, 10)}. Leave out \`from\` to send from ${platform} meanwhile.`
    };
  }
  if (!row) {
    const own = verified.map((r) => r.domain);
    return { error: `${domain} isn't a verified email domain of this company${own.length ? ` (verified: ${own.join(", ")})` : ""}. mailDomainStatus shows them; setupMailDomain adds one.` };
  }
  const lp = checkLocalPart(a.slice(0, at));
  if ("error" in lp) return lp;
  return { address: `${lp.localPart}@${row.domain}`, replyTo: row.receiving === 1 ? null : platform, custom: true };
}

/** The company's verified own domains, the default first (the default
 *  domain, then the oldest verified); [] when none, paused (the owner lost
 *  the gate: mail-domain.ts mailDomainGate), no table yet, or D1 failed
 *  (then the openpolsia.app address is used). */
export async function verifiedMailDomains(db: D1Database | undefined, companyId: string | undefined): Promise<VerifiedMailDomains> {
  if (!db || !companyId) return [];
  try {
    const { results } = await db
      .prepare(
        `SELECT domain, local_part, status, receiving FROM mail_domain WHERE company_id = ? AND status = 'verified'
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

/** The company's default verified email domain row, or null (none, not
 *  verified, no table yet, or D1 failed: then the openpolsia.app address
 *  is used). */
export async function verifiedMailDomain(db: D1Database | undefined, companyId: string | undefined): Promise<MailDomainIdentityRow | null> {
  return (await verifiedMailDomains(db, companyId))[0] || null;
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
  | { sent: true; resend_id: string; email_id: string; dryRun?: true; outreach?: OutreachNote }
  | { error: string; details?: string };

/** A sent first contact or follow-up (outreach.ts), for the AI. */
export interface OutreachNote {
  firstContact: boolean;
  followUp?: true;
  today: number;
  limit: number;
  note: string;
}

// ---------- Replies also to the sender's own mailbox ----------
//
// An own domain that keeps its own mail (its MX at Google or Microsoft,
// not receiving here) gets Reply-To the company's brand address, so replies
// reach the company inbox (and outreach sees an answer). With the option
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
      error: `Mail to ${r.address} already comes to the company inbox (${domain} receives here). To get it in another mailbox instead, forward it: setMailRoute with forward (outreach still sees the answers, so follow-ups stop and a "no" counts).`
    };
  }
  sql.exec(REPLY_COPY_SQL);
  if (on) sql.exec("INSERT INTO mail_reply_copy (address, at) VALUES (?, ?) ON CONFLICT(address) DO NOTHING", r.address, new Date().toISOString());
  else sql.exec("DELETE FROM mail_reply_copy WHERE address = ?", r.address);
  return { address: r.address, on, replyTo: on ? [r.replyTo, r.address] : [r.replyTo] };
}

const ADDR = "[^\\s<>@,;\"']+@[^\\s<>@,;\"']+\\.[^\\s<>@,;\"']+";

/** The one address in "a@b.co" or "Name <a@b.co>", or "" when the text is
 *  not exactly one address. */
export function singleAddress(to: string): string {
  const t = String(to || "").trim();
  const m = t.match(new RegExp(`^(${ADDR})$`)) || t.match(new RegExp(`^[^<>@,;]*<(${ADDR})>$`));
  return m ? m[1].toLowerCase() : "";
}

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
  const t = String(header || "");
  return (t.match(new RegExp(`<(${ADDR})>`))?.[1] || t.match(new RegExp(ADDR))?.[0] || "").toLowerCase();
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
function reserveMailQuota(sql: any): boolean {
  sql.exec("DELETE FROM mail_quota WHERE day < ?", new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10));
  return reserveDailyCount(sql, "mail", DAILY_EMAIL_LIMIT);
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
const fallbackKey = (key: string | undefined) => (key ? `${key.slice(0, 240)}:openpolsia` : undefined);

/** A short stable hash, e.g. for Resend idempotency keys. */
export async function shortHash(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 24);
}

/** A follow-up's to and from, filled in from the earlier outreach email when
 *  left out, and its subject, always "Re: <the first email's subject>"
 *  (followUpSource); or why not. */
export function withFollowUp<T extends { to?: string; subject?: string; from?: string; followUpOf?: string }>(
  sql: any,
  mail: T
): { mail: T & { to: string; subject: string }; source: FollowUpSource | null } | { error: string } {
  const source = mail.followUpOf ? followUpSource(sql, mail.followUpOf) : null;
  if (source && "error" in source) return source;
  // A follow-up's subject is always the thread's: it can't be a new email
  const subject = source ? followUpSubject(source.subject) : "";
  if (source && mail.subject && mail.subject.trim() !== subject) return { error: `Not sent: a follow-up keeps the thread's subject (${subject}): leave subject out.` };
  const filled = source ? { ...mail, to: mail.to || source.to, subject, from: mail.from || source.from } : mail;
  if (!filled.to || !filled.subject) return { error: "Not sent: give to and subject (or followUpOf for a follow-up)." };
  return { mail: filled as T & { to: string; subject: string }, source };
}

/** Send one email from the company. mail.from: the address to send from
 *  (resolveFrom), refused when the company may not use it; with
 *  opts.fromFallback (a reply) the default address instead. mail.outreach:
 *  the caller says it is outreach (outreach.ts also finds out by itself).
 *  mail.followUpOf: the email id of an earlier outreach email to the same
 *  person: a follow-up in its thread (outreach.ts), from the same address. */
export async function sendCompanyEmail(
  from: MailSender,
  mailIn: { to?: string; subject?: string; body: string; from?: string; outreach?: boolean; followUpOf?: string },
  opts: { headers?: Record<string, string>; idempotencyKey?: string; fromFallback?: boolean; inReplyToEmailId?: string } = {}
): Promise<SendResult> {
  const sql = from.sql;
  const filled = withFollowUp(sql, mailIn);
  if ("error" in filled) return filled;
  const { mail, source } = filled;
  const rows = await verifiedMailDomains(from.db, from.companyId);
  const brand = from.brand || (await companyBrand(from.db, from.companyId));
  let identity = resolveFrom(from.companySlug, rows, mail.from, brand);
  if ("error" in identity && opts.fromFallback) identity = resolveFrom(from.companySlug, rows, undefined, brand);
  if ("error" in identity) return { error: `Not sent: ${identity.error}` };
  if (source && identity.address !== source.from) return { error: `Not sent: a follow-up goes from the address of the earlier email (${source.from}).` };
  let fromAddr = identity.address;
  if (identity.custom) await recordSentFrom(from.db, from.companyId, fromAddr);
  const ownDomain = !isSharedMailDomain(fromAddr.slice(fromAddr.lastIndexOf("@") + 1));

  const to = singleAddress(mail.to);
  if (!to) return { error: "Not sent: give exactly one valid recipient address." };
  if (undeliverable(to)) return { error: "Not sent: this address can't receive email." };
  if (source && addressKey(to) !== addressKey(singleAddress(source.to) || source.to)) return { error: `Not sent: a follow-up goes to the person of the earlier email (${source.to}).` };
  // A reply to a copy of someone's own mailbox (copied-mail.ts): Firmkit
  // can't send as that mailbox, and never answers it from the company's
  const copy = source ? null : repliedCopy(sql, to, mail.subject, opts.inReplyToEmailId);
  if (copy) return { error: `Not sent: ${copyRefusal(copy, companyAddress(from.companySlug))}` };
  // A first contact or a follow-up (outreach.ts): its own caps first
  const gate = await outreachGate(from, to, mail.outreach === true, { ownDomain, ...(source ? { followUp: { root: source.root, rootAt: source.rootAt } } : {}) });
  if ("error" in gate) return { error: gate.error };
  const isOutreach = gate.firstContact || gate.followUp === true;
  // A paying company's follow-ups and first contacts from its own domain
  // count by the outreach caps only, not the company's daily email limit
  const ownCap = "ownCap" in gate && gate.ownCap === true;
  if (!ownCap && !reserveMailQuota(sql)) {
    if (isOutreach) releaseOutreach(sql, from.db, gate);
    return { error: `Not sent: this company already sent ${DAILY_EMAIL_LIMIT} emails today (the daily limit). Try again tomorrow.` };
  }
  let body = mail.body;
  let headers = opts.headers;
  // Every company email carries its company, so a complaint about it is
  // known (outreach.ts: the pair is blocked); a first contact its kind too
  let tags: { name: string; value: string }[] | undefined = from.companyId
    ? [
        { name: "op_company", value: from.companyId },
        { name: "op_kind", value: COMPANY_MAIL_KIND }
      ]
    : undefined;
  let outreach: OutreachNote | undefined;
  const giveBack = () => {
    if (!ownCap) releaseDailyCount(sql, "mail");
    if (isOutreach) releaseOutreach(sql, from.db, gate);
  };
  if (isOutreach) {
    const extras = await outreachExtras(from, to, mail.body);
    body = extras.body;
    headers = { ...(headers || {}), ...extras.headers };
    tags = extras.tags;
    outreach = gate.firstContact
      ? {
          firstContact: true,
          today: dailyCount(sql, "outreach"),
          limit: gate.limit,
          note: `A first email to someone who never wrote to the company (outreach): OpenPolsia added the opt-out line; at most ${gate.limit} a day and one per address in 30 days; follow-ups in its thread go with followUpOf (this email_id)${ownDomain ? "" : ", from this shared address at most 3, a day apart"}. Their reply lands in the inbox; a "no" stops all mail to them.`
        }
      : {
          firstContact: false,
          followUp: true,
          today: dailyCount(sql, "outreach"),
          limit: outreachDailyLimit(from.env),
          note: "A follow-up in the thread of an outreach email: OpenPolsia added the opt-out line again. Follow-ups stop by themselves once they answer, say no, bounce or complain."
        };
  }
  // The earlier emails of a follow-up's thread (In-Reply-To, References)
  if (source && gate.followUp && !from.mailDryRun) headers = { ...(headers || {}), ...(await threadHeaders(sql, from.resendApiKey, source.root, source.emailId)) };
  // Replies also to the sender's own mailbox (setReplyCopy)
  const replyTo: string | string[] | null = identity.replyTo && replyCopyOn(sql, fromAddr) ? [identity.replyTo, fromAddr] : identity.replyTo;
  const store = async (emailId: string, resendId: string | null) => {
    sql.exec(
      "INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, ?, ?, ?, 'sent', ?)",
      emailId,
      mail.subject,
      body,
      fromAddr,
      to,
      new Date().toISOString()
    );
    if (isOutreach) await recordOutreach(sql, from.mailDryRun ? undefined : from.db, gate, emailId, resendId);
    else if (from.db && !from.mailDryRun) await countCompanyMailSent(from.db);
  };

  // Right before it goes out: they may have answered or said no while it
  // was being made (the steps above wait on D1 and Resend)
  if (isOutreach) {
    const again = outreachRecheck(sql, addressKey(to), source && gate.followUp ? source.rootAt : undefined);
    if (again) {
      giveBack();
      return { error: again };
    }
  }

  if (from.mailDryRun) {
    const emailId = crypto.randomUUID();
    await store(emailId, null);
    return { sent: true, resend_id: "dry-run", email_id: emailId, dryRun: true, ...(outreach ? { outreach } : {}) };
  }

  const send = (address: string, replyTo: string | string[] | null, idempotencyKey: string | undefined) =>
    fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${from.resendApiKey}`,
        "Content-Type": "application/json",
        // The same key within 24 hours is sent only once by Resend
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify({
        from: `${from.companyName} <${address}>`,
        to: [to],
        subject: mail.subject,
        text: body,
        ...(replyTo ? { reply_to: replyTo } : {}),
        ...(headers ? { headers } : {}),
        ...(tags ? { tags } : {})
      })
    });
  let resendRes: Response;
  // The refused answer's body, once read (a body can be read only once)
  let err: string | null = null;
  try {
    resendRes = await send(fromAddr, replyTo, opts.idempotencyKey);
    // A brand address whose mail domain isn't (any more) verified at
    // Resend: from <slug>@openpolsia.app instead (it receives too, so no
    // Reply-To)
    const fallback = companyAddress(from.companySlug);
    if (!resendRes.ok && fromAddr !== fallback && companyAddresses(from.companySlug).includes(fromAddr)) {
      err = await resendRes.text();
      if (isUnverifiedDomainRefusal(resendRes.status, err)) {
        console.log(`company email: ${fromAddr.slice(fromAddr.lastIndexOf("@") + 1)} not verified at Resend, sent from ${brandMail(DEFAULT_BRAND).companyMailDomain}`);
        fromAddr = fallback;
        err = null;
        resendRes = await send(fromAddr, null, fallbackKey(opts.idempotencyKey));
      }
    }
  } catch (e) {
    giveBack();
    return { error: "Failed to send email", details: String(e).slice(0, 300) };
  }

  if (!resendRes.ok) {
    giveBack();
    if (err === null) err = await resendRes.text().catch(() => "");
    return { error: "Failed to send email", details: err.slice(0, 500) };
  }

  const resendData = (await resendRes.json().catch(() => ({}))) as any;
  const resendId = String(resendData?.id ?? "");
  const emailId = crypto.randomUUID();
  await store(emailId, resendId || null);
  return { sent: true, resend_id: resendId, email_id: emailId, ...(outreach ? { outreach } : {}) };
}

/** What Resend answered to one send (resendSend). */
export type ResendAnswer =
  | { ok: true; id: string }
  | { ok: false; status: number; message: string; retryAfter?: number };

/** One POST /emails to Resend, as it is: the caller built the payload (app
 *  email, app-mail.ts). Never throws: a network error is status 0. */
export async function resendSend(apiKey: string, payload: Record<string, unknown>, idempotencyKey?: string): Promise<ResendAnswer> {
  const recipients = Array.isArray(payload.to) ? payload.to : [payload.to];
  if (recipients.some((r) => typeof r === "string" && undeliverable(r))) return { ok: false, status: 422, message: "This address can't receive email." };
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    return { ok: false, status: 0, message: String((e as Error)?.message || e).slice(0, 300) };
  }
  const text = await res.text().catch(() => "");
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (res.ok) return { ok: true, id: String(j?.id ?? "") };
  const retry = Number(res.headers.get("retry-after"));
  return {
    ok: false,
    status: res.status,
    message: String(j?.message || text || `HTTP ${res.status}`).slice(0, 500),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.min(retry, 60) } : {})
  };
}

/** An email from OpenPolsia itself (noreply@openpolsia.com) to a founder,
 *  e.g. "your domain is live". Not a company email: it isn't stored in the
 *  company's inbox and doesn't use the company's daily budget; the caller
 *  takes a place of a platform-wide daily cap first (caps.ts). Through
 *  Cloudflare when that is on (platform-mail.ts), else Resend. The same
 *  idempotency key is sent only once within 24 hours.
 *  brand: the company's or the user's (brand.ts companyBrand): the sender
 *  (Firmkit <noreply@firmkit.cc>, brandMail), the text and its links in
 *  that brand (a Firmkit founder reads Firmkit and firmkit.ai). Refused
 *  because that domain isn't verified at Resend: sent once more from
 *  noreply@openpolsia.com.
 *  html: also an HTML part (links behind their text). headers: e.g.
 *  List-Unsubscribe. textIsData: the subject and body are sent as given
 *  (text the model wrote: never rewritten into the brand). */
export async function sendPlatformEmail(
  resendApiKey: string,
  mail: { to: string; subject: string; text: string; html?: string; brand?: Brand; headers?: Record<string, string>; textIsData?: boolean; replyTo?: string },
  idempotencyKey?: string
): Promise<boolean> {
  const to = singleAddress(mail.to);
  if (!to || !resendApiKey || undeliverable(to)) return false;
  const brand = mail.brand || DEFAULT_BRAND;
  const b = (s: string) => (mail.textIsData ? s : brandText(s, brand));
  try {
    const post = (address: string, key: string | undefined) =>
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
          ...(key ? { "Idempotency-Key": key.slice(0, 256) } : {})
        },
        body: JSON.stringify({
          from: `${brand.name} <${address}>`,
          to: [to],
          subject: b(mail.subject),
          text: b(mail.text),
          ...(mail.html ? { html: b(mail.html) } : {}),
          ...(mail.headers ? { headers: mail.headers } : {}),
          ...(mail.replyTo ? { reply_to: mail.replyTo } : {})
        })
      });
    const postRetried = async (address: string, key: string | undefined) => {
      let r = await post(address, key);
      // Resend's rate limit is the account's (app email shares it): once more a second later
      if (r.status === 429) {
        await new Promise((ok) => setTimeout(ok, 1000));
        r = await post(address, key);
      }
      return r;
    };
    const own = brandMail(brand).platformFrom;
    const fallback = brandMail(DEFAULT_BRAND).platformFrom;
    const resend = async () => {
      let res = await postRetried(own, idempotencyKey);
      if (!res.ok && own !== fallback && isUnverifiedDomainRefusal(res.status, await res.text().catch(() => ""))) {
        console.log(`platform email: ${brand.mailDomain} not verified at Resend, sent from ${fallback}`);
        res = await postRetried(fallback, fallbackKey(idempotencyKey));
      }
      if (!res.ok) console.log("platform email failed", res.status);
      return res.ok;
    };
    // Mail one can unsubscribe from (headers) stays with Resend: Cloudflare takes transactional mail only
    if (mail.headers) return await resend();
    const content = { subject: b(mail.subject), text: b(mail.text), ...(mail.html ? { html: b(mail.html) } : {}), ...(mail.replyTo ? { replyTo: mail.replyTo } : {}) };
    return await sendPlatformMail({ from: { email: own, name: brand.name }, to, ...content }, idempotencyKey, resend);
  } catch (e) {
    console.log("platform email failed", String(e).slice(0, 120));
    return false;
  }
}
