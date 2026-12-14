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
//   (Facebook Pages: META_APP_SECRET; Instagram Login: INSTAGRAM_APP_SECRET;
//   Threads: THREADS_APP_SECRET), in constant time, before it is parsed. The answer is a fast
//   200: the messages are filed after it (ctx.waitUntil).
// - Each entry goes to the companies that connected that account (a Page by
//   its id, Instagram by the professional account's or the app-scoped id,
//   Threads by the user id) and into ingestSocialMessages. The core is
//   idempotent on (network, account, external id), and a delivery's own
//   duplicates are dropped here: Meta retries and may send an event twice.
//   The account's own comments and DMs (echoes) are skipped.
// - Everything in a payload is outside text: ids must look like ids,
//   handles like handles, names are cleaned, bodies have control characters
//   removed and are capped. They are stored as data; the core wraps them on
//   read. Links are made by us (or Threads' permalink, its host checked).
// - DMs: Meta lets a business answer only within 24 hours of the person's
//   last message (the standard messaging window). The webhook records when
//   each person last wrote (meta_dm_window, migration 0142) and sets
//   window_ends_at; a DM after that is refused here (Meta would refuse it
//   too). The HUMAN_AGENT tag (7 days) is not used.
// - Private replies: one DM per public comment, within 7 days of the
//   comment (recipient {comment_id}); claimed in meta_private_reply before
//   it is sent, so a second is refused (Meta's 200 counts as sent; only its
//   4xx frees the claim). Once they answer, the 24 hours open. Both tables
//   go with the account, the company and Meta's deauthorize; the daily cron
//   prunes them (social-meta.ts forgetMetaInbox, pruneMetaInbox).
// - Providers are registered by worker.ts (registerMetaInbox), not when
//   this module loads.
// - On connect (social-connect.ts store), an Instagram account or Page is
//   subscribed to the app's webhook (subscribed_apps). Accounts connected
//   before the inbox permissions were asked get a hint to connect again.
import { ingestSocialMessages, type InboxMessage } from "./inbox";
import { registerInboxProvider, type InboxSent, type InboxTarget } from "./inbox-providers";
import {
  ID,
  META_INBOX_SCOPES,
  META_LABEL,
  META_PATH,
  USERNAME,
  appKeys,
  cleanName,
  fbGraph,
  idOf,
  igGraph,
  isMetaNetwork,
  markReconnect,
  metaAccessToken,
  metaInboxOn,
  metaReply,
  metaTooLong,
  post,
  proof,
  reconnectLine,
  tokenDead,
  type Answer,
  type MetaNetwork
} from "./social-meta";
import { readCapped } from "../../platform/net-guard";
import { timingSafeEqual } from "../../platform/encode";
import type { Env } from "../../platform/types";
import type { AccountRow } from "./social";

export const META_WEBHOOK_PATH = META_PATH + "webhook";
/** Meta's standard messaging window: a DM only this long after their last message */
export const DM_WINDOW_MS = 24 * 3600_000;
/** A private reply: within this long of the comment */
export const PRIVATE_REPLY_MS = 7 * 86400_000;
/** The webhook's fields each account is subscribed to on connect */
export const META_WEBHOOK_FIELDS = { instagram: "comments,mentions,messages", facebook: "feed,mention,messages" } as const;
const BODY_MAX = 1024 * 1024;
/** Messages filed from one delivery, at most (Meta batches up to 1,000 changes) */
const MAX_PER_DELIVERY = 500;
const TEXT_MAX = 4000;
/** DM lengths Meta takes: Instagram 1,000, Messenger 2,000 */
const DM_MAX: Record<"instagram" | "facebook", number> = { instagram: 1000, facebook: 2000 };

/** Swapped by tests: where filed messages go, and the clock. */
export const metaInboxDeps = {
  // Looked up when called, not when this module loads (no import-order trap with the core)
  ingest: (env: Env, companyId: string, msgs: InboxMessage[]) => ingestSocialMessages(env, companyId, msgs),
  now: () => Date.now()
};

// ---------- Outside text ----------

const EXTERNAL_ID = /^[A-Za-z0-9_.:=+/$-]{1,300}$/;
const META_ID = /^\d{1,30}(_\d{1,30})?$/;
const extId = (v: unknown) => {
  const s = idOf(v);
  return EXTERNAL_ID.test(s) ? s : "";
};
const metaId = (v: unknown) => {
  const s = idOf(v);
  return META_ID.test(s) ? s : "";
};
const handleOf = (v: unknown) => (typeof v === "string" && USERNAME.test(v) ? v : null);
/** A body as data: control characters (not newlines or tabs) out, capped. */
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

