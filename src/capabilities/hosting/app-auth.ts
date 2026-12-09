// "Sign in with Google" for apps: a login broker on our own Google OAuth
// client (the one founders sign in with, auth.ts), so a founder's app signs
// its users in without an OAuth app of its own. Opt-in per app:
// openpolsia.json "auth": {"google": true} (apps.ts parseAppSettings).
//
//   app page ── /auth/google (the app's helper, app-runtime.ts) ── a random
//     s in a cookie sealed with AUTH_SECRET on the app's host, then to
//   <brand site>/app-auth/google?to=<the app's /auth/callback>&state=<SHA-256(s)>
//     GET, straight on (no page of ours): the return address checked (below),
//     our own state, PKCE (S256) and an OIDC nonce in a signed, HttpOnly
//     cookie on our site (10 minutes), then a 303 to Google with scopes
//     openid email profile only and prompt=select_account (Google's screen
//     names <brand>, the sign-in service). No CSRF check is needed here:
//     a flow started by another site ends in a token for its state hash,
//     which the visitor's sealed cookie refuses at the app's callback.
//   Google ── <brand site>/api/auth/callback/google?state=app.<...>&code=...
//     The redirect URI Better Auth already has registered on the Google
//     client for each brand: worker.ts hands the request here when the
//     state starts with APP_AUTH_STATE_PREFIX (Better Auth's states are
//     [A-Za-z0-9_-], never with a dot), so Google's console needs no change.
//     Our cookie's state must match; the code is exchanged with the PKCE
//     verifier; the ID token comes straight from Google's token endpoint
//     over TLS (OIDC Core 3.1.3.7), and its iss, aud, exp and nonce are
//     checked. Google's tokens are dropped at once, never stored.
//   ── 303 to the app's callback with op_auth=<token>: HMAC-signed here,
//     valid TOKEN_MS (2 minutes), audience = company/app/environment, the
//     app's state (only its hash: s itself never leaves the app's cookie),
//     and a single-use id
//   app's /auth/callback ── its sealed state cookie first (no cookie, or
//     another hash: refused before the token is spent), then POST
//     https://auth.openpolsia.internal/verify (answered in-process by
//     AppGateway, apps.ts: only for the app's own company, app and
//     environment; the id is taken once in the company DO) ── the app's own
//     session cookie (signed with env.AUTH_SECRET, a key of that app
//     environment and its session epoch). A leaked token is useless in
//     another browser: it lacks the sealed cookie, which only AUTH_SECRET
//     makes.
//
// Return addresses: only the path /auth/callback (query: only a same-site
// next path) on hosts the company serves (its website and app hosts on the
// apps domains, a preview with its token, its active own domains: the same
// resolution visitors get, worker.ts), of an app environment that asked
// for "auth" google; never an agent trial's. So no open redirect: the
// token only goes to the app's own callback.
//
// The same API answers the helper's email sign-in links: POST /link (a
// throttle per app and per visitor before a link is emailed) and POST
// /consume (a link's id, once).
//
// What the app gets: a per-company pseudonymous id (not Google's own id;
// the same across the company's apps, different in every other company),
// the email address, whether Google verified it, the name and the profile
// picture. We keep none of it: only the token's single-use id until it
// expires, and the daily count per app.

import type { Env } from "../../platform/types";
import { escapeHtml } from "../../platform/types";
import { b64url, fromB64url, sha256, timingSafeEqual } from "../../platform/encode";
import { brandOfHost, companyBrand, DEFAULT_BRAND, type Brand } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import type { AppEnv, AppTarget, Tier } from "./app-serve";
import { APP_MAIL_LIMITS } from "../email/app-mail";
import { visitorNet } from "./static-signups";
import { pictureOf } from "../../platform/picture";

/** The broker's start, on each brand's site */
export const APP_AUTH_START_PATH = "/app-auth/google";
/** Google's redirect URI (Better Auth's, already registered per brand) */
export const GOOGLE_CALLBACK_PATH = "/api/auth/callback/google";
/** Our states start with this; Better Auth's ([A-Za-z0-9_-]) never contain a dot */
export const APP_AUTH_STATE_PREFIX = "app.";
/** The verify API, answered by AppGateway for the calling app */
export const APP_AUTH_API_HOST = "auth.openpolsia.internal";
/** The broker's cookie on our site (state, PKCE verifier, nonce, return) */
export const APP_AUTH_COOKIE = "__Host-op_app_auth";
/** The app's callback: the only path a token goes to */
export const APP_AUTH_CALLBACK_PATH = "/auth/callback";
/** The token's query parameter on the app's callback, and the error's */
export const APP_AUTH_PARAM = "op_auth";
export const APP_AUTH_ERROR_PARAM = "op_auth_error";
/** The env names an app with "auth" gets */
export const AUTH_ENV_NAMES = ["AUTH_SECRET", "AUTH_URL"];

