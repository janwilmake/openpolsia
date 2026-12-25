// Meta's networks for first-party social posting (social.ts has the tools
// and the other networks; social-connect.ts the link pages): Threads,
// Instagram (a professional account, Instagram API with Unified Login: new
// Meta apps can't use the older Instagram Login) and a Facebook Page.
// Endpoints, scopes and flows as Meta documents them
// (developers.facebook.com/docs/threads, /documentation/instagram-platform/
// instagram-api-with-unified-login, /docs/pages-api):
//
// - Sign-in: OAuth. Threads has an app id and secret of its own
//   (THREADS_APP_ID, THREADS_APP_SECRET); Facebook Pages and Instagram use
//   the Meta app's (META_APP_ID, META_APP_SECRET), Instagram also a Facebook
//   Login for Business configuration (INSTAGRAM_LOGIN_CONFIG_ID: it, not a
//   scope, says which permissions are asked). A network is off until its
//   keys are set. No PKCE (none of the three documents it for a web server
//   app): the state is single use and bound to the founder and the link
//   (social-connect.ts), the code exchange needs the app secret.
// - Tokens: Threads gives a short-lived token (1 hour) that is exchanged at
//   once for a long-lived one (60 days); it is renewed (once it is 24 hours
//   old) when a post or the daily cron finds it within RENEW_BEFORE_MS of
//   its end. Facebook: the long-lived user token only fetches the Pages
//   (/me/accounts); the Page token it gives doesn't expire and is the only
//   one kept. Instagram: one token of the founder's business portfolio for
//   every Instagram account they shared (several: they pick one); it
//   doesn't expire unless the configuration says so, and isn't renewed.
//   Tokens are sealed like the other networks' (social.ts saveAccount),
//   never logged or returned.
// - Posting (only on the founder's approval of a post card): a media
//   container, its status polled until FINISHED (videos take a while), then
//   publish; the post's permalink is asked for. Threads: TEXT, IMAGE, VIDEO
//   or CAROUSEL, 500 characters. Instagram: always an image (JPEG) or video
//   (REELS), or a CAROUSEL; 2,200 characters, 30 hashtags, 20 mentions;
//   its own daily publishing limit is checked first (content_publishing_
//   limit; Threads: threads_publishing_limit). A Page: /feed (text, links
//   get a preview) or /photos (one photo with the text).
// - Media: the card's payload.media are the company's own files (R2,
//   listFiles) or image documents (uploadLink keeps small images as
//   documents). Meta fetches them from us: a signed link on our host
//   (META_MEDIA_PATH), valid MEDIA_LINK_TTL_MS, images and videos only,
//   nothing stored. The approvals view (mcp-apps.ts) shows a post card's
//   media by the same links, shorter-lived, on the connection's origin;
//   byte ranges are answered (video players ask for them).
// - Meta's deauthorize and data deletion callbacks (signed_request, HMAC-
//   SHA256 with the app secret) delete every stored account of that user on
//   that network; the deletion answer is the status URL and a confirmation
//   code (signed, so the status page needs no table).
// - Everything a network answers is outside text: only ids, usernames that
//   match the network's pattern and names (cleaned, wrapped by social.ts for
//   the agent) are kept; a failure says our own words and the HTTP status.
import { open, seal } from "../../platform/secrets";
import { b64url, fromB64url, timingSafeEqual, sha256Hex } from "../../platform/encode";
import { FilesError, ScopedFiles, download, parseFilesTarget, type FilesTier } from "../files/files";
import { companyTier } from "../../platform/plan";
import { isImagePath } from "../../platform/doc-store";
import { MAX_POST_MEDIA } from "../../platform/cards";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import { mediaOf } from "./social-http";
import { H264, HEVC, MOV, MP4, VIDEO_WAIT_MS, videoState, type VideoLimits } from "./video-types";
import { pressPrefix } from "../../platform/region-files";
import type { PostAdapter } from "./post-adapters";
import { companyDo } from "../../platform/company-region";
import { hmac } from "../../platform/hmac";

export const META_NETWORKS = ["threads", "instagram", "facebook"] as const;
export type MetaNetwork = (typeof META_NETWORKS)[number];
export const isMetaNetwork = (v: unknown): v is MetaNetwork => META_NETWORKS.includes(v as MetaNetwork);
export const META_LABEL: Record<MetaNetwork, string> = { threads: "Threads", instagram: "Instagram", facebook: "Facebook" };
/** Posts per company, network and UTC day (Meta's own limits are higher) */
export const META_POSTS_PER_DAY: Record<MetaNetwork, number> = { threads: 10, instagram: 10, facebook: 10 };
/** The permissions asked for (comma-separated, as Meta's dialogs take them) */
export const META_SCOPES: Record<MetaNetwork, string> = {
  threads: "threads_basic,threads_content_publish",
  instagram: "instagram_basic,instagram_content_publish",
  // pages_read_engagement: pages_manage_posts depends on it
  facebook: "pages_show_list,pages_manage_posts,pages_read_engagement"
};
/** The social inbox's permissions (social-meta-inbox.ts), asked only with
 *  META_INBOX "1" (so the publishing review isn't changed until then):
 *  comments and replies, mentions, DMs and private replies. */
export const META_INBOX_SCOPES: Record<MetaNetwork, string> = {
  threads: "threads_read_replies,threads_manage_replies,threads_manage_mentions",
  instagram: "instagram_manage_comments,instagram_manage_messages",
  facebook: "pages_manage_engagement,pages_read_user_content,pages_messaging,pages_manage_metadata"
};
/** A post's views (metaStats) and deleting a Threads post (metaDelete):
 *  read only where granted. Asked with the inbox's (META_INBOX "1"), so
 *  one Meta review covers both (docs/social-apps/meta.md). */
export const META_EXTRA_SCOPES: Record<MetaNetwork, string> = {
  threads: "threads_manage_insights,threads_delete",
  instagram: "instagram_manage_insights",
  facebook: "read_insights"
};
export const metaInboxOn = (env: Partial<Env> | undefined) => env?.META_INBOX === "1";
/** What a sign-in asks for now: posting, and with META_INBOX the inbox's,
 *  the views and Threads' delete. Instagram: what its configuration at Meta
 *  must hold (INSTAGRAM_LOGIN_CONFIG_ID). */
export const metaScopes = (env: Partial<Env> | undefined, n: MetaNetwork) =>
  metaInboxOn(env) ? `${META_SCOPES[n]},${META_INBOX_SCOPES[n]},${META_EXTRA_SCOPES[n]}` : META_SCOPES[n];
/** Graph API version of Instagram and Facebook (Meta keeps each about two
 *  years): META_API_VERSION overrides it without a deploy. Threads: v1.0. */
export const META_API_VERSION = "v27.0";

export const THREADS_API = {
  authorize: "https://threads.com/oauth/authorize",
  token: "https://graph.threads.com/oauth/access_token",
  longLived: "https://graph.threads.com/access_token",
  refresh: "https://graph.threads.com/refresh_access_token",
  graph: "https://graph.threads.com/v1.0"
};
/** Facebook Pages and Instagram (Unified Login) */
export const FACEBOOK_API = {
  /** + /<version>/dialog/oauth */
  dialog: "https://www.facebook.com",
  /** + /<version> */
  graph: "https://graph.facebook.com"
};
/** Meta's callbacks and the media links, on the brand's site */
export const META_PATH = "/connect/meta/";
export const META_MEDIA_PATH = META_PATH + "media/";
export const META_DELETION_PATH = META_PATH + "deletion/";
/** Long enough for Meta to fetch a video while it processes it */
export const MEDIA_LINK_TTL_MS = 60 * 60_000;
/** A long-lived token is renewed when less than this is left (it is then
 *  30 days old: Meta renews only tokens at least 24 hours old) */
export const RENEW_BEFORE_MS = 30 * 86400_000;
/** Facebook, Instagram: the Page or account choice of one sign-in */
export const PAGE_CHOICE_TTL_MS = 10 * 60_000;

const FETCH_MS = 20_000;
const MB = 1024 * 1024;

/** Waiting for containers: the pauses between status checks, and the most
 *  time one post spends waiting, all its containers together (a post with a
 *  video gets the video budget; tests set sleep). Meta suggests once a minute
 *  for at most 5 minutes; an approval waits at most this long, then asks to
 *  approve again. */
export const metaTiming = {
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  waits: [1000, 2000, 3000, 5000, 5000, 10000, 10000, 15000, 15000, 30000, 30000],
  imageBudgetMs: 30_000,
  videoBudgetMs: 150_000
};

// ---------- Keys ----------

