import { betterAuth, type BetterAuthOptions } from "better-auth";
import { addOAuthServerContext, createAuthMiddleware, getOAuthState } from "better-auth/api";
import { magicLink } from "better-auth/plugins/magic-link";
import { D1Dialect } from "kysely-d1";
import { microsoftOn, type Env } from "./types";
import { recordSignupSource } from "./signup-source";
import { recordCountry } from "./founder-country";
import { DEFAULT_BRAND, siteBrandOf, brandSiteHost, type Brand } from "./brand";
import { pictureOf } from "./picture";
import { b64url, fromB64url, sha256, timingSafeEqual } from "./encode";
import { recordAccepted } from "./terms-versions";
import { mailStepsFromLink, recordMailStepsAtSignUp, type MailStepsSeen } from "./mail-steps";

/** Better Auth's base URL for a request: a brand's own site for that
 *  brand's host, as asked (firmkit.ai, and firmkit.cc for the sign-ins
 *  that stay there, an OAuth consent on firmkit.cc: Google sends the
 *  founder back to that host, and the session cookie is that host's,
 *  host-only), else BETTER_AUTH_URL (openpolsia.com; localhost in wrangler
 *  dev). Only the fixed brand sites (brand.ts brandSiteHost), never a Host
 *  header as such. Each such host's callback,
 *  https://<host>/api/auth/callback/google (and /callback/microsoft), must
 *  be an authorized redirect URI of the Google OAuth client (and the Entra app). */
export function authBaseURL(env: Pick<Env, "BETTER_AUTH_URL">, url?: URL | null): { baseURL: string; brand: Brand } {
  const site = url ? siteBrandOf(url.hostname) : null;
  if (site && site.id !== DEFAULT_BRAND.id) return { baseURL: `https://${brandSiteHost(url!.hostname)}`, brand: site };
  return { baseURL: env.BETTER_AUTH_URL, brand: DEFAULT_BRAND };
}

/** Better Auth for one request (its URL picks the brand's host,
 *  authBaseURL). A new user's brand is the host they signed up on
 *  (user.brand, migration 0047): their new companies get that brand's
 *  addresses (companies.ts). */
export function createAuth(env: Env, url?: URL | null) {
  return betterAuth(authOptions(env, url));
}

/** The same for a Google or Microsoft sign-in started by a button under
 *  "By signing in you agree to ..." (sign-in.ts): its state, kept on the
 *  server and bound to this browser, says so (Better Auth's serverContext:
 *  never from a request's body), and the callback that completes it stores
 *  the acceptance for the account that signed in (and, for an account it
 *  made, the choice next to it about emails: mail-steps.ts). A sign-in started any
 *  other way (an invite's page, the admin's, a POST to /api/auth) has none. */
export function signInPageAuth(env: Env, url?: URL | null, mail?: MailStepsSeen | null): Auth {
  const context = { [TERMS_SHOWN]: true, ...(mail ? { [MAIL_STEPS]: mail } : {}) };
  return betterAuth({ ...authOptions(env, url), hooks: { before: createAuthMiddleware(async () => addOAuthServerContext(context)) } }) as unknown as Auth;
}
const TERMS_SHOWN = "termsShown";
/** The emails after sign-up, as chosen next to the terms (mail-steps.ts):
 *  stored by the callback only when it made the account */
const MAIL_STEPS = "mailSteps";

/** How a sign-in session started (session.sign_in, migration 0105) */
export type SignInMethod = "google" | "microsoft" | "email-link";

export { microsoftOn };

/** Better Auth's options (createAuth; emailLinkAuth adds one plugin and
 *  marks its sessions "email-link"). */
