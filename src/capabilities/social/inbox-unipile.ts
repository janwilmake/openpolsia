// The social inbox's side of Unipile (unipile.ts; the inbox: inbox.ts,
// inbox-providers.ts). Accounts through Unipile live apart from the
// official ones (unipile_account), so in the inbox they are networks of
// their own: "unipile_linkedin", "unipile_instagram", "unipile_whatsapp",
// "unipile_telegram" (UNIPILE_INBOX_NETWORK), each with a provider that
// finds its accounts itself (account()) and reads "LinkedIn (Unipile)".
// accountKey: the account's own key (10 hex, never one social_account has).
// An official LinkedIn account and one through Unipile never share a
// provider.
//
// - DMs: Unipile's message_received webhook (unipile-connect.ts), each new
//   message of the account's chats; the account's own messages (sent from
//   its app, or by us) are skipped. kind dm, threadRef the chat.
// - Comments on the account's own posts (LinkedIn, Instagram): no webhook,
//   and the inbox's cron polls only official accounts, so
//   pollUnipileInboxes (worker.ts, every 15 minutes) reads its newest
//   UNIPILE.postsPerPoll posts' comments, at most every UNIPILE.pollEveryMs
//   per account, within its daily reads, for companies with the inbox on.
//   kind comment, postRef the post (LinkedIn's social id).
// - reply: a DM in its chat, a comment as a reply under it. dm: the
//   author privately (the inbox allows it only to someone who wrote the
//   account a DM first). Each after the founder's approval of the card
//   (replySocial), within the inbox's caps and the account's own
//   (caps.ts UNIPILE_ACCOUNT_DAY). Refusals throw InboxError in our words.
import { requireDpa } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { UNIPILE_ACCOUNT_DAY, reserveDailyLimit } from "../../platform/caps";
import { SOCIAL_READS_PER_DAY } from "./inbox-caps";
import { companyInboxOn, inboxReads, inboxState, ingestSocialMessages, type InboxMessage, type SocialMessage } from "./inbox";
import { InboxError, type InboxProvider } from "./inbox-providers";
import type { AccountRow } from "./social";
import {
  UNIPILE,
  UNIPILE_ID,
  UNIPILE_LABEL,
  UNIPILE_NETWORKS,
  unipileAccounts,
  unipileApi,
  unipileComment,
  unipileConfigured,
  unipileSendDm,
  type Sent,
  type UnipileNetwork,
  type UnipileRow
} from "./unipile";

/** An account's network in the inbox */
export const UNIPILE_INBOX_NETWORK = (n: UnipileNetwork) => `unipile_${n}`;

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const id = (v: unknown): string | null => {
  const s = str(v);
  return s && UNIPILE_ID.test(s) ? s : null;
};
const name = (v: unknown) => str(v, 100)?.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ") || null;
const httpsUrl = (v: unknown): string | null => {
  const s = str(v, 500);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
};
/** An ISO time from Unipile's (ISO, or seconds or milliseconds), else now */
function when(v: unknown): string {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
}
const body = (v: unknown) => (typeof v === "string" ? v.slice(0, UNIPILE.maxText) : "");

/** A message_received webhook of this account as an inbox message; null:
 *  not one (another event, the account's own message, no ids). */
export function messageOfWebhook(row: Pick<UnipileRow, "network" | "account_key" | "provider_user_id">, b: any): InboxMessage | null {
  if (!b || b.event !== "message_received") return null;
  const sender = b.sender && typeof b.sender === "object" ? b.sender : {};
  const from = id(sender.attendee_provider_id);
  const self = id(b.account_info?.user_id) || row.provider_user_id;
  if (b.is_sender === true || b.is_sender === 1 || !from || (self && from === self)) return null;
  const external = id(b.message_id);
  const chat = id(b.chat_id);
  if (!external || !chat) return null;
  const files = Array.isArray(b.attachments) ? b.attachments.length : 0;
  const text = body(b.message);
  return {
    network: UNIPILE_INBOX_NETWORK(row.network),
    accountKey: row.account_key,
    kind: "dm",
    externalId: external,
    threadRef: chat,
    parentRef: null,
    postRef: null,
    authorId: from,
    authorName: name(sender.attendee_name),
    authorHandle: null,
    body: text || (files ? `[${files} attachment${files === 1 ? "" : "s"}]` : ""),
    url: httpsUrl(sender.attendee_profile_url),
    receivedAt: when(b.timestamp),
    meta: { via: "unipile", ...(files ? { attachments: files } : {}), ...(b.is_group ? { group: true } : {}) }
  };
}

/** One comment of a post (LinkedIn's or Instagram's shape) as an inbox
 *  message; null: the account's own, or no ids. */