type Secret = "meta" | "instagram" | "threads";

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
    ["instagram", env.INSTAGRAM_APP_SECRET],
    ["threads", env.THREADS_APP_SECRET]
  ];
  for (const [name, secret] of secrets) if (secret && timingSafeEqual(await hmacHex(secret, raw), given)) out.add(name);
  return out;
}

/** The networks a delivery signed by these secrets may speak for: each
 *  app's own only (Pages: the Meta app; Instagram Login and Threads have
 *  their own app secrets, which sign their webhooks). */
export const allowedBy = (s: Set<Secret>): Set<MetaNetwork> =>
  new Set<MetaNetwork>([...(s.has("meta") ? (["facebook"] as const) : []), ...(s.has("instagram") ? (["instagram"] as const) : []), ...(s.has("threads") ? (["threads"] as const) : [])]);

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
  ctx.waitUntil(fileMetaWebhook(env, payload, allowed).catch((e) => console.error("meta webhook filing failed", String((e as Error)?.name || "error").slice(0, 60))));
  return plain(200, "EVENT_RECEIVED");
}

/** One event as read from a payload, before it is matched to accounts. */
interface Event {
  network: MetaNetwork;
  /** The company's account it came to (a Page id, an IG id, a Threads user id) */
  to: string;
  /** Who wrote it, to skip the account's own (an id, else a handle) */
  fromId: string | null;
  msg: Omit<InboxMessage, "account_key" | "network">;
  /** A DM: when its writer's 24 hours started */
  dmAt?: number;
}

/** The events of one delivery (what it may speak for only). */
export function metaEvents(payload: any, allowed: Set<MetaNetwork>, now: number): Event[] {
  const out: Event[] = [];
  const push = (e: Event) => {
    if (out.length < MAX_PER_DELIVERY && e.msg.external_id) out.push(e);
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
      const id = metaId(v.id);
      if (!to || !id) continue;
      const permalink = typeof v.permalink === "string" && /^https:\/\/(www\.)?threads\.(com|net)\/[^\s<>"]{1,300}$/.test(v.permalink) ? v.permalink : null;
      const handle = handleOf(v.username);
      push({
        network: "threads",
        to,
        fromId: handle,
        msg: {
          kind: field === "replies" ? "comment" : "mention",
          external_id: id,
          thread_ref: metaId(v.root_post?.id) || id,
          parent_ref: metaId(v.replied_to?.id) || null,
          post_ref: metaId(v.root_post?.id) || null,
          author_id: null,
          author_name: null,
          author_handle: handle,
          body: cleanBody(v.text),
          url: permalink,
          received_at: iso(timeOf(v.timestamp ?? d.time, now))
        }
      });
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
        dmAt: at,
        msg: {
          kind: "dm",
          external_id: mid,
          thread_ref: sender,
          parent_ref: null,
          post_ref: null,
          author_id: sender,
          author_name: null,
          author_handle: null,
          body,
          url: null,
          received_at: iso(at),
          window_ends_at: iso(at + DM_WINDOW_MS)
        }
      });
    }
    // Changes; Instagram Login may put one change on the entry itself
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
            external_id: id,
            thread_ref: media || null,
            parent_ref: metaId(v.parent_id) || null,
            post_ref: media || null,
            author_id: from || null,
            author_name: null,
            author_handle: handleOf(v.from?.username),
            body: cleanBody(v.text),
            url: null,
            received_at: iso(entryTime),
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
            external_id: comment || media,
            thread_ref: media || null,
            parent_ref: null,
            post_ref: null,
            author_id: null,
            author_name: null,
            author_handle: null,
            // Meta's event carries no text: our own words
            body: comment ? "Mentioned the account in a comment." : "Mentioned the account in a post.",
            url: null,
            received_at: iso(entryTime),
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
            external_id: id,
            thread_ref: postId || null,
            parent_ref: parent && parent !== postId ? parent : null,
            post_ref: postId || null,
            author_id: from || null,
            author_name: cleanName(v.from?.name) || null,
            author_handle: null,
            body: cleanBody(v.message),
            url: postId ? `https://www.facebook.com/${postId}` : null,
            received_at: iso(timeOf(v.created_time, now))
          }
        });
      } else if (network === "facebook" && c.field === "mention" && v.verb === "add") {
        const postId = metaId(v.post_id);
        const comment = v.item === "comment" ? metaId(v.comment_id) : "";
        const from = metaId(v.sender_id ?? v.from?.id);
        push({
          network,
          to,
          fromId: from || null,
          msg: {
            kind: "mention",
            external_id: comment || postId,
            thread_ref: postId || null,
            parent_ref: null,
            post_ref: null,
            author_id: from || null,
            author_name: cleanName(v.sender_name ?? v.from?.name) || null,
            author_handle: null,
            body: cleanBody(v.message) || (comment ? "Mentioned the Page in a comment." : "Mentioned the Page in a post."),
            url: postId ? `https://www.facebook.com/${postId}` : null,
            received_at: iso(timeOf(v.created_time, now)),
            meta: { in: comment ? "comment" : "post" }
          }
        });
      }
    }
  }
  return out;
}

