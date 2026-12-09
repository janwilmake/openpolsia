// Cold outreach: a company's first email to someone who never wrote to it.
// The founder's own AI finds prospects and writes each email (the grow
// skill: a recipe); the platform guarantees the rest, because cold email
// puts the shared sending account at risk (README "Platform or recipe").
//
// Every email the company sends (sendCompanyEmail in mail.ts: sendMail and
// approved email_reply cards) goes through outreachGate first. Nothing the
// agent says or its apps write can make an address "known" or exempt:
//
// - Blocked for all mail: an address that said no (a "no" reply to the
//   company's outreach, the opt-out link, markNoReply saidNo), bounced or
//   complained, for this company (outreach_suppression, its SQLite) and for
//   every company of the same founder (D1 outreach_block, by user, hashed:
//   it survives deleting and recreating a company). Lifted only by a mail
//   the person wrote later, authenticated (lastHuman).
// - Never outreach (ownOrTeam): an address on one of this company's
//   DNS-verified own email domains, the founder (the owner: the company's
//   only member today), colleagues who confirmed their address from the
//   inviteSocial email.
// - Known, so not outreach (knownBecause; mail_contact in the company's
//   SQLite, by address key): a person wrote to the company and its From was
//   authenticated (Resend: DMARC pass; Cloudflare: DMARC, or DKIM or SPF
//   aligned with the From domain; not automated: inbound-mail.ts
//   fromAuthenticated), directly or through a forward; a live Stripe buyer who paid (the Stripe webhook; a full refund or dispute takes it back; 20 new a day);
//   a confirmed newsletter subscriber (double opt-in). Not: Reply-To, mail
//   the company's apps sent, sign-ups typed into a form.
// - A first contact (anyone else, or sendMail's `outreach: true`): at most
//   OUTREACH_DAILY_LIMIT (var, default 20, "0": off) per company, userDaily
//   per founder across companies, DAILY_CAPS.outreach for the platform, a
//   UTC day; one per address per 30 days per founder (D1 outreach_first)
//   unless a mail from them reached the company since (then the footer and
//   caps stay, the wait doesn't);
//   a paying company (paid-limits.ts isPaidCompany) from one of its own
//   verified domains warms up instead (warmupLimit): OUTREACH_WARMUP.step
//   (10) more a day for each clean day (a past UTC day with 10 or more
//   first contacts from an own domain to people the company didn't know,
//   and none of that day's first contacts bounced, suppressed or complained
//   about) of the last 30 since the guard last started, up to a fixed
//   OUTREACH_WARMUP.ceiling (200, whatever OUTREACH_DAILY_LIMIT says); its
//   founder's cap is paidCeiling (300), and these first contacts take no
//   place of the company's daily email limit (mail.ts). The owner gets an
//   alert once the platform's first contacts of the day reach 80% of
//   DAILY_CAPS.outreach. The brand address and free
//   companies keep the numbers above (the company's count is shared, so
//   the brand address stops at 20 whatever the own domain sent);
//   never while the shared account's breaker is tripped or the company's
//   outreach is paused; never to the company's app email suppression list
//   or the platform's (D1 mail_suppression: HMAC of the address with
//   OUTREACH_HASH_KEY; hard bounces, Resend's suppressions and complaints of
//   anything the shared account sent; bounces expire after a year). A
//   platform-list refusal says nothing about why and still uses a place.
// - A follow-up (sendMail followUpOf: the email id of an earlier outreach
//   email of this company; followUpSource): the same thread (Re: subject,
//   In-Reply-To and References from the Message-IDs Resend gave the
//   thread's emails, threadHeaders), from the same address, to the same
//   person; its subject always "Re: <the first contact's subject>" (a
//   different one is refused: a follow-up can't be a new email); no 30-day
//   wait. From one of the company's verified own domains: no limit per
//   thread or gap (Jan, 9 Dec 2026: the company's own responsibility); a
//   paying company's aren't counted by any daily cap (company, founder,
//   platform, nor the company's daily email limit), a free company's take
//   a place of its daily outreach and email limits (paying lifts limits).
//   From a brand address (<slug>@firmkit.cloud, <slug>@openpolsia.app): at
//   most OUTREACH_FOLLOW_UPS.brandPerThread (3) a thread, brandGapHours
//   (24) after the thread's last email, each a place of the company's
//   daily outreach limit and its daily email limit.
//   Still, for all: the opt-out line, List-Unsubscribe and the outreach
//   tags; never after a no, a bounce or a complaint (the blocks above);
//   never once the person wrote anything since the first contact
//   (answeredAfter: to the inbox, also unauthenticated, or forwarded or
//   dropped by a routing rule, outreachHeard; auto-replies don't count):
//   then it is a conversation and the AI answers their email instead;
//   never to someone the company knows by now (normal mail, without
//   followUpOf); never while outreach is off ("0"), paused, or the breaker
//   is tripped; never to the company's or the platform's suppression list.
//   The no and the answer are checked again right before the send
//   (outreachRecheck). A follow-up is a row of outreach_sent with root (its
//   first contact): the webhook finds it, a complaint about it pauses.
// - Each first contact and follow-up gets an opt-out line from the
//   platform, a signed link (OUTREACH_OPTOUT_PATH), List-Unsubscribe
//   one-click and the Resend tags op_company and op_kind "outreach"; all
//   other company mail is tagged op_kind "mail", so a complaint about it
//   suppresses that pair too.
// - Reputation guard (outreachEvent, outreachPauseReason): a complaint
//   about any outreach email (first contact or follow-up, however old), or
//   3 or more hard bounces that are more than 5% of the company's first
//   contacts of the last 14 days, pauses its outreach (not its other mail).
//   Follow-ups don't count as sends there, nor in the shared breaker's
//   "sent" (recordOutreach), so they can't thin a rate out. When paused
//   the founder gets a card and an email, the owner an alert, and only the
//   owner turns it back on (which also starts the warm-up over). Outreach
//   counts in the shared breaker's numbers (app-mail.ts "apps" scope).
// - Replies to both places (mail.ts setReplyCopy): on an own domain that
//   keeps its own MX, Reply-To is the company's brand address, so answers
//   reach the company inbox and stop follow-ups; per sending address the
//   founder can add the address itself as a second Reply-To, so the
//   salesperson's own mailbox gets the answer too. On a domain that
//   receives here, a forward or drop rule (mail-routes.ts) still tells
//   outreach (outreachHeard), so follow-ups stop and a "no" counts.
// - Replies: inbound mail from an address the company sent outreach to is
//   tagged (email.outreach "reply"); only its first reply is read for a
//   plain "no" (NO_REPLIES), and that stays in the waiting list ("said_no")
//   so a lead is never hidden. The AI marks anything else with markNoReply
//   saidNo (a prompt rule in answer-email).
//
// Legal (the skill and /terms say so): the rules for cold email to
// businesses differ per country (some, e.g. Germany and Austria, need
// consent even for businesses); consumers generally need consent first.
// The founder checks the local law; every email says where the address
// came from (GDPR Art. 14) and how to opt out.