function authOptions(env: Env, url?: URL | null, via?: SignInMethod) {
  const { baseURL, brand } = authBaseURL(env, url);
  // The picture of the Google account that signed in on this request (one
  // instance per request): user.image on sign-up and again on each sign-in
  // (pictureOf: only Google's own picture hosts, else none). undefined: no
  // Google sign-in here.
  let googlePicture: string | null | undefined;
  // How this request signs in (session.sign_in): set by the provider that
  // answered, or by the instance (emailLinkAuth)
  let signIn: SignInMethod | undefined = via;
  // The account this request made, if it made one (the user hook runs before the session's)
  let made: string | undefined;
  return {
    database: {
      dialect: new D1Dialect({ database: env.DB }),
      type: "sqlite"
    },
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    // The name and picture come from Google only (user.image is shown to
    // the people one shares a company with): nobody sets them by hand
    disabledPaths: ["/update-user"],
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
        mapProfileToUser: (profile) => {
          googlePicture = pictureOf(profile.picture);
          signIn = "google";
          // (undefined, not the raw claim, when it is no Google picture)
          return { image: googlePicture ?? undefined };
        }
      },
      // Sign in with Microsoft: personal, work and school accounts (the
      // "common" tenant), only when both secrets are set. Only `openid
      // email profile` (no Graph, no refresh token); only by the redirect
      // (an ID token posted to /sign-in/social is refused); state and PKCE
      // (S256) are Better Auth's, the nonce ours (microsoftSignInRedirect).
      // The user is microsoftUserInfo's: a verified email, else no
      // sign-in. As with Google, an existing user of that email is that
      // account (Better Auth links only when the provider and the user
      // both verified the address); else a new user, as Google's.
      ...(microsoftOn(env)
        ? {
            microsoft: {
              clientId: env.MICROSOFT_CLIENT_ID!,
              clientSecret: env.MICROSOFT_CLIENT_SECRET!,
              tenantId: "common",
              prompt: "select_account" as const,
              disableDefaultScope: true,
              scope: ["openid", "email", "profile"],
              disableIdTokenSignIn: true,
              disableProfilePhoto: true,
              getUserInfo: async (tokens: { idToken?: string }) => {
                // The callback's state names the nonce that went out with it
                const state = url?.pathname.endsWith("/callback/microsoft") ? url.searchParams.get("state") : null;
                const info = state ? microsoftUserInfo(tokens.idToken, { clientId: env.MICROSOFT_CLIENT_ID!, nonce: await microsoftNonce(env.BETTER_AUTH_SECRET, state) }) : null;
                if (!info) {
                  console.log("microsoft sign-in refused: no verified email, or the token isn't this request's");
                  return null;
                }
                signIn = "microsoft";
                // (the claims as they are: Better Auth's profile type lists every optional claim)
                return { user: info.user, data: info.data as never };
              }
            }
          }
        : {})
    },
    session: {
      cookieCache: {
        enabled: true,
        maxAge: 60 * 5
      }
    },
    // We only use Google for sign-in and never call Google APIs, so don't keep
    // the OAuth tokens Google returns: not on account creation, and don't
    // refresh them on later sign-ins.
    account: {
      updateAccountOnSignIn: false
    },
    databaseHooks: {
      // A new user: where they came from (the first-visit cookie on the
      // sign-in callback, signup-source.ts), the brand's host they signed
      // up on (user.brand, written after Better Auth's own insert; NULL is
      // OpenPolsia) and their country (founder-country.ts). None of these
      // ever fails the sign-up.
      user: {
        create: {
          after: async (user, ctx) => {
            made = user.id;
            await env.DB.prepare(`UPDATE "user" SET brand = ? WHERE id = ? AND brand IS NULL`)
              .bind(brand.id, user.id)
              .run()
              .catch((e) => console.log("user brand not stored", String(e).slice(0, 120)));
            const cookie = ctx?.request?.headers.get("cookie") ?? ctx?.headers?.get("cookie") ?? null;
            await recordSignupSource(env.DB, user.id, cookie);
            await recordCountry(env.DB, user.id, ctx?.request);
          }
        }
      },
      // A sign-in: how it started (session.sign_in: the admin pages take
      // only Google's, admin.ts; a session that can't be marked ends at
      // once); the country, for a user from before it was
      // stored (founder-country.ts; first seen wins, so this changes
      // nothing later); with Google, the account's picture now (never
      // fails it)
      session: {
        create: {
          after: async (session, ctx) => {
            if (signIn) {
              const marked = await env.DB.prepare(`UPDATE "session" SET sign_in = ? WHERE id = ?`)
                .bind(signIn, session.id)
                .run()
                .then(() => true)
                .catch((e) => (console.log("session sign-in not stored", String(e).slice(0, 120)), false));
              if (!marked) {
                // Unmarked, it would count as no method at all: it ends at
                // once, and the sign-in fails (no cookie)
                await env.DB.prepare(`DELETE FROM "session" WHERE id = ?`).bind(session.id).run().catch(() => null);
                throw new Error("session sign-in not stored");
              }
            }
            await recordCountry(env.DB, session.userId, ctx?.request);
            // Started under the line about the terms (signInPageAuth); not
            // stored: the dashboard asks (unacceptedTerms)
            const started = (await getOAuthState().catch(() => null))?.serverContext;
            if (started?.[TERMS_SHOWN] === true) {
              await recordAccepted(env.DB, session.userId, "sign-in").catch((e) => console.error("terms acceptance not stored", String(e).slice(0, 120)));
            }
            // The emails after sign-up: only for the account this sign-in made
            const mail = started?.[MAIL_STEPS] as MailStepsSeen | undefined;
            if (mail && made === session.userId) {
              const seen = mailStepsFromLink(mail.choice, mail.lang, brand.name);
              if (seen) await recordMailStepsAtSignUp(env.DB, session.userId, seen).catch((e) => console.error("mail steps choice not stored", String(e).slice(0, 120)));
            }
            if (googlePicture !== undefined) {
              await env.DB.prepare(`UPDATE "user" SET image = ?1 WHERE id = ?2 AND image IS NOT ?1`)
                .bind(googlePicture, session.userId)
                .run()
                .catch((e) => console.log("user picture not stored", String(e).slice(0, 120)));
            }
          }
        }
      },
      account: {
        create: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: null,
              refreshToken: null,
              idToken: null,
              accessTokenExpiresAt: null,
              refreshTokenExpiresAt: null
            }
          })
        }
      }
    }
  } satisfies BetterAuthOptions;
}

