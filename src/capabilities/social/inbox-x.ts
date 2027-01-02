// X in the social inbox (inbox.ts), with the account's own OAuth token
// (social.ts accessToken: refreshed when it ran out).
//
// - What came in: GET /2/users/:id/mentions after the cursor (since_id; the
//   first poll: the last day), hourly, so each mention is read once. X bills
//   each, and the company pays it from the credit it has, up to a month's
//   most (x-costs.ts xInboxRoom; then the account's note says so): at most 20
//   a page, SOCIAL_READS_PER_DAY polls (inbox-caps.ts), and every post read
//   takes a place of the platform's x_read cap.
// - Who wrote them (mentions and DMs): nameAuthors, once per poll. X bills
//   $0.010 a name, which the company pays: only people it doesn't know yet
//   (x-known.ts) are asked, as far as the credit and the month's most go. The
//   messages come in either way.
// - Answering: X lets an app reply only to a post that mentions the account
//   on purpose or quotes it (not the @names a reply carries in front by
//   itself): canReply says so otherwise. A reply is a post in reply
//   (social-x.ts xReplyPost), paid by the company (inbox.ts
//   sendSocialReply): the platform's x_post cap and SOCIAL_REPLIES_PER_DAY.
// - DMs: X Chat, in inbox-x-dm.ts, only once its keys are set. The cursor is
//   then JSON {n: the newest mention, and XDmCursor's}; before, the plain id.
import { capDay, releaseDailyAmount, reserveDailyAmount, DAILY_CAPS } from "../../platform/caps";
import { companyDo } from "../../platform/company-region";
import type { Env } from "../../platform/types";
import { InboxError, type InboxProvider } from "./inbox-providers";
import { readXDms, sendXDm, xDmCursor, xIdAt, X_DM_WAITS, type XDmCursor } from "./inbox-x-dm";
import { xchatConfig } from "./xchat-config";
import { inboxState, metaOf, setInboxNote, type InboxMessage, type SocialMessage } from "./inbox";
import { X_API, X_HANDLE, accessToken, call, markReconnect, type AccountRow } from "./social";
import { xReplyPost } from "./social-x";
import { usedIn } from "./personal";
import { X_INBOX_MONTH_FULL, X_INBOX_NO_MONEY, X_INBOX_NO_NAMES, bookPostReads, xInboxRoom } from "./x-costs";
import { keptSince } from "./social-retention";
import type { XName } from "./x-known";
import { X_NAME_READ_MICROS, X_POST_READ_MICROS } from "./x-price";
import { mentionsOnPurpose, readXNames } from "./x-read";

export const X_PER_POLL = 20;
export const X_REPLY_RULE = "X lets apps reply only to posts that mention this account on purpose or quote it: answer this one in the X app.";
const ID = /^\d{1,25}$/;
/** The note that reading stopped for money: gone once it is read again */
const xUnpaid = (note: string | null | undefined) => !!note && [X_INBOX_NO_MONEY, X_INBOX_MONTH_FULL].some((n) => note.startsWith(n));

export const X_SKIPPED_NOTE = "More X mentions were waiting than we read of them (the newest 60): the older ones weren't read. Look in the X app for those.";
/** Pages a poll reads at most (each X_PER_POLL posts) */
export const X_PAGES = 3;
/** Of the mentions waiting at once (X gives the newest first) the newest
 *  this many are read, over as many polls as the credit needs; the older
 *  ones never, to keep the bill small, and the note says so */
export const X_BURST = X_PAGES * X_PER_POLL;
const mentionsUrl = (id: string, since: string | null, now: number, size: number, below?: string) => {
  const q = new URLSearchParams({
    max_results: String(size),
    // X bills each object an expansion adds, since 22 Nov 2026; as we read its
    // pages, the fields of a post cost nothing more (docs/social-apps/x.md).
    // So none is asked: whose post is answered or quoted is in the mention's
    // own fields, and who wrote it comes from nameAuthors.
    "tweet.fields": "author_id,created_at,conversation_id,in_reply_to_user_id,referenced_tweets,entities"
  });
  if (since && ID.test(since)) q.set("since_id", since);
  else q.set("start_time", new Date(now - 86400_000).toISOString().replace(/\.\d{3}Z$/, "Z"));
  if (below) q.set("until_id", below);
  return `${X_API.tweets.replace(/\/tweets$/, "")}/users/${encodeURIComponent(id)}/mentions?${q}`;
};

