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
//   never while the shared account's breaker is tripped or the company's
//   outreach is paused; never to the company's app email suppression list
//   or the platform's (D1 mail_suppression: HMAC of the address with
//   OUTREACH_HASH_KEY; hard bounces, Resend's suppressions and complaints of
//   anything the shared account sent; bounces expire after a year). A
//   platform-list refusal says nothing about why and still uses a place.
// - Each first contact gets an opt-out line from the platform, a signed link
//   (OUTREACH_OPTOUT_PATH), List-Unsubscribe one-click and the Resend tags
//   op_company and op_kind "outreach"; all other company mail is tagged
//   op_kind "mail", so a complaint about it suppresses that pair too.
// - Reputation guard (outreachEvent): a complaint, or more than 2 hard
//   bounces in the company's last 50 first contacts, pauses its outreach
//   (not its other mail); the founder gets a card and an email, the owner
//   an alert, and only the owner turns it back on. Outreach counts in the
//   shared breaker's numbers (app-mail.ts "apps" scope).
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
import { releaseDailyAmount, reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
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
  /** The bounce guard: over the last this many first contacts... */
  bounceWindow: 50,
  /** ...more than this share hard-bounced pauses outreach (more than 2 of 50) */
  bounceRate: 0.05,
  /** Spam complaints that pause outreach at once */
  complaints: 1,
  /** First contacts are remembered this long (replies are tagged within it) */
  keepDays: 400,
  /** A hard bounce stays on the platform list this long (complaints stay) */
  platformBounceDays: 365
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
  `CREATE INDEX IF NOT EXISTS mail_contact_by_ref ON mail_contact (ref)`
];

/** New Stripe-known contacts per company and UTC day (the rest are logged and ignored) */
export const STRIPE_CONTACTS_PER_DAY = 20;

/** Inbound mail before this counts for the one-time legacy backfill (the
 *  time #218 was opened: nothing written after it was public can be planted) */
export const LEGACY_BEFORE = "2026-12-06T22:33:57.000Z";

