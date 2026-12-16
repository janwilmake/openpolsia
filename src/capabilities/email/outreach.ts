// Who a company's email may go to (sendCompanyEmail in mail.ts: sendMail and
// approved reply cards). There is no cold email: our mail provider forbids
// it, and one shared account sends everyone's mail. A first email or a
// follow-up to someone who never wrote to the company, signed up or
// contacted the founder elsewhere is refused (COLD_MAIL_REFUSAL); the
// founder sends it from their own mailbox, through their own Google or
// Microsoft connection in their AI.
//
// recipientGate decides. Nothing the agent says or its apps write makes an
// address known:
//
// - Blocked: an address that said no (a "no" reply to an earlier outreach
//   email, the opt-out link, markNoReply saidNo, a clear stop), bounced or complained, for
//   this company (outreach_suppression, its SQLite) and for every company of
//   the same founder (D1 outreach_block, by user, hashed: it survives
//   deleting and recreating a company). Lifted only by a mail the person
//   wrote later, authenticated (lastHuman).
// - The company's own people (ownOrTeam): an address on one of its
//   DNS-verified own email domains, the founder, its members, colleagues who
//   confirmed their address from the inviteSocial email.
// - Known (knownBecause; mail_contact in the company's SQLite, by address
//   key): a person wrote to the company and its From was authenticated
//   (Resend: DMARC pass; Cloudflare: DMARC, or DKIM or SPF aligned with the
//   From domain; not automated: inbound-mail.ts fromAuthenticated), directly
//   or through a forward; a live Stripe buyer who paid (the Stripe webhook; a
//   full refund or dispute makes them not proven); a confirmed newsletter
//   subscriber (double opt-in).
// - Not proven (unprovenBecause): a person's mail of the last 90 days whose
//   From wasn't authenticated, or its Reply-To (contact forms send that
//   way); any mail from before 7 December 2026 (who wrote wasn't kept yet);
//   whoever a reply card answers; a buyer whose payment was refunded or
//   whose invoice was marked as paid;
//   someone who signed up on the company's static site or ticked its
//   newsletter box (as OpenPolsia stored it: static_signup, list_subscriber);
//   the guest of a call, for its follow-up card (meet-notes.ts). Each of
//   these can be planted (a forged From, a Reply-To, a typed address), so
//   at most UNPROVEN_LIMITS.daily a company and userDaily a founder a UTC
//   day, paying or not, and never to an address on the platform's list (D1
//   mail_suppression: HMAC of the address with OUTREACH_HASH_KEY; hard
//   bounces, Resend's suppressions and complaints of anything the shared
//   account sent; bounces expire after a year). Mail to a sign-up carries a
//   link to stop (optOutLine, List-Unsubscribe) and stops with the breaker
//   and with the company's own pause.
// - Contacted elsewhere (sendMail contactedVia: WhatsApp, a call, in person,
//   an app; the AI says how, kept in the company's activity): not proven
//   either, with the rules of a sign-up (the link to stop, the breaker, the
//   pause, the lists) and its own smaller ELSEWHERE_LIMITS. Only sendMail
//   takes it; once they write to the company they are known.
// - Someone who never wrote (a sign-up, a subscriber, a guest, contacted
//   elsewhere) gets at most perPerson emails in 7 days, and none once they
//   unsubscribed.
// - Anyone else: refused.
//
// A clear stop ("STOP", "unsubscribe": asksToStop) as someone's whole answer
// blocks them too, by itself (readStop). That automatic block ("stop") holds
// for the company's own email, not for what its apps send them (receipts,
// sign-in links: app-mail.ts). Every other "no" is for the AI to read:
// markNoReply saidNo (a prompt rule in answer-email).
//
// What earlier outreach email (until December 2026) leaves: its answers are
// still tagged (email.outreach "reply"; outreach_sent, kept keepDays), its
// opt-out links still work, and its late bounces and complaints still block
// the address and count for the breaker.

import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { PLATFORM_DOMAIN } from "../../platform/hosts";
import { releaseDailyAmount, reserveDailyLimit } from "../../platform/caps";
import { addressKey, releaseDailyCount, reserveDailyCount, singleAddress } from "./mail";
import { breakerTripped, countMailStat, pruneMailStat } from "./app-mail";

/** Why a first email or a follow-up to a stranger doesn't go out */
export const COLD_MAIL_REFUSAL =
  "Not sent: email to someone who never wrote to the company, signed up or bought goes from your own mailbox, through your own Google or Microsoft connection in your AI.";
