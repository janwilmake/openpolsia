// Bluesky in the social inbox (inbox.ts): with the account's app password
// (social.ts: a session at its PDS each poll, so every 30 minutes).
//
// - Replies, mentions and quotes: app.bsky.notification.listNotifications
//   (reasons reply, mention, quote) after the cursor's time (indexedAt).
//   An answer is a post in reply (root and parent: the thread's root and the
//   message itself), social.ts blueskyReplyPost.
// - DMs: chat.bsky.convo (listConvos, getMessages, getConvoForMembers,
//   sendMessage) through the PDS with the atproto-proxy header to Bluesky's
//   chat service. Only an app password made with "Allow access to your
//   direct messages" may (its session's scope com.atproto.appPassPrivileged);
//   otherwise the account's inbox note says to make one and connect again.
// - The cursor is JSON {n: notifications' time, d: DMs' time}.
// - Outside text (posts, names, handles) is stored bounded (inbox.ts) and
//   never logged; a failure logs the status only.
import { open } from "../../platform/secrets";
import type { Env } from "../../platform/types";
import { registerInboxProvider, InboxError, type InboxProvider } from "./inbox-providers";
import { metaOf, setInboxNote, type InboxMessage } from "./inbox";
import { blueskyHandle, blueskyRef, blueskyReplyPost, blueskySession, call, markReconnect, publicHttpsOrigin, tokenName, type AccountRow } from "./social";

export const BSKY_CHAT_PROXY = "did:web:api.bsky.chat#bsky_chat";
export const BSKY_DM_NOTE =
  "Bluesky DMs aren't read: this app password doesn't allow DMs. In Bluesky: Settings → Privacy and security → App passwords → Add, with \"Allow access to your direct messages\" on; then connectSocial bluesky again with it.";
const DAY_MS = 86400_000;
/** DM conversations read per poll at most (each one more request) */
const CONVOS_PER_POLL = 5;
const POST_URI = /^at:\/\/(did:[a-z0-9:._-]{1,200})\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,512})$/;
const CID = /^[a-z0-9]{8,200}$/;
const DID = /^did:[a-z0-9:._-]{1,200}$/;
const ID = /^[A-Za-z0-9._~:-]{1,128}$/;

interface Session {
  pds: string;
  jwt: string;
  privileged: boolean;
}

async function session(env: Env, row: AccountRow): Promise<Session> {
  const password = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName("bluesky", "token"), row.token_enc);
  const pds = publicHttpsOrigin(row.pds);
  if (!password || !pds) throw new InboxError("The Bluesky connection stopped working: the founder connects it again (connectSocial).");
  const s = await blueskySession(pds, row.account_id, password);
  if ("error" in s) {
    if (s.status === 401) {
      await markReconnect(env.DB, row);
      throw new InboxError("Bluesky refused the app password (revoked?): the founder connects it again (connectSocial).");
    }
    throw new InboxError(`Bluesky didn't answer (${s.status || "no answer"}). Try again later.`);
  }
  return { pds, jwt: s.accessJwt, privileged: !!s.privileged };
}

