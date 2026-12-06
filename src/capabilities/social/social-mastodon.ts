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
//   company after. A company registers at most APPS_PER_DAY new servers a day.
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
//   images or videos (payload.media) uploaded first (POST /api/v2/media)
//   and polled until processed (GET /api/v1/media/:id: 206 while it runs).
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
import { ALL_BRANDS, BRANDS } from "../../platform/brand";
import { sha256Hex } from "../../platform/encode";
import { FilesError, ScopedFiles, parseFilesTarget } from "../files/files";
import { resolveMedia, tierOf, type DocLookup, type MediaItem } from "./social-meta";
import type { Env } from "../../platform/types";
import type { AccountRow, Profile, Tokens } from "./social";

export const MASTODON_SCOPES = "write:statuses write:media read:accounts";
export const MASTODON_CLIENT_NAME = "Firmkit";
export const MASTODON_WEBSITE = `https://${BRANDS.firmkit.siteDomain}`;
/** New servers a company may register our app on per UTC day, and sign-ins it may start */
export const APPS_PER_DAY = 10;
export const SIGNINS_PER_DAY = 30;
/** Mastodon's own default limit, when a server doesn't say */
export const MASTODON_DEFAULT_CHARS = 500;
const MB = 1024 * 1024;
/** The most bytes of one image or video we send (they pass through the
 *  Worker's memory); a server's own limit applies when it is lower */
export const MASTODON_MAX_UPLOAD = 40 * MB;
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
async function call(url: string, init: RequestInit = {}, ms = mastodonTiming.fetchMs): Promise<Answer> {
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
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: "application/json" });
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

/** The redirect URIs registered on every server: each brand's site, and
 *  this one's when it is another (wrangler dev) */
export function mastodonRedirectUris(redirectUri: string): string[] {
  const all = ALL_BRANDS.map((b) => `https://${b.siteDomain}${CALLBACK}`);
  return all.includes(redirectUri) ? all : [...all, redirectUri];
}
const appSealName = (host: string) => `social:mastodon:app:${host}`;

interface AppRow {
  client_id: string;
  secret_enc: string;
  redirect_uris: string;
}
/** Our app's credentials on a server, if registered. */
async function storedApp(env: Env, host: string): Promise<{ clientId: string; secret: string; redirectUris: string[] } | null> {
  const row = await env.DB.prepare(`SELECT client_id, secret_enc, redirect_uris FROM social_mastodon_app WHERE instance = ?`).bind(host).first<AppRow>();
  if (!row) return null;
  const secret = await open(env.BETTER_AUTH_SECRET, APP_SEAL_SCOPE, appSealName(host), row.secret_enc);
  if (!secret) return null;
  let redirectUris: string[] = [];
  try {
    redirectUris = JSON.parse(row.redirect_uris);
  } catch {}
  return { clientId: row.client_id, secret, redirectUris: Array.isArray(redirectUris) ? redirectUris.map(String) : [] };
}

const CREDENTIAL = /^[\x21-\x7e]{1,512}$/;

/** Our app on this server for this redirect URI: the one kept, else a new
 *  registration (within the company's daily limit). */
async function serverApp(env: Env, companyId: string, host: string, redirectUri: string): Promise<{ clientId: string; secret: string } | { error: string }> {
  const kept = await storedApp(env, host);
  if (kept && kept.redirectUris.includes(redirectUri)) return kept;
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
    `INSERT INTO social_mastodon_app (instance, client_id, secret_enc, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(instance) DO UPDATE SET client_id = excluded.client_id, secret_enc = excluded.secret_enc, redirect_uris = excluded.redirect_uris, created_at = excluded.created_at`
  )
    .bind(host, id, await seal(env.BETTER_AUTH_SECRET, APP_SEAL_SCOPE, appSealName(host), secret), JSON.stringify(uris), new Date().toISOString())
    .run();
  return { clientId: id, secret };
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
export async function mastodonSignIn(env: Env, host: string, code: string, redirectUri: string, verifier: string | null): Promise<{ profile: Profile; tokens: Tokens } | { error: string }> {
  const app = await storedApp(env, host);
  if (!app) return { error: `Our app on ${host} is gone.` };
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
    return { error: `Mastodon (${host}) didn't give a token (${r.status || "no answer"}).` };
  }
  const tokens: Tokens = { access, scopes: typeof r.json.scope === "string" ? r.json.scope.slice(0, 300) : undefined };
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