export type Auth = ReturnType<typeof createAuth>;

/** How long an emailed sign-in link works (emailLinkAuth) */
export const EMAIL_LINK_MINUTES = 15;
/** An emailed sign-in link's token (Better Auth's: 32 letters) */
export const EMAIL_LINK_TOKEN = /^[A-Za-z]{32}$/;

/** Better Auth with sign-in by an emailed link (its magic-link plugin), for
 *  the server's own calls only: never behind /api/auth (worker.ts serves
 *  createAuth there, without this plugin), so nobody asks for a link to an
 *  address they typed outside our own pages. The caller checks the address
 *  (an invite's, mcp-members.ts; the sign-in page's, with its rate limits,
 *  sign-in.ts) and sends the email itself: signInMagicLink hands it the
 *  token (onToken). The token is stored hashed (SHA-256), works
 *  EMAIL_LINK_MINUTES and is consumed atomically by the first
 *  magicLinkVerify. That finds the user by email, else creates one with
 *  the address verified (the databaseHooks above run as for Google), and
 *  starts a session (its cookies in the returned headers; sign_in
 *  "email-link"). A later Google or Microsoft sign-in of that address
 *  links to that user: both verified the address. An account that signs
 *  in with Google or Microsoft is never opened by a link (the caller
 *  checks signsInWithGoogle first): the mailbox alone would skip that
 *  provider's own checks (2-step verification). */
export function emailLinkAuth(env: Env, url: URL | null | undefined, onToken: (token: string) => void) {
  return betterAuth({
    ...authOptions(env, url, "email-link"),
    plugins: [
      magicLink({
        storeToken: "hashed",
        expiresIn: EMAIL_LINK_MINUTES * 60,
        sendMagicLink: async ({ token }) => onToken(token)
      })
    ]
  });
}

/** The address an emailed sign-in link (its token) was made for, without
 *  using it up: null when there is none or it expired. The row is the
 *  magic-link plugin's: "magic-link:" + SHA-256 of the token, base64url
 *  (storeToken "hashed"), its value {type, email}. */
