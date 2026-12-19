// X DMs in the social inbox (inbox-x.ts polls and answers; this is the DM
// half): X Chat, docs.x.com/xchat, the only DM API from 1 January 2027.
//
// - On only with all four X_CHAT_* secrets (xchatConfig): the key of the X
//   account that owns our X app, and the app's numeric id. Then X's sign-in
//   also asks for dm.read and dm.write (social.ts xScopes; the X app must
//   have "Read and write and Direct message" first), and a connection made
//   before is read again once the founder connects X again (X_DM_RECONNECT).
// - 1:1 chats only (X gives connected apps no group chats), and only what
//   the founder's own account got: a colleague's account is never read
//   (inbox.ts READ_SQL) nor asked for DMs.
// - Reading: the chats whose latest message is newer than the cursor, then
//   each one's events back to it. Nothing is dropped without a word: what X
//   doesn't give now waits (X as a whole: the poll stops there; one chat: it
//   is kept in the cursor and tried again, XDmCursor.r), and what can't be
//   read at all is said in the account's note or as X_DM_CLOSED: a chat's key
//   opens with ours only if it was made after the founder allowed DMs (X's
//   apps make a new one with their next message).
// - Someone the founder doesn't follow writes a message request: those
//   aren't in the chat list until accepted, which is the founder's choice in
//   X (the account's note says so).
// - Answering: only on the founder's approval and only who wrote first
//   (inbox.ts). A chat whose key we can't open gets a new one with that
//   answer, once.
// - Costs: X lists a DM read at $0.010. Each event takes a place of the
//   platform's own x_dm_read cap (never x_read's: DMs can't stop everyone's
//   mentions), and a company reads X_DM_READS_PER_DAY a day. A send takes
//   x_post's place like any answer.
// - Never logged: text, names, ids or the kit's errors; only X's status.
import { DAILY_CAPS, capDay, releaseDailyAmount, reserveDailyAmount } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { InboxError } from "./inbox-providers";
import type { InboxMessage, SocialMessage } from "./inbox";
import { X_HANDLE, accessToken, call, hasScope, markReconnect, type AccountRow } from "./social";
import { xchatConfig, type XChatConfig } from "./xchat-config";
import type { XChatLookups, XChatSession } from "./xchat-kit";

export const X_CHAT_API = "https://api.x.com/2";
/** Chats read per poll at most (two requests or more each), the oldest news first */
export const X_DM_CHATS = 10;
/** Pages of the chat list a poll follows, newest first, and chats on one */
export const X_DM_LIST_PAGES = 4;
export const X_DM_LIST = 500;
/** Events on a chat's pages: few first (most chats have one new message; X bills each) */
export const X_DM_PAGES = [10, 50, 50];
/** A poll goes on with the next chat below this many messages: with a whole
 *  chat and the mentions it stays within what the inbox takes at once (200) */
export const X_DM_MESSAGES = 30;
/** DM events read per company and UTC day */
export const X_DM_READS_PER_DAY = 200;
/** How far back a poll starts at most, after a long stop */
export const X_DM_BACK_MS = 14 * 86400_000;
/** Chats kept to try again, and polls in a row each is tried (then once a day) */
export const X_DM_RETRY_CHATS = 4;
export const X_DM_TRIES = 5;

export const X_DM_RECONNECT = "X DMs aren't read yet: this X connection was made before DMs. The founder connects X again (connectSocial x) and allows them.";
export const X_DM_REQUESTS = "Someone sent this X account a message request: accept it in X to read and answer it here.";
export const X_DM_CAPPED = "X DMs: today's reads are used up; the rest comes tomorrow.";
export const X_DM_WAITS = "X isn't giving this account's DMs right now: they come at a later read. Urgent ones: look in the X app.";
export const X_DM_ONE_WAITS = "X isn't giving some of this account's DM chats: they are tried again. Look in the X app for those.";
export const X_DM_SKIPPED = "More X DMs came than one read takes: the oldest of them weren't read. Look in the X app for those.";
export const X_DM_CLOSED = "(An encrypted X message we can't open: this chat is older than the connection. Read it in X. Messages after their next one, or after an answer from here, can be read.)";
export const X_DM_OFF = "X DMs aren't available here right now: answer in the X app.";

