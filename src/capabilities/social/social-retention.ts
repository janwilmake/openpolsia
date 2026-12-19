// One rule for what we keep of data read from the social networks a
// company connected with its own accounts (Meta: Facebook Pages, Instagram,
// Threads, WhatsApp; LinkedIn; X; YouTube; TikTok; Pinterest; Reddit;
// Google Business Profile; Bluesky; Mastodon; Telegram; Discord; accounts
// through Unipile). It is the strictest of the networks' developer terms,
// so one rule satisfies them all:
//
// 1. Cached network data is kept at most SOCIAL_KEEP_DAYS (30) days, then
//    deleted (a network that sends it again refreshes it): pruned at
//    PRUNE_AFTER_DAYS (29), so the daily cron's day keeps it under 30. That is: the
//    inbox's comments, mentions, DMs and reviews (social_message in the
//    company's object, with the authors' names and handles), the posts'
//    numbers (social_post_stats), and the quotes of a message in an answer
//    card (inbox.ts replySocial: payload original, originalUrl, to; the
//    founder's own answer stays). A message already older than that when
//    it comes in isn't stored at all (inbox.ts storeInboxMessages). The
//    daily cron (inbox.ts pruneSocialInboxes) and every ingest prune.
// 2. An account disconnected (disconnectSocial, a member leaving, Unipile's
//    disconnect, WhatsApp turned off or the phone closed, Meta's deauthorize
//    and data deletion callbacks, another account replacing it): its tokens
//    go at once and are revoked at the network where it has an API for it
//    (social.ts revokeSealed: X, LinkedIn, TikTok, Mastodon, Facebook,
//    YouTube, Reddit; Unipile and WhatsApp's sender deleted there), and
//    what the company's object keeps of it (1.) is deleted within
//    SOCIAL_FORGET_WITHIN_MS (24 hours): a social_forget row (migration
//    0158) is written first and goes once the object answered; the
//    15-minute cron (sweepSocialForgets) asks again for those left, and the
//    admins hear of one still there after ALERT_AFTER_MS. A company deleted
//    or put in the trash: the same at once (company-do.ts trashOn; a delete
//    wipes the object).
// 3. Kept while the account is connected, because operating it needs them,
//    and deleted with it: the token (sealed), the account's own id, handle
//    and name, what it allowed; our own posts' ids and links on the post
//    cards (the company's record of what it published).
//
// Per network, where it differs:
// - Pinterest: nothing is cached. A Pin is posted and its link kept on the
//   card; no numbers are read (social-posts.ts fetchStats has no Pinterest)
//   and nothing comes into the inbox. The board list of a sign-in waits
//   sealed for the founder's pick (PAGE_CHOICE_TTL_MS) and goes once picked
//   or expired (pruneExpiredChoices). Pinterest documents no token revoke:
//   the disconnect note says where the founder removes the app.
// - Google Business Profile: reviews follow rule 1. Its token is not
//   revoked at Google: a revoke ends the Google user's whole grant to our
//   client, which may hold other companies' locations (social-gbp.ts).
// - Threads, Instagram, Bluesky (an app password), Telegram (the founder's
//   bot) and Discord (the founder's webhook): no revoke API for an app like
//   ours; the disconnect says where the founder removes the access.
// - WhatsApp: who wrote and when (whatsapp_window) is our own record of
//   consent for templates, not network content; it goes when WhatsApp is
//   turned off or the phone closes (whatsapp.ts, phone.ts).
// - Meta's private-reply claims (meta_private_reply): ids only, 8 days.
import { alertOwner } from "../../platform/owner-alert";
import { escapeHtml, type Env } from "../../platform/types";
import { USABLE_SCOPES } from "./personal";

/** The most days data read from a network is kept */
export const SOCIAL_KEEP_DAYS = 30;
/** Pruned when this old: the daily cron's day of slack keeps everything
 *  under SOCIAL_KEEP_DAYS also for a company where nothing new comes in */
