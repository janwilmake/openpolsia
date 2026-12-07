// "phone" in an app's openpolsia.json (apps.ts parseAppSettings): the app
// gets the company's phone credentials in its env, and the company's
// numbers assigned to it send their calls and texts to these paths:
//
//   "phone": true                                   voice /phone/voice, sms /phone/sms
//   "phone": {"voice": "/calls/in", "sms": null}    its own paths; null: no texts
//
// Every request Twilio makes for the company reaches the app through the
// platform (phone-hook.ts), which checks Twilio's signature and signs what
// it forwards with env.PHONE_SECRET.

export interface PhoneAppSettings {
  voice: string | null;
  sms: string | null;
}

export const PHONE_DEFAULT_ROUTES: PhoneAppSettings = { voice: "/phone/voice", sms: "/phone/sms" };

/** What an app with "phone" gets in its env (deployApp refuses secrets of these names). */
export const PHONE_ENV_NAMES = ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY", "TWILIO_API_SECRET", "PHONE_URL", "PHONE_SECRET"];

const PATH = /^\/[A-Za-z0-9._~\/-]{0,200}$/;

export function parsePhoneSetting(raw: unknown, file: string): PhoneAppSettings | { error: string } {
  const example = `"phone": true, or "phone": {"voice": "/phone/voice", "sms": "/phone/sms"}`;
  if (raw === true) return { ...PHONE_DEFAULT_ROUTES };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `"phone" in ${file} is true or an object, like ${example}.` };
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== "voice" && k !== "sms");
  if (extra.length) return { error: `"phone" in ${file} takes only "voice" and "sms" (the paths calls and texts go to), like ${example}.` };
  const out: PhoneAppSettings = { voice: PHONE_DEFAULT_ROUTES.voice, sms: PHONE_DEFAULT_ROUTES.sms };
  for (const k of ["voice", "sms"] as const) {
    if (!(k in o)) continue;
    const v = o[k];
    if (v === null || v === false) out[k] = null;
    else if (typeof v === "string" && PATH.test(v) && !v.includes("//") && !v.split("/").includes("..")) out[k] = v;
    else return { error: `"phone"."${k}" in ${file} is a path of this app like "/phone/${k}", or null.` };
  }
  return out;
}

/** Read leniently at run time: what is valid, else null. */
export function lenientPhoneSetting(raw: unknown): PhoneAppSettings | null {
  if (raw === undefined || raw === false) return null;
  const p = parsePhoneSetting(raw, "openpolsia.json");
  return "error" in p ? null : p;
}
