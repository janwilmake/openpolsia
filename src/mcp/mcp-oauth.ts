// The OAuth 2.1 authorization server for MCP clients (Claude Code, claude.ai,
// Claude desktop, Cursor, ...) on openpolsia.com, written by hand on D1
// (migrations/0038_mcp.sql). The MCP endpoint itself is in mcp.ts.
//
// Who reaches what:
// - anyone: the metadata (/.well-known/oauth-authorization-server and
//   /.well-known/oauth-protected-resource[/mcp]), client registration
//   (POST /oauth/register: a public client that registers again with the
//   same name and redirect URIs gets the client it has; new clients are
//   limited per IP address and in all), the token endpoint
//   (POST /oauth/token), revocation (POST /oauth/revoke), Glama's
//   ownership file (/.well-known/glama.json) and OpenAI's domain challenge
//   (/.well-known/openai-apps-challenge). These take no
//   cookies: a client proves itself with a code and its PKCE verifier, or a
//   refresh token (and its secret, if it registered one).
// - the signed-in founder: GET /oauth/authorize (without a session: Google
//   sign-in first, then back here) shows the consent page; POST
//   /oauth/consent (same-origin only: isCrossSiteWrite in worker.ts) makes
//   a one-time code. The founder picks no company there: a grant is the
//   user's, and each MCP session works on one of their companies (mcp.ts,
//   mcp-account.ts: the latest paid and active one, switchCompany). A user
//   in no company yet, not invited to one and who didn't say it on /start
//   is first asked what they want to do, a question a page, each with Skip
//   (nextQuestion; optional, stored on Allow only: onboarding.ts). The Allow
//   page, its signature and the PKCE flow are the same for everyone.
//
// The rules: PKCE with S256 only; tokens only for this server's /mcp (the
// `resource` parameter, RFC 8707: any other value is refused; /mcp?ref=<store>
// is the same resource, see cleanRef); access
// tokens 1 hour, refresh tokens 30 days and rotated on use, a refresh token
// or code used twice revokes its grant; everything stored as a SHA-256
// hash. A grant ties the tokens to one user (mcp_grant); every use checks
// that it isn't revoked, and every MCP request that the user still owns the
// company it works on (mcp-account.ts). mcp_grant.company_id is the connection's
// company (requests without a session, every chat on it). At most 20 active
// grants per user.
//
// One access level, "full" (decision of 6 December 2026): a grant may do
// what the founder does on the dashboard, deciding cards included
// (mcp-apps.ts); the tools are MCP_TOOL_NAMES in tools/index.ts. The only
// scope is "full"; a client that asks for another one (an old "read" or
// "build") gets full access all the same, since the scope parameter isn't
// read. Grants made for the old Read and Build presets were revoked
// (migrations/0040_mcp_full.sql).
// The metadata also lists "offline_access": Claude asks for refresh tokens
// only when it is listed, and OpenAI says to list it. Every grant gets a
// refresh token anyway, so it changes nothing here.
// Clients identify themselves by dynamic client registration (RFC 7591) or
// a client ID metadata document (an https client_id fetched only for
// /oauth/authorize and /oauth/consent, stored once a code is issued).
// With EMA_FROM set, Claude also gets access tokens for a company's team by
// a signed assertion, without this server's sign-in (auto-connect.ts).
import { retryRead } from "../platform/db-retry";
import { MCP_SCOPE, liveGrant, revokeGrant, type Grant } from "./grants";

export { MCP_SCOPE, liveGrant, revokeGrant, type Grant } from "./grants";

import type { Auth } from "../platform/auth";
import { ATTEST_NOTE, attestText, recordAttestation, switchedOnCompanies } from "../platform/customer-data";
import { signInRedirect } from "../platform/sign-in";
import { DAILY_CAPS, reserveDailyCap, reserveDailyLimit } from "../platform/caps";
import { b64url, fromB64url, sha256, sha256Hex, timingSafeEqual } from "../platform/encode";
import { PLATFORM_DOMAIN } from "../platform/hosts";
import { brandOfHost, brandSiteHost } from "../platform/brand";
import { hostBlockReason, readCapped } from "../platform/net-guard";
import { ipLimitKey } from "../capabilities/git/repos-host";
import { alertAdmins, alertOwner } from "../platform/owner-alert";
import { escapeHtml } from "../platform/types";
import { askPageHTML, consentPageHTML, type Ask, type LinePage } from "./pages/connect-pages";
import { oauthErrorPageHTML, CONSENT_HEADERS } from "./pages/mcp-consent";
import { recordAccepted } from "../platform/terms-versions";
import { AUTO_CLIENT_ID, ID_JAG_PROFILE, JWT_BEARER, autoConnect, autoConnectOn, isAutoGrant } from "./auto-connect";
import type { Env } from "../platform/types";
import { withOAuthTouch } from "../platform/signup-source";
import { langOf, type Lang } from "../platform/strings";
import { recordCountry } from "../platform/founder-country";
import { answerOf, asksFirstCompany } from "../platform/start-flow";
import type { AnswerError } from "../platform/pages/start-pages";
import { ONBOARDING_TEXT_MAX, clearOnboarding, inNoCompany, onboardingFromForm, saveOnboarding, type Onboarding } from "../platform/onboarding";

export const MCP_PATH = "/mcp";
export const ACCESS_TTL_MS = 3600_000;
/** A refresh token lives 90 days without use (texting assistants like Pally
 *  and Poke may stay quiet for weeks). */
export const REFRESH_TTL_MS = 90 * 86400_000;
/** A retry of a refresh within this time (a phone assistant's background
 *  job, a lost answer) gets the same tokens; later reuse still revokes. */
export const REFRESH_GRACE_MS = 60_000;
/** An MCP session idle this long is gone (mcp-account.ts) */
export const SESSION_IDLE_MS = 30 * 86400_000;
const CODE_TTL_MS = 5 * 60_000;
/** A form's signature (Allow, or a question before it) is good this long */
const CONSENT_TTL_MS = 60 * 60_000;
export const MAX_GRANTS_PER_USER = 20;
/** New clients registered per IP address (or IPv6 /64) and day (also
 *  DAILY_CAPS.mcp_register in all). High, because directories (ChatGPT,
 *  Vercel) register their users' connections from a few shared IP
 *  addresses; a public client that registers the same metadata again gets
 *  its existing client_id and uses up nothing (register). */
export const REGISTER_PER_IP = 500;
/** Metadata document fetches per IP address (or IPv6 /64) and day */
const CIMD_PER_IP = 30;
/** A stored metadata document is fetched again after a day */
const CIMD_CACHE_MS = 86400_000;
/** A fetched document not stored yet is kept this long (see cimdSeen) */
const CIMD_SEEN_MS = 10 * 60_000;
/** All redirect_uris of a client together, as JSON */
const MAX_REDIRECT_URIS_BYTES = 4096;
const CIMD_MAX_BYTES = 64 * 1024;
/** The issuer: the brand's site the client used, as it used it (brand.ts
 *  brandSiteHost), so connectors added with https://firmkit.ai/mcp are
 *  firmkit.ai's issuer and resource, the ones added with
 *  https://firmkit.cc/mcp (Firmkit's former site) stay firmkit.cc's, and
 *  openpolsia.com's stay openpolsia.com's; each token, code and refresh
 *  token is bound to its resource (<issuer>/mcp) and works only there. A
 *  site that moved keeps its issuer, so connected clients never notice.
 *  Any other host: https://openpolsia.com (PLATFORM_DOMAIN).
 *  In wrangler dev (LOCAL_DEV) on localhost, that origin. */
export function issuerOf(env: Pick<Env, "LOCAL_DEV">, url: URL): string {
  if (env.LOCAL_DEV === "1" && /^(localhost|127\.0\.0\.1)$/.test(url.hostname)) return url.origin;
  return `https://${brandSiteHost(url.hostname) || PLATFORM_DOMAIN}`;
}
/** The one resource tokens are for: <issuer>/mcp */
export const resourceOf = (issuer: string) => issuer + MCP_PATH;
/** Where the 401 of /mcp points (RFC 9728), with the request's ref */
export const resourceMetadataUrl = (issuer: string, ref: string | null = null) => `${issuer}/.well-known/oauth-protected-resource${ref ? `?ref=${ref}` : ""}`;

/** A store's ref: the MCP stores list https://firmkit.cc/mcp?ref=mcp-so (and
 *  firmkit.ai's from now on), so
 *  connections can be counted per store (mcp_grant.ref). [a-z0-9-], at most
 *  32 characters; anything else is no ref (null). */
