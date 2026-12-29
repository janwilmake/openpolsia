// Calls in the browser (skill add-phone, template-browser.md): the founder's
// phone app has a page that calls and picks up through Twilio's Voice
// JavaScript SDK. The page, who may open it, and what a call does are the
// app's. Only what an app can't do is here:
//
// 1. browserToken: the access token the SDK needs. The app asks with
//    POST env.PHONE_URL + "/_browser", which never leaves the platform: the
//    app's outgoing requests go through AppGateway (apps.ts), which says
//    which company's app and environment asks. The app also proves that it
//    has the company's phone key (Basic, as to Twilio), which only versions
//    of the owner or an admin get (apps.ts trusted): a member's preview has
//    none, so no token either. A token is for one person of one app and
//    environment, 15 minutes, and can do two things: ring as that person,
//    and start calls that ask this platform what to do (2). It can't read
//    or change anything at Twilio.
// 2. browserCall: Twilio asks what such a call does (phone-hook.ts, its
//    signature checked). Who calls is in From, which Twilio takes from the
//    token. The limits are checked, then the app's own /phone/browser
//    answers, as for every other call: it says who is dialled and with which
//    number, so a token alone dials nothing the app doesn't allow. Dialing
//    permissions, the daily cap, the wallet and the 2 hours are the
//    account's (phone.ts), and count these calls too.
import { lockFor, reserveDailyLimit } from "../../platform/caps";
import { outsideEuRefusalStrict } from "../../platform/outside-eu";
import { requireDpaStrict } from "../../platform/subprocessors";
import type { Env } from "../../platform/types";
import { validAppName } from "../hosting/company-host";
import { phoneAccount, subCreds, type PhoneAccountRow, type PhoneEnv, type PhoneNumberRow } from "./phone";
import { browserKey, type BrowserKey } from "./phone-browser-key";
import { loadPhoneKey, phoneHookBase, phoneOrigin } from "./phone-keys";
import { hmac } from "../../platform/hmac";
import { irelandCreds } from "./phone-region";
import { TWILIO_HOSTS, same, twilioList, type TwilioCreds } from "./twilio";

/** In a hook's address where an app's name is (phone-hook.ts) */
export const BROWSER_HOOK_APP = "_browser";
export const BROWSER = {
  /** The page asks again before it ends; a call that runs goes on */
  tokenSeconds: 15 * 60,
  /** Per person: a page open all day asks 4 to 5, the rest is opening it again */
  personTokensPerHour: 30,
  /** Per company */
  tokensPerHour: 240,
  callsPerHour: 60,
  /** Per person, from start to start: by then Twilio's list has the first */
  startMs: 5_000
} as const;

type AppEnv = "production" | "preview";
const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const hour = (now: number) => Math.floor(now / 3_600_000);

/** Who a token is for, as Twilio knows them: letters, digits and "_" only, so
 *  a "-" in an app's name is a "Z" (names have no capitals). */
export const identityOf = (app: string, env: AppEnv, person: string) => `${env === "production" ? "live" : "preview"}_${person}_${app.replace(/-/g, "Z")}`;
export function whoIs(client: string | null): { app: string; env: AppEnv } | null {
  const m = /^client:(live|preview)_[a-z0-9]{8,32}_([a-z0-9Z]{2,30})$/.exec(client || "");
  const app = m ? m[2].replace(/Z/g, "-") : "";
  return m && validAppName(app) ? { app, env: m[1] === "live" ? "production" : "preview" } : null;
}