export async function emailLinkAddress(db: D1Database, token: string): Promise<string | null> {
  if (!EMAIL_LINK_TOKEN.test(token)) return null;
  const identifier = "magic-link:" + b64url(await sha256(token));
  const row = await db
    .prepare(`SELECT value, "expiresAt" AS exp FROM "verification" WHERE identifier = ? ORDER BY "createdAt" DESC LIMIT 1`)
    .bind(identifier)
    .first<{ value: string; exp: string }>()
    .catch(() => null);
  if (!row || !(Date.parse(row.exp) > Date.now())) return null;
  try {
    const v = JSON.parse(row.value);
    return v?.type === "magic-link" && typeof v.email === "string" ? v.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Whether the account of this address signs in with Google (or any
 *  other provider): then only that sign-in opens it, never a link. On a
 *  failed read: true (no link). */
export async function signsInWithGoogle(db: D1Database, email: string): Promise<boolean> {
  const r = await db
    .prepare(`SELECT 1 AS x FROM "account" a JOIN "user" u ON u.id = a."userId" WHERE lower(u.email) = lower(?) LIMIT 1`)
    .bind(email)
    .first<{ x: number }>()
    .then((x) => !!x)
    .catch(() => true);
  return r;
}

/** How the account of this address signs in, in words ("Google",
 *  "Microsoft", "Google or Microsoft"), for an email that says so; null:
 *  no such account, or by emailed links only. */
export async function providerWords(db: D1Database, email: string, or = "or"): Promise<string | null> {
  const rows = await db
    .prepare(`SELECT DISTINCT a."providerId" AS p FROM "account" a JOIN "user" u ON u.id = a."userId" WHERE lower(u.email) = lower(?)`)
    .bind(email)
    .all<{ p: string }>()
    .then((r) => r.results ?? [])
    .catch(() => [{ p: "google" }]);
  const names = [...new Set(rows.map((r) => (r.p === "microsoft" ? "Microsoft" : "Google")))].sort();
  return names.length ? names.join(` ${or} `) : null;
}

/** Verification rows a day past their end (emailed sign-in links nobody
 *  used, sign-in states): deleted (the daily cron). */
export async function pruneVerifications(db: D1Database, now = Date.now()): Promise<number> {
  const cut = new Date(now - 86400_000).toISOString();
  const r = await db.prepare(`DELETE FROM "verification" WHERE "expiresAt" < ?`).bind(cut).run();
  return Number(r.meta?.changes ?? 0);
}

/** A redirect to Google's sign-in that comes back to `callbackURL`, for pages
 *  that start the sign-in on the server. Better Auth checks the OAuth state
 *  against a cookie it sets here, so that cookie must go out with the
 *  redirect; without it the callback fails with state_mismatch. Null when no
 *  sign-in URL came back. */
export async function googleSignInRedirect(
  auth: Auth,
  request: Request,
  callbackURL: string,
  opts: { loginHint?: string; selectAccount?: boolean; newUserURL?: string } = {}
): Promise<Response | null> {
  const { headers, response } = await auth.api.signInSocial({
    body: {
      provider: "google",
      callbackURL,
      // Where an account made by this sign-in goes instead
      ...(opts.newUserURL ? { newUserCallbackURL: opts.newUserURL } : {}),
      ...(opts.loginHint ? { loginHint: opts.loginHint } : {}),
      // Google's account chooser, also when one account is signed in there
      ...(opts.selectAccount ? { additionalParams: { prompt: "select_account" } } : {})
    },
    headers: request.headers,
    returnHeaders: true
  });
  if (!response?.url) return null;
  return redirectWithCookies(response.url, headers);
}

function redirectWithCookies(to: string, headers: Headers): Response {
  const res = new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store" } });
  for (const cookie of headers.getSetCookie()) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** A redirect to Microsoft's sign-in that comes back to `callbackURL`
 *  (else to `errorCallbackURL` with ?error=), as googleSignInRedirect
 *  (the state cookie goes along; PKCE S256), plus the OIDC nonce: an HMAC
 *  of the state (microsoftNonce), checked against the ID token on the
 *  callback (microsoftUserInfo). A sign-in started anywhere else (a POST
 *  to /api/auth/sign-in/social) has no nonce and fails there. Null when
 *  Microsoft is off or no sign-in URL came back. */
export async function microsoftSignInRedirect(
  auth: Auth,
  env: Pick<Env, "MICROSOFT_CLIENT_ID" | "MICROSOFT_CLIENT_SECRET" | "BETTER_AUTH_SECRET">,
  request: Request,
  callbackURL: string,
  opts: { loginHint?: string; errorCallbackURL?: string; newUserURL?: string } = {}
): Promise<Response | null> {
  if (!microsoftOn(env)) return null;
  const { headers, response } = await auth.api.signInSocial({
    body: {
      provider: "microsoft",
      callbackURL,
      ...(opts.newUserURL ? { newUserCallbackURL: opts.newUserURL } : {}),
      ...(opts.errorCallbackURL ? { errorCallbackURL: opts.errorCallbackURL } : {}),
      ...(opts.loginHint ? { loginHint: opts.loginHint } : {})
    },
    headers: request.headers,
    returnHeaders: true
  });
  if (!response?.url) return null;
  const to = new URL(response.url);
  const state = to.searchParams.get("state");
  if (!state) return null;
  to.searchParams.set("nonce", await microsoftNonce(env.BETTER_AUTH_SECRET, state));
  return redirectWithCookies(to.toString(), headers);
}

/** Microsoft's tenant of personal (consumer) accounts: their tokens' tid */
export const MICROSOFT_CONSUMER_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** The OIDC nonce of a Microsoft sign-in: an HMAC of its OAuth state with
 *  our secret. Nothing to store: the state is single use and bound to the
 *  browser by Better Auth's cookie, and only we can make its nonce. */
export async function microsoftNonce(secret: string, state: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("microsoft-nonce:" + state))));
}