export const APP_AUTH_LIMITS = {
  /** The token handed to the app: valid this long, and single-use */
  tokenMs: 120_000,
  /** From the start to Google's answer */
  stateMs: 600_000,
  /** Google sign-ins per app per UTC day (each one a token) */
  perAppPerDay: 2000,
  /** Email sign-in links per app per UTC day: this share of the company's
   *  app email a day (APP_MAIL_LIMITS.daily, by plan), so links can't eat
   *  all of it; and per visitor (IPv4 address, IPv6 /64) per app */
  linksMailShare: 0.5,
  linksPerIpPerDay: 10,
  /** How long an email link lives (the helper's LINK_MINUTES), with slack */
  linkMs: 16 * 60_000
} as const;

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const enc = new TextEncoder();
const dec = new TextDecoder();

// ---------- Keys and tokens ----------

/** Key bytes of their own per purpose, derived (HKDF) from BETTER_AUTH_SECRET. */
async function derive(secret: string, info: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!secret) throw new Error("no signing secret");
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: enc.encode("openpolsia-app-auth"), info: enc.encode(info) }, base, 256);
  return new Uint8Array(bits);
}

async function hmacKey(secret: string, purpose: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", await derive(secret, "key|" + purpose), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function sign(secret: string, purpose: string, data: object): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(data)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, purpose), enc.encode(purpose + "|" + body)));
  return body + "." + b64url(sig);
}

/** The data of a value signed for this purpose and not expired (exp, ms), else null. */
async function unsign<T extends { exp: number }>(secret: string, purpose: string, value: string | null | undefined): Promise<T | null> {
  if (!secret || typeof value !== "string" || value.length > 4096) return null;
  const parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    // crypto.subtle.verify compares in constant time
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret, purpose), fromB64url(parts[1]), enc.encode(purpose + "|" + parts[0])))) return null;
    const data = JSON.parse(dec.decode(fromB64url(parts[0])));
    return data && typeof data === "object" && typeof data.exp === "number" && data.exp > Date.now() ? (data as T) : null;
  } catch {
    return null;
  }
}

/** env.AUTH_SECRET of one app environment: signs its session cookies and
 *  email sign-in links (the helper, app-runtime.ts). Its own per company,
 *  app and environment, so a preview session never works live, and it
 *  can't sign the broker's tokens (another key). */
export async function appSessionSecret(secret: string, companyId: string, app: string, env: AppEnv, epoch = 0): Promise<string> {
  // The epoch: setAppEnabled signOutUsers raises it, and every session and
  // email link of that app environment stops working
  return b64url(await derive(secret, `session|${companyId}|${app}|${env}${epoch > 0 ? `|${epoch}` : ""}`));
}

// ---------- The agent's proof (callApp, app-call.ts) ----------
//
// Claude, for a signed-in founder, sends a request to an app environment
// with AGENT_HEADER: the founder's id, email and name, the method and the
// path with its query, the body's SHA-256, valid AGENT_PROOF_MS, sealed as the helper seals
// its own values (HMAC-SHA-256 over "agent|<body>") with that app
// environment's AUTH_SECRET. So it is bound to the company, the app, the
// environment and its session epoch by the key, and to one request by its
// fields; the helper's handleAuth checks it (and opts.allowed) before
// getUser returns the user, with via "agent". Visitors never get the
// header through: the edge removes every x-openpolsia-* header
// (visitorRequest, withSpec).

export const AGENT_HEADER = "x-openpolsia-agent";
export const AGENT_PROOF_MS = 60_000;
/** The first runtime whose helper takes the proof (app-runtime.ts) */
export const AGENT_RUNTIME = "r23";

/** callApp's caps: what it sends (the path too) and reads back, and its calls per company
 *  (a minute: burstLimit; a day: dailyLimit, lifted when paid) */
export const CALL_APP_LIMITS = { bodyBytes: 64 * 1024, answerBytes: 32 * 1024, pathChars: 1000, perMinute: 30, perDay: 1000 } as const;

