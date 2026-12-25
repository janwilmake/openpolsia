// Mastodon for first-party social posting (social.ts has the tools and the
// other networks; social-connect.ts the link pages). As Mastodon documents
// it (docs.joinmastodon.org: methods/apps, methods/oauth, methods/statuses,
// methods/media, methods/instance):
//
// - No central developer app: each server (instance) needs one. The first
//   founder to connect an account on a server makes us register "Firmkit"
//   there (POST /api/v1/apps, both brands' /connect/mastodon/callback as
//   redirect URIs, the scopes below); its client id and sealed secret are
//   kept per server in D1 (social_mastodon_app, migration 0058) for every
//   company after, checked before each sign-in (a client-credentials token:
//   a server that forgot it gets a new registration, once). Rows are never
//   overwritten, and each account keeps the client id its token was given
//   to, so it stays revocable. A company registers at most APPS_PER_DAY new
//   servers a day.
// - The founder types the server (e.g. mastodon.social) on our connect
//   page, like Bluesky's form; then OAuth at that server: PKCE S256 when the
//   server says it supports it (/.well-known/oauth-authorization-server,
//   Mastodon 4.3+), else without (the single-use state, bound to the
//   founder and the link, and the client secret still protect it).
//   verify_credentials says who signed in. Mastodon's tokens don't expire;
//   the access token is sealed (social.ts saveAccount), the server kept in
//   social_account.pds. Disconnect, replace and delete revoke it
//   (/oauth/revoke).
// - Posting (only on the founder's approval): POST /api/v1/statuses, with
//   images or videos (payload.media) uploaded first (POST /api/v2/media,
//   a multipart body streamed from R2 with its length announced: a video
//   never sits in the company DO's memory) and polled until processed
//   (GET /api/v1/media/:id: 206 while it runs).
//   The text limit is the server's own (/api/v2/instance:
//   configuration.statuses.max_characters, else 500; links count
//   characters_reserved_per_url, a mention @user@server counts @user), as
//   are its media types, sizes and count.
// - The server is a host the founder typed: only a public DNS name over
//   https (no IP address, port, localhost or private name: net-guard.ts
//   hostBlockReason, the rules of Bluesky's PDS), every URL built from it,
//   redirects never followed, every answer read up to a size and a time.
// - What a server answers is outside text: only ids and usernames that
//   match a pattern and a cleaned display name (wrapped by social.ts for
//   the agent) are kept; a failure says our own words and the HTTP status.
import { open, seal } from "../../platform/secrets";
import { hostBlockReason, readCapped } from "../../platform/net-guard";
import { reserveDailyLimit } from "../../platform/caps";
import { ALL_BRANDS, BRANDS, siteHostsOf } from "../../platform/brand";
import { sha256Hex } from "../../platform/encode";
import { FilesError, ScopedFiles, parseFilesTarget } from "../files/files";
import { companyTier } from "../../platform/plan";
import { resolveMedia, type DocLookup, type MediaItem } from "./social-meta";
import type { Env } from "../../platform/types";
import { usedIn } from "./personal";
import type { AccountRow, Profile, Tokens } from "./social";
import { mediaOf } from "./social-http";
import type { PostAdapter } from "./post-adapters";
import { H264, HEVC, VIDEO_WAIT_MS, videoState, type VideoLimits } from "./video-types";

/** read:notifications: the social inbox (inbox-mastodon.ts,
 *  from December 2026). Our apps registered before with fewer scopes stay
 *  for their accounts' tokens (revoking), but new sign-ins use an app
 *  registered with these (appOf: the scopes kept with its redirect URIs);
 *  accounts connected before connect again for the inbox (its note says so). */
export const MASTODON_SCOPES = "write:statuses write:media read:accounts read:notifications";
export const MASTODON_CLIENT_NAME = "Firmkit";
export const MASTODON_WEBSITE = `https://${BRANDS.firmkit.siteDomain}`;
/** New servers a company may register our app on per UTC day, and sign-ins it may start */
export const APPS_PER_DAY = 10;
export const SIGNINS_PER_DAY = 30;
/** Mastodon's own default limit, when a server doesn't say */
export const MASTODON_DEFAULT_CHARS = 500;
const MB = 1024 * 1024;
/** The most bytes of one image or video we send (streamed from R2, never
 *  held in memory; still capped); a server's own limit applies when it is
 *  lower */
export const MASTODON_MAX_UPLOAD = 40 * MB;
/** ... and of a video, on a server that says it takes that much */
const MASTODON_MAX_VIDEO = 500_000_000;
/** An answer's JSON is read up to this size */
const JSON_MAX = 256 * 1024;
/** The media types we send (a server may take fewer: its supported_mime_types) */
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "video/mp4", "video/quicktime", "video/webm"];
const CALLBACK = "/connect/mastodon/callback";
/** The app's secrets are the platform's, not a company's: sealed under this */
const APP_SEAL_SCOPE = "platform:mastodon-app";