type Owner = { company_id: string; account_key: string; account_id: string; owner_id: string | null; handle: string | null };

/** The companies' accounts an event came to: a Page by its id only (never
 *  its user's); Instagram by either id; Threads by the user id. */
async function accountsFor(db: D1Database, n: MetaNetwork, to: string): Promise<Owner[]> {
  const cols = `SELECT company_id, account_key, account_id, owner_id, handle FROM social_account`;
  const stmt =
    n === "instagram"
      ? db.prepare(`${cols} WHERE network = ? AND (account_id = ? OR owner_id = ?) LIMIT 20`).bind(n, to, to)
      : db.prepare(`${cols} WHERE network = ? AND account_id = ? LIMIT 20`).bind(n, to);
  const { results } = await stmt.all<Owner>();
  return results || [];
}

/** File a verified delivery: per company, its messages (no duplicates, not
 *  the account's own), and each DM writer's window. */
export async function fileMetaWebhook(env: Env, payload: unknown, allowed: Set<MetaNetwork>): Promise<{ companies: number; messages: number }> {
  const now = metaInboxDeps.now();
  const events = metaEvents(payload, allowed, now);
  const byCompany = new Map<string, Map<string, InboxMessage>>();
  const lookups = new Map<string, Promise<Owner[]>>();
  for (const e of events) {
    const k = `${e.network}:${e.to}`;
    if (!lookups.has(k)) lookups.set(k, accountsFor(env.DB, e.network, e.to).catch(() => []));
    for (const o of await lookups.get(k)!) {
      // The account's own comment, reply or DM: not inbox
      if (e.fromId && (e.fromId === o.account_id || e.fromId === o.owner_id || (e.network === "threads" && o.handle && e.fromId.toLowerCase() === o.handle.toLowerCase()))) continue;
      const msgs = byCompany.get(o.company_id) || new Map<string, InboxMessage>();
      byCompany.set(o.company_id, msgs);
      const m: InboxMessage = { network: e.network, account_key: o.account_key, ...e.msg };
      msgs.set(`${m.network}:${m.account_key}:${m.kind}:${m.external_id}`, m);
      if (e.dmAt !== undefined && m.author_id) {
        await env.DB.prepare(
          `INSERT INTO meta_dm_window (company_id, network, account_id, user_id, last_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (company_id, network, account_id, user_id) DO UPDATE SET last_at = MAX(last_at, excluded.last_at)`
        )
          .bind(o.company_id, e.network, o.account_id, m.author_id, e.dmAt)
          .run()
          .catch(() => {}); // migration 0142 not applied yet: the item's window_ends_at stands
      }
    }
  }
  let messages = 0;
  for (const [companyId, msgs] of byCompany) {
    const list = [...msgs.values()];
    messages += list.length;
    await metaInboxDeps.ingest(env, companyId, list).catch((e) => console.error("meta inbox ingest failed", String((e as Error)?.name || "error").slice(0, 60)));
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
  const r =
    n === "instagram"
      ? await post(`${igGraph(env)}/${row.account_id}/subscribed_apps`, { subscribed_fields: META_WEBHOOK_FIELDS.instagram, access_token: token })
      : await post(`${fbGraph(env)}/${row.account_id}/subscribed_apps`, {
          subscribed_fields: META_WEBHOOK_FIELDS.facebook,
          access_token: token,
          appsecret_proof: await proof(appKeys(env, "facebook")!.secret, token)
        });
  const ok = r.status === 200 && r.json?.success === true;
  if (!ok) console.log("meta subscribe failed", n, r.status);
  return ok;
}

// ---------- Permissions ----------

const has = (row: Pick<AccountRow, "scopes">, s: string) => String(row.scopes || "").split(/[\s,]+/).includes(s);

/** Inbox permissions the account wasn't given (it was connected before
 *  they were asked): [] when all are there, or Meta didn't say (a Page
 *  whose grant wasn't listed: Meta answers for itself). */
export function metaInboxMissing(row: Pick<AccountRow, "network" | "scopes">): string[] {
  if (!isMetaNetwork(row.network) || !row.scopes) return [];
  return META_INBOX_SCOPES[row.network].split(",").filter((s) => !has(row, s));
}
/** listSocialAccounts' line about the inbox, or null (off, or all there). */
export function metaInboxHint(env: Partial<Env> | undefined, row: Pick<AccountRow, "network" | "scopes">): string | null {
  if (!metaInboxOn(env) || !isMetaNetwork(row.network)) return null;
  const missing = metaInboxMissing(row);
  if (!missing.length) return null;
  return `The inbox (comments, mentions${row.network === "threads" ? "" : ", DMs"}) needs ${META_LABEL[row.network]}'s newer permissions (${missing.join(", ")}): the founder connects the account again (connectSocial) and allows them.`;
}
const needs = (row: AccountRow, scopes: string[]): InboxSent | null => {
  const missing = row.scopes ? scopes.filter((s) => !has(row, s)) : [];
  return missing.length
    ? { error: `This ${META_LABEL[row.network as MetaNetwork]} connection wasn't given ${missing.join(", ")}: the founder connects it again (connectSocial) and allows it, then try again.` }
    : null;
};

// ---------- Sending ----------

function sendRefused(n: MetaNetwork, r: Answer, what: string): string {
  const e = r.json?.error || {};
  const code = Number(e.code);
  const sub = Number(e.error_subcode);
  if (r.status === 0) return `${META_LABEL[n]} didn't answer: the ${what} may have gone anyway. Check before trying again.`;
  if (sub === 2018278 || sub === 2534022 || code === 10) return `${META_LABEL[n]} refused the ${what}: outside the 24 hours after the person's last message (Meta's rule for DMs).`;
  if (code === 551 || sub === 1545041) return `${META_LABEL[n]} refused the ${what}: the person isn't available (blocked the account or left).`;
  if (r.status === 429 || code === 4 || code === 32 || code === 613) return `${META_LABEL[n]} is limiting sends right now (${r.status}). Try again later.`;
  return `${META_LABEL[n]} refused the ${what} (${r.status}).`;
}

async function auth(env: Env, row: AccountRow): Promise<{ params: Record<string, string> } | { error: string }> {
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return token;
  return { params: row.network === "facebook" ? { access_token: token, appsecret_proof: await proof(appKeys(env, "facebook")!.secret, token) } : { access_token: token } };
}

async function sent(env: Env, row: AccountRow, r: Answer, what: string, field = "id"): Promise<InboxSent> {
  const n = row.network as MetaNetwork;
  if (tokenDead(r)) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(n) };
  }
  if (r.status !== 200) return { error: sendRefused(n, r, what) };
  // Meta said yes: sent, with its id when it gave a usable one
  const id = extId(r.json?.[field]);
  return id ? { ok: true, ref: id } : { ok: true };
}