/** The app a network signs in with: Threads' own, else the Meta app. */
export function appKeys(env: Partial<Env> | undefined, n: MetaNetwork): { id: string; secret: string } | null {
  const [id, secret] = n === "threads" ? [env?.THREADS_APP_ID, env?.THREADS_APP_SECRET] : [env?.META_APP_ID, env?.META_APP_SECRET];
  return id && secret ? { id, secret } : null;
}
export const metaAvailable = (env: Partial<Env> | undefined, n: MetaNetwork) => !!appKeys(env, n) && (n !== "instagram" || !!env?.INSTAGRAM_LOGIN_CONFIG_ID);
const version = (env: Partial<Env>) => (/^v\d{1,3}\.\d$/.test(env.META_API_VERSION || "") ? env.META_API_VERSION! : META_API_VERSION);
export const fbGraph = (env: Partial<Env>) => `${FACEBOOK_API.graph}/${version(env)}`;

/** The network's sign-in for this state and redirect URI. */
export function metaAuthorizeUrl(env: Env, n: MetaNetwork, redirectUri: string, state: string): string {
  const k = appKeys(env, n)!;
  if (n === "threads") return `${THREADS_API.authorize}?${new URLSearchParams({ client_id: k.id, redirect_uri: redirectUri, response_type: "code", scope: metaScopes(env, "threads"), state })}`;
  if (n === "instagram") {
    // prompt=login: both ways in (Instagram, Facebook), not whichever Facebook account is signed in
    const q = new URLSearchParams({ client_id: k.id, config_id: env.INSTAGRAM_LOGIN_CONFIG_ID || "", redirect_uri: redirectUri, state, response_type: "code", prompt: "login" });
    return `${FACEBOOK_API.dialog}/${version(env)}/dialog/oauth?${q}`;
  }
  // Facebook Login, or Facebook Login for Business with a configuration
  // (META_LOGIN_CONFIG_ID: its permissions replace the scope)
  const q = new URLSearchParams({ client_id: k.id, redirect_uri: redirectUri, state, response_type: "code" });
  if (env.META_LOGIN_CONFIG_ID) {
    q.set("config_id", env.META_LOGIN_CONFIG_ID);
    q.set("override_default_response_type", "true");
  } else q.set("scope", metaScopes(env, "facebook"));
  return `${FACEBOOK_API.dialog}/${version(env)}/dialog/oauth?${q}`;
}

// ---------- Requests ----------

export interface Answer {
  status: number;
  json: any;
}
/** One request to Meta: its status (0: no answer) and JSON. Never throws;
 *  logs the host only (URLs carry tokens). */
export async function call(url: string, init: RequestInit = {}, ms = FETCH_MS): Promise<Answer> {
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch (e) {
    console.log("meta request failed", new URL(url).host, String((e as Error)?.name || "error").slice(0, 60));
    return { status: 0, json: null };
  }
}
export const get = (url: string, params: Record<string, string>) => call(`${url}?${new URLSearchParams(params)}`, { headers: { Accept: "application/json" } });
export const post = (url: string, params: Record<string, string>, ms?: number) =>
  call(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(params) }, ms);

export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
/** Facebook's appsecret_proof: every Graph call with a token proves it comes from us */
export const proof = async (secret: string, token: string) => hex(await hmac(secret, token));
/** A call's token, with its appsecret_proof where Facebook's Graph API is
 *  called (Pages, Instagram). */
export async function metaAuth(env: Partial<Env>, n: MetaNetwork, token: string): Promise<Record<string, string>> {
  const k = n === "threads" ? null : appKeys(env, n);
  return { access_token: token, ...(k ? { appsecret_proof: await proof(k.secret, token) } : {}) };
}

/** Meta refused the token for good (expired, revoked, the app removed). */
export const tokenDead = (r: Answer) => r.status === 401 || r.json?.error?.code === 190;

export const ID = /^\d{1,30}$/;
export const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
/** Control, line-separator, bidi and zero-width characters: never kept from outside text */
export const UNSAFE_CHARS = /[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;
export const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(UNSAFE_CHARS, " ").trim().slice(0, 100) : "") || undefined;
export const idOf = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v : "");

/** The names and kinds of an answer's fields, never a value: for the log,
 *  where Meta answers something else than its docs say */
export const shapeOf = (v: unknown): string =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.entries(v)
        .slice(0, 20)
        .map(([k, x]) => `${/^[a-z_]{1,40}$/.test(k) ? k : "?"}=${Array.isArray(x) ? `list(${x.length})` : typeof x === "string" ? `${/^\d+$/.test(x) ? "digits" : "text"}(${x.length})` : x === null ? "null" : typeof x}`)
        .join(" ")
    : Array.isArray(v)
      ? `list(${v.length})`
      : typeof v;

function longLived(json: any): Tokens | null {
  const access = json?.access_token;
  if (typeof access !== "string" || !access || access.length > 4096) return null;
  const secs = Number(json.expires_in);
  return { access, expiresAt: secs > 0 ? Date.now() + secs * 1000 : undefined };
}

// ---------- Sign-in ----------

/** A Facebook Page or an Instagram account the founder shared */
export interface MetaPage {
  id: string;
  name: string;
  /** Instagram: its username */
  handle?: string;
  /** What the founder granted */
  scopes?: string;
  /** The Page's token; Instagram: the business portfolio's, the same for
   *  each of its accounts (sealed whenever it is stored) */
  token: string;
  /** ms since the epoch; none: it doesn't expire */
  expiresAt?: number;
}
export type MetaSignIn = { profile: Profile; tokens: Tokens } | { pages: MetaPage[]; ownerId: string } | { error: string };

/** The authorization code for the account (Threads), the Pages the founder
 *  may post on (Facebook) or the accounts they shared (Instagram). */