/** Timing (tests shorten it): each request's limit, and the waits for
 *  media processing within a post's budget */
export const mastodonTiming = {
  fetchMs: 15_000,
  uploadMs: 120_000,
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  waits: [1000, 2000, 3000, 5000, 5000, 10_000, 10_000, 15_000, 15_000],
  imageBudgetMs: 30_000,
  videoBudgetMs: 120_000
};

// ---------- The server's host ----------

const HOST = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A Mastodon server as the founder typed it (mastodon.social,
 *  https://mastodon.social/, @you@mastodon.social): its host name, or null
 *  when it isn't a public DNS name reachable over https on the usual port. */
export function mastodonHost(v: unknown): string | null {
  let s = String(v ?? "").trim().toLowerCase();
  if (!s || s.length > 300) return null;
  const handle = s.match(/^@?[a-z0-9_.-]+@([^@\s/]+)$/);
  if (handle) s = handle[1];
  if (s.startsWith("https://")) s = s.slice(8);
  s = s.replace(/\/+$/, "");
  // Another scheme (http:), credentials, a port or a path fail the pattern
  if (!HOST.test(s) || hostBlockReason(s)) return null;
  return s;
}
const origin = (host: string) => `https://${host}`;

// ---------- Requests ----------

interface Answer {
  status: number;
  json: any;
}
/** One request to a server: its status (0: no answer) and JSON (read up to
 *  JSON_MAX). Never follows a redirect, never throws; logs the host only. */
export async function call(url: string, init: RequestInit = {}, ms = mastodonTiming.fetchMs): Promise<Answer> {
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(ms) });
    let json: any = null;
    try {
      const bytes = await readCapped(res, JSON_MAX);
      json = bytes.byteLength ? JSON.parse(new TextDecoder().decode(bytes)) : null;
    } catch {}
    return { status: res.status, json };
  } catch (e) {
    console.log("mastodon request failed", new URL(url).host, String((e as Error)?.name || "error").slice(0, 60));
    return { status: 0, json: null };
  }
}
const accept = { Accept: "application/json" };
export const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: "application/json" });
const formPost = (o: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", ...headers },
  body: new URLSearchParams(o)
});

// ---------- The server's rules ----------

export interface InstanceInfo {
  maxChars: number;
  urlChars: number;
  maxMedia: number;
  /** The media types the server takes (null: it doesn't say) */
  types: string[] | null;
  imageMax: number | null;
  videoMax: number | null;
}
const DEFAULT_INFO: InstanceInfo = { maxChars: MASTODON_DEFAULT_CHARS, urlChars: 23, maxMedia: 4, types: null, imageMax: null, videoMax: null };
const int = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= max ? v : null);

/** The server's limits (/api/v2/instance; /api/v1/instance for servers
 *  older than Mastodon 4.0), or null when it doesn't answer as Mastodon does. */
export async function instanceInfo(host: string): Promise<InstanceInfo | null> {
  let r = await call(`${origin(host)}/api/v2/instance`, { headers: accept });
  let c = r.status === 200 && r.json && typeof r.json === "object" ? r.json.configuration : undefined;
  let legacyChars: unknown;
  if (r.status !== 200 || !r.json || typeof r.json !== "object") {
    r = await call(`${origin(host)}/api/v1/instance`, { headers: accept });
    if (r.status !== 200 || !r.json || typeof r.json !== "object" || typeof r.json.uri !== "string") return null;
    c = r.json.configuration;
    // Pleroma and others say it here
    legacyChars = r.json.max_toot_chars;
  }
  const s = c?.statuses || {};
  const m = c?.media_attachments || {};
  const types = Array.isArray(m.supported_mime_types) ? m.supported_mime_types.filter((t: unknown) => typeof t === "string").map((t: string) => t.toLowerCase()).slice(0, 200) : null;
  return {
    maxChars: int(s.max_characters, 1_000_000) ?? int(legacyChars, 1_000_000) ?? MASTODON_DEFAULT_CHARS,
    urlChars: int(s.characters_reserved_per_url, 1000) ?? 23,
    maxMedia: int(s.max_media_attachments, 100) ?? 4,
    types,
    imageMax: int(m.image_size_limit, 10_000 * MB),
    videoMax: int(m.video_size_limit, 10_000 * MB)
  };
}

// ---------- Our app on each server ----------

/** The redirect URIs registered on every server: each brand's site (its
 *  former ones too: firmkit.cc), and this one's when it is another
 *  (wrangler dev) */
export function mastodonRedirectUris(redirectUri: string): string[] {
  const all = ALL_BRANDS.flatMap(siteHostsOf).map((d) => `https://${d}${CALLBACK}`);
  return all.includes(redirectUri) ? all : [...all, redirectUri];
}
/** Sealed per server and client: each app row's secret is bound to both */
const appSealName = (host: string, clientId: string) => `social:mastodon:app:${host}:${clientId}`;