export function messageOfComment(row: Pick<UnipileRow, "network" | "account_key" | "provider_user_id">, postRef: string, postUrl: string | null, c: any): InboxMessage | null {
  if (!c || typeof c !== "object") return null;
  const external = id(c.id) || id(c.provider_id);
  if (!external) return null;
  const a = c.author_details && typeof c.author_details === "object" ? c.author_details : c.author && typeof c.author === "object" ? c.author : {};
  const authorId = id(a.id) || id(a.provider_id);
  if (!authorId || (row.provider_user_id && authorId === row.provider_user_id)) return null;
  return {
    network: UNIPILE_INBOX_NETWORK(row.network),
    accountKey: row.account_key,
    kind: "comment",
    externalId: external,
    threadRef: id(c.thread_id) || external,
    parentRef: id(c.parent_comment_id),
    postRef: postRef,
    authorId,
    authorName: name(typeof c.author === "string" ? c.author : a.name || a.public_identifier),
    authorHandle: name(a.public_identifier),
    body: body(c.text),
    url: postUrl,
    receivedAt: when(c.date ?? c.created_at),
    meta: { via: "unipile", ...(id(a.messaging_id) ? { messaging_id: id(a.messaging_id) } : {}) }
  };
}

/** The newest posts' comments of the company's accounts on this network
 *  (LinkedIn, Instagram), for accounts not read within UNIPILE.pollEveryMs. */
export async function pollUnipileComments(env: Env, companyId: string, network: UnipileNetwork, now = Date.now()): Promise<InboxMessage[]> {
  if (!unipileConfigured(env) || (network !== "linkedin" && network !== "instagram")) return [];
  // A company that holds customer data: not through Unipile without a DPA (subprocessors.ts)
  if (await requireDpa(env.DB, companyId, "unipile")) return [];
  const out: InboxMessage[] = [];
  for (const row of await unipileAccounts(env.DB, companyId)) {
    if (row.network !== network || row.status !== "connected" || !row.unipile_id || !row.provider_user_id) continue;
    if (row.polled_at && Date.parse(row.polled_at) > now - UNIPILE.pollEveryMs) continue;
    // This account's own switch (the company's: pollUnipileInboxes)
    const state = await inboxState(env.DB, companyId, row.account_key).catch(() => null);
    if (!inboxReads(inboxRowOf(row), state?.enabled, true)) continue;
    // One reader at a time: the time moves only from what was read
    const claimed = await env.DB.prepare(`UPDATE unipile_account SET polled_at = ? WHERE account_key = ? AND COALESCE(polled_at, '') = ? RETURNING account_key`)
      .bind(new Date(now).toISOString(), row.account_key, row.polled_at || "")
      .first();
    if (!claimed) continue;
    // One poll of the inbox's (SOCIAL_READS_PER_DAY, as its own cron counts), then each request of ours
    if (!(await reserveDailyLimit(env.DB, `social_inbox_read:${companyId}:${UNIPILE_INBOX_NETWORK(network)}:${row.account_key}`, SOCIAL_READS_PER_DAY[UNIPILE_INBOX_NETWORK(network)] ?? 12))) continue;
    if (!(await reserveDailyLimit(env.DB, `unipile_reads:${row.account_key}`, UNIPILE_ACCOUNT_DAY.reads))) continue;
    const posts = await unipileApi(env, "GET", `/users/${encodeURIComponent(row.provider_user_id)}/posts`, undefined, { account_id: row.unipile_id, limit: String(UNIPILE.postsPerPoll) });
    if (posts.status !== 200 || !Array.isArray(posts.json?.items)) continue;
    for (const p of posts.json.items.slice(0, UNIPILE.postsPerPoll)) {
      const ref = id(p?.social_id) || id(p?.provider_id) || id(p?.id);
      if (!ref) continue;
      if (!(await reserveDailyLimit(env.DB, `unipile_reads:${row.account_key}`, UNIPILE_ACCOUNT_DAY.reads))) break;
      const r = await unipileApi(env, "GET", `/posts/${encodeURIComponent(ref)}/comments`, undefined, { account_id: row.unipile_id, limit: "20", ...(network === "linkedin" ? { sort_by: "MOST_RECENT" } : {}) });
      if (r.status !== 200 || !Array.isArray(r.json?.items)) continue;
      const url = httpsUrl(p?.share_url);
      for (const c of r.json.items) {
        const m = messageOfComment(row, ref, url, c);
        if (m) out.push(m);
      }
    }
  }
  return out;
}

/** The 15-minute cron (worker.ts): comments on the own posts of every
 *  company's LinkedIn and Instagram accounts through Unipile whose turn
 *  came, into the inbox (companies with the inbox on). How many were new. */