/** When the item's writer's 24 hours end (ms), or 0: the latest of what the
 *  webhook recorded and the item's own window_ends_at. */
async function windowEnds(env: Env, t: InboxTarget): Promise<number> {
  const user = t.item.author_id || "";
  let last = 0;
  if (ID.test(user)) {
    const row = await env.DB.prepare(`SELECT last_at FROM meta_dm_window WHERE company_id = ? AND network = ? AND account_id = ? AND user_id = ?`)
      .bind(t.companyId, t.account.network, t.account.account_id, user)
      .first<{ last_at: number }>()
      .catch(() => null);
    last = Number(row?.last_at) || 0;
  }
  const own = t.item.window_ends_at ? Date.parse(t.item.window_ends_at) : 0;
  return Math.max(last ? last + DM_WINDOW_MS : 0, Number.isFinite(own) ? own : 0);
}

const privateReplyEnds = (t: InboxTarget) => {
  const at = Date.parse(t.item.received_at);
  return Number.isFinite(at) ? at + PRIVATE_REPLY_MS : 0;
};
const off = (): InboxSent => ({ error: "The inbox on Meta's networks isn't on yet." });
const sameAccount = (t: InboxTarget, n: MetaNetwork) => t.account.network === n && t.item.account_key === t.account.account_key && t.account.company_id === t.companyId;