interface App {
  clientId: string;
  secret: string;
}
interface AppRow {
  client_id: string;
  secret_enc: string;
  redirect_uris: string;
}
/** The scopes of apps registered before the inbox (their rows keep a bare list of redirect URIs) */
const FIRST_SCOPES = "write:statuses write:media read:accounts";
async function appOf(env: Env, host: string, row: AppRow | null): Promise<(App & { redirectUris: string[]; scopes: string }) | null> {
  if (!row) return null;
  const secret = await open(env.BETTER_AUTH_SECRET, APP_SEAL_SCOPE, appSealName(host, row.client_id), row.secret_enc);
  if (!secret) return null;
  // A list (registered before the inbox: FIRST_SCOPES), or {uris, scopes}
  let kept: any = [];
  try {
    kept = JSON.parse(row.redirect_uris);
  } catch {}
  const uris = Array.isArray(kept) ? kept : Array.isArray(kept?.uris) ? kept.uris : [];
  const scopes = !Array.isArray(kept) && typeof kept?.scopes === "string" ? kept.scopes : FIRST_SCOPES;
  return { clientId: row.client_id, secret, redirectUris: uris.map(String), scopes };
}

/** One of our apps on a server, by its client id (the one an account or a
 *  sign-in was made with: rows are never overwritten, so an old account's
 *  token stays revocable with its own app). */
async function appById(env: Env, host: string, clientId: string): Promise<App | null> {
  return appOf(
    env,
    host,
    await env.DB.prepare(`SELECT client_id, secret_enc, redirect_uris FROM social_mastodon_app WHERE instance = ? AND client_id = ?`).bind(host, clientId).first<AppRow>()
  );
}

/** The app new sign-ins on a server use: the newest one the server hasn't
 *  refused that knows this redirect URI. */
async function currentApp(env: Env, host: string, redirectUri: string): Promise<App | null> {
  const { results } = await env.DB.prepare(
    `SELECT client_id, secret_enc, redirect_uris FROM social_mastodon_app WHERE instance = ? AND invalid_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 10`
  )
    .bind(host)
    .all<AppRow>();
  for (const row of results || []) {
    const app = await appOf(env, host, row);
    // Only one registered with the scopes asked now (an older one can't grant more)
    if (app && app.redirectUris.includes(redirectUri) && app.scopes === MASTODON_SCOPES) return app;
  }
  return null;
}

/** The server refused this client (invalid_client): never offered again. */
async function markInvalid(env: Env, host: string, clientId: string): Promise<void> {
  await env.DB.prepare(`UPDATE social_mastodon_app SET invalid_at = ? WHERE instance = ? AND client_id = ? AND invalid_at IS NULL`).bind(Date.now(), host, clientId).run();
}
const invalidClient = (r: Answer) => r.json?.error === "invalid_client" || r.status === 401;

/** Whether the server still knows our app: a client-credentials token
 *  (revoked at once). Only a clear refusal (401, invalid_client) says no;
 *  no answer or any other error counts as yes (the sign-in finds out). */
async function appKnown(host: string, app: App): Promise<boolean> {
  const r = await call(`${origin(host)}/oauth/token`, formPost({ grant_type: "client_credentials", client_id: app.clientId, client_secret: app.secret, scope: "read:accounts" }));
  if (r.status === 200 && typeof r.json?.access_token === "string" && r.json.access_token.length <= 4096) await revokeWith(host, app, r.json.access_token);
  return !invalidClient(r);
}

const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;

/** Register our app on a server (within the company's daily limit). The row
 *  is inserted, never replacing another (two sign-ins registering at once
 *  each keep their own), then read back. */
async function registerApp(env: Env, companyId: string, host: string, redirectUri: string): Promise<App | { error: string }> {
  if (!(await reserveDailyLimit(env.DB, `mastodon_apps:${companyId}`, APPS_PER_DAY))) {
    return { error: `This company connected ${APPS_PER_DAY} new Mastodon servers today, the most a day (UTC). Try again tomorrow.` };
  }
  const uris = mastodonRedirectUris(redirectUri);
  // Newline-separated: every Mastodon version takes several URIs this way
  const r = await call(`${origin(host)}/api/v1/apps`, formPost({ client_name: MASTODON_CLIENT_NAME, redirect_uris: uris.join("\n"), scopes: MASTODON_SCOPES, website: MASTODON_WEBSITE }));
  const id = r.json?.client_id;
  const secret = r.json?.client_secret;
  if (r.status !== 200 || typeof id !== "string" || !CREDENTIAL.test(id) || typeof secret !== "string" || !CREDENTIAL.test(secret)) {
    console.log("mastodon app registration failed", host, r.status);
    return { error: `${host} didn't let us register our app (${r.status || "no answer"}). Is it a Mastodon server?` };
  }
  await env.DB.prepare(
    `INSERT INTO social_mastodon_app (instance, client_id, secret_enc, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(instance, client_id) DO NOTHING`
  )
    .bind(host, id, await seal(env.BETTER_AUTH_SECRET, APP_SEAL_SCOPE, appSealName(host, id), secret), JSON.stringify({ uris, scopes: MASTODON_SCOPES }), new Date().toISOString())
    .run();
  return (await appById(env, host, id)) || { error: `Our app on ${host} couldn't be kept. Try again.` };
}

