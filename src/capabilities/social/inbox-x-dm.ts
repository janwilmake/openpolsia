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
// - Reading: the chat list says which chats have news since the last poll;
//   each gets a row in social_x_chat (migration 0183) with its own place, and
//   the rows are read in turn, the one that waits longest first. A row goes
//   only when its messages are in the inbox (XDmPoll.done), so whatever X
//   doesn't give, or the day's reads don't cover, stays and comes later.
//   What can't be read at all is said: X_DM_LOST in the chat after two weeks,
//   X_DM_CLOSED for one we have no key to (a chat's key opens with ours only
//   if it was made after the founder allowed DMs; X's apps make a new one
//   with their next message), else the account's note.
// - Someone the founder doesn't follow writes a message request: those
//   aren't in the chat list until accepted, which is the founder's choice in
//   X (the account's note says so).
// - Answering: only on the founder's approval and only who wrote first
//   (inbox.ts). A chat whose key we can't open gets a new one with that
//   answer, once.
// - Costs: X lists a DM read at $0.010; the company pays it from the credit
//   it has, within the month's most it shares with mentions (x-costs.ts
//   xInboxRoom), and a send (inbox.ts). Each event takes a place of the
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
import { bookDmReads, xInboxRoom } from "./x-costs";
import { X_DM_READ_MICROS } from "./x-price";
import type { XChatLookups, XChatSession } from "./xchat-kit";

export const X_CHAT_API = "https://api.x.com/2";
/** Chats read per poll at most (two requests or more each) */
export const X_DM_CHATS = 10;
/** Pages of the chat list a poll follows, newest first, and chats on one (X advises 25 to 100) */
export const X_DM_LIST_PAGES = 10;
export const X_DM_LIST = 100;
/** Events on a chat's pages: few first (most chats have one new message; X
 *  bills each). More than these: the chat goes on from there at its next turn */
export const X_DM_PAGES = [10, 50, 50];
/** A poll goes on with the next chat below this many messages: with a whole
 *  chat and the mentions it stays within what the inbox takes at once (200) */
export const X_DM_MESSAGES = 30;
/** DM events read per company and UTC day */
export const X_DM_READS_PER_DAY = 200;
/** How far back a poll starts at most, after a long stop; also how long a
 *  chat X doesn't give is tried (at least X_DM_TRIES times) before we say so */
export const X_DM_BACK_MS = 14 * 86400_000;
export const X_DM_TRIES = 5;

export const X_DM_RECONNECT = "X DMs aren't read yet: this X connection was made before DMs. The founder connects X again (connectSocial x) and allows them.";
export const X_DM_REQUESTS = "Someone sent this X account a message request: accept it in X to read and answer it here.";
export const X_DM_CAPPED = "X DMs: today's reads are used up; the rest comes tomorrow.";
export const X_DM_WAITS = "X isn't giving this account's DMs right now: they come at a later read. Urgent ones: look in the X app.";
export const X_DM_ONE_WAITS = "X isn't giving some of this account's DM chats: they are tried again. Look in the X app for those.";
export const X_DM_SKIPPED = "Some older X DMs weren't read (a long stop, or very many chats at once). Look in the X app for those.";
export const X_DM_LOST = "(X messages we couldn't read: X didn't give us this chat for two weeks. Read them in X.)";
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

/** X doesn't answer now; all: whatever is asked, else this chat or person only */
class Later extends Error {
  constructor(readonly all: boolean) {
    super();
  }
}
/** Refusals about our app or the whole account, whichever chat was asked */
const WHOLE = new Set(["credits-depleted", "spend-cap-reached", "usage-capped", "too-many-requests", "client-forbidden", "missing-scopes", "chat-permissions-unavailable"]);
const laterOf = (status: number, json?: any) => new Later(status === 0 || status === 402 || status === 429 || WHOLE.has(problem(json)));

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
      // The founder's own keys: every chat needs them
      throw path === `/users/${row.account_id}/public_keys` ? new Later(true) : laterOf(r.status, r.json);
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

/** d: every chat with news up to here has its row in social_x_chat, or was read */
export interface XDmCursor {
  d: string;
}
export interface XDmPoll {
  messages: InboxMessage[];
  /** null: nothing was read yet (the next poll starts as a first one) */
  cursor: XDmCursor | null;
  /** The most important first */
  notes: string[];
  /** The places read up to: only once the inbox has the messages */
  done?: () => Promise<void>;
}
/** A stored DM cursor, or null when it isn't one */
export const xDmCursor = (v: any): XDmCursor | null => (typeof v?.d === "string" && ID.test(v.d) ? { d: v.d } : null);