async function revokeWith(host: string, app: { clientId: string; secret: string }, token: string): Promise<void> {
  await call(`${origin(host)}/oauth/revoke`, formPost({ client_id: app.clientId, client_secret: app.secret, token }));
}

/** Revoke a token at its server (best effort: the row is gone already). */
export async function revokeMastodon(env: Env, pds: string | null | undefined, token: string): Promise<void> {
  const host = mastodonHost(pds);
  const app = host ? await storedApp(env, host).catch(() => null) : null;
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
    ? `Too long for Mastodon: ${n} of ${info.maxChars} characters on this server (a link counts ${info.urlChars}). Shorten the text (decideCard text) and approve again.`
    : null;
}

const isVideo = (type: string) => type.startsWith("video/");

/** Why this many media can't go on this server, or null (checked before they are looked up) */
const tooMany = (count: number, info: InstanceInfo) => (count > info.maxMedia ? `This Mastodon server takes at most ${info.maxMedia} images or videos in a post: propose it again with fewer.` : null);

/** Why these media can't go on this server (count, types, sizes), or null. */
export function mastodonMediaProblem(items: MediaItem[], info: InstanceInfo): string | null {
  const many = tooMany(items.length, info);
  if (many) return many;
  if (items.some((m) => isVideo(m.contentType)) && items.length > 1) return "Mastodon takes one video alone, or images only: propose it again with the video by itself.";
  for (const m of items) {
    const name = m.path.split("/").pop();
    const ok = MEDIA_TYPES.includes(m.contentType) && (!info.types || info.types.includes(m.contentType));
    if (!ok) return `${name} (${m.contentType}): this Mastodon server takes ${(info.types ? MEDIA_TYPES.filter((t) => info.types!.includes(t)) : MEDIA_TYPES).map((t) => t.split("/")[1].toUpperCase()).join(", ")}.`;
    const max = Math.min(MASTODON_MAX_UPLOAD, (isVideo(m.contentType) ? info.videoMax : info.imageMax) ?? MASTODON_MAX_UPLOAD);
    if (m.size > max) return `${name}: Mastodon here takes ${isVideo(m.contentType) ? "videos" : "images"} up to ${Math.floor(max / MB)} MB.`;
  }
  return null;
}

const apiPath = (path: string) => "/" + path.split("/").map(encodeURIComponent).join("/");

/** One medium's bytes: an image document (base64 in the company DO) or a file (R2). */
async function mediaBytes(env: Env, companyId: string, m: MediaItem, docs?: DocLookup): Promise<Uint8Array<ArrayBuffer> | { error: string }> {
  if (m.kind === "doc") {
    const d = docs?.(m.path);
    if (!d) return { error: `payload.media: ${m.path} is gone.` };
    return Uint8Array.from(atob(d.base64), (c) => c.charCodeAt(0));
  }
  const t = parseFilesTarget(apiPath(m.path));
  if ("error" in t || t.folder || !env.FILES) return { error: `payload.media: ${m.path} isn't a file.` };
  try {
    const files = new ScopedFiles({ bucket: env.FILES, db: env.DB, companyId, tier: await tierOf(env.DB, companyId), scope: t.scope });
    const f = await files.get(t.path);
    if (!f) return { error: `payload.media: ${m.path} is gone.` };
    return new Uint8Array(await new Response(f.body).arrayBuffer());
  } catch (e) {
    if (e instanceof FilesError) return { error: `payload.media: ${e.message}` };
    throw e;
  }
}

