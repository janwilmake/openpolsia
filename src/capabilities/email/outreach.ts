// Cold outreach: a company's first email to someone who never wrote to it.
// The founder's own AI finds prospects and writes each email (the grow
// skill: a recipe); the platform guarantees the rest, because cold email
// puts the shared sending account at risk (README "Platform or recipe").
//
// Every email the company sends (sendCompanyEmail in mail.ts: sendMail and
// approved email_reply cards) goes through outreachGate first:
//
// - Never outreach: the company's own and its team's addresses (ownOrTeam:
//   its verified own email domains, its <slug>@ address, the founder,
//   colleagues who confirmed their address from the inviteSocial email),
//   all from what the platform verified, never from what the agent says.
// - A first contact: sendMail's `outreach: true` (or a card's
//   payload.outreach), OR, whatever the AI says, a recipient this company
//   doesn't know: never wrote to it (the inbox), isn't a confirmed
//   newsletter subscriber, and got no live email from its apps (sign-up
//   confirmations, receipts). The automatic check is the guarantee; the
//   flag can only make a mail count as outreach.
// - Never to an address that said no to this company: a reply "no",
//   "stop" or "unsubscribe" to its outreach (outreachInbound), the opt-out
//   link, or a bounce or spam complaint of its outreach (outreachEvent).
//   This stops all of the company's mail to it (not only outreach), until
//   that person writes to the company again.
// - A first contact also never goes to an address on the company's app
//   email suppression list, or on the platform's (D1 mail_suppression:
//   hard bounces, Resend's suppressions and spam complaints of anything the
//   shared account sent; hashed); at most OUTREACH_DAILY_LIMIT (a var,
//   default 20, "0": off) a UTC day per company; one first contact per
//   address per 30 days per company; not while the company's outreach is
//   paused. One recipient per email and plain text are mail.ts's rules for
//   all company mail.
// - Each first contact gets an opt-out line from the platform ("Not
//   interested? Reply "no" ..." and a signed link, OUTREACH_OPTOUT_PATH,
//   that suppresses this company -> address pair), the List-Unsubscribe
//   headers (one-click), and Resend tags (op_company, op_kind outreach) so
//   its bounces and complaints come back here from the webhook.
// - Reputation guard (outreachEvent): any spam complaint, or more than 5%
//   hard bounces over the company's last 50 first contacts, pauses its
//   outreach (not its other mail); the company DO tells the founder (a
//   card and an email) and alerts the owner. Only the owner turns it back
//   on (admin API), which forgives the bounces counted so far.
// - Replies land in the inbox as any email; one from an address the company
//   sent outreach to is tagged (email.outreach "reply", or "said_no" when it
//   opted out), so the answer-email skill sees the context.
//
// Legal (the skill restricts it, /terms says so): in the EU, cold email to
// a business contact rests on legitimate interest with an opt-out in every
// message; consumers generally need consent first. The skill keeps
// outreach to business contacts.

import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, fromB64url, sha256Hex, timingSafeEqual } from "../../platform/encode";
import { PLATFORM_DOMAIN, SITES_DOMAINS } from "../../platform/hosts";
import { addressKey, releaseDailyCount, reserveDailyCount, singleAddress } from "./mail";

export const OUTREACH_LIMITS = {
  /** First contacts per company and UTC day (var OUTREACH_DAILY_LIMIT) */
  daily: 20,
  /** The var's highest value: never bulk */
  dailyMax: 100,
  /** One first contact per address per this many days, per company */
  perRecipientDays: 30,
  /** The bounce guard: over the last this many first contacts... */
  bounceWindow: 50,
  /** ...more than this share hard-bounced pauses outreach (more than 2 of 50) */
  bounceRate: 0.05,
  /** Spam complaints that pause outreach at once */
  complaints: 1,
  /** First contacts are remembered this long (replies are tagged within it) */
  keepDays: 400
} as const;

/** The opt-out link of an outreach email (worker.ts): GET a page with a
 *  button, POST (the button, or the List-Unsubscribe one-click) suppresses. */
