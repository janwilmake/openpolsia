// "Sign in with Google" and "Sign in with Microsoft" for apps: a login
// broker on our own Google OAuth client and Entra app (the ones founders
// sign in with, auth.ts), so a founder's app signs its users in without an
// OAuth app of its own. One switch per app: openpolsia.json (or
// firmkit.json) "auth": true (apps.ts parseAppSettings); Google, Microsoft
// and email links are then always on. Microsoft runs the same flow as
// Google below, with /app-auth/microsoft and Better Auth's registered
// /api/auth/callback/microsoft (our "app." states), and only a verified
// email (auth.ts microsoftClaims and microsoftVerifiedEmail: the
// platform's own rules, so no nOAuth); "unverified" goes back to the app.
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
// for "auth"; never an agent trial's. So no open redirect: the
// token only goes to the app's own callback.
//
// The same API answers the helper's email sign-in links: POST /link (a
// throttle per app and per visitor before a link is emailed) and POST
// /consume (a link's id, once); and POST /team (since r24): an email's
// role in the app's own company, for getUser's user.team.
//
// What the app gets: a per-company pseudonymous id (not Google's or
// Microsoft's own id; the same across the company's apps, different in
// every other company), the email address, whether the provider verified
// it, the name and (Google only) the profile picture. We keep none of it: only the token's single-use id until it
// expires, and the daily count per app.

import { holdsCustomerData, subprocessor } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { b64url, fromB64url, timingSafeEqual } from "../../platform/encode";
import { companyBrand, DEFAULT_BRAND } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import type { AppEnv, AppTarget, Tier } from "./app-serve";
import { APP_MAIL_LIMITS } from "../email/app-mail";
import { visitorNet } from "./static-signups";
import { roleByEmail } from "../../platform/members";

/** The broker's start, on each brand's site (an app's env.AUTH_URL) */
export const APP_AUTH_START_PATH = "/app-auth/google";
/** Microsoft's start, next to it (the r24 helper derives it from AUTH_URL) */
export const APP_AUTH_MICROSOFT_START_PATH = "/app-auth/microsoft";
/** Google's redirect URI (Better Auth's, already registered per brand) */
export const GOOGLE_CALLBACK_PATH = "/api/auth/callback/google";
/** Microsoft's redirect URI (Better Auth's, already registered on the Entra app per brand) */
export const MICROSOFT_CALLBACK_PATH = "/api/auth/callback/microsoft";
export type AppAuthProvider = "google" | "microsoft";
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
/** env.COMPANY (app-company.ts): only with the one switch "auth": true */
export const COMPANY_ENV_NAME = "COMPANY";

export const APP_AUTH_LIMITS = {
  /** The token handed to the app: valid this long, and single-use */
  tokenMs: 120_000,
  /** From the start to Google's answer */
  stateMs: 600_000,
  /** Google and Microsoft sign-ins per app per UTC day (each one a token) */
  perAppPerDay: 2000,
  /** Email sign-in links per app per UTC day: this share of the company's
   *  app email a day (APP_MAIL_LIMITS.daily, by plan), so links can't eat
   *  all of it; and per visitor (IPv4 address, IPv6 /64) per app */
  linksMailShare: 0.5,
  linksPerIpPerDay: 10,
  /** How long an email link lives (the helper's LINK_MINUTES), with slack */
  linkMs: 16 * 60_000
} as const;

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

export async function sign(secret: string, purpose: string, data: object): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(data)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, purpose), enc.encode(purpose + "|" + body)));
  return body + "." + b64url(sig);
}