/** A DM to the item's writer, inside their 24 hours. */
async function sendDm(env: Env, t: InboxTarget, text: string): Promise<InboxSent> {
  const row = t.account;
  const n = row.network as MetaNetwork;
  if (!metaInboxOn(env)) return off();
  if (n === "threads") return { error: "Threads has no DMs through its API: answer in public (a reply)." };
  if (!sameAccount(t, n)) return { error: "This message isn't for that account." };
  const user = t.item.author_id || "";
  if (!ID.test(user)) return { error: `${META_LABEL[n]}: who to write to isn't known.` };
  if ([...text].length > DM_MAX[n]) return { error: `Too long for a ${META_LABEL[n]} DM: at most ${DM_MAX[n]} characters.` };
  const lack = needs(row, n === "instagram" ? ["instagram_business_manage_messages"] : ["pages_messaging"]);
  if (lack) return lack;
  const ends = await windowEnds(env, t);
  if (ends <= metaInboxDeps.now()) {
    return {
      error: `No DM now: Meta allows one only within 24 hours of the person's last message to the account${ends ? ` (theirs ended ${iso(ends)})` : ""}. Answer in public, or wait until they write again.`
    };
  }
  const a = await auth(env, row);
  if ("error" in a) return a;
  const base = n === "instagram" ? igGraph(env) : fbGraph(env);
  const r = await post(`${base}/${row.account_id}/messages`, {
    recipient: JSON.stringify({ id: user }),
    message: JSON.stringify({ text }),
    ...(n === "facebook" ? { messaging_type: "RESPONSE" } : {}),
    ...a.params
  });
  return sent(env, row, r, "DM", "message_id");
}

/** A public answer: a reply to the comment or mention (a DM item: a DM). */
async function sendReply(env: Env, t: InboxTarget, text: string): Promise<InboxSent> {
  const row = t.account;
  const n = row.network as MetaNetwork;
  if (!metaInboxOn(env)) return off();
  if (t.item.kind === "dm") return sendDm(env, t, text);
  if (!sameAccount(t, n)) return { error: "This message isn't for that account." };
  const target = metaId(t.item.external_id);
  if (!target) return { error: `${META_LABEL[n]}: what to answer isn't known.` };
  const long = metaTooLong(n, text);
  if (long) return { error: long.replace(/ (Shorten|Edit) the text.*$/, "") };
  if (n === "threads") {
    const lack = needs(row, ["threads_manage_replies"]);
    if (lack) return lack;
    const r = await metaReply(env, row, [target], text);
    return "error" in r ? r : { ok: true, ref: r.ref };
  }
  if (n === "instagram") {
    const lack = needs(row, ["instagram_business_manage_comments"]);
    if (lack) return lack;
    const a = await auth(env, row);
    if ("error" in a) return a;
    if (t.item.kind === "mention") {
      // A mention in someone else's comment or post: answered through the
      // account's /mentions (a reply to that comment, or a comment on that post)
      const media = metaId(t.item.meta?.media_id) || metaId(t.item.thread_ref);
      if (!media) return { error: "Instagram: the post of this mention isn't known." };
      const inComment = t.item.meta?.in === "comment";
      return sent(env, row, await post(`${igGraph(env)}/${row.account_id}/mentions`, { media_id: media, ...(inComment ? { comment_id: target } : {}), message: text, ...a.params }), "reply");
    }
    return sent(env, row, await post(`${igGraph(env)}/${target}/replies`, { message: text, ...a.params }), "reply");
  }
  const lack = needs(row, ["pages_manage_engagement"]);
  if (lack) return lack;
  const a = await auth(env, row);
  if ("error" in a) return a;
  // A comment: a reply in its thread; a mention: a comment on that post
  return sent(env, row, await post(`${fbGraph(env)}/${target}/comments`, { message: text, ...a.params }), "reply");
}