/** ... and what the AI does when they contacted the founder elsewhere
 *  (sendMail's answer only) */
export const CONTACTED_VIA_HINT = "If this person contacted the founder elsewhere (WhatsApp, a call, an app), use sendMail with contactedVia to say how; if you don't know, ask the founder.";

/** Mail to people who seem to have written or signed up, without proof */
export const UNPROVEN_LIMITS = {
  /** Per company and UTC day, paying or not */
  daily: 20,
  /** Per founder (all their companies) and UTC day */
  userDaily: 30,
  /** An unauthenticated mail of theirs, a refunded payment or a paid invoice, counts this long */
  wroteDays: 90,
  /** To one person who never wrote, in 7 days */
  perPerson: 3
} as const;

/** Mail to people who contacted the company or founder elsewhere (contactedVia) */
export const ELSEWHERE_LIMITS = {
  /** Per company and UTC day, paying or not */
  daily: 5,
  /** Per founder (all their companies) and UTC day */
  userDaily: 10
} as const;

export const OUTREACH_LIMITS = {
  /** Earlier outreach emails are remembered this long (their answers are tagged) */
  keepDays: 400,
  /** A hard bounce stays on the platform list this long (complaints stay) */
  platformBounceDays: 365
} as const;

/** The opt-out link of mail to a sign-up or someone who made contact
 *  elsewhere, and of earlier outreach email
 *  (worker.ts): GET a page with a button, POST (the button, or the
 *  List-Unsubscribe one-click) suppresses. */