export async function metaSignIn(env: Env, n: MetaNetwork, code: string, redirectUri: string): Promise<MetaSignIn> {
  const k = appKeys(env, n)!;
  const label = META_LABEL[n];
  const noToken = (r: Answer) => {
    console.log("meta token exchange failed", n, r.status);
    return { error: `${label} didn't give a token (${r.status || "no answer"}).` };
  };
  const noProfile = (r: Answer) => ({ error: `${label} didn't say who signed in (${r.status || "no answer"}).` });

  if (n === "threads") {
    const r = await post(THREADS_API.token, { client_id: k.id, client_secret: k.secret, code, grant_type: "authorization_code", redirect_uri: redirectUri });
    const short = r.status === 200 && typeof r.json?.access_token === "string" ? r.json.access_token : "";
    if (!short) return noToken(r);
    const l = await get(THREADS_API.longLived, { grant_type: "th_exchange_token", client_secret: k.secret, access_token: short });
    const tokens = l.status === 200 ? longLived(l.json) : null;
    if (!tokens) return noToken(l);
    const me = await get(`${THREADS_API.graph}/me`, { fields: "id,username,name", access_token: tokens.access });
    const id = idOf(me.json?.id);
    if (me.status !== 200 || !ID.test(id)) return noProfile(me);
    const handle = typeof me.json.username === "string" && USERNAME.test(me.json.username) ? me.json.username : undefined;
    // Threads' screen grants what was asked, all or nothing
    return { profile: { id, handle, name: cleanName(me.json.name), ownerId: id }, tokens: { ...tokens, scopes: metaScopes(env, "threads") } };
  }

  if (n === "instagram") {
    // The code for a token of the founder's business portfolio (not of a person)
    const g = fbGraph(env);
    const r = await get(`${g}/oauth/access_token`, { client_id: k.id, client_secret: k.secret, redirect_uri: redirectUri, code });
    const t = r.status === 200 ? longLived(r.json) : null;
    if (!t) return noToken(r);
    const auth = await metaAuth(env, n, t.access);
    // Who the token is (not the Instagram account), as ownerId. Meta doesn't say
    // it is a number, and on 19 Dec 2026 it answered without one: then
    // debug_token's user, or none. Only Meta's deletion callback uses it, which
    // matches on the account's id too, so no answer here stops nobody
    const me = await get(`${g}/me`, { fields: "id,client_business_id", ...auth });
    // What was allowed and until when: Meta says it of the token
    const app = `${k.id}|${k.secret}`;
    const about = await get(`${g}/debug_token`, { input_token: t.access, access_token: app, appsecret_proof: await proof(k.secret, app) });
    const d = about.status === 200 ? about.json?.data : null;
    if (!Array.isArray(d?.scopes)) {
      console.log("meta debug_token failed", n, about.status);
      return { error: `Instagram didn't say what was allowed (${about.status || "no answer"}): try again.` };
    }
    const ownerId = [idOf(me.json?.id), idOf(d.user_id)].find((v) => ID.test(v)) ?? "";
    if (!ID.test(idOf(me.json?.id))) console.log("instagram sign-in: /me has no number as id", `me (${me.status}): ${shapeOf(me.json)}`, `token: ${shapeOf(d)}`);
    const granted: string[] = d.scopes.map(String);
    if (!granted.includes("instagram_content_publish")) return { error: "Instagram didn't allow posting: connect again and allow it." };
    const ends = Number(d.expires_at);
    const expiresAt = t.expiresAt ?? (ends > 0 ? ends * 1000 : undefined);
    const acc = await get(`${g}/me/assigned_instagram_accounts`, { fields: "id,username", limit: "100", ...auth });
    if (acc.status !== 200 || !Array.isArray(acc.json?.data)) return { error: `Instagram didn't list your accounts (${acc.status || "no answer"}).` };
    const scopes = granted.join(",").slice(0, 1000);
    const pages: MetaPage[] = [];
    for (const a of acc.json.data) {
      const id = idOf(a?.id);
      if (!ID.test(id)) continue;
      const handle = typeof a.username === "string" && USERNAME.test(a.username) ? a.username : undefined;
      pages.push({ id, name: handle ? `@${handle}` : `Instagram ${id}`, handle, token: t.access, scopes, expiresAt });
    }
    if (!pages.length) {
      console.log("instagram sign-in: no account", `${acc.json.data.length} listed`, shapeOf(acc.json.data[0]));
      return { error: "No Instagram account was shared. It must be a professional (business or creator) account: connect again and pick it." };
    }
    return { pages: pages.slice(0, 50), ownerId };
  }

  // Facebook: the code, a long-lived user token, who, what was allowed, the Pages
  const g = fbGraph(env);
  const r = await get(`${g}/oauth/access_token`, { client_id: k.id, redirect_uri: redirectUri, client_secret: k.secret, code });
  const short = r.status === 200 && typeof r.json?.access_token === "string" ? r.json.access_token : "";
  if (!short) return noToken(r);
  const l = await get(`${g}/oauth/access_token`, { grant_type: "fb_exchange_token", client_id: k.id, client_secret: k.secret, fb_exchange_token: short });
  const user = l.status === 200 ? longLived(l.json) : null;
  if (!user) return noToken(l);
  const auth = { access_token: user.access, appsecret_proof: await proof(k.secret, user.access) };
  const me = await get(`${g}/me`, { fields: "id,name", ...auth });
  const ownerId = idOf(me.json?.id);
  if (me.status !== 200 || !ID.test(ownerId)) return noProfile(me);
  const perms = await get(`${g}/me/permissions`, auth);
  const granted = Array.isArray(perms.json?.data) ? perms.json.data.filter((p: any) => p?.status === "granted").map((p: any) => String(p.permission)) : [];
  if (perms.status === 200 && !granted.includes("pages_manage_posts")) return { error: "Facebook didn't allow posting on a Page: connect again and allow it." };
  const acc = await get(`${g}/me/accounts`, { fields: "id,name,access_token,tasks", limit: "100", ...auth });
  if (acc.status !== 200 || !Array.isArray(acc.json?.data)) return { error: `Facebook didn't list your Pages (${acc.status || "no answer"}).` };
  const pages: MetaPage[] = [];
  for (const p of acc.json.data) {
    const id = idOf(p?.id);
    const token = p?.access_token;
    // Only Pages the founder may post on (CREATE_CONTENT, when Meta says the tasks)
    if (!ID.test(id) || typeof token !== "string" || !token || token.length > 4096) continue;
    if (Array.isArray(p.tasks) && !p.tasks.includes("CREATE_CONTENT")) continue;
    pages.push({ id, name: cleanName(p.name) || `Page ${id}`, token });
  }
  if (!pages.length) return { error: "No Facebook Page you can post on was shared. Connect again and pick the Page." };
  // What the founder granted, kept with each Page (social.ts hasScope)
  const scopes = granted.length ? granted.join(",").slice(0, 1000) : undefined;
  return { pages: pages.slice(0, 50).map((p) => (scopes ? { ...p, scopes } : p)), ownerId };
}

// ---------- Tokens over time ----------

const tokenName = (network: string) => `social:${network}:token`;
export const reconnectLine = (n: MetaNetwork) => `The ${META_LABEL[n]} connection stopped working: the founder connects it again (connectSocial), then approves again.`;

export async function markReconnect(db: D1Database, row: AccountRow): Promise<void> {
  await db.prepare(`UPDATE social_account SET last_error = 'reconnect', updated_at = ? WHERE company_id = ? AND network = ? AND account_id = ? AND updated_at = ?`)
    .bind(new Date().toISOString(), row.company_id, row.network, row.account_id, row.updated_at)
    .run();
}

/** Renew a Threads long-lived token (stored only on the same account as
 *  read): the new token, or why not (reconnect: refused for good). */
async function renew(env: Env, row: AccountRow, token: string): Promise<string | { reconnect: boolean }> {
  const n = row.network as MetaNetwork;
  const r = await get(THREADS_API.refresh, { grant_type: "th_refresh_token", access_token: token });
  const t = r.status === 200 ? longLived(r.json) : null;
  if (!t) {
    console.log("meta token renewal failed", n, r.status);
    return { reconnect: tokenDead(r) };
  }
  const updated = new Date().toISOString();
  await env.DB.prepare(
    // Only the same account as read: one the founder replaced meanwhile keeps its own token
    `UPDATE social_account SET token_enc = ?, expires_at = ?, updated_at = ? WHERE company_id = ? AND network = ? AND account_id = ? AND updated_at = ?`
  )
    .bind(await seal(env.BETTER_AUTH_SECRET, row.company_id, tokenName(n), t.access), t.expiresAt ?? null, updated, row.company_id, n, row.account_id, row.updated_at)
    .run();
  row.updated_at = updated;
  return t.access;
}

/** A usable token for the account: Threads' renewed when it nears its end;
 *  a Page's doesn't expire, Instagram's only if its configuration says so. */
export async function metaAccessToken(env: Env, row: AccountRow): Promise<string | { error: string }> {
  const n = row.network as MetaNetwork;
  const token = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName(n), row.token_enc);
  if (!token) return { error: reconnectLine(n) };
  if (n === "facebook" || !row.expires_at) return token;
  const left = Number(row.expires_at) - Date.now();
  if (left <= 60_000) {
    await markReconnect(env.DB, row);
    return { error: `The ${META_LABEL[n]} connection ran out${n === "threads" ? " (60 days without a renewal)" : ""}: the founder connects it again (connectSocial), then approves again.` };
  }
  if (n !== "threads" || left > RENEW_BEFORE_MS) return token;
  const t = await renew(env, row, token);
  if (typeof t === "string") return t;
  if (t.reconnect) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(n) };
  }
  return token; // still valid: renewed another time
}

/** The daily cron: Threads tokens renewed before they run out (a company
 *  that posts rarely stays connected); old Facebook and Instagram choices
 *  go (LinkedIn's: social.ts pruneLinkedInPageChoices). */