export const OUTREACH_OPTOUT_PATH = "/outreach/no";
/** op_kind of outreach email at Resend, for the webhook */
export const OUTREACH_KIND = "outreach";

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
  `CREATE TABLE IF NOT EXISTS outreach_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
];

const ready = new WeakSet<object>();
/** The company's outreach tables (its SQLite), made on first use. */
export function ensureOutreach(sql: any) {
  if (ready.has(sql)) return;
  for (const s of OUTREACH_SQL) sql.exec(s);
  ready.add(sql);
}

export type OutreachSuppressReason = "no" | "optout" | "bounced" | "complained" | "suppressed";
const REASON_TEXT: Record<string, string> = {
  no: "they replied no",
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

/** What the gate needs from the sender (MailSender in mail.ts). */
export interface OutreachSender {
  sql: any;
  db?: D1Database;
  companyId?: string;
  companySlug?: string;
  userEmail?: string;
  env?: Partial<Pick<Env, "BETTER_AUTH_SECRET" | "OUTREACH_DAILY_LIMIT">>;
}

/** The company's own suppression of an address (said no, opted out, its
 *  outreach bounced or was marked as spam), or null. */
function suppression(sql: any, key: string): { reason: string; at: string } | null {
  return ([...sql.exec("SELECT reason, at FROM outreach_suppression WHERE address = ?", key)][0] as { reason: string; at: string } | undefined) || null;
}

/** When this address last wrote to the company (its inbox), or null. */
function lastWrote(sql: any, address: string): string | null {
  // (An inbox made before the reply_to and origin columns: by From only)
  const rows =
    maybe(sql, "SELECT MAX(created_at) AS at FROM email WHERE COALESCE(origin, '') != 'sent' AND (lower(from_addr) = ? OR lower(reply_to) = ?)", address, address) || [];
  const row = (rows.length ? rows : maybe(sql, "SELECT MAX(created_at) AS at FROM email WHERE lower(from_addr) = ?", address))[0] as { at: string | null } | undefined;
  return row?.at || null;
}

/** Rows of a table that may not exist in this company (no apps, no list). */
function maybe(sql: any, query: string, ...args: unknown[]): any[] {
  try {
    return [...sql.exec(query, ...args)];
  } catch {
    return [];
  }
}

/** The founder's address: the sender's, else the company's owner in D1. */
async function founderEmail(s: OutreachSender): Promise<string> {
  if (s.userEmail) return singleAddress(s.userEmail);
  if (!s.db || !s.companyId) return "";
  const row = await s.db
    .prepare(`SELECT u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`)
    .bind(s.companyId)
    .first<{ email: string | null }>()
    .catch(() => null);
  return singleAddress(String(row?.email || ""));
}

/** Whether this is the company's own or its team's address, which is
 *  never outreach (not even with outreach: true): its own addresses (any
 *  address on one of its verified own email domains, its <slug>@ address
 *  on the apps domains), the founder (the company's owner: the only member
 *  a company has today), and colleagues who proved their address through
 *  the inviteSocial email (a confirmed invite or connected account; an
 *  invite the agent merely made doesn't count). Each comes from what the
 *  platform verified, never from what the agent says. */
async function ownOrTeam(s: OutreachSender, to: string, key: string): Promise<string | null> {
  const at = to.lastIndexOf("@");
  const local = to.slice(0, at);
  const domain = to.slice(at + 1);
  if (s.companySlug && local === s.companySlug.toLowerCase() && SITES_DOMAINS.includes(domain)) return "the company's own address";
  const founder = await founderEmail(s);
  if (founder && addressKey(founder) === key) return "the founder";
  if (!s.db || !s.companyId) return null;
  const db = s.db;
  const first = (q: string, ...a: unknown[]) =>
    db
      .prepare(q)
      .bind(...a)
      .first()
      .catch(() => null);
  if (await first(`SELECT 1 AS ok FROM mail_domain WHERE company_id = ? AND domain = ? AND status = 'verified'`, s.companyId, domain)) return "the company's own domain";
  // A colleague's address as they confirmed it (compared by key: case, +tag)
  const verified = async (q: string) => {
    const { results } = await db
      .prepare(q)
      .bind(s.companyId)
      .all<{ email: string | null }>()
      .catch(() => ({ results: [] as { email: string | null }[] }));
    return (results || []).some((r) => !!r.email && addressKey(singleAddress(r.email) || "") === key);
  };
  if (await verified(`SELECT email FROM social_invite WHERE company_id = ? AND email_verified_at IS NOT NULL AND revoked_at IS NULL AND email IS NOT NULL LIMIT 200`)) return "a colleague";
  if (await verified(`SELECT owner_email AS email FROM social_account WHERE company_id = ? AND owner_kind = 'colleague' AND email_verified_at IS NOT NULL AND owner_email IS NOT NULL LIMIT 200`)) return "a colleague";
  return null;
}

/** Why the company knows this address (so a mail to it isn't outreach), or
 *  null: it wrote to the company, a confirmed newsletter subscriber, or the
 *  company's live apps emailed it (a sign-up, a receipt). */
function knownBecause(s: OutreachSender, to: string, key: string): string | null {
  if (lastWrote(s.sql, to)) return "wrote to the company";
  if (maybe(s.sql, "SELECT 1 AS ok FROM list_subscriber WHERE env = 'production' AND address = ? AND status = 'confirmed' LIMIT 1", key).length) return "newsletter subscriber";
  if (maybe(s.sql, "SELECT 1 AS ok FROM app_email WHERE env = 'production' AND lower(to_addr) = ? AND status IN ('sent', 'delivered') LIMIT 1", to).length) return "the company's apps emailed it";
  return null;
}

/** SHA-256 of an address's key: the platform list's key. */
export async function suppressionHash(address: string): Promise<string> {
  return sha256Hex(`mail-suppression\n${addressKey(address)}`);
}

/** Put an address on the platform's suppression list (first contacts from
 *  every company skip it). Never throws. */
export async function platformSuppress(db: D1Database, address: string, reason: "bounced" | "complained" | "suppressed"): Promise<void> {
  const a = singleAddress(address);
  if (!a) return;
  await db
    .prepare(`INSERT INTO mail_suppression (address_hash, reason, at) VALUES (?, ?, ?) ON CONFLICT(address_hash) DO NOTHING`)
    .bind(await suppressionHash(a), reason, new Date().toISOString())
    .run()
    .catch((e: unknown) => console.log("platform suppression not recorded", String(e).slice(0, 120)));
}

/** The outreach decision for one email (sendCompanyEmail, before it takes
 *  a place of the daily budget): not outreach, a first contact (with what
 *  the send adds), or why not. */
export type OutreachGate =
  | { firstContact: false }
  | { firstContact: true; key: string; limit: number; rowId: number }
  | { error: string };

export async function outreachGate(s: OutreachSender, to: string, asked: boolean | undefined): Promise<OutreachGate> {
  const sql = s.sql;
  ensureOutreach(sql);
  const key = addressKey(to);
  // Said no (or bounced, or complained): no email at all, until they write again
  const sup = suppression(sql, key);
  if (sup) {
    const wrote = lastWrote(sql, to);
    // (Their "no" is an email too, stored just before the suppression)
    if (!wrote || wrote <= sup.at) {
      return { error: `Not sent: ${to} asked not to get email from this company (${REASON_TEXT[sup.reason] || sup.reason}, ${sup.at.slice(0, 10)}). Only once they write to the company again can it answer.` };
    }
  }
  // The company's own and its team's addresses: never outreach
  if (await ownOrTeam(s, to, key)) return { firstContact: false };
  if (!asked && knownBecause(s, to, key)) return { firstContact: false };

  // A first contact
  const limit = outreachDailyLimit(s.env);
  if (limit === 0) return { error: "Not sent: first emails to people who never wrote to the company (outreach) are off on OpenPolsia for now. Mail to people who wrote to the company still goes." };
  if (!s.env?.BETTER_AUTH_SECRET || !s.companyId || !s.db) return { error: "Not sent: outreach (a first email to someone who never wrote to the company) isn't available here." };
  const p = outreachPaused(sql);
  if (p) return { error: `Not sent: this company's outreach is paused: ${p.reason} Mail to people who wrote to the company still goes. The founder has a card about it.` };
  if (maybe(sql, "SELECT 1 AS ok FROM app_mail_suppression WHERE address = ?", key).length) {
    return { error: `Not sent: ${to} is on this company's suppression list (an earlier email bounced, was marked as spam, or they unsubscribed).` };
  }
  let onPlatformList: unknown;
  try {
    onPlatformList = await s.db.prepare(`SELECT 1 AS ok FROM mail_suppression WHERE address_hash = ?`).bind(await suppressionHash(to)).first();
  } catch (e) {
    console.log("outreach: platform list not read", String(e).slice(0, 120));
    return { error: "Not sent: OpenPolsia couldn't check this address just now. Try again in a minute." };
  }
  if (onPlatformList) return { error: `Not sent: ${to} can't get a first email from OpenPolsia companies (an earlier email to it bounced, or its owner marked one as spam).` };
  const since = Date.now() - OUTREACH_LIMITS.perRecipientDays * DAY_MS;
  const prior = [...sql.exec("SELECT MAX(at) AS at FROM outreach_sent WHERE address = ? AND at > ?", key, since)][0] as { at: number | null } | undefined;
  if (prior?.at) {
    return {
      error: `Not sent: this company wrote to ${to} first on ${new Date(prior.at).toISOString().slice(0, 10)}, and they haven't answered. At most one first email per address in ${OUTREACH_LIMITS.perRecipientDays} days.`
    };
  }
  // Taken now, in the same synchronous step as the checks above, so two
  // sends at once can't both pass (given back by releaseOutreach)
  if (!reserveDailyCount(sql, "outreach", limit)) {
    return { error: `Not sent: this company already sent ${limit} first emails today to people who never wrote to it (the outreach limit). Mail to people who wrote to the company still goes; try the rest tomorrow.` };
  }
  const row = [...sql.exec("INSERT INTO outreach_sent (address, at, status) VALUES (?, ?, 'sending') RETURNING id", key, Date.now())][0] as { id: number };
  return { firstContact: true, key, limit, rowId: Number(row.id) };
}