/** The company's Mastodon server, from its account row. */
async function companyServer(env: Env, companyId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT pds FROM social_account WHERE company_id = ? AND network = 'mastodon'`).bind(companyId).first<{ pds: string | null }>();
  return mastodonHost(row?.pds);
}

/** Before anything is posted: what keeps this card off the company's
 *  Mastodon server (its text limit, the media), or null. */
export async function mastodonPostProblem(env: Env, companyId: string, text: string, media: string[], docs?: DocLookup): Promise<string | null> {
  const host = await companyServer(env, companyId);
  const info = (host && (await instanceInfo(host))) || DEFAULT_INFO;
  const long = mastodonTooLong(text, info) || tooMany(media.length, info);
  if (long || !media.length) return long;
  const items = await resolveMedia(env, companyId, media, docs);
  if ("error" in items) return items.error;
  return mastodonMediaProblem(items, info);
}

// ---------- Posting ----------

type Posted = { url: string } | { error: string };
const reconnectLine = "The Mastodon connection stopped working: the founder connects it again (connectSocial), then approves again.";

function refused(status: number): string {
  if (status === 0) return "Mastodon didn't answer. Approve again to retry.";
  if (status === 429) return "Mastodon is limiting posts right now (429). Approve again later.";
  if (status === 403) return "Mastodon refused the post (403): the account may not post this.";
  if (status === 422 || status === 400) return `Mastodon refused the post (${status}): check the text and media, and approve again.`;
  return `Mastodon refused the post (${status}). Approve again to retry.`;
}

async function markReconnect(db: D1Database, row: AccountRow): Promise<void> {
  await db.prepare(`UPDATE social_account SET last_error = 'reconnect', updated_at = ? WHERE company_id = ? AND network = ? AND updated_at = ?`)
    .bind(new Date().toISOString(), row.company_id, row.network, row.updated_at)
    .run();
}

/** Upload one medium; wait until the server processed it (within the
 *  post's budget). Its id, or why not. */
async function upload(host: string, token: string, m: MediaItem, bytes: Uint8Array<ArrayBuffer>, budget: { leftMs: number }): Promise<string | { error: string; dead?: boolean }> {
  const body = new FormData();
  body.set("file", new Blob([bytes], { type: m.contentType }), m.path.split("/").pop() || "media");
  const r = await call(`${origin(host)}/api/v2/media`, { method: "POST", headers: bearer(token), body }, mastodonTiming.uploadMs);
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
export async function publishMastodon(env: Env, row: AccountRow, text: string, media: string[], docs?: DocLookup): Promise<Posted> {
  const host = mastodonHost(row.pds);
  const token = host ? await open(env.BETTER_AUTH_SECRET, row.company_id, "social:mastodon:token", row.token_enc) : null;
  if (!host || !token) return { error: reconnectLine };
  const info = (await instanceInfo(host)) || DEFAULT_INFO;
  const long = mastodonTooLong(text, info) || tooMany(media.length, info);
  if (long) return { error: long };
  const items = media.length ? await resolveMedia(env, row.company_id, media, docs) : [];
  if ("error" in items) return items;
  const bad = mastodonMediaProblem(items, info);
  if (bad) return { error: bad };
  const dead = async () => {
    await markReconnect(env.DB, row);
    return { error: reconnectLine };
  };
  const budget = { leftMs: items.some((m) => isVideo(m.contentType)) ? mastodonTiming.videoBudgetMs : mastodonTiming.imageBudgetMs };
  const ids: string[] = [];
  for (const m of items) {
    const bytes = await mediaBytes(env, row.company_id, m, docs);
    if ("error" in bytes) return bytes;
    const id = await upload(host, token, m, bytes, budget);
    if (typeof id !== "string") return id.dead ? dead() : { error: id.error };
    ids.push(id);
  }
  // The same post approved again within the hour (a retry after no
  // answer) isn't posted twice: Mastodon keeps an Idempotency-Key an hour
  const key = await sha256Hex(`mastodon-post:${row.company_id}:${row.account_id}:${text}:${media.join("\n")}`);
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
  if (url.startsWith(`${origin(host)}/`) && url.length <= 500 && !/[\s<>"]/.test(url)) return { url };
  const { profileUrl } = mastodonProfileOf(row);
  return { url: profileUrl ? `${profileUrl}/${id}` : origin(host) };
}