/** One DM in answer to a public comment, within 7 days of it, once. */
async function sendPrivateReply(env: Env, t: InboxTarget, text: string): Promise<InboxSent> {
  const row = t.account;
  const n = row.network as MetaNetwork;
  if (!metaInboxOn(env)) return off();
  if (n === "threads") return { error: "Threads has no private replies: answer in public (a reply)." };
  if (!sameAccount(t, n)) return { error: "This message isn't for that account." };
  if (t.item.kind !== "comment") return { error: "A private reply answers a comment: this isn't one." };
  if (t.item.meta?.live) return { error: "Instagram allows a private reply to a live comment only during the live video." };
  const comment = metaId(t.item.external_id);
  if (!comment) return { error: `${META_LABEL[n]}: the comment isn't known.` };
  if ([...text].length > DM_MAX[n]) return { error: `Too long for a ${META_LABEL[n]} DM: at most ${DM_MAX[n]} characters.` };
  const ends = privateReplyEnds(t);
  if (ends <= metaInboxDeps.now()) return { error: `Too late for a private reply: Meta allows one within 7 days of the comment${ends ? ` (until ${iso(ends)})` : ""}.` };
  const lack = needs(row, n === "instagram" ? ["instagram_business_manage_comments", "instagram_business_manage_messages"] : ["pages_messaging"]);
  if (lack) return lack;
  const a = await auth(env, row);
  if ("error" in a) return a;
  // Claimed before it is sent: a second (or one at the same moment) is refused
  let claimed: unknown;
  try {
    claimed = await env.DB.prepare(`INSERT INTO meta_private_reply (network, comment_id, company_id, account_id, sent_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING comment_id`)
      .bind(n, comment, t.companyId, row.account_id, metaInboxDeps.now())
      .first();
  } catch {
    return { error: "Private replies aren't ready yet (a database update is pending). Try again later." };
  }
  if (!claimed) return { error: "A private reply to this comment went already: Meta allows one. Once they answer it, DMs are open for 24 hours." };
  const base = n === "instagram" ? igGraph(env) : fbGraph(env);
  const r = await post(`${base}/${row.account_id}/messages`, { recipient: JSON.stringify({ comment_id: comment }), message: JSON.stringify({ text }), ...a.params });
  const out = await sent(env, row, r, "private reply", "message_id");
  // Refused by Meta (4xx): not sent, the claim goes so it can be tried
  // again. No answer or a 5xx: kept, it may have gone.
  if ("error" in out && r.status >= 400 && r.status < 500) {
    await env.DB.prepare(`DELETE FROM meta_private_reply WHERE network = ? AND comment_id = ?`).bind(n, comment).run().catch(() => {});
  }
  return out;
}

/** Whether a DM can go now, and the way that can (a private reply). */
async function canDm(env: Env, t: InboxTarget): Promise<{ ok: boolean; why: string }> {
  const n = t.account.network as MetaNetwork;
  if (!metaInboxOn(env)) return { ok: false, why: "The inbox on Meta's networks isn't on yet." };
  if (n === "threads") return { ok: false, why: "Threads has no DMs through its API: answer in public." };
  const now = metaInboxDeps.now();
  const ends = await windowEnds(env, t);
  if (ends > now) return { ok: true, why: `A DM can go until ${iso(ends)}: 24 hours after their last message (Meta's rule). After that only when they write again.` };
  const pr = privateReplyEnds(t);
  if (t.item.kind === "comment" && !t.item.meta?.live && pr > now) {
    const done = await env.DB.prepare(`SELECT 1 AS x FROM meta_private_reply WHERE network = ? AND comment_id = ?`).bind(n, t.item.external_id)
      .first()
      .catch(() => ({ x: "unknown" })); // migration 0142 missing: privateReply refuses, so don't offer it
    if (!done) return { ok: false, why: `No DM window: they haven't written to the account in the last 24 hours. One private reply to this comment can go until ${iso(pr)} (privateReply); once they answer it, DMs are open for 24 hours.` };
  }
  return { ok: false, why: "No DM now: Meta allows a DM only within 24 hours of the person's last message to the account (and one private reply per comment, within 7 days). Answer in public, or wait until they write." };
}

let registered = false;
/** Register the three providers with the inbox core, once. Called by
 *  worker.ts after every module has loaded (never at this module's load: the
 *  core and this module import each other's halves). */
export function registerMetaInbox(): void {
  if (registered) return;
  registered = true;
  for (const network of ["instagram", "facebook"] as const) {
    registerInboxProvider({ network, reply: sendReply, dm: sendDm, privateReply: sendPrivateReply, canDm });
  }
  registerInboxProvider({ network: "threads", reply: sendReply, canDm });
}

/** The sends, for tests (the core reaches them through the registry). */
export const metaInboxSends = { reply: sendReply, dm: sendDm, privateReply: sendPrivateReply, canDm };
