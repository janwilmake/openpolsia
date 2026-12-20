// The social inbox on Meta's networks: Instagram, a Facebook Page and
// Threads. Comments, replies, mentions and DMs come in by Meta's webhook;
// answers go out through the inbox core's providers (inbox-providers.ts):
// a public reply, a DM, and a private reply (one DM in answer to a public
// comment: the "comment to DM" trick). All of it only with META_INBOX "1"
// (social-meta.ts metaScopes asks the permissions then).
//
// - The webhook (/connect/meta/webhook, one for the three networks): GET is
//   Meta's verification (hub.verify_token against META_WEBHOOK_VERIFY_TOKEN,
//   compared in constant time; hub.challenge echoed). POST carries
//   X-Hub-Signature-256 (its form checked before the body is read): HMAC-
//   SHA256 of the raw body with the secret of the app the event is for
//   (Facebook Pages and Instagram: META_APP_SECRET; Threads:
//   THREADS_APP_SECRET), in constant time, before it is parsed.
//   The answer is a fast 200: the messages are filed after it (waitUntil).
// - Each entry goes to the companies that connected that account (a Page by
//   its id, Instagram by the professional account's, Threads by the user id) and whose inbox reads it (READ_SQL: never a
//   colleague's personal account), into ingestSocialMessages. The core is
//   idempotent on (network, external id), and a delivery's own duplicates
//   are dropped here: Meta retries and may send an event twice.
//   The account's own comments and DMs (echoes) are skipped.
// - Everything in a payload is outside text: ids must look like ids,
//   handles like handles, names are cleaned, bodies have control characters
//   removed and are capped. They are stored as data; the core wraps them on
//   read. Links are made by us (or Threads' permalink, its host checked).
// - Answers (inbox-meta.ts: the providers, listed in inbox-all.ts): DMs
//   only within 24 hours of the person's last DM (Meta's standard window:
//   each DM is filed with window_ends_at, the core's dmRefusal enforces it;
//   no HUMAN_AGENT tag), private replies once per comment within 7 days.
// - On connect (social-connect.ts store), an Instagram account or Page is
//   subscribed to the app's webhook (subscribed_apps). Accounts connected
//   before the inbox permissions were asked get a hint to connect again.
import { MAX_INGEST, READ_SQL, ingestSocialMessages, type InboxMessage } from "./inbox";
import { extId, metaId } from "./inbox-meta";
import { ID, META_PATH, USERNAME, cleanName, fbGraph, get, idOf, metaAccessToken, metaAuth, metaInboxOn, post, type MetaNetwork } from "./social-meta";
import { readCapped } from "../../platform/net-guard";
import { timingSafeEqual } from "../../platform/encode";
import type { Env } from "../../platform/types";
import { accountByKey, type AccountRow } from "./social";

export const META_WEBHOOK_PATH = META_PATH + "webhook";
/** Meta's standard messaging window: a DM only this long after their last message */
export const DM_WINDOW_MS = 24 * 3600_000;
/** The webhook's fields each account is subscribed to on connect */
export const META_WEBHOOK_FIELDS = { instagram: "comments,mentions,messages", facebook: "feed,mention,messages" } as const;
const BODY_MAX = 1024 * 1024;
/** Messages filed from one delivery, at most (Meta batches up to 1,000 changes) */
const MAX_PER_DELIVERY = 500;
const TEXT_MAX = 4000;

/** Swapped by tests: where filed messages go, and the clock. */
export const metaInboxDeps = {
  // Looked up when called, not when this module loads (no import-order trap with the core)
  ingest: (env: Env, companyId: string, msgs: InboxMessage[]) => ingestSocialMessages(env, companyId, msgs),
  now: () => Date.now(),
  /** How long a delivery waits for its senders' names, all together */
  namesMs: 4000
};

// ---------- Outside text ----------