/** Our app on this server for this redirect URI: the newest kept one the
 *  server still knows, else a new registration (a stale one, refused by
 *  the server, is marked and registered again, once). */
async function serverApp(env: Env, companyId: string, host: string, redirectUri: string): Promise<App | { error: string }> {
  const kept = await currentApp(env, host, redirectUri);
  if (kept) {
    if (await appKnown(host, kept)) return kept;
    console.log("mastodon app refused by its server", host);
    await markInvalid(env, host, kept.clientId);
  }
  return registerApp(env, companyId, host, redirectUri);
}

/** Whether the server takes PKCE S256 (Mastodon 4.3+ says so in its metadata) */
async function supportsPkce(host: string): Promise<boolean> {
  const r = await call(`${origin(host)}/.well-known/oauth-authorization-server`, { headers: accept });
  const methods = r.json?.code_challenge_methods_supported;
  return r.status === 200 && Array.isArray(methods) && methods.includes("S256");
}

/** Before the founder goes to the server: it answers as Mastodon, our app
 *  is there, and whether it takes PKCE. */
export async function mastodonPrepare(env: Env, companyId: string, host: string, redirectUri: string): Promise<{ clientId: string; pkce: boolean } | { error: string }> {
  const info = await instanceInfo(host);
  if (!info) return { error: `${host} doesn't answer as a Mastodon server. Check the address (e.g. mastodon.social).` };
  const app = await serverApp(env, companyId, host, redirectUri);
  if ("error" in app) return app;
  return { clientId: app.clientId, pkce: await supportsPkce(host) };
}

/** The server's sign-in for this state (and PKCE challenge, when it takes one). */
export function mastodonAuthorizeUrl(host: string, clientId: string, redirectUri: string, state: string, challenge: string | null): string {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: MASTODON_SCOPES, state });
  if (challenge) {
    q.set("code_challenge", challenge);
    q.set("code_challenge_method", "S256");
  }
  return `${origin(host)}/oauth/authorize?${q}`;
}

// ---------- Sign-in ----------

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const USERNAME = /^[A-Za-z0-9_.-]{1,64}$/;
const cleanName = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim().slice(0, 100) : "") || undefined;

/** The code for a token at the server, and who signed in. */
export async function mastodonSignIn(
  env: Env,
  host: string,
  clientId: string,
  code: string,
  redirectUri: string,
  verifier: string | null
): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  // The app this sign-in was started with (the code is bound to it)
  const app = await appById(env, host, clientId);
  if (!app) return { error: `Our app on ${host} is gone: open the link again.` };
  const r = await call(
    `${origin(host)}/oauth/token`,
    formPost({
      grant_type: "authorization_code",
      code,
      client_id: app.clientId,
      client_secret: app.secret,
      redirect_uri: redirectUri,
      ...(verifier ? { code_verifier: verifier } : {})
    })
  );
  const access = r.json?.access_token;
  if (r.status !== 200 || typeof access !== "string" || !access || access.length > 4096) {
    console.log("mastodon token exchange failed", host, r.status);
    if (r.json?.error === "invalid_client") {
      // The server forgot our app: the next sign-in registers a new one
      await markInvalid(env, host, app.clientId);
      return { error: `Mastodon (${host}) no longer knows our app: open the link again (it registers it anew).` };
    }
    return { error: `Mastodon (${host}) didn't give a token (${r.status || "no answer"}).` };
  }
  const tokens: Tokens = { access, scopes: typeof r.json.scope === "string" ? r.json.scope.slice(0, 300) : undefined, clientId: app.clientId };
  const revoke = () => revokeWith(host, app, access);
  if (tokens.scopes && !tokens.scopes.split(/\s+/).includes("write:statuses")) {
    await revoke();
    return { error: `Mastodon (${host}) didn't allow posting: connect again and allow it.` };
  }
  const me = await call(`${origin(host)}/api/v1/accounts/verify_credentials`, { headers: bearer(access) });
  const id = me.json?.id;
  const username = me.json?.username;
  if (me.status !== 200 || typeof id !== "string" || !ACCOUNT_ID.test(id) || typeof username !== "string" || !USERNAME.test(username)) {
    await revoke();
    return { error: `Mastodon (${host}) didn't say who signed in (${me.status || "no answer"}).` };
  }
  return { profile: { id, handle: `${username}@${host}`, name: cleanName(me.json.display_name) }, tokens };
}