/** What the proof says (short names: it rides in a header). */
export interface AgentProof {
  id: string;
  email: string;
  name: string | null;
  /** method */
  m: string;
  /** path and query, as the app sees new URL(request.url) */
  p: string;
  /** the body's SHA-256 (base64url; of nothing without a body) */
  b: string;
  exp: number;
}

/** A value sealed as the helper's seal() does, with an app environment's AUTH_SECRET. */
export async function sealForApp(appSecret: string, purpose: string, data: object): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const body = b64url(enc.encode(JSON.stringify(data)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(purpose + "|" + body)));
  return body + "." + b64url(sig);
}

/** The proof for one request, signed with that app environment's AUTH_SECRET. */
export async function signAgentProof(
  secret: string,
  target: { companyId: string; app: string; env: AppEnv; epoch: number },
  who: { id: string; email: string; name: string | null },
  req: { method: string; url: string; body?: string },
  now = Date.now()
): Promise<string> {
  const u = new URL(req.url);
  const appSecret = await appSessionSecret(secret, target.companyId, target.app, target.env, target.epoch);
  const b = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(req.body ?? ""))));
  const proof: AgentProof = { id: who.id, email: who.email, name: who.name, m: req.method.toUpperCase(), p: u.pathname + u.search, b, exp: now + AGENT_PROOF_MS };
  return sealForApp(appSecret, "agent", proof);
}

/** The env strings of an app with "auth": AUTH_SECRET, and with "google"
 *  AUTH_URL (the broker's start on the company's brand's site;
 *  BETTER_AUTH_URL's for OpenPolsia, which is localhost in wrangler dev). */
export async function appAuthEnv(
  env: Pick<Env, "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL" | "DB">,
  companyId: string,
  app: string,
  appEnv: AppEnv,
  google: boolean,
  epoch = 0
): Promise<Record<string, string>> {
  const out: Record<string, string> = { AUTH_SECRET: await appSessionSecret(env.BETTER_AUTH_SECRET, companyId, app, appEnv, epoch) };
  if (!google) return out;
  const brand = await companyBrand(env.DB, companyId);
  const origin = brand.id === DEFAULT_BRAND.id ? String(env.BETTER_AUTH_URL || `https://${brand.siteDomain}`).replace(/\/+$/, "") : `https://${brand.siteDomain}`;
  return { ...out, AUTH_URL: origin + APP_AUTH_START_PATH };
}

/** What the broker's token says (short names: it rides in a URL). */
export interface AppAuthClaims {
  /** companyId/app/env */
  aud: string;
  /** the per-company pseudonymous user id */
  sub: string;
  email: string;
  /** Google verified the address */
  ev: boolean;
  name: string | null;
  pic: string | null;
  /** the app's state: SHA-256 of the random value in its sealed cookie */
  st: string;
  /** single-use id */
  jti: string;
  exp: number;
}

const TOKEN_PURPOSE = "app-auth-token";
const STATE_PURPOSE = "app-auth-state";

/** Email sign-in links an app may send a day, by the company's plan. */
export function linksPerAppPerDay(tier: Tier): number {
  return Math.max(1, Math.floor(APP_MAIL_LIMITS.daily[tier === "paid" ? "paid" : "free"] * APP_AUTH_LIMITS.linksMailShare));
}

/** The id an app sees for an email sign-in: per company, like the Google
 *  ids, and not tied to the session epoch (signing everyone out keeps it). */
export async function emailUserId(secret: string, companyId: string, email: string): Promise<string> {
  const key = await derive(secret, "user-id");
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${companyId}|email:${email.trim().toLowerCase()}`)));
  return "e_" + b64url(mac.slice(0, 18));
}

export const audienceOf = (companyId: string, app: string, env: AppEnv) => `${companyId}/${app}/${env}`;

/** The id an app sees for a Google account: the same in all of one
 *  company's apps, unlinkable between companies, never Google's own id. */
export async function pseudonymousId(secret: string, companyId: string, googleSub: string): Promise<string> {
  const key = await derive(secret, "user-id");
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${companyId}|${googleSub}`)));
  return "g_" + b64url(mac.slice(0, 18));
}

export async function signAppAuthToken(secret: string, claims: AppAuthClaims): Promise<string> {
  return sign(secret, TOKEN_PURPOSE, claims);
}