const auth = (s: Session, chat = false) => ({ Authorization: `Bearer ${s.jwt}`, Accept: "application/json", ...(chat ? { "atproto-proxy": BSKY_CHAT_PROXY } : {}) });
const iso = (v: unknown) => {
  const t = Date.parse(String(v ?? ""));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
function cursorOf(since: string | null): { n: string | null; d: string | null } {
  try {
    const c = JSON.parse(since || "{}");
    return { n: iso(c?.n), d: iso(c?.d) };
  } catch {
    return { n: null, d: null };
  }
}
const postUrl = (uri: string, who: string) => {
  const m = POST_URI.exec(uri);
  return m ? `https://bsky.app/profile/${who}/post/${m[2]}` : null;
};

/** Replies, mentions and quotes after the cursor (first poll: the last day). */
async function notifications(s: Session, row: AccountRow, after: string): Promise<InboxMessage[]> {
  const q = new URLSearchParams({ limit: "50" });
  for (const r of ["reply", "mention", "quote"]) q.append("reasons", r);
  const r = await call(`${s.pds}/xrpc/app.bsky.notification.listNotifications?${q}`, { headers: auth(s) });
  if (r.status !== 200 || !Array.isArray(r.json?.notifications)) {
    console.log("bluesky notifications failed", r.status);
    return [];
  }
  const out: InboxMessage[] = [];
  for (const n of r.json.notifications) {
    const reason = String(n?.reason || "");
    if (!["reply", "mention", "quote"].includes(reason)) continue;
    const uri = String(n?.uri || "");
    const cid = String(n?.cid || "");
    const did = String(n?.author?.did || "");
    const at = iso(n?.indexedAt);
    if (!POST_URI.test(uri) || !CID.test(cid) || !DID.test(did) || did === row.account_id || !at || at <= after) continue;
    const rec = n?.record || {};
    const root = rec?.reply?.root;
    const parent = rec?.reply?.parent;
    const rootRef = root && POST_URI.test(String(root.uri)) && CID.test(String(root.cid)) ? blueskyRef(String(root.uri), String(root.cid)) : blueskyRef(uri, cid);
    const handle = blueskyHandle(n?.author?.handle);
    const ownParent = parent && POST_URI.exec(String(parent.uri))?.[1] === row.account_id ? String(parent.uri) : null;
    const ownRoot = root && POST_URI.exec(String(root.uri))?.[1] === row.account_id ? String(root.uri) : null;
    out.push({
      network: "bluesky",
      accountKey: row.account_key,
      kind: reason === "reply" ? "comment" : "mention",
      externalId: uri,
      threadRef: root?.uri ? String(root.uri) : uri,
      parentRef: parent?.uri ? String(parent.uri) : null,
      postRef: ownParent || ownRoot,
      authorId: did,
      authorName: typeof n?.author?.displayName === "string" ? n.author.displayName : null,
      authorHandle: handle,
      body: typeof rec?.text === "string" ? rec.text : "",
      url: postUrl(uri, handle || did),
      receivedAt: at,
      meta: { cid, root: rootRef, reason }
    });
  }
  return out;
}

/** New DMs from others after the cursor, or "no-access" (an app password without DMs). */
async function dms(s: Session, row: AccountRow, after: string): Promise<InboxMessage[] | "no-access"> {
  const r = await call(`${s.pds}/xrpc/chat.bsky.convo.listConvos?limit=20`, { headers: auth(s, true) });
  if (r.status === 401 || r.status === 403 || (r.status === 400 && /scope/i.test(String(r.json?.message || r.json?.error || "")))) return "no-access";
  if (r.status !== 200 || !Array.isArray(r.json?.convos)) {
    console.log("bluesky convos failed", r.status);
    return [];
  }
  const fresh = r.json.convos.filter((c: any) => {
    const last = c?.lastMessage;
    const at = iso(last?.sentAt);
    return ID.test(String(c?.id || "")) && at && at > after && String(last?.sender?.did || "") !== row.account_id;
  });
  const out: InboxMessage[] = [];
  for (const c of fresh.slice(0, CONVOS_PER_POLL)) {
    const members = new Map<string, any>((Array.isArray(c.members) ? c.members : []).map((m: any) => [String(m?.did || ""), m]));
    const g = await call(`${s.pds}/xrpc/chat.bsky.convo.getMessages?${new URLSearchParams({ convoId: String(c.id), limit: "20" })}`, { headers: auth(s, true) });
    if (g.status !== 200 || !Array.isArray(g.json?.messages)) {
      console.log("bluesky messages failed", g.status);
      continue;
    }
    for (const m of g.json.messages) {
      const did = String(m?.sender?.did || "");
      const at = iso(m?.sentAt);
      if (!ID.test(String(m?.id || "")) || !DID.test(did) || did === row.account_id || !at || at <= after || typeof m?.text !== "string") continue;
      const who = members.get(did);
      out.push({
        network: "bluesky",
        accountKey: row.account_key,
        kind: "dm",
        externalId: `${c.id}:${m.id}`,
        threadRef: String(c.id),
        authorId: did,
        authorName: typeof who?.displayName === "string" ? who.displayName : null,
        authorHandle: blueskyHandle(who?.handle),
        body: m.text,
        receivedAt: at,
        meta: { convo: String(c.id) }
      });
    }
  }
  return out;
}

async function sendDm(s: Session, convoId: string, text: string): Promise<void> {
  const r = await call(`${s.pds}/xrpc/chat.bsky.convo.sendMessage`, {
    method: "POST",
    headers: { ...auth(s, true), "Content-Type": "application/json" },
    body: JSON.stringify({ convoId, message: { text } })
  });
  if (r.status === 200 && typeof r.json?.id === "string") return;
  console.log("bluesky dm failed", r.status);
  if (r.status === 401 || r.status === 403) throw new InboxError(BSKY_DM_NOTE);
  if (r.status === 400) throw new InboxError("Bluesky refused the DM (400): they may not take DMs from this account. Answer in public instead.");
  throw new InboxError(`Bluesky didn't take the DM (${r.status || "no answer"}): approve again to retry.`);
}

const bluesky: InboxProvider = {
  network: "bluesky",
  pollEveryMs: 30 * 60_000,
  async poll(env, row, since) {
    const s = await session(env, row);
    const c = cursorOf(since);
    const dayAgo = new Date(Date.now() - DAY_MS).toISOString();
    const notes = await notifications(s, row, c.n || dayAgo);
    let direct: InboxMessage[] = [];
    if (!s.privileged) await setInboxNote(env, row, BSKY_DM_NOTE);
    else {
      const d = await dms(s, row, c.d || dayAgo);
      if (d === "no-access") await setInboxNote(env, row, BSKY_DM_NOTE);
      else {
        direct = d;
        await setInboxNote(env, row, null);
      }
    }
    const all = [...notes, ...direct].sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0));
    const maxOf = (l: InboxMessage[], was: string | null) => l.reduce((m, x) => (x.receivedAt > m ? x.receivedAt : m), was || "");
    const cursor = JSON.stringify({ n: maxOf(notes, c.n) || null, d: maxOf(direct, c.d) || null });
    return all.map((m) => ({ ...m, meta: { ...m.meta, cursor } }));
  },
  async reply(env, row, msg, text) {
    if (msg.kind === "dm") return bluesky.dm!(env, row, msg, text);
    const meta = metaOf(msg);
    const parent = typeof meta.cid === "string" && CID.test(meta.cid) ? blueskyRef(msg.external_id, meta.cid) : null;
    const root = typeof meta.root === "string" ? meta.root : parent;
    if (!parent || !root) throw new InboxError("Bluesky: the post this answers isn't known.");
    const p = await blueskyReplyPost(env, row, text, [root, parent]);
    if ("error" in p) throw new InboxError(p.error);
    return { url: p.url };
  },
  async dm(env, row, msg, text) {
    const s = await session(env, row);
    if (!s.privileged) throw new InboxError(BSKY_DM_NOTE);
    let convo = msg.kind === "dm" && msg.thread_ref && ID.test(msg.thread_ref) ? msg.thread_ref : null;
    if (!convo) {
      if (!DID.test(msg.author_id)) throw new InboxError("Bluesky: who to write to isn't known.");
      const r = await call(`${s.pds}/xrpc/chat.bsky.convo.getConvoForMembers?${new URLSearchParams({ members: msg.author_id })}`, { headers: auth(s, true) });
      convo = r.status === 200 && ID.test(String(r.json?.convo?.id || "")) ? String(r.json.convo.id) : null;
      if (!convo) throw new InboxError(`Bluesky didn't open a DM with them (${r.status || "no answer"}): they may not take DMs from this account.`);
    }
    await sendDm(s, convo, text);
    return {};
  }
};
registerInboxProvider(bluesky);
