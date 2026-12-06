import { betterAuth } from "better-auth";
import { D1Dialect } from "kysely-d1";
import type { Env } from "./types";
import { recordSignupSource } from "./signup-source";

export function createAuth(env: Env) {
  return betterAuth({
    database: {
      dialect: new D1Dialect({ database: env.DB }),
      type: "sqlite"
    },
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET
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
      // sign-in callback, signup-source.ts). Never fails the sign-up.
      user: {
        create: {
          after: async (user, ctx) => {
            const cookie = ctx?.request?.headers.get("cookie") ?? ctx?.headers?.get("cookie") ?? null;
            await recordSignupSource(env.DB, user.id, cookie);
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
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** A redirect to Google's sign-in that comes back to `callbackURL`, for pages
 *  that start the sign-in on the server. Better Auth checks the OAuth state
 *  against a cookie it sets here, so that cookie must go out with the
 *  redirect; without it the callback fails with state_mismatch. Null when no
 *  sign-in URL came back. */
export async function googleSignInRedirect(auth: Auth, request: Request, callbackURL: string): Promise<Response | null> {
  const { headers, response } = await auth.api.signInSocial({
    body: { provider: "google", callbackURL },
    headers: request.headers,
    returnHeaders: true
  });
  if (!response?.url) return null;
  const res = new Response(null, { status: 302, headers: { Location: response.url, "Cache-Control": "no-store" } });
  for (const cookie of headers.getSetCookie()) res.headers.append("Set-Cookie", cookie);
  return res;
}
