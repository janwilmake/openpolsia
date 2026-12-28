// Twilio's requests for a company: every number's voice and SMS URL, every
// status and recording callback, every TwiML action an app gives, and the
// daily cap's usage trigger, all at
//
//   /api/phone/<company>/<app>/<live|preview>/<path>   forwarded to the app's /<path>
//   /api/phone/<company>/_none/live/<voice|sms|fallback>   a number without an app
//   /api/phone/<company>/_trigger                       the daily spend cap's trigger
//   /api/phone/<company>/_browser/live/voice            a call from a browser (phone-browser.ts):
//                                                       forwarded to its app's /phone/browser
//   /api/phone/<company>/_whatsapp/live/<inbound|status> the company's WhatsApp sender
//                                                       (whatsapp.ts: into the inbox)
//
// Twilio signs each request with the subaccount's auth token
// (X-Twilio-Signature). Apps never get that token (it is the account's
// full access): the platform checks the signature here, then the company DO
// forwards the request to the app, signed with the app's own PHONE_SECRET
// (apps.ts deliverPhone), and the app's answer (TwiML) goes back to Twilio.
// A request whose signature doesn't check is refused (403), except the
// trigger: it only makes the platform read today's spend from Twilio itself.
// A phone that moved to another company (phone-move.ts) keeps getting
// requests at the old company's addresses (a call that runs, a number not
// pointed again yet): the account they name is looked up, checked with its
// own token, and answered by the company that has it now.
// An app that makes calls itself gives Twilio env.PHONE_URL + "/its/path"
// as the call's Url, StatusCallback and the like; relative TwiML URLs
// ("gathered", not "/gathered") resolve under the same address.
import { requireDpaStrict } from "../../platform/subprocessors";
import { outsideEuRefusalStrict } from "../../platform/outside-eu";
import type { Env } from "../../platform/types";
import { validAppName } from "../hosting/apps";
import { phoneAccount, phoneAccountBySid, subAuthToken, capReached, type PhoneAccountRow, type PhoneEnv } from "./phone";
import { BROWSER_HOOK_APP, browserCall } from "./phone-browser";
import { validTwilioRequest } from "./twilio";
import { WA_HOOK_APP, whatsappInbound, whatsappStatus } from "./whatsapp";
import { companyDo } from "../../platform/company-region";

export const PHONE_HOOK_PREFIX = "/api/phone/";
const MAX_BODY = 64 * 1024;