export async function verifyAppAuthToken(secret: string, token: string | null | undefined): Promise<AppAuthClaims | null> {
  const c = await unsign<AppAuthClaims>(secret, TOKEN_PURPOSE, token);
  if (!c || typeof c.aud !== "string" || typeof c.sub !== "string" || typeof c.email !== "string" || typeof c.jti !== "string" || typeof c.st !== "string") return null;
  return c;
}

// ---------- The broker on our site ----------

/** How a return address resolves: the worker's own host resolution. */
export type ResolveAppHost = (to: URL) => Promise<AppTarget | Response | null>;

/** The company DO's part (CompanyDO.appAuthInfo, appAuthConsume). */
export interface AppAuthDoor {
  appAuthInfo(app: string, env: AppEnv, previewToken: string | null): Promise<{ google: boolean } | { error: string }>;
  appAuthConsume(jti: string, exp: number): Promise<boolean>;
}
export function appAuthDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): AppAuthDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as AppAuthDoor;
}

/** The app's state parameter: its own random value, echoed in the token. */
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** A path on the same site: "/x", never "//host", no backslash or control
 *  characters (browsers read "/\\host" and "/\thost" as another host). */
export function isLocalPath(p: string): boolean {
  return p.startsWith("/") && !p.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(p) && p.length <= 1000;
}

/** A return address as given, or null: https (http only on localhost in
 *  wrangler dev), no user name, no port but the default, no fragment, the
 *  path /auth/callback, and no query but a same-site next path. */
export function parseReturnAddress(raw: string | null, env: Pick<Env, "LOCAL_DEV">): URL | null {
  if (!raw || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const local = env.LOCAL_DEV === "1" && (host === "localhost" || host.endsWith(".localhost"));
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null;
  if (u.username || u.password) return null;
  if (u.port && !local) return null;
  if (u.pathname !== APP_AUTH_CALLBACK_PATH) return null;
  const keys = [...u.searchParams.keys()];
  if (keys.some((k) => k !== "next") || keys.length > 1) return null;
  const next = u.searchParams.get("next");
  if (next !== null && !isLocalPath(next)) return null;
  u.hash = "";
  return u;
}

interface ResolvedReturn {
  to: URL;
  companyId: string;
  app: string;
  env: AppEnv;
}

/** A return address of an app environment that signs in with Google, or why not. */
async function resolveReturn(env: Env, raw: string | null, resolve: ResolveAppHost): Promise<ResolvedReturn | { error: string }> {
  const to = parseReturnAddress(raw, env);
  if (!to) return { error: "This sign-in link isn't valid." };
  let t: AppTarget | Response | null = null;
  try {
    t = await resolve(to);
  } catch {
    t = null;
  }
  if (!t || t instanceof Response || t.trial) return { error: "This address isn't an app that signs in here." };
  const token = t.via === "app-host" && t.env === "preview" ? String(t.token || "") : null;
  let info: { google: boolean } | { error: string };
  try {
    info = await appAuthDoor(env, t.companyId).appAuthInfo(t.app, t.env, token);
  } catch {
    return { error: "Sign-in is unavailable right now. Please try again in a minute." };
  }
  if ("error" in info) return { error: "This address isn't an app that signs in here." };
  if (!info.google) return { error: "This app hasn't turned on Sign in with Google." };
  return { to, companyId: t.companyId, app: t.app, env: t.env };
}

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"
};