export async function metaCron(env: Env): Promise<void> {
  await env.DB.prepare(`DELETE FROM social_page_choice WHERE network IN ('facebook', 'instagram') AND expires_at < ?`).bind(Date.now()).run();
  await pruneMetaInbox(env.DB, Date.now());
  if (!env.BETTER_AUTH_SECRET) return;
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM social_account WHERE network = 'threads' AND (last_error IS NULL OR last_error != 'reconnect') AND expires_at > ? AND expires_at < ? ORDER BY expires_at LIMIT 100`
  )
    .bind(now + 60_000, now + RENEW_BEFORE_MS)
    .all<AccountRow>();
  for (const row of results || []) {
    if (!metaAvailable(env, row.network as MetaNetwork)) continue;
    const token = await open(env.BETTER_AUTH_SECRET, row.company_id, tokenName(row.network), row.token_enc);
    if (!token) continue;
    const t = await renew(env, row, token).catch(() => ({ reconnect: false }));
    if (typeof t !== "string" && t.reconnect) await markReconnect(env.DB, row);
  }
}

/** Revoke at Meta (best effort, after the row is gone): Facebook's app
 *  access for that Facebook user, only once no company keeps a Page of
 *  theirs and no Page choice of theirs is open (its tokens would stop
 *  working). Threads and Instagram have no revoke endpoint: the founder
 *  removes the app in the network's settings (disconnect's note). */
export async function revokeMeta(env: Env, n: MetaNetwork, ownerId: string | null | undefined): Promise<void> {
  const k = appKeys(env, n);
  if (n !== "facebook" || !k || !ownerId || !ID.test(ownerId)) return;
  const still = await env.DB.prepare(`SELECT 1 AS x FROM social_account WHERE network = 'facebook' AND owner_id = ? LIMIT 1`).bind(ownerId).first();
  if (still) return;
  const choosing = await env.DB.prepare(`SELECT 1 AS x FROM social_page_choice WHERE network = 'facebook' AND owner_id = ? AND expires_at > ? LIMIT 1`)
    .bind(ownerId, Date.now())
    .first();
  if (choosing) return;
  const app = `${k.id}|${k.secret}`;
  await call(`${fbGraph(env)}/${ownerId}/permissions?${new URLSearchParams({ access_token: app, appsecret_proof: await proof(k.secret, app) })}`, { method: "DELETE" });
}

// ---------- The inbox's permissions (social-meta-inbox.ts, inbox-meta.ts) ----------

export const hasMetaScope = (row: Pick<AccountRow, "scopes">, s: string) => String(row.scopes || "").split(/[\s,]+/).includes(s);

/** Inbox permissions the account wasn't given (it was connected before
 *  they were asked): [] when all are there, or Meta didn't say (a Page
 *  whose grant wasn't listed: Meta answers for itself). */
export function metaInboxMissing(row: Pick<AccountRow, "network" | "scopes">): string[] {
  if (!isMetaNetwork(row.network) || !row.scopes) return [];
  return META_INBOX_SCOPES[row.network].split(",").filter((s) => !hasMetaScope(row, s));
}
/** listSocialAccounts' line about the inbox, or null (off, or all there). */
export function metaInboxHint(env: Partial<Env> | undefined, row: Pick<AccountRow, "network" | "scopes">): string | null {
  if (!metaInboxOn(env) || !isMetaNetwork(row.network)) return null;
  const missing = metaInboxMissing(row);
  if (!missing.length) return null;
  return `The inbox (comments, mentions${row.network === "threads" ? "" : ", DMs"}) needs ${META_LABEL[row.network]}'s newer permissions (${missing.join(", ")}): the founder connects the account again (connectSocial) and allows them.`;
}

// ---------- The inbox's records (migration 0142; inbox-meta.ts) ----------

/** The private-reply claims of an account (or a whole company): gone with
 *  it. Tolerates the table missing. */
export async function forgetMetaInbox(db: D1Database, w: { companyId: string; network?: string; accountId?: string }): Promise<void> {
  const stmt =
    w.network && w.accountId
      ? db.prepare(`DELETE FROM meta_private_reply WHERE company_id = ? AND network = ? AND account_id = ?`).bind(w.companyId, w.network, w.accountId)
      : db.prepare(`DELETE FROM meta_private_reply WHERE company_id = ?`).bind(w.companyId);
  await stmt.run().catch(() => {});
}
/** The daily cron: claims past Meta's 7 days (8). */
export async function pruneMetaInbox(db: D1Database, now: number): Promise<void> {
  await db.prepare(`DELETE FROM meta_private_reply WHERE sent_at < ?`).bind(now - 8 * 86400_000).run().catch(() => {});
}

export const META_DISCONNECT_NOTE: Record<MetaNetwork, string> = {
  threads: "Disconnected. Threads has no way for us to revoke the access: the founder can remove the app in Threads: Settings → Account → Website permissions.",
  instagram: "Disconnected. Instagram has no way for us to revoke the access: the founder can remove the app from their business portfolio in Meta's Business settings (business.facebook.com/settings): Integrations → Connected apps.",
  facebook: "Disconnected; Facebook was asked to remove the app's access (unless another company here uses the same Facebook login)."
};
export const META_CONNECT_HOW: Record<MetaNetwork, string> = {
  threads: "sign in at Threads and allow posting",
  instagram: "sign in with Instagram or Facebook, pick the business portfolio and the company's professional (business or creator) Instagram account, and allow everything asked",
  facebook: "sign in at Facebook, allow posting and pick the company's Page"
};

/** What listSocialAccounts shows of an account. */
export function metaProfileOf(n: MetaNetwork, row: Pick<AccountRow, "handle" | "account_id">): { handle: string | null; profileUrl: string | null } {
  const handle = row.handle && USERNAME.test(row.handle) ? row.handle : null;
  if (n === "facebook") return { handle: null, profileUrl: ID.test(row.account_id) ? `https://www.facebook.com/${row.account_id}` : null };
  if (!handle) return { handle: null, profileUrl: null };
  return { handle, profileUrl: n === "threads" ? `https://www.threads.com/@${handle}` : `https://www.instagram.com/${handle}/` };
}

// ---------- Text and media rules ----------

/** Threads' length: characters, an emoji counted as its UTF-8 bytes. */
export function threadsLength(text: string): number {
  const enc = new TextEncoder();
  let n = 0;
  for (const ch of text.normalize("NFC")) {
    n += /\p{Extended_Pictographic}|[\u200d\ufe0f\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}]/u.test(ch) ? enc.encode(ch).byteLength : 1;
  }
  return n;
}

/** Why a text can't go on this network as it is, or null. */
export function metaTooLong(n: MetaNetwork, text: string): string | null {
  const fix = "Shorten the text (decideApproval text) and approve again.";
  if (n === "threads") {
    const len = threadsLength(text);
    return len > 500 ? `Too long for Threads: ${len} of 500 characters (an emoji counts as its bytes). ${fix}` : null;
  }
  if (n === "instagram") {
    const len = [...text].length;
    if (len > 2200) return `Too long for Instagram: ${len} of 2200 characters. ${fix}`;
    const tags = (text.match(/(^|\s)#[\p{L}\p{N}_]+/gu) || []).length;
    if (tags > 30) return `Too many hashtags for Instagram: ${tags} of 30. Edit the text (decideApproval text) and approve again.`;
    const mentions = (text.match(/(^|\s)@[A-Za-z0-9._]+/g) || []).length;
    if (mentions > 20) return `Too many @mentions for Instagram: ${mentions} of 20. Edit the text (decideApproval text) and approve again.`;
    return null;
  }
  return text.length > 63206 ? `Too long for Facebook: ${text.length} of 63206 characters. ${fix}` : null;
}

/** Why the card's media don't fit the network (by count), or null. */
export function metaMediaCount(n: MetaNetwork, media: string[]): string | null {
  if (n === "instagram" && !media.length) return "Instagram needs an image or a video: the card's payload.media (a JPEG, or an MP4/MOV video). Propose the post again with media.";
  if (n === "facebook" && media.length > 1) return "A Facebook Page post here takes one photo or video: propose it again with one in payload.media.";
  if (media.length > MAX_POST_MEDIA) return `At most ${MAX_POST_MEDIA} images or videos in one post.`;
  return null;
}

export interface MediaItem {
  path: string;
  /** doc: an image document (the company DO); file: a company or app file (R2) */
  kind: "doc" | "file";
  contentType: string;
  size: number;
  /** Its version, for its link: a file's etag, a document's "doc:<SHA-256>" */
  etag?: string;
  /** Our compressed copy, served in its place (video-press.ts: its R2 key) */
  copy?: string;
}
/** An image document's type, size and bytes (base64), read in the company DO. */
export type DocLookup = (path: string) => { contentType: string; size: number; base64: string } | null;

const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** An image document (uploadLink keeps small images as documents, the
 *  content base64): in the company DO's SQL. */
export function docImage(sql: any, path: string): { contentType: string; size: number; base64: string } | null {
  if (!isImagePath(path)) return null;
  const row = [...sql.exec("SELECT content FROM document WHERE title = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", path)][0] as { content?: string } | undefined;
  const b64 = typeof row?.content === "string" ? row.content.replace(/\s+/g, "") : "";
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const ext = (path.match(/\.([a-z]+)$/i)?.[1] || "").toLowerCase();
  return { contentType: IMAGE_TYPES[ext] || "application/octet-stream", size: Math.floor((b64.length * 3) / 4) - (b64.match(/=+$/)?.[0].length || 0), base64: b64 };
}

const apiPath = (path: string) => "/" + path.split("/").map(encodeURIComponent).join("/");

/** The card's media as stored: an image document, else a file. */
export async function resolveMedia(env: Env, companyId: string, paths: string[], docs?: DocLookup): Promise<MediaItem[] | { error: string }> {
  const out: MediaItem[] = [];
  let tier: FilesTier | null = null;
  for (const raw of paths) {
    const path = String(raw).replace(/^\/+/, "");
    const doc = docs && isImagePath(path) ? docs(path) : null;
    if (doc) {
      out.push({ path, kind: "doc", contentType: doc.contentType, size: doc.size, etag: `doc:${await sha256Hex(doc.base64)}` });
      continue;
    }
    const t = parseFilesTarget(apiPath(path));
    if ("error" in t || t.folder) return { error: `payload.media: ${path} isn't a file (listFiles, or an image uploaded with uploadLink).` };
    if (!env.FILES) return { error: "Files aren't available right now: approve again later." };
    tier ??= await companyTier(env, companyId);
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier, scope: t.scope });
    const f = await files.head(t.path).catch((e) => (e instanceof FilesError ? { error: e.message } : null));
    if (f && "error" in f) return { error: `payload.media: ${f.error}` };
    if (!f) return { error: `payload.media: there is no ${path} (listFiles, or an image uploaded with uploadLink).` };
    out.push({ path, kind: "file", contentType: typeOf(f.contentType), size: f.size, ...(f.etag ? { etag: f.etag } : {}) });
  }
  return out;
}