import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { PLATFORM_DOMAIN } from "../../platform/hosts";
import { DAILY_CAPS, releaseDailyAmount, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { alertOwner } from "../../platform/owner-alert";
import { isPaidCompany, paidCeiling, payLifts } from "../../platform/paid-limits";
import { addressKey, releaseDailyCount, reserveDailyCount, singleAddress } from "./mail";
import { breakerTripped, countMailStat } from "./app-mail";

export const OUTREACH_LIMITS = {
  /** First contacts per company and UTC day (var OUTREACH_DAILY_LIMIT) */
  daily: 20,
  /** The var's highest value: never bulk */
  dailyMax: 100,
  /** First contacts per founder (all their companies) and UTC day */
  userDaily: 30,
  /** One first contact per address per this many days, per founder */
  perRecipientDays: 30,
  /** The bounce guard: over the first contacts of the last this many days... */
  guardDays: 14,
  /** ...at least this many hard bounces (of first contacts or their follow-ups)... */
  guardMinBounces: 3,
  /** ...that are more than this share of those first contacts pause outreach */
  bounceRate: 0.05,
  /** Spam complaints (about any outreach email, first contact or follow-up) that pause outreach at once */
  complaints: 1,
  /** First contacts are remembered this long (replies are tagged within it) */
  keepDays: 400,
  /** A hard bounce stays on the platform list this long (complaints stay) */
  platformBounceDays: 365
} as const;

/** Follow-ups (sendMail followUpOf) from a brand address (<slug>@firmkit.cloud,
 *  <slug>@openpolsia.app); from an own verified domain there is no such
 *  limit (Jan, 9 Dec 2026: the company's own responsibility). */
export const OUTREACH_FOLLOW_UPS = {
  /** Follow-ups per thread (after the first contact) */
  brandPerThread: 3,
  /** Hours between two emails of a thread */
  brandGapHours: 24
} as const;

/** The warm-up of a paying company's first contacts from its own verified
 *  email domain (warmupLimit): from the company's daily limit (20), this
 *  many more a day for each clean day, up to ceiling. */
export const OUTREACH_WARMUP = {
  /** More first contacts a day per clean day */
  step: 10,
  /** A company's most first contacts a day, whatever OUTREACH_DAILY_LIMIT says */
  ceiling: 200,
  /** A clean day: a past UTC day with at least this many first contacts
   *  from an own verified domain to people the company didn't know (warm),
   *  and none of that day's first contacts bounced (also Resend's
   *  "Suppressed"), suppressed or complained about */
  minPerDay: 10,
  /** Clean days count over this many days: an idle company cools down */
  windowDays: 30
} as const;

/** The opt-out link of an outreach email (worker.ts): GET a page with a
 *  button, POST (the button, or the List-Unsubscribe one-click) suppresses. */
export const OUTREACH_OPTOUT_PATH = "/outreach/no";
/** op_kind of outreach email at Resend, for the webhook */
export const OUTREACH_KIND = "outreach";
/** op_kind of the company's other email (replies, mail to known contacts) */
export const COMPANY_MAIL_KIND = "mail";

const DAY_MS = 86400_000;

export const OUTREACH_SQL = [
  `CREATE TABLE IF NOT EXISTS outreach_sent (
    id INTEGER PRIMARY KEY,
    address TEXT NOT NULL,
    at INTEGER NOT NULL,
    email_id TEXT,
    resend_id TEXT,
    status TEXT NOT NULL DEFAULT 'sent'
  )`,
  `CREATE INDEX IF NOT EXISTS outreach_sent_by_address ON outreach_sent (address, at)`,
  `CREATE INDEX IF NOT EXISTS outreach_sent_by_resend ON outreach_sent (resend_id)`,
  `CREATE TABLE IF NOT EXISTS outreach_suppression (
    address TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outreach_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Who the company knows, by address key: source mail (an authenticated
  // person wrote), forward (the same, forwarded), stripe (a live buyer who
  // paid; ref: the payment, so a refund or dispute takes it away), legacy
  // (wrote before the deploy). ref is "" but for stripe
  `CREATE TABLE IF NOT EXISTS mail_contact (
    address TEXT NOT NULL,
    source TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL,
    PRIMARY KEY (address, source, ref)
  )`,
  `CREATE INDEX IF NOT EXISTS mail_contact_by_ref ON mail_contact (ref)`,
  // Mail from someone the company sent outreach to that didn't reach its
  // inbox (forwarded or dropped by a routing rule, inbound-mail.ts): when,
  // and whether a person wrote it (not automated). Enough to stop
  // follow-ups and end the 30-day wait (answeredAfter); its text isn't kept
  `CREATE TABLE IF NOT EXISTS outreach_heard (
    address TEXT NOT NULL,
    at TEXT NOT NULL,
    person INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS outreach_heard_by_address ON outreach_heard (address, at)`
];

/** New Stripe-known contacts per company and UTC day (the rest are logged and ignored) */
export const STRIPE_CONTACTS_PER_DAY = 20;

/** Inbound mail before this counts for the one-time legacy backfill (the
 *  time #218 was opened: nothing written after it was public can be planted) */
export const LEGACY_BEFORE = "2026-12-06T22:33:57.000Z";

/** Columns added to outreach_sent later: root (a follow-up: the email id
 *  of the first contact it follows up; NULL for a first contact) and
 *  message_id (the Message-ID Resend gave it, read once a follow-up needs
 *  it for In-Reply-To and References). */
const OUTREACH_COLUMNS: [string, string][] = [
  ["root", "TEXT"],
  ["message_id", "TEXT"],
  // A first contact that counts for the warm-up: from an own verified
  // domain, to someone the company didn't know (not outreach: true to a
  // known contact)
  ["warm", "INTEGER NOT NULL DEFAULT 0"]
];

const ready = new WeakSet<object>();
/** The company's outreach tables (its SQLite), made on first use. */
export function ensureOutreach(sql: any) {
  if (ready.has(sql)) return;
  for (const s of OUTREACH_SQL) sql.exec(s);
  for (const [col, def] of OUTREACH_COLUMNS) {
    try {
      // Read the result: an open cursor blocks the ALTER TABLE (company-do.ts)
      [...sql.exec(`SELECT ${col} FROM outreach_sent LIMIT 1`)];
    } catch {
      sql.exec(`ALTER TABLE outreach_sent ADD COLUMN ${col} ${def}`);
    }
  }
  sql.exec(`CREATE INDEX IF NOT EXISTS outreach_sent_by_email ON outreach_sent (email_id)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS outreach_sent_by_root ON outreach_sent (root)`);
  ready.add(sql);
}

export type OutreachSuppressReason = "no" | "optout" | "bounced" | "complained" | "suppressed";
const REASON_TEXT: Record<string, string> = {
  no: "they said no",
  optout: "they used the opt-out link",
  bounced: "an earlier email to it bounced",
  complained: "they marked an earlier email as spam",
  suppressed: "the sending service won't deliver to it"
};

/** OUTREACH_DAILY_LIMIT: unset 20, "0" off, at most dailyMax. */
export function outreachDailyLimit(env?: { OUTREACH_DAILY_LIMIT?: string } | null): number {
  const v = env?.OUTREACH_DAILY_LIMIT;
  if (v === undefined || v === null || String(v).trim() === "") return OUTREACH_LIMITS.daily;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, OUTREACH_LIMITS.dailyMax) : OUTREACH_LIMITS.daily;
}

type OutreachEnv = Partial<Pick<Env, "BETTER_AUTH_SECRET" | "OUTREACH_DAILY_LIMIT" | "OUTREACH_HASH_KEY" | "ADMIN_EMAILS" | "RESEND_API_KEY">>;

/** What the gate needs from the sender (MailSender in mail.ts). */
export interface OutreachSender {
  sql: any;
  db?: D1Database;
  companyId?: string;
  userEmail?: string;
  env?: OutreachEnv;
}

// ---------- Hashes (the D1 lists hold no addresses) ----------

/** HMAC-SHA256 of an address's key with OUTREACH_HASH_KEY (hex), or null
 *  when the key isn't set. */
export async function addressHash(hashKey: string | undefined, address: string): Promise<string | null> {
  if (!hashKey) return null;
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(hashKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`mail-address\n${addressKey(address)}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Who the company knows ----------

/** Rows of a table that may not exist in this company (no apps, no list). */
function maybe(sql: any, query: string, ...args: unknown[]): any[] {
  try {
    return [...sql.exec(query, ...args)];
  } catch {
    return [];
  }
}

/** Remember that the company knows this address (an authenticated person
 *  wrote, a live Stripe buyer who paid). */
export function recordContact(sql: any, address: string, source: "mail" | "forward" | "stripe" | "legacy", at = new Date().toISOString(), ref = "") {
  ensureOutreach(sql);
  const a = singleAddress(address);
  if (!a) return;
  sql.exec(
    "INSERT INTO mail_contact (address, source, ref, at) VALUES (?, ?, ?, ?) ON CONFLICT(address, source, ref) DO UPDATE SET at = excluded.at WHERE excluded.at > mail_contact.at",
    addressKey(a),
    source,
    source === "stripe" ? String(ref || "").slice(0, 120) : "",
    at
  );
}

/** A live payment from this buyer (stripe-connect.ts): known, at most
 *  STRIPE_CONTACTS_PER_DAY new addresses a company a day (the rest logged
 *  and ignored). True when it counts. */
export function recordStripeContact(sql: any, address: string, ref: string): boolean {
  ensureOutreach(sql);
  const a = singleAddress(address);
  if (!a || !ref) return false;
  const key = addressKey(a);
  const known = [...sql.exec("SELECT 1 AS ok FROM mail_contact WHERE address = ? AND source = 'stripe' LIMIT 1", key)].length > 0;
  if (!known && !reserveDailyCount(sql, "stripe_contact", STRIPE_CONTACTS_PER_DAY)) {
    console.log("stripe contact ignored: the day's limit of new buyers as contacts");
    return false;
  }
  recordContact(sql, a, "stripe", new Date().toISOString(), ref);
  return true;
}

/** A full refund or a dispute of a payment: the contacts it made go. */
export function forgetStripeContacts(sql: any, refs: string[]): number {
  ensureOutreach(sql);
  let n = 0;
  for (const r of refs.filter(Boolean)) n += [...sql.exec("DELETE FROM mail_contact WHERE source = 'stripe' AND ref = ? RETURNING address", r)].length;
  return n;
}

/** The last time this person wrote to the company themselves (an
 *  authenticated mail, directly or forwarded), or null. */
function lastHuman(sql: any, key: string): string | null {
  const row = [...sql.exec("SELECT MAX(at) AS at FROM mail_contact WHERE address = ? AND source IN ('mail', 'forward')", key)][0] as { at: string | null } | undefined;
  return row?.at || null;
}

/** Inbound mail a person wrote from this address key (authenticated or not;
 *  never automated mail such as auto-replies), newest first: its id and
 *  time. By key, so a dot or +tag variant counts. "A person wrote" is
 *  email.person, set when it arrived (needs_reply changes once answered). */
function inboundFrom(sql: any, key: string): { id: string; at: string }[] {
  const domain = key.slice(key.lastIndexOf("@") + 1);
  const domains = domain === "gmail.com" ? ["gmail.com", "googlemail.com"] : [domain];
  const out: { id: string; at: string }[] = [];
  for (const d of domains) {
    for (const r of maybe(sql, "SELECT id, from_addr, created_at FROM email WHERE COALESCE(origin, '') != 'sent' AND person = 1 AND lower(from_addr) LIKE ? ORDER BY created_at DESC LIMIT 200", `%@${d}`)) {
      if (addressKey(singleAddress(String(r.from_addr || "")) || "") === key) out.push({ id: String(r.id), at: String(r.created_at || "") });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

/** The last time a person wrote from this address key: to the inbox
 *  (inboundFrom), through a forward or a drop rule (outreach_heard), or as
 *  a known contact (mail_contact mail or forward); null when never. */
function lastInbound(sql: any, key: string): string | null {
  const heard = [...sql.exec("SELECT MAX(at) AS at FROM outreach_heard WHERE address = ? AND person = 1", key)][0] as { at: string | null } | undefined;
  const all = [inboundFrom(sql, key)[0]?.at || null, heard?.at || null, lastHuman(sql, key)].filter((x): x is string => !!x);
  return all.length ? all.sort().at(-1)! : null;
}

/** When the person last wrote after `afterIso`, or null (answered: a
 *  follow-up stops). */
export function answeredAfter(sql: any, key: string, afterIso: string): string | null {
  ensureOutreach(sql);
  const at = lastInbound(sql, key);
  return at && at > afterIso ? at : null;
}

/** Once per company (company-do.ts ensureInit): people who wrote to it
 *  before outreach existed (a person's mail, needs_reply) count as known
 *  ("legacy": nothing proved who wrote, but they did before any outreach
 *  could have been sent); never lifts a "no". */
export function backfillLegacyContacts(sql: any): number {
  ensureOutreach(sql);
  if ([...sql.exec("SELECT 1 AS ok FROM outreach_state WHERE key = 'legacy_backfill'")].length) return 0;
  let n = 0;
  for (const r of maybe(sql, "SELECT from_addr, MAX(created_at) AS at FROM email WHERE origin = 'external' AND needs_reply = 1 AND created_at < ? GROUP BY lower(from_addr) LIMIT 5000", LEGACY_BEFORE)) {
    if (singleAddress(String(r.from_addr || ""))) {
      recordContact(sql, String(r.from_addr), "legacy", String(r.at || new Date().toISOString()));
      n++;
    }
  }
  sql.exec("INSERT INTO outreach_state (key, value) VALUES ('legacy_backfill', ?) ON CONFLICT(key) DO NOTHING", JSON.stringify({ at: new Date().toISOString(), n }));
  return n;
}

/** The company's owner: their id and address (D1). */
async function owner(s: OutreachSender): Promise<{ userId: string; email: string } | null | "unread"> {
  if (!s.db || !s.companyId) return null;
  let row: { user_id: string | null; email: string | null } | null;
  try {
    row = await s.db
      .prepare(`SELECT c.user_id, u.email FROM "company" c LEFT JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
      .bind(s.companyId)
      .first<{ user_id: string | null; email: string | null }>();
  } catch {
    return "unread";
  }
  return row?.user_id ? { userId: row.user_id, email: singleAddress(String(row.email || "")) } : null;
}

/** Whether this is the company's own or its team's address, which is never
 *  outreach: an address on one of this company's DNS-verified own email
 *  domains (never a shared apps domain), the founder, and colleagues who
 *  confirmed their address from the inviteSocial email (a confirmed,
 *  unrevoked invite or a connected account with a verified email). Only
 *  from what the platform verified. */
async function ownOrTeam(s: OutreachSender, key: string, founder: string): Promise<boolean> {
  if (founder && addressKey(founder) === key) return true;
  if (s.userEmail && addressKey(s.userEmail) === key) return true;
  if (!s.db || !s.companyId) return false;
  const db = s.db;
  const domain = key.slice(key.lastIndexOf("@") + 1);
  const own = await db
    .prepare(`SELECT 1 AS ok FROM mail_domain WHERE company_id = ? AND domain = ? AND status = 'verified'`)
    .bind(s.companyId, domain)
    .first()
    .catch(() => null);
  if (own) return true;
  const verified = async (q: string) => {
    const { results } = await db
      .prepare(q)
      .bind(s.companyId)
      .all<{ email: string | null }>()
      .catch(() => ({ results: [] as { email: string | null }[] }));
    return (results || []).some((r) => !!r.email && addressKey(singleAddress(r.email) || "") === key);
  };
  return (
    (await verified(`SELECT email FROM social_invite WHERE company_id = ? AND email_verified_at IS NOT NULL AND revoked_at IS NULL AND email IS NOT NULL LIMIT 200`)) ||
    (await verified(`SELECT owner_email AS email FROM social_account WHERE company_id = ? AND owner_kind = 'colleague' AND email_verified_at IS NOT NULL AND owner_email IS NOT NULL LIMIT 200`))
  );
}

/** Why the company knows this address (so a mail to it isn't outreach), or
 *  null: an authenticated person wrote to it, a live Stripe buyer who paid, or a
 *  confirmed newsletter subscriber. */
function knownBecause(sql: any, key: string): "wrote" | "subscriber" | "stripe" | null {
  const sources = new Set(([...sql.exec("SELECT source FROM mail_contact WHERE address = ?", key)] as { source: string }[]).map((r) => r.source));
  if (sources.has("mail") || sources.has("forward") || sources.has("legacy")) return "wrote";
  if (maybe(sql, "SELECT 1 AS ok FROM list_subscriber WHERE env = 'production' AND address = ? AND status = 'confirmed' LIMIT 1", key).length) return "subscriber";
  // Only a payment: known, but still never to an address on the platform's list
  if (sources.has("stripe")) return "stripe";
  return null;
}

// ---------- The platform's list ----------

/** Put an address on the platform's suppression list (first contacts from
 *  every company skip it). A hard bounce expires after platformBounceDays;
 *  a complaint or Resend's suppression stays. Never throws. */
export async function platformSuppress(env: { DB: D1Database; OUTREACH_HASH_KEY?: string }, address: string, reason: "bounced" | "complained" | "suppressed"): Promise<void> {
  const a = singleAddress(address);
  const hash = a ? await addressHash(env.OUTREACH_HASH_KEY, a) : null;
  if (!hash) return;
  const now = Date.now();
  const expires = reason === "bounced" ? new Date(now + OUTREACH_LIMITS.platformBounceDays * DAY_MS).toISOString() : null;
  await env.DB.prepare(
    `INSERT INTO mail_suppression (address_hash, reason, at, expires_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(address_hash) DO UPDATE SET reason = CASE WHEN mail_suppression.reason = 'bounced' THEN excluded.reason ELSE mail_suppression.reason END,
       at = excluded.at, expires_at = CASE WHEN excluded.expires_at IS NULL OR mail_suppression.expires_at IS NULL THEN NULL ELSE excluded.expires_at END`
  )
    .bind(hash, reason, new Date(now).toISOString(), expires)
    .run()
    .catch((e: unknown) => console.log("platform suppression not recorded", String(e).slice(0, 120)));
}

/** Admin: whether an address is on the platform's list; remove: take it off. */
export async function platformListAdmin(env: { DB: D1Database; OUTREACH_HASH_KEY?: string }, address: string, remove: boolean): Promise<Record<string, unknown>> {
  const a = singleAddress(address);
  if (!a) return { error: "address is one email address" };
  const hash = await addressHash(env.OUTREACH_HASH_KEY, a);
  if (!hash) return { error: "OUTREACH_HASH_KEY isn't set" };
  const row = await env.DB.prepare(`SELECT reason, at, expires_at FROM mail_suppression WHERE address_hash = ?`).bind(hash).first();
  if (remove && row) await env.DB.prepare(`DELETE FROM mail_suppression WHERE address_hash = ?`).bind(hash).run();
  return { listed: !!row, ...(row ? { entry: row } : {}), ...(remove ? { removed: !!row } : {}) };
}

/** Daily (cron): expired bounces off the platform list; first contacts
 *  older than 30 days forgotten. */
export async function pruneOutreach(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.prepare(`DELETE FROM mail_suppression WHERE expires_at IS NOT NULL AND expires_at < ?`).bind(new Date(now).toISOString()).run();
  await db.prepare(`DELETE FROM outreach_first WHERE at < ?`).bind(new Date(now - (OUTREACH_LIMITS.perRecipientDays + 1) * DAY_MS).toISOString()).run();
}

// ---------- Blocks (said no, bounced, complained) ----------

/** Put an address on the company's outreach suppression list (its SQLite). */
export function outreachSuppress(sql: any, address: string, reason: OutreachSuppressReason): { ok: true } {
  ensureOutreach(sql);
  const one = singleAddress(address);
  if (one) sql.exec("INSERT INTO outreach_suppression (address, reason, at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET reason = excluded.reason, at = excluded.at", addressKey(one), reason, new Date().toISOString());
  return { ok: true };
}

/** The same block for every company of the founder (D1, hashed). Never throws. */
export async function blockForFounder(env: { DB: D1Database; OUTREACH_HASH_KEY?: string }, companyId: string, address: string, reason: OutreachSuppressReason): Promise<void> {
  try {
    const a = singleAddress(address);
    const hash = a ? await addressHash(env.OUTREACH_HASH_KEY, a) : null;
    if (!hash) return;
    const row = await env.DB.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string | null }>();
    if (!row?.user_id) return;
    await env.DB.prepare(`INSERT INTO outreach_block (user_id, address_hash, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, address_hash) DO UPDATE SET reason = excluded.reason, at = excluded.at`)
      .bind(row.user_id, hash, reason, new Date().toISOString())
      .run();
  } catch (e) {
    console.log("founder block not recorded", String(e).slice(0, 120));
  }
}

// ---------- The gate ----------

/** What a first contact or a follow-up took, given back by releaseOutreach. */
export interface OutreachPlaces {
  rowId: number;
  day: string;
  userKey?: string;
  platform?: boolean;
  first?: { userId: string; hash: string };
  /** A follow-up: its row, and with counted (from a brand address) its
   *  place of the company's daily outreach limit; no other cap */
  followUp?: true;
  counted?: true;
}

/** The outreach decision for one email (sendCompanyEmail, before it takes a
 *  place of the daily budget): not outreach, a first contact (with its
 *  places), a follow-up (its row), or why not. ownCap: a paying company's
 *  first contact from its own verified domain, counted by the outreach
 *  caps only (not the company's general daily email limit); a follow-up
 *  never takes a place of that limit either. */
export type OutreachGate =
  | { firstContact: false; followUp?: undefined }
  | ({ firstContact: true; key: string; limit: number; ownCap?: true } & OutreachPlaces)
  | ({ firstContact: false; followUp: true; key: string; ownCap?: true } & OutreachPlaces)
  | { error: string };

/** How the email goes out, for the gate (sendCompanyEmail): ownDomain:
 *  from one of the company's verified own email domains (not a brand
 *  address); followUp: the first contact it follows up (followUpSource). */
export interface OutreachAsk {
  ownDomain?: boolean;
  followUp?: { root: string; rootAt: number };
}

/** A follow-up's thread (followUpOf in sendMail): the earlier outreach
 *  email it answers, and the first contact that started it. */
export interface FollowUpSource {
  /** The earlier email (its id in the email table) */
  emailId: string;
  to: string;
  from: string;
  subject: string;
  /** The first contact's email id and when it went out */
  root: string;
  rootAt: number;
}

/** The earlier outreach email a follow-up answers: an email the company
 *  sent as a first contact or a follow-up of one (outreach_sent), or why
 *  not. */
export function followUpSource(sql: any, emailId: unknown): FollowUpSource | { error: string } {
  ensureOutreach(sql);
  const id = String(emailId || "").trim();
  const e = id ? (maybe(sql, "SELECT id, subject, from_addr, to_addr, origin FROM email WHERE id = ?", id)[0] as any) : undefined;
  if (!e || e.origin !== "sent") return { error: "Not sent: followUpOf is the email_id of an email the company sent (sendMail answers with it; listMail shows it)." };
  const row = [...sql.exec("SELECT root, at FROM outreach_sent WHERE email_id = ? AND status != 'sending' LIMIT 1", id)][0] as { root: string | null; at: number } | undefined;
  if (!row) {
    return {
      error:
        "Not sent: followUpOf must be an outreach email (a first email to someone who never wrote to the company, or a follow-up of one). To someone who wrote to the company, answer their email instead (draftReply, or sendMail without followUpOf)."
    };
  }
  const root = row.root || id;
  const first = row.root ? ([...sql.exec("SELECT at FROM outreach_sent WHERE email_id = ? AND root IS NULL LIMIT 1", root)][0] as { at: number } | undefined) : row;
  if (!first) return { error: "Not sent: the first email of this thread is no longer kept. Send a new first email instead." };
  // The thread's subject: the first contact's
  const rootEmail = row.root ? (maybe(sql, "SELECT subject FROM email WHERE id = ?", root)[0] as { subject?: string } | undefined) : e;
  const subject = String(rootEmail?.subject ?? e.subject ?? "").replace(/^\s*((re|aw|sv|antw)\s*:\s*)+/i, "");
  return { emailId: id, to: String(e.to_addr || ""), from: String(e.from_addr || "").toLowerCase(), subject, root, rootAt: Number(first.at) };
}

/** A follow-up's subject: the earlier one with "Re: " (once). */
export function followUpSubject(subject: string): string {
  const s = String(subject || "").trim();
  return /^re\s*:/i.test(s) ? s : `Re: ${s}`;
}

/** outreach_sent.message_id when Resend gave none (not read again) */
const NO_MESSAGE_ID = "-";
/** A Message-ID as a header may carry it: <local@domain>, nothing else. */
const MESSAGE_ID = /^<[^<>\s@]{1,200}@[^<>\s@]{1,200}>$/;

/** In-Reply-To and References for a follow-up of `upTo` in the thread of
 *  `root`: the Message-IDs of the thread's emails up to it (the last 10),
 *  oldest first, as kept. At most one Resend GET (/emails/:id, message_id)
 *  per follow-up: for `upTo` when it was never read; what it answered is
 *  kept, a missing one as NO_MESSAGE_ID (never read again). {} when `upTo`
 *  has none: the follow-up still goes, with "Re:" in its subject. Never
 *  throws. */
export async function threadHeaders(sql: any, apiKey: string, root: string, upTo: string): Promise<Record<string, string>> {
  try {
    ensureOutreach(sql);
    const rows = [...sql.exec("SELECT id, email_id, resend_id, message_id FROM outreach_sent WHERE (email_id = ? OR root = ?) AND status != 'sending' ORDER BY at, id", root, root)] as {
      id: number;
      email_id: string | null;
      resend_id: string | null;
      message_id: string | null;
    }[];
    const end = rows.findIndex((r) => r.email_id === upTo);
    if (end < 0) return {};
    const ids: string[] = [];
    for (const r of rows.slice(Math.max(0, end - 9), end + 1)) {
      let mid = r.message_id && MESSAGE_ID.test(r.message_id) ? r.message_id : "";
      // Only the email answered is read, once; the others as kept
      if (r.email_id === upTo && r.message_id === null && r.resend_id && /^[A-Za-z0-9_-]{1,100}$/.test(r.resend_id)) {
        const res = await fetch(`https://api.resend.com/emails/${r.resend_id}`, { headers: { Authorization: `Bearer ${apiKey}` } }).catch(() => null);
        const j = res && res.ok ? ((await res.json().catch(() => null)) as any) : null;
        const got = String(j?.message_id || "").trim();
        mid = MESSAGE_ID.test(got) ? got : "";
        sql.exec("UPDATE outreach_sent SET message_id = ? WHERE id = ?", mid || NO_MESSAGE_ID, r.id);
      }
      if (mid) ids.push(mid);
      else if (r.email_id === upTo) return {};
    }
    return ids.length ? { "In-Reply-To": ids[ids.length - 1], References: ids.join(" ") } : {};
  } catch (e) {
    console.log("outreach: thread headers not read", String(e).slice(0, 120));
    return {};
  }
}

/** A paying company's first contacts a day from its own verified domain:
 *  `base` (the company's limit) plus OUTREACH_WARMUP.step for each clean
 *  day of the last windowDays since the guard last started (a pause starts
 *  the warm-up over), up to OUTREACH_WARMUP.ceiling (never below base). */
export function warmupLimit(sql: any, base: number, now = Date.now()): { limit: number; cleanDays: number; ceiling: number } {
  ensureOutreach(sql);
  const W = OUTREACH_WARMUP;
  const ceiling = Math.max(base, W.ceiling);
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const from = Math.max(guardSince(sql), today - W.windowDays * DAY_MS);
  const days = [
    ...sql.exec(
      `SELECT CAST(at / ${DAY_MS} AS INTEGER) AS d, SUM(warm) AS n, SUM(CASE WHEN status IN ('bounced', 'suppressed', 'complained') THEN 1 ELSE 0 END) AS bad
       FROM outreach_sent WHERE root IS NULL AND status != 'sending' AND at >= ? AND at < ? GROUP BY d`,
      from,
      today
    )
  ] as { d: number; n: number; bad: number }[];
  const cleanDays = days.filter((r) => Number(r.n) >= W.minPerDay && !Number(r.bad)).length;
  return { limit: Math.min(ceiling, base + W.step * cleanDays), cleanDays, ceiling };
}

/** The owner's alert once the platform's first contacts of the day reach
 *  OUTREACH_CAP_ALERT of DAILY_CAPS.outreach (at most once a day). Never
 *  throws. */
export const OUTREACH_CAP_ALERT = 0.8;
async function platformCapAlert(db: D1Database, env: OutreachEnv | undefined): Promise<void> {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const n = Number((await db.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = 'outreach'`).bind(day).first<{ n: number }>())?.n) || 0;
    const cap = DAILY_CAPS.outreach;
    if (n < Math.ceil(cap * OUTREACH_CAP_ALERT)) return;
    await alertOwner(
      { DB: db, ADMIN_EMAILS: env?.ADMIN_EMAILS || "", RESEND_API_KEY: env?.RESEND_API_KEY || "" } as any,
      "outreach_platform_cap",
      `Outreach: ${n} of ${cap} first emails today`,
      `<p>All companies together sent ${n} first emails today; the platform's cap is ${cap} (DAILY_CAPS.outreach, caps.ts). At the cap every company's first emails stop until tomorrow (UTC).</p>`,
      20 * 3600_000
    );
  } catch (e) {
    console.log("outreach cap alert failed", String(e).slice(0, 120));
  }
}

export async function outreachGate(s: OutreachSender, to: string, asked: boolean | undefined, how: OutreachAsk = {}): Promise<OutreachGate> {
  const sql = s.sql;
  ensureOutreach(sql);
  const key = addressKey(to);
  const unread = { error: "Not sent: OpenPolsia couldn't check this address just now. Try again in a minute." };
  const owned = await owner(s);
  // D1 failed: nothing goes out unchecked
  if (owned === "unread") return unread;
  const who = owned;
  const hash = await addressHash(s.env?.OUTREACH_HASH_KEY, key);
  // Said no, bounced or complained (this company, or any of the founder's):
  // no email at all, until they write again themselves
  const local = [...sql.exec("SELECT reason, at FROM outreach_suppression WHERE address = ?", key)][0] as { reason: string; at: string } | undefined;
  let block: { reason: string; at: string } | null = local || null;
  if (hash && who && s.db) {
    let b: { reason: string; at: string } | null;
    try {
      b = await s.db.prepare(`SELECT reason, at FROM outreach_block WHERE user_id = ? AND address_hash = ?`).bind(who.userId, hash).first<{ reason: string; at: string }>();
    } catch (e) {
      console.log("outreach: founder block not read", String(e).slice(0, 120));
      return unread;
    }
    if (b && (!block || b.at > block.at)) block = b;
  }
  if (block) {
    const wrote = lastHuman(sql, key);
    // (Their "no" is an email too, stored just before the block)
    if (!wrote || wrote <= block.at) {
      return { error: `Not sent: ${to} asked not to get email from this company (${REASON_TEXT[block.reason] || "said no"}, ${block.at.slice(0, 10)}). Only once they write to the company again can it answer.` };
    }
  }
  // The company's own and its team's addresses, and people it knows
  if (await ownOrTeam(s, key, who?.email || "")) return { firstContact: false };
  // A follow-up stops once they answered (any mail a person wrote, also one
  // the server couldn't authenticate, also one forwarded or dropped by a
  // routing rule): from then on it is a conversation. Someone the company
  // knows by now gets normal mail, never a follow-up (no silent switch to
  // mail without the opt-out line)
  const fu = how.followUp;
  const knownNow = knownBecause(sql, key);
  if (fu) {
    const answer = answeredAfter(sql, key, new Date(fu.rootAt).toISOString());
    if (answer) return { error: `Not sent: ${to} answered on ${answer.slice(0, 10)}, so follow-ups stop. Answer their email instead (draftReply, or sendMail without followUpOf).` };
    if (knownNow) return { error: `Not sent: ${to} is someone the company knows now (${knownNow === "wrote" ? "they wrote to it" : knownNow === "subscriber" ? "a confirmed subscriber" : "a paying customer"}), so no follow-up: write to them with sendMail without followUpOf.` };
  }
  const known = asked ? null : knownNow;
  if (known === "stripe") {
    // Known only from a payment: not when the platform's list has the address
    if (!hash || !s.db) return { error: "Not sent: OpenPolsia couldn't check this address just now. Try again in a minute." };
    let listed: unknown;
    try {
      listed = await s.db.prepare(`SELECT 1 AS ok FROM mail_suppression WHERE address_hash = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(hash, new Date().toISOString()).first();
    } catch {
      return unread;
    }
    if (listed) return { error: `Not sent: OpenPolsia doesn't send email to ${to} for this company.` };
    return { firstContact: false };
  }
  if (known) return { firstContact: false };

  // Outreach: a first contact, or a follow-up of one
  const limit = outreachDailyLimit(s.env);
  if (limit === 0) return { error: "Not sent: first emails to people who never wrote to the company (outreach) are off on OpenPolsia for now. Mail to people who wrote to the company still goes." };
  if (!s.env?.BETTER_AUTH_SECRET || !s.companyId || !s.db || !hash || !who) return { error: "Not sent: outreach (a first email to someone who never wrote to the company) isn't available here." };
  const db = s.db;
  const p = outreachPaused(sql);
  if (p) return { error: `Not sent: this company's outreach is paused: ${p.reason} Mail to people who wrote to the company still goes. The founder has a card about it.` };
  if (maybe(sql, "SELECT 1 AS ok FROM app_mail_suppression WHERE address = ?", key).length) {
    return { error: `Not sent: ${to} is on this company's suppression list (an earlier email bounced, was marked as spam, or they unsubscribed).` };
  }
  const platformListed = async (): Promise<boolean | null> => {
    try {
      return !!(await db.prepare(`SELECT 1 AS ok FROM mail_suppression WHERE address_hash = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(hash, new Date().toISOString()).first());
    } catch (e) {
      console.log("outreach: platform list not read", String(e).slice(0, 120));
      return null;
    }
  };

  if (fu) {
    // A follow-up: no 30-day wait; the footer, the stops (no, bounce,
    // complaint, an answer), the pause, the breaker and the lists stay.
    // A paying company from its own domain: no cap at all (the company's
    // own responsibility). Else each takes a place of the company's daily
    // outreach limit (and, in mail.ts, of its daily email limit); from a
    // brand address also at most brandPerThread a thread, brandGapHours
    // apart
    if (await breakerTripped(db)) return { error: "Not sent: OpenPolsia has paused outreach for all companies for now (the shared sending account's bounce or complaint rate is too high). Mail to people who wrote to the company still goes." };
    const listed = await platformListed();
    if (listed === null) return unread;
    if (listed) return { error: `Not sent: OpenPolsia doesn't send email to ${to}.` };
    const F = OUTREACH_FOLLOW_UPS;
    // From an own domain a paying company's follow-ups have no cap at all;
    // a free company's count in its daily outreach (and email) limit
    const uncapped = !!how.ownDomain && (await isPaidCompany(db, s.companyId));
    if (!how.ownDomain) {
      // (Rows still sending count too, so two at once can't both pass)
      const t = [...sql.exec("SELECT SUM(CASE WHEN root IS NOT NULL THEN 1 ELSE 0 END) AS n, MAX(at) AS last FROM outreach_sent WHERE email_id = ? OR root = ?", fu.root, fu.root)][0] as { n: number | null; last: number | null };
      if (Number(t.n) >= F.brandPerThread) {
        return { error: `Not sent: from the company's shared address a thread gets at most ${F.brandPerThread} follow-ups, and this one had them. From the company's own email domain (setupMailDomain) there is no such limit.` };
      }
      const next = Number(t.last) + F.brandGapHours * 3600_000;
      if (t.last && Date.now() < next) {
        return { error: `Not sent: from the company's shared address follow-ups go at least ${F.brandGapHours} hours apart; the next one in this thread from ${new Date(next).toISOString().slice(0, 16).replace("T", " ")} UTC.` };
      }
    }
    if (!uncapped && !reserveDailyCount(sql, "outreach", limit)) {
      return {
        error: `Not sent: this company already sent ${limit} outreach emails today (the outreach limit: first emails and follow-ups count). Try the rest tomorrow.${how.ownDomain ? payLifts(null, false, false) : ""}`
      };
    }
    const row = [...sql.exec("INSERT INTO outreach_sent (address, at, status, root) VALUES (?, ?, 'sending', ?) RETURNING id", key, Date.now(), fu.root)][0] as { id: number };
    const day = new Date().toISOString().slice(0, 10);
    return uncapped
      ? { firstContact: false, followUp: true, ownCap: true, key, rowId: Number(row.id), day }
      : { firstContact: false, followUp: true, counted: true, key, rowId: Number(row.id), day };
  }

  // A first contact. A paying company from its own verified domain: the
  // warm-up limit, and the founder's cap paidCeiling higher; else as is
  const raised = !!how.ownDomain && (await isPaidCompany(db, s.companyId));
  const dayLimit = raised ? warmupLimit(sql, limit).limit : limit;
  const since = Date.now() - OUTREACH_LIMITS.perRecipientDays * DAY_MS;
  const prior = [...sql.exec("SELECT MAX(at) AS at FROM outreach_sent WHERE address = ? AND at > ? AND root IS NULL", key, since)][0] as { at: number | null } | undefined;
  const once = (at: number | string) =>
    `Not sent: ${to} got a first email on ${new Date(at).toISOString().slice(0, 10)} and hasn't answered. At most one first email per address in ${OUTREACH_LIMITS.perRecipientDays} days (for all of the founder's companies); a follow-up in its thread goes with followUpOf (its email_id).`;
  // They answered since (any mail from them, also one the server couldn't
  // authenticate): a conversation, so no 30-day wait; the footer and the
  // caps stay, since nothing proves who wrote
  const answered = lastInbound(sql, key);
  const answeredSince = (at: number | string) => !!answered && answered > new Date(at).toISOString();
  if (prior?.at && !answeredSince(prior.at)) return { error: once(prior.at) };
  // The company's places, in the same synchronous step as the checks above,
  // so two sends at once can't both pass (given back by releaseOutreach)
  if (!reserveDailyCount(sql, "outreach", dayLimit)) {
    const more = raised
      ? ` It grows by ${OUTREACH_WARMUP.step} for each clean day (${OUTREACH_WARMUP.minPerDay} or more first emails from the company's own domain, none bounced or marked as spam), up to ${Math.max(limit, OUTREACH_WARMUP.ceiling)}.`
      : how.ownDomain
        ? payLifts(null, false, true)
        : "";
    return { error: `Not sent: this company already sent ${dayLimit} first emails today to people who never wrote to it (the outreach limit). Mail to people who wrote to the company still goes; try the rest tomorrow.${more}` };
  }
  const warm = how.ownDomain && !knownNow ? 1 : 0;
  const row = [...sql.exec("INSERT INTO outreach_sent (address, at, status, warm) VALUES (?, ?, 'sending', ?) RETURNING id", key, Date.now(), warm)][0] as { id: number };
  const places: OutreachPlaces = { rowId: Number(row.id), day: new Date().toISOString().slice(0, 10) };
  const refuse = (error: string, keepPlace = false) => {
    if (keepPlace) {
      sql.exec("DELETE FROM outreach_sent WHERE id = ? AND status = 'sending'", places.rowId);
      return { error };
    }
    releaseOutreach(sql, db, places);
    return { error };
  };

  // The platform's: the breaker, the platform and founder caps, the
  // platform's list, one per address per 30 days for the founder
  if (await breakerTripped(db)) return refuse("Not sent: OpenPolsia has paused first emails for all companies for now (the shared sending account's bounce or complaint rate is too high). Mail to people who wrote to the company still goes.");
  if (!(await reserveDailyCap(db, "outreach"))) return refuse("Not sent: OpenPolsia's first emails for today are used up for all companies. Try again tomorrow.");
  places.platform = true;
  await platformCapAlert(db, s.env);
  const userKey = `outreach_user:${who.userId}`;
  const userLimit = paidCeiling(OUTREACH_LIMITS.userDaily, raised);
  if (!(await reserveDailyLimit(db, userKey, userLimit))) {
    return refuse(`Not sent: ${userLimit} first emails went out today from all of this founder's companies (the limit per founder). Try again tomorrow.`);
  }
  places.userKey = userKey;
  const listed = await platformListed();
  if (listed === null) return refuse("Not sent: OpenPolsia couldn't check this address just now. Try again in a minute.");
  // (No reason given, and the places stay used: the list can't be probed for free)
  if (listed) return refuse(`Not sent: OpenPolsia doesn't send a first email to ${to}.`, true);
  const nowIso = new Date().toISOString();
  const gate = { firstContact: true as const, key, limit: dayLimit, ...(raised ? { ownCap: true as const } : {}) };
  const taken = await db
    .prepare(
      `INSERT INTO outreach_first (user_id, address_hash, company_id, at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(user_id, address_hash) DO UPDATE SET company_id = excluded.company_id, at = excluded.at WHERE outreach_first.at < ?5
       RETURNING at`
    )
    .bind(who.userId, hash, s.companyId, nowIso, new Date(since).toISOString())
    .first()
    .catch(() => undefined);
  if (taken === undefined) return refuse("Not sent: OpenPolsia couldn't check this address just now. Try again in a minute.");
  if (!taken) {
    const r = await db.prepare(`SELECT at FROM outreach_first WHERE user_id = ? AND address_hash = ?`).bind(who.userId, hash).first<{ at: string }>().catch(() => null);
    // (They answered this company since: allowed, and the founder's 30 days stay as they were)
    if (!r?.at || !answeredSince(r.at)) return refuse(once(r?.at || nowIso));
    return { ...gate, ...places };
  }
  places.first = { userId: who.userId, hash };
  return { ...gate, ...places };
}

/** A first contact or follow-up that wasn't sent after all: its places back. */
export function releaseOutreach(sql: any, db: D1Database | undefined, p: OutreachPlaces) {
  sql.exec("DELETE FROM outreach_sent WHERE id = ? AND status = 'sending'", p.rowId);
  if (p.followUp) {
    if (p.counted) releaseDailyCount(sql, "outreach");
    return;
  }
  releaseDailyCount(sql, "outreach");
  if (!db) return;
  const done = Promise.all([
    p.platform ? releaseDailyAmount(db, "outreach", 1, p.day) : null,
    p.userKey ? releaseDailyAmount(db, p.userKey, 1, p.day) : null,
    p.first ? db.prepare(`DELETE FROM outreach_first WHERE user_id = ? AND address_hash = ?`).bind(p.first.userId, p.first.hash).run().catch(() => null) : null
  ]);
  done.catch(() => null);
}

/** The opt-out link's signature (HMAC, BETTER_AUTH_SECRET). */
async function optOutToken(secret: string, companyId: string, address: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`outreach-no\n${companyId}\n${address}`));
  return b64url(new Uint8Array(sig)).slice(0, 32);
}

/** The opt-out link of one company's outreach to one address. */
export async function optOutUrl(secret: string, companyId: string, address: string, origin = `https://${PLATFORM_DOMAIN}`): Promise<string> {
  const a = singleAddress(address) || address;
  const q = new URLSearchParams({ c: companyId, a: b64url(new TextEncoder().encode(a)), t: await optOutToken(secret, companyId, a) });
  return `${origin}${OUTREACH_OPTOUT_PATH}?${q}`;
}

/** The line the platform adds to every first contact. */
export function optOutLine(url: string): string {
  return `\n\n--\nNot interested? Reply "no" and we won't write again. Or open: ${url}`;
}

/** What a first contact goes out with: its text with the opt-out line,
 *  List-Unsubscribe (one-click) and the tags the webhook reads. */
export async function outreachExtras(s: OutreachSender, to: string, body: string): Promise<{ body: string; headers: Record<string, string>; tags: { name: string; value: string }[] }> {
  const url = await optOutUrl(String(s.env?.BETTER_AUTH_SECRET), String(s.companyId), to);
  return {
    body: body.replace(/\s+$/, "") + optOutLine(url),
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    tags: [
      { name: "op_company", value: String(s.companyId) },
      { name: "op_kind", value: OUTREACH_KIND }
    ]
  };
}

/** Any other company email went out: counted in the shared breaker's
 *  numbers too (its bounces and complaints are, app-mail.ts). Never throws. */
export function countCompanyMailSent(db: D1Database): Promise<unknown> {
  return countMailStat(db, "apps", "sent").catch((e) => console.log("company mail stat failed", String(e).slice(0, 120)));
}

/** A first contact or a follow-up went out: remembered for the guard and
 *  the replies (pruned after keepDays), and counted in the shared
 *  breaker's numbers. */
export function recordOutreach(sql: any, db: D1Database | undefined, p: { rowId: number; followUp?: true }, emailId: string, resendId: string | null, now = Date.now()): Promise<unknown> {
  ensureOutreach(sql);
  sql.exec("DELETE FROM outreach_sent WHERE at < ?", now - OUTREACH_LIMITS.keepDays * DAY_MS);
  sql.exec("DELETE FROM outreach_heard WHERE at < ?", new Date(now - OUTREACH_LIMITS.keepDays * DAY_MS).toISOString());
  sql.exec("UPDATE outreach_sent SET email_id = ?, resend_id = ?, status = 'sent', at = ? WHERE id = ?", emailId, resendId || null, now, p.rowId);
  // Only first contacts count as sent in the shared breaker's numbers: its
  // rate is per prospect, follow-ups can't thin it out
  if (p.followUp) return Promise.resolve();
  return db ? countMailStat(db, "apps", "sent", now).catch((e) => console.log("outreach stat failed", String(e).slice(0, 120))) : Promise.resolve();
}

/** Right before the send (sendCompanyEmail): whether the person said no,
 *  bounced or complained (this company's list), or, for a follow-up,
 *  answered since its first contact, while the email was being made; the
 *  refusal, or null. */
export function outreachRecheck(sql: any, key: string, followUpRootAt?: number): string | null {
  ensureOutreach(sql);
  const block = [...sql.exec("SELECT reason, at FROM outreach_suppression WHERE address = ?", key)][0] as { reason: string; at: string } | undefined;
  if (block) {
    const wrote = lastHuman(sql, key);
    if (!wrote || wrote <= block.at) return `Not sent: ${key} asked not to get email from this company (${REASON_TEXT[block.reason] || "said no"}, ${block.at.slice(0, 10)}).`;
  }
  if (followUpRootAt !== undefined) {
    const answer = answeredAfter(sql, key, new Date(followUpRootAt).toISOString());
    if (answer) return `Not sent: ${key} answered on ${answer.slice(0, 10)}, so follow-ups stop. Answer their email instead (draftReply, or sendMail without followUpOf).`;
  }
  return null;
}

// ---------- Pause ----------

export function outreachPaused(sql: any): { at: string; reason: string } | null {
  ensureOutreach(sql);
  const row = [...sql.exec("SELECT value FROM outreach_state WHERE key = 'paused'")][0] as { value: string } | undefined;
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    return { at: String(v.at || ""), reason: String(v.reason || "") };
  } catch {
    return { at: "", reason: "paused." };
  }
}

/** Pause the company's outreach; true when it wasn't paused yet. */
export function pauseOutreach(sql: any, reason: string, now = Date.now()): boolean {
  if (outreachPaused(sql)) return false;
  sql.exec("INSERT INTO outreach_state (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO NOTHING", JSON.stringify({ at: new Date(now).toISOString(), reason }));
  return true;
}

/** The owner turns it back on: the bounces counted so far are forgiven
 *  (the guard counts first contacts after now); the suppressions stay. */
export function unpauseOutreach(sql: any, now = Date.now()): { ok: true; wasPaused: boolean } {
  const was = !!outreachPaused(sql);
  sql.exec("DELETE FROM outreach_state WHERE key = 'paused'");
  sql.exec("INSERT INTO outreach_state (key, value) VALUES ('since', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(now));
  return { ok: true, wasPaused: was };
}

function guardSince(sql: any): number {
  const row = [...sql.exec("SELECT value FROM outreach_state WHERE key = 'since'")][0] as { value: string } | undefined;
  return Number(row?.value) || 0;
}

/** The pause reason of a complaint (outreachEvent pauses on any). */
const COMPLAINT_REASON = (n: number) => `${n === 1 ? "A recipient" : `${n} recipients`} marked the company's outreach email as spam.`;

/** Why outreach should pause now, or null: since the guard last started, a
 *  complaint about any outreach email (first contact or follow-up); or, over
 *  the first contacts of the last guardDays, at least guardMinBounces hard
 *  bounces (of them or their follow-ups: one per address at most, a bounce
 *  blocks it) that are more than bounceRate of those first contacts.
 *  Follow-ups don't count as sends, so they can't thin the rate out. */
export function outreachPauseReason(sql: any, now = Date.now()): string | null {
  const L = OUTREACH_LIMITS;
  const since = guardSince(sql);
  const complaints = Number(([...sql.exec("SELECT COUNT(*) AS n FROM outreach_sent WHERE status = 'complained' AND at > ?", since)][0] as any)?.n) || 0;
  if (complaints >= L.complaints) return COMPLAINT_REASON(complaints);
  const from = Math.max(since, now - L.guardDays * DAY_MS);
  const firsts = Number(([...sql.exec("SELECT COUNT(*) AS n FROM outreach_sent WHERE root IS NULL AND status != 'sending' AND at > ?", from)][0] as any)?.n) || 0;
  const bounces = Number(([...sql.exec("SELECT COUNT(*) AS n FROM outreach_sent WHERE status = 'bounced' AND at > ?", from)][0] as any)?.n) || 0;
  if (bounces >= L.guardMinBounces && bounces > firsts * L.bounceRate) {
    return `${bounces} of the company's ${firsts} first emails of the last ${L.guardDays} days bounced (more than ${L.bounceRate * 100}%).`;
  }
  return null;
}

/** An event of the Resend webhook for one of the company's emails
 *  (handleOutboundEvent in app-mail.ts; kind outreach or mail): after a
 *  hard bounce, suppression or complaint the address is blocked for this
 *  company (and, by the caller, the founder); for outreach the guard may
 *  pause it. paused: the reason, when it paused just now; block: what the
 *  caller blocks for the founder. */
export interface OutreachEvent {
  type: "bounced" | "complained" | "suppressed";
  resendId: string;
  to: string;
  bounceType?: string;
  bounceSubType?: string;
  /** Mail to a known contact (op_kind mail): no guard */
  kind?: "outreach" | "mail";
}

export function outreachEvent(sql: any, ev: OutreachEvent): { ok: true; paused?: string; block?: { address: string; reason: OutreachSuppressReason } } {
  ensureOutreach(sql);
  const row =
    ev.kind === "mail" ? undefined : ([...sql.exec("SELECT id, address FROM outreach_sent WHERE resend_id = ?", String(ev.resendId))][0] as { id: number; address: string } | undefined);
  const to = row?.address || (singleAddress(ev.to) ? addressKey(singleAddress(ev.to)) : "");
  const hard = ev.type === "bounced" && ev.bounceType === "Permanent";
  if (ev.type === "bounced" && !hard) return { ok: true };
  // An address already on Resend's list wasn't sent to: suppressed, not a bounce of ours
  const status: OutreachSuppressReason = ev.type === "complained" ? "complained" : ev.type === "suppressed" || ev.bounceSubType === "Suppressed" ? "suppressed" : "bounced";
  if (to) outreachSuppress(sql, to, status);
  const block = to ? { address: to, reason: status } : undefined;
  // (A suppression marks the row too: the warm-up's day isn't clean; the
  // guard doesn't count it, nothing went out)
  if (row) sql.exec("UPDATE outreach_sent SET status = ? WHERE id = ? AND status != 'complained'", status, row.id);
  if (!row || status === "suppressed" || outreachPaused(sql)) return { ok: true, ...(block ? { block } : {}) };
  // A complaint about any outreach email, however old: paused
  const reason = status === "complained" ? COMPLAINT_REASON(1) : outreachPauseReason(sql);
  if (reason && pauseOutreach(sql, reason)) return { ok: true, paused: reason, ...(block ? { block } : {}) };
  return { ok: true, ...(block ? { block } : {}) };
}

// ---------- Replies (the company DO stores inbound mail) ----------

/** A reply that says no: its first line of new text (or, when empty, the
 *  subject without Re:) is one of these, give or take case and punctuation.
 *  Only plain refusals: anything longer is for the AI to read (markNoReply
 *  saidNo). */
export const NO_REPLIES = [
  "no", "no thanks", "no thank you", "no thanks bye", "stop", "unsubscribe", "unsubscribe me", "remove me", "please remove me", "remove me from your list",
  "take me off your list", "please take me off your list", "not interested", "no interest", "do not contact me", "don t contact me", "don t email me", "do not email me",
  // Dutch, German, French, Spanish, Italian, Portuguese
  "nee", "nee dank je", "nee dank u", "nee bedankt", "geen interesse", "afmelden", "niet geïnteresseerd",
  "nein", "nein danke", "kein interesse", "abmelden", "bitte abmelden",
  "non", "non merci", "pas intéressé", "pas intéressée", "désabonner", "désinscription",
  "no gracias", "no me interesa", "baja", "darme de baja",
  "no grazie", "non mi interessa", "disiscrivimi", "cancellami",
  "não", "não obrigado", "não obrigada", "não tenho interesse"
];

export function saysNo(subject: string, body: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  // The new text: up to the quoted earlier mail or a signature
  const lines: string[] = [];
  for (const raw of String(body || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith(">") || /^-{2,}\s*original message/i.test(line) || /^on .{3,200} wrote:?$/i.test(line) || /^from:\s/i.test(line) || line === "--") break;
    if (line) lines.push(line);
  }
  const first = lines[0] || String(subject || "").replace(/^\s*((re|aw|sv|antw)\s*:\s*)+/i, "");
  // Only a plain refusal: anything more than a short sign-off ("Jane",
  // "Best, Jane Doe") after it, or a question, is an answer for the AI
  const rest = lines.slice(1).join(" ");
  if (rest.includes("?") || norm(rest).split(" ").filter(Boolean).length > 4) return false;
  return NO_REPLIES.includes(norm(first));
}

/** An inbound email just stored (company DO, POST /emails): when it comes
 *  from an address the company sent outreach to, it is tagged "reply"; the
 *  first reply after a first contact that is a plain no (needs_reply: a
 *  person wrote it) blocks the address and is tagged "said_no". It stays in
 *  the waiting list either way (a lead is never hidden). Returns the tag (or
 *  null) and the block for the founder. */
export function outreachInbound(
  sql: any,
  email: { id: string; from_addr: string; subject: string; body: string; needs_reply: boolean }
): { tag: "reply" | "said_no" | null; block?: { address: string; reason: OutreachSuppressReason } } {
  ensureOutreach(sql);
  const from = singleAddress(email.from_addr);
  if (!from) return { tag: null };
  const key = addressKey(from);
  const sent = [...sql.exec("SELECT MAX(at) AS at FROM outreach_sent WHERE address = ? AND status != 'sending'", key)][0] as { at: number | null } | undefined;
  if (!sent?.at) return { tag: null };
  // Only their first reply since that first contact is read for a "no"
  const since = new Date(sent.at).toISOString();
  const earlier = inboundFrom(sql, key).some((m) => m.id !== email.id && m.at >= since);
  const no = email.needs_reply && !earlier && saysNo(email.subject, email.body);
  if (no) outreachSuppress(sql, from, "no");
  const tag = no ? "said_no" : "reply";
  maybe(sql, "UPDATE email SET outreach = ? WHERE id = ?", tag, email.id);
  return { tag, ...(no ? { block: { address: from, reason: "no" as const } } : {}) };
}

/** Mail from someone the company sent outreach to that a routing rule
 *  forwarded or dropped (inbound-mail.ts), so it never reaches the inbox:
 *  remembered as heard (when, and whether a person wrote it), and its first
 *  reply since the last outreach email is read for a plain "no" as
 *  outreachInbound does. Nothing for an address without outreach. Being
 *  heard only stops follow-ups and ends the 30-day wait; it makes nobody
 *  known (an authenticated forward does, recordContact). */
export function outreachHeard(
  sql: any,
  mail: { from_addr: string; subject: string; body: string; person: boolean },
  now = new Date().toISOString()
): { heard: boolean; block?: { address: string; reason: OutreachSuppressReason } } {
  ensureOutreach(sql);
  const from = singleAddress(mail.from_addr);
  if (!from) return { heard: false };
  const key = addressKey(from);
  const sent = [...sql.exec("SELECT MAX(at) AS at FROM outreach_sent WHERE address = ? AND status != 'sending'", key)][0] as { at: number | null } | undefined;
  if (!sent?.at) return { heard: false };
  const since = new Date(sent.at).toISOString();
  const earlier =
    inboundFrom(sql, key).some((m) => m.at >= since) || [...sql.exec("SELECT 1 AS ok FROM outreach_heard WHERE address = ? AND person = 1 AND at >= ? LIMIT 1", key, since)].length > 0;
  sql.exec("INSERT INTO outreach_heard (address, at, person) VALUES (?, ?, ?)", key, now, mail.person ? 1 : 0);
  const no = mail.person && !earlier && saysNo(mail.subject, mail.body);
  if (!no) return { heard: true };
  outreachSuppress(sql, from, "no");
  return { heard: true, block: { address: from, reason: "no" } };
}

/** markNoReply saidNo: the AI read a reply asking not to be written to. */
export function markSaidNo(sql: any, emailId: string): { address: string } | { error: string } {
  const e = maybe(sql, "SELECT from_addr, origin FROM email WHERE id = ?", emailId)[0] as { from_addr?: string; origin?: string } | undefined;
  const from = singleAddress(String(e?.from_addr || ""));
  if (!e || !from || e.origin === "sent") return { error: "That isn't an email someone sent to the company." };
  outreachSuppress(sql, from, "no");
  maybe(sql, "UPDATE email SET outreach = 'said_no' WHERE id = ?", emailId);
  return { address: from };
}

/** The company's outreach for the admin API. */
export function outreachStatus(sql: any, env?: { OUTREACH_DAILY_LIMIT?: string } | null): Record<string, unknown> {
  ensureOutreach(sql);
  const day = new Date().toISOString().slice(0, 10);
  const today = Number(([...sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = 'outreach'", day)][0] as any)?.n) || 0;
  const since = Date.now() - 30 * DAY_MS;
  const n = (q: string, ...a: unknown[]) => Number(([...sql.exec(q, ...a)][0] as any)?.n) || 0;
  return {
    paused: outreachPaused(sql),
    today: { sent: today, limit: outreachDailyLimit(env), paidOwnDomain: warmupLimit(sql, outreachDailyLimit(env)) },
    last30Days: {
      sent: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ?", since),
      followUps: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ? AND root IS NOT NULL", since),
      bounced: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ? AND status = 'bounced'", since),
      complained: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ? AND status = 'complained'", since)
    },
    suppressed: n("SELECT COUNT(*) AS n FROM outreach_suppression"),
    guard: { pauseReasonNow: outreachPauseReason(sql), limits: OUTREACH_LIMITS, warmup: OUTREACH_WARMUP }
  };
}

// ---------- The company DO's door, the opt-out page ----------

/** The company DO's door for outreach (CompanyDO, RPC). */
export interface OutreachDoor {
  outreachEvent(ev: OutreachEvent): Promise<{ ok: true }>;
  outreachOptOut(address: string): Promise<{ ok: true }>;
  /** A person the company knows now: an authenticated forwarded mail, a
   *  live Stripe buyer who paid */
  outreachContact(address: string, source: "forward" | "stripe", ref?: string): Promise<{ ok: true }>;
  /** A full refund or a dispute: the Stripe contacts of those payments go */
  outreachForgetPayments(refs: string[]): Promise<{ ok: true }>;
  /** Mail a routing rule forwarded or dropped (outreachHeard) */
  outreachHeard(mail: { from_addr: string; subject: string; body: string; person: boolean }): Promise<{ ok: true }>;
}

export function outreachDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): OutreachDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as OutreachDoor;
}

/** The buyer's address in a live Stripe event where money was really paid
 *  to the company, or "". A Customer object, a setup-mode checkout or an
 *  unpaid invoice proves nothing (the founder's agent or an app makes those
 *  freely): only a paid checkout, a paid charge, a paid invoice or a
 *  received payment, each for more than 0. */
export function stripeCustomerEmail(event: { type?: string; data?: { object?: any } }): string {
  return stripeCustomer(event)?.email || "";
}

/** The same with the payment it came from (ref: the payment intent, else
 *  the invoice, charge or session), so a refund or dispute can take it away. */
export function stripeCustomer(event: { type?: string; data?: { object?: any } }): { email: string; ref: string } | null {
  const o = event?.data?.object || {};
  const pick = (...v: unknown[]) => singleAddress(String(v.find((x) => typeof x === "string" && x) || ""));
  const id = (...v: unknown[]) => String(v.find((x) => typeof x === "string" && x) || "");
  const positive = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0;
  let email = "";
  let ref = "";
  switch (event?.type) {
    case "checkout.session.completed":
      if (o.payment_status === "paid" && positive(o.amount_total)) [email, ref] = [pick(o.customer_details?.email, o.customer_email), id(o.payment_intent, o.invoice, o.id)];
      break;
    case "charge.succeeded":
      if (o.paid === true && o.status === "succeeded" && positive(o.amount)) [email, ref] = [pick(o.billing_details?.email, o.receipt_email), id(o.payment_intent, o.invoice, o.id)];
      break;
    case "payment_intent.succeeded":
      if (positive(o.amount_received)) [email, ref] = [pick(o.receipt_email), id(o.id)];
      break;
    case "invoice.paid":
      if (positive(o.amount_paid)) [email, ref] = [pick(o.customer_email), id(o.payment_intent, o.id)];
      break;
  }
  return email && ref ? { email, ref } : null;
}

/** The payments a live event takes back: a fully refunded charge, or a
 *  disputed one (its charge, payment intent and invoice), else []. */
export function stripeLostRefs(event: { type?: string; data?: { object?: any } }): string[] {
  const o = event?.data?.object || {};
  const ids = (...v: unknown[]) => v.filter((x): x is string => typeof x === "string" && !!x);
  if (event?.type === "charge.refunded" && o.refunded === true) return ids(o.id, o.payment_intent, o.invoice);
  if (event?.type === "charge.dispute.created") return ids(o.charge, o.payment_intent);
  return [];
}

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#111}button{font:inherit;padding:.5rem 1rem;cursor:pointer}</style></head>
<body><h1 style="font-size:1.3rem">${escapeHtml(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'"
    }
  });
}

/** GET (a page with a button: link scanners don't opt out) and POST (the
 *  button, or the List-Unsubscribe one-click) on OUTREACH_OPTOUT_PATH:
 *  signed, no session; the company never writes to the address again. */
export async function handleOutreachOptOut(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const companyId = url.searchParams.get("c") || "";
  const token = url.searchParams.get("t") || "";
  let address = "";
  try {
    address = singleAddress(new TextDecoder().decode(fromB64url(url.searchParams.get("a") || "")));
  } catch {}
  const valid = !!address && /^[A-Za-z0-9-]{1,64}$/.test(companyId) && !!env.BETTER_AUTH_SECRET && timingSafeEqual(token, await optOutToken(env.BETTER_AUTH_SECRET, companyId, address));
  if (!valid) return page(400, "Link not valid", "<p>This link isn't complete. Use the link from the email itself, or reply \"no\" to the email.</p>");
  const company = await env.DB.prepare(`SELECT name FROM "company" WHERE id = ?`).bind(companyId).first<{ name: string }>().catch(() => null);
  const who = company?.name ? escapeHtml(company.name) : "this sender";
  if (request.method === "POST") {
    try {
      await outreachDoor(env, companyId).outreachOptOut(address);
    } catch (e) {
      console.log("outreach opt-out failed", String(e).slice(0, 120));
      return page(503, "Try again", "<p>That didn't work just now. Please try again in a minute, or reply \"no\" to the email.</p>");
    }
    return page(200, "Done", `<p>${who} won't email ${escapeHtml(address)} again.</p>`);
  }
  return page(200, "No more email", `<p>Stop email from ${who} to ${escapeHtml(address)}?</p><form method="post"><button type="submit">Don't write to me again</button></form>`);
}