const ready = new WeakSet<object>();
/** The company's outreach tables (its SQLite), made on first use. */
export function ensureOutreach(sql: any) {
  if (ready.has(sql)) return;
  for (const s of OUTREACH_SQL) sql.exec(s);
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

/** The last time any mail from this address key reached the inbox, or null. */
function lastInbound(sql: any, key: string): string | null {
  return inboundFrom(sql, key)[0]?.at || null;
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

/** What a first contact took, given back by releaseOutreach. */
export interface OutreachPlaces {
  rowId: number;
  day: string;
  userKey?: string;
  platform?: boolean;
  first?: { userId: string; hash: string };
}

/** The outreach decision for one email (sendCompanyEmail, before it takes a
 *  place of the daily budget): not outreach, a first contact (with its
 *  places), or why not. */
export type OutreachGate =
  | { firstContact: false }
  | ({ firstContact: true; key: string; limit: number } & OutreachPlaces)
  | { error: string };

export async function outreachGate(s: OutreachSender, to: string, asked: boolean | undefined): Promise<OutreachGate> {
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
  const known = asked ? null : knownBecause(sql, key);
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

  // A first contact
  const limit = outreachDailyLimit(s.env);
  if (limit === 0) return { error: "Not sent: first emails to people who never wrote to the company (outreach) are off on OpenPolsia for now. Mail to people who wrote to the company still goes." };
  if (!s.env?.BETTER_AUTH_SECRET || !s.companyId || !s.db || !hash || !who) return { error: "Not sent: outreach (a first email to someone who never wrote to the company) isn't available here." };
  const db = s.db;
  const p = outreachPaused(sql);
  if (p) return { error: `Not sent: this company's outreach is paused: ${p.reason} Mail to people who wrote to the company still goes. The founder has a card about it.` };
  if (maybe(sql, "SELECT 1 AS ok FROM app_mail_suppression WHERE address = ?", key).length) {
    return { error: `Not sent: ${to} is on this company's suppression list (an earlier email bounced, was marked as spam, or they unsubscribed).` };
  }
  const since = Date.now() - OUTREACH_LIMITS.perRecipientDays * DAY_MS;
  const prior = [...sql.exec("SELECT MAX(at) AS at FROM outreach_sent WHERE address = ? AND at > ?", key, since)][0] as { at: number | null } | undefined;
  const once = (at: number | string) =>
    `Not sent: ${to} got a first email on ${new Date(at).toISOString().slice(0, 10)} and hasn't answered. At most one first email per address in ${OUTREACH_LIMITS.perRecipientDays} days (for all of the founder's companies).`;
  // They answered since (any mail from them, also one the server couldn't
  // authenticate): a conversation, so no 30-day wait; the footer and the
  // caps stay, since nothing proves who wrote
  const answered = lastInbound(sql, key);
  const answeredSince = (at: number | string) => !!answered && answered > new Date(at).toISOString();
  if (prior?.at && !answeredSince(prior.at)) return { error: once(prior.at) };
  // The company's places, in the same synchronous step as the checks above,
  // so two sends at once can't both pass (given back by releaseOutreach)
  if (!reserveDailyCount(sql, "outreach", limit)) {
    return { error: `Not sent: this company already sent ${limit} first emails today to people who never wrote to it (the outreach limit). Mail to people who wrote to the company still goes; try the rest tomorrow.` };
  }
  const row = [...sql.exec("INSERT INTO outreach_sent (address, at, status) VALUES (?, ?, 'sending') RETURNING id", key, Date.now())][0] as { id: number };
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
  const userKey = `outreach_user:${who.userId}`;
  if (!(await reserveDailyLimit(db, userKey, OUTREACH_LIMITS.userDaily))) {
    return refuse(`Not sent: ${OUTREACH_LIMITS.userDaily} first emails went out today from all of this founder's companies (the limit per founder). Try again tomorrow.`);
  }
  places.userKey = userKey;
  let listed: unknown;
  try {
    listed = await db.prepare(`SELECT 1 AS ok FROM mail_suppression WHERE address_hash = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(hash, new Date().toISOString()).first();
  } catch (e) {
    console.log("outreach: platform list not read", String(e).slice(0, 120));
    return refuse("Not sent: OpenPolsia couldn't check this address just now. Try again in a minute.");
  }
  // (No reason given, and the places stay used: the list can't be probed for free)
  if (listed) return refuse(`Not sent: OpenPolsia doesn't send a first email to ${to}.`, true);
  const nowIso = new Date().toISOString();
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
    return { firstContact: true, key, limit, ...places };
  }
  places.first = { userId: who.userId, hash };
  return { firstContact: true, key, limit, ...places };
}

/** A first contact that wasn't sent after all: its places back. */
export function releaseOutreach(sql: any, db: D1Database | undefined, p: OutreachPlaces) {
  releaseDailyCount(sql, "outreach");
  sql.exec("DELETE FROM outreach_sent WHERE id = ? AND status = 'sending'", p.rowId);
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

/** A first contact went out: remembered for the guard and the replies
 *  (pruned after keepDays), and counted in the shared breaker's numbers. */
export function recordOutreach(sql: any, db: D1Database | undefined, p: { rowId: number }, emailId: string, resendId: string | null, now = Date.now()): Promise<unknown> {
  ensureOutreach(sql);
  sql.exec("DELETE FROM outreach_sent WHERE at < ?", now - OUTREACH_LIMITS.keepDays * DAY_MS);
  sql.exec("UPDATE outreach_sent SET email_id = ?, resend_id = ?, status = 'sent', at = ? WHERE id = ?", emailId, resendId || null, now, p.rowId);
  return db ? countMailStat(db, "apps", "sent", now).catch((e) => console.log("outreach stat failed", String(e).slice(0, 120))) : Promise.resolve();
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

/** Why outreach should pause now, or null. */
export function outreachPauseReason(sql: any): string | null {
  const L = OUTREACH_LIMITS;
  const since = guardSince(sql);
  const last = [...sql.exec("SELECT status FROM outreach_sent WHERE at > ? ORDER BY at DESC, id DESC LIMIT ?", since, L.bounceWindow)] as { status: string }[];
  const complaints = last.filter((r) => r.status === "complained").length;
  const bounces = last.filter((r) => r.status === "bounced").length;
  if (complaints >= L.complaints) return `${complaints === 1 ? "A recipient" : `${complaints} recipients`} marked the company's outreach email as spam.`;
  if (bounces > L.bounceWindow * L.bounceRate) return `${bounces} of the company's last ${L.bounceWindow} first emails bounced (more than ${L.bounceRate * 100}%).`;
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
  if (row && status !== "suppressed") sql.exec("UPDATE outreach_sent SET status = ? WHERE id = ? AND status != 'complained'", status, row.id);
  if (!row || status === "suppressed" || outreachPaused(sql)) return { ok: true, ...(block ? { block } : {}) };
  const reason = outreachPauseReason(sql);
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
    today: { sent: today, limit: outreachDailyLimit(env) },
    last30Days: {
      sent: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ?", since),
      bounced: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ? AND status = 'bounced'", since),
      complained: n("SELECT COUNT(*) AS n FROM outreach_sent WHERE at > ? AND status = 'complained'", since)
    },
    suppressed: n("SELECT COUNT(*) AS n FROM outreach_suppression"),
    guard: { pauseReasonNow: outreachPauseReason(sql), limits: OUTREACH_LIMITS }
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