/** A stored file's type; an .m4v (Apple's name for it) is an MP4 */
const typeOf = (stored: string) => {
  const t = stored.split(";")[0].trim().toLowerCase();
  return t === "video/x-m4v" ? MP4 : t;
};
const VIDEO_TYPES = ["video/mp4", "video/quicktime"];
/** What a media link serves: the types some Meta network takes, nothing else */
const LINK_TYPES = ["image/jpeg", "image/png", "image/gif", ...VIDEO_TYPES];
const isVideo = (m: MediaItem) => VIDEO_TYPES.includes(m.contentType);

/** The videos each takes (Meta fetches the file from us, mediaLink). A Page's
 *  own limit isn't in Meta's documents: 1 GB, as Threads */
const META_VIDEO: Record<MetaNetwork, VideoLimits> = {
  threads: { types: [MP4, MOV], codecs: [...H264, ...HEVC], maxBytes: 1_000_000_000, maxSeconds: 300 },
  instagram: { types: [MP4, MOV], codecs: [...H264, ...HEVC], maxBytes: 300_000_000, minSeconds: 3, maxSeconds: 15 * 60 },
  facebook: { types: [MP4, MOV], maxBytes: 1_000_000_000 }
};

/** Why these media can't go on the network (types and sizes), or null. */
export function metaMediaProblem(n: MetaNetwork, items: MediaItem[]): string | null {
  for (const m of items) {
    const name = m.path.split("/").pop();
    if (isVideo(m)) {
      // Alone: planVideo looked at it (its size, its length, compressed when needed)
      if (items.length > 1 && m.size > META_VIDEO[n].maxBytes) return `${name}: ${META_LABEL[n]} takes videos up to ${Math.round(META_VIDEO[n].maxBytes / 1e6)} MB. A video by itself is made smaller by us.`;
      continue;
    }
    // Another kind of video by itself: planVideo has it made an MP4
    if (items.length === 1 && m.contentType.startsWith("video/")) continue;
    const ok = n === "instagram" ? ["image/jpeg"] : n === "threads" ? ["image/jpeg", "image/png"] : ["image/jpeg", "image/png", "image/gif"];
    if (!ok.includes(m.contentType)) {
      return `${name} (${m.contentType}): ${META_LABEL[n]} takes ${n === "instagram" ? "JPEG images" : n === "threads" ? "JPEG or PNG images" : "JPEG, PNG or GIF photos"} and MP4/MOV videos.`;
    }
    const max = n === "facebook" ? 4 * MB : 8 * MB;
    if (m.size > max) return `${name}: ${META_LABEL[n]} takes images up to ${max / MB} MB.`;
  }
  return null;
}

// ---------- Media links (Meta fetches the files from us) ----------

interface MediaLinkData {
  /** company id */
  c: string;
  /** path */
  p: string;
  /** any: an image document if there is one, else a file (the approvals
   *  view's links, made without looking the media up) */
  k: "doc" | "file" | "any";
  /** expires (ms) */
  e: number;
  /** Only this version, when set (a file's etag, a document's "doc:<SHA-256>"): one replaced since isn't served */
  t?: string;
  /** Our compressed copy of it (MediaItem.copy) */
  s?: string;
}
const mediaOrigin = (env: Partial<Env>) => {
  try {
    return new URL(env.BETTER_AUTH_URL || "").origin;
  } catch {
    return "https://openpolsia.com";
  }
};
const mediaSig = async (secret: string, payload: string) => b64url(await hmac(secret, "social-media-link:" + payload));

/** A link Meta can fetch the file from, for MEDIA_LINK_TTL_MS. The
 *  approvals view's links (mcp-apps.ts): kind any, on the connection's own
 *  origin, for less time (o). */
export async function mediaLink(env: Env, companyId: string, m: { path: string; kind: MediaLinkData["k"]; etag?: string; copy?: string }, o: { origin?: string; ttlMs?: number } = {}): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ c: companyId, p: m.path, k: m.kind, e: Date.now() + (o.ttlMs ?? MEDIA_LINK_TTL_MS), ...(m.etag ? { t: m.etag } : {}), ...(m.copy ? { s: m.copy } : {}) } satisfies MediaLinkData)));
  return `${o.origin || mediaOrigin(env)}${META_MEDIA_PATH}${payload}.${await mediaSig(env.BETTER_AUTH_SECRET, payload)}`;
}

/** A Range header's one range (bytes=a-b, a-, -n) as R2 takes it; null:
 *  none, or one we don't answer (the whole file then). */