/** A row of social_x_chat */
interface Chat {
  chat: string;
  name: string | null;
  handle: string | null;
  newest: string;
  read_to: string;
  page: string | null;
  top: string | null;
  since: number;
  tries: number;
}

export async function readXDms(env: Env, row: AccountRow, cfg: XChatConfig, since: XDmCursor | null, now = Date.now()): Promise<XDmPoll> {
  const me = row.account_id;
  // Not allowed yet: no place is kept, so the first read after is a first one
  if (!xDmsAllowed(row)) return { messages: [], cursor: null, notes: [X_DM_RECONNECT] };
  const back = xIdAt(now - X_DM_BACK_MS);
  const stopped = !!since && newer(back, since.d);
  const from = !since ? xIdAt(now - 86400_000) : stopped ? back : since.d;

  // The chats with news, newest first: each its row, or its row brought up to date
  const listed = new Map<string, { chat: string; newest: string; turn: number; name: string | null; handle: string | null }>();
  let requests = false;
  let page: string | undefined;
  // Only the first page's newest is the next start: what comes in while the later ones are read is newer
  let next: string | null = null;
  for (let n = 0; n < X_DM_LIST_PAGES; n++) {
    const q = new URLSearchParams({
      type: "direct",
      max_results: String(X_DM_LIST),
      start_time: new Date(xTimeOf(from)).toISOString(),
      "chat_conversation.fields": "id,newest_event_id,type",
      expansions: "participant_ids",
      "user.fields": "username,name",
      ...(page ? { pagination_token: page } : {})
    });
    const list = await xcall(env, row, `/chat/conversations?${q}`);
    if (list.status !== 200) {
      console.log("x chats failed", list.status, problem(list.json));
      return { messages: [], cursor: since, notes: [problem(list.json) === "missing-scopes" ? X_DM_RECONNECT : X_DM_WAITS] };
    }
    const users = new Map<string, any>((Array.isArray(list.json?.includes?.users) ? list.json.includes.users : []).map((u: any) => [String(u?.id), u]));
    const got: any[] = (Array.isArray(list.json?.data) ? list.json.data : []).filter((c: any) => ID.test(String(c?.newest_event_id ?? "")));
    if (next === null && got.length) next = got.map((c) => String(c.newest_event_id)).reduce((a, b) => (newer(a, b) ? a : b));
    for (const c of got) {
      const chat = String(c.id ?? "").replace(":", "-");
      const peer = xPeer(chat, me);
      const newest = String(c.newest_event_id);
      if (!peer || !newer(newest, from) || listed.has(chat)) continue;
      const u = users.get(peer);
      listed.set(chat, { chat, newest, turn: xTimeOf(newest), name: typeof u?.name === "string" ? u.name.slice(0, 200) : null, handle: typeof u?.username === "string" && X_HANDLE.test(u.username) ? u.username : null });
    }
    if (list.json?.meta?.has_message_requests === true) requests = true;
    page = token(list.json?.meta?.next_token);
    if (!page) break;
  }
  const key = [row.company_id, row.account_key];
  if (listed.size) {
    await env.DB.prepare(
      `INSERT INTO social_x_chat (company_id, account_key, chat, name, handle, newest, read_to, since, turn_at)
       SELECT ?1, ?2, json_extract(value, '$.chat'), json_extract(value, '$.name'), json_extract(value, '$.handle'), json_extract(value, '$.newest'), ?3, ?4, json_extract(value, '$.turn') FROM json_each(?5) WHERE true
       ON CONFLICT (company_id, account_key, chat) DO UPDATE SET newest = excluded.newest, name = COALESCE(excluded.name, name), handle = COALESCE(excluded.handle, handle)`
    )
      .bind(...key, from, now, JSON.stringify([...listed.values()]))
      .run();
  }

  const { results } = await env.DB.prepare(`SELECT chat, name, handle, newest, read_to, page, top, since, tries FROM social_x_chat WHERE company_id = ? AND account_key = ? ORDER BY turn_at, chat LIMIT ${X_DM_CHATS}`)
    .bind(...key)
    .all<Chat>();
  const out: InboxMessage[] = [];
  const places: D1PreparedStatement[] = [];
  const read = (c: Chat) => env.DB.prepare(`DELETE FROM social_x_chat WHERE company_id = ? AND account_key = ? AND chat = ? AND newest = ?`).bind(...key, c.chat, c.newest);
  // The chats X didn't give last time, still waiting
  const late = new Set((results?.length ? (await env.DB.prepare(`SELECT chat FROM social_x_chat WHERE company_id = ? AND account_key = ? AND tries > 0 LIMIT 100`).bind(...key).all<{ chat: string }>()).results : []).map((r) => r.chat));
  let stop: string | null = null;
  if (results?.length) {
    const s = await session(env, row, cfg);
    try {
      for (const c of results) {
        if (stop || out.length >= X_DM_MESSAGES) break;
        const peer = xPeer(c.chat, me);
        if (!peer) {
          places.push(read(c));
          continue;
        }
        const got = await readChat(env, row, s, c, peer);
        stop = got.stop === "capped" ? (got.why ?? X_DM_CAPPED) : got.stop === "all" ? X_DM_WAITS : null;
        const add = (id: string, body: string, closed?: boolean) =>
          out.push({
            network: "x",
            accountKey: row.account_key,
            kind: "dm",
            externalId: `dm:${id}`,
            threadRef: c.chat,
            authorId: peer,
            authorName: c.name,
            authorHandle: c.handle,
            body,
            receivedAt: new Date(xTimeOf(id)).toISOString(),
            ...(closed ? { meta: { closed: true } } : {})
          });
        for (const m of got.messages) add(m.id, m.body, m.closed);
        if (got.read || got.stop !== "chat") late.delete(c.chat);
        if (got.read && c.page && got.top && newer(c.newest, got.top)) {
          // The rest of a long chat, and newer came in since its first part: that is next
          places.push(env.DB.prepare(`UPDATE social_x_chat SET read_to = ?, page = NULL, top = NULL, turn_at = ?, tries = 0 WHERE company_id = ? AND account_key = ? AND chat = ?`).bind(got.top, now, ...key, c.chat));
        } else if (got.read) places.push(read(c));
        else if (got.stop !== "chat") {
          // Stopped (by X as a whole, or the day's reads) or long: from here at its next turn
          if (got.page) places.push(env.DB.prepare(`UPDATE social_x_chat SET page = ?, top = ?, turn_at = ?, tries = 0 WHERE company_id = ? AND account_key = ? AND chat = ?`).bind(got.page, got.top, now, ...key, c.chat));
        } else if (c.tries + 1 >= X_DM_TRIES && now - c.since > X_DM_BACK_MS) {
          console.log("x chat given up");
          late.delete(c.chat);
          add(c.newest, X_DM_LOST, true);
          places.push(read(c));
        } else {
          late.add(c.chat);
          // A page that isn't given: from the newest again (the inbox keeps each message once)
          places.push(env.DB.prepare(`UPDATE social_x_chat SET page = NULL, top = NULL, turn_at = ?, tries = tries + 1 WHERE company_id = ? AND account_key = ? AND chat = ?`).bind(now, ...key, c.chat));
        }
      }
    } finally {
      s.free();
    }
  }
  out.sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0));
  return {
    messages: out,
    cursor: { d: next && newer(next, from) ? next : from },
    notes: [stop, late.size ? X_DM_ONE_WAITS : null, page || stopped ? X_DM_SKIPPED : null, requests ? X_DM_REQUESTS : null].filter((x): x is string => !!x),
    done: async () => {
      if (places.length) await env.DB.batch(places);
    }
  };
}