async function revokeWith(host: string, app: App, token: string): Promise<void> {
  await call(`${origin(host)}/oauth/revoke`, formPost({ client_id: app.clientId, client_secret: app.secret, token }));
}

/** Revoke a token at its server with the app it was given to (best
 *  effort: the row is gone already). */
export async function revokeMastodon(env: Env, pds: string | null | undefined, clientId: string | null | undefined, token: string): Promise<void> {
  const host = mastodonHost(pds);
  const app = host && clientId ? await appById(env, host, clientId).catch(() => null) : null;
  if (host && app) await revokeWith(host, app, token);
}

// ---------- What listSocialAccounts shows ----------

/** The handle (user@server) and its profile, from a stored account. */
export function mastodonProfileOf(row: Pick<AccountRow, "handle" | "pds">): { handle: string | null; profileUrl: string | null } {
  const host = mastodonHost(row.pds);
  const m = String(row.handle || "").match(/^([A-Za-z0-9_.-]{1,64})@([a-z0-9.-]{3,253})$/);
  if (!host || !m || m[2] !== host) return { handle: null, profileUrl: host ? origin(host) : null };
  return { handle: m[0], profileUrl: `${origin(host)}/@${m[1]}` };
}

// ---------- Text and media rules ----------

function graphemes(text: string): number {
  try {
    return [...new Intl.Segmenter().segment(text)].length;
  } catch {
    return [...text].length;
  }
}

/** Mastodon's length: a link counts urlChars, a mention @user@server counts
 *  @user, the rest in characters (graphemes). */
export function mastodonLength(text: string, urlChars = 23): number {
  let links = 0;
  const rest = text
    .replace(/https?:\/\/[^\s]+/gi, () => {
      links++;
      return "";
    })
    .replace(/(^|[^\p{L}\p{N}_/])@([\p{L}\p{N}_.-]+)@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, "$1@$2");
  return graphemes(rest) + links * urlChars;
}

/** Why a text can't go on this server as it is, or null. */
export function mastodonTooLong(text: string, info: Pick<InstanceInfo, "maxChars" | "urlChars"> = DEFAULT_INFO): string | null {
  const n = mastodonLength(text, info.urlChars);
  return n > info.maxChars
    ? `Too long for Mastodon: ${n} of ${info.maxChars} characters on this server (a link counts ${info.urlChars}). Shorten the text (decideApproval text) and approve again.`
    : null;
}

const isVideo = (type: string) => type.startsWith("video/");

/** Why this many media can't go on this server, or null (checked before they are looked up) */
const tooMany = (count: number, info: InstanceInfo) => (count > info.maxMedia ? `This Mastodon server takes at most ${info.maxMedia} images or videos in a post: propose it again with fewer.` : null);

/** The most bytes of this medium the server (and we) take */
const maxBytes = (type: string, info: InstanceInfo) => (isVideo(type) ? Math.min(MASTODON_MAX_VIDEO, info.videoMax ?? MASTODON_MAX_UPLOAD) : Math.min(MASTODON_MAX_UPLOAD, info.imageMax ?? MASTODON_MAX_UPLOAD));

/** The videos this account's server takes */
async function mastodonVideo(row: AccountRow): Promise<VideoLimits> {
  const host = mastodonHost(row.pds);
  const info = (host && (await instanceInfo(host))) || DEFAULT_INFO;
  return { types: MEDIA_TYPES.filter((t) => isVideo(t) && (!info.types || info.types.includes(t))), codecs: [...H264, ...HEVC], maxBytes: maxBytes("video/mp4", info), note: " on this server" };
}

/** Why these media can't go on this server (count, types, sizes), or null. */
export function mastodonMediaProblem(items: MediaItem[], info: InstanceInfo): string | null {
  const many = tooMany(items.length, info);
  if (many) return many;
  if (items.some((m) => isVideo(m.contentType)) && items.length > 1) return "Mastodon takes one video alone, or images only: propose it again with the video by itself.";
  for (const m of items) {
    // A video: social-video.ts planVideo looked at it
    if (isVideo(m.contentType)) continue;
    const name = m.path.split("/").pop();
    const ok = MEDIA_TYPES.includes(m.contentType) && (!info.types || info.types.includes(m.contentType));
    if (!ok) return `${name} (${m.contentType}): this Mastodon server takes ${(info.types ? MEDIA_TYPES.filter((t) => info.types!.includes(t)) : MEDIA_TYPES).map((t) => t.split("/")[1].toUpperCase()).join(", ")}.`;
    const max = maxBytes(m.contentType, info);
    if (m.size > max) return `${name}: Mastodon here takes images up to ${Math.floor(max / MB)} MB.`;
  }
  return null;
}

const apiPath = (path: string) => "/" + path.split("/").map(encodeURIComponent).join("/");