/** The data of a value signed for this purpose and not expired (exp, ms), else null. */
export async function unsign<T extends { exp: number }>(secret: string, purpose: string, value: string | null | undefined): Promise<T | null> {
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
export async function appSessionSecret(secret: string, companyId: string, app: string, env: AppEnv, epoch = 0, salt: string | null = null): Promise<string> {
  // The epoch: setAppEnabled signOutUsers raises it, and every session and
  // email link of that app environment stops working. The salt: the app's
  // own, made when it was created (apps made before it have none), so an app
  // deleted and made again under its name never has the old key
  return b64url(await derive(secret, `session|${companyId}|${app}|${env}${epoch > 0 ? `|${epoch}` : ""}${salt ? `|s:${salt}` : ""}`));
}

/** What one app environment's keys are derived from besides its company,
 *  name and environment: its session epoch and its own salt. */
export interface AuthKeyParts {
  epoch: number;
  salt: string | null;
}

// ---------- The company pass (env.COMPANY, app-company.ts) ----------
//
// env.COMPANY acts for a person only with a pass the app can't make: signed
// with a key derived from BETTER_AUTH_SECRET for "company-pass" and the
// company, app, environment, salt and session epoch (AUTH_SECRET is another
// key, and the app holds that one). Made by the platform only where it
// verified the person itself: the broker's token (/verify: Google's or
// Microsoft's ID token), a sign-in link the platform saw go to that mailbox
// (/consume with the link's pass, app-company-run.ts linkPassesIn), and callApp (the
// founder's or a member's own connection). The helper keeps it in a cookie
// of its own (COMPANY_PASS.cookie, runtime r37); callApp sends it in
// COMPANY_PASS.header, which the edge strips from visitors. Short-lived; a
// raised epoch (signOutUsers, someone removed from the team or given a
// lower role: raiseAllAuthEpochs) ends every pass of that app environment.

export const COMPANY_PASS = {
  cookie: "__Host-op_pass",
  header: "x-openpolsia-pass",
  /** A pass from a sign-in: the person signs in again after this */
  sessionMs: 12 * 3600_000,
  /** callApp's, for one request */
  agentMs: 60_000,
  /** A sign-in link's (as the link: 15 minutes, with slack) */
  linkMs: 16 * 60_000
} as const;

/** What a pass says (short names: it rides in a cookie). */
export interface CompanyPass {
  /** the person's email (verified by the platform) */
  e: string;
  /** "s": from a sign-in; "a": callApp's, for one request (its method m) */
  k: "s" | "a";
  m?: string;
  exp: number;
}

export const passPurpose = (t: { companyId: string; app: string; env: AppEnv } & AuthKeyParts) => `company-pass|${t.companyId}|${t.app}|${t.env}|${t.epoch}|${t.salt || ""}`;

export async function signCompanyPass(secret: string, target: { companyId: string; app: string; env: AppEnv } & AuthKeyParts, email: string, o: { kind: "s" | "a"; method?: string; now?: number } = { kind: "s" }): Promise<string> {
  const now = o.now ?? Date.now();
  const pass: CompanyPass = { e: String(email).trim().toLowerCase(), k: o.kind, ...(o.kind === "a" ? { m: String(o.method || "GET").toUpperCase() } : {}), exp: now + (o.kind === "a" ? COMPANY_PASS.agentMs : COMPANY_PASS.sessionMs) };
  return sign(secret, passPurpose(target), pass);
}

/** A link pass for this sign-in link (jti) and this email, else false. */
export async function linkPassOk(secret: string, aud: string, lp: unknown, jti: string, email: string): Promise<boolean> {
  const d = await unsign<{ j: string; e: string; exp: number }>(secret, `link-pass|${aud}`, typeof lp === "string" ? lp : null);
  return !!d && timingSafeEqual(String(d.j), jti) && d.e === String(email).trim().toLowerCase();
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

/** What sealForApp (or the helper's seal) sealed for this purpose, when
 *  the seal holds and exp hasn't passed; else null (env.COMPANY reads the
 *  helper's session cookie and the agent's proof with it: app-company-run.ts). */
export async function unsealForApp<T extends { exp: number }>(appSecret: string, purpose: string, value: string | null | undefined): Promise<T | null> {
  if (!appSecret || typeof value !== "string" || value.length > 4096) return null;
  const i = value.indexOf(".");
  if (i < 1) return null;
  try {
    const key = await crypto.subtle.importKey("raw", enc.encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    // crypto.subtle.verify compares in constant time
    if (!(await crypto.subtle.verify("HMAC", key, fromB64url(value.slice(i + 1)), enc.encode(purpose + "|" + value.slice(0, i))))) return null;
    const data = JSON.parse(dec.decode(fromB64url(value.slice(0, i))));
    return data && typeof data === "object" && typeof data.exp === "number" && data.exp > Date.now() ? (data as T) : null;
  } catch {
    return null;
  }
}

/** The proof for one request, signed with that app environment's AUTH_SECRET. */
export async function signAgentProof(
  secret: string,
  target: { companyId: string; app: string; env: AppEnv; epoch: number; salt?: string | null },
  who: { id: string; email: string; name: string | null },
  req: { method: string; url: string; body?: string },
  now = Date.now()
): Promise<string> {
  const u = new URL(req.url);
  const appSecret = await appSessionSecret(secret, target.companyId, target.app, target.env, target.epoch, target.salt ?? null);
  const b = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(req.body ?? ""))));
  const proof: AgentProof = { id: who.id, email: who.email, name: who.name, m: req.method.toUpperCase(), p: u.pathname + u.search, b, exp: now + AGENT_PROOF_MS };
  return sealForApp(appSecret, "agent", proof);
}