export const PRUNE_AFTER_DAYS = SOCIAL_KEEP_DAYS - 1;
/** An account disconnected: what we keep of it gone within this */
export const SOCIAL_FORGET_WITHIN_MS = 24 * 3600_000;
/** A forget still not done after this: the admins hear of it (they have the rest of the day) */
export const ALERT_AFTER_MS = 6 * 3600_000;
const DAY_MS = 86400_000;
const PER_RUN = 100;
/** 15 minutes after a failure, doubling, at most 2 hours: many tries within the day */
export const forgetBackoffMs = (tries: number) => Math.min(15 * 60_000 * 2 ** Math.max(0, tries - 1), 2 * 3600_000);

// ---------- In the company's object ----------

const hasTable = (sql: any, name: string) => [...sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name)].length > 0;
const count = (cursor: any) => [...cursor].length;
/** The quotes of a message in an answer card (inbox.ts replySocial) */
const UNQUOTE = `payload = json_remove(payload, '$.original', '$.originalUrl', '$.to')`;
const QUOTED = `kind = 'social_reply' AND json_valid(payload) AND (json_type(payload, '$.original') IS NOT NULL OR json_type(payload, '$.originalUrl') IS NOT NULL OR json_type(payload, '$.to') IS NOT NULL)`;

export interface SocialDataGone {
  messages: number;
  stats: number;
  cards: number;
}

/** In the company's object: data read from the networks PRUNE_AFTER_DAYS
 *  old goes (so none is ever SOCIAL_KEEP_DAYS old): messages, numbers, the quotes in answer cards
 *  (those of a message going now, and every card older than that). The
 *  daily cron and each ingest. Tables not made yet: nothing to do. */
export function pruneSocialData(sql: any, now = Date.now()): SocialDataGone {
  const cut = new Date(now - PRUNE_AFTER_DAYS * DAY_MS).toISOString();
  const out: SocialDataGone = { messages: 0, stats: 0, cards: 0 };
  const messages = hasTable(sql, "social_message");
  if (hasTable(sql, "card")) {
    out.cards = count(
      sql.exec(
        `UPDATE card SET ${UNQUOTE} WHERE ${QUOTED} AND (created_at < ?${messages ? " OR json_extract(payload, '$.messageId') IN (SELECT id FROM social_message WHERE received_at < ?)" : ""}) RETURNING id`,
        ...(messages ? [cut, cut] : [cut])
      )
    );
  }
  if (messages) out.messages = count(sql.exec("DELETE FROM social_message WHERE received_at < ? RETURNING id", cut));
  if (hasTable(sql, "social_post_stats")) out.stats = count(sql.exec("DELETE FROM social_post_stats WHERE fetched_at < ? RETURNING card_id", now - PRUNE_AFTER_DAYS * DAY_MS));
  return out;
}

/** What a forget is about: one account (its key here; network: the
 *  network it posts on, for its numbers), or a whole network (WhatsApp:
 *  one sender per company) */
export interface ForgetTarget {
  accountKey?: string;
  network?: string;
}

/** In the company's object: what we keep of one account (or network) goes:
 *  its messages, the quotes of them in answer cards, its posts' numbers
 *  (its own channel "<network>:<key>", and the bare network's, read again
 *  when asked). How many of each. */