/** One medium as it is sent: an image document's bytes (small: base64 in
 *  the company DO), or a file's R2 stream (never read into memory), with
 *  its size checked again now against max. */
type MediaSource = { size: number; bytes: Uint8Array<ArrayBuffer> } | { size: number; stream: ReadableStream<Uint8Array> };
async function mediaSource(env: Env, companyId: string, m: MediaItem, max: number, docs?: DocLookup): Promise<MediaSource | { error: string }> {
  const name = m.path.split("/").pop();
  const tooBig = { error: `${name}: Mastodon here takes ${isVideo(m.contentType) ? "videos" : "images"} up to ${Math.floor(max / MB)} MB.` };
  if (m.kind === "doc") {
    const d = docs?.(m.path);
    if (!d) return { error: `payload.media: ${m.path} is gone.` };
    if (d.size > max) return tooBig;
    const bytes = Uint8Array.from(atob(d.base64), (c) => c.charCodeAt(0));
    return { size: bytes.byteLength, bytes };
  }
  const t = parseFilesTarget(apiPath(m.path));
  if ("error" in t || t.folder || !env.FILES) return { error: `payload.media: ${m.path} isn't a file.` };
  try {
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companies: env.COMPANY_DO, companyId, tier: await companyTier(env, companyId), scope: t.scope });
    const f = await files.get(t.path);
    if (!f) return { error: `payload.media: ${m.path} is gone.` };
    // The file may have changed since it was checked
    if (f.size > max || !f.body) {
      await f.body?.cancel().catch(() => {});
      return f.size > max ? tooBig : { error: `payload.media: ${m.path} is empty.` };
    }
    return { size: f.size, stream: f.body as ReadableStream<Uint8Array> };
  } catch (e) {
    if (e instanceof FilesError) return { error: `payload.media: ${e.message}` };
    throw e;
  }
}

/** A multipart/form-data body with one file field, streamed: our header,
 *  the medium's bytes as they come from R2, our footer. Its length is known
 *  up front (workerd's FixedLengthStream sends it as Content-Length and
 *  fails the request when the bytes don't add up). */
export function multipartFile(field: string, filename: string, type: string, src: MediaSource): { body: ReadableStream<Uint8Array>; contentType: string; length: number } {
  const boundary = "----firmkit" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const safe = filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "media";
  const enc = new TextEncoder();
  const head = enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${safe}"\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--\r\n`);
  const length = head.byteLength + src.size + tail.byteLength;
  const Fixed = (globalThis as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> }).FixedLengthStream;
  const { readable, writable } = Fixed ? new Fixed(length) : new TransformStream<Uint8Array, Uint8Array>();
  (async () => {
    const w = writable.getWriter();
    try {
      await w.write(head);
      if ("bytes" in src) await w.write(src.bytes);
      else {
        const r = src.stream.getReader();
        for (;;) {
          const c = await r.read();
          if (c.done) break;
          await w.write(c.value);
        }
      }
      await w.write(tail);
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
      if ("stream" in src) await src.stream.cancel().catch(() => {});
    }
  })();
  return { body: readable, contentType: `multipart/form-data; boundary=${boundary}`, length };
}

/** The company's Mastodon server: the account's (pds, given), else the
 *  founder's own account's. */
async function companyServer(env: Env, companyId: string, pds?: string | null): Promise<string | null> {
  if (pds) return mastodonHost(pds);
  const row = await env.DB.prepare(`SELECT pds FROM social_account WHERE company_id = ? AND network = 'mastodon' AND owner_kind = 'founder' ORDER BY rowid LIMIT 1`).bind(companyId).first<{ pds: string | null }>();
  return mastodonHost(row?.pds);
}

/** Before anything is posted: what keeps this card off the company's
 *  Mastodon server (its text limit, the media), or null. */
export async function mastodonPostProblem(env: Env, companyId: string, text: string, media: string[], docs?: DocLookup, pds?: string | null): Promise<string | null> {
  const host = await companyServer(env, companyId, pds);
  const info = (host && (await instanceInfo(host))) || DEFAULT_INFO;
  const long = mastodonTooLong(text, info) || tooMany(media.length, info);
  if (long || !media.length) return long;
  const items = await resolveMedia(env, companyId, media, docs);
  if ("error" in items) return items.error;
  return mastodonMediaProblem(items, info);
}

// ---------- Posting ----------

type Posted = { url: string; ref?: string } | { error: string };
const reconnectLine = "The Mastodon connection stopped working: the founder connects it again (connectSocial), then approves again.";

function refused(status: number): string {
  if (status === 0) return "Mastodon didn't answer: it may have posted anyway. Check the account before approving again.";
  if (status === 429) return "Mastodon is limiting posts right now (429). Approve again later.";
  if (status === 403) return "Mastodon refused the post (403): the account may not post this.";
  if (status === 422 || status === 400) return `Mastodon refused the post (${status}): check the text and media, and approve again.`;
  return `Mastodon refused the post (${status}). Approve again to retry.`;
}