export async function pollUnipileInboxes(env: Env, now = Date.now()): Promise<number> {
  if (!unipileConfigured(env)) return 0;
  let rows: { company_id: string }[] = [];
  try {
    rows =
      (
        await env.DB.prepare(
          `SELECT DISTINCT company_id FROM unipile_account WHERE status = 'connected' AND network IN ('linkedin', 'instagram') AND provider_user_id IS NOT NULL AND (polled_at IS NULL OR polled_at <= ?) LIMIT 50`
        )
          .bind(new Date(now - UNIPILE.pollEveryMs).toISOString())
          .all<{ company_id: string }>()
      ).results || [];
  } catch {
    return 0;
  }
  let added = 0;
  for (const { company_id } of rows) {
    if (!(await companyInboxOn(env.DB, company_id).catch(() => true))) continue;
    const msgs = [...(await pollUnipileComments(env, company_id, "linkedin", now)), ...(await pollUnipileComments(env, company_id, "instagram", now))];
    if (msgs.length) added += await ingestSocialMessages(env, company_id, msgs);
  }
  return added;
}

/** An account through Unipile in the inbox's AccountRow shape (no tokens:
 *  Unipile's API key is ours). owner_kind founder: only the company's
 *  owner or an admin connects one, never a colleague's personal account. */
export function inboxRowOf(row: UnipileRow): AccountRow {
  return {
    company_id: row.company_id,
    network: UNIPILE_INBOX_NETWORK(row.network),
    account_id: row.unipile_id,
    account_key: row.account_key,
    handle: row.handle,
    name: null,
    token_enc: "",
    refresh_enc: null,
    expires_at: null,
    refresh_expires_at: null,
    pds: null,
    connected_at: row.connected_at || row.created_at,
    updated_at: row.updated_at,
    last_error: row.status === "reconnect" ? "reconnect" : null,
    owner_kind: "founder",
    label: null,
    owner_email: null,
    invite_id: null
  } as unknown as AccountRow;
}

/** The company's live accounts through Unipile on this network, for the inbox ([] when it isn't set up) */
export async function unipileInboxAccounts(env: Env, companyId: string, network: UnipileNetwork): Promise<AccountRow[]> {
  if (!unipileConfigured(env)) return [];
  return (await unipileAccounts(env.DB, companyId)).filter((r) => r.network === network && r.unipile_id).map(inboxRowOf);
}

/** Our send's result as the inbox wants it: a url, or InboxError (our words) */
const done = (s: Sent): { url?: string } => {
  // close: nothing to retry (the account gone here, the text too long)
  if ("error" in s) throw new InboxError(s.error, { close: /^(No such account|Too long|Nothing to send|Who to write to|The post)/.test(s.error) });
  return s.url ? { url: s.url } : {};
};

/** The provider of one network's accounts through Unipile */
export function unipileProvider(network: UnipileNetwork): InboxProvider {
  const comments = network === "linkedin" || network === "instagram";
  return {
    network: UNIPILE_INBOX_NETWORK(network),
    label: `${UNIPILE_LABEL[network]} (Unipile)`,
    accounts: (env, companyId) => unipileInboxAccounts(env, companyId, network),
    reply: async (env, account, msg: SocialMessage, text) => {
      if (msg.kind === "dm") return done(await unipileSendDm(env, account.company_id, account.account_key, { chatId: msg.thread_ref }, text));
      if (!msg.post_ref) throw new InboxError("The post it is on isn't known: answer on the network itself.");
      // Under the comment: a reply to it (LinkedIn threads one level)
      return done(await unipileComment(env, account.company_id, account.account_key, msg.post_ref, text, msg.parent_ref || msg.external_id));
    },
    dm: async (env, account, msg: SocialMessage, text) => {
      if (msg.kind === "dm") return done(await unipileSendDm(env, account.company_id, account.account_key, { chatId: msg.thread_ref }, text));
      let messaging: unknown = null;
      try {
        messaging = JSON.parse(msg.meta || "{}")?.messaging_id;
      } catch {}
      return done(await unipileSendDm(env, account.company_id, account.account_key, { to: (typeof messaging === "string" ? messaging : null) || msg.author_id }, text));
    },
    canReply: (msg) => (msg.kind === "dm" || (comments && msg.post_ref) ? null : `${UNIPILE_LABEL[network]} through Unipile answers only DMs${comments ? " and comments on the account's own posts" : ""}.`),
    canDm: (msg) => (msg.kind === "dm" || comments ? null : `${UNIPILE_LABEL[network]} through Unipile answers only in the chat it came from.`)
  };
}

/** Every network's provider (inbox-all.ts registers them) */
export const unipileInboxProviders = (): InboxProvider[] => UNIPILE_NETWORKS.map(unipileProvider);
