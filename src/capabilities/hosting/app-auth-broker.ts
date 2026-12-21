// Sign-in for apps (app-auth.ts): the pages on our own site that send a
// visitor to Google or Microsoft and back to the app. Apart from
// app-auth.ts, which a company's object needs: these bring our own sign-in
// (auth.ts).
import { requireDpa } from "../../platform/subprocessors";
import { microsoftClaims, microsoftOn, microsoftVerifiedEmail } from "../../platform/auth";
import { brandOfHost, brandSiteHost, DEFAULT_BRAND, type Brand } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import { b64url, fromB64url, sha256, timingSafeEqual } from "../../platform/encode";
import { pictureOf } from "../../platform/picture";
import { escapeHtml, type Env } from "../../platform/types";
import {
  APP_AUTH_COOKIE,
  APP_AUTH_ERROR_PARAM,
  APP_AUTH_LIMITS,
  APP_AUTH_MICROSOFT_START_PATH,
  APP_AUTH_PARAM,
  APP_AUTH_START_PATH,
  APP_AUTH_STATE_PREFIX,
  GOOGLE_CALLBACK_PATH,
  MICROSOFT_CALLBACK_PATH,
  appAuthDoor,
  audienceOf,
  parseReturnAddress,
  pseudonymousId,
  sign,
  signAppAuthToken,
  unsign,
  type AppAuthClaims,
  type AppAuthInfo,
  type AppAuthProvider,
  type ResolveAppHost
} from "./app-auth";
import type { AppEnv, AppTarget } from "./app-serve";
import { OPEN_KEY_PATH } from "./app-open-config";

const dec = new TextDecoder();
const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
// Microsoft: personal, work and school accounts (the "common" tenant), as the platform's sign-in
const MICROSOFT_AUTHORIZE = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize";
const MICROSOFT_TOKEN = "https://login.microsoftonline.com/common/oauth2/v2.0/token";
const STATE_PURPOSE = "app-auth-state";
/** The app's state parameter: its own random value, echoed in the token. */
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

interface ResolvedReturn {
  to: URL;
  companyId: string;
  app: string;
  env: AppEnv;
}