export function forgetSocialData(sql: any, t: ForgetTarget): SocialDataGone {
  const out: SocialDataGone = { messages: 0, stats: 0, cards: 0 };
  const key = String(t.accountKey || "");
  const network = String(t.network || "");
  if (!key && !network) return out;
  const where = key ? "account_key = ?" : "network = ?";
  const arg = key || network;
  const messages = hasTable(sql, "social_message");
  if (hasTable(sql, "card")) {
    // By its message, or by the account it answers from (its message may be gone already)
    const own = key ? "EXISTS (SELECT 1 FROM json_each(payload, '$.channels') WHERE substr(value, -?) = ?)" : "json_extract(payload, '$.network') = ?";
    const ownArgs = key ? [key.length + 1, ":" + key] : [network];
    out.cards = count(
      sql.exec(
        `UPDATE card SET ${UNQUOTE} WHERE ${QUOTED} AND (${own}${messages ? ` OR json_extract(payload, '$.messageId') IN (SELECT id FROM social_message WHERE ${where})` : ""}) RETURNING id`,
        ...ownArgs,
        ...(messages ? [arg] : [])
      )
    );
  }
  if (messages) out.messages = count(sql.exec(`DELETE FROM social_message WHERE ${where} RETURNING id`, arg));
  if (hasTable(sql, "social_post_stats")) {
    const channels = key ? [network ? `${network}:${key}` : "", network].filter(Boolean) : [network];
    for (const ch of channels) out.stats += count(sql.exec("DELETE FROM social_post_stats WHERE network = ? RETURNING card_id", ch));
    if (!key) out.stats += count(sql.exec("DELETE FROM social_post_stats WHERE substr(network, 1, ?) = ? RETURNING card_id", network.length + 1, network + ":"));
  }
  return out;
}

/** In the company's object: everything read from the networks goes (the
 *  company into the trash: its accounts went, company-trash.ts). */
export function forgetAllSocialData(sql: any): SocialDataGone {
  const out: SocialDataGone = { messages: 0, stats: 0, cards: 0 };
  if (hasTable(sql, "card")) out.cards = count(sql.exec(`UPDATE card SET ${UNQUOTE} WHERE ${QUOTED} RETURNING id`));
  if (hasTable(sql, "social_message")) out.messages = count(sql.exec("DELETE FROM social_message RETURNING id"));
  if (hasTable(sql, "social_post_stats")) out.stats = count(sql.exec("DELETE FROM social_post_stats RETURNING card_id"));
  return out;
}

// ---------- In the worker: the forget, kept until done ----------

export type ForgetEnv = Pick<Env, "DB" | "COMPANY_DO"> & Partial<Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">>;
interface ForgetStub {
  socialInboxForget(key: string, network?: string): Promise<unknown>;
}
const missing = (e: unknown) => /no such table: (main\.)?social_forget/i.test(String((e as Error)?.message ?? e));
const targetOf = (t: ForgetTarget) => ({ key: String(t.accountKey || ""), network: String(t.network || "") });

const QUEUE_SQL = `INSERT INTO social_forget (company_id, network, account_key, queued_at, next_at, tries) VALUES (?, ?, ?, ?, ?, 0) ON CONFLICT(company_id, network, account_key) DO NOTHING`;

/** Write down that this account's data must go (before the object is
 *  asked: a worker cut off midway leaves the row for the cron). Never
 *  throws; false when it couldn't be written (migration 0158 missing). */
export async function queueSocialForget(db: D1Database | undefined, companyId: string, t: ForgetTarget, now = Date.now()): Promise<boolean> {
  const { key, network } = targetOf(t);
  if (!db || !companyId || (!key && !network)) return false;
  try {
    await db
      .prepare(QUEUE_SQL)
      .bind(companyId, network, key, now, now + forgetBackoffMs(1))
      .run();
    return true;
  } catch (e) {
    if (!missing(e)) console.error("social forget not queued", companyId, String((e as Error)?.message ?? e).slice(0, 160));
    return false;
  }
}

/** The same for an account used in many companies, in one go */
export async function queueSocialForgets(db: D1Database, companyIds: string[], t: ForgetTarget, now = Date.now()): Promise<void> {
  const { key, network } = targetOf(t);
  if (!companyIds.length || (!key && !network)) return;
  const add = db.prepare(QUEUE_SQL);
  await db.batch(companyIds.map((id) => add.bind(id, network, key, now, now + forgetBackoffMs(1)))).catch((e) => {
    if (!missing(e)) console.error("social forgets not queued", companyIds.length, String((e as Error)?.message ?? e).slice(0, 160));
  });
}