function byteRange(h: string | null): { offset: number; length?: number } | { suffix: number } | null {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec((h || "").trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return Number(m[2]) > 0 ? { suffix: Number(m[2]) } : null;
  const a = Number(m[1]);
  if (!m[2]) return { offset: a };
  const b = Number(m[2]);
  return b >= a ? { offset: a, length: b - a + 1 } : null;
}

/** A compressed copy read as a company file is (ScopedFiles head and get) */
function copyFiles(bucket: R2Bucket, key: string): Pick<ScopedFiles, "head" | "get"> {
  const file = (o: R2Object, body: ReadableStream | null = null) => ({ path: key, size: o.size, contentType: o.httpMetadata?.contentType || MP4, uploaded: o.uploaded, etag: o.httpEtag, body });
  return {
    head: async () => {
      const o = await bucket.head(key);
      return o && file(o);
    },
    get: async (_path: string, opts?: { range?: R2Range }) => {
      const o = await bucket.get(key, opts?.range ? { range: opts.range } : {});
      return o && file(o, o.body);
    }
  } as unknown as Pick<ScopedFiles, "head" | "get">;
}

/** GET /connect/meta/media/<payload>.<sig>: the file, if the link is ours,
 *  in time, its company still there, and the file a JPEG, PNG, GIF, MP4 or
 *  MOV (LINK_TYPES). */
export async function handleMetaMedia(request: Request, env: Env, url: URL): Promise<Response> {
  const fail = (status: number) => new Response(status === 405 ? "Method not allowed" : "Not found", { status, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Content-Type": "text/plain; charset=utf-8" } });
  if (request.method !== "GET" && request.method !== "HEAD") return fail(405);
  const m = url.pathname.slice(META_MEDIA_PATH.length).match(/^([A-Za-z0-9_-]{10,2000})\.([A-Za-z0-9_-]{43})$/);
  if (!m || !env.BETTER_AUTH_SECRET || !timingSafeEqual(await mediaSig(env.BETTER_AUTH_SECRET, m[1]), m[2])) return fail(404);
  let d: MediaLinkData;
  try {
    d = JSON.parse(new TextDecoder().decode(fromB64url(m[1])));
  } catch {
    return fail(404);
  }
  if (!d || typeof d.e !== "number" || d.e < Date.now() || typeof d.c !== "string" || typeof d.p !== "string") return fail(404);
  const company = await env.DB.prepare(`SELECT id FROM "company" WHERE id = ?`).bind(d.c).first().catch(() => null);
  if (!company) return fail(404);
  const headers = (type: string, size: number) =>
    new Headers({
      "Content-Type": type,
      "Content-Length": String(size),
      "Cache-Control": "private, max-age=600",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'",
      // The approvals view shows it from the host's sandbox origin
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Accept-Ranges": "bytes",
      "X-Robots-Tag": "noindex",
      "Referrer-Policy": "no-referrer"
    });
  const media = (type: string) => LINK_TYPES.includes(type);
  try {
    if (d.k === "doc" || (d.k === "any" && isImagePath(d.p))) {
      const stub = companyDo(env, d.c) as unknown as { socialMedia(path: string): Promise<{ contentType: string; base64: string } | null> };
      const doc = await stub.socialMedia(d.p);
      // A link for one version: a document only when it is that one (else the file below, checked the same way)
      if (doc && media(doc.contentType) && (!d.t || `doc:${await sha256Hex(doc.base64)}` === d.t)) {
        const bytes = Uint8Array.from(atob(doc.base64), (c) => c.charCodeAt(0));
        return new Response(request.method === "HEAD" ? null : bytes, { headers: headers(doc.contentType, bytes.byteLength) });
      }
      // (an image document from before may be a company file at its path now: doc-files.ts)
    }
    const t = parseFilesTarget(apiPath(d.p));
    if ("error" in t || t.folder || !env.FILES) return fail(404);
    // A compressed copy: only one of this company's own
    if (d.s && !d.s.startsWith(pressPrefix(d.c))) return fail(404);
    const files = d.s ? copyFiles(env.FILES, d.s) : new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId: d.c, tier: await companyTier(env, d.c), scope: t.scope });
    // A part of it: a video player asks for ranges (Safari plays a video only so)
    const range = request.method === "GET" ? byteRange(request.headers.get("range")) : null;
    let unsatisfiable = false;
    const f =
      request.method === "HEAD"
        ? await files.head(t.path)
        : await files.get(t.path, { ...(range ? { range } : {}), ...(d.t ? { ifMatch: d.t } : {}) }).catch((e) => {
            if (!range) throw e;
            unsatisfiable = true;
            return null;
          });
    if (unsatisfiable) return new Response(null, { status: 416, headers: { "Cache-Control": "no-store" } });
    // A link made for one version of the file (an approved ad video): only that version
    if (!f || (d.t && f.etag !== d.t) || !media(typeOf(f.contentType))) return fail(404);
    const res = download(f, {});
    if (range) {
      const start = "suffix" in range ? Math.max(0, f.size - range.suffix) : range.offset;
      const end = "suffix" in range || range.length === undefined ? f.size - 1 : Math.min(f.size - 1, range.offset + range.length - 1);
      if (start > end) {
        await res.body?.cancel();
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${f.size}`, "Cache-Control": "no-store" } });
      }
      const h = headers(typeOf(f.contentType), end - start + 1);
      h.set("Content-Range", `bytes ${start}-${end}/${f.size}`);
      return new Response(res.body, { status: 206, headers: h });
    }
    for (const [k, v] of headers(typeOf(f.contentType), f.size)) res.headers.set(k, v);
    return res;
  } catch (e) {
    console.error("meta media link failed", String((e as Error)?.message || e).slice(0, 200));
    return fail(404);
  }
}

// ---------- Posting ----------

type Posted = { url: string; ref?: string } | { error: string };

function refused(n: MetaNetwork, status: number): string {
  const l = META_LABEL[n];
  if (status === 0) return `${l} didn't answer: it may have posted anyway. Check the account before approving again.`;
  if (status === 429) return `${l} is limiting posts right now (429). Approve again later.`;
  if (status === 403) return `${l} refused the post (403): the account may not post this.`;
  if (status === 400) return `${l} refused the post (400): check the text and media, and approve again.`;
  return `${l} refused the post (${status}). Approve again to retry.`;
}

/** A container's state, polled until it can be published. The budget is
 *  the post's: a carousel's items and the carousel share it. */
export async function waitReady(check: () => Promise<Answer>, field: "status" | "status_code", budget: { leftMs: number }): Promise<string> {
  for (let i = 0; ; i++) {
    const r = await check();
    if (tokenDead(r)) return "DEAD";
    const s = r.status === 200 ? String(r.json?.[field] || "") : "";
    if (s === "FINISHED" || s === "PUBLISHED" || s === "ERROR" || s === "EXPIRED") return s;
    const w = metaTiming.waits[Math.min(i, metaTiming.waits.length - 1)];
    if (w > budget.leftMs) return "TIMEOUT";
    await metaTiming.sleep(w);
    budget.leftMs -= w;
  }
}

/** The account's own daily publishing limit at Meta: false when used up. */
async function quotaLeft(r: Answer): Promise<boolean> {
  const d = Array.isArray(r.json?.data) ? r.json.data[0] : null;
  const used = Number(d?.quota_usage);
  const total = Number(d?.config?.quota_total);
  return !(r.status === 200 && Number.isFinite(used) && Number.isFinite(total) && total > 0 && used >= total);
}

/** Threads and Instagram: containers, ready, published, its permalink. */
async function postContainers(env: Env, row: AccountRow, token: string, text: string, items: MediaItem[], waitMs?: number): Promise<Posted> {
  const n = row.network as "threads" | "instagram";
  const label = META_LABEL[n];
  const g = n === "threads" ? THREADS_API.graph : fbGraph(env);
  const auth = await metaAuth(env, n, token);
  const uid = row.account_id;
  const dead = async () => {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(n) };
  };
  const limit = await get(`${g}/${uid}/${n === "threads" ? "threads_publishing_limit" : "content_publishing_limit"}`, { fields: "quota_usage,config", ...auth });
  if (tokenDead(limit)) return dead();
  if (!(await quotaLeft(limit))) return { error: `${label}'s own limit of posts a day for this account is used. Approve again tomorrow.` };

  const urls = await Promise.all(items.map((m) => mediaLink(env, usedIn(row), m)));
  const create = async (params: Record<string, string>): Promise<string | Posted> => {
    const r = await post(`${g}/${uid}/${n === "threads" ? "threads" : "media"}`, { ...params, ...auth });
    if (tokenDead(r)) return dead();
    const id = idOf(r.json?.id);
    if (r.status !== 200 || !ID.test(id)) {
      console.log(`${n} container failed`, r.status);
      return { error: refused(n, r.status === 200 ? 0 : r.status) };
    }
    return id;
  };
  const field = n === "threads" ? "status" : "status_code";
  // One wait limit for the whole post, however many items it has
  const budget = { leftMs: items.some(isVideo) ? (waitMs ?? metaTiming.videoBudgetMs) : metaTiming.imageBudgetMs };
  const ready = async (id: string, video: boolean): Promise<Posted | null> => {
    const s = await waitReady(() => get(`${g}/${id}`, { fields: n === "threads" ? "status,error_message" : "status_code", ...auth }), field, budget);
    if (s === "FINISHED") return null;
    if (s === "DEAD") return dead();
    if (s === "TIMEOUT") return { error: `${label} is still processing the ${video ? "video" : "media"}. Approve again in a few minutes.` };
    if (s === "ERROR") return { error: `${label} couldn't process the media: check its format (${n === "instagram" ? "JPEG; MP4 or MOV with H.264 and AAC" : "JPEG or PNG; MP4 or MOV"}) and size, then propose the post again.` };
    return { error: `${label} let the post expire before it was published. Approve again to retry.` };
  };
  const one = (m: MediaItem, url: string, carousel: boolean): Record<string, string> => {
    const video = isVideo(m);
    const base: Record<string, string> = carousel ? { is_carousel_item: "true" } : {};
    if (n === "threads") return { ...base, media_type: video ? "VIDEO" : "IMAGE", [video ? "video_url" : "image_url"]: url };
    return video ? { ...base, media_type: carousel ? "VIDEO" : "REELS", video_url: url } : { ...base, image_url: url };
  };
  const words = n === "threads" ? "text" : "caption";

  let creation: string;
  let video = false;
  if (!items.length) {
    // Threads only: Instagram always has media (metaMediaCount)
    const c = await create({ media_type: "TEXT", text });
    if (typeof c !== "string") return c;
    creation = c;
  } else if (items.length === 1) {
    video = isVideo(items[0]);
    const c = await create({ ...one(items[0], urls[0], false), [words]: text });
    if (typeof c !== "string") return c;
    creation = c;
  } else {
    const children: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const c = await create(one(items[i], urls[i], true));
      if (typeof c !== "string") return c;
      const wait = await ready(c, isVideo(items[i]));
      if (wait) return wait;
      children.push(c);
    }
    const c = await create({ media_type: "CAROUSEL", children: children.join(","), [words]: text });
    if (typeof c !== "string") return c;
    creation = c;
  }
  const wait = await ready(creation, video);
  if (wait) return wait;

  const pub = await post(`${g}/${uid}/${n === "threads" ? "threads_publish" : "media_publish"}`, { creation_id: creation, ...auth });
  if (tokenDead(pub)) return dead();
  const id = idOf(pub.json?.id);
  if (pub.status !== 200 || !ID.test(id)) {
    console.log(`${n} publish failed`, pub.status);
    return { error: refused(n, pub.status === 200 ? 0 : pub.status) };
  }
  // The post's address: Meta's permalink, else the profile
  const link = await get(`${g}/${id}`, { fields: "permalink", ...auth });
  const permalink = String(link.json?.permalink || "");
  const host = n === "threads" ? /^https:\/\/(www\.)?threads\.(com|net)\/[^\s<>"]{1,300}$/ : /^https:\/\/(www\.)?instagram\.com\/[^\s<>"]{1,300}$/;
  if (link.status === 200 && host.test(permalink)) return { url: permalink, ref: id };
  const { profileUrl } = metaProfileOf(n, row);
  return { url: profileUrl || (n === "threads" ? "https://www.threads.com/" : "https://www.instagram.com/"), ref: id };
}

/** Facebook answers once it has fetched the file */
const PAGE_VIDEO_MS = 5 * 60_000;
/** A Page: /feed (text; a link gets its preview), /photos (one photo) or
 *  /videos (one video, fetched by Facebook from our link). */
async function postPage(env: Env, row: AccountRow, token: string, text: string, items: MediaItem[]): Promise<Posted> {
  const auth = await metaAuth(env, "facebook", token);
  const page = row.account_id;
  const r = items.length && isVideo(items[0])
    ? await post(`${fbGraph(env)}/${page}/videos`, { file_url: await mediaLink(env, usedIn(row), items[0]), description: text, ...auth }, PAGE_VIDEO_MS)
    : items.length
    ? await post(`${fbGraph(env)}/${page}/photos`, { url: await mediaLink(env, usedIn(row), items[0]), message: text, ...auth })
    : await post(`${fbGraph(env)}/${page}/feed`, { message: text, ...auth });
  if (tokenDead(r)) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine("facebook") };
  }
  const id = String(r.json?.post_id || r.json?.id || "");
  if (r.status !== 200 || !/^\d{1,30}(_\d{1,30})?$/.test(id)) {
    console.log("facebook post failed", r.status);
    return { error: refused("facebook", r.status === 200 ? 0 : r.status) };
  }
  return { url: `https://www.facebook.com/${id}`, ref: id };
}