/** The env strings of an app with "auth": AUTH_SECRET and AUTH_URL (the
 *  broker's Google start on the company's brand's site; BETTER_AUTH_URL's
 *  for OpenPolsia, which is localhost in wrangler dev; Microsoft's start
 *  is next to it). */
export async function appAuthEnv(
  env: Pick<Env, "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL" | "DB">,
  companyId: string,
  app: string,
  appEnv: AppEnv,
  epoch = 0,
  social = true,
  salt: string | null = null
): Promise<Record<string, string>> {
  const out: Record<string, string> = { AUTH_SECRET: await appSessionSecret(env.BETTER_AUTH_SECRET, companyId, app, appEnv, epoch, salt) };
  // An older version's {"google": false} or {}: email links only, no broker
  if (!social) return out;
  // A company that holds customer data, and neither Google nor Microsoft
  // has a DPA with us yet (subprocessors.ts): email links only (app-mail.ts
  // still sends those). A switch that can't be read throws: no env is
  // built on a guess (subprocessors.ts SwitchUnreadable)
  if (!subprocessor("google-signin").dpa && !subprocessor("microsoft-signin").dpa && (await holdsCustomerData(env.DB, companyId))) return out;
  return { ...out, AUTH_URL: (await brandSiteOrigin(env, companyId)) + APP_AUTH_START_PATH };
}

/** The site of the company's brand (BETTER_AUTH_URL's for OpenPolsia,
 *  localhost in wrangler dev): the broker, and env.COMPANY's file links. */
export async function brandSiteOrigin(env: Pick<Env, "BETTER_AUTH_URL" | "DB">, companyId: string): Promise<string> {
  const brand = await companyBrand(env.DB, companyId);
  return brand.id === DEFAULT_BRAND.id ? String(env.BETTER_AUTH_URL || `https://${brand.siteDomain}`).replace(/\/+$/, "") : `https://${brand.siteDomain}`;
}

/** What the broker's token says (short names: it rides in a URL). */
export interface AppAuthClaims {
  /** companyId/app/env */
  aud: string;
  /** the per-company pseudonymous user id */
  sub: string;
  email: string;
  /** The provider verified the address */
  ev: boolean;
  name: string | null;
  pic: string | null;
  /** the app's state: SHA-256 of the random value in its sealed cookie */
  st: string;
  /** single-use id */
  jti: string;
  exp: number;
  /** "microsoft"; absent: Google */
  pv?: "microsoft";
}

const TOKEN_PURPOSE = "app-auth-token";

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

/** The id an app sees for a Google account (g_) or a Microsoft account
 *  (m_, of its tenant and object id): the same in all of one company's
 *  apps, unlinkable between companies, never the provider's own id. */
export async function pseudonymousId(secret: string, companyId: string, sub: string, provider: AppAuthProvider = "google"): Promise<string> {
  const key = await derive(secret, "user-id");
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(provider === "google" ? `${companyId}|${sub}` : `${companyId}|ms:${sub}`)));
  return (provider === "google" ? "g_" : "m_") + b64url(mac.slice(0, 18));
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