async function companyLive(db: D1Database, companyId: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(companyId).first());
}

/** Ask the company's object to forget. A company that isn't live any more
 *  (deleted: its object wiped; in the trash: trashOn forgot it all) has
 *  nothing left to ask. Throws when the object didn't answer. */
async function forgetIn(env: ForgetEnv, companyId: string, t: ForgetTarget): Promise<void> {
  if (!(await companyLive(env.DB, companyId))) return;
  const { key, network } = targetOf(t);
  await (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as ForgetStub).socialInboxForget(key, network || undefined);
}

async function doneForget(db: D1Database, companyId: string, t: ForgetTarget): Promise<void> {
  const { key, network } = targetOf(t);
  await db.prepare(`DELETE FROM social_forget WHERE company_id = ? AND network = ? AND account_key = ?`).bind(companyId, network, key).run().catch(() => {});
}

/** An account (or a network) gone from a company: what its object keeps of
 *  it goes now, or, when the object doesn't answer, by the cron within the
 *  day. true: done now. Never throws. */
export async function forgetSocialAccountData(env: ForgetEnv | undefined, companyId: string, t: ForgetTarget, now = Date.now()): Promise<boolean> {
  if (!env?.DB || !env.COMPANY_DO) return false;
  const queued = await queueSocialForget(env.DB, companyId, t, now);
  try {
    await forgetIn(env, companyId, t);
  } catch (e) {
    console.error(JSON.stringify({ social_forget_failed: companyId, queued, error: String((e as Error)?.name || "error").slice(0, 60) }));
    return false;
  }
  if (queued) await doneForget(env.DB, companyId, t);
  return true;
}

interface ForgetRow {
  company_id: string;
  network: string;
  account_key: string;
  queued_at: number;
  tries: number;
  alerted_at: number | null;
}

/** The 15-minute cron: forgets that didn't finish, asked again (due ones,
 *  oldest first); the admins hear once of those still left after
 *  ALERT_AFTER_MS. */
export async function sweepSocialForgets(env: ForgetEnv, now = Date.now()): Promise<{ done: number; failed: number; alerted: number }> {
  const out = { done: 0, failed: 0, alerted: 0 };
  let rows: ForgetRow[];
  try {
    rows = ((await env.DB.prepare(`SELECT * FROM social_forget WHERE next_at <= ? ORDER BY queued_at LIMIT ?`).bind(now, PER_RUN).all<ForgetRow>()).results || []) as ForgetRow[];
  } catch (e) {
    if (missing(e)) return out;
    throw e;
  }
  for (const r of rows) {
    const t = { accountKey: r.account_key, network: r.network };
    try {
      await forgetIn(env, r.company_id, t);
      await doneForget(env.DB, r.company_id, t);
      out.done++;
    } catch (e) {
      out.failed++;
      const tries = Number(r.tries) + 1;
      await env.DB.prepare(`UPDATE social_forget SET tries = ?, next_at = ?, last_error = ? WHERE company_id = ? AND network = ? AND account_key = ?`)
        .bind(tries, now + forgetBackoffMs(tries), String((e as Error)?.name || "error").slice(0, 60), r.company_id, r.network, r.account_key)
        .run()
        .catch(() => {});
    }
  }
  // Still there long after: a person looks (the 24 hours are a promise to the networks)
  const late = ((await env.DB.prepare(`SELECT * FROM social_forget WHERE queued_at < ? AND alerted_at IS NULL ORDER BY queued_at LIMIT 20`).bind(now - ALERT_AFTER_MS).all<ForgetRow>().catch(() => null))?.results || []) as ForgetRow[];
  if (late.length && env.ADMIN_EMAILS && env.RESEND_API_KEY) {
    const items = late.map((r) => `<li>company ${escapeHtml(r.company_id)}, ${escapeHtml(r.network || "?")} ${escapeHtml(r.account_key || "(all)")}: ${r.tries} tries since ${new Date(Number(r.queued_at)).toISOString()}</li>`).join("");
    const sent = await alertOwner(
      env as Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">,
      "social_forget",
      `${late.length} disconnected social account${late.length === 1 ? "" : "s"}: data not deleted yet`,
      `<p>The networks' terms give us 24 hours after a disconnect (social-retention.ts). The company's object didn't answer; the cron keeps asking every 15 minutes to 2 hours.</p><ul>${items}</ul>`
    ).catch(() => false);
    // Only those the email named are marked: one held back by the alert's
    // pace (another went out less than 6 hours ago) comes in the next one
    if (sent) {
      for (const r of late) {
        await env.DB.prepare(`UPDATE social_forget SET alerted_at = ? WHERE company_id = ? AND network = ? AND account_key = ?`).bind(now, r.company_id, r.network, r.account_key).run().catch(() => {});
      }
      out.alerted = late.length;
    }
  }
  return out;
}