/** Whose post `id` is, by the link a quote carries in the quoting post's own
 *  entities ("https://x.com/<handle>/status/<id>"); null: no link names it */
function linkedHandle(t: any, id: string): string | null {
  for (const u of Array.isArray(t?.entities?.urls) ? t.entities.urls : []) {
    const m = /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i.exec(String(u?.expanded_url || ""));
    if (m && m[2] === id && m[1].toLowerCase() !== "i") return m[1];
  }
  return null;
}

const same = (a: unknown, b: string | null) => !!b && String(a ?? "").toLowerCase() === b.toLowerCase();
/** The account's name on X as this post mentions it, by the account's id (X
 *  may leave the id out: then the name we have); null: it doesn't say. The
 *  stored handle is the one of the last sign-in, older than a rename. */
function nameIn(t: any, row: AccountRow): string | null {
  const said: any[] = Array.isArray(t?.entities?.mentions) ? t.entities.mentions : [];
  const us = said.find((m) => String(m?.id ?? "") === row.account_id) ?? said.find((m) => !m?.id && same(m?.username, row.handle));
  return typeof us?.username === "string" && X_HANDLE.test(us.username) ? us.username : null;
}
/** Is the quoted post ours? "maybe": it can't be told without paying X for
 *  that post. name: ours on X now, null when no mention says it. */
function quotesUs(t: any, id: string, name: string | null, stored: string | null): "yes" | "maybe" | "no" {
  const whose = linkedHandle(t, id);
  if (!whose) return "maybe";
  if (same(whose, name ?? stored)) return "yes";
  // Our name before a rename (someone else may have it since), or our name now isn't known
  return !name || same(whose, stored) ? "maybe" : "no";
}

async function readMentions(env: Env, row: AccountRow, since: string | null, size: number, below?: string, retried = false): Promise<any | null> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") {
    await setInboxNote(env, row, token.error);
    return null;
  }
  const r = await call(mentionsUrl(row.account_id, since, Date.now(), size, below), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  if (r.status === 401 && !retried) return readMentions(env, row, since, size, below, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return null;
  }
  if (r.status !== 200) {
    console.log("x mentions failed", r.status);
    return r.status === 400 ? { refused: true } : null;
  }
  return r.json;
}

const postUrl = (id: string, handle?: string | null) => `https://x.com/${handle || "i"}/status/${id}`;
/** As many whole notes as fit (setInboxNote cuts at 300), the first first */
const fitNotes = (notes: (string | null | undefined)[]): string | null => [...new Set(notes.filter((s): s is string => !!s))].reduce((a, n) => (!a ? n : a.length + n.length < 300 ? `${a} ${n}` : a), "") || null;

/** The names of who wrote these messages, put on them (and in a mention's
 *  link): from what the company knows, else from X, the newest messages'
 *  first when not all can be paid. True: some weren't asked for the money. */
async function nameAuthors(env: Env, row: AccountRow, msgs: InboxMessage[]): Promise<boolean> {
  const newest = [...msgs].reverse().sort((a, b) => (a.receivedAt > b.receivedAt ? -1 : a.receivedAt < b.receivedAt ? 1 : 0));
  // (One too old to keep isn't stored, inbox.ts storeInboxMessages: no name is bought for it)
  const oldest = keptSince();
  const ids = [...new Set(newest.filter((m) => !m.authorHandle && Date.parse(m.receivedAt) >= Date.parse(oldest)).map((m) => m.authorId))].slice(0, 100);
  if (!ids.length) return false;
  // The company's own (x-known.ts; a person's own account: one of the companies it is shared with), tried twice (a deploy resets the object)
  const names = async (people: string[], bought?: { names: XName[]; accountKey: string }): Promise<XName[]> => {
    if (!env.COMPANY_DO) return [];
    const ask = () => (companyDo(env, usedIn(row)) as unknown as { socialXNames(ids: string[], bought?: { names: XName[]; accountKey: string }): Promise<XName[]> }).socialXNames(people, bought);
    return ask().catch(ask);
  };
  const failed = (what: string) => (e: unknown) => console.log(`x names not ${what}`, String((e as Error)?.name || "error").slice(0, 60));
  // Not known what is known: nothing is asked, so nobody is paid for twice
  const known = await names(ids).catch(failed("looked up"));
  if (!known) return false;
  const have = new Map(known.map((n) => [n.id, n]));
  const ask = ids.filter((id) => !have.has(id));
  let short = false;
  if (ask.length) {
    // All, or half as many until it can be paid
    const sizes: number[] = [];
    for (let n = ask.length; n >= 1; n = Math.floor(n / 2)) sizes.push(n);
    // The database's trouble here never loses the messages, paid for already: they come without a name
    const room = await xInboxRoom(env, row.company_id, X_NAME_READ_MICROS, sizes).catch(failed("paid"));
    short = !!room && room.size < ask.length;
    if (room?.size) {
      const got = await readXNames(env, row, row.company_id, ask.slice(0, room.size));
      for (const n of got.names) have.set(n.id, n);
      if (got.names.length) await names([], { names: got.names, accountKey: row.account_key }).catch(failed("kept"));
      await room.done(got.micros);
    }
  }
  for (const m of msgs) {
    const n = have.get(m.authorId);
    if (!n) continue;
    m.authorName = n.name;
    m.authorHandle = n.handle;
    if (m.url) m.url = postUrl(m.externalId, n.handle);
    m.meta = { ...m.meta, named: n.at };
  }
  return short;
}