/** Whether an app environment signs in; only: the providers an older version's {"google": ...} allows (none: all). */
export type AppAuthInfo = { on: boolean; only?: AppAuthProvider[] };

/** The company DO's part (CompanyDO.appAuthInfo, appAuthConsume). */
export interface AppAuthDoor {
  appAuthInfo(app: string, env: AppEnv, previewToken: string | null): Promise<AppAuthInfo | { error: string }>;
  appAuthConsume(jti: string, exp: number): Promise<boolean>;
  /** env.COMPANY's pass for a person the platform verified (null: no "auth": true there) */
  appCompanyPass(app: string, env: AppEnv, email: string): Promise<string | null>;
}
export function appAuthDoor(env: Pick<Env, "COMPANY_DO">, companyId: string): AppAuthDoor {
  return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as AppAuthDoor;
}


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

// ---------- The verify API for apps (AppGateway) ----------

export function isAppAuthApiRequest(request: Request): boolean {
  try {
    return new URL(request.url).hostname.toLowerCase() === APP_AUTH_API_HOST;
  } catch {
    return false;
  }
}

/** The helper's calls, for the calling app environment only (p):
 *  - POST /verify {token}: the broker's token, once: the user, the provider and the state hash
 *    (and env.COMPANY's pass, for a verified address);
 *  - POST /link {ip}: may this visitor get an email sign-in link now (the
 *    app's and the visitor's daily throttle);
 *  - POST /consume {jti, exp, email, lp}: an email link's id, once, and the
 *    user id of that address (emailUserId); with the link pass the platform
 *    added when it mailed the link (lp), env.COMPANY's pass too;
 *  - POST /team {email}: that address's role in this app's own company
 *    ("owner", "admin", "member" or null), asked live on each request
 *    (members.ts roleByEmail: a verified account of that email); only for
 *    an app environment with "auth" on, each call counted (p.count: as one
 *    of the app's outgoing requests). */
export async function handleAppAuthApi(request: Request, env: Env, p: { companyId: string; app: string; env: AppEnv; tier?: Tier; count?: () => void }): Promise<Response> {
  const u = new URL(request.url);
  const routes = ["/verify", "/link", "/consume", "/team"];
  if (request.method !== "POST" || !routes.includes(u.pathname)) return Response.json({ error: "Only POST /verify, /link, /consume and /team (the helper's handleAuth and getUser do it)." }, { status: 404 });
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

  if (u.pathname === "/team") {
    let on: boolean;
    try {
      on = await authOnCached(env, p.companyId, p.app, p.env);
    } catch (e) {
      console.log(JSON.stringify({ app_auth: "team_failed", error: String((e as Error)?.message || e).slice(0, 120), company: p.companyId, app: p.app }));
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
    if (!on) return Response.json({ error: 'This app environment has no sign-in ("auth": true).' }, { status: 403 });
    p.count?.();
    const email = typeof j.email === "string" ? j.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !email.includes("@")) return Response.json({ team: null });
    try {
      return Response.json({ team: await roleByEmail(env.DB, p.companyId, email) });
    } catch (e) {
      console.log(JSON.stringify({ app_auth: "team_failed", error: String((e as Error)?.message || e).slice(0, 120), company: p.companyId, app: p.app }));
      return Response.json({ error: "unavailable" }, { status: 503 });
    }
  }

  if (u.pathname === "/consume") {
    const jti = typeof j.jti === "string" ? j.jti : "";
    const exp = Number(j.exp);
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(jti) || !(exp > Date.now()) || exp > Date.now() + APP_AUTH_LIMITS.linkMs) return Response.json({ error: "expired" }, { status: 400 });
    const email = typeof j.email === "string" ? j.email.trim().toLowerCase() : "";
    if (!email || email.length > 254 || !email.includes("@")) return Response.json({ error: "no email" }, { status: 400 });
    const used = await takeOnce(`${aud}|link:${jti}`, exp);
    if (used) return used;
    // A company pass only for a link the platform saw go to this mailbox (since r37)
    const pass = (await linkPassOk(env.BETTER_AUTH_SECRET, aud, j.lp, jti, email)) ? await companyPassFor(env, p, email) : null;
    return Response.json({ ok: true, id: await emailUserId(env.BETTER_AUTH_SECRET, p.companyId, email), ...(pass ? { pass, passMs: COMPANY_PASS.sessionMs } : {}) });
  }

  const c = await verifyAppAuthToken(env.BETTER_AUTH_SECRET, typeof j.token === "string" ? j.token : "");
  if (!c) return Response.json({ error: "expired" }, { status: 400 });
  if (!timingSafeEqual(c.aud, aud)) return Response.json({ error: "not for this app" }, { status: 400 });
  const used = await takeOnce(`${aud}|${c.jti}`, c.exp);
  if (used) return used;
  // The provider verified the address: env.COMPANY's pass (the helper keeps it since r37)
  const pass = c.ev === true ? await companyPassFor(env, p, c.email) : null;
  return Response.json({ user: { id: c.sub, email: c.email, emailVerified: c.ev, name: c.name, picture: c.pic }, provider: c.pv === "microsoft" ? "microsoft" : "google", state: c.st, ...(pass ? { pass, passMs: COMPANY_PASS.sessionMs } : {}) });
}