const b64url = (b: Uint8Array | string) => btoa(typeof b === "string" ? b : String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Twilio's access token: a JWT signed with the key's secret
 *  (twilio.com/docs/iam/access-tokens; as twilio-node's AccessToken). */
export async function signToken(key: BrowserKey, accountSid: string, identity: string, incoming: boolean, now = Date.now(), region?: TwilioCreds["region"]): Promise<{ token: string; expires: number }> {
  const iat = Math.floor(now / 1000);
  const exp = iat + BROWSER.tokenSeconds;
  const voice = { ...(incoming ? { incoming: { allow: true } } : {}), outgoing: { application_sid: key.appSid } };
  const body = [
    { typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1", ...(region ? { twr: region } : {}) },
    { jti: `${key.keySid}-${crypto.randomUUID()}`, iss: key.keySid, sub: accountSid, iat, exp, grants: { identity, voice } }
  ].map((p) => b64url(JSON.stringify(p))).join(".");
  return { token: `${body}.${b64url(await hmac(key.secret, body))}`, expires: exp * 1000 };
}

/** The founder may read this on the page: what stopped phone (phone.ts). */
const PAUSED: Record<string, string> = {
  cap: "Phone is paused until tomorrow (UTC): today's spend cap is reached.",
  month: "Phone is paused: the company's monthly wallet cap is reached.",
  wallet: "Phone is paused: the wallet is empty.",
  plan: "Phone is paused: there is no saved card.",
  block: "Phone is off: the company's owner blocks phone services outside the EU.",
  eu: "Phone is paused by an earlier setting. Your AI can turn it on again (setupPhone on)."
};

/** AppGateway's answer to POST PHONE_URL + "/_browser". caller: the app that
 *  asks, by the gateway. Body: {person, number, incoming}. */
export async function browserToken(request: Request, env: Env, caller: { companyId: string; app: string; env?: AppEnv }): Promise<Response> {
  const appEnv: AppEnv = caller.env === "production" ? "production" : "preview";
  const { companyId, app } = caller;
  if (request.method !== "POST") return json(405, { error: "POST only." });
  // Its own address only: never another company's, app's or environment's
  if (new URL(request.url).pathname !== new URL(phoneHookBase("https://x.invalid", companyId, app, appEnv)).pathname + "/_browser") return json(403, { error: "Not this app's address: use env.PHONE_URL." });
  const b = (await request.json().catch(() => null)) as { person?: unknown; number?: unknown; incoming?: unknown } | null;
  const person = String(b?.person ?? "");
  const number = String(b?.number ?? "");
  if (!/^[a-z0-9]{8,32}$/.test(person)) return json(400, { error: "person: 8 to 32 lowercase letters and digits, one per person." });
  try {
    const no = (await requireDpaStrict(env.DB, companyId, "twilio")) || (await outsideEuRefusalStrict(env.DB, companyId, "phone"));
    if (no) return json(403, { error: no });
    const row = await phoneAccount(env.DB, companyId);
    if (row?.status !== "active") return json(409, { error: (row?.status === "suspended" && PAUSED[row.suspend_reason || ""]) || "Phone isn't on for this company." });
    const mine = await loadPhoneKey(env, companyId);
    if (!mine || !same(request.headers.get("authorization") || "", "Basic " + btoa(`${mine.keySid}:${mine.keySecret}`))) return json(403, { error: "This version of the app doesn't have the company's phone key: the owner or an admin deploys it." });
    const line = await env.DB.prepare(`SELECT * FROM phone_number WHERE company_id = ? AND number = ? AND app = ? AND released_at IS NULL`).bind(companyId, number, app).first<PhoneNumberRow>();
    if (!line) return json(403, { error: "The number in config.js isn't a number of this company that this app answers (setupPhone assign)." });
    // Where the number's calls are: a page rings only for calls of its own region
    const creds = line.voice_region ? await irelandCreds(env, row.account_sid) : await subCreds(env as PhoneEnv, row);
    if (!creds) return json(503, { error: "Phone's credentials couldn't be read." });
    const key = await browserKey(env, creds, `${await phoneOrigin(env, companyId)}/api/phone/${encodeURIComponent(companyId)}/${BROWSER_HOOK_APP}/live/voice`);
    const identity = identityOf(app, appEnv, person);
    // Counted once there is a key: tries while Twilio is away have their own limit (browserKey)
    if (!(await reserveDailyLimit(env.DB, `phone_browser_person:${companyId}:${identity}:${hour(Date.now())}`, BROWSER.personTokensPerHour))) return json(429, { error: "You opened this page too often this hour. Try again later." });
    if (!(await reserveDailyLimit(env.DB, `phone_browser_token:${companyId}:${hour(Date.now())}`, BROWSER.tokensPerHour))) return json(429, { error: "Too many phone pages opened this hour. Try again later." });
    return json(200, { identity, ...(await signToken(key, creds.user, identity, b?.incoming === true, Date.now(), creds.region)) });
  } catch (e) {
    console.error("phone: no browser token", companyId, String((e as Error)?.message || e).slice(0, 200));
    return json(503, { error: "Calling in the browser isn't available just now. Try again in a minute." });
  }
}

/** A call from a browser asks what to do: the app that answers it, or what
 *  the caller hears instead. The signature and the account are checked. */
export async function browserCall(env: Env, row: PhoneAccountRow, form: URLSearchParams): Promise<{ app: string; env: AppEnv } | { say: string }> {
  // (paused a moment ago: Twilio refuses it too once it knows)
  if (row.status !== "active") return { say: "Phone is paused for this company, so this call can't be made." };
  // The page chooses the call's other parameters: one more From or CallSid isn't Twilio's
  const who = ["From", "CallSid", "To"].every((k) => form.getAll(k).length === 1) ? whoIs(form.get("From")) : null;
  if (!who) return { say: "Sorry, this call can't be made." };
  if (!(await env.DB.prepare(`SELECT 1 AS x FROM phone_number WHERE company_id = ? AND app = ? AND released_at IS NULL`).bind(row.company_id, who.app).first())) return { say: "Sorry, this app has no phone number any more." };
  // One call at a time per person, also from two pages. Two started at the
  // same moment aren't in Twilio's list yet: the first to come holds the
  // place for some seconds (never given back, it ends by itself).
  // Twilio not reached: the other limits hold
  if (!(await lockFor(env.DB, `phone_browser:${row.company_id}:${form.get("From")}`, BROWSER.startMs))) return { say: "You started another call just now. Wait a few seconds and try again." };
  const places = [await subCreds(env as PhoneEnv, row), await irelandCreds(env, row.account_sid).catch(() => null)].filter((c): c is TwilioCreds => !!c);
  const busy = async (creds: TwilioCreds, Status: string) => (await twilioList(creds, `${TWILIO_HOSTS.api}/Accounts/${row.account_sid}/Calls.json`, "calls", { From: form.get("From"), Status, PageSize: 20 }, 20)).some((c) => c?.sid && c.sid !== form.get("CallSid"));
  if ((await Promise.all(places.flatMap((c) => [busy(c, "in-progress"), busy(c, "ringing")])).catch(() => [false])).some(Boolean)) return { say: "You already have a call in another window. End that one first." };
  if (!(await reserveDailyLimit(env.DB, `phone_browser_call:${row.company_id}:${hour(Date.now())}`, BROWSER.callsPerHour))) return { say: `That is more than ${BROWSER.callsPerHour} calls this hour. Please try again later.` };
  return who;
}