/** A burst of mentions not read to its end (the credit, the month's or the
 *  day's most, or X stopped it): the next turns read on below `u`, the
 *  oldest read, at most `r` more; done, the place is `t`, its newest */
interface XRest {
  t: string;
  u: string;
  r: number;
}
/** The stored cursor: a plain mention id, or JSON of it (n) with the rest of
 *  a burst and the DMs' place */
export function xCursor(stored: string | null): { n: string | null; rest: XRest | null; dm: XDmCursor | null } {
  if (!stored || stored[0] !== "{") return { n: stored, rest: null, dm: null };
  try {
    const c = JSON.parse(stored);
    const id = (v: unknown): v is string => typeof v === "string" && ID.test(v);
    return { n: id(c?.n) ? c.n : null, rest: id(c?.n) && id(c.t) && id(c.u) && c.r > 0 ? { t: c.t, u: c.u, r: Number(c.r) } : null, dm: xDmCursor(c) };
  } catch {
    return { n: null, rest: null, dm: null };
  }
}

export const xInbox: InboxProvider = {
  network: "x",
  pollEveryMs: 60 * 60_000,
  async poll(env, row, stored) {
    if (!ID.test(row.account_id)) return { messages: [], cursor: stored };
    const { n: from, rest: left, dm: dmSince } = xCursor(stored);
    let since = from;
    let rest = left;
    let resumed = !!left;
    // Each post read is billed: the platform's day takes the most a page reads, the rest given back
    const day = capDay();
    const data: any[] = [];
    let unpaid: string | null = null;
    let skipped: string | null = null;
    // Newest first, page after page back to the cursor (a first poll: one page of the last day)
    for (let n = 0; n < (from ? X_PAGES : 1); n++) {
      const most = rest?.r ?? (from ? X_BURST : X_PER_POLL);
      // What the company can pay for (5: X's smallest page)
      const room = await xInboxRoom(env, row.company_id, X_POST_READ_MICROS, [X_PER_POLL, 10, 5].filter((s) => s <= Math.max(5, most)));
      unpaid = room.note ?? null;
      if (!room.size) break;
      if (!(await reserveDailyAmount(env.DB, "x_read", room.size, DAILY_CAPS.x_read, day))) {
        await room.done(0);
        break;
      }
      const j = await readMentions(env, row, since, room.size, rest?.u);
      const got: any[] = Array.isArray(j?.data) ? j.data : [];
      const ids = got.map((t) => String(t?.id || "")).filter((id) => ID.test(id));
      await releaseDailyAmount(env.DB, "x_read", room.size - Math.min(got.length, room.size), day);
      await room.done(await bookPostReads(env, row.company_id, row.account_id, ids, "a mention read for the inbox"));
      // X won't take this place, now or later: on from the burst's newest, or
      // from a day ago (never back over what was read), and the note says so
      if (j?.refused && since) {
        const dayAgo = xIdAt(Date.now() - 86400_000);
        if (rest || BigInt(dayAgo) > BigInt(since)) [since, rest, skipped] = [rest?.t ?? dayAgo, null, X_SKIPPED_NOTE];
      }
      if (!j || j.refused) break;
      data.push(...got);
      const top: string | null = rest?.t ?? (ID.test(String(j.meta?.newest_id || "")) ? String(j.meta.newest_id) : ids[0] ?? null);
      const more = !!j.meta?.next_token && !!ids.length;
      if (more && top && most > got.length) {
        since ??= xIdAt(Date.now() - 86400_000);
        rest = { t: top, u: ids[ids.length - 1], r: most - got.length };
        continue;
      }
      // Read to its end, or as far back as we go: X_BURST, and the note says so
      if (more && from) skipped = X_SKIPPED_NOTE;
      since = top ?? since;
      rest = null;
      // An earlier burst done: on with what came after it
      if (!resumed) break;
      resumed = false;
    }
    // (a person's own sign-in is never asked for their DMs)
    const chat = row.owner_kind === "user" ? null : xchatConfig(env);
    const out: InboxMessage[] = [];
    // The oldest first (an id's length, then its digits)
    const idOf = (t: any) => String(t?.id || "");
    data.sort((a, b) => idOf(a).length - idOf(b).length || (idOf(a) < idOf(b) ? -1 : 1));
    // Our name in the newest mention that has it, for those that don't
    const latest = data.reduce<string | null>((name, t) => nameIn(t, row) ?? name, null);
    for (const t of data) {
      const id = String(t?.id || "");
      const author = String(t?.author_id || "");
      if (!ID.test(id) || !ID.test(author) || author === row.account_id || typeof t.text !== "string") continue;
      const refs: any[] = Array.isArray(t.referenced_tweets) ? t.referenced_tweets : [];
      const repliedTo = refs.find((r) => r?.type === "replied_to" && ID.test(String(r.id)));
      const quoted = refs.find((r) => r?.type === "quoted" && ID.test(String(r.id)));
      const name = nameIn(t, row) ?? latest;
      const ours = quoted ? quotesUs(t, String(quoted.id), name, row.handle) : "no";
      const parentOurs = !!repliedTo && String(t.in_reply_to_user_id || "") === row.account_id;
      out.push({
        network: "x",
        accountKey: row.account_key,
        kind: repliedTo ? "comment" : "mention",
        externalId: id,
        threadRef: ID.test(String(t.conversation_id || "")) ? String(t.conversation_id) : id,
        parentRef: repliedTo ? String(repliedTo.id) : null,
        postRef: parentOurs ? String(repliedTo.id) : ours === "yes" ? String(quoted.id) : null,
        authorId: author,
        body: t.text,
        url: postUrl(id),
        receivedAt: String(t.created_at || new Date().toISOString()),
        // Maybe ours: an answer may be tried (X refuses it otherwise, and the charge is given back)
        meta: { mentioned: mentionsOnPurpose(t.text, name ?? row.handle, !!repliedTo), quoted: ours !== "no" }
      });
    }
    // The place read up to: X's newest, also when every post read was left out
    // (never read again), and the rest of a burst that isn't read to its end
    const place = (dm: XDmCursor | null) => (rest || dm ? JSON.stringify({ n: since, ...rest, ...dm }) : since);
    if (!chat) {
      const unnamed = await nameAuthors(env, row, out);
      const note = fitNotes([unpaid, skipped, unnamed && !unpaid ? X_INBOX_NO_NAMES : null]);
      if (data.length || note) await setInboxNote(env, row, note);
      else if (xUnpaid((await inboxState(env.DB, row.company_id, row.account_key))?.note)) await setInboxNote(env, row, null);
      return { messages: out, cursor: place(dmSince) };
    }
    // DMs: their trouble never loses the mentions read above
    let dms: Awaited<ReturnType<typeof readXDms>> | null = null;
    try {
      dms = await readXDms(env, row, chat, dmSince);
      out.push(...dms.messages);
      const unnamed = await nameAuthors(env, row, out);
      await setInboxNote(env, row, fitNotes([unpaid, ...dms.notes, skipped, unnamed && !unpaid ? X_INBOX_NO_NAMES : null]));
    } catch (e) {
      // The connection's own trouble is said by the account (reconnect) already
      console.log("x dms failed", e instanceof InboxError ? "connection" : String((e as Error)?.name || "error").slice(0, 60));
      if (!(e instanceof InboxError)) await setInboxNote(env, row, X_DM_WAITS);
      await nameAuthors(env, row, out);
    }
    const cursor = dms?.cursor ?? dmSince;
    return { messages: out, cursor: place(cursor), ...(dms?.done ? { done: dms.done } : {}) };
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
