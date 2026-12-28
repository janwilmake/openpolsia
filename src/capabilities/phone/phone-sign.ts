// Our own signature on what we forward to an app. Apart from twilio.ts (its
// REST client and Twilio's signatures), because every server that answers
// an app's visitors loads this (apps.ts, phone-keys.ts) and none of that
// (scripts/app-part-test.ts).
import { hmac } from "../../platform/hmac";

export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The per-app secret an app checks forwarded requests with (env.PHONE_SECRET):
 *  derived from the platform secret, so nothing is stored. */
export async function appPhoneSecret(authSecret: string, companyId: string, app: string, env: string): Promise<string> {
  return hex(await hmac(authSecret, `phone-hook\u0000${companyId}\u0000${app}\u0000${env}`));
}

/** The x-phone-signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of
 *  "<t>.<METHOD> <path and query>.<body>">. */
export async function phoneHookSignature(secret: string, method: string, pathAndQuery: string, body: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${hex(await hmac(secret, `${t}.${method.toUpperCase()} ${pathAndQuery}.${body}`))}`;
}
