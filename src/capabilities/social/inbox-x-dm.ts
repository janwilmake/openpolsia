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
//   each one's events back to it. A chat's key opens with ours only if it was
//   made after the founder allowed DMs: X's apps make a new one with their
//   next message. A message that didn't open is kept as X_DM_CLOSED, so the
//   founder knows someone wrote.
// - Someone the founder doesn't follow writes a message request: those
//   aren't in the chat list until accepted, which is the founder's choice in
//   X (the account's note says so).
// - Answering: only on the founder's approval and only who wrote first
//   (inbox.ts). A chat whose key we can't open gets a new one with that
//   answer, once.
// - Costs: X lists a DM read at $0.010, ten times a post's: each event takes
//   X_DM_READ_PLACES places of the platform's x_read cap, and a company reads
//   X_DM_READS_PER_DAY a day. A send takes x_post's place like any answer.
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
/** Events a page has, and pages per chat and poll */
export const X_DM_PAGE = 10;
export const X_DM_PAGES = 3;
export const X_DM_READ_PLACES = 10;
/** DM events read per company and UTC day */
export const X_DM_READS_PER_DAY = 200;

export const X_DM_RECONNECT = "X DMs aren't read yet: this X connection was made before DMs. The founder connects X again (connectSocial x) and allows them.";
export const X_DM_REQUESTS = "Someone sent this X account a message request: accept it in X to read and answer it here.";
export const X_DM_CAPPED = "X DMs: today's reads are used up; the rest comes tomorrow.";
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

/** X's answer that says nothing about this chat (its trouble, not ours): later */
class Later extends Error {}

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
    if (r.status !== 200) {
      console.log("x chat keys failed", r.status);
      // Without the keys a message only looks unreadable: not now, rather than wrong
      if (r.status === 0 || r.status === 429 || r.status >= 500) throw new Later();
      return [];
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
  return new XChatSession(cfg, lookups(env, row));
}

// ---------- Reading ----------

/** X's ids are in order of time: the first one of a moment, and an id's moment */
const X_EPOCH = 1288834974657n;
export const xIdAt = (ms: number) => String((BigInt(Math.max(ms, Number(X_EPOCH))) - X_EPOCH) << 22n);
export const xTimeOf = (id: string) => Number((BigInt(id) >> 22n) + X_EPOCH);
const newer = (a: string, b: string) => BigInt(a) > BigInt(b);

/** d: the newest message of the chats read; f: messages up to here were
 *  read in every chat (behind d while a poll left chats for the next) */
export interface XDmCursor {
  d: string;
  f: string;
}
export interface XDmPoll {
  messages: InboxMessage[];
  cursor: XDmCursor;
  note: string | null;
}

export async function readXDms(env: Env, row: AccountRow, cfg: XChatConfig, since: XDmCursor | null, now = Date.now()): Promise<XDmPoll> {
  const start = since && ID.test(since.d) && ID.test(since.f) ? since : { d: xIdAt(now - 86400_000), f: xIdAt(now - 86400_000) };
  const me = row.account_id;
  if (!xDmsAllowed(row)) return { messages: [], cursor: start, note: X_DM_RECONNECT };
  const q = new URLSearchParams({
    type: "direct",
    max_results: "100",
    start_time: new Date(xTimeOf(start.d)).toISOString(),
    "chat_conversation.fields": "id,newest_event_id,type",
    expansions: "participant_ids",
    "user.fields": "username,name"
  });
  const list = await xcall(env, row, `/chat/conversations?${q}`);
  if (list.status === 403) return { messages: [], cursor: start, note: X_DM_RECONNECT };
  if (list.status !== 200) {
    console.log("x chats failed", list.status);
    return { messages: [], cursor: start, note: null };
  }
  let note: string | null = list.json?.meta?.has_message_requests === true ? X_DM_REQUESTS : null;
  const users = new Map<string, any>((Array.isArray(list.json?.includes?.users) ? list.json.includes.users : []).map((u: any) => [String(u?.id), u]));
  const chats = (Array.isArray(list.json?.data) ? list.json.data : [])
    .map((c: any) => ({ id: String(c?.id ?? ""), peer: xPeer(c?.id, me), newest: String(c?.newest_event_id ?? "") }))
    .filter((c: any) => c.peer && ID.test(c.newest) && newer(c.newest, start.d))
    .sort((a: any, b: any) => (newer(a.newest, b.newest) ? 1 : -1)) as { id: string; peer: string; newest: string }[];
  if (!chats.length) return { messages: [], cursor: { d: start.d, f: start.d }, note };

  const out: InboxMessage[] = [];
  let done = start.d;
  let left = chats.length > X_DM_CHATS || list.json?.meta?.has_more === true;
  const s = await session(env, row, cfg);
  try {
    for (const c of chats.slice(0, X_DM_CHATS)) {
      const got = await readChat(env, row, s, c, start.f);
      if (got === "capped" || got === "later") {
        if (got === "capped") note = X_DM_CAPPED;
        left = true;
        break;
      }
      const u = users.get(c.peer);
      for (const m of got) {
        out.push({
          network: "x",
          accountKey: row.account_key,
          kind: "dm",
          externalId: `dm:${m.id}`,
          threadRef: c.id.replace(":", "-"),
          authorId: c.peer,
          authorName: typeof u?.name === "string" ? u.name : null,
          authorHandle: typeof u?.username === "string" && X_HANDLE.test(u.username) ? u.username : null,
          body: m.body,
          receivedAt: new Date(xTimeOf(m.id)).toISOString(),
          ...(m.closed ? { meta: { closed: true } } : {})
        });
      }
      done = c.newest;
    }
  } finally {
    s.free();
  }
  out.sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0));
  return { messages: out, cursor: { d: done, f: left ? start.f : done }, note };
}