/** The verified email in a Microsoft ID token's claims, or null.
 *  Entra's `email` claim alone proves nothing: a work or school tenant's
 *  admin can put any address on a user, also one of someone else's domain
 *  (the "nOAuth" account takeover). So, by the account's tenant (tid):
 *  - a personal Microsoft account (the consumer tenant): `email`, the
 *    account's own address, which Microsoft verified when it was made;
 *  - a work or school account: `email` only with `xms_edov` true (Microsoft
 *    says the address's domain is verified by the tenant that owns it: an
 *    optional claim the app asks for).
 *  Never the UPN or preferred_username: neither is always a mailbox (a
 *  guest's is "...#EXT#@<tenant>.onmicrosoft.com"), nor an address anyone
 *  confirmed receiving mail at; one that is a real address can sign in by
 *  an emailed link instead. Without a verified email: no sign-in (the
 *  sign-in page says to use Google or an email link). */
export function microsoftVerifiedEmail(claims: Record<string, unknown>): string | null {
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!/^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/.test(email)) return null;
  if (claims.tid === MICROSOFT_CONSUMER_TENANT) return email;
  const edov = claims.xms_edov;
  return edov === true || edov === 1 || edov === "1" || edov === "true" ? email : null;
}

/** The claims of a Microsoft ID token for this request, or null: issued
 *  for us (aud), by the tenant it names (iss = the tid's issuer), not
 *  expired, this request's nonce, an account id (oid). The email isn't
 *  checked here (microsoftVerifiedEmail). Also the apps' broker's
 *  (app-auth.ts), so both sign-ins keep one set of rules. */