/** The company DO's pass for this person (no pass when it can't: the sign-in goes on without one). */
async function companyPassFor(env: Env, p: { companyId: string; app: string; env: AppEnv }, email: string): Promise<string | null> {
  try {
    return await appAuthDoor(env, p.companyId).appCompanyPass(p.app, p.env, String(email).trim().toLowerCase());
  } catch (e) {
    console.log(JSON.stringify({ app_auth: "pass_failed", error: String((e as Error)?.message || e).slice(0, 120), company: p.companyId, app: p.app }));
    return null;
  }
}

/** Whether an app environment signs in (the company DO's authInfo), kept
 *  in this isolate for APP_AUTH_ON_CACHE_MS: getUser asks /team on every
 *  request, a deploy that turns "auth" off counts within that time. */
const APP_AUTH_ON_CACHE_MS = 30_000;
const authOnCache = new Map<string, { on: boolean; at: number }>();
/** Tests: forget what was kept (a company of the same id deployed again). */
export function resetAppAuthOnCache(): void {
  authOnCache.clear();
}
async function authOnCached(env: Env, companyId: string, app: string, appEnv: AppEnv): Promise<boolean> {
  const key = `${companyId}|${app}|${appEnv}`;
  const hit = authOnCache.get(key);
  if (hit && Date.now() - hit.at < APP_AUTH_ON_CACHE_MS) return hit.on;
  const info = await appAuthDoor(env, companyId).appAuthInfo(app, appEnv, null);
  const on = !("error" in info) && info.on === true;
  if (authOnCache.size > 1000) authOnCache.clear();
  authOnCache.set(key, { on, at: Date.now() });
  return on;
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

/** openpolsia.json (or firmkit.json) "auth": true, checked strictly at
 *  deploy (false: off). The old {"google": true} is refused with its fix. */
export function parseAuthSetting(v: unknown, file: string): boolean | { error: string } {
  if (typeof v === "boolean") return v;
  return { error: `"auth" in ${file} is now one switch: write "auth": true (Google, Microsoft and email links are always on; who may do what is decided in the app's code).` };
}

/** What a deployed version's "auth" turns on. */
export type AuthMethods = { google: boolean; microsoft: boolean; links: boolean };

/** The same, read leniently from a deployed version (never an error):
 *  true: Google, Microsoft and email links (the links' email placeholder too).
 *  An older version's object, as it was deployed: {"google": true} Google,
 *  {"google": false} or {} neither; email links only with its own "email": true. */
export function lenientAuthSetting(v: unknown): AuthMethods | null {
  if (v === true) return { google: true, microsoft: true, links: true };
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return { google: (v as { google?: unknown }).google === true, microsoft: false, links: false };
}