const twiml = (xml: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${xml}</Response>`, { status, headers: { "content-type": "text/xml; charset=utf-8" } });

/** The body as text, or null past `max` bytes (read no further). */
async function readCapped(request: Request, max: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The account a request is for: the address's company's, or the one the
 *  request names when that is another (it moved). The signature is checked
 *  after this, with the account's own token. */
async function accountOf(db: D1Database, companyId: string, sid: string | null): Promise<PhoneAccountRow | null> {
  const row = await phoneAccount(db, companyId);
  const own = row?.account_sid && row.status !== "closed" ? row : null;
  if (own && (!sid || sid === own.account_sid)) return own;
  return (sid && /^AC[0-9a-f]{32}$/.test(sid) ? await phoneAccountBySid(db, sid) : null) ?? own;
}
const sidIn = (url: URL, contentType: string, body: string) =>
  /application\/x-www-form-urlencoded/i.test(contentType) ? new URLSearchParams(body).get("AccountSid") : url.searchParams.get("AccountSid");

export async function handlePhoneHook(request: Request, env: Env, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.slice(PHONE_HOOK_PREFIX.length).split("/");
  const named = decodeURIComponent(parts[0] || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(named)) return new Response("Not found", { status: 404 });
  if (request.method !== "POST" && request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  // The daily cap's trigger: whoever calls, only a check of Twilio's own
  // numbers (capReached: at most once in 5 minutes per company)
  if (parts[1] === "_trigger" && parts.length === 2) {
    const body = request.method === "POST" ? (await readCapped(request, MAX_BODY).catch(() => null)) ?? "" : "";
    const row = await accountOf(env.DB, named, sidIn(url, request.headers.get("content-type") || "", body));
    if (row) waitUntil(capReached(env as PhoneEnv, row.company_id).catch((e) => console.error("phone: cap check failed", String(e).slice(0, 200))));
    return new Response(null, { status: 204 });
  }
  // No signature: refused before any work
  const signature = request.headers.get("x-twilio-signature");
  if (!signature) return new Response("Bad signature", { status: 403 });
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY) return new Response("Too large", { status: 413 });
  const body = request.method === "POST" ? await readCapped(request, MAX_BODY) : "";
  if (body === null) return new Response("Too large", { status: 413 });
  const contentType = request.headers.get("content-type") || "";
  const row = await accountOf(env.DB, named, sidIn(url, contentType, body));
  if (!row) return new Response("Not found", { status: 404 });
  const companyId = row.company_id;
  const token = await subAuthToken(env as PhoneEnv, row);
  const signed = !!token && (await validTwilioRequest(token, request.url, signature, contentType, body));
  if (!signed) return new Response("Bad signature", { status: 403 });
  // A form post from Twilio names the account: it must be this company's
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    const sid = new URLSearchParams(body).get("AccountSid");
    if (sid && sid !== row.account_sid) return new Response("Wrong account", { status: 403 });
  }

  let app = parts[1] || "";
  let envPart = parts[2] || "";
  let rest = parts.slice(3).join("/");
  const form = request.method === "POST" && /application\/x-www-form-urlencoded/i.test(contentType) ? new URLSearchParams(body) : null;
  // A company that holds customer data, and Twilio has no DPA with us yet
  // (subprocessors.ts), or an EU company without the founder's yes to
  // services outside the EU (outside-eu.ts): nothing goes on to its apps or
  // its WhatsApp; a call hears why
  let noDpa: string | null;
  try {
    noDpa = (await requireDpaStrict(env.DB, companyId, "twilio")) || (await outsideEuRefusalStrict(env.DB, companyId, "phone"));
  } catch {
    // Not read: Twilio tries again (or its fallback), never a refusal on a guess
    return new Response("Try again", { status: 503, headers: { "Retry-After": "5" } });
  }
  if (noDpa) {
    return form?.get("CallSid") && !form.get("MessageSid") ? twiml("<Say>Sorry, this number is not taking calls right now. Goodbye.</Say><Hangup/>") : twiml("");
  }
  // The company's WhatsApp sender (whatsapp.ts): its messages and statuses
  if (app === WA_HOOK_APP) {
    if (!form || envPart !== "live") return new Response("Not found", { status: 404 });
    if (rest === "inbound") return whatsappInbound(env, row, form);
    if (rest === "status") return whatsappStatus(env, row, form);
    return new Response("Not found", { status: 404 });
  }
  if (app === "_none") {
    if (rest === "sms") return twiml("");
    return twiml('<Say>Sorry, this number is not taking calls right now. Goodbye.</Say><Hangup/>');
  }
  // A call from a browser: its app answers it, within the limits
  if (app === BROWSER_HOOK_APP) {
    if (!form || envPart !== "live" || rest !== "voice") return new Response("Not found", { status: 404 });
    const to = await browserCall(env, row, form);
    if ("say" in to) return twiml(`<Say>${to.say}</Say><Hangup/>`);
    app = to.app;
    envPart = to.env === "production" ? "live" : "preview";
    rest = "phone/browser";
  }
  if (!validAppName(app) || (envPart !== "live" && envPart !== "preview") || !rest) return new Response("Not found", { status: 404 });
  // Twilio's own bodySHA256 stays out of the app's query
  const query = new URLSearchParams(url.search);
  query.delete("bodySHA256");
  const q = query.toString();
  const deliver = (to: string) => deliverTo(env, to, { app, env: envPart === "live" ? "production" : "preview", method: request.method, path: "/" + rest, query: q, contentType, body });
  let out = await deliver(companyId);
  // The app moves to another company with its number right now (its data only
  // reads for some seconds, or it is there already): Twilio waits 15
  // seconds, so asked again, where the account is by then
  for (let i = 0, at = companyId; i < PHONE_RETRY.times && (out.moving || out.status === 404); i++) {
    const now = await phoneAccountBySid(env.DB, row.account_sid!);
    if (!now || (now.company_id === at && !out.moving)) break;
    if (now.company_id === at) await new Promise((r) => setTimeout(r, PHONE_RETRY.waitMs));
    out = await deliver((at = now.company_id));
  }
  if (out.error) console.log("phone: delivery", companyId, app, out.status, out.error.slice(0, 200));
  const status = out.status >= 200 && out.status < 600 ? out.status : 502;
  return new Response(status === 204 || status === 304 ? null : out.body, { status, headers: { "content-type": out.contentType || "text/xml; charset=utf-8", "cache-control": "no-store" } });
}

/** A request again while its app moves (tests set waitMs 0) */
export const PHONE_RETRY = { times: 5, waitMs: 1500 };

type Delivered = { status: number; contentType: string; body: string; error?: string; moving?: boolean };
async function deliverTo(env: Env, companyId: string, request: Record<string, unknown>): Promise<Delivered> {
  try {
    const res = await companyDo(env, companyId).fetch(
      new Request("https://do/phone/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request)
      })
    );
    return res.ok ? await res.json() : { status: 502, contentType: "text/plain", body: "", error: `company answered ${res.status}` };
  } catch (e) {
    return { status: 502, contentType: "text/plain", body: "", error: String((e as Error)?.message || e).slice(0, 200) };
  }
}
