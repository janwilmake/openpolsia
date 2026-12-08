import { betterAuth, type BetterAuthOptions } from "better-auth";
import { magicLink } from "better-auth/plugins/magic-link";
import { D1Dialect } from "kysely-d1";
import type { Env } from "./types";
import { recordSignupSource } from "./signup-source";
import { recordCountry } from "./founder-country";
import { DEFAULT_BRAND, siteBrandOf, type Brand } from "./brand";
import { pictureOf } from "./picture";
import { b64url, sha256 } from "./encode";

/** Better Auth's base URL for a request: a brand's own site for that
 *  brand's host (firmkit.cc: Google sends the founder back there, and the
 *  session cookie is firmkit.cc's, host-only), else BETTER_AUTH_URL
 *  (openpolsia.com; localhost in wrangler dev). Only the fixed brand
 *  sites, never a Host header as such. Each brand's callback,
 *  https://<site>/api/auth/callback/google, must be an authorized redirect
 *  URI of the Google OAuth client. */
export function authBaseURL(env: Pick<Env, "BETTER_AUTH_URL">, url?: URL | null): { baseURL: string; brand: Brand } {
  const site = url ? siteBrandOf(url.hostname) : null;
  if (site && site.id !== DEFAULT_BRAND.id) return { baseURL: `https://${site.siteDomain}`, brand: site };
  return { baseURL: env.BETTER_AUTH_URL, brand: DEFAULT_BRAND };
}

/** Better Auth for one request (its URL picks the brand's host,
 *  authBaseURL). A new user's brand is the host they signed up on
 *  (user.brand, migration 0047): their new companies get that brand's
 *  addresses (companies.ts). */
export function createAuth(env: Env, url?: URL | null) {
  return betterAuth(authOptions(env, url));
}

/** Better Auth's options (createAuth; emailLinkAuth adds one plugin). */
function authOptions(env: Env, url?: URL | null) {
  const { baseURL, brand } = authBaseURL(env, url);
  // The picture of the Google account that signed in on this request (one
  // instance per request): user.image on sign-up and again on each sign-in
  // (pictureOf: only Google's own picture hosts, else none). undefined: no
  // Google sign-in here.
  let googlePicture: string | null | undefined;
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
          // (undefined, not the raw claim, when it is no Google picture)
          return { image: googlePicture ?? undefined };
        }
      }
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
      // A sign-in: the country, for a user from before it was stored
      // (founder-country.ts; first seen wins, so this changes nothing
      // later); with Google, the account's picture now (never fails it)
      session: {
        create: {
          after: async (session, ctx) => {
            await recordCountry(env.DB, session.userId, ctx?.request);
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
 *  address they typed. The caller picks the address (an invite's,
 *  mcp-members.ts) and sends the email itself: signInMagicLink hands it
 *  the token (onToken). The token is stored hashed (SHA-256), works
 *  EMAIL_LINK_MINUTES and is consumed atomically by the first
 *  magicLinkVerify. That finds the user by email, else creates one with
 *  the address verified (the databaseHooks above run as for Google), and
 *  starts a session (its cookies in the returned headers). A later Google
 *  sign-in of that address links to that user: both verified the address.
 *  An account that signs in with Google is never opened by a link (the
 *  caller checks signsInWithGoogle first): the mailbox alone would skip
 *  Google's own checks (2-step verification). */
export function emailLinkAuth(env: Env, url: URL | null | undefined, onToken: (token: string) => void) {
  return betterAuth({
    ...authOptions(env, url),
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
  opts: { loginHint?: string; selectAccount?: boolean } = {}
): Promise<Response | null> {
  const { headers, response } = await auth.api.signInSocial({
    body: {
      provider: "google",
      callbackURL,
      ...(opts.loginHint ? { loginHint: opts.loginHint } : {}),
      // Google's account chooser, also when one account is signed in there
      ...(opts.selectAccount ? { additionalParams: { prompt: "select_account" } } : {})
    },
    headers: request.headers,
    returnHeaders: true
  });
  if (!response?.url) return null;
  const res = new Response(null, { status: 302, headers: { Location: response.url, "Cache-Control": "no-store" } });
  for (const cookie of headers.getSetCookie()) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** Sign out here, then Google's account chooser (loginHint: the address
 *  to pick), back to `callbackURL`: for a link page opened in the wrong
 *  account. The sign-out is the server's, so a form POST on the page (same
 *  origin only, worker.ts isCrossSiteWrite) is all it takes: no script. */
export async function switchGoogleAccount(auth: Auth, request: Request, callbackURL: string, loginHint?: string): Promise<Response | null> {
  const out = await auth.api.signOut({ headers: request.headers, returnHeaders: true }).catch(() => null);
  const res = await googleSignInRedirect(auth, request, callbackURL, { loginHint, selectAccount: true });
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