export const OUTREACH_OPTOUT_PATH = "/outreach/no";
/** op_kind of earlier outreach email at Resend, for its late webhooks */
export const OUTREACH_KIND = "outreach";
/** op_kind of the company's email */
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
  `CREATE TABLE IF NOT EXISTS outreach_suppression (
    address TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outreach_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Who the company knows, by address key: source mail (an authenticated
  // person wrote), forward (the same, forwarded), stripe (a live buyer who
  // paid; ref: the payment, so a refund or dispute takes it away), refunded
  // (it did), invoice (marked as paid, maybe by hand), legacy (wrote before the deploy). ref is "" but for stripe
  `CREATE TABLE IF NOT EXISTS mail_contact (
    address TEXT NOT NULL,
    source TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    at TEXT NOT NULL,
    PRIMARY KEY (address, source, ref)
  )`,
  `CREATE INDEX IF NOT EXISTS mail_contact_by_ref ON mail_contact (ref)`,
  // Answers to earlier outreach email that a routing rule forwarded or
  // dropped. Nothing writes it now; its rows go after keepDays
  `CREATE TABLE IF NOT EXISTS outreach_heard (
    address TEXT NOT NULL,
    at TEXT NOT NULL,
    person INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS outreach_heard_by_address ON outreach_heard (address, at)`
];

/** Inbound mail before this counts for the one-time legacy backfill (the
 *  time #218 was opened: nothing written after it was public can be planted) */
export const LEGACY_BEFORE = "2026-12-06T22:33:57.000Z";

const ready = new WeakSet<object>();
/** The company's outreach tables (its SQLite), made on first use. */
export function ensureOutreach(sql: any) {
  if (ready.has(sql)) return;
  for (const s of OUTREACH_SQL) sql.exec(s);
  sql.exec("DELETE FROM outreach_sent WHERE at < ?", Date.now() - OUTREACH_LIMITS.keepDays * DAY_MS);
  sql.exec("DELETE FROM outreach_heard WHERE at < ?", new Date(Date.now() - OUTREACH_LIMITS.keepDays * DAY_MS).toISOString());
  ready.add(sql);
}

export type OutreachSuppressReason = "no" | "stop" | "optout" | "bounced" | "complained" | "suppressed";
const REASON_TEXT: Record<string, string> = {
  no: "they said no",
  stop: "they answered with a stop",
  optout: "they used the opt-out link",
  bounced: "an earlier email to it bounced",
  complained: "they marked an earlier email as spam",
  suppressed: "the sending service won't deliver to it"
};

type OutreachEnv = Partial<Pick<Env, "BETTER_AUTH_SECRET" | "OUTREACH_HASH_KEY">>;

/** What the gate needs from the sender (MailSender in mail.ts). */
export interface OutreachSender {
  sql: any;
  db?: D1Database;
  companyId?: string;
  userEmail?: string;
  /** sendMail's caller (the founder's AI): their own verified address goes */
  mcp?: { userId?: string };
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
export function recordContact(sql: any, address: string, source: "mail" | "forward" | "stripe" | "refunded" | "invoice" | "legacy", at = new Date().toISOString(), ref = "") {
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

/** A live payment from this buyer (stripe-connect.ts): known, however many
 *  buy on one day. True when it counts. */
export function recordStripeContact(sql: any, address: string, ref: string): boolean {
  const a = singleAddress(address);
  if (!a || !ref) return false;
  recordContact(sql, a, "stripe", new Date().toISOString(), ref);
  return true;
}

/** A full refund or a dispute of a payment: its buyer isn't known by it any
 *  more, but can still be written to about it (not proven). */
export function forgetStripeContacts(sql: any, refs: string[]): number {
  ensureOutreach(sql);
  let n = 0;
  for (const ref of refs.filter(Boolean)) {
    for (const r of [...sql.exec("DELETE FROM mail_contact WHERE source = 'stripe' AND ref = ? RETURNING address", ref)] as { address: string }[]) {
      recordContact(sql, r.address, "refunded");
      n++;
    }
  }
  return n;
}

/** The last time this person wrote to the company themselves (an
 *  authenticated mail, directly or forwarded), or null. */
function lastHuman(sql: any, key: string): string | null {
  const row = [...sql.exec("SELECT MAX(at) AS at FROM mail_contact WHERE address = ? AND source IN ('mail', 'forward')", key)][0] as { at: string | null } | undefined;
  return row?.at || null;
}

/** The domains an address key's mail can come from. (Looked up with instr:
 *  a LIKE pattern of over 50 bytes is an error in a company's SQLite.) */
function mailDomains(key: string): string[] {
  const domain = key.slice(key.lastIndexOf("@") + 1);
  return domain === "gmail.com" ? ["gmail.com", "googlemail.com"] : [domain];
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

/** Whether this is the company's own or its team's address: an address on
 *  one of this company's DNS-verified own email domains (never a shared apps
 *  domain), the founder, its members (they accepted signed in with that
 *  address), the verified account address of the person whose AI sends it,
 *  and colleagues who confirmed their address from the inviteSocial email
 *  (a confirmed, unrevoked invite or a connected account with a verified
 *  email). Only from what the platform verified. */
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
  // The sender's own account address, verified at sign-in: mail to themselves
  const me = s.mcp?.userId
    ? await db.prepare(`SELECT email FROM "user" WHERE id = ? AND "emailVerified" = 1`).bind(s.mcp.userId).first<{ email: string | null }>().catch(() => null)
    : null;
  if (me?.email && addressKey(singleAddress(me.email) || "") === key) return true;
  const verified = async (q: string) => {
    const { results } = await db
      .prepare(q)
      .bind(s.companyId)
      .all<{ email: string | null }>()
      .catch(() => ({ results: [] as { email: string | null }[] }));
    return (results || []).some((r) => !!r.email && addressKey(singleAddress(r.email) || "") === key);
  };
  return (
    (await verified(`SELECT u.email FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = ? LIMIT 200`)) ||
    (await verified(`SELECT email FROM social_invite WHERE company_id = ? AND email_verified_at IS NOT NULL AND revoked_at IS NULL AND email IS NOT NULL LIMIT 200`)) ||
    (await verified(`SELECT owner_email AS email FROM social_account WHERE company_id = ? AND owner_kind = 'colleague' AND email_verified_at IS NOT NULL AND owner_email IS NOT NULL LIMIT 200`))
  );
}

/** ownOrTeam for app email (app-mail.ts): whether a preview's email goes to
 *  the company's own people, the founder or its team. */
export function companyPerson(db: D1Database, companyId: string, founder: string, address: string): Promise<boolean> {
  return ownOrTeam({ sql: null, db, companyId }, addressKey(address), founder).catch(() => false);
}

/** Why the company knows this address, or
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

/** Why mail to this address isn't cold though nothing proves it, or null:
 *  a person wrote from it, or with it as Reply-To, in the last wroteDays
 *  (email.person: never automated mail; before LEGACY_BEFORE that wasn't
 *  kept, so all mail from outside counts); the stored email this answers
 *  (replyTo, its id) came from it, also through a form tool's no-reply
 *  address; a payment that was refunded; an invoice marked as paid (maybe
 *  by hand, stripeCustomer); a sign-up OpenPolsia stored.
 *  after: only what is newer (they unsubscribed then). */
function unprovenBecause(sql: any, key: string, replyTo: string | undefined, after: string): "wrote" | "bought" | "signup" | null {
  const since = new Date(Date.now() - UNPROVEN_LIMITS.wroteDays * DAY_MS).toISOString();
  const is = (a: unknown) => addressKey(singleAddress(String(a || "")) || "") === key;
  const from = (rows: any[]) => rows.some((r) => String(r.created_at || "") > after && (is(r.from_addr) || is(r.reply_to)));
  const cols = "SELECT from_addr, reply_to, created_at FROM email WHERE origin = 'external'";
  if (replyTo && from(maybe(sql, `${cols} AND id = ?`, replyTo))) return "wrote";
  for (const d of mailDomains(key)) {
    const at = `@${d}`;
    const who = "(instr(lower(from_addr), ?) > 0 OR instr(lower(reply_to), ?) > 0)";
    if (from(maybe(sql, `${cols} AND ((person = 1 AND created_at >= ?) OR (person IS NULL AND created_at < ?)) AND ${who}`, since, LEGACY_BEFORE, at, at))) return "wrote";
  }
  if ([...sql.exec("SELECT 1 AS ok FROM mail_contact WHERE address = ? AND source IN ('refunded', 'invoice') AND at >= ? LIMIT 1", key, since)].length) return "bought";
  if (after) return null;
  for (const d of mailDomains(key)) {
    if (maybe(sql, "SELECT email FROM static_signup WHERE env = 'production' AND instr(lower(email), ?) > 0", `@${d}`).some((r) => is(r.email))) return "signup";
  }
  return maybe(sql, "SELECT 1 AS ok FROM list_subscriber WHERE env = 'production' AND address = ? AND status = 'pending' LIMIT 1", key).length ? "signup" : null;
}

/** When this person left the company's newsletter list, or "". */
function unsubscribedAt(sql: any, key: string): string {
  const row = maybe(sql, "SELECT * FROM list_subscriber WHERE env = 'production' AND address = ? AND status = 'unsubscribed' LIMIT 1", key)[0] as { unsubscribed_at?: number | null } | undefined;
  return row ? new Date(Number(row.unsubscribed_at) || 1).toISOString() : "";
}

/** One of perPerson emails in 7 days to someone who never wrote: what
 *  gives it back, or null when they had them. */
function reservePerson(sql: any, key: string): (() => void) | null {
  const kind = `to:${key}`;
  const since = new Date(Date.now() - 6 * DAY_MS).toISOString().slice(0, 10);
  const n = Number(([...sql.exec("SELECT COALESCE(SUM(n), 0) AS n FROM mail_quota WHERE kind = ? AND day >= ?", kind, since)][0] as { n: number }).n);
  if (n >= UNPROVEN_LIMITS.perPerson || !reserveDailyCount(sql, kind, UNPROVEN_LIMITS.perPerson)) return null;
  return () => releaseDailyCount(sql, kind);
}

// ---------- The platform's list ----------

/** Put an address on the platform's suppression list (recipientGate). A hard bounce expires after platformBounceDays;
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

/** Daily (cron): expired bounces off the platform list; the first contacts
 *  of earlier outreach forgotten after 31 days (no new ones are added). */
export async function pruneOutreach(db: D1Database): Promise<void> {
  const now = Date.now();
  await db.prepare(`DELETE FROM mail_suppression WHERE expires_at IS NOT NULL AND expires_at < ?`).bind(new Date(now).toISOString()).run();
  await db.prepare(`DELETE FROM outreach_first WHERE at < ?`).bind(new Date(now - 31 * DAY_MS).toISOString()).run();
  await pruneMailStat(db, now);
}

// ---------- Blocks (said no, bounced, complained) ----------

/** An automatic stop renews the block that is there and keeps its reason; so
 *  does a no, except over a stop (the others hold app email for longer). */
const BLOCK_AGAIN = (table: string) =>
  `reason = CASE WHEN excluded.reason = 'stop' OR (excluded.reason = 'no' AND ${table}.reason != 'stop') THEN ${table}.reason ELSE excluded.reason END, at = excluded.at`;

/** Put an address on the company's outreach suppression list (its SQLite). */
export function outreachSuppress(sql: any, address: string, reason: OutreachSuppressReason): { ok: true } {
  ensureOutreach(sql);
  const one = singleAddress(address);
  if (one) sql.exec(`INSERT INTO outreach_suppression (address, reason, at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET ${BLOCK_AGAIN("outreach_suppression")}`, addressKey(one), reason, new Date().toISOString());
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
    await env.DB.prepare(`INSERT INTO outreach_block (user_id, address_hash, reason, at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, address_hash) DO UPDATE SET ${BLOCK_AGAIN("outreach_block")}`)
      .bind(row.user_id, hash, reason, new Date().toISOString())
      .run();
  } catch (e) {
    console.log("founder block not recorded", String(e).slice(0, 120));
  }
}

// ---------- The gate ----------

/** The decision for one email (sendCompanyEmail, before it takes a place of
 *  the daily budget): why not, or ok. release: gives back the places it took
 *  when it isn't sent; optOut: it carries the link to stop (a sign-up,
 *  contacted elsewhere); elsewhere: only contacted elsewhere. */
export type RecipientGate = { ok: true; release?: () => void; optOut?: true; elsewhere?: true } | { error: string };

/** callGuest: the follow-up card of a call (cards.ts, origin "meeting");
 *  replyTo: the stored email a reply card answers (its id); contactedVia:
 *  how they contacted the company or founder elsewhere (sendMail). */
export async function recipientGate(s: OutreachSender, to: string, how: { callGuest?: boolean; replyTo?: string; contactedVia?: string } = {}): Promise<RecipientGate> {
  const sql = s.sql;
  ensureOutreach(sql);
  const key = addressKey(to);
  const unread = { error: "Not sent: OpenPolsia couldn't check this address just now. Try again in a minute." };
  const who = await owner(s);
  // D1 failed: nothing goes out unchecked
  if (who === "unread") return unread;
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
  if (await ownOrTeam(s, key, who?.email || "")) return { ok: true };
  const known = knownBecause(sql, key);
  if (known === "wrote") return { ok: true };
  const enough = { error: `Not sent: ${to} never wrote to the company and got ${UNPROVEN_LIMITS.perPerson} emails from it in 7 days, the limit. Once they answer, you can write again.` };
  // The company's email is paused (app-mail.ts): nothing to sign-ups
  const paused = { error: "Not sent: this company's email is paused, too much of it bounced or was marked as spam. Answers to people who wrote still go." };
  const isPaused = maybe(sql, "SELECT 1 AS ok FROM app_mail_state WHERE key = 'paused'").length > 0;
  if (known === "subscriber") {
    if (isPaused) return paused;
    const release = reservePerson(sql, key);
    return release ? { ok: true, release } : enough;
  }
  const left = known ? "" : unsubscribedAt(sql, key);
  const unproven = known ? null : unprovenBecause(sql, key, how.replyTo, left) || (how.callGuest ? "guest" : !left && how.contactedVia?.trim() ? "elsewhere" : null);
  if (!known && !unproven) {
    if (left) return { error: `Not sent: ${to} unsubscribed from this company's email. Once they write to the company, it can answer.` };
    return { error: COLD_MAIL_REFUSAL };
  }

  // Known only from a payment, or not proven: the platform's list counts
  if (!s.env?.OUTREACH_HASH_KEY) {
    console.error("outreach: OUTREACH_HASH_KEY isn't set");
    return { error: "Not sent: OpenPolsia can't check this address (its OUTREACH_HASH_KEY isn't set). Trying again won't help: tell OpenPolsia." };
  }
  if (!hash || !s.db || !who) return unread;
  const db = s.db;
  const platformListed = async (): Promise<boolean | null> => {
    try {
      return !!(await db.prepare(`SELECT 1 AS ok FROM mail_suppression WHERE address_hash = ? AND (expires_at IS NULL OR expires_at > ?)`).bind(hash, new Date().toISOString()).first());
    } catch (e) {
      console.log("outreach: platform list not read", String(e).slice(0, 120));
      return null;
    }
  };
  const refusal = { error: `Not sent: OpenPolsia doesn't send email to ${to} for this company.` };
  if (known) {
    const listed = await platformListed();
    return listed === null ? unread : listed ? refusal : { ok: true };
  }
  const optOut = unproven === "signup" || unproven === "elsewhere";
  if (optOut) {
    if (isPaused) return paused;
    if (maybe(sql, "SELECT 1 AS ok FROM app_mail_suppression WHERE address = ?", key).length) {
      return { error: `Not sent: ${to} is on this company's suppression list (an earlier email bounced, was marked as spam, or they unsubscribed).` };
    }
    if (await breakerTripped(db)) return { error: `Not sent: email to ${unproven === "signup" ? "sign-ups" : "people who made contact elsewhere"} is paused on OpenPolsia for all companies for now (too much email bounced or was marked as spam). Mail to people who wrote to the company still goes.` };
  }
  const [kind, U, what] =
    unproven === "elsewhere"
      ? (["elsewhere", ELSEWHERE_LIMITS, "people who made contact elsewhere"] as const)
      : (["unproven", UNPROVEN_LIMITS, "people who signed up, or whose own mail couldn't be verified"] as const);
  const person = optOut || unproven === "guest" ? reservePerson(sql, key) : () => {};
  if (!person) return enough;
  if (!reserveDailyCount(sql, kind, U.daily)) {
    person();
    return { error: `Not sent: this company already sent ${U.daily} emails today to ${what}, the daily limit for them. Try again tomorrow.` };
  }
  const day = new Date().toISOString().slice(0, 10);
  const userKey = `mail_${kind}:${who.userId}`;
  const release = () => {
    person();
    releaseDailyCount(sql, kind);
    releaseDailyAmount(db, userKey, 1, day).catch(() => null);
  };
  if (!(await reserveDailyLimit(db, userKey, U.userDaily))) {
    person();
    releaseDailyCount(sql, kind);
    return { error: `Not sent: ${U.userDaily} emails went out today from all of this founder's companies to ${what}, the daily limit for them. Try again tomorrow.` };
  }
  const listed = await platformListed();
  if (listed === null) {
    release();
    return unread;
  }
  // (The places stay used: the list can't be probed for free)
  if (listed) return refusal;
  return { ok: true, release, ...(optOut ? { optOut: true as const } : {}), ...(unproven === "elsewhere" ? { elsewhere: true as const } : {}) };
}

