import { betterAuth } from "better-auth";
import { D1Dialect } from "kysely-d1";
import type { Env } from "./types";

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