/** A first contact that wasn't sent after all: its places back. */
export function releaseOutreach(sql: any, gate: { rowId: number }) {
  releaseDailyCount(sql, "outreach");
  sql.exec("DELETE FROM outreach_sent WHERE id = ? AND status = 'sending'", gate.rowId);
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

/** A first contact went out: remembered for the 30 days, the bounce guard
 *  and the replies (pruned after keepDays). */
export function recordOutreach(sql: any, gate: { rowId: number }, emailId: string, resendId: string | null, now = Date.now()) {
  ensureOutreach(sql);
  sql.exec("DELETE FROM outreach_sent WHERE at < ?", now - OUTREACH_LIMITS.keepDays * DAY_MS);
  sql.exec("UPDATE outreach_sent SET email_id = ?, resend_id = ?, status = 'sent', at = ? WHERE id = ?", emailId, resendId || null, now, gate.rowId);
}

/** Put an address on the company's outreach suppression list (an earlier
 *  reason stays). */
export function outreachSuppress(sql: any, address: string, reason: OutreachSuppressReason): { ok: true } {
  ensureOutreach(sql);
  const one = singleAddress(address);
  if (one) sql.exec("INSERT INTO outreach_suppression (address, reason, at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET reason = excluded.reason, at = excluded.at", addressKey(one), reason, new Date().toISOString());
  return { ok: true };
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

/** An event of the Resend webhook for one of the company's outreach
 *  emails (handleOutboundEvent in app-mail.ts): the address is suppressed
 *  for this company after a hard bounce, suppression or complaint, and the
 *  guard may pause outreach. paused: the reason, when it paused just now. */
export interface OutreachEvent {
  type: "bounced" | "complained" | "suppressed";
  resendId: string;
  to: string;
  bounceType?: string;
  bounceSubType?: string;
}

export function outreachEvent(sql: any, ev: OutreachEvent): { ok: true; paused?: string } {
  ensureOutreach(sql);
  const row = [...sql.exec("SELECT id, address FROM outreach_sent WHERE resend_id = ?", String(ev.resendId))][0] as { id: number; address: string } | undefined;
  const to = row?.address || (singleAddress(ev.to) ? addressKey(singleAddress(ev.to)) : "");
  const hard = ev.type === "bounced" && ev.bounceType === "Permanent";
  if (ev.type === "bounced" && !hard) return { ok: true };
  // An address already on Resend's list wasn't sent to: suppressed, not a bounce of ours
  const status = ev.type === "complained" ? "complained" : ev.type === "suppressed" || ev.bounceSubType === "Suppressed" ? "suppressed" : "bounced";
  if (to) outreachSuppress(sql, to, status === "complained" ? "complained" : status === "suppressed" ? "suppressed" : "bounced");
  if (row && status !== "suppressed") sql.exec("UPDATE outreach_sent SET status = ? WHERE id = ? AND status != 'complained'", status, row.id);
  if (!row || status === "suppressed" || outreachPaused(sql)) return { ok: true };
  const reason = outreachPauseReason(sql);
  if (reason && pauseOutreach(sql, reason)) return { ok: true, paused: reason };
  return { ok: true };
}

// ---------- Replies (the company DO stores inbound mail) ----------

/** A reply that says no: its first line of new text (or, when empty, the
 *  subject without Re:) is one of these, give or take case and punctuation. */
export const NO_REPLIES = ["no", "no thanks", "no thank you", "stop", "unsubscribe", "remove me", "not interested"];

export function saysNo(subject: string, body: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
  let first = "";
  for (const raw of String(body || "").split(/\r?\n/)) {
    const line = raw.trim();
    // Where the quoted earlier mail starts
    if (line.startsWith(">") || /^-{2,}\s*original message/i.test(line) || /^on .{3,200} wrote:?$/i.test(line) || /^from:\s/i.test(line) || line === "--") break;
    if (line) {
      first = line;
      break;
    }
  }
  if (!first) first = String(subject || "").replace(/^\s*((re|aw|sv|antw)\s*:\s*)+/i, "");
  return NO_REPLIES.includes(norm(first));
}

/** An inbound email just stored (company DO, POST /emails): when it comes
 *  from an address the company sent outreach to, it is tagged "reply"; a
 *  person's "no" suppresses the address, tags it "said_no" and it waits
 *  for no reply. Returns the tag, or null. */
export function outreachInbound(sql: any, email: { id: string; from_addr: string; subject: string; body: string; needs_reply: boolean }): "reply" | "said_no" | null {
  ensureOutreach(sql);
  const from = singleAddress(email.from_addr);
  if (!from) return null;
  const key = addressKey(from);
  const sent = [...sql.exec("SELECT 1 AS ok FROM outreach_sent WHERE address = ? LIMIT 1", key)][0];
  if (!sent) return null;
  const no = email.needs_reply && saysNo(email.subject, email.body);
  if (no) outreachSuppress(sql, from, "no");
  const tag = no ? "said_no" : "reply";
  sql.exec(`UPDATE email SET outreach = ?${no ? ", needs_reply = 0" : ""} WHERE id = ?`, tag, email.id);
  return tag;
}

/** The company's outreach for the admin API and whoami-like answers. */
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

// ---------- The opt-out page ----------

/** The company DO's door for outreach (CompanyDO, RPC). */
export interface OutreachDoor {
  outreachEvent(ev: OutreachEvent): Promise<{ ok: true }>;
  outreachOptOut(address: string): Promise<{ ok: true }>;
}

export function outreachDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): OutreachDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as OutreachDoor;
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