function brokerPage(status: number, brand: Brand, title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title></head>` +
      `<body style="font-family:system-ui,-apple-system,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;color:#1a1a1a;text-align:center">` +
      body +
      `<p style="margin-top:40px;font-size:12px;color:#888">Sign-in by ${escapeHtml(brand.name)} · <a style="color:#888" href="https://${escapeHtml(brand.siteDomain)}/privacy">Privacy</a></p></body></html>`,
    { status, headers: PAGE_HEADERS }
  );
}

function messagePage(status: number, brand: Brand, text: string): Response {
  return brokerPage(status, brand, "Sign in", `<h1 style="font-size:20px">Sign in</h1><p style="color:#555">${escapeHtml(text)}</p>`);
}

/** GET: the return address checked, then straight to Google. */
export async function handleAppAuthStart(request: Request, env: Env, url: URL, resolve: ResolveAppHost): Promise<Response> {
  const brand = brandOfHost(url.hostname);
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  const rawTo = url.searchParams.get("to") || "";
  const state = url.searchParams.get("state") || "";
  if (!STATE_RE.test(state)) return messagePage(400, brand, "This sign-in link isn't valid. Go back to the app and try again.");
  const r = await resolveReturn(env, rawTo, resolve);
  if ("error" in r) return messagePage(400, brand, r.error);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return messagePage(503, brand, "Sign-in with Google is unavailable right now.");

  const ours = APP_AUTH_STATE_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(24)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const challenge = b64url(await sha256(verifier));
  const exp = Date.now() + APP_AUTH_LIMITS.stateMs;
  const cookie = await sign(env.BETTER_AUTH_SECRET, STATE_PURPOSE, { s: ours, v: verifier, n: nonce, to: r.to.toString(), st: state, c: r.companyId, a: r.app, e: r.env, exp });
  const google = new URL(GOOGLE_AUTHORIZE);
  google.searchParams.set("client_id", env.GOOGLE_CLIENT_ID);
  google.searchParams.set("redirect_uri", redirectUri(env, url));
  google.searchParams.set("response_type", "code");
  google.searchParams.set("scope", "openid email profile");
  google.searchParams.set("state", ours);
  google.searchParams.set("nonce", nonce);
  google.searchParams.set("code_challenge", challenge);
  google.searchParams.set("code_challenge_method", "S256");
  google.searchParams.set("prompt", "select_account");
  return new Response(null, {
    status: 303,
    headers: {
      Location: google.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": `${APP_AUTH_COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(APP_AUTH_LIMITS.stateMs / 1000)}`
    }
  });
}

/** Google's redirect URI on this site: the one Better Auth uses (auth.ts
 *  authBaseURL: firmkit.cc for Firmkit's site, else BETTER_AUTH_URL). */
function redirectUri(env: Pick<Env, "BETTER_AUTH_URL">, url: URL): string {
  const brand = brandOfHost(url.hostname);
  const base = brand.id !== DEFAULT_BRAND.id && url.hostname === brand.siteDomain ? `https://${brand.siteDomain}` : String(env.BETTER_AUTH_URL).replace(/\/+$/, "");
  return base + GOOGLE_CALLBACK_PATH;
}

/** Google's callback carries one of our states (else it is Better Auth's). */
export function isAppAuthCallback(url: URL): boolean {
  return url.pathname === GOOGLE_CALLBACK_PATH && (url.searchParams.get("state") || "").startsWith(APP_AUTH_STATE_PREFIX);
}

function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

interface StateCookie {
  s: string;
  v: string;
  n: string;
  to: string;
  st: string;
  c: string;
  a: string;
  e: AppEnv;
  exp: number;
}

/** The payload of an ID token Google's token endpoint just gave us. */
function idTokenClaims(idToken: unknown): Record<string, unknown> | null {
  if (typeof idToken !== "string") return null;
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    const c = JSON.parse(dec.decode(fromB64url(parts[1])));
    return c && typeof c === "object" ? c : null;
  } catch {
    return null;
  }
}

/** Google's callback for one of our states: check, exchange, mint, and on
 *  to the app. */