/** The opt-out link's signature (HMAC, BETTER_AUTH_SECRET). */
async function optOutToken(secret: string, companyId: string, address: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`outreach-no\n${companyId}\n${address}`));
  return b64url(new Uint8Array(sig)).slice(0, 32);
}

/** The opt-out link of one company's email to one address. */
export async function optOutUrl(secret: string, companyId: string, address: string, origin = `https://${PLATFORM_DOMAIN}`): Promise<string> {
  const a = singleAddress(address) || address;
  const q = new URLSearchParams({ c: companyId, a: b64url(new TextEncoder().encode(a)), t: await optOutToken(secret, companyId, a) });
  return `${origin}${OUTREACH_OPTOUT_PATH}?${q}`;
}

/** The line the platform adds to that mail. */
export function optOutLine(url: string): string {
  return `\n\n--\nNo more email from us: ${url}`;
}

/** What that mail goes out with: its text with the opt-out line,
 *  and List-Unsubscribe (one-click). */
export async function optOutExtras(s: OutreachSender, to: string, body: string): Promise<{ body: string; headers: Record<string, string> }> {
  const url = await optOutUrl(String(s.env?.BETTER_AUTH_SECRET), String(s.companyId), to);
  return {
    body: body.replace(/\s+$/, "") + optOutLine(url),
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
  };
}

