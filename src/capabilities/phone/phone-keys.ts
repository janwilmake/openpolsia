// What a company's apps with "phone" get in their env (apps.ts
// sandboxCode): the subaccount's SID and its restricted API key, read from
// D1 (phone_account) and decrypted here, in the company DO; plus the
// platform's callback address and the per-app signing secret. phone.ts
// tells the company DO when the key changes (/phone/changed), so a new
// sandbox starts with it.
import { requireDpa } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { open } from "../../platform/secrets";
import { companyBrand } from "../../platform/brand";
import { appPhoneSecret } from "./twilio";

export const PHONE_AUTH_NAME = "phone:auth";
export const PHONE_KEY_NAME = "phone:key";

export interface PhoneKey {
  accountSid: string;
  keySid: string;
  keySecret: string;
  /** The brand site Twilio calls back on: https://openpolsia.com or https://firmkit.ai */
  origin: string;
  /** Changes when the key changes (the sandbox id has it) */
  version: string;
}

/** The platform address Twilio's requests for an app environment go to:
 *  <origin>/api/phone/<company>/<app>/<live|preview> (+ the app's path). */
export function phoneHookBase(origin: string, companyId: string, app: string, env: "production" | "preview"): string {
  return `${origin}/api/phone/${encodeURIComponent(companyId)}/${app}/${env === "production" ? "live" : "preview"}`;
}

/** The brand site of a company, as Twilio's callback origin. */
export async function phoneOrigin(env: Pick<Env, "DB" | "LOCAL_DEV" | "BETTER_AUTH_URL">, companyId: string): Promise<string> {
  if (env.LOCAL_DEV === "1" && env.BETTER_AUTH_URL) return env.BETTER_AUTH_URL.replace(/\/+$/, "");
  return `https://${(await companyBrand(env.DB, companyId)).siteDomain}`;
}

/** The company's phone key for its apps, or null (phone off, closed, or not set up yet). */
export async function loadPhoneKey(env: Pick<Env, "DB" | "BETTER_AUTH_SECRET" | "LOCAL_DEV" | "BETTER_AUTH_URL">, companyId: string): Promise<PhoneKey | null> {
  const r = await env.DB.prepare(`SELECT account_sid, key_sid, key_secret_sealed, status FROM phone_account WHERE company_id = ?`)
    .bind(companyId)
    .first<{ account_sid: string | null; key_sid: string | null; key_secret_sealed: string | null; status: string }>()
    .catch(() => null);
  if (!r || !r.account_sid || !r.key_sid || !r.key_secret_sealed || r.status === "closed") return null;
  const keySecret = await open(env.BETTER_AUTH_SECRET, companyId, PHONE_KEY_NAME, r.key_secret_sealed);
  if (!keySecret) return null;
  return { accountSid: r.account_sid, keySid: r.key_sid, keySecret, origin: await phoneOrigin(env, companyId), version: r.key_sid };
}

/** An app environment's phone env (PHONE_ENV_NAMES). Without a key (phone
 *  not on yet): PHONE_URL and PHONE_SECRET only. */
export async function phoneAppEnv(
  env: Pick<Env, "DB" | "BETTER_AUTH_SECRET" | "LOCAL_DEV" | "BETTER_AUTH_URL">,
  companyId: string,
  app: string,
  appEnv: "production" | "preview",
  key: PhoneKey | null
): Promise<Record<string, string>> {
  const origin = key?.origin || (await phoneOrigin(env, companyId));
  const out: Record<string, string> = {
    PHONE_URL: phoneHookBase(origin, companyId, app, appEnv),
    PHONE_SECRET: await appPhoneSecret(env.BETTER_AUTH_SECRET, companyId, app, appEnv)
  };
  // A company that holds customer data: no Twilio key in its apps without a DPA (subprocessors.ts)
  if (key && !(await requireDpa(env.DB, companyId, "twilio"))) Object.assign(out, { TWILIO_ACCOUNT_SID: key.accountSid, TWILIO_API_KEY: key.keySid, TWILIO_API_SECRET: key.keySecret });
  return out;
}