export function cleanRef(v: unknown): string | null {
  return typeof v === "string" && /^[a-z0-9-]{1,32}$/.test(v) ? v : null;
}
/** The ref of a request's address (one ?ref=, clean), or null */
export function refOf(url: URL): string | null {
  const all = url.searchParams.getAll("ref");
  return all.length === 1 ? cleanRef(all[0]) : null;
}

/** A `resource` a client sent, if it is ours: <issuer>/mcp, also with a
 *  ?ref= (the address a store listed, which clients send as they got it).
 *  The same resource either way: tokens are bound to <issuer>/mcp. The ref
 *  comes back when it is clean. null: another resource (another host or
 *  path, any other query, a fragment). */
export function ourResource(given: string, resource: string): { ref: string | null } | null {
  if (given === resource) return { ref: null };
  let u: URL;
  try {
    u = new URL(given);
  } catch {
    return null;
  }
  if (u.origin + u.pathname !== resource || u.hash || given.includes("#") || u.username || u.password) return null;
  if ([...u.searchParams.keys()].some((k) => k !== "ref")) return null;
  return { ref: refOf(u) };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400"
};
const json = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store", Pragma: "no-cache", ...CORS, ...extra } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

/** auto: Claude's auto-connect is on (auto-connect.ts): its grant and profile */
export function authorizationServerMetadata(issuer: string, auto = false) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token", ...(auto ? [JWT_BEARER] : [])],
    ...(auto ? { authorization_grant_profiles_supported: [ID_JAG_PROFILE] } : {}),
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
    scopes_supported: [MCP_SCOPE, "offline_access"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true
  };
}

/** The protected resource metadata. Asked with a ref (the 401 of
 *  /mcp?ref=x points here with it), the resource is that address: RFC 9728
 *  3.3 wants the one the client used, and clients then send it back as
 *  `resource`, which carries the ref through the authorization request. */
export function protectedResourceMetadata(issuer: string, ref: string | null = null) {
  return {
    resource: resourceOf(issuer) + (ref ? `?ref=${ref}` : ""),
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: [MCP_SCOPE, "offline_access"],
    resource_name: brandOfHost(new URL(issuer).hostname).name
  };
}

/** /.well-known/glama.json on firmkit.ai, firmkit.cc and openpolsia.com: Glama's
 *  connector ownership file (https://glama.ai/mcp/schemas/connector.json).
 *  The maintainer's email is the Glama account that claims the connectors
 *  served from this host. Glama's newer claim token (glama_claim_...: no
 *  secret, no personal data) can go next to it as `claim`. */
export const GLAMA_CONNECTOR = {
  $schema: "https://glama.ai/mcp/schemas/connector.json",
  maintainers: [{ email: "support@firmkit.ai" }]
};

/** /.well-known/openai-apps-challenge: the token OpenAI's plugin portal
 *  shows when it connects the MCP server, as plain text and nothing else
 *  (developers.openai.com/plugins/deploy/submission, Domain verification).
 *  It comes from the OPENAI_APPS_CHALLENGE secret (wrangler secret put
 *  OPENAI_APPS_CHALLENGE --env prod: live without a deploy), never from the
 *  repo; 404 while it isn't set. */
function openaiAppsChallenge(env: Env): Response {
  const token = (env.OPENAI_APPS_CHALLENGE ?? "").trim();
  if (!token) return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  return new Response(token, { headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

// ---------- Secrets and hashes ----------

const randomToken = (prefix: string) => prefix + b64url(crypto.getRandomValues(new Uint8Array(32)));
const hashOf = (s: string) => sha256Hex("mcp:" + s);

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data))));
}

// ---------- Clients ----------

export interface Client {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  secret_hash: string | null;
  kind: "dcr" | "cimd";
  /** When its metadata document was fetched (kind cimd) */
  fetched_at?: string | null;
}

/** Exact redirect URIs of apps shown as known on the consent page (Claude's
 *  own OAuth callback). Only the exact address counts: any other page on
 *  these hosts could pass the code on. */
const KNOWN_REDIRECT_URIS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);

const isLoopback = (host: string) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";
const BAD_SCHEMES = new Set(["javascript", "data", "file", "vbscript", "blob", "about", "ws", "wss", "ftp", "mailto"]);

/** A redirect URI a client may register: https, http on loopback only (a
 *  native app, RFC 8252), or a native app's own scheme. No fragment, no
 *  user info. */
export function validRedirectUri(s: unknown): s is string {
  if (typeof s !== "string" || !s || s.length > 2000) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.hash || s.includes("#") || u.username || u.password) return false;
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  if (scheme === "https") return !!u.hostname;
  if (scheme === "http") return isLoopback(u.hostname);
  return !BAD_SCHEMES.has(scheme) && /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

/** The registered URI matches exactly; on http loopback the port may differ
 *  (RFC 8252 7.3: native apps get a free port each time). */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true;
  let g: URL;
  try {
    g = new URL(given);
  } catch {
    return false;
  }
  if (g.protocol !== "http:" || !isLoopback(g.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === "http:" && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search;
    } catch {
      return false;
    }
  });
}

/** A client's name for people: one line, at most 80 characters. */
export function cleanName(v: unknown, fallback = "MCP client"): string {
  const s = typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim() : "";
  return (s || fallback).slice(0, 80);
}

/** Where a redirect URI sends people, for the consent page. */
export function redirectHostOf(uri: string): string {
  try {
    const u = new URL(uri);
    return u.host || u.protocol.slice(0, -1) + " (app)";
  } catch {
    return "?";
  }
}