/** A return address of an app environment that signs in ("auth"), or why not. */
async function resolveReturn(env: Env, raw: string | null, resolve: ResolveAppHost, provider: AppAuthProvider): Promise<ResolvedReturn | { error: string }> {
  const to = parseReturnAddress(raw, env);
  if (!to) return { error: "This sign-in link isn't valid." };
  let t: AppTarget | Response | null = null;
  try {
    t = await resolve(to);
  } catch {
    t = null;
  }
  if (!t || t instanceof Response || t.trial) return { error: "This address isn't an app that signs in here." };
  // One of the app's users' own domains (app-user-domains.ts): its DNS isn't the app's
  if (t.usersDomain) return { error: "Sign-in happens on the app's own address, not on this domain." };
  const token = t.via === "app-host" && t.env === "preview" ? String(t.token || "") : null;
  let info: AppAuthInfo | { error: string };
  try {
    info = await appAuthDoor(env, t.companyId).appAuthInfo(t.app, t.env, token);
  } catch {
    return { error: "Sign-in is unavailable right now. Please try again in a minute." };
  }
  if ("error" in info) return { error: "This address isn't an app that signs in here." };
  // Open Access's key page (app-open-pages.ts) of an app with "open", else the app's own sign-in
  if (to.pathname === OPEN_KEY_PATH ? info.open !== true : info.on !== true) return { error: "This app hasn't turned on sign-in." };
  if (info.only && !info.only.includes(provider)) return { error: `This app doesn't sign in with ${provider === "microsoft" ? "Microsoft" : "Google"}. Go back to the app and use another way.` };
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

/** The broker's start for this path, or null. */
export function appAuthStartProvider(url: URL): AppAuthProvider | null {
  return url.pathname === APP_AUTH_START_PATH ? "google" : url.pathname === APP_AUTH_MICROSOFT_START_PATH ? "microsoft" : null;
}

/** GET: the return address checked, then straight to Google or Microsoft (by the path). */
export async function handleAppAuthStart(request: Request, env: Env, url: URL, resolve: ResolveAppHost): Promise<Response> {
  const brand = brandOfHost(url.hostname);
  const provider = appAuthStartProvider(url) || "google";
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  const rawTo = url.searchParams.get("to") || "";
  const state = url.searchParams.get("state") || "";
  if (!STATE_RE.test(state)) return messagePage(400, brand, "This sign-in link isn't valid. Go back to the app and try again.");
  const r = await resolveReturn(env, rawTo, resolve, provider);
  if ("error" in r) return messagePage(400, brand, r.error);
  // A company that holds customer data: this provider only with a DPA (subprocessors.ts); the email link still works
  if (await requireDpa(env.DB, r.companyId, provider === "google" ? "google-signin" : "microsoft-signin")) {
    return messagePage(403, brand, `This app doesn't sign in with ${provider === "microsoft" ? "Microsoft" : "Google"} right now. Go back to the app and use an email link.`);
  }
  if (provider === "google" && (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)) return messagePage(503, brand, "Sign-in with Google is unavailable right now.");
  if (provider === "microsoft" && !microsoftOn(env)) return messagePage(503, brand, "Sign-in with Microsoft is unavailable right now. Go back to the app and use Google or an email link.");

  const ours = APP_AUTH_STATE_PREFIX + b64url(crypto.getRandomValues(new Uint8Array(24)));
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const challenge = b64url(await sha256(verifier));
  const exp = Date.now() + APP_AUTH_LIMITS.stateMs;
  const cookie = await sign(env.BETTER_AUTH_SECRET, STATE_PURPOSE, { s: ours, v: verifier, n: nonce, to: r.to.toString(), st: state, c: r.companyId, a: r.app, e: r.env, p: provider, exp });
  const to = new URL(provider === "google" ? GOOGLE_AUTHORIZE : MICROSOFT_AUTHORIZE);
  to.searchParams.set("client_id", provider === "google" ? env.GOOGLE_CLIENT_ID : env.MICROSOFT_CLIENT_ID!);
  to.searchParams.set("redirect_uri", redirectUri(env, url, provider));
  to.searchParams.set("response_type", "code");
  if (provider === "microsoft") to.searchParams.set("response_mode", "query");
  to.searchParams.set("scope", "openid email profile");
  to.searchParams.set("state", ours);
  to.searchParams.set("nonce", nonce);
  to.searchParams.set("code_challenge", challenge);
  to.searchParams.set("code_challenge_method", "S256");
  to.searchParams.set("prompt", "select_account");
  return new Response(null, {
    status: 303,
    headers: {
      Location: to.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": `${APP_AUTH_COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.floor(APP_AUTH_LIMITS.stateMs / 1000)}`
    }
  });
}

/** The provider's redirect URI on this site: the one Better Auth uses
 *  (auth.ts authBaseURL: the Firmkit site asked, firmkit.ai or the former
 *  firmkit.cc, else BETTER_AUTH_URL), registered on Google's client and the
 *  Entra app. The state cookie is on this host, so the callback is too. */
function redirectUri(env: Pick<Env, "BETTER_AUTH_URL">, url: URL, provider: AppAuthProvider): string {
  const brand = brandOfHost(url.hostname);
  const host = brandSiteHost(url.hostname);
  const base = brand.id !== DEFAULT_BRAND.id && host ? `https://${host}` : String(env.BETTER_AUTH_URL).replace(/\/+$/, "");
  return base + (provider === "google" ? GOOGLE_CALLBACK_PATH : MICROSOFT_CALLBACK_PATH);
}

/** A provider's callback carries one of our states (else it is Better Auth's). */
export function isAppAuthCallback(url: URL): boolean {
  return (url.pathname === GOOGLE_CALLBACK_PATH || url.pathname === MICROSOFT_CALLBACK_PATH) && (url.searchParams.get("state") || "").startsWith(APP_AUTH_STATE_PREFIX);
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
  /** the provider (absent: Google, a cookie from before Microsoft) */
  p?: AppAuthProvider;
  exp: number;
}

/** The payload of an ID token the provider's token endpoint just gave us. */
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

/** Who signed in, by the provider's ID token: the account's own id
 *  (Google: sub; Microsoft: tid and oid), the email, verified or not
 *  (Microsoft: only a verified one, else "unverified"), name and picture. */
type SignedIn = { sub: string; email: string; ev: boolean; name: string | null; pic: string | null } | "failed" | "unverified";

function googleSignedIn(idToken: unknown, env: Env, nonce: string): SignedIn {
  const id = idTokenClaims(idToken);
  const now = Math.floor(Date.now() / 1000);
  if (
    !id ||
    !GOOGLE_ISSUERS.includes(String(id.iss)) ||
    id.aud !== env.GOOGLE_CLIENT_ID ||
    !(typeof id.exp === "number" && id.exp > now) ||
    typeof id.nonce !== "string" ||
    !timingSafeEqual(id.nonce, nonce) ||
    typeof id.sub !== "string" ||
    !id.sub ||
    typeof id.email !== "string" ||
    !id.email.includes("@")
  ) {
    return "failed";
  }
  return { sub: id.sub, email: id.email, ev: id.email_verified === true || id.email_verified === "true", name: typeof id.name === "string" ? id.name : null, pic: pictureOf(id.picture) };
}

/** The platform's rules (auth.ts): issued for our Entra app by the tenant
 *  it names, not expired, this request's nonce, an account id; and the
 *  email only when verified (a personal account, or xms_edov). */
function microsoftSignedIn(idToken: unknown, env: Env, nonce: string): SignedIn {
  const c = microsoftClaims(typeof idToken === "string" ? idToken : undefined, { clientId: env.MICROSOFT_CLIENT_ID || "", nonce });
  if (!c) return "failed";
  const email = microsoftVerifiedEmail(c);
  if (!email) return "unverified";
  return { sub: `${c.tid}:${c.oid}`, email, ev: true, name: typeof c.name === "string" ? c.name : null, pic: null };
}

/** A provider's callback for one of our states: check, exchange, mint, and on
 *  to the app. */
export async function handleAppAuthCallback(request: Request, env: Env, url: URL, resolve: ResolveAppHost): Promise<Response> {
  const brand = brandOfHost(url.hostname);
  const provider: AppAuthProvider = url.pathname === MICROSOFT_CALLBACK_PATH ? "microsoft" : "google";
  const clear = `${APP_AUTH_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  const fail = (status: number, text: string) => {
    const res = messagePage(status, brand, text);
    res.headers.append("Set-Cookie", clear);
    return res;
  };
  if (request.method !== "GET") return fail(405, "Method not allowed.");
  const st = await unsign<StateCookie>(env.BETTER_AUTH_SECRET, STATE_PURPOSE, cookieValue(request, APP_AUTH_COOKIE));
  const state = url.searchParams.get("state") || "";
  // Our state, and the provider this sign-in went to (a code never goes to the other's token endpoint)
  if (!st || typeof st.s !== "string" || !timingSafeEqual(st.s, state) || (st.p || "google") !== provider) {
    return fail(400, "This sign-in expired or was started in another browser. Go back to the app and sign in again.");
  }
  // On to the app (its callback, our parameters added); the address
  // resolves to the same app environment again
  const r = await resolveReturn(env, st.to, resolve, provider);
  if ("error" in r) return fail(400, r.error);
  if (r.companyId !== st.c || r.app !== st.a || r.env !== st.e) return fail(400, "This address isn't an app that signs in here.");
  const back = (params: Record<string, string>) => {
    const to = new URL(r.to);
    for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
    return new Response(null, { status: 303, headers: { Location: to.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Set-Cookie": clear } });
  };
  const providerError = url.searchParams.get("error");
  if (providerError) return back({ [APP_AUTH_ERROR_PARAM]: providerError === "access_denied" ? "access_denied" : "failed" });
  const code = url.searchParams.get("code");
  if (!code || code.length > 4096) return back({ [APP_AUTH_ERROR_PARAM]: "failed" });

  let tokens: Record<string, unknown> | null = null;
  try {
    const res = await fetch(provider === "google" ? GOOGLE_TOKEN : MICROSOFT_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        code,
        client_id: provider === "google" ? env.GOOGLE_CLIENT_ID : env.MICROSOFT_CLIENT_ID || "",
        client_secret: provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.MICROSOFT_CLIENT_SECRET || "",
        redirect_uri: redirectUri(env, url, provider),
        grant_type: "authorization_code",
        code_verifier: st.v,
        ...(provider === "microsoft" ? { scope: "openid email profile" } : {})
      }).toString(),
      signal: AbortSignal.timeout(10_000)
    });
    tokens = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    if (!res.ok) console.log(JSON.stringify({ app_auth: `${provider}_refused`, status: res.status, company: st.c, app: st.a }));
  } catch (e) {
    console.log(JSON.stringify({ app_auth: `${provider}_failed`, error: String((e as Error)?.message || e).slice(0, 120), company: st.c, app: st.a }));
  }
  // Only the ID token is read (straight from the token endpoint over TLS,
  // OIDC Core 3.1.3.7); the provider's access token is dropped here
  const who = provider === "google" ? googleSignedIn(tokens?.id_token, env, st.n) : microsoftSignedIn(tokens?.id_token, env, st.n);
  if (who === "failed" || who === "unverified") return back({ [APP_AUTH_ERROR_PARAM]: who });
  if (!(await reserveDailyLimit(env.DB, `app_auth:${r.companyId}:${r.app}`, APP_AUTH_LIMITS.perAppPerDay))) {
    console.log(JSON.stringify({ app_auth: "daily_limit", company: r.companyId, app: r.app }));
    return back({ [APP_AUTH_ERROR_PARAM]: "unavailable" });
  }
  const claims: AppAuthClaims = {
    aud: audienceOf(r.companyId, r.app, r.env),
    sub: await pseudonymousId(env.BETTER_AUTH_SECRET, r.companyId, who.sub, provider),
    email: who.email.trim().toLowerCase().slice(0, 254),
    ev: who.ev,
    name: who.name ? who.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200) || null : null,
    pic: who.pic,
    st: st.st,
    jti: b64url(crypto.getRandomValues(new Uint8Array(16))),
    exp: Date.now() + APP_AUTH_LIMITS.tokenMs,
    ...(provider === "microsoft" ? { pv: "microsoft" as const } : {})
  };
  console.log(JSON.stringify({ app_auth: "signed_in", provider, company: r.companyId, app: r.app, env: r.env }));
  return back({ [APP_AUTH_PARAM]: await signAppAuthToken(env.BETTER_AUTH_SECRET, claims) });
}