// ---------- The backfill: every live company once (after the deploy) ----------

/** What a company has connected now, as its object's data names it: the
 *  inbox's account keys, and the channels posts' numbers are kept under */
export interface LiveSocial {
  keys: string[];
  channels: string[];
}

/** In the company's object: what belongs to no connected account any more
 *  (messages of other keys, numbers of other channels; with nothing
 *  connected: all of them), what is PRUNE_AFTER_DAYS old, and the quotes in
 *  answer cards whose message goes or is gone already (a disconnect from
 *  before this rule took the messages and left the quotes). apply false:
 *  only counted, by the same conditions, nothing changed. A card itself
 *  never goes: only its original, originalUrl and to. */
export function keepOnlySocialData(sql: any, live: LiveSocial, apply: boolean, now = Date.now()): SocialDataGone {
  const out: SocialDataGone = { messages: 0, stats: 0, cards: 0 };
  const cutMs = now - PRUNE_AFTER_DAYS * DAY_MS;
  const cut = new Date(cutMs).toISOString();
  // (one JSON list each: an object takes at most 100 bound values)
  const keys = JSON.stringify((Array.isArray(live?.keys) ? live.keys : []).map(String));
  const channels = JSON.stringify((Array.isArray(live?.channels) ? live.channels : []).map(String));
  const n = (change: string, look: string, ...args: unknown[]) => count(sql.exec(apply ? change : look, ...args));
  const messages = hasTable(sql, "social_message");
  // Cards first: they are found by the messages that stay
  if (hasTable(sql, "card")) {
    const kept = "SELECT id FROM social_message WHERE received_at >= ? AND account_key IN (SELECT value FROM json_each(?))";
    const where = messages ? `${QUOTED} AND (created_at < ? OR COALESCE(json_extract(payload, '$.messageId'), '') NOT IN (${kept}))` : QUOTED;
    out.cards = n(`UPDATE card SET ${UNQUOTE} WHERE ${where} RETURNING id`, `SELECT id FROM card WHERE ${where}`, ...(messages ? [cut, cut, keys] : []));
  }
  if (messages) {
    const where = "received_at < ? OR account_key NOT IN (SELECT value FROM json_each(?))";
    out.messages = n(`DELETE FROM social_message WHERE ${where} RETURNING id`, `SELECT id FROM social_message WHERE ${where}`, cut, keys);
  }
  if (hasTable(sql, "social_post_stats")) {
    const where = "fetched_at < ? OR network NOT IN (SELECT value FROM json_each(?))";
    out.stats = n(`DELETE FROM social_post_stats WHERE ${where} RETURNING card_id`, `SELECT card_id FROM social_post_stats WHERE ${where}`, cutMs, channels);
  }
  return out;
}

const noTable = (e: unknown, t: string) => new RegExp(`no such table: (main\\.)?${t}`, "i").test(String((e as Error)?.message ?? e));