/** What the other person wrote in a chat after `after`; "capped": today's
 *  reads ran out, "later": X didn't answer (nothing of this chat is taken) */
async function readChat(env: Env, row: AccountRow, s: XChatSession, c: { id: string; peer: string }, after: string): Promise<{ id: string; body: string; closed?: true }[] | "capped" | "later"> {
  const rows: any[] = [];
  const keys: string[] = [];
  let page: string | undefined;
  for (let n = 0; n < X_DM_PAGES; n++) {
    const day = capDay();
    const own = `x_dm_read:${row.company_id}`;
    if (!(await reserveDailyAmount(env.DB, own, X_DM_PAGE, X_DM_READS_PER_DAY, day))) return "capped";
    if (!(await reserveDailyAmount(env.DB, "x_read", X_DM_PAGE * X_DM_READ_PLACES, DAILY_CAPS.x_read, day))) {
      await releaseDailyAmount(env.DB, own, X_DM_PAGE, day);
      return "capped";
    }
    const q = new URLSearchParams({ max_results: String(X_DM_PAGE), ...(page ? { pagination_token: page } : {}) });
    const r = await xcall(env, row, `/chat/conversations/${c.id.replace(":", "-")}/events?${q}`);
    const got: any[] = r.status === 200 && Array.isArray(r.json?.data) ? r.json.data : [];
    const unused = X_DM_PAGE - Math.min(got.length, X_DM_PAGE);
    await releaseDailyAmount(env.DB, own, unused, day);
    await releaseDailyAmount(env.DB, "x_read", unused * X_DM_READ_PLACES, day);
    if (r.status !== 200) {
      console.log("x chat events failed", r.status);
      // X's trouble: the rest at the next poll. This chat alone: the others go on
      return r.status === 0 || r.status === 429 || r.status >= 500 ? "later" : [];
    }
    rows.push(...got);
    for (const k of Array.isArray(r.json?.meta?.conversation_key_events) ? r.json.meta.conversation_key_events : []) if (typeof k === "string") keys.push(k);
    page = typeof r.json?.meta?.next_token === "string" && r.json.meta.next_token.length <= 500 ? r.json.meta.next_token : undefined;
    const oldest = got.map((e) => String(e?.id ?? "")).filter((id) => ID.test(id)).reduce((m, id) => (!m || newer(m, id) ? id : m), "");
    if (!page || !oldest || !newer(oldest, after)) break;
  }
  // Newest first from X: the kit reads them oldest first, the keys before them
  const events = rows.filter((e) => ID.test(String(e?.id ?? "")) && typeof e?.encoded_event === "string").reverse();
  const byEvent = new Map<string, any>(events.map((e) => [e.encoded_event, e]));
  let read: Awaited<ReturnType<XChatSession["read"]>>;
  try {
    read = await s.read([...new Set([...keys.reverse(), ...events.map((e) => e.encoded_event as string)])]);
  } catch (e) {
    if (e instanceof InboxError) throw e;
    if (e instanceof Later) return "later";
    // The kit refused the whole chat: its line below, and the other chats go on
    console.log("x chat read failed", String((e as Error)?.name || "error").slice(0, 60));
    read = { messages: [], unread: events.map((e) => e.encoded_event as string) };
  }
  const theirs = (e: any) => e && String(e.sender_id ?? "") === c.peer && newer(String(e.id), after);
  const out: { id: string; body: string; closed?: true }[] = [];
  for (const m of read.messages) {
    const e = byEvent.get(m.encoded);
    // Who the message says it is from and who X says sent it are the same person
    if (!theirs(e) || m.senderId !== c.peer || m.kind !== "text") continue;
    const body = [m.text, m.attachments ? `(${m.attachments === 1 ? "An attachment" : `${m.attachments} attachments`}: open X to see)` : ""].filter(Boolean).join("\n");
    if (body) out.push({ id: String(e.id), body });
  }
  // One line for a chat's messages that didn't open, on the newest of them
  const closed = read.unread.map((x) => byEvent.get(x)).filter((e) => theirs(e) && e.conversation_key_version);
  const last = closed.reduce((m: any, e: any) => (!m || newer(String(e.id), String(m.id)) ? e : m), null);
  if (last) out.push({ id: String(last.id), body: X_DM_CLOSED, closed: true });
  return out;
}

// ---------- Answering ----------

const problem = (json: any) => /\/problems\/([a-z-]{1,60})$/.exec(String(json?.type ?? json?.errors?.[0]?.type ?? ""))?.[1] || "";
const NOT_SENT: Record<string, string> = {
  "xchat-setup-required": "X Chat isn't set up on this X account: the founder opens Chat in the X app once and makes a PIN, then approves again.",
  "recipient-xchat-setup-required": "They haven't set up X Chat, so X takes no DM to them. Nothing was sent.",
  "message-request-not-supported": "X takes no DM to them from here until they accept a message request: write to them in the X app.",
  "recipient-not-messageable": "X takes no DM to them from this account (their settings, or a block). Nothing was sent."
};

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
    const s = await session(env, row, cfg);
    try {
      let sealed = why === "recipient-key-changed" ? null : await s.encrypt(chat, text);
      if (!sealed) {
        const key = await s.newKey(chat);
        const k = await xcall(env, row, `/chat/conversations/${key.conversationId}/keys`, key.body);
        if (k.status !== 200 && k.status !== 201) {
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
      if (r.status === 200 || r.status === 201) return {};
      why = problem(r.json);
      console.log("x dm failed", r.status, why);
      if (why === "conversation-key-out-of-date" || why === "recipient-key-changed") continue;
      if (r.status === 0 || r.status >= 500) throw new InboxError("X didn't confirm the DM: it may have gone out. Check the chat in X first, then approve again.");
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