const handleOf = (v: unknown) => (typeof v === "string" && USERNAME.test(v) ? v : null);
/** social-meta.ts UNSAFE_CHARS, but newlines and tabs stay in a body */
const UNSAFE_IN_BODY = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;
export const cleanBody = (v: unknown) => (typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(UNSAFE_IN_BODY, " ").slice(0, TEXT_MAX) : "");
/** Meta's times: seconds or ms, an ISO string; not in the future. */
function timeOf(v: unknown, now: number): number {
  let ms = typeof v === "number" && Number.isFinite(v) ? (v > 1e12 ? v : v * 1000) : typeof v === "string" ? Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) : NaN;
  if (!Number.isFinite(ms) || ms <= 0 || ms > now + 5 * 60_000) ms = now;
  return ms;
}
const iso = (ms: number) => new Date(ms).toISOString();

// ---------- The webhook ----------

type Secret = "meta" | "threads";

async function hmacHex(secret: string, raw: Uint8Array<ArrayBuffer>): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, raw));
  return [...sig].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;
/** Which of our app secrets signed the raw body (X-Hub-Signature-256:
 *  "sha256=<hex>"); none: empty. Every secret is tried (constant time each). */
export async function metaSignedBy(env: Partial<Env>, raw: Uint8Array<ArrayBuffer>, header: string | null): Promise<Set<Secret>> {
  const out = new Set<Secret>();
  const m = SIGNATURE.exec(header || "");
  if (!m) return out;
  const given = m[1].toLowerCase();
  const secrets: [Secret, string | undefined][] = [
    ["meta", env.META_APP_SECRET],
    ["threads", env.THREADS_APP_SECRET]
  ];
  for (const [name, secret] of secrets) if (secret && timingSafeEqual(await hmacHex(secret, raw), given)) out.add(name);
  return out;
}

/** The networks a delivery signed by these secrets may speak for: each
 *  app's own only (the Meta app: Pages and Instagram; Threads has an app
 *  secret of its own, which signs its webhooks). */
export const allowedBy = (s: Set<Secret>): Set<MetaNetwork> =>
  new Set<MetaNetwork>([...(s.has("meta") ? (["facebook", "instagram"] as const) : []), ...(s.has("threads") ? (["threads"] as const) : [])]);

const plain = (status: number, body: string) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });

/** /connect/meta/webhook: Meta's verification (GET) and its events (POST). */
export async function handleMetaWebhook(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">, url: URL): Promise<Response> {
  const drop = () => request.body?.cancel().catch(() => {});
  if (!metaInboxOn(env)) {
    drop();
    return plain(404, "Not found");
  }
  if (request.method === "GET") {
    const token = env.META_WEBHOOK_VERIFY_TOKEN || "";
    const mode = url.searchParams.get("hub.mode");
    const given = url.searchParams.get("hub.verify_token") || "";
    const challenge = url.searchParams.get("hub.challenge") || "";
    if (mode !== "subscribe" || token.length < 16 || !timingSafeEqual(given, token) || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return plain(403, "Forbidden");
    return plain(200, challenge);
  }
  if (request.method !== "POST") {
    drop();
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  // A signature that can't be one: refused before the body is read
  const header = request.headers.get("x-hub-signature-256");
  if (!header || !SIGNATURE.test(header)) {
    drop();
    console.log("meta webhook: signature missing or malformed");
    return plain(403, "Forbidden");
  }
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await readCapped(request, BODY_MAX);
  } catch {
    return plain(413, "Too large");
  }
  const signed = await metaSignedBy(env, raw, header);
  if (!signed.size) {
    console.log("meta webhook: signature missing or wrong");
    return plain(403, "Forbidden");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return plain(400, "Bad request");
  }
  const allowed = allowedBy(signed);
  const p = payload as any;
  const kind: MetaNetwork = p?.object === "page" ? "facebook" : p?.object === "instagram" ? "instagram" : "threads";
  // Signed by one of our apps, but not the one for this network: not filed (logged, to see a misconfiguration)
  if (!allowed.has(kind)) console.log("meta webhook: an event for", kind, "signed by another app's secret: not filed");
  ctx.waitUntil(
    fileMetaWebhook(env, payload, allowed)
      // Which network and how many, never what: shows that Meta delivers (after the approval: Threads)
      .then((r) => console.log("meta webhook: filed", kind, r.messages))
      .catch((e) => console.error("meta webhook filing failed", String((e as Error)?.name || "error").slice(0, 60)))
  );
  return plain(200, "EVENT_RECEIVED");
}

/** One event as read from a payload, before it is matched to accounts. */
interface Event {
  network: MetaNetwork;
  /** The company's account it came to (a Page id, an IG id, a Threads user id) */
  to: string;
  /** Who wrote it, to skip the account's own (an id, else a handle) */
  fromId: string | null;
  msg: Omit<InboxMessage, "accountKey" | "network">;
}

/** A Threads reply or mention as the inbox keeps it, from the webhook's value
 *  or a read of the API (inbox-threads-read.ts): the same fields. null: no id. */
export function threadsMessage(kind: "comment" | "mention", v: any, now: number, time?: unknown): Event["msg"] | null {
  const id = metaId(v?.id);
  if (!id) return null;
  const handle = handleOf(v.username);
  return {
    kind,
    externalId: id,
    threadRef: metaId(v.root_post?.id) || id,
    parentRef: metaId(v.replied_to?.id) || null,
    postRef: metaId(v.root_post?.id) || null,
    // Threads gives no id: the handle is who wrote it (no DMs on Threads)
    authorId: handle || "unknown",
    authorName: null,
    authorHandle: handle,
    body: cleanBody(v.text),
    url: typeof v.permalink === "string" && /^https:\/\/(www\.)?threads\.(com|net)\/[^\s<>"]{1,300}$/.test(v.permalink) ? v.permalink : null,
    receivedAt: iso(timeOf(v.timestamp ?? time, now))
  };
}

/** The events of one delivery (what it may speak for only). */
export function metaEvents(payload: any, allowed: Set<MetaNetwork>, now: number): Event[] {
  const out: Event[] = [];
  const push = (e: Event) => {
    if (out.length < MAX_PER_DELIVERY && e.msg.externalId) out.push(e);
  };
  // Threads: one change per delivery ({ target_id, values: { field, value } }),
  // or a list of them
  const threads = Array.isArray(payload) ? payload : payload && typeof payload === "object" && !("object" in payload) && "values" in payload ? [payload] : [];
  if (allowed.has("threads")) {
    for (const d of threads) {
      const field = d?.values?.field;
      const v = d?.values?.value;
      if ((field !== "replies" && field !== "mentions") || !v || typeof v !== "object") continue;
      const to = metaId(d.target_id) || (field === "replies" ? metaId(v.root_post?.owner_id) : "");
      const msg = threadsMessage(field === "replies" ? "comment" : "mention", v, now, d.time);
      if (!to || !msg) continue;
      push({ network: "threads", to, fromId: msg.authorHandle ?? null, msg });
    }
  }
  const object = payload?.object;
  const network: MetaNetwork | null = object === "page" ? "facebook" : object === "instagram" ? "instagram" : null;
  if (!network || !allowed.has(network) || !Array.isArray(payload.entry)) return out;
  for (const entry of payload.entry.slice(0, MAX_PER_DELIVERY)) {
    const to = metaId(entry?.id);
    if (!to) continue;
    const entryTime = timeOf(entry.time, now);
    // DMs (Messenger, Instagram messaging): skip echoes, deletions, reads
    for (const m of Array.isArray(entry.messaging) ? entry.messaging : []) {
      const msg = m?.message;
      const sender = metaId(m?.sender?.id);
      const mid = extId(msg?.mid);
      if (!msg || msg.is_echo || msg.is_deleted || msg.is_unsupported || !sender || !mid || sender === to) continue;
      const at = timeOf(m.timestamp, now);
      const attachments = Array.isArray(msg.attachments) ? msg.attachments.length : 0;
      const body = cleanBody(msg.text) || (attachments ? `(${attachments} attachment${attachments > 1 ? "s" : ""})` : "");
      push({
        network,
        to,
        fromId: sender,
        msg: {
          kind: "dm",
          externalId: mid,
          threadRef: sender,
          parentRef: null,
          postRef: null,
          authorId: sender,
          authorName: null,
          authorHandle: null,
          body,
          url: null,
          receivedAt: iso(at),
          windowEndsAt: iso(at + DM_WINDOW_MS)
        }
      });
    }
    // Changes; Meta also documents one change on the entry itself (Instagram)
    const changes = Array.isArray(entry.changes) ? entry.changes : entry.field && entry.value ? [{ field: entry.field, value: entry.value }] : [];
    for (const c of changes) {
      const v = c?.value;
      if (!v || typeof v !== "object") continue;
      if (network === "instagram" && (c.field === "comments" || c.field === "live_comments")) {
        const id = metaId(v.id ?? v.comment_id);
        const media = metaId(v.media?.id);
        const from = metaId(v.from?.id);
        push({
          network,
          to,
          fromId: from || null,
          msg: {
            kind: "comment",
            externalId: id,
            threadRef: media || null,
            parentRef: metaId(v.parent_id) || null,
            postRef: media || null,
            authorId: from || "unknown",
            authorName: null,
            authorHandle: handleOf(v.from?.username),
            body: cleanBody(v.text),
            url: null,
            receivedAt: iso(entryTime),
            meta: { live: c.field === "live_comments" }
          }
        });
      } else if (network === "instagram" && c.field === "mentions") {
        const media = metaId(v.media_id);
        const comment = metaId(v.comment_id);
        push({
          network,
          to,
          fromId: null,
          msg: {
            kind: "mention",
            externalId: comment || media,
            threadRef: media || null,
            parentRef: null,
            postRef: null,
            authorId: "unknown",
            authorName: null,
            authorHandle: null,
            // Meta's event carries no text: our own words
            body: comment ? "Mentioned the account in a comment." : "Mentioned the account in a post.",
            url: null,
            receivedAt: iso(entryTime),
            meta: { in: comment ? "comment" : "media", media_id: media || null }
          }
        });
      } else if (network === "facebook" && c.field === "feed" && v.item === "comment" && v.verb === "add") {
        const id = metaId(v.comment_id);
        const postId = metaId(v.post_id);
        const parent = metaId(v.parent_id);
        const from = metaId(v.from?.id);
        push({
          network,
          to,
          fromId: from || null,
          msg: {
            kind: "comment",
            externalId: id,
            threadRef: postId || null,
            parentRef: parent && parent !== postId ? parent : null,
            postRef: postId || null,
            authorId: from || "unknown",
            authorName: cleanName(v.from?.name) || null,
            authorHandle: null,
            body: cleanBody(v.message),
            url: postId ? `https://www.facebook.com/${postId}` : null,
            receivedAt: iso(timeOf(v.created_time, now))
          }
        });
      } else if (network === "facebook" && c.field === "mention" && v.verb === "add") {
        const postId = metaId(v.post_id);
        const comment = v.item === "comment" ? metaId(v.comment_id) : "";
        // A comment under the Page's own post: filed by its feed event already
        if (comment && postId.startsWith(`${to}_`)) continue;
        const from = metaId(v.sender_id ?? v.from?.id);
        push({
          network,
          to,
          fromId: from || null,
          msg: {
            kind: "mention",
            externalId: comment || postId,
            threadRef: postId || null,
            parentRef: null,
            postRef: null,
            authorId: from || "unknown",
            authorName: cleanName(v.sender_name ?? v.from?.name) || null,
            authorHandle: null,
            body: cleanBody(v.message) || (comment ? "Mentioned the Page in a comment." : "Mentioned the Page in a post."),
            url: postId ? `https://www.facebook.com/${postId}` : null,
            receivedAt: iso(timeOf(v.created_time, now)),
            meta: { in: comment ? "comment" : "post" }
          }
        });
      }
    }
  }
  return out;
}

type Owner = { company_id: string; account_key: string; account_id: string; owner_id: string | null; handle: string | null };

/** The companies' accounts an event came to, among those the inbox reads
 *  (inbox.ts READ_SQL: never a colleague's personal account, not one turned
 *  off, not while the company's switch is off): a Page by its id only
 *  (never its user's); Instagram by its account id; Threads by the user id.
 *  Before migration 0141: the founder's own accounts. */
async function accountsFor(db: D1Database, n: MetaNetwork, to: string): Promise<Owner[]> {
  const cols = `SELECT a.company_id, a.account_key, a.account_id, a.owner_id, a.handle FROM social_account a`;
  try {
    const { results } = await db
      .prepare(`${cols} LEFT JOIN social_inbox i ON i.company_id = a.company_id AND i.account_key = a.account_key WHERE a.network = ? AND a.account_id = ? AND ${READ_SQL} LIMIT 20`)
      .bind(n, to)
      .all<Owner>();
    return results || [];
  } catch {
    const { results } = await db.prepare(`${cols} WHERE a.network = ? AND a.account_id = ? AND a.owner_kind = 'founder' LIMIT 20`).bind(n, to).all<Owner>();
    return results || [];
  }
}

/** Senders and mentions looked up per company and delivery, at most */
const MAX_NAMES = 5;
/** The names and mentions for a whole delivery, all companies at once, within namesMs:
 *  Meta got its 200 and sends nothing again, and what runs after it is cut
 *  off at about 30 seconds, so filing never waits for a slow answer. */
async function nameAll(env: Env, byCompany: Map<string, Map<string, InboxMessage>>): Promise<void> {
  const wait = { over: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([...byCompany].map(([companyId, msgs]) => fillIn(env, companyId, [...msgs.values()], wait).catch(() => {}))),
    new Promise<void>((done) => (timer = setTimeout(done, metaInboxDeps.namesMs)))
  ]);
  clearTimeout(timer);
  wait.over = true;
}
/** What Meta's events leave out, asked for the inbox to show. Best effort:
 *  without it (not allowed, not public, no answer) the message is filed as
 *  it is.
 *  - A DM says who wrote only as a number: their name (Messenger) or
 *    username and name (Instagram), once per sender and delivery.
 *  - An Instagram mention carries only ids: its text, and for a post who
 *    wrote it (Meta gives no author for a comment). */
async function fillIn(env: Env, companyId: string, list: InboxMessage[], wait: { over: boolean }): Promise<void> {
  const unnamed = new Map<string, InboxMessage[]>();
  for (const m of list) if (m.kind === "dm" && !m.authorName && !m.authorHandle && ID.test(m.authorId)) unnamed.set(`${m.accountKey}:${m.authorId}`, [...(unnamed.get(`${m.accountKey}:${m.authorId}`) || []), m]);
  const mentions = list.filter((m) => m.network === "instagram" && m.kind === "mention");
  const tokenOf = async (accountKey: string) => {
    const row = await accountByKey(env.DB, companyId, accountKey);
    if (!row || (row.network !== "facebook" && row.network !== "instagram")) return null;
    const token = await metaAccessToken(env, row);
    return typeof token === "string" ? { row, auth: await metaAuth(env, row.network, token) } : null;
  };
  const name = async (msgs: InboxMessage[]) => {
    const t = await tokenOf(msgs[0].accountKey);
    if (!t) return;
    const ig = t.row.network === "instagram";
    const r = await get(`${fbGraph(env)}/${msgs[0].authorId}`, { fields: ig ? "name,username" : "name", ...t.auth });
    if (r.status !== 200) return void console.log("meta sender name not read", t.row.network, r.status, Number(r.json?.error?.code) || 0);
    // Too late: the messages are being filed as they were
    if (wait.over) return;
    for (const m of msgs) {
      m.authorName = cleanName(r.json?.name) || null;
      m.authorHandle = ig ? handleOf(r.json?.username) : null;
    }
  };
  // The id passed metaId (digits, at most one "_"): safe inside `fields`.
  // authorId stays "unknown": it picks who a DM goes to, and a username may look like another's id
  const mention = async (m: InboxMessage) => {
    const t = await tokenOf(m.accountKey);
    if (!t) return;
    const inComment = m.meta?.in === "comment";
    const fields = inComment ? `mentioned_comment.comment_id(${m.externalId}){text}` : `mentioned_media.media_id(${m.externalId}){caption,username}`;
    const r = await get(`${fbGraph(env)}/${t.row.account_id}`, { fields, ...t.auth });
    if (r.status !== 200) return void console.log("instagram mention not read", inComment ? "comment" : "post", r.status, Number(r.json?.error?.code) || 0);
    if (wait.over) return;
    const v = inComment ? r.json?.mentioned_comment : r.json?.mentioned_media;
    m.body = cleanBody(inComment ? v?.text : v?.caption).trim() || m.body;
    m.authorHandle = handleOf(v?.username);
  };
  await Promise.all([...[...unnamed.values()].map((msgs) => () => name(msgs)), ...mentions.map((m) => () => mention(m))].slice(0, MAX_NAMES).map((ask) => ask()));
}

/** File a verified delivery: per company, its messages (no duplicates, not
 *  the account's own). */
export async function fileMetaWebhook(env: Env, payload: unknown, allowed: Set<MetaNetwork>): Promise<{ companies: number; messages: number }> {
  const now = metaInboxDeps.now();
  const events = metaEvents(payload, allowed, now);
  const byCompany = new Map<string, Map<string, InboxMessage>>();
  const lookups = new Map<string, Promise<Owner[]>>();
  for (const e of events) {
    const k = `${e.network}:${e.to}`;
    if (!lookups.has(k)) lookups.set(k, accountsFor(env.DB, e.network, e.to).catch(() => []));
    for (const o of await lookups.get(k)!) {
      // The account's own comment, reply or DM: not inbox (Threads and
      // Instagram also by its username: Instagram may name a commenter by
      // another id than the account's)
      const own = e.network !== "facebook" && !!o.handle && e.msg.authorHandle?.toLowerCase() === o.handle.toLowerCase();
      if (own || (e.fromId && (e.fromId === o.account_id || e.fromId === o.owner_id))) continue;
      const msgs = byCompany.get(o.company_id) || new Map<string, InboxMessage>();
      byCompany.set(o.company_id, msgs);
      const m: InboxMessage = { network: e.network, accountKey: o.account_key, ...e.msg };
      msgs.set(`${m.network}:${m.kind}:${m.externalId}`, m);
    }
  }
  await nameAll(env, byCompany);
  let messages = 0;
  for (const [companyId, msgs] of byCompany) {
    const list = [...msgs.values()];
    messages += list.length;
    for (let k = 0; k < list.length; k += MAX_INGEST) {
      await metaInboxDeps.ingest(env, companyId, list.slice(k, k + MAX_INGEST)).catch((e) => console.error("meta inbox ingest failed", String((e as Error)?.name || "error").slice(0, 60)));
    }
  }
  return { companies: byCompany.size, messages };
}

// ---------- On connect: the account subscribed to the webhook ----------

/** Subscribe a connected Instagram account or Page to the app's webhook
 *  (best effort; true when Meta said yes). Threads: app-level, nothing to do. */
export async function metaSubscribe(env: Env, row: AccountRow): Promise<boolean> {
  const n = row.network as MetaNetwork;
  if (!metaInboxOn(env) || (n !== "instagram" && n !== "facebook") || !ID.test(row.account_id)) return false;
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return false;
  const r = await post(`${fbGraph(env)}/${row.account_id}/subscribed_apps`, { subscribed_fields: META_WEBHOOK_FIELDS[n], ...(await metaAuth(env, n, token)) });
  const ok = r.status === 200 && r.json?.success === true;
  if (!ok) console.log("meta subscribe failed", n, r.status);
  return ok;
}