const token = (v: unknown) => (typeof v === "string" && v && v.length <= 500 ? v : undefined);

/** A page of a chat's events, its places and money taken first (fewer when
 *  there is less left), what wasn't used given back; a text: why none */
async function eventsPage(env: Env, row: AccountRow, chat: string, most: number, page: string | undefined): Promise<{ status: number; json: any } | string> {
  const day = capDay();
  const own = `x_dm_read:${row.company_id}`;
  let why = X_DM_CAPPED;
  for (const size of [most, 10, 5, 1].filter((n, i) => i === 0 || n < most)) {
    const room = await xInboxRoom(env, row.company_id, X_DM_READ_MICROS, [size]);
    why = room.note ?? X_DM_CAPPED;
    if (!room.size) continue;
    if (!(await reserveDailyAmount(env.DB, own, size, X_DM_READS_PER_DAY, day))) {
      await room.done(0);
      continue;
    }
    let used = 0;
    let booked = 0;
    try {
      if (!(await reserveDailyAmount(env.DB, "x_dm_read", size, DAILY_CAPS.x_dm_read, day))) continue;
      let all = 0;
      try {
        // Only id and encoded_event come by themselves
        const q = new URLSearchParams({ max_results: String(size), "chat_message_event.fields": "id,encoded_event,sender_id,conversation_key_version,created_at", ...(page ? { pagination_token: page } : {}) });
        const r = await xcall(env, row, `/chat/conversations/${chat}/events?${q}`);
        used = all = r.status === 200 && Array.isArray(r.json?.data) ? Math.min(r.json.data.length, size) : 0;
        if (used) booked = await bookDmReads(env, row.company_id, row.account_id, r.json.data.map((e: any) => String(e?.id ?? "")).filter((id: string) => ID.test(id)), X_DM_READ_MICROS);
        return r;
      } finally {
        await releaseDailyAmount(env.DB, "x_dm_read", size - all, day);
      }
    } finally {
      await releaseDailyAmount(env.DB, own, size - used, day);
      await room.done(booked);
    }
  }
  return why;
}