/** A company email went out: counted in the shared breaker's
 *  numbers too (its bounces and complaints are, app-mail.ts). Never throws. */
export function countCompanyMailSent(db: D1Database, companyId: string | undefined): Promise<unknown> {
  return countMailStat(db, "apps", "sent", Date.now(), 1, companyId).catch((e) => console.log("company mail stat failed", String(e).slice(0, 120)));
}

/** An event of the Resend webhook for one of the company's emails
 *  (handleOutboundEvent in app-mail.ts; also earlier outreach email's). */
export interface OutreachEvent {
  type: "bounced" | "complained" | "suppressed";
  to: string;
  bounceType?: string;
  bounceSubType?: string;
}

/** After a hard bounce, suppression or complaint the address is blocked for
 *  this company; block: what the caller blocks for the founder. */
export function outreachEvent(sql: any, ev: OutreachEvent): { ok: true; block?: { address: string; reason: OutreachSuppressReason } } {
  const to = singleAddress(ev.to) ? addressKey(singleAddress(ev.to)) : "";
  if (!to || (ev.type === "bounced" && ev.bounceType !== "Permanent")) return { ok: true };
  // An address already on Resend's list wasn't sent to: suppressed, not a bounce of ours
  const reason: OutreachSuppressReason = ev.type === "complained" ? "complained" : ev.type === "suppressed" || ev.bounceSubType === "Suppressed" ? "suppressed" : "bounced";
  outreachSuppress(sql, to, reason);
  return { ok: true, block: { address: to, reason } };
}