/** A client ID metadata document's address: https, a path, nothing odd. */
function cimdUrl(clientId: string): URL | null {
  if (!clientId.startsWith("https://") || clientId.length > 1000) return null;
  try {
    const u = new URL(clientId);
    if (u.href !== clientId || u.pathname === "/" || u.hash || u.username || u.password || u.port) return null;
    if (hostBlockReason(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

/** Where redirect_uris go wrong, or "" when they are fine: 1 to `max`
 *  valid addresses, at most 4 KB in all. */
function redirectUrisProblem(uris: unknown, max: number): string {
  if (!Array.isArray(uris) || !uris.length || uris.length > max) return `redirect_uris: 1 to ${max} addresses`;
  if (!uris.every(validRedirectUri)) return "redirect_uris: https, http on localhost, or an app's own scheme; no fragment";
  if (JSON.stringify(uris).length > MAX_REDIRECT_URIS_BYTES) return "redirect_uris: at most 4 KB in all";
  return "";
}

/** A metadata document's client can use this server as a public client
 *  (token_endpoint_auth_method "none", the only one a document client gets
 *  here). With the plural token_endpoint_auth_methods_supported (MCP
 *  SEP-3149: the methods the client can use), "none" must be among them, and
 *  the singular field is only the client's preference: ChatGPT's document
 *  (https://chatgpt.com/oauth/client.json) prefers private_key_jwt and also
 *  lists "none", and it picks from what both sides support, so "none" here.
 *  Without the plural, the singular must be "none" or absent. */
function publicClientDoc(doc: Record<string, unknown>): boolean {
  const methods = doc.token_endpoint_auth_methods_supported;
  if (methods !== undefined) return Array.isArray(methods) && methods.includes("none");
  const method = doc.token_endpoint_auth_method;
  return method === undefined || method === "none";
}

/** Fetch and check a client ID metadata document (no redirects, 64 KB,
 *  5 seconds; the document must name itself as client_id). */
async function fetchCimd(url: URL): Promise<Client | null> {
  try {
    const res = await fetch(url.href, { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const doc = JSON.parse(new TextDecoder().decode(await readCapped(res, CIMD_MAX_BYTES)));
    if (!doc || typeof doc !== "object" || doc.client_id !== url.href) return null;
    if (!publicClientDoc(doc)) return null;
    if (redirectUrisProblem(doc.redirect_uris, 20)) return null;
    return { client_id: url.href, client_name: cleanName(doc.client_name, url.hostname), redirect_uris: doc.redirect_uris, secret_hash: null, kind: "cimd", fetched_at: new Date().toISOString() };
  } catch {
    return null;
  }
}

/** A client this server knows: registered here, or a metadata document
 *  stored when a code was issued for it (storeCimd). Never fetches: the
 *  token and revocation endpoints only take known clients. */
export async function knownClient(db: D1Database, clientId: unknown): Promise<Client | null> {
  if (typeof clientId !== "string" || !clientId || clientId.length > 1000) return null;
  const r = await db
    .prepare(`SELECT client_id, client_name, redirect_uris, secret_hash, kind, fetched_at FROM mcp_client WHERE client_id = ?`)
    .bind(clientId)
    .first<{ client_id: string; client_name: string; redirect_uris: string; secret_hash: string | null; kind: string; fetched_at: string | null }>();
  if (!r) return null;
  return {
    client_id: r.client_id,
    client_name: r.client_name,
    redirect_uris: JSON.parse(r.redirect_uris),
    secret_hash: r.secret_hash,
    kind: r.kind === "cimd" ? "cimd" : "dcr",
    fetched_at: r.fetched_at
  };
}

/** Metadata documents fetched for an authorization request but not stored
 *  yet (no code issued): kept in this isolate for 10 minutes, so the
 *  consent form doesn't fetch again, and nothing lands in D1 for a client
 *  nobody allowed. */
const cimdSeen = new Map<string, Client>();
const CIMD_SEEN_MAX = 200;

/** The client of an authorization request (/oauth/authorize and
 *  /oauth/consent only): a known one, or a metadata document fetched now
 *  (at most 30 fetches per IP address or IPv6 /64 a day, and
 *  DAILY_CAPS.mcp_cimd_fetch in all). A message for the page when it
 *  can't be had. */
async function requestClient(db: D1Database, clientId: unknown, ip: string | null): Promise<Client | string> {
  const unknown = "This app isn't registered here, or its details couldn't be read. Connect it again from the app.";
  const known = await knownClient(db, clientId);
  if (known && (known.kind === "dcr" || (known.fetched_at && Date.now() - Date.parse(known.fetched_at) < CIMD_CACHE_MS))) return known;
  const url = typeof clientId === "string" ? cimdUrl(clientId) : null;
  if (!url) return unknown;
  const seen = cimdSeen.get(url.href);
  if (seen && Date.now() - Date.parse(seen.fetched_at!) < CIMD_SEEN_MS) return seen;
  if (!(await reserveDailyLimit(db, await ipLimitKey(ip, "mcp_cimd_ip"), CIMD_PER_IP)) || !(await reserveDailyCap(db, "mcp_cimd_fetch"))) {
    return "Too many apps were looked up from your address today. Try again tomorrow.";
  }
  const doc = await fetchCimd(url);
  if (!doc) return unknown;
  cimdSeen.delete(url.href);
  if (cimdSeen.size >= CIMD_SEEN_MAX) cimdSeen.delete(cimdSeen.keys().next().value!);
  cimdSeen.set(url.href, doc);
  return doc;
}

/** Store a metadata document client once a code is issued for it (the
 *  daily cron drops the ones with no grant a day later). */
async function storeCimd(db: D1Database, c: Client): Promise<void> {
  await db
    .prepare(
      `INSERT INTO mcp_client (client_id, client_name, redirect_uris, secret_hash, kind, created_at, fetched_at) VALUES (?1, ?2, ?3, NULL, 'cimd', ?4, ?5)
       ON CONFLICT(client_id) DO UPDATE SET client_name = ?2, redirect_uris = ?3, fetched_at = ?5 WHERE kind = 'cimd'`
    )
    .bind(c.client_id, c.client_name, JSON.stringify(c.redirect_uris), new Date().toISOString(), c.fetched_at ?? new Date().toISOString())
    .run();
  cimdSeen.delete(c.client_id);
}

const AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"];
const strings = (v: unknown, allowed: string[]) => Array.isArray(v) && v.every((x) => typeof x === "string" && allowed.includes(x));

/** A public client registered before with exactly this name and these
 *  redirect URIs. One that never got a grant is pruned after a week, so only
 *  a row with a grant, or one under 6 days old, is handed out again: the
 *  daily prune can't delete it in the middle of a connection. */
async function sameClient(db: D1Database, name: string, uris: string): Promise<{ client_id: string; created_at: string } | null> {
  return db
    .prepare(
      `SELECT client_id, created_at FROM mcp_client WHERE kind = 'dcr' AND secret_hash IS NULL AND client_name = ? AND redirect_uris = ?
         AND (created_at > ? OR EXISTS (SELECT 1 FROM mcp_grant g WHERE g.client_id = mcp_client.client_id))
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(name, uris, new Date(Date.now() - 6 * 86400_000).toISOString())
    .first<{ client_id: string; created_at: string }>()
    .catch(() => null);
}

/** POST /oauth/register (RFC 7591): public clients, or with a client secret
 *  when the client asks for one. A public client whose name and redirect
 *  URIs are registered already gets that client_id again: a directory
 *  registers the same metadata for each of its users, and sharing a public
 *  client_id gives nothing away (codes go only to those redirect URIs and
 *  need the PKCE verifier). Only new clients with valid metadata count
 *  towards the limits: REGISTER_PER_IP per IP address or IPv6 /64 a day,
 *  and DAILY_CAPS.mcp_register in all; reaching either alerts the owner. */
async function register(request: Request, env: Env): Promise<Response> {
  const text = await request.text().catch(() => "");
  if (text.length > 16_000) return oauthError("invalid_client_metadata", "Too large");
  let b: any;
  try {
    b = JSON.parse(text);
  } catch {
    return oauthError("invalid_client_metadata", "Send the client metadata as JSON");
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) return oauthError("invalid_client_metadata", "Send the client metadata as a JSON object");
  const uris = b.redirect_uris;
  const problem = redirectUrisProblem(uris, 10);
  if (problem) return oauthError("invalid_redirect_uri", problem);
  if (b.grant_types !== undefined && !strings(b.grant_types, ["authorization_code", "refresh_token"])) {
    return oauthError("invalid_client_metadata", "grant_types: authorization_code and refresh_token only");
  }
  if (b.response_types !== undefined && !strings(b.response_types, ["code"])) return oauthError("invalid_client_metadata", "response_types: code only");
  const method = b.token_endpoint_auth_method ?? "none";
  if (typeof method !== "string" || !AUTH_METHODS.includes(method)) {
    return oauthError("invalid_client_metadata", "token_endpoint_auth_method: none, client_secret_basic or client_secret_post");
  }
  if (b.client_name !== undefined && typeof b.client_name !== "string") return oauthError("invalid_client_metadata", "client_name: a string");
  const name = cleanName(b.client_name);
  const registered = (clientId: string, issuedAt: Date, secret: string | null) =>
    json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(issuedAt.getTime() / 1000),
        ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method
      },
      201
    );
  if (method === "none") {
    const same = await sameClient(env.DB, name, JSON.stringify(uris));
    if (same) return registered(same.client_id, new Date(same.created_at), null);
  }
  const ipKey = await ipLimitKey(request.headers.get("cf-connecting-ip"), "mcp_register_ip");
  const ipOk = await reserveDailyLimit(env.DB, ipKey, REGISTER_PER_IP);
  if (!ipOk || !(await reserveDailyCap(env.DB, "mcp_register"))) {
    // Real clients should never get here: tell the owner (at most once in 6
    // hours each), with the client's name, never the address
    await alertOwner(
      env,
      ipOk ? "mcp_register_cap" : "mcp_register_ip",
      ipOk ? "MCP client registrations: the daily cap is reached" : "MCP client registrations: one IP address reached its daily limit",
      `<p>${ipOk ? `All ${DAILY_CAPS.mcp_register} new MCP clients for today are registered` : `One IP address (or IPv6 /64) registered ${REGISTER_PER_IP} new MCP clients today`}; more registrations get 429 until tomorrow (UTC). The last one gave the name ${escapeHtml(name)} (chosen by the client, not verified). If that is a real client, raise REGISTER_PER_IP (src/mcp/mcp-oauth.ts) or DAILY_CAPS.mcp_register (src/platform/caps.ts).</p>`
    ).catch(() => false);
    return json({ error: "too_many_requests", error_description: "Too many client registrations today. Try again tomorrow." }, 429, { "Retry-After": "3600" });
  }
  const clientId = crypto.randomUUID();
  const secret = method === "none" ? null : randomToken("opcs_");
  const now = new Date();
  await env.DB.prepare(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, secret_hash, kind, created_at) VALUES (?, ?, ?, ?, 'dcr', ?)`)
    .bind(clientId, name, JSON.stringify(uris), secret ? await hashOf(secret) : null, now.toISOString())
    .run();
  return registered(clientId, now, secret);
}

/** The client of a token or revocation request, authenticated: public
 *  clients by their id, others with their secret (Basic or in the body).
 *  Known clients only: nothing is fetched here. */
async function authenticateClient(db: D1Database, request: Request, p: URLSearchParams): Promise<Client | null> {
  let id = p.get("client_id");
  let secret = p.get("client_secret");
  const basic = request.headers.get("authorization");
  if (basic && /^basic /i.test(basic)) {
    try {
      const [u, s] = atob(basic.slice(6).trim()).split(":");
      id = decodeURIComponent(u);
      secret = decodeURIComponent(s ?? "");
    } catch {
      return null;
    }
  }
  const client = await knownClient(db, id);
  if (!client) return null;
  if (!client.secret_hash) return client;
  return secret && timingSafeEqual(await hashOf(secret), client.secret_hash) ? client : null;
}

// ---------- Grants ----------

// (liveGrant, revokeGrant: grants.ts)

/** A stored company that is gone (LOST_COMPANY + its id): no company has
 *  such an id, so the next request sees it lost (requestCompany: reads on
 *  the default choice, writes without company refused until a new choice). */
export const LOST_COMPANY = "lost:";

/** A company is deleted or changes owner: grants and sessions that worked
 *  on it forget it, marked lost (not NULL: their chats meant that company,
 *  so a write without company isn't made elsewhere unasked; the owner check
 *  of every request refuses it anyway). */
export async function forgetMcpCompany(db: D1Database, companyId: string): Promise<void> {
  await db.batch([
    db.prepare(`UPDATE mcp_grant SET company_id = ?1 || company_id WHERE company_id = ?2`).bind(LOST_COMPANY, companyId),
    db.prepare(`UPDATE mcp_session SET company_id = ?1 || company_id WHERE company_id = ?2`).bind(LOST_COMPANY, companyId)
  ]);
}

export interface GrantListItem {
  id: string;
  client: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** The user's active grants, newest first: the dashboard ("Connected
 *  agents") and listConnections (mcp-account.ts). */
export async function listUserGrants(db: D1Database, userId: string): Promise<GrantListItem[]> {
  const { results } = await db
    .prepare(`SELECT id, client_name, created_at, last_used_at FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT ${MAX_GRANTS_PER_USER}`)
    .bind(userId)
    .all<{ id: string; client_name: string; created_at: string; last_used_at: string | null }>();
  return (results ?? []).map((r) => ({ id: r.id, client: r.client_name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
}

/** The active grants of the company's owner (a grant is the user's, so
 *  each of their companies shows all). */
export async function listCompanyGrants(db: D1Database, companyId: string): Promise<GrantListItem[]> {
  const owner = await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>();
  return owner ? listUserGrants(db, owner.user_id) : [];
}

const activeGrantCount = async (db: D1Database, userId: string) =>
  Number((await db.prepare(`SELECT COUNT(*) AS n FROM mcp_grant WHERE user_id = ? AND revoked_at IS NULL`).bind(userId).first<{ n: number }>())?.n ?? 0);

// ---------- Tokens ----------

/** The live grant of an access token for this resource, or why not (the
 *  /mcp endpoint's check, on every request). */
export async function grantForAccessToken(db: D1Database, token: string, resource: string): Promise<{ grant: Grant } | { error: string }> {
  if (!token || token.length > 200) return { error: "Invalid token" };
  const hash = await hashOf(token);
  const t = await retryRead(() =>
    db
      .prepare(`SELECT grant_id, expires_at, resource FROM mcp_token WHERE token_hash = ? AND kind = 'access'`)
      .bind(hash)
      .first<{ grant_id: string; expires_at: number; resource: string }>(),
    "mcp_token:" + hash
  );
  if (!t) return { error: "Invalid token" };
  if (Number(t.expires_at) <= Date.now()) return { error: "The access token expired" };
  if (t.resource !== resource) return { error: "The token is for another resource" };
  const grant = await liveGrant(db, t.grant_id);
  return grant ? { grant } : { error: "This connection was revoked" };
}

/** The grace box's AES key: from the refresh token itself, under another
 *  label than hashOf, so the stored hash doesn't give it. */
async function graceKey(refresh: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mcp-refresh-grace:" + refresh));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function sealGrace(refresh: string, answer: Record<string, unknown>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await graceKey(refresh), new TextEncoder().encode(JSON.stringify(answer)));
  return b64url(iv) + "." + b64url(new Uint8Array(ct));
}
async function openGrace(refresh: string, box: string): Promise<Record<string, unknown> | null> {
  try {
    const [iv, ct] = box.split(".");
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, await graceKey(refresh), fromB64url(ct));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

/** A new access and refresh token for the grant. `rotated`: the refresh
 *  token this answers; the answer is kept for it, sealed with its key, for
 *  a retry within REFRESH_GRACE_MS. */
async function issueTokens(db: D1Database, grant: { id: string; client_id: string }, resource: string, rotated?: string): Promise<Response> {
  const access = randomToken("opat_");
  const refresh = randomToken("oprt_");
  const now = Date.now();
  const answer = { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: MCP_SCOPE };
  const sealed = { ...answer, issued_at: now };
  const ins = `INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`;
  await db.batch([
    db.prepare(ins).bind(await hashOf(access), "access", grant.id, grant.client_id, resource, now + ACCESS_TTL_MS, now),
    db.prepare(ins).bind(await hashOf(refresh), "refresh", grant.id, grant.client_id, resource, now + REFRESH_TTL_MS, now),
    ...(rotated
      ? [db.prepare(`UPDATE mcp_token SET grace_box = ? WHERE token_hash = ? AND kind = 'refresh'`).bind(await sealGrace(rotated, sealed), await hashOf(rotated)),
          // Older answers of this grant are past their window: gone
          db.prepare(`UPDATE mcp_token SET grace_box = NULL WHERE grant_id = ? AND kind = 'refresh' AND grace_box IS NOT NULL AND used_at < ?`).bind(grant.id, now - REFRESH_GRACE_MS)]
      : [])
  ]);
  return json(answer);
}

/** A connection token lives a year, or until its connection is revoked */
export const STATIC_TOKEN_TTL_MS = 365 * 86400_000;
/** The grant's client_id of a connection token (no OAuth client row) */
export const STATIC_CLIENT_ID = "connection-token";

/** A connection token (connectionToken, mcp-account.ts) for an app that
 *  only takes a fixed header (Genspark, Taskade, voice-agent platforms): a
 *  grant of its own with one long-lived access token, no refresh. It shows
 *  in listConnections and stops with revokeConnection like any connection.
 *  null when the founder has MAX_GRANTS_PER_USER connections already. */
export async function createConnectionToken(db: D1Database, userId: string, label: string, issuer: string): Promise<{ token: string; grantId: string } | null> {
  if ((await activeGrantCount(db, userId)) >= MAX_GRANTS_PER_USER) return null;
  const grantId = crypto.randomUUID();
  const token = randomToken("opct_");
  const now = Date.now();
  await db.batch([
    db
      .prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL)`)
      .bind(grantId, userId, MCP_SCOPE, STATIC_CLIENT_ID, `${label} (token)`, new Date(now).toISOString()),
    db
      .prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`)
      .bind(await hashOf(token), grantId, STATIC_CLIENT_ID, resourceOf(issuer), now + STATIC_TOKEN_TTL_MS, now)
  ]);
  return { token, grantId };
}

/** The grant's client_id of an eval run's token (no OAuth client row) */
export const EVAL_CLIENT_ID = "eval-runner";
/** An eval run's grant: it works only on the eval company it was made for
 *  (grant.company_id, which never changes: no switchCompany, createCompany
 *  or fallback to another company; mcp-account.ts, mcp.ts). */
export const isEvalGrant = (grant: { client_id: string }) => grant.client_id === EVAL_CLIENT_ID;
/** An eval run's token lives this long (a scenario takes minutes) */
export const EVAL_TOKEN_TTL_MS = 3 * 3600_000;

/** An eval run's MCP token (admin API, POST /admin/api/eval/company/<id>/
 *  mcp-token; scripts/evals/run.mjs): a grant of the eval user pinned to the
 *  eval company, with one access token and no refresh. The caller checks
 *  that the company is an eval company and the user its eval owner. An
 *  earlier eval grant of the same company is revoked first (one at a time);
 *  deleting the eval company revokes it too (revokeEvalGrants). */
export async function issueEvalToken(db: D1Database, userId: string, companyId: string, issuer: string): Promise<string> {
  await revokeEvalGrants(db, companyId, userId);
  return issueBoundToken(db, { userId, companyId, issuer, clientId: EVAL_CLIENT_ID, name: "Eval runner", prefix: "opev_", ttlMs: EVAL_TOKEN_TTL_MS });
}

/** A grant on one company, with one access token and no refresh */
async function issueBoundToken(db: D1Database, o: { userId: string; companyId: string; issuer: string; clientId: string; name: string; prefix: string; ttlMs: number }): Promise<string> {
  const grantId = crypto.randomUUID();
  const token = randomToken(o.prefix);
  const now = Date.now();
  await db.batch([
    db
      .prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`)
      .bind(grantId, o.userId, o.companyId, MCP_SCOPE, o.clientId, o.name, new Date(now).toISOString()),
    db
      .prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`)
      .bind(await hashOf(token), grantId, o.clientId, resourceOf(o.issuer), now + o.ttlMs, now)
  ]);
  return token;
}

/** The connection Jan's Claude builds one company with (start-build.ts):
 *  bound to it like an eval run's, always as a member (grantCompany,
 *  mcp-account.ts), with BUILD_TOOLS only. It ends with Ready, Remove Jan, a
 *  handover, the company, or after this long */
export const BUILD_CLIENT_ID = "jan-builds";
export const BUILD_TOKEN_TTL_MS = 3 * 86400_000;
export const isBuildGrant = (grant: { client_id: string }) => grant.client_id === BUILD_CLIENT_ID;
/** What it may call: a website and its preview, and the company's log
 *  (companyLog: what Jan built, as a teammate). An allowlist, as an agent
 *  trial's (trial-rules.ts): anything else, also a tool added later, is
 *  refused. The company DO takes no code from it either, written or deployed
 *  (McpCaller.build: code could read the company's secrets). Arguments:
 *  buildRefuses */
export const BUILD_TOOLS: readonly string[] = ["listCompanies", "whoami", "readSkill", "listFiles", "readFile", "writeFile", "editFile", "listApps", "deployApp", "testApp", "testAppWrite", "screenshotPage", "companyLog"];
/** The documents it works with, by path: the website's, the brand's and
 *  research, and the ones in no folder (FIRM.md); no call notes
 *  (meetings/) or app files, and no ids */
const BUILD_FOLDER = /^(apps\/site|brand|research)(\/(?!(production|preview)(\/|$))[^/]+)*\/?$/;
/** A path with a "." or ".." part, also written as %2e or with backslashes */
const hasDots = (v: unknown) => /(^|\/)\.{1,2}(\/|$)/.test(String(v ?? "").replace(/%2e/gi, ".").replace(/%2f|%5c|\\/gi, "/").split("?")[0]);
const isBuildDocument = (v: unknown) => typeof v === "string" && (BUILD_FOLDER.test(v) || /^(?![0-9a-f]{8}-[0-9a-f]{4}-)[^/]+$/i.test(v));
export function buildRefuses(grant: { client_id: string }, name: string, args: Record<string, unknown> = {}): boolean {
  if (!isBuildGrant(grant)) return false;
  if (!BUILD_TOOLS.includes(name)) return true;
  if ([args.folder, args.title, args.id, args.path].some(hasDots)) return true;
  // Another site's page could carry what Claude read away in its address
  if (args.url !== undefined) return true;
  // (a missing argument: the tool's own error)
  if (name === "deployApp" && (args.goLive || !["apps/site", "apps/site/"].includes(String(args.folder ?? "apps/site")))) return true;
  if (name === "readFile") return args.id !== undefined && !isBuildDocument(args.id);
  if (name === "writeFile" || name === "editFile") return args.id !== undefined || (args.title !== undefined && !isBuildDocument(args.title));
  if (name === "listFiles") return !!args.folder && !BUILD_FOLDER.test(String(args.folder));
  return args.app !== undefined && args.app !== "site";
}
/** Works only on grant.company_id, which never changes. A colleague's, by
 *  their Claude organisation (auto-connect.ts), too */
export const isBoundGrant = (grant: { client_id: string }) => isEvalGrant(grant) || isBuildGrant(grant) || isAutoGrant(grant);

/** The caller checks that this user is in the company. One at a time */
export async function issueBuildToken(db: D1Database, userId: string, companyId: string, issuer: string): Promise<string> {
  await revokeBuildGrants(db, companyId);
  return issueBoundToken(db, { userId, companyId, issuer, clientId: BUILD_CLIENT_ID, name: "Jan's Claude", prefix: "opjb_", ttlMs: BUILD_TOKEN_TTL_MS });
}
export async function revokeBuildGrants(db: D1Database, companyId: string): Promise<void> {
  // (after a handover forgetMcpCompany marked it lost)
  const { results } = await db.prepare(`SELECT id FROM mcp_grant WHERE client_id = ? AND company_id IN (?, ?) AND revoked_at IS NULL`).bind(BUILD_CLIENT_ID, companyId, LOST_COMPANY + companyId).all<{ id: string }>();
  for (const g of results ?? []) await revokeGrant(db, g.id);
}

/** Jan was removed from a company ("Remove Jan", the members tool, a
 *  handover): the connection ends. The apps' previews have no sign-in, only
 *  an address Jan knows: they get new ones. What fails is tried once more,
 *  then an admin hears it */
export async function endBuilderAccess(env: Pick<Env, "DB" | "COMPANY_DO" | "ADMIN_EMAILS" | "RESEND_API_KEY">, companyId: string): Promise<void> {
  const stub = () => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as { renewPreviewAddresses(): Promise<number> };
  const twice = (p: () => Promise<unknown>) => p().catch(p).then(() => true, (e) => (console.error("builder access not ended", companyId, String(e).slice(0, 120)), false));
  const failed = [];
  if (!(await twice(() => revokeBuildGrants(env.DB, companyId)))) failed.push("ending the connection of Jan's Claude (it no longer reaches the company)");
  if (!(await twice(() => stub().renewPreviewAddresses()))) failed.push("new preview addresses: Jan still knows the old ones (CompanyDO renewPreviewAddresses)");
  if (failed.length) await alertAdmins(env, `Remove Jan: not finished for company ${companyId}`, `<p>Jan is out of company <code>${companyId}</code>, but this failed twice:</p><ul>${failed.map((f) => `<li>${f}</li>`).join("")}</ul>`);
}

/** The eval grants that work on this company, and with `userId` also that
 *  eval user's eval grants whose token has ended (one that switched to
 *  another company): revoked (their tokens and sessions go). */
export async function revokeEvalGrants(db: D1Database, companyId: string, userId?: string): Promise<void> {
  const ended = new Date(Date.now() - EVAL_TOKEN_TTL_MS).toISOString();
  const { results } = await db
    .prepare(`SELECT id FROM mcp_grant WHERE client_id = ?1 AND revoked_at IS NULL AND (company_id = ?2 OR (user_id = ?3 AND created_at < ?4))`)
    .bind(EVAL_CLIENT_ID, companyId, userId ?? null, ended)
    .all<{ id: string }>();
  for (const g of results ?? []) await revokeGrant(db, g.id);
}

/** An agent trial's one access token (mcp-trial.ts): no code, no refresh
 *  token; it ends with the trial. Stored as a hash like every token, so
 *  grantForAccessToken checks it as any other. The prefix optr_ makes a
 *  leaked one easy to recognize. */
export async function issueTrialToken(db: D1Database, grantId: string, clientId: string, resource: string, expiresAt: number): Promise<string> {
  const access = randomToken("optr_");
  await db
    .prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`)
    .bind(await hashOf(access), grantId, clientId, resource, expiresAt, Date.now())
    .run();
  return access;
}

/** The resource of a token request: none (the code's or token's own), or
 *  ours (with or without ?ref=: ourResource). */
function resourceParam(p: URLSearchParams, resource: string): { ok: true } | { error: Response } {
  const all = p.getAll("resource");
  if (!all.length) return { ok: true };
  if (all.length > 1 || !ourResource(all[0], resource)) return { error: oauthError("invalid_target", `Tokens here are only for ${resource}`) };
  return { ok: true };
}

/** S256 of the verifier equals the challenge (RFC 7636). */
async function pkceMatches(verifier: string | null, challenge: string): Promise<boolean> {
  if (!verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  return timingSafeEqual(b64url(await sha256(verifier)), challenge);
}

/** The boxes ticked on the Allow page, stored for the new grant: each one
 *  only while its person is still in that company. */
async function storeConsentTicks(db: D1Database, grantId: string, row: { user_id: string; client_name: string; attest?: string | null }): Promise<void> {
  if (!row.attest) return;
  let list: { c?: unknown; t?: unknown }[];
  try {
    list = JSON.parse(row.attest);
  } catch {
    return;
  }
  if (!Array.isArray(list)) return;
  const email = (await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(row.user_id).first<{ email: string | null }>())?.email ?? null;
  const theirs = new Set((await switchedOnCompanies(db, row.user_id)).map((c) => c.id));
  for (const a of list.slice(0, 50)) {
    if (typeof a?.c !== "string" || typeof a?.t !== "string" || !theirs.has(a.c)) continue;
    await recordAttestation(db, { companyId: a.c, grantId, userId: row.user_id, email, clientName: row.client_name, text: a.t, via: "consent" });
  }
}

/** Claude's auto-connect (auto-connect.ts): an access token for an hour, no
 *  refresh token (Claude brings a new assertion instead). */
async function autoConnectToken(request: Request, env: Env, p: URLSearchParams, issuer: string): Promise<Response> {
  const resource = resourceOf(issuer);
  const r = await autoConnect(request, env, p, { issuer, resource });
  if ("error" in r) return oauthError(r.error, r.description, r.status);
  const access = randomToken("opat_");
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`)
    .bind(await hashOf(access), r.grantId, r.clientId, resource, now + ACCESS_TTL_MS, now)
    .run();
  return json({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, scope: MCP_SCOPE });
}

/** POST /oauth/token: authorization_code (with PKCE) and refresh_token, and
 *  jwt-bearer while auto-connect is on. */
async function token(request: Request, env: Env, issuer: string): Promise<Response> {
  const db = env.DB;
  const text = await request.text().catch(() => "");
  if (text.length > 8000) return oauthError("invalid_request", "Too large");
  const p = new URLSearchParams(text);
  const resource = resourceOf(issuer);
  if (p.get("grant_type") === JWT_BEARER && p.getAll("grant_type").length === 1 && autoConnectOn(env)) return autoConnectToken(request, env, p, issuer);
  const client = await authenticateClient(db, request, p);
  if (!client) return oauthError("invalid_client", "Unknown client or wrong secret", 401);
  const res = resourceParam(p, resource);
  if ("error" in res) return res.error;
  const grantType = p.get("grant_type");

  if (grantType === "authorization_code") {
    const code = p.get("code") || "";
    const codeHash = await hashOf(code);
    const row = await db
      .prepare(`UPDATE mcp_code SET used_at = ? WHERE code_hash = ? AND used_at IS NULL RETURNING *`)
      .bind(Date.now(), codeHash)
      .first<{ user_id: string; preset: string; client_id: string; client_name: string; redirect_uri: string; code_challenge: string; resource: string; ref: string | null; expires_at: number; attest?: string | null }>();
    if (!row) {
      // Used before: whatever it gave stops (RFC 9700 4.4)
      const used = await db.prepare(`SELECT grant_id FROM mcp_code WHERE code_hash = ?`).bind(codeHash).first<{ grant_id: string | null }>();
      if (used?.grant_id) await revokeGrant(db, used.grant_id);
      return oauthError("invalid_grant", "Unknown or used code");
    }
    if (Number(row.expires_at) <= Date.now()) return oauthError("invalid_grant", "The code expired");
    if (row.client_id !== client.client_id) return oauthError("invalid_grant", "The code is for another client");
    if (p.get("redirect_uri") !== row.redirect_uri) return oauthError("invalid_grant", "redirect_uri differs from the authorization request");
    if (!(await pkceMatches(p.get("code_verifier"), row.code_challenge))) return oauthError("invalid_grant", "PKCE: code_verifier doesn't match");
    if (row.resource !== resource) return oauthError("invalid_target", "Wrong resource");
    // A code made before the one access level (5 minutes, at the deploy)
    if (row.preset !== MCP_SCOPE) return oauthError("invalid_grant", "This code is from before an update. Connect again.");
    // The grant is the user's: no company here (each session picks one);
    // the store's ref the authorization request carried, if any
    const grantId = crypto.randomUUID();
    const made = await db
      .prepare(
        `INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at, ref)
         SELECT ?1, ?2, NULL, ?3, ?4, ?5, ?6, ?8
          WHERE (SELECT COUNT(*) FROM mcp_grant WHERE user_id = ?2 AND revoked_at IS NULL) < ?7
            -- (an account deleted meanwhile: a sign-in cookie cached for minutes made the code; account.ts)
            AND EXISTS (SELECT 1 FROM "user" WHERE id = ?2)
         RETURNING id`
      )
      .bind(grantId, row.user_id, row.preset, row.client_id, row.client_name, new Date().toISOString(), MAX_GRANTS_PER_USER, cleanRef(row.ref))
      .first<{ id: string }>();
    if (!made && !(await db.prepare(`SELECT 1 AS x FROM "user" WHERE id = ?`).bind(row.user_id).first())) return oauthError("invalid_grant", "This account was deleted.");
    if (!made) return oauthError("invalid_grant", `You have ${MAX_GRANTS_PER_USER} connected agents. Revoke one under Connected agents (/mcp in a browser) first.`);
    await db.prepare(`UPDATE mcp_code SET grant_id = ? WHERE code_hash = ?`).bind(grantId, codeHash).run();
    // The Allow page's ticks (customer-data.ts), now for this grant
    await storeConsentTicks(db, grantId, row).catch((e) => console.error("attestations not stored", String(e).slice(0, 120)));
    return issueTokens(db, { id: grantId, client_id: row.client_id }, resource);
  }

  if (grantType === "refresh_token") {
    const refresh = p.get("refresh_token") || "";
    const h = await hashOf(refresh);
    const t = await db
      .prepare(`SELECT grant_id, client_id, resource, expires_at, used_at, grace_box FROM mcp_token WHERE token_hash = ? AND kind = 'refresh'`)
      .bind(h)
      .first<{ grant_id: string; client_id: string; resource: string; expires_at: number; used_at: number | null; grace_box: string | null }>();
    if (!t) return oauthError("invalid_grant", "Unknown refresh token");
    if (t.client_id !== client.client_id) return oauthError("invalid_grant", "The refresh token is for another client");
    // Rotated before: someone else may have it, so the grant stops
    const reuse = async () => {
      await revokeGrant(db, t.grant_id);
      return oauthError("invalid_grant", "This refresh token was used before; the connection is revoked. Connect again.");
    };
    // A retry within the grace window: the same answer, if its new refresh
    // token is still unused (else the chain moved on: real reuse)
    const retry = async (usedAt: number | null, box: string | null) => {
      if (!usedAt || !box || Date.now() - usedAt > REFRESH_GRACE_MS || t.resource !== resource) return null;
      const answer = await openGrace(refresh, box);
      const next = typeof answer?.refresh_token === "string" ? answer.refresh_token : "";
      if (!next) return null;
      const fresh = await db
        .prepare(`SELECT 1 FROM mcp_token WHERE token_hash = ? AND kind = 'refresh' AND used_at IS NULL AND grant_id = ?`)
        .bind(await hashOf(next), t.grant_id)
        .first();
      if (!fresh || !(await liveGrant(db, t.grant_id))) return null;
      const { issued_at, ...out } = answer as Record<string, unknown> & { issued_at?: number };
      const left = Math.max(0, Math.floor((Number(issued_at) + ACCESS_TTL_MS - Date.now()) / 1000));
      return json({ ...out, expires_in: Number.isFinite(left) ? left : out.expires_in });
    };
    if (t.used_at) return (await retry(Number(t.used_at), t.grace_box)) ?? reuse();
    if (Number(t.expires_at) <= Date.now()) return oauthError("invalid_grant", "The refresh token expired");
    if (t.resource !== resource) return oauthError("invalid_target", "Wrong resource");
    const took = await db.prepare(`UPDATE mcp_token SET used_at = ? WHERE token_hash = ? AND used_at IS NULL RETURNING grant_id`).bind(Date.now(), h).first();
    if (!took) {
      // Two requests at once: the other one is issuing; its answer may be sealed by now
      const again = await db.prepare(`SELECT used_at, grace_box FROM mcp_token WHERE token_hash = ?`).bind(h).first<{ used_at: number | null; grace_box: string | null }>();
      return (await retry(again?.used_at ?? null, again?.grace_box ?? null)) ?? new Response(JSON.stringify({ error: "temporarily_unavailable", error_description: "This refresh token is being used by another request. Try again in a moment." }), { status: 503, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "2" } });
    }
    const grant = await liveGrant(db, t.grant_id);
    if (!grant) return oauthError("invalid_grant", "This connection was revoked");
    return issueTokens(db, grant, resource, refresh);
  }

  return oauthError("unsupported_grant_type", "authorization_code or refresh_token");
}

/** POST /oauth/revoke (RFC 7009): a refresh token revokes its grant, an
 *  access token only itself. Always 200 for a known client. */
async function revoke(request: Request, env: Env): Promise<Response> {
  const db = env.DB;
  const text = await request.text().catch(() => "");
  const p = new URLSearchParams(text.slice(0, 8000));
  const client = await authenticateClient(db, request, p);
  if (!client) return oauthError("invalid_client", "Unknown client or wrong secret", 401);
  const h = await hashOf(p.get("token") || "");
  const t = await db.prepare(`SELECT kind, grant_id, client_id FROM mcp_token WHERE token_hash = ?`).bind(h).first<{ kind: string; grant_id: string; client_id: string }>();
  if (t && t.client_id === client.client_id) {
    if (t.kind === "refresh") await revokeGrant(db, t.grant_id);
    else await db.prepare(`DELETE FROM mcp_token WHERE token_hash = ?`).bind(h).run();
  }
  return json({});
}

// ---------- Authorization and consent ----------

interface AuthRequest {
  client: Client;
  redirect_uri: string;
  code_challenge: string;
  state: string;
  /** Always <issuer>/mcp (a ?ref= taken off into ref) */
  resource: string;
  /** The store's ref the client's resource carried (cleanRef), or null */
  ref: string | null;
}

/** Check an authorization request, or why it can't go on: said on a page
 *  here, never by a redirect. Anyone can register a client with any https
 *  redirect URI, so a redirect before the founder has seen anything would
 *  make openpolsia.com an open redirector (RFC 9700 4.11.2). */
async function checkAuthRequest(db: D1Database, issuer: string, p: URLSearchParams, ip: string | null): Promise<AuthRequest | { page: string }> {
  const client = await requestClient(db, p.get("client_id"), ip);
  if (typeof client === "string") return { page: client };
  const redirectUri = p.get("redirect_uri") || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
  if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) return { page: "The address to return to isn't one this app registered." };
  const state = p.get("state") || "";
  const fail = (error: string, description: string) => ({ page: `The app sent a request this server doesn't accept (${error}): ${description}.` });
  if (state.length > 2000) return fail("invalid_request", "state is too long");
  if (p.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = p.get("code_challenge") || "";
  if (!challenge) return fail("invalid_request", "PKCE is required: code_challenge with code_challenge_method S256");
  if (p.get("code_challenge_method") !== "S256") return fail("invalid_request", "PKCE: only code_challenge_method S256");
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE: code_challenge must be a base64url SHA-256");
  const resource = resourceOf(issuer);
  const asked = p.getAll("resource");
  const ours = asked.length === 1 ? ourResource(asked[0], resource) : null;
  if (asked.length > 1 || (asked.length === 1 && !ours)) return fail("invalid_target", `This server only gives access to ${resource}`);
  return { client, redirect_uri: redirectUri, code_challenge: challenge, state, resource, ref: ours?.ref ?? null };
}

function redirectWith(uri: string, params: Record<string, string>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

const errorPage = (message: string, status = 400) => new Response(oauthErrorPageHTML(message), { status, headers: CONSENT_HEADERS });

/** What a signed form may do: allow, or only go on in the questions before it */
type FormKind = "full" | "ask";

/** The signature that ties a form to this request and this user
 *  (the ref only when there is one: forms without one sign as before). */
const consentSig = (env: Env, userId: string, ts: string, r: AuthRequest, kind: FormKind) =>
  hmac(env.BETTER_AUTH_SECRET, ["mcp-consent-" + kind, userId, ts, r.client.client_id, r.redirect_uri, r.code_challenge, r.state, r.resource, ...(r.ref ? [r.ref] : [])].join("\n"));

/** The request as a form's hidden fields, signed now: every page gets its
 *  own CONSENT_TTL_MS, so time spent on a question is not taken off Allow's. */
async function signedFields(env: Env, userId: string, r: AuthRequest, kind: FormKind): Promise<Record<string, string>> {
  const ts = String(Date.now());
  return {
    client_id: r.client.client_id,
    redirect_uri: r.redirect_uri,
    response_type: "code",
    code_challenge: r.code_challenge,
    code_challenge_method: "S256",
    state: r.state,
    // The ref goes back in the resource, as the client sent it
    resource: r.resource + (r.ref ? `?ref=${r.ref}` : ""),
    ts,
    sig: await consentSig(env, userId, ts, r, kind)
  };
}

/** The pages' own text in the brand of the issuer the request is for
 *  (r.resource is <issuer>/mcp, checked); the request itself as it is */
const brandOfRequest = (r: AuthRequest) => brandOfHost(new URL(r.resource).hostname);

/** The Allow page. answer: what they said about their first company, sent
 *  along; back: where they said it (or skipped it). */
async function consentPage(env: Env, userId: string, r: AuthRequest, o: { error?: string; answer?: Onboarding | null; back?: Ask | null } = {}): Promise<Response> {
  const back = new URL(r.redirect_uri);
  const web = back.protocol === "https:" && !isLoopback(back.hostname);
  const html = consentPageHTML(
    {
      clientName: r.client.client_name,
      redirectHost: redirectHostOf(r.redirect_uri),
      verifiedHost: r.client.kind === "cimd" ? new URL(r.client.client_id).host : undefined,
      known: web && KNOWN_REDIRECT_URIS.has(back.origin + back.pathname) && !back.search,
      webRedirect: web,
      hidden: await signedFields(env, userId, r, "full"),
      error: o.error,
      answer: o.answer,
      back: o.back ? { hidden: await signedFields(env, userId, r, "ask"), ask: o.back } : null,
      // Companies that hold customer data (customer-data.ts): one box each
      attest: (await switchedOnCompanies(env.DB, userId)).map((c) => ({ id: c.id, text: attestText(c.name) })),
      attestNote: ATTEST_NOTE
    },
    brandOfRequest(r)
  );
  return new Response(html, { status: o.error ? 400 : 200, headers: CONSENT_HEADERS });
}

/** A question before the Allow page (connect-pages.ts). */
async function askPage(env: Env, userId: string, r: AuthRequest, lang: Lang, ask: Ask, error?: AnswerError): Promise<Response> {
  const html = askPageHTML(ask, { hidden: await signedFields(env, userId, r, "ask"), brand: brandOfRequest(r), lang, error });
  // Not no-store, as the Allow page is: the browser's own Back would show an error instead of the question
  return new Response(html, { status: error ? 400 : 200, headers: { ...CONSENT_HEADERS, "Cache-Control": "private, no-cache" } });
}

/** A click on a question page (or Back on the Allow page): the next page.
 *  It stores nothing, makes no code and never leaves this site; what they
 *  typed goes along in the form only. */
async function nextQuestion(request: Request, env: Env, userId: string, r: AuthRequest, p: URLSearchParams): Promise<Response> {
  // Not asked any more (they joined a company meanwhile, or said it on /start)
  const asks = await asksFirstCompany(env.DB, userId, request);
  if (!asks) return consentPage(env, userId, r);
  const linePage = (v: string | null): LinePage | null => (v === "new" || v === "grow" ? v : null);
  const page = linePage(p.get("page"));
  const at: Ask = { page: page ?? "choose", typed: page ?? linePage(p.get("typed")) ?? "new", text: (p.get("onboarding_text") || "").slice(0, ONBOARDING_TEXT_MAX) };
  const step = p.get("step");
  if (step === "skip") return consentPage(env, userId, r, { back: at });
  if (step === "choose" || linePage(step)) return askPage(env, userId, r, asks.lang, { ...at, page: linePage(step) ?? "choose" });
  if (step || !page) return askPage(env, userId, r, asks.lang, at);
  const given = answerOf(p, page);
  if ("error" in given) return askPage(env, userId, r, asks.lang, { ...at, text: given.text }, given.error);
  return consentPage(env, userId, r, { answer: given.answer, back: at });
}

/** POST /oauth/consent: the founder's answer, on the Allow page or on a
 *  question before it (those forms say which page they are). */
async function consent(request: Request, env: Env, auth: Auth, issuer: string): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return errorPage("You're signed out. Connect again from the app.", 401);
  const text = await request.text().catch(() => "");
  const p = new URLSearchParams(text.slice(0, 20_000));
  const r = await checkAuthRequest(env.DB, issuer, p, request.headers.get("cf-connecting-ip"));
  if ("page" in r) return errorPage(r.page);
  const ts = p.get("ts") || "";
  const sig = p.get("sig") || "";
  const age = Date.now() - Number(ts);
  const asking = p.has("page");
  if (!(age >= 0 && age < CONSENT_TTL_MS) || !timingSafeEqual(sig, await consentSig(env, session.user.id, ts, r, asking ? "ask" : "full"))) {
    return errorPage("This page expired. Connect again from the app.");
  }
  if (asking) return nextQuestion(request, env, session.user.id, r, p);
  if (p.get("decision") !== "allow") return redirectWith(r.redirect_uri, { error: "access_denied", error_description: "The founder said no", state: r.state, iss: issuer });
  // No company is picked here: the grant is the user's (a company_id the
  // form may still send is ignored)
  // Someone in no company yet: what they said about their first one. (A page
  // from before the questions had their own pages asked it in this form, also
  // with a link about them: one that can't be read is left out)
  const said = p.has("onboarding_text") && (await inNoCompany(env.DB, session.user.id).catch(() => false)) ? onboardingFromForm(p) : null;
  let answer: Onboarding | null = null;
  if (said && "error" in said) {
    if (said.input.method !== "surprise") {
      const page = said.input.method === "existing" ? "grow" : "new";
      return askPage(env, session.user.id, r, langOf(request), { page, typed: page, text: said.input.text }, "long");
    }
    answer = { method: "surprise", at: new Date().toISOString() };
  } else if (said) answer = said.onboarding;
  if ((await activeGrantCount(env.DB, session.user.id)) >= MAX_GRANTS_PER_USER) {
    return consentPage(env, session.user.id, r, { error: `You have ${MAX_GRANTS_PER_USER} connected agents. Revoke one under Connected agents (/mcp) first.`, answer });
  }
  // Never in the way of the connection: a choice that can't be stored is
  // lost. Left empty (only on such an older page): nothing waits any more
  if (said) {
    const store = answer ? saveOnboarding(env.DB, session.user.id, answer) : clearOnboarding(env.DB, session.user.id);
    await store.catch((e) => console.error("onboarding not stored", String(e).slice(0, 120)));
  }
  if (r.client.kind === "cimd") await storeCimd(env.DB, r.client);
  // Allow sits under "you agree to the Terms, the Privacy policy and the DPA": the
  // version in force is accepted (terms-versions.ts); never in the way
  await recordAccepted(env.DB, session.user.id, "consent").catch((e) => console.error("terms acceptance not stored", String(e).slice(0, 120)));
  // The founder's own browser: their country, when none is stored yet
  // (founder-country.ts; the token exchange may come from the client's servers)
  await recordCountry(env.DB, session.user.id, request);
  const code = randomToken("opac_");
  // The boxes ticked for companies that hold customer data (customer-data.ts),
  // only theirs with the switch on, with the sentence as shown: stored with
  // the grant once the code becomes one (token). None ticked: no column
  // (before migration 0154 too)
  const ticked = new Set(p.getAll("attest"));
  const attest = ticked.size ? (await switchedOnCompanies(env.DB, session.user.id)).filter((c) => ticked.has(c.id)).map((c) => ({ c: c.id, t: attestText(c.name) })) : [];
  await env.DB.prepare(
    `INSERT INTO mcp_code (code_hash, user_id, company_id, preset, client_id, client_name, redirect_uri, code_challenge, resource, ref, expires_at${attest.length ? ", attest" : ""})
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?${attest.length ? ", ?" : ""})`
  )
    .bind(await hashOf(code), session.user.id, MCP_SCOPE, r.client.client_id, r.client.client_name, r.redirect_uri, r.code_challenge, r.resource, r.ref, Date.now() + CODE_TTL_MS, ...(attest.length ? [JSON.stringify(attest)] : []))
    .run();
  return redirectWith(r.redirect_uri, { code, state: r.state, iss: issuer });
}

/** GET /oauth/authorize: sign in (the sign-in page: Google, Microsoft or an emailed link; back here), then the consent page; someone with no company yet is first asked what they want to do. */
async function authorize(request: Request, env: Env, url: URL, auth: Auth, issuer: string): Promise<Response> {
  const r = await checkAuthRequest(env.DB, issuer, url.searchParams, request.headers.get("cf-connecting-ip"));
  if ("page" in r) return errorPage(r.page);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    const signIn = signInRedirect(request, url.pathname + url.search);
    // A sign-up may start here, without the landing page: the client is
    // its source (signup-source.ts)
    return withOAuthTouch(request, url, signIn, { name: r.client.client_name, redirectHost: redirectHostOf(r.redirect_uri) });
  }
  const asks = await asksFirstCompany(env.DB, session.user.id, request);
  return asks ? askPage(env, session.user.id, r, asks.lang, { page: "choose", typed: "new", text: "" }) : consentPage(env, session.user.id, r);
}

/** The OAuth routes on the platform host, or null for any other path. */
export async function handleMcpOAuth(request: Request, env: Env, url: URL, auth: Auth): Promise<Response | null> {
  const path = url.pathname;
  const issuer = issuerOf(env, url);
  const m = request.method;
  const isPublic =
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource" + MCP_PATH ||
    path === "/oauth/register" ||
    path === "/oauth/token" ||
    path === "/oauth/revoke" ||
    path === "/.well-known/glama.json" ||
    path === "/.well-known/openai-apps-challenge";
  if (isPublic && m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path === "/.well-known/openai-apps-challenge" && m === "GET") return openaiAppsChallenge(env);
  if (path === "/.well-known/glama.json" && m === "GET") return Response.json(GLAMA_CONNECTOR, { headers: { ...CORS, "Cache-Control": "public, max-age=3600" } });
  if (path === "/.well-known/oauth-authorization-server" && m === "GET") return json(authorizationServerMetadata(issuer, autoConnectOn(env)));
  if ((path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource" + MCP_PATH) && m === "GET") {
    return json(protectedResourceMetadata(issuer, refOf(url)));
  }
  if (path === "/oauth/register" && m === "POST") return register(request, env);
  if (path === "/oauth/token" && m === "POST") return token(request, env, issuer);
  if (path === "/oauth/revoke" && m === "POST") return revoke(request, env);
  if (path === "/oauth/authorize" && m === "GET") return authorize(request, env, url, auth, issuer);
  if (path === "/oauth/consent" && m === "POST") return consent(request, env, auth, issuer);
  if (isPublic || path === "/oauth/authorize" || path === "/oauth/consent") return json({ error: "method_not_allowed" }, 405);
  return null;
}

/** The daily cron: expired codes and tokens, grants with no live token left
 *  (a day after they were made), sessions idle for 30 days or of a revoked
 *  grant, delete links a day after they expired, registered clients that
 *  never got a grant in a week, metadata document clients with no grant
 *  after a day. */
export async function pruneMcpAuth(db: D1Database): Promise<void> {
  const now = Date.now();
  const iso = new Date(now).toISOString();
  await db.prepare(`DELETE FROM mcp_code WHERE expires_at < ?`).bind(now - 86400_000).run();
  await db.prepare(`DELETE FROM mcp_token WHERE expires_at < ?`).bind(now).run();
  // Sealed refresh answers past their retry window (REFRESH_GRACE_MS)
  await db.prepare(`UPDATE mcp_token SET grace_box = NULL WHERE grace_box IS NOT NULL AND used_at < ?`).bind(now - REFRESH_GRACE_MS).run();
  await db
    .prepare(
      // (an auto-connect one has no refresh token, so often none: claude-org.ts pruneAutoConnect)
      `UPDATE mcp_grant SET revoked_at = ?1 WHERE revoked_at IS NULL AND created_at < ?2 AND client_id != '${AUTO_CLIENT_ID}'
         AND NOT EXISTS (SELECT 1 FROM mcp_token t WHERE t.grant_id = mcp_grant.id AND t.used_at IS NULL AND t.expires_at > ?3)`
    )
    .bind(iso, new Date(now - 86400_000).toISOString(), now)
    .run();
  await db
    .prepare(`DELETE FROM mcp_session WHERE last_used_at < ? OR grant_id IN (SELECT id FROM mcp_grant WHERE revoked_at IS NOT NULL)`)
    .bind(new Date(now - SESSION_IDLE_MS).toISOString())
    .run();
  await db.prepare(`DELETE FROM company_delete_code WHERE expires_at < ?`).bind(now - 86400_000).run();
  await db.prepare(`DELETE FROM mcp_token_link WHERE expires_at < ?`).bind(now - 86400_000).run().catch(() => {});
  await db
    .prepare(`DELETE FROM mcp_client WHERE kind = 'dcr' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.client_id = mcp_client.client_id)`)
    .bind(new Date(now - 7 * 86400_000).toISOString())
    .run();
  await db
    .prepare(`DELETE FROM mcp_client WHERE kind = 'cimd' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM mcp_grant g WHERE g.client_id = mcp_client.client_id)`)
    .bind(new Date(now - 86400_000).toISOString())
    .run();
}