/** Post one text (and its media) from the company's account on a Meta
 *  network (social.ts publishPost has checked the account and the day's
 *  limit). */
export async function publishMeta(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<Posted> {
  const n = row.network as MetaNetwork;
  const media = mediaOf(payload);
  const count = metaMediaCount(n, media);
  if (count) return { error: count };
  const items = await resolveMedia(env, usedIn(row), media, docs);
  if ("error" in items) return items;
  const bad = metaMediaProblem(n, items);
  if (bad) return { error: bad };
  // Compressed before (video-press.ts): Meta fetches that copy
  const sent = videoState(payload);
  if (sent?.key && items.length === 1) items[0].copy = sent.key;
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return token;
  return n === "facebook" ? postPage(env, row, token, text, items) : postContainers(env, row, token, text, items, sent ? VIDEO_WAIT_MS : undefined);
}

/** Before anything is posted: what keeps this card off the network (text,
 *  media count, types and sizes), or null. */
export async function metaPostProblem(env: Env, companyId: string, n: MetaNetwork, text: string, media: string[], docs?: DocLookup): Promise<string | null> {
  const long = metaTooLong(n, text) || metaMediaCount(n, media);
  if (long) return long;
  if (!media.length) return null;
  const items = await resolveMedia(env, companyId, media, docs);
  if ("error" in items) return items.error;
  return metaMediaProblem(n, items);
}

// ---------- Replies, deleting, numbers (social-posts.ts) ----------

/** One reply of a post card: on Threads a reply to the last part
 *  (reply_to_id: the account owns the thread), on a Facebook Page a comment
 *  on the post as the Page (pages_manage_engagement; social.ts
 *  replyModeOf asks for it). Instagram's comments need a permission we
 *  don't ask for. */
export async function metaReply(env: Env, row: AccountRow, chain: string[], text: string): Promise<{ ref: string } | { error: string }> {
  const n = row.network as MetaNetwork;
  const parent = chain[chain.length - 1] || "";
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return token;
  const dead = async () => {
    await markReconnect(env.DB, row);
    return { error: reconnectLine(n) };
  };
  if (n === "facebook") {
    const root = chain[0] || "";
    if (!/^\d{1,30}(_\d{1,30})?$/.test(root)) return { error: "Facebook: the post to comment on isn't known." };
    const r = await post(`${fbGraph(env)}/${root}/comments`, { message: text, ...(await metaAuth(env, n, token)) });
    if (tokenDead(r)) return dead();
    const id = String(r.json?.id || "");
    if (r.status !== 200 || !/^\d{1,30}(_\d{1,30})?$/.test(id)) return { error: refused(n, r.status === 200 ? 0 : r.status) };
    return { ref: id };
  }
  if (n !== "threads") return { error: `${META_LABEL[n]} takes no replies here.` };
  if (!ID.test(parent)) return { error: "Threads: the post to reply to isn't known." };
  const g = THREADS_API.graph;
  const c = await post(`${g}/${row.account_id}/threads`, { media_type: "TEXT", text, reply_to_id: parent, access_token: token });
  if (tokenDead(c)) return dead();
  const cid = idOf(c.json?.id);
  if (c.status !== 200 || !ID.test(cid)) return { error: refused(n, c.status === 200 ? 0 : c.status) };
  const s = await waitReady(() => get(`${g}/${cid}`, { fields: "status", access_token: token }), "status", { leftMs: metaTiming.imageBudgetMs });
  if (s === "DEAD") return dead();
  if (s !== "FINISHED") return { error: "Threads didn't get the reply ready. Approve again to retry." };
  const pub = await post(`${g}/${row.account_id}/threads_publish`, { creation_id: cid, access_token: token });
  if (tokenDead(pub)) return dead();
  const id = idOf(pub.json?.id);
  if (pub.status !== 200 || !ID.test(id)) return { error: refused(n, pub.status === 200 ? 0 : pub.status) };
  return { ref: id };
}

/** Posting on Threads, Instagram and a Facebook Page (post-adapters.ts): a
 *  card's thread is a chain on Threads, its first comment a comment on a
 *  Page that granted commenting (pages_manage_engagement); on Instagram
 *  both join the text. */
const metaPost = (network: MetaNetwork, replyMode?: PostAdapter["replyMode"]): PostAdapter => ({
  network,
  problem: async (c) => {
    const id = await c.companyId();
    return id ? metaPostProblem(c.env, id, network, c.text, mediaOf(c.payload), c.docs) : null;
  },
  publish: (env, row, text, payload, docs) => publishMeta(env, row, text, payload, docs),
  video: { limits: () => META_VIDEO[network] },
  tooLong: (text) => metaTooLong(network, text),
  replyMode,
  reply: metaReply,
  replyProblem: async (c) => ((await c.companyId()) ? metaTooLong(network, c.text) : null)
});
export const threadsPost = metaPost("threads", () => "chain");
export const instagramPost = metaPost("instagram");
export const facebookPost = metaPost("facebook", async (row) => {
  const r = await row();
  return r && hasMetaScope(r, "pages_manage_engagement") ? "comment" : null;
});

/** Delete a post (and its replies: refs, the post's first) on a Meta
 *  network: a Page's post (pages_manage_posts: its comments go with it);
 *  Threads only with threads_delete granted. Instagram's API deletes
 *  nothing. */
export async function metaDelete(env: Env, row: AccountRow, refs: string[]): Promise<{ ok: true } | { error: string }> {
  const n = row.network as MetaNetwork;
  if (n === "instagram") return { error: "Instagram's API can't delete posts: delete it in the Instagram app." };
  if (n === "threads" && !String(row.scopes || "").split(/[\s,]+/).includes("threads_delete")) {
    return { error: "Threads deletes posts only with the threads_delete permission, which this connection wasn't asked for: delete it in the Threads app." };
  }
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return token;
  const ids = n === "facebook" ? refs.slice(0, 1) : [...refs].reverse();
  for (const id of ids) {
    if (!/^\d{1,30}(_\d{1,30})?$/.test(id)) return { error: `${META_LABEL[n]}: this post's id isn't known.` };
    const auth = await metaAuth(env, n, token);
    const r = await call(`${n === "facebook" ? fbGraph(env) : THREADS_API.graph}/${id}?${new URLSearchParams(auth)}`, { method: "DELETE", headers: { Accept: "application/json" } });
    if (tokenDead(r)) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine(n) };
    }
    // Gone already counts as deleted
    if (!(r.status === 200 && r.json?.success !== false) && r.status !== 404) return { error: `${META_LABEL[n]} didn't delete it (${r.status || "no answer"}).` };
  }
  return { ok: true };
}