const ID = /^\d{1,19}$/;
const PAIR = /^(\d{1,19})[-:](\d{1,19})$/;

export const xDmsAllowed = (row: Pick<AccountRow, "scopes">) => hasScope(row, "dm.read") && hasScope(row, "dm.write");

/** The other person of a 1:1 chat's id (A-B), or null when it isn't this account's */
export function xPeer(conversation: unknown, me: string): string | null {
  const m = PAIR.exec(String(conversation ?? ""));
  if (!m || m[1] === m[2]) return null;
  return m[1] === me ? m[2] : m[2] === me ? m[1] : null;
}

/** X doesn't answer now; all: whatever is asked (no answer, no credits, too
 *  many requests), else this chat or person only */
class Later extends Error {
  constructor(readonly all: boolean) {
    super();
  }
}
const laterOf = (status: number) => new Later(status === 0 || status === 402 || status === 429);

async function xcall(env: Env, row: AccountRow, path: string, body?: unknown, retried = false): Promise<{ status: number; json: any }> {
  const token = await accessToken(env, row, retried);
  if (typeof token !== "string") throw new InboxError(token.error);
  const r = await call(`${X_CHAT_API}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  if (r.status === 401 && !retried) return xcall(env, row, path, body, true);
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    throw new InboxError("X refused the connection: the founder connects X again (connectSocial).");
  }
  return r;
}

function lookups(env: Env, row: AccountRow): XChatLookups {
  const get = async (path: string): Promise<unknown[]> => {
    const r = await xcall(env, row, path);
    if (r.status === 404) return [];
    // Without the keys a message only looks unreadable, and a chat as if it had none: not now, rather than wrong
    if (r.status !== 200) {
      console.log("x chat keys failed", r.status);
      throw laterOf(r.status);
    }
    return Array.isArray(r.json?.data) ? r.json.data : [];
  };
  return {
    publicKeys: async (id) => (ID.test(id) ? get(`/users/${id}/public_keys`) : []),
    conversationKeys: async (id) => (PAIR.test(id) ? get(`/chat/conversations/${id.replace(":", "-")}/keys`) : [])
  };
}

async function session(env: Env, row: AccountRow, cfg: XChatConfig): Promise<XChatSession> {
  const { XChatSession } = await import("./xchat-kit");
  return new XChatSession(cfg, row.account_id, lookups(env, row));
}

// ---------- Reading ----------

/** X's ids are in order of time: the first one of a moment, and an id's moment */
const X_EPOCH = 1288834974657n;
export const xIdAt = (ms: number) => String((BigInt(Math.max(ms, Number(X_EPOCH))) - X_EPOCH) << 22n);
export const xTimeOf = (id: string) => Number((BigInt(id) >> 22n) + X_EPOCH);
const newer = (a: string, b: string) => BigInt(a) > BigInt(b);

/** d: the newest message of the chats read; f: messages up to here were read
 *  in every chat (behind d while a poll left chats for the next), but for
 *  r: the chats X didn't give, each read up to its own place [chat, up to, polls tried] */
export interface XDmCursor {
  d: string;
  f: string;
  r?: XDmRetry[];
}
export type XDmRetry = [chat: string, after: string, tries: number];
export interface XDmPoll {
  messages: InboxMessage[];
  /** null: nothing was read yet (the next poll starts as a first one) */
  cursor: XDmCursor | null;
  note: string | null;
}
/** A stored DM cursor, or null when it isn't one */
export function xDmCursor(v: any): XDmCursor | null {
  const id = (x: unknown) => typeof x === "string" && ID.test(x);
  if (!id(v?.d) || !id(v?.f)) return null;
  const r = (Array.isArray(v.r) ? v.r : []).filter((x: any) => Array.isArray(x) && PAIR.test(String(x[0])) && id(x[1]) && Number.isInteger(x[2])).slice(0, X_DM_RETRY_CHATS);
  return { d: v.d, f: v.f, ...(r.length ? { r } : {}) };
}

interface Chat {
  id: string;
  peer: string;
  after: string;
  /** Its latest message, from the list; none: only kept to try again */
  newest?: string;
  tries: number;
}

export async function readXDms(env: Env, row: AccountRow, cfg: XChatConfig, since: XDmCursor | null, now = Date.now()): Promise<XDmPoll> {
  const me = row.account_id;
  // Not allowed yet: no place is kept, so the first read after is a first one
  if (!xDmsAllowed(row)) return { messages: [], cursor: null, note: X_DM_RECONNECT };
  const back = xIdAt(now - X_DM_BACK_MS);
  const atLeast = (id: string) => (newer(id, back) ? id : back);
  const day = xIdAt(now - 86400_000);
  const start = since ? { d: atLeast(since.d), f: atLeast(since.f) } : { d: day, f: day };
  let retry: XDmRetry[] = since?.r ?? [];
  const keep = (d: string, f: string): XDmCursor => ({ d, f, ...(retry.length ? { r: retry } : {}) });

  // The list, newest first
  const users = new Map<string, any>();
  const listed: any[] = [];
  let requests = false;
  let page: string | undefined;
  for (let n = 0; n < X_DM_LIST_PAGES; n++) {
    const q = new URLSearchParams({
      type: "direct",
      max_results: String(X_DM_LIST),
      start_time: new Date(xTimeOf(start.d)).toISOString(),
      "chat_conversation.fields": "id,newest_event_id,type",
      expansions: "participant_ids",
      "user.fields": "username,name",
      ...(page ? { pagination_token: page } : {})
    });
    const list = await xcall(env, row, `/chat/conversations?${q}`);
    if (list.status !== 200) {
      console.log("x chats failed", list.status, problem(list.json));
      return { messages: [], cursor: since ? keep(start.d, start.f) : null, note: problem(list.json) === "missing-scopes" ? X_DM_RECONNECT : X_DM_WAITS };
    }
    listed.push(...(Array.isArray(list.json?.data) ? list.json.data : []));
    for (const u of Array.isArray(list.json?.includes?.users) ? list.json.includes.users : []) users.set(String(u?.id), u);
    if (list.json?.meta?.has_message_requests === true) requests = true;
    page = token(list.json?.meta?.next_token);
    if (!page) break;
  }
  let skipped = !!page;

  // The ones to try again first (in a row, then once a day), then the news, the oldest first
  const kept = new Map(retry.map((x) => [x[0], x]));
  const news: Chat[] = [];
  for (const c of listed) {
    const id = String(c?.id ?? "").replace(":", "-");
    const peer = xPeer(id, me);
    const newest = String(c?.newest_event_id ?? "");
    if (!peer || !ID.test(newest) || !newer(newest, start.d) || kept.has(id) || news.some((x) => x.id === id)) continue;
    news.push({ id, peer, newest, after: start.f, tries: 0 });
  }
  news.sort((a, b) => (newer(a.newest!, b.newest!) ? 1 : -1));
  const again: Chat[] = retry.filter(([, , t]) => t < X_DM_TRIES || t % 24 === 0).map(([id, after, tries]) => ({ id, after, tries, peer: xPeer(id, me) || "" })).filter((c) => c.peer);
  retry = retry.map(([id, after, t]) => [id, atLeast(after), t + 1]);

  const out: InboxMessage[] = [];
  let done = start.d;
  let left = news.length > X_DM_CHATS;
  let stopped: string | null = null;
  const work = [...again, ...news.slice(0, X_DM_CHATS)];
  if (work.length) {
    const s = await session(env, row, cfg);
    try {
      for (const c of work) {
        const got = out.length >= X_DM_MESSAGES ? "full" : await readChat(env, row, s, c);
        if (got === "full" || got === "capped" || got === "stop") {
          stopped = got === "capped" ? X_DM_CAPPED : got === "stop" ? X_DM_WAITS : null;
          left = left || !!c.newest || news.length > 0;
          break;
        }
        if (got === "chat") {
          if (c.newest) {
            // No place left: the one tried longest goes (the note has said so since), else all wait for it
            if (retry.length >= X_DM_RETRY_CHATS) {
              const old = [...retry].sort((a, b) => b[2] - a[2])[0];
              if (old[2] <= X_DM_TRIES) {
                left = true;
                break;
              }
              retry = retry.filter((x) => x !== old);
            }
            retry.push([c.id, c.after, 1]);
            done = c.newest;
          }
          continue;
        }
        retry = retry.filter((x) => x[0] !== c.id);
        if (got.skipped) skipped = true;
        const u = users.get(c.peer);
        for (const m of got.messages) {
          out.push({
            network: "x",
            accountKey: row.account_key,
            kind: "dm",
            externalId: `dm:${m.id}`,
            threadRef: c.id,
            authorId: c.peer,
            authorName: typeof u?.name === "string" ? u.name : null,
            authorHandle: typeof u?.username === "string" && X_HANDLE.test(u.username) ? u.username : null,
            body: m.body,
            receivedAt: new Date(xTimeOf(m.id)).toISOString(),
            ...(m.closed ? { meta: { closed: true } } : {})
          });
        }
        if (c.newest) done = c.newest;
      }
    } finally {
      s.free();
    }
  }
  out.sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0));
  return { messages: out, cursor: keep(done, left ? start.f : done), note: stopped || (retry.length ? X_DM_ONE_WAITS : skipped ? X_DM_SKIPPED : requests ? X_DM_REQUESTS : null) };
}

const token = (v: unknown) => (typeof v === "string" && v && v.length <= 500 ? v : undefined);

/** A page of a chat's events, its places taken first and what wasn't given back */
async function eventsPage(env: Env, row: AccountRow, chat: string, size: number, page: string | undefined): Promise<{ status: number; json: any } | "capped"> {
  const day = capDay();
  const own = `x_dm_read:${row.company_id}`;
  if (!(await reserveDailyAmount(env.DB, own, size, X_DM_READS_PER_DAY, day))) return "capped";
  let used = 0;
  try {
    if (!(await reserveDailyAmount(env.DB, "x_dm_read", size, DAILY_CAPS.x_dm_read, day))) return "capped";
    let all = 0;
    try {
      // Only id and encoded_event come by themselves
      const q = new URLSearchParams({ max_results: String(size), "chat_message_event.fields": "id,encoded_event,sender_id,conversation_key_version,created_at", ...(page ? { pagination_token: page } : {}) });
      const r = await xcall(env, row, `/chat/conversations/${chat}/events?${q}`);
      used = all = r.status === 200 && Array.isArray(r.json?.data) ? Math.min(r.json.data.length, size) : 0;
      return r;
    } finally {
      await releaseDailyAmount(env.DB, "x_dm_read", size - all, day);
    }
  } finally {
    await releaseDailyAmount(env.DB, own, size - used, day);
  }
}

interface ReadChat {
  messages: { id: string; body: string; closed?: true }[];
  /** More came than the pages read: the oldest of it wasn't */
  skipped: boolean;
}
/** What the other person wrote in a chat after c.after. Nothing of it is
 *  taken on "capped" (today's reads ran out), "stop" (X doesn't answer at
 *  all now) and "chat" (X doesn't give this one) */
async function readChat(env: Env, row: AccountRow, s: XChatSession, c: Chat): Promise<ReadChat | "capped" | "stop" | "chat"> {
  const me = row.account_id;
  const rows: any[] = [];
  const keys: string[] = [];
  let skipped = false;
  try {
    // The people's keys before the events: those are billed
    await s.people([me, c.peer]);
    let page: string | undefined;
    for (const [n, size] of X_DM_PAGES.entries()) {
      const r = await eventsPage(env, row, c.id, size, page);
      if (r === "capped") return "capped";
      if (r.status !== 200) {
        console.log("x chat events failed", r.status, problem(r.json));
        if (r.status === 404) return { messages: [], skipped: false };
        throw laterOf(r.status);
      }
      const got: any[] = Array.isArray(r.json?.data) ? r.json.data : [];
      rows.push(...got);
      for (const k of Array.isArray(r.json?.meta?.conversation_key_events) ? r.json.meta.conversation_key_events : []) if (typeof k === "string") keys.push(k);
      page = token(r.json?.meta?.next_token);
      // A page may be empty with more after it
      if (!page || got.some((e) => ID.test(String(e?.id ?? "")) && !newer(String(e.id), c.after))) break;
      if (n === X_DM_PAGES.length - 1) skipped = true;
    }
  } catch (e) {
    if (e instanceof Later) return e.all ? "stop" : "chat";
    throw e;
  }
  // Newest first from X: the kit reads them oldest first, the keys before them
  const events = rows.filter((e) => ID.test(String(e?.id ?? "")) && typeof e?.encoded_event === "string").reverse();
  const fresh = events.filter((e) => newer(String(e.id), c.after));
  // Who sent it isn't said: nobody's, rather than left out
  if (fresh.some((e) => !ID.test(String(e.sender_id ?? "")))) {
    console.log("x chat events without a sender");
    return "chat";
  }
  const byEvent = new Map<string, any>(fresh.map((e) => [e.encoded_event, e]));
  let read: Awaited<ReturnType<XChatSession["read"]>>;
  try {
    read = await s.read([...new Set([...keys.reverse(), ...events.map((e) => e.encoded_event as string)])]);
  } catch (e) {
    if (e instanceof InboxError) throw e;
    if (e instanceof Later) return e.all ? "stop" : "chat";
    // The kit refused the whole chat: its line below, and the other chats go on
    console.log("x chat read failed", String((e as Error)?.name || "error").slice(0, 60));
    read = { messages: [], unread: events.map((e) => e.encoded_event as string) };
  }
  const theirs = (e: any) => !!e && String(e.sender_id) === c.peer;
  const messages: ReadChat["messages"] = [];
  const closed = read.unread.map((x) => byEvent.get(x)).filter((e) => theirs(e) && e.conversation_key_version);
  for (const m of read.messages) {
    const e = byEvent.get(m.encoded);
    if (!theirs(e)) continue;
    // Who and which chat the message itself says: as X says
    if (m.senderId !== c.peer || xPeer(m.conversationId, me) !== c.peer) {
      closed.push(e);
      continue;
    }
    if (m.kind !== "text") continue;
    const body = [m.text, m.attachments ? `(${m.attachments === 1 ? "An attachment" : `${m.attachments} attachments`}: open X to see)` : ""].filter(Boolean).join("\n");
    if (body) messages.push({ id: String(e.id), body });
  }
  // One line for a chat's messages that didn't open, on the newest of them
  const last = closed.reduce((m: any, e: any) => (!m || newer(String(e.id), String(m.id)) ? e : m), null);
  if (last) messages.push({ id: String(last.id), body: X_DM_CLOSED, closed: true });
  return { messages, skipped };
}

// ---------- Answering ----------

/** X's kind of refusal, from its type or its first error's */
function problem(json: any): string {
  return /\/problems\/([a-z-]{1,60})$/.exec(String(json?.type ?? json?.errors?.[0]?.type ?? ""))?.[1] || "";
}
const NOT_SENT: Record<string, string> = {
  "xchat-setup-required": "X Chat isn't set up on this X account: the founder opens Chat in the X app once and makes a PIN, then approves again.",
  "recipient-xchat-setup-required": "They haven't set up X Chat, so X takes no DM to them. Nothing was sent.",
  "message-request-not-supported": "X takes no DM to them from here until they accept a message request: write to them in the X app.",
  "credits-depleted": "X DMs are paused on our side. Nothing was sent: approve again later.",
  "recipient-not-messageable": "X takes no DM to them from this account (their settings, or a block). Nothing was sent."
};

/** X took it: a 2xx that isn't only errors */
const took = (r: { status: number; json: any }) => r.status >= 200 && r.status < 300 && !(Array.isArray(r.json?.errors) && r.json.errors.length && !r.json.data);

/** Send the approved text to who wrote msg, in their 1:1 chat. */
export async function sendXDm(env: Env, row: AccountRow, msg: SocialMessage, text: string): Promise<{ url?: string }> {
  const cfg = xchatConfig(env);
  if (!cfg) throw new InboxError(X_DM_OFF);
  if (!xDmsAllowed(row)) throw new InboxError(X_DM_RECONNECT);
  const me = row.account_id;
  const peer = msg.author_id;
  if (!ID.test(me) || !ID.test(peer) || peer === me || (msg.kind === "dm" && xPeer(msg.thread_ref, me) !== peer)) throw new InboxError("X: the chat this answers isn't known.", { close: true });
  // A mention's author who also sent a DM: their 1:1 chat (X's id has the lower id first)
  const chat = msg.kind === "dm" ? msg.thread_ref!.replace("-", ":") : newer(peer, me) ? `${me}:${peer}` : `${peer}:${me}`;
  let why = "";
  // Twice at most: X says when a key of the chat or of a person changed meanwhile
  for (let n = 0; n < 2; n++) {
    let s: XChatSession;
    try {
      s = await session(env, row, cfg);
    } catch (e) {
      console.log("x chat session failed", String((e as Error)?.name || "error").slice(0, 60));
      throw new InboxError(`${X_DM_OFF} Nothing was sent.`);
    }
    try {
      let sealed = why === "recipient-key-changed" ? null : await s.encrypt(chat, text);
      if (!sealed) {
        const key = await s.newKey(chat);
        const k = await xcall(env, row, `/chat/conversations/${key.conversationId}/keys`, key.body);
        if (!took(k)) {
          console.log("x chat key failed", k.status);
          throw new InboxError(
            NOT_SENT[problem(k.json)] ||
              (k.status === 403 ? "X takes no DM to them from this account now: they or this account haven't set up X Chat, or they don't take its messages. Nothing was sent." : `X didn't take the DM (${k.status || "no answer"}). Nothing was sent: approve again to retry.`)
          );
        }
        sealed = await s.encrypt(chat, text);
        if (!sealed) throw new InboxError("X didn't open this chat for us. Nothing was sent: answer in the X app.");
      }
      const r = await xcall(env, row, `/chat/conversations/${sealed.conversationId}/messages`, sealed.body);
      if (took(r)) return {};
      why = problem(r.json);
      console.log("x dm failed", r.status, why);
      if (why === "conversation-key-out-of-date" || why === "recipient-key-changed") continue;
      if (r.status < 400 || r.status >= 500) throw new InboxError("X didn't confirm the DM: it may have gone out. Check the chat in X first, then approve again.");
      throw new InboxError(NOT_SENT[why] || (r.status === 429 ? "X takes no more DMs from this account right now. Nothing was sent: approve again later." : `X didn't take the DM (${r.status}). Nothing was sent: approve again to retry.`));
    } catch (e) {
      if (e instanceof InboxError) throw e;
      if (!(e instanceof Later)) console.log("x dm failed", String((e as Error)?.name || "error").slice(0, 60));
      throw new InboxError("X didn't give what the encryption needs. Nothing was sent: approve again to retry, or answer in the X app.");
    } finally {
      s.free();
    }
  }
  throw new InboxError("The chat's keys changed while the DM was sent. Nothing was sent: approve again.");
}