export async function markReconnect(db: D1Database, row: AccountRow): Promise<void> {
  await db.prepare(`UPDATE social_account SET last_error = 'reconnect', updated_at = ? WHERE company_id = ? AND network = ? AND account_id = ? AND updated_at = ?`)
    .bind(new Date().toISOString(), row.company_id, row.network, row.account_id, row.updated_at)
    .run();
}

/** Upload one medium; wait until the server processed it (within the
 *  post's budget). Its id, or why not. */
async function upload(host: string, token: string, m: MediaItem, src: MediaSource, budget: { leftMs: number }): Promise<string | { error: string; dead?: boolean }> {
  const part = multipartFile("file", m.path.split("/").pop() || "media", m.contentType, src);
  const r = await call(
    `${origin(host)}/api/v2/media`,
    // duplex: a streamed request body (Node needs it said; workerd ignores it)
    { method: "POST", headers: { ...bearer(token), "Content-Type": part.contentType }, body: part.body, duplex: "half" } as RequestInit,
    // A big video: a minute more for each 50 MB
    mastodonTiming.uploadMs + Math.floor(src.size / 50e6) * 60_000
  );
  if (r.status === 401) return { error: reconnectLine, dead: true };
  const id = r.json?.id;
  if ((r.status !== 200 && r.status !== 202) || typeof id !== "string" || !ACCOUNT_ID.test(id)) {
    console.log("mastodon upload failed", r.status);
    return { error: r.status === 422 ? `Mastodon couldn't take ${m.path.split("/").pop()} (422): check its format and size.` : refused(r.status === 200 ? 0 : r.status) };
  }
  if (r.status === 200 && r.json.url) return id;
  for (let i = 0; ; i++) {
    const w = mastodonTiming.waits[Math.min(i, mastodonTiming.waits.length - 1)];
    if (w > budget.leftMs) return { error: `Mastodon is still processing the ${isVideo(m.contentType) ? "video" : "media"}. Approve again in a few minutes.` };
    await mastodonTiming.sleep(w);
    budget.leftMs -= w;
    const s = await call(`${origin(host)}/api/v1/media/${encodeURIComponent(id)}`, { headers: bearer(token) });
    if (s.status === 200) return id;
    if (s.status === 401) return { error: reconnectLine, dead: true };
    if (s.status === 422) return { error: `Mastodon couldn't process ${m.path.split("/").pop()}: check its format, then propose the post again.` };
    // 206: still processing; anything else: asked again
  }
}

/** Post one text (and its media) from the company's Mastodon account
 *  (social.ts publishPost has checked the account and the day's limit). */
