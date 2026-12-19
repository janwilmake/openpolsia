// Threads' replies and mentions, asked for by the poll cron (inbox.ts), until
// Meta approved the app: Threads sends no webhook events to an app without
// Advanced Access, also not for its testers (found with a real reply, 19
// December 2026; Instagram and Pages do send them). Meta's review wants to
// see them in the inbox, so our own test companies (META_TEST_COMPANIES)
// read them. Once that is unset (every founder may connect), the webhook
// brings them in (social-meta-inbox.ts) and this reads nothing.
//
// - The account's latest posts (a week, at most POSTS): each one's
//   /conversation (replies at every depth), and the account's /mentions.
//   Every read gives the same messages again: the core keeps each external
//   id once, the same id the webhook would give.
// - Outside text is read as the webhook's: ids, handles, links checked
//   (threadsMessage). Never logged: a failed read logs its status.
import type { Env } from "../../platform/types";
import { InboxError } from "./inbox-providers";
import type { InboxMessage } from "./inbox";
import { metaId } from "./inbox-meta";
import { threadsMessage } from "./social-meta-inbox";
import { ID, THREADS_API, get, hasMetaScope, markReconnect, metaAccessToken, metaInboxOn, reconnectLine, tokenDead } from "./social-meta";
import { connectOpen, type AccountRow } from "./social";

/** Posts looked at per read, and how old they may be */
const POSTS = 8;
const POST_AGE_MS = 7 * 86400_000;
const PER_POST = 50;
const FIELDS = "id,text,username,permalink,timestamp,root_post,replied_to";
/** One account's reads together: no new one starts after this */
const READ_MS = 45_000;

/** Whether the cron reads Threads at all: until the approval only */
export const threadsPolls = (env: Env) => metaInboxOn(env) && env.META_TEST_COMPANIES !== undefined;

export async function pollThreads(env: Env, row: AccountRow): Promise<InboxMessage[]> {
  if (!threadsPolls(env) || !connectOpen(env, "threads", row.company_id) || !ID.test(row.account_id)) return [];
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") throw new InboxError(token.error);
  const started = Date.now();
  // first: the account's own posts. The others may be refused for a reason of
  // their own (a 401 that isn't 190): the connection stays, what was read counts
  const read = async (path: string, fields: string, limit: number, first = false): Promise<any[]> => {
    if (Date.now() - started > READ_MS) return [];
    const r = await get(`${THREADS_API.graph}/${path}`, { fields, limit: String(limit), access_token: token });
    if (first ? tokenDead(r) : r.json?.error?.code === 190) {
      await markReconnect(env.DB, row);
      throw new InboxError(reconnectLine("threads"));
    }
    if (r.status !== 200 || !Array.isArray(r.json?.data)) {
      console.log("threads read failed", path.split("/").pop(), r.status, Number(r.json?.error?.code) || 0);
      return [];
    }
    return r.json.data.slice(0, limit);
  };
  const now = Date.now();
  const out = new Map<string, InboxMessage>();
  const own = row.handle?.toLowerCase();
  const add = (kind: "comment" | "mention", v: unknown) => {
    const m = threadsMessage(kind, v, now);
    if (!m || (own && m.authorHandle?.toLowerCase() === own) || out.has(m.externalId)) return;
    out.set(m.externalId, { network: "threads", accountKey: row.account_key, ...m });
  };
  // Read before the posts: a slow Threads doesn't leave them out each time
  const mentions = hasMetaScope(row, "threads_manage_mentions") ? await read(`${row.account_id}/mentions`, FIELDS, PER_POST) : [];
  if (hasMetaScope(row, "threads_read_replies")) {
    const posts = (await read(`${row.account_id}/threads`, "id,timestamp", POSTS, true))
      .filter((p) => !(now - Date.parse(String(p?.timestamp || "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) > POST_AGE_MS))
      .map((p) => metaId(p?.id))
      .filter(Boolean);
    for (const id of posts) for (const v of await read(`${id}/conversation`, `${FIELDS},is_reply_owned_by_me`, PER_POST)) {
      // Our own answers, also after the account changed its handle
      if (v?.is_reply_owned_by_me !== true) add("comment", v?.root_post ? v : { ...v, root_post: { id } });
    }
  }
  for (const v of mentions) add("mention", v); // after the replies: one that is both stays a reply
  // Oldest first, as a webhook would bring them
  return [...out.values()].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt)).slice(-200);
}