export function microsoftClaims(idToken: string | undefined, want: { clientId: string; nonce: string }, now = Date.now()): (Record<string, unknown> & { tid: string; oid: string }) | null {
  let claims: Record<string, unknown>;
  try {
    const part = String(idToken || "").split(".")[1];
    claims = JSON.parse(new TextDecoder().decode(fromB64url(part || "")));
  } catch {
    return null;
  }
  if (!claims || typeof claims !== "object") return null;
  const { tid, oid, aud, exp, nonce } = claims;
  if (typeof tid !== "string" || !/^[0-9a-f-]{36}$/i.test(tid) || typeof oid !== "string" || !oid) return null;
  if (claims.iss !== `https://login.microsoftonline.com/${tid}/v2.0`) return null;
  if (!want.clientId || aud !== want.clientId) return null;
  if (typeof exp !== "number" || exp * 1000 < now - 5 * 60_000) return null;
  if (typeof nonce !== "string" || !want.nonce || !timingSafeEqual(nonce, want.nonce)) return null;
  return claims as Record<string, unknown> & { tid: string; oid: string };
}

/** The user of a Microsoft sign-in's ID token, or null (no sign-in). The
 *  token came from Microsoft's token endpoint over TLS for our client
 *  secret, so its signature isn't checked again (OIDC Core 3.1.3.7); its
 *  claims are: issued for us (aud), by the tenant it names (iss = the tid's
 *  issuer), not expired, for this request (nonce), an account id (oid),
 *  and a verified email (microsoftVerifiedEmail). The account is the oid
 *  in data (Better Auth's key for Microsoft). */
export function microsoftUserInfo(
  idToken: string | undefined,
  want: { clientId: string; nonce: string },
  now = Date.now()
): { user: { name: string; email: string; emailVerified: boolean }; data: Record<string, any> & { oid: string } } | null {
  const claims = microsoftClaims(idToken, want, now);
  if (!claims) return null;
  const { oid } = claims;
  const email = microsoftVerifiedEmail(claims);
  if (!email) return null;
  const name = typeof claims.name === "string" && claims.name.trim() ? claims.name.trim().slice(0, 200) : email.split("@")[0];
  return { user: { name, email, emailVerified: true }, data: { ...claims, oid } };
}

/** Sign out here, then Google's account chooser (loginHint: the address
 *  to pick), back to `callbackURL`: for a link page opened in the wrong
 *  account. The sign-out is the server's, so a form POST on the page (same
 *  origin only, worker.ts isCrossSiteWrite) is all it takes: no script. */
export async function switchGoogleAccount(auth: Auth, request: Request, callbackURL: string, loginHint?: string): Promise<Response | null> {
  return signOutThen(auth, request, () => googleSignInRedirect(auth, request, callbackURL, { loginHint, selectAccount: true }));
}

/** Sign out here, then `start` (a provider's sign-in redirect): its
 *  response with the cleared session cookies added. */
export async function signOutThen(auth: Auth, request: Request, start: () => Promise<Response | null>): Promise<Response | null> {
  const out = await auth.api.signOut({ headers: request.headers, returnHeaders: true }).catch(() => null);
  const res = await start().catch(() => null);
  if (!res) return null;
  // The cleared session cookies first, then the sign-in's state cookie
  const signIn = res.headers.getSetCookie();
  res.headers.delete("Set-Cookie");
  for (const cookie of [...(out?.headers.getSetCookie() ?? []), ...signIn]) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** Sign out here (the session row deleted, its cookies cleared), then on
 *  to `to` (a 303): the menu's Sign out, a form POST (account-nav.ts). */
export async function signOutResponse(auth: Auth, request: Request, to: string): Promise<Response> {
  const out = await auth.api.signOut({ headers: request.headers, returnHeaders: true }).catch(() => null);
  const res = new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  for (const cookie of out?.headers.getSetCookie() ?? []) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** Days a sign-in session row stays after it expired (better-auth leaves
 *  them; they hold the IP address and browser, privacy page) */
export const SESSION_KEEP_EXPIRED_DAYS = 7;

/** Expired sign-in sessions past SESSION_KEEP_EXPIRED_DAYS: deleted (the
 *  daily cron). expiresAt is an ISO time (better-auth on D1). */
export async function pruneSessions(db: D1Database, now = Date.now()): Promise<number> {
  const cut = new Date(now - SESSION_KEEP_EXPIRED_DAYS * 86400_000).toISOString();
  const r = await db.prepare(`DELETE FROM "session" WHERE "expiresAt" < ?`).bind(cut).run();
  return Number(r.meta?.changes ?? 0);
}