/** A post's numbers on a Meta network, where the connection may read them:
 *  Instagram's likes and comments (instagram_basic), its views with
 *  instagram_manage_insights; a Page post's reactions,
 *  comments and shares (pages_read_engagement), its views with
 *  read_insights; Threads' only with threads_manage_insights. null: none
 *  readable. */
export async function metaStats(env: Env, row: AccountRow, ref: string): Promise<Record<string, number> | null | { error: string }> {
  const n = row.network as MetaNetwork;
  const has = (s: string) => String(row.scopes || "").split(/[\s,]+/).includes(s);
  if (!/^\d{1,30}(_\d{1,30})?$/.test(ref)) return null;
  if (n === "threads" && !has("threads_manage_insights")) return null;
  const token = await metaAccessToken(env, row);
  if (typeof token !== "string") return token;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
  const out: Record<string, number> = {};
  const insights = (json: any) => {
    for (const m of Array.isArray(json?.data) ? json.data : []) {
      const v = num(m?.values?.[0]?.value ?? m?.total_value?.value);
      if (typeof m?.name === "string" && v !== undefined) out[m.name] = v;
    }
  };
  if (n === "threads") {
    const r = await get(`${THREADS_API.graph}/${ref}/insights`, { metric: "views,likes,replies,reposts,quotes,shares", access_token: token });
    if (r.status !== 200) return { error: `Threads didn't give the numbers (${r.status || "no answer"}).` };
    insights(r.json);
    return { ...(out.views !== undefined ? { views: out.views } : {}), ...(out.likes !== undefined ? { likes: out.likes } : {}), ...(out.replies !== undefined ? { comments: out.replies } : {}), ...(out.reposts !== undefined || out.quotes !== undefined || out.shares !== undefined ? { shares: (out.reposts || 0) + (out.quotes || 0) + (out.shares || 0) } : {}) };
  }
  const auth = await metaAuth(env, n, token);
  if (n === "instagram") {
    const r = await get(`${fbGraph(env)}/${ref}`, { fields: "like_count,comments_count", ...auth });
    if (r.status !== 200) return { error: `Instagram didn't give the numbers (${r.status || "no answer"}).` };
    const stats: Record<string, number> = {};
    if (num(r.json?.like_count) !== undefined) stats.likes = r.json.like_count;
    if (num(r.json?.comments_count) !== undefined) stats.comments = r.json.comments_count;
    if (has("instagram_manage_insights")) {
      const i = await get(`${fbGraph(env)}/${ref}/insights`, { metric: "views,shares", ...auth });
      if (i.status === 200) {
        insights(i.json);
        if (out.views !== undefined) stats.views = out.views;
        if (out.shares !== undefined) stats.shares = out.shares;
      }
    }
    return stats;
  }
  const r = await get(`${fbGraph(env)}/${ref}`, { fields: "reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares", ...auth });
  if (r.status !== 200) return { error: `Facebook didn't give the numbers (${r.status || "no answer"}).` };
  const stats: Record<string, number> = {};
  if (num(r.json?.reactions?.summary?.total_count) !== undefined) stats.likes = r.json.reactions.summary.total_count;
  if (num(r.json?.comments?.summary?.total_count) !== undefined) stats.comments = r.json.comments.summary.total_count;
  stats.shares = num(r.json?.shares?.count) ?? 0;
  if (has("read_insights")) {
    const i = await get(`${fbGraph(env)}/${ref}/insights`, { metric: "post_impressions", ...auth });
    if (i.status === 200) {
      insights(i.json);
      if (out.post_impressions !== undefined) stats.views = out.post_impressions;
    }
  }
  return stats;
}

// ---------- Meta's deauthorize and data deletion callbacks ----------

/** How old a signed_request's issued_at may be (a replayed old one is refused) */
export const SIGNED_REQUEST_MAX_AGE_S = 86400;

/** A signed_request (base64url signature "." base64url JSON payload)
 *  checked with an app secret: its user id, or null. One whose issued_at
 *  (seconds) is more than a day old, or a day ahead, is refused; Meta
 *  doesn't always send it, so one without it passes on the signature. */
export async function verifySignedRequest(secret: string, signed: string, nowMs = Date.now()): Promise<{ userId: string; issuedAt?: number } | null> {
  const dot = signed.indexOf(".");
  if (dot < 1 || signed.length > 8192) return null;
  const sig = signed.slice(0, dot).replace(/=+$/, "");
  const payload = signed.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(sig) || !/^[A-Za-z0-9_-]+=*$/.test(payload)) return null;
  if (!timingSafeEqual(b64url(await hmac(secret, payload)), sig)) return null;
  try {
    const d = JSON.parse(new TextDecoder().decode(fromB64url(payload.replace(/=+$/, ""))));
    if (String(d?.algorithm || "").toUpperCase() !== "HMAC-SHA256") return null;
    const userId = idOf(d.user_id);
    if (!ID.test(userId)) return null;
    if (d.issued_at !== undefined && d.issued_at !== null) {
      const at = Number(d.issued_at);
      if (!Number.isFinite(at) || Math.abs(nowMs / 1000 - at) > SIGNED_REQUEST_MAX_AGE_S) return null;
    }
    return { userId, issuedAt: typeof d.issued_at === "number" ? d.issued_at : undefined };
  } catch {
    return null;
  }
}

/** Meta says a user removed the app or asks for their data to go: every
 *  stored account of theirs on the networks whose app secret signed it is
 *  deleted (and Page choices). networks: those an account was deleted on
 *  (the Meta app signs for Pages and Instagram alike; none: nothing of that
 *  user was stored). company_id: a person's scope for a personal account
 *  (personal.ts). null: no app of ours signed it. */
export async function metaUserGone(env: Env, signed: string): Promise<{ networks: MetaNetwork[]; userId: string; companies: { company_id: string; network: MetaNetwork; account_id: string; account_key: string }[] } | null> {
  const signedFor: MetaNetwork[] = [];
  let userId = "";
  for (const n of META_NETWORKS) {
    const k = appKeys(env, n);
    const v = k ? await verifySignedRequest(k.secret, signed) : null;
    if (v) {
      signedFor.push(n);
      userId = v.userId;
    }
  }
  if (!signedFor.length) return null;
  const companies: { company_id: string; network: MetaNetwork; account_id: string; account_key: string }[] = [];
  for (const n of signedFor) {
    // Facebook: the user (owner_id), never a Page id; Threads and Instagram: either id (Instagram is signed by the Meta app too)
    const stmt =
      n === "facebook"
        ? env.DB.prepare(`DELETE FROM social_account WHERE network = ? AND owner_id = ? RETURNING company_id, network, account_id, account_key`).bind(n, userId)
        : env.DB.prepare(`DELETE FROM social_account WHERE network = ? AND (owner_id = ? OR account_id = ?) RETURNING company_id, network, account_id, account_key`).bind(n, userId, userId);
    const { results } = await stmt.all<{ company_id: string; network: MetaNetwork; account_id: string; account_key: string }>();
    for (const r of results || []) await forgetMetaInbox(env.DB, { companyId: r.company_id, network: n, accountId: r.account_id });
    companies.push(...(results || []).map((r) => ({ company_id: r.company_id, network: r.network, account_id: r.account_id, account_key: r.account_key })));
    await env.DB.prepare(`DELETE FROM social_page_choice WHERE network = ? AND owner_id = ?`).bind(n, userId).run();
  }
  return { networks: META_NETWORKS.filter((n) => companies.some((c) => c.network === n)), userId, companies };
}

/** The confirmation code of a deletion (alphanumeric, signed): when and
 *  on which networks an account was deleted (none: nothing was stored). The
 *  status page checks it; nothing is stored. */
export async function deletionCode(secret: string, at: number, networks: MetaNetwork[]): Promise<string> {
  const body = at.toString(36).padStart(9, "0") + networks.map((n) => n[0]).join("");
  return body + hex(await hmac(secret, "social-meta-deletion:" + body)).slice(0, 20);
}
export async function readDeletionCode(secret: string, code: string): Promise<{ at: number; networks: MetaNetwork[] } | null> {
  if (!/^[0-9a-z]{9}[tif]{0,3}[0-9a-f]{20}$/.test(code)) return null;
  const body = code.slice(0, -20);
  if (!timingSafeEqual(hex(await hmac(secret, "social-meta-deletion:" + body)).slice(0, 20), code.slice(-20))) return null;
  const networks = [...body.slice(9)].map((c) => META_NETWORKS.find((n) => n[0] === c)!).filter(Boolean);
  return { at: parseInt(body.slice(0, 9), 36), networks };
}