export async function publishMastodon(env: Env, row: AccountRow, text: string, payload: Record<string, unknown>, docs?: DocLookup): Promise<Posted> {
  const media = mediaOf(payload);
  const host = mastodonHost(row.pds);
  const token = host ? await open(env.BETTER_AUTH_SECRET, row.company_id, "social:mastodon:token", row.token_enc) : null;
  if (!host || !token) return { error: reconnectLine };
  const info = (await instanceInfo(host)) || DEFAULT_INFO;
  const long = mastodonTooLong(text, info) || tooMany(media.length, info);
  if (long) return { error: long };
  const items = media.length ? await resolveMedia(env, usedIn(row), media, docs) : [];
  if ("error" in items) return items;
  const bad = mastodonMediaProblem(items, info);
  if (bad) return { error: bad };
  const dead = async () => {
    await markReconnect(env.DB, row);
    return { error: reconnectLine };
  };
  const budget = { leftMs: items.some((m) => isVideo(m.contentType)) ? (videoState(payload) ? VIDEO_WAIT_MS : mastodonTiming.videoBudgetMs) : mastodonTiming.imageBudgetMs };
  const ids: string[] = [];
  for (const m of items) {
    const src = await mediaSource(env, usedIn(row), m, maxBytes(m.contentType, info), docs);
    if ("error" in src) return src;
    const id = await upload(host, token, m, src, budget);
    if (typeof id !== "string") return id.dead ? dead() : { error: id.error };
    ids.push(id);
  }
  // The same post approved again within the hour (a retry after no
  // answer) isn't posted twice: Mastodon keeps an Idempotency-Key an hour
  const key = await sha256Hex(`mastodon-post:${usedIn(row)}:${row.account_id}:${text}:${media.join("\n")}`);
  const r = await call(`${origin(host)}/api/v1/statuses`, {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ status: text, visibility: "public", ...(ids.length ? { media_ids: ids } : {}) })
  });
  if (r.status === 401) return dead();
  const id = r.json?.id;
  if (r.status !== 200 || typeof id !== "string" || !ACCOUNT_ID.test(id)) {
    console.log("mastodon post failed", r.status);
    return { error: refused(r.status === 200 ? 0 : r.status) };
  }
  const url = String(r.json.url || "");
  if (url.startsWith(`${origin(host)}/`) && url.length <= 500 && !/[\s<>"]/.test(url)) return { url, ref: id };
  const { profileUrl } = mastodonProfileOf(row);
  return { url: profileUrl ? `${profileUrl}/${id}` : origin(host), ref: id };
}

// ---------- Replies, deleting, numbers (social-posts.ts) ----------

/** The server and token of the company's account, or null (connect again). */
export async function hostAndToken(env: Env, row: AccountRow): Promise<{ host: string; token: string } | null> {
  const host = mastodonHost(row.pds);
  const token = host ? await open(env.BETTER_AUTH_SECRET, row.company_id, "social:mastodon:token", row.token_enc) : null;
  return host && token ? { host, token } : null;
}

/** One reply of a post card: a public status in reply to the one before
 *  (in_reply_to_id), so the thread reads in order. */
export async function mastodonReply(env: Env, row: AccountRow, chain: string[], text: string): Promise<{ ref: string } | { error: string }> {
  const parent = chain[chain.length - 1] || "";
  if (!ACCOUNT_ID.test(parent)) return { error: "Mastodon: the post to reply to isn't known." };
  const a = await hostAndToken(env, row);
  if (!a) return { error: reconnectLine };
  const long = mastodonTooLong(text, (await instanceInfo(a.host)) || DEFAULT_INFO);
  if (long) return { error: long };
  const key = await sha256Hex(`mastodon-reply:${usedIn(row)}:${row.account_id}:${parent}:${text}`);
  const r = await call(`${origin(a.host)}/api/v1/statuses`, {
    method: "POST",
    headers: { ...bearer(a.token), "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ status: text, visibility: "public", in_reply_to_id: parent })
  });
  if (r.status === 401) {
    await markReconnect(env.DB, row);
    return { error: reconnectLine };
  }
  const id = r.json?.id;
  if (r.status !== 200 || typeof id !== "string" || !ACCOUNT_ID.test(id)) {
    console.log("mastodon reply failed", r.status);
    return { error: refused(r.status === 200 ? 0 : r.status) };
  }
  return { ref: id };
}

/** Posting on Mastodon (post-adapters.ts): the server's own limits (the
 *  account's server), a card's thread as a chain */
export const mastodonPost: PostAdapter = {
  network: "mastodon",
  problem: async (c) => {
    const id = await c.companyId();
    return id ? mastodonPostProblem(c.env, id, c.text, mediaOf(c.payload), c.docs, (await c.account(id))?.pds ?? null) : null;
  },
  publish: (env, row, text, payload, docs) => publishMastodon(env, row, text, payload, docs),
  video: { limits: (_env, row) => mastodonVideo(row) },
  // The default (500); the server's own limit: problem
  tooLong: (text) => mastodonTooLong(text),
  replyMode: () => "chain",
  reply: mastodonReply,
  replyProblem: async (c) => {
    const id = await c.companyId();
    return id ? mastodonPostProblem(c.env, id, c.text, [], c.docs, (await c.account(id))?.pds ?? null) : null;
  }
};

/** Delete a post and its replies (refs, the post's first; the replies
 *  first): DELETE /api/v1/statuses/:id (write:statuses). Gone already counts. */
export async function mastodonDelete(env: Env, row: AccountRow, refs: string[]): Promise<{ ok: true } | { error: string }> {
  const a = await hostAndToken(env, row);
  if (!a) return { error: reconnectLine };
  for (const id of [...refs].reverse()) {
    if (!ACCOUNT_ID.test(id)) return { error: "Mastodon: this post's id isn't known." };
    const r = await call(`${origin(a.host)}/api/v1/statuses/${encodeURIComponent(id)}`, { method: "DELETE", headers: bearer(a.token) });
    if (r.status === 401) {
      await markReconnect(env.DB, row);
      return { error: reconnectLine };
    }
    if (r.status !== 200 && r.status !== 404) return { error: `Mastodon didn't delete it (${r.status || "no answer"}).` };
  }
  return { ok: true };
}

/** A public post's counts (favourites, replies, boosts), read without a
 *  token (our scopes don't read statuses); null when the server doesn't show it. */
export async function mastodonStats(row: AccountRow, ref: string): Promise<{ likes: number; comments: number; shares: number } | null> {
  const host = mastodonHost(row.pds);
  if (!host || !ACCOUNT_ID.test(ref)) return null;
  const r = await call(`${origin(host)}/api/v1/statuses/${encodeURIComponent(ref)}`, { headers: accept });
  if (r.status !== 200 || !r.json) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return { likes: n(r.json.favourites_count), comments: n(r.json.replies_count), shares: n(r.json.reblogs_count) };
}
