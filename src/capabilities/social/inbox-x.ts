// X in the social inbox (inbox.ts), with the account's own OAuth token
// (social.ts accessToken: refreshed when it ran out).
//
// - What came in: GET /2/users/:id/mentions after the cursor (since_id; the
//   first poll: the last day), hourly, so each mention is read once. X bills
//   each, and the company pays it from the credit it has, up to a month's
//   most (x-costs.ts xInboxRoom; then the account's note says so): at most 20
//   a page, SOCIAL_READS_PER_DAY polls (inbox-caps.ts), and every post read
//   takes a place of the platform's x_read cap.
// - Answering: X lets an app reply only to a post that mentions the account
//   on purpose or quotes it (not the @names a reply carries in front by
//   itself): canReply says so otherwise. A reply is a post in reply
//   (social-x.ts xReplyPost), paid by the company (inbox.ts
//   sendSocialReply): the platform's x_post cap and SOCIAL_REPLIES_PER_DAY.
// - DMs: X Chat, in inbox-x-dm.ts, only once its keys are set. The cursor is
//   then JSON {n: the newest mention, and XDmCursor's}; before, the plain id.
import { capDay, releaseDailyAmount, reserveDailyAmount, DAILY_CAPS } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { InboxError, type InboxProvider } from "./inbox-providers";
import { readXDms, sendXDm, xDmCursor, X_DM_WAITS, type XDmCursor } from "./inbox-x-dm";
import { xchatConfig } from "./xchat-config";
import { inboxState, metaOf, setInboxNote, type InboxMessage, type SocialMessage } from "./inbox";
import { X_API, X_HANDLE, accessToken, call, markReconnect, type AccountRow } from "./social";
import { xReplyPost } from "./social-x";
import { X_INBOX_MONTH_FULL, X_INBOX_NO_MONEY, bookPostReads, xInboxRoom } from "./x-costs";
import { X_POST_READ_MICROS } from "./x-price";
import { mentionsOnPurpose } from "./x-read";

export const X_PER_POLL = 20;
export const X_REPLY_RULE = "X lets apps reply only to posts that mention this account on purpose or quote it: answer this one in the X app.";
const ID = /^\d{1,25}$/;
/** The note that reading stopped for money: gone once it is read again */
const xUnpaid = (note: string | null | undefined) => note === X_INBOX_NO_MONEY || note === X_INBOX_MONTH_FULL;

export const X_SKIPPED_NOTE = "More X mentions came within the hour than a read takes (60): the oldest of them weren't read (X gives them newest first). Look in the X app for those.";
/** Pages a poll reads at most (each X_PER_POLL posts). X pages only from
 *  the newest back: a burst past them (60 mentions within the hour) has its
 *  oldest skipped, to keep reads billed and capped */