export async function handleAppAuthCallback(request: Request, env: Env, url: URL, resolve: ResolveAppHost): Promise<Response> {
  const brand = brandOfHost(url.hostname);
  const clear = `${APP_AUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  const fail = (status: number, text: string) => {
    const res = messagePage(status, brand, text);
    res.headers.append("Set-Cookie", clear);
    return res;
  };
  if (request.method !== "GET") return fail(405, "Method not allowed.");
  const st = await unsign<StateCookie>(env.BETTER_AUTH_SECRET, STATE_PURPOSE, cookieValue(request, APP_AUTH_COOKIE));
  const state = url.searchParams.get("state") || "";
  if (!st || typeof st.s !== "string" || !timingSafeEqual(st.s, state)) {
    return fail(400, "This sign-in expired or was started in another browser. Go back to the app and sign in again.");
  }
  // On to the app (its callback, our parameters added); the address
  // resolves to the same app environment again
  const r = await resolveReturn(env, st.to, resolve);
  if ("error" in r) return fail(400, r.error);
  if (r.companyId !== st.c || r.app !== st.a || r.env !== st.e) return fail(400, "This address isn't an app that signs in here.");
  const back = (params: Record<string, string>) => {
    const to = new URL(r.to);
    for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
    return new Response(null, { status: 303, headers: { Location: to.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Set-Cookie": clear } });
  };
  const googleError = url.searchParams.get("error");
  if (googleError) return back({ [APP_AUTH_ERROR_PARAM]: googleError === "access_denied" ? "access_denied" : "failed" });
  const code = url.searchParams.get("code");
  if (!code || code.length > 2048) return back({ [APP_AUTH_ERROR_PARAM]: "failed" });

  let tokens: Record<string, unknown> | null = null;
  try {
    const res = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri(env, url),
        grant_type: "authorization_code",
        code_verifier: st.v
      }).toString(),
      signal: AbortSignal.timeout(10_000)
    });
    tokens = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    if (!res.ok) console.log(JSON.stringify({ app_auth: "google_refused", status: res.status, company: st.c, app: st.a }));
  } catch (e) {
    console.log(JSON.stringify({ app_auth: "google_failed", error: String((e as Error)?.message || e).slice(0, 120), company: st.c, app: st.a }));
  }
  // Only the ID token is read; Google's access token is dropped here
  const id = idTokenClaims(tokens?.id_token);
  const now = Math.floor(Date.now() / 1000);
  if (
    !id ||
    !GOOGLE_ISSUERS.includes(String(id.iss)) ||
    id.aud !== env.GOOGLE_CLIENT_ID ||
    !(typeof id.exp === "number" && id.exp > now) ||
    typeof id.nonce !== "string" ||
    !timingSafeEqual(id.nonce, st.n) ||
    typeof id.sub !== "string" ||
    !id.sub ||
    typeof id.email !== "string" ||
    !id.email.includes("@")
  ) {
    return back({ [APP_AUTH_ERROR_PARAM]: "failed" });
  }
  if (!(await reserveDailyLimit(env.DB, `app_auth:${r.companyId}:${r.app}`, APP_AUTH_LIMITS.perAppPerDay))) {
    console.log(JSON.stringify({ app_auth: "daily_limit", company: r.companyId, app: r.app }));
    return back({ [APP_AUTH_ERROR_PARAM]: "unavailable" });
  }
  const claims: AppAuthClaims = {
    aud: audienceOf(r.companyId, r.app, r.env),
    sub: await pseudonymousId(env.BETTER_AUTH_SECRET, r.companyId, id.sub),
    email: id.email.trim().toLowerCase().slice(0, 254),
    ev: id.email_verified === true || id.email_verified === "true",
    name: typeof id.name === "string" ? id.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) || null : null,
    pic: pictureOf(id.picture),
    st: st.st,
    jti: b64url(crypto.getRandomValues(new Uint8Array(16))),
    exp: Date.now() + APP_AUTH_LIMITS.tokenMs
  };
  console.log(JSON.stringify({ app_auth: "signed_in", company: r.companyId, app: r.app, env: r.env }));
  return back({ [APP_AUTH_PARAM]: await signAppAuthToken(env.BETTER_AUTH_SECRET, claims) });
}

// ---------- The verify API for apps (AppGateway) ----------

export function isAppAuthApiRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname.toLowerCase() === APP_AUTH_API_HOST;
  } catch {
    return false;
  }
}

/** The helper's calls, for the calling app environment only (p):
 *  - POST /verify {token}: the broker's token, once: the user and the state hash;
 *  - POST /link {ip}: may this visitor get an email sign-in link now (the
 *    app's and the visitor's daily throttle);
 *  - POST /consume {jti, exp, email}: an email link's id, once, and the
 *    user id of that address (emailUserId). */
export async function handleAppAuthApi(request: Request, env: Env, p: { companyId: string; app: string; env: AppEnv; tier?: Tier }): Promise<Response> {
  const u = new URL(request.url);
  const routes = ["/verify", "/link", "/consume"];
  if (request.method !== "POST" || !routes.includes(u.pathname)) return Response.json({ error: "Only POST /verify, /link and /consume (the helper's handleAuth does it)." }, { status: 404 });
  const raw = await request.text().catch(() => "");
  if (raw.length > 8192) return Response.json({ error: "too large" }, { status: 413 });
  let j: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) j = parsed;
  } catch {}
  const aud = audienceOf(p.companyId, p.app, p.env);
  const takeOnce = async (key: string, exp: number): Promise<Response | null> => {
    let fresh = false;
    try {
      fresh = await appAuthDoor(env, p.companyId).appAuthConsume(key, exp);
    } catch (e) {
      console.log(JSON.stringify({ app_auth: "consume_failed", error: String((e as Error)?.message || e).slice(0, 120), company: p.companyId, app: p.app }));
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
    return fresh ? null : Response.json({ error: "used" }, { status: 400 });
  };

  if (u.pathname === "/link") {
    // The visitor: an IPv4 address, an IPv6 /64 (one connection gets a whole /64)
    const net = visitorNet(typeof j.ip === "string" ? j.ip.slice(0, 64) : "");
    const ipKey = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env.BETTER_AUTH_SECRET, "link-ip"), enc.encode(`${new Date().toISOString().slice(0, 10)}|${net}`))).slice(0, 12));
    const ok =
      (await reserveDailyLimit(env.DB, `app_auth_link_ip:${p.companyId}:${p.app}:${ipKey}`, APP_AUTH_LIMITS.linksPerIpPerDay)) &&
      (await reserveDailyLimit(env.DB, `app_auth_link:${p.companyId}:${p.app}`, linksPerAppPerDay(p.tier === "paid" ? "paid" : "free")));
    if (!ok) console.log(JSON.stringify({ app_auth: "link_limit", company: p.companyId, app: p.app }));
    return ok ? Response.json({ ok: true }) : Response.json({ error: "Too many sign-in links asked for today. Please try again tomorrow." }, { status: 429 });
  }

  if (u.pathname === "/consume") {
    const jti = typeof j.jti === "string" ? j.jti : "";
    const exp = Number(j.exp);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(jti) || !(exp > Date.now()) || exp > Date.now() + APP_AUTH_LIMITS.linkMs) return Response.json({ error: "expired" }, { status: 400 });
    const email = typeof j.email === "string" ? j.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !email.includes("@")) return Response.json({ error: "no email" }, { status: 400 });
    return (await takeOnce(`${aud}|link:${jti}`, exp)) || Response.json({ ok: true, id: await emailUserId(env.BETTER_AUTH_SECRET, p.companyId, email) });
  }

  const c = await verifyAppAuthToken(env.BETTER_AUTH_SECRET, typeof j.token === "string" ? j.token : "");
  if (!c) return Response.json({ error: "expired" }, { status: 400 });
  if (!timingSafeEqual(c.aud, aud)) return Response.json({ error: "not for this app" }, { status: 400 });
  const used = await takeOnce(`${aud}|${c.jti}`, c.exp);
  if (used) return used;
  return Response.json({ user: { id: c.sub, email: c.email, emailVerified: c.ev, name: c.name, picture: c.pic }, state: c.st });
}

// ---------- Single use (the company DO) ----------

export const APP_AUTH_USED_SQL = `CREATE TABLE IF NOT EXISTS app_auth_used (jti TEXT PRIMARY KEY, exp INTEGER NOT NULL)`;

/** Take a token's id once (false when it was taken before). Expired ids
 *  are dropped: an expired token fails its own check anyway. */
export function consumeAppAuthJti(sql: { exec(q: string, ...b: unknown[]): Iterable<unknown> }, jti: string, exp: number): boolean {
  if (typeof jti !== "string" || !jti || jti.length > 300 || !(exp > Date.now())) return false;
  sql.exec(APP_AUTH_USED_SQL);
  sql.exec("DELETE FROM app_auth_used WHERE exp < ?", Date.now());
  return [...sql.exec("INSERT INTO app_auth_used (jti, exp) VALUES (?, ?) ON CONFLICT(jti) DO NOTHING RETURNING jti", jti, Math.floor(exp))].length > 0;
}

/** openpolsia.json "auth": {"google": true}: checked strictly at deploy. */
export function parseAuthSetting(v: unknown, file: string): { google: boolean } | { error: string } {
  const example = `{"auth": {"google": true}}`;
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: `"auth" in ${file} is an object, like ${example}.` };
  const extra = Object.keys(v).filter((k) => k !== "google");
  if (extra.length) return { error: `"auth" in ${file} has unknown keys (${extra.slice(0, 3).join(", ")}); only "google" is read, like ${example}.` };
  const g = (v as { google?: unknown }).google;
  if (g !== undefined && typeof g !== "boolean") return { error: `"auth".google in ${file} is true or false, like ${example}.` };
  return { google: g === true };
}

/** The same, read leniently from a deployed version (never an error). */
export function lenientAuthSetting(v: unknown): { google: boolean } | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return { google: (v as { google?: unknown }).google === true };
}