/** The accounts a company uses (social_account: its own, and its people's
 *  personal ones, whose posts' numbers it reads; Unipile's not
 *  disconnected; its WhatsApp sender while on). Throws when D1 doesn't
 *  answer: then nothing is deleted for it. */
export async function liveSocial(db: D1Database, companyId: string): Promise<LiveSocial> {
  const keys = new Set<string>();
  const channels = new Set<string>();
  const read = (scopes: string) => db.prepare(`SELECT network, account_key FROM social_account WHERE company_id IN ${scopes}`).bind(companyId).all<{ network: string; account_key: string }>();
  const { results } = await read(USABLE_SCOPES("?1")).catch((e) => (noTable(e, "company_member") ? read("(?1)") : Promise.reject(e)));
  for (const r of results || []) {
    keys.add(r.account_key);
    channels.add(r.network);
    channels.add(`${r.network}:${r.account_key}`);
  }
  try {
    const u = await db
      .prepare(`SELECT network, account_key FROM unipile_account WHERE company_id = ? AND status NOT IN ('disconnected', 'failed')`)
      .bind(companyId)
      .all<{ network: string; account_key: string }>();
    for (const r of u.results || []) {
      keys.add(r.account_key);
      channels.add(`${r.network}:${r.account_key}`);
    }
  } catch (e) {
    if (!noTable(e, "unipile_account")) throw e;
  }
  try {
    const w = await db.prepare(`SELECT number FROM whatsapp_sender WHERE company_id = ? AND status NOT IN ('signup', 'closed')`).bind(companyId).first<{ number: string }>();
    // whatsapp.ts waKey (not imported: whatsapp.ts imports this module)
    if (w?.number) keys.add("wa" + String(w.number).replace(/^\+/, ""));
  } catch (e) {
    if (!noTable(e, "whatsapp_sender")) throw e;
  }
  return { keys: [...keys], channels: [...channels] };
}

interface BackfillStub {
  socialDataBackfill(live: LiveSocial, apply: boolean): Promise<SocialDataGone | null>;
}

/** The backfill over these companies (admin.ts /admin/api/social-retention/backfill,
 *  a page of live companies by id): each object keeps only what its
 *  connected accounts own, within 29 days. apply false: the counts of what
 *  would go, nothing changed. byCompany: those where something goes.
 *  Nothing is revoked at a network, no account is touched. Idempotent. */
export async function backfillSocialData(env: ForgetEnv, companies: { id: string; slug?: string | null }[], apply: boolean): Promise<SocialDataGone & { byCompany: ({ id: string; slug: string | null } & SocialDataGone)[]; failed: string[] }> {
  const out = { messages: 0, stats: 0, cards: 0, byCompany: [] as ({ id: string; slug: string | null } & SocialDataGone)[], failed: [] as string[] };
  for (const { id, slug } of companies) {
    try {
      const live = await liveSocial(env.DB, id);
      const gone = await (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(id)) as unknown as BackfillStub).socialDataBackfill(live, apply);
      if (!gone || !(gone.messages || gone.stats || gone.cards)) continue;
      out.messages += gone.messages;
      out.stats += gone.stats;
      out.cards += gone.cards;
      out.byCompany.push({ id, slug: slug ?? null, messages: gone.messages, stats: gone.stats, cards: gone.cards });
    } catch (e) {
      out.failed.push(id);
      console.error("social data backfill failed", id, String((e as Error)?.message ?? e).slice(0, 160));
    }
  }
  return out;
}

/** The daily cron: account choices (a Page, a board, a location) nobody
 *  made, past their time: the network's list and the sealed tokens go.
 *  LinkedIn Page choices have their own (social.ts
 *  pruneLinkedInPageChoices: their token is revoked first). */
export async function pruneExpiredChoices(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare(`DELETE FROM social_page_choice WHERE network != 'linkedin_page' AND expires_at < ?`).bind(now).run();
}