export const X_PAGES = 3;
const mentionsUrl = (id: string, since: string | null, now: number, size: number, page?: string) => {
  const q = new URLSearchParams({
    max_results: String(size),
    "tweet.fields": "author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets",
    expansions: "author_id,referenced_tweets.id",
    "user.fields": "username,name"
  });
  if (since && ID.test(since)) q.set("since_id", since);
  else q.set("start_time", new Date(now - 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
  if (page) q.set("pagination_token", page);
  return `${X_API.tweets.replace(/\/tweets$/, "")}/users/${encodeURIComponent(id)}/mentions?${q}`;
};

async function readMentions(env: Env, row: AccountRow, since: string | null, size: number, page?: string, retried = false): Promise<any | null> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") {
    await setInboxNote(env, row, token.error);
    return null;
  }
  const r = await call(mentionsUrl(row.account_id, since, Date.now(), size, page), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (r.status === 401 && !retried) return readMentions(env, row, since, size, page, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return null;
  }
  if (r.status !== 200) {
    console.log("x mentions failed", r.status);
    return null;
  }
  return r.json;
}

/** The stored cursor: a plain mention id, or with DMs the JSON of both */
export function xCursor(stored: string | null): { n: string | null; dm: XDmCursor | null } {
  if (!stored || stored[0] !== "{") return { n: stored, dm: null };
  try {
    const c = JSON.parse(stored);
    return { n: typeof c?.n === "string" && ID.test(c.n) ? c.n : null, dm: xDmCursor(c) };
  } catch {
    return { n: null, dm: null };
  }
}

export const xInbox: InboxProvider = {
  network: "x",
  pollEveryMs: 60 * 60_000,
  async poll(env, row, stored) {
    if (!ID.test(row.account_id)) return { messages: [], cursor: stored };
    const { n: since, dm: dmSince } = xCursor(stored);
    // Each post read is billed: the platform's day takes the most a page reads, the rest given back
    const day = capDay();
    const data: any[] = [];
    const users = new Map<string, any>();
    const tweets = new Map<string, any>();
    let newest: string | null = null;
    let page: string | undefined;
    let capped = false;
    let unpaid: string | null = null;
    // Newest first, page after page back to the cursor (a first poll: one page)
    for (let n = 0; n < (since ? X_PAGES : 1); n++) {
      // What the company can pay for (5: X's smallest page)
      const room = await xInboxRoom(env, row.company_id, X_POST_READ_MICROS, [X_PER_POLL, 10, 5]);
      unpaid = room.note ?? null;
      if (!room.size || !(await reserveDailyAmount(env.DB, "x_read", room.size, DAILY_CAPS.x_read, day))) {
        capped = true;
        await room.done(0);
        break;
      }
      const j = await readMentions(env, row, since, room.size, page);
      const got: any[] = Array.isArray(j?.data) ? j.data : [];
      await releaseDailyAmount(env.DB, "x_read", room.size - Math.min(got.length, room.size), day);
      await room.done(got.length);
      await bookPostReads(env, row.company_id, row.account_id, got.map((t) => String(t?.id || "")).filter((id) => ID.test(id)), "a mention read for the inbox");
      if (!j) break;
      if (n === 0 && ID.test(String(j.meta?.newest_id || ""))) newest = String(j.meta.newest_id);
      data.push(...got);
      for (const u of Array.isArray(j.includes?.users) ? j.includes.users : []) users.set(String(u?.id), u);
      for (const t of Array.isArray(j.includes?.tweets) ? j.includes.tweets : []) tweets.set(String(t?.id), t);
      page = typeof j.meta?.next_token === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(j.meta.next_token) ? j.meta.next_token : undefined;
      if (!page) break;
    }
    // Stopped before the cursor (the pages or the day's reads ran out): X
    // pages only back from the newest, so the older ones of this burst are
    // skipped, and the note says so
    const skipped = since && (page || (capped && data.length)) ? X_SKIPPED_NOTE : null;
    const chat = xchatConfig(env);
    if (!chat && (newest || unpaid)) await setInboxNote(env, row, unpaid ?? skipped);
    else if (!chat && xUnpaid((await inboxState(env.DB, row.company_id, row.account_key))?.note)) await setInboxNote(env, row, null);
    const out: InboxMessage[] = [];
    // Newest first: read oldest first
    for (const t of [...data].reverse()) {
      const id = String(t?.id || "");
      const author = String(t?.author_id || "");
      if (!ID.test(id) || !ID.test(author) || author === row.account_id || typeof t.text !== "string") continue;
      const refs: any[] = Array.isArray(t.referenced_tweets) ? t.referenced_tweets : [];
      const repliedTo = refs.find((r) => r?.type === "replied_to" && ID.test(String(r.id)));
      const quoted = refs.find((r) => r?.type === "quoted" && ID.test(String(r.id)));
      const quotesUs = !!quoted && String(tweets.get(String(quoted.id))?.author_id || "") === row.account_id;
      const parentOurs = !!repliedTo && String(tweets.get(String(repliedTo.id))?.author_id || t.in_reply_to_user_id || "") === row.account_id;
      const u = users.get(author);
      const handle = typeof u?.username === "string" && X_HANDLE.test(u.username) ? u.username : null;
      out.push({
        network: "x",
        accountKey: row.account_key,
        kind: repliedTo ? "comment" : "mention",
        externalId: id,
        threadRef: ID.test(String(t.conversation_id || "")) ? String(t.conversation_id) : id,
        parentRef: repliedTo ? String(repliedTo.id) : null,
        postRef: parentOurs ? String(repliedTo.id) : quotesUs ? String(quoted.id) : null,
        authorId: author,
        authorName: typeof u?.name === "string" ? u.name : null,
        authorHandle: handle,
        body: t.text,
        url: `https://x.com/${handle || "i"}/status/${id}`,
        receivedAt: String(t.created_at || new Date().toISOString()),
        meta: { mentioned: mentionsOnPurpose(t.text, row.handle, !!repliedTo), quoted: quotesUs }
      });
    }
    // The place read up to: X's newest, also when every post read was left out (never read again)
    const mentions = newest || since;
    if (!chat) return { messages: out, cursor: dmSince ? JSON.stringify({ n: mentions, ...dmSince }) : mentions };
    // DMs: their trouble never loses the mentions read above
    let dms: Awaited<ReturnType<typeof readXDms>> | null = null;
    try {
      dms = await readXDms(env, row, chat, dmSince);
      // As many whole notes as fit (setInboxNote cuts at 300)
      await setInboxNote(env, row, [...new Set([...(unpaid ? [unpaid] : []), ...dms.notes, ...(skipped ? [skipped] : [])])].reduce((a, n) => (!a ? n : a.length + n.length < 300 ? `${a} ${n}` : a), "") || null);
    } catch (e) {
      // The connection's own trouble is said by the account (reconnect) already
      console.log("x dms failed", e instanceof InboxError ? "connection" : String((e as Error)?.name || "error").slice(0, 60));
      if (!(e instanceof InboxError)) await setInboxNote(env, row, X_DM_WAITS);
    }
    const cursor = dms?.cursor ?? dmSince;
    return { messages: [...out, ...(dms?.messages ?? [])], cursor: cursor ? JSON.stringify({ n: mentions, ...cursor }) : mentions, ...(dms?.done ? { done: dms.done } : {}) };
  },
  canReply(msg: SocialMessage) {
    const m = metaOf(msg);
    return m.mentioned === true || m.quoted === true ? null : X_REPLY_RULE;
  },
  async dm(env, row, msg, text) {
    return sendXDm(env, row, msg, text);
  },
  async reply(env, row, msg, text) {
    if (msg.kind === "dm") return sendXDm(env, row, msg, text);
    if (!ID.test(msg.external_id)) throw new InboxError("X: the post this answers isn't known.");
    const p = await xReplyPost(env, row, text, msg.external_id);
    if ("error" in p) throw new InboxError(p.error);
    return { url: p.url };
  }
};