// ---------- Replies (the company DO stores inbound mail) ----------

/** A clear stop: one of these as all they wrote, apart from a greeting, a
 *  sign-off and the quoted mail. A plain "no" isn't one (it may answer a
 *  question), nor is anything longer: those are for the AI to read. */
const STOPS = new Set([
  "stop", "stop emailing me", "stop mailing me", "stop emails", "unsubscribe", "unsubscribe me", "remove me", "remove me from your list", "remove me from the list", "take me off your list",
  "do not contact me", "don t contact me", "do not email me", "don t email me",
  // Dutch, German, French, Spanish, Italian, Portuguese
  "stoppen", "afmelden", "uitschrijven", "niet meer mailen", "mail me niet meer", "abmelden", "abbestellen", "désabonner", "désinscription", "darme de baja", "disiscrivimi", "cancellami", "descadastrar"
]);
const POLITE = "please|thanks|thank you|aub|a u b|svp|s v p|graag|bedankt|bitte|danke|merci|por favor|gracias|per favore|grazie|obrigado|obrigada";
const GREETING = /^(hi|hello|hey|hallo|hoi|beste|dag|geachte|goede\p{L}+|dear|guten \p{L}+|bonjour|hola|ciao|buongiorno|olá)( \p{L}+){0,3}$/u;
/** "Best,", before a name or alone */
const SIGN_OFF =
  /^((kind |best |warm )?regards|best( wishes)?|cheers|thanks|thank you|sincerely|(met )?(vriendelijke |hartelijke )?(groet|groeten|groetjes)|mvg|gr|bedankt|(mit )?(freundlichen |freundliche |viele |liebe |beste )?(grüßen|grüße|gruß)|lg|vg|mfg|danke|cordialement|merci|saludos|gracias|saluti|grazie|obrigad[oa])(?!\p{L})[\s,.!]*/iu;