interface ReadChat {
  messages: { id: string; body: string; closed?: true }[];
  /** All of it back to its place */
  read: boolean;
  /** Read in part: X's token for what is older, and the newest event read (top: only then) */
  page: string | null;
  top: string | null;
  /** Why it ended early: the day's reads, X as a whole, or this chat */
  stop?: "capped" | "all" | "chat";
  /** capped: the account's note */
  why?: string;
}
/** What the other person wrote in a chat since its place */
async function readChat(env: Env, row: AccountRow, s: XChatSession, c: Chat, peer: string): Promise<ReadChat> {
  const me = row.account_id;
  const none = { messages: [], read: false, page: null, top: null };
  const rows: any[] = [];
  const keys: string[] = [];
  let read = false;
  let stop: ReadChat["stop"];
  let why: string | undefined;
  let page = c.page || undefined;
  try {
    // The people's keys before the events: those are billed
    await s.people([me, peer]);
    for (const size of X_DM_PAGES) {
      const r = await eventsPage(env, row, c.chat, size, page);
      if (typeof r === "string") {
        stop = "capped";
        why = r;
        break;
      }
      if (r.status !== 200) {
        console.log("x chat events failed", r.status, problem(r.json));
        if (r.status === 404 && !page) return { ...none, read: true };
        throw laterOf(r.status, r.json);
      }
      const got: any[] = Array.isArray(r.json?.data) ? r.json.data : [];
      rows.push(...got);
      for (const k of Array.isArray(r.json?.meta?.conversation_key_events) ? r.json.meta.conversation_key_events : []) if (typeof k === "string") keys.push(k);
      page = token(r.json?.meta?.next_token);
      // A page may be empty with more after it
      read = !page || got.some((e) => ID.test(String(e?.id ?? "")) && !newer(String(e.id), c.read_to));
      if (read) break;
    }
  } catch (e) {
    if (!(e instanceof Later)) throw e;
    stop = e.all ? "all" : "chat";
  }
  // Newest first from X: the kit reads them oldest first, the keys before them
  const events = rows.filter((e) => ID.test(String(e?.id ?? "")) && typeof e?.encoded_event === "string").reverse();
  if (!events.length && !read) return { ...none, stop, why, page: stop ? null : (page ?? null), top: c.top };
  const byEvent = new Map<string, any>(events.filter((e) => newer(String(e.id), c.read_to)).map((e) => [e.encoded_event, e]));
  let opened: Awaited<ReturnType<XChatSession["read"]>>;
  try {
    opened = await s.read([...new Set([...keys.reverse(), ...events.map((e) => e.encoded_event as string)])]);
  } catch (e) {
    if (e instanceof InboxError) throw e;
    if (e instanceof Later) return { ...none, stop: e.all ? "all" : "chat" };
    // The kit refused the whole chat: its line below, and the other chats go on
    console.log("x chat read failed", String((e as Error)?.name || "error").slice(0, 60));
    opened = { messages: [], unread: events.map((e) => e.encoded_event as string) };
  }
  // X names the sender only when it has it: without, the signed message itself does
  const said = (e: any) => (ID.test(String(e?.sender_id ?? "")) ? String(e.sender_id) : null);
  const messages: ReadChat["messages"] = [];
  const closed = opened.unread.map((x) => byEvent.get(x)).filter((e) => e && e.conversation_key_version && (said(e) ?? peer) === peer);
  for (const m of opened.messages) {
    const e = byEvent.get(m.encoded);
    if (!e || (said(e) ?? m.senderId) !== peer) continue;
    // Who and which chat the message itself says: as X says
    if (m.senderId !== peer || xPeer(m.conversationId, me) !== peer) {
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
  const top = c.top || (events.length ? String(events.at(-1).id) : null);
  return { messages, read, page: page ?? null, top, stop, why };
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