const NAME = /^(\p{Lu}[\p{L}.'-]*|van|de|der|den|von)( (\p{Lu}[\p{L}.'-]*|van|de|der|den|von)){0,3}$/u;
const DEVICE = /^(sent from|get outlook|verstuurd vanaf|verzonden vanaf|von meinem|gesendet von|envoyé de|enviado desde|enviado do|inviato da) /i;
/** "On Sunday, Acme wrote:" as mail programs write it above what they quote */
const QUOTED_FROM = /^(on|op|am|le|el|il|em)\s/i;
const QUOTED = /^(on|op|am|le|el|il|em)\s.{3,400}(\bwrote|\bschreef\b.*|\bgeschreven|\bschrieb\b.*|\sa écrit|\bescribió|\bha scritto|\bescreveu)\s*:$/i;
/** Outlook's line, and the headers under it: the rest is the quoted mail */
const QUOTED_REST = /^(_{10,}|-{2,}\s*(original message|oorspronkelijk bericht|ursprüngliche nachricht|message d.origine).*|(from|van|von|de|da)\s?:\s.*)$/i;

export function asksToStop(subject: string, body: string): boolean {
  const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, " ").replace(/\s+/g, " ").trim();
  const isStop = (s: string) => !s.includes("?") && STOPS.has(words(s).replace(new RegExp(`^(${POLITE}) | (${POLITE})$`, "g"), ""));
  // (an empty body is stored as "(empty)")
  const lines = (body === "(empty)" ? "" : body).split(/\r?\n/).map((l) => l.trim().slice(0, 1000)).filter(Boolean);
  const mine: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(">")) continue;
    // (the header is wrapped over two or three lines at times; a line that
    // could start one itself isn't the rest of it)
    const n = [1, 2, 3].find((n) => i + n <= lines.length && !lines.slice(i + 1, i + n).some((l) => QUOTED_FROM.test(l)) && QUOTED.test(lines.slice(i, i + n).join(" ")));
    if (n) {
      i += n - 1;
      // Without ">" it isn't clear where the quote ends
      if (lines[i + 1]?.startsWith(">")) continue;
      break;
    }
    if (lines[i] === "--" || QUOTED_REST.test(lines[i])) break;
    if (mine.push(lines[i]) > 6) return false;
  }
  // Nothing written: the subject, when it is their own
  if (!lines.length) return isStop(subject);
  if (mine.length > 1 && GREETING.test(words(mine[0]))) mine.shift();
  const signs = (l: string) => DEVICE.test(l) || l.replace(SIGN_OFF, "") === "" || NAME.test(l.replace(SIGN_OFF, ""));
  return mine.length > 0 && isStop(mine[0]) && mine.slice(1).every(signs);
}

/** Whether a person's email asks to stop, and then their block. proven:
 *  their From was authenticated; else only someone the company sent the link
 *  to stop (or earlier outreach): anyone can write as others. */
export function readStop(sql: any, mail: { from_addr: string; subject: string; body: string }, proven: boolean): { address: string; reason: "stop" } | null {
  ensureOutreach(sql);
  const address = singleAddress(mail.from_addr);
  if (!address || !asksToStop(String(mail.subject || ""), String(mail.body || ""))) return null;
  const key = addressKey(address);
  if (
    !proven &&
    !maybe(sql, "SELECT 1 AS ok FROM outreach_sent WHERE address = ? LIMIT 1", key).length &&
    !maybe(sql, "SELECT to_addr FROM email WHERE origin = 'sent' AND instr(body, ?) > 0", `${OUTREACH_OPTOUT_PATH}?`).some((r) => addressKey(String(r.to_addr)) === key)
  ) {
    return null;
  }
  outreachSuppress(sql, address, "stop");
  return { address, reason: "stop" };
}

/** An inbound email just stored (company DO, POST /emails): a clear stop of
 *  a person (needs_reply) blocks them and is tagged "said_no"; an answer to
 *  earlier outreach is tagged "reply". It stays in the waiting list either
 *  way (a lead is never hidden). Returns the tag (or null) and the block for
 *  the founder. */
export function outreachInbound(
  sql: any,
  email: { id: string; from_addr: string; subject: string; body: string; needs_reply: boolean },
  proven = false
): { tag: "reply" | "said_no" | null; block?: { address: string; reason: OutreachSuppressReason } } {
  ensureOutreach(sql);
  const from = singleAddress(email.from_addr);
  if (!from) return { tag: null };
  const block = email.needs_reply ? readStop(sql, email, proven) : null;
  const tag = block ? "said_no" : [...sql.exec("SELECT 1 AS ok FROM outreach_sent WHERE address = ? AND status != 'sending' LIMIT 1", addressKey(from))].length ? "reply" : null;
  if (tag) maybe(sql, "UPDATE email SET outreach = ? WHERE id = ?", tag, email.id);
  return { tag, ...(block ? { block } : {}) };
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

// ---------- The company DO's door, the opt-out page ----------

/** The company DO's door for outreach (CompanyDO, RPC). */
export interface OutreachDoor {
  outreachEvent(ev: OutreachEvent): Promise<{ ok: true }>;
  outreachOptOut(address: string): Promise<{ ok: true }>;
  /** A person the company knows now: an authenticated forwarded mail, a
   *  live Stripe buyer who paid, or ("invoice", not proven) whose invoice is marked as paid */
  outreachContact(address: string, source: "forward" | "stripe" | "invoice", ref?: string): Promise<{ ok: true }>;
  /** A full refund or a dispute: the Stripe contacts of those payments go */
  outreachForgetPayments(refs: string[]): Promise<{ ok: true }>;
  /** Mail of a person that a routing rule forwarded or dropped (readStop);
   *  contact: their authenticated From */
  outreachHeard(mail: { from_addr: string; subject: string; body: string; contact?: string }): Promise<{ ok: true }>;
}

export function outreachDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): OutreachDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as OutreachDoor;
}

/** The buyer's address in a live Stripe event where money was really paid
 *  to the company, or "". A Customer object, a setup-mode checkout or an
 *  unpaid invoice proves nothing (the founder's agent or an app makes those
 *  freely): only a paid checkout, a paid charge, a received payment or a
 *  paid invoice, each for more than 0. */
export function stripeCustomerEmail(event: { type?: string; data?: { object?: any } }): string {
  return stripeCustomer(event)?.email || "";
}

/** The same with the payment it came from (ref: the payment intent, else
 *  the invoice, charge or session), so a refund or dispute can take it away.
 *  source "invoice": not proven. Anyone can mark an invoice as paid outside
 *  Stripe, and the event doesn't say so (amount_paid counts it); a real
 *  payment of it has its own charge.succeeded. */
export function stripeCustomer(event: { type?: string; data?: { object?: any } }): { email: string; ref: string; source: "stripe" | "invoice" } | null {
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
  return email && ref ? { email, ref, source: event.type === "invoice.paid" ? "invoice" : "stripe" } : null;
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
