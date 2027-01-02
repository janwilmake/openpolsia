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
//   /api/phone/<company>/<app>/<live|preview>/_ai/<id>/<stream|after>   an AI has the
//                                                       call (phone-ai.ts)
//
// Twilio signs each request with the subaccount's auth token of the region
// that handles the call or text (the US, or Ireland: phone-region.ts)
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
import { inIreland, phoneAccount, phoneAccountBySid, subAuthToken, capReached, type PhoneAccountRow, type PhoneEnv } from "./phone";
import { BROWSER_HOOK_APP, browserCall } from "./phone-browser";
import { signedByAccount } from "./phone-region";
import { validTwilioRequest } from "./twilio";
import { twimlSendsWhatsApp } from "./whatsapp-gate";
import { TEXT_US_CODE, textUsFrom } from "../../platform/text-us";
import { WA_HOOK_APP, whatsappInbound, whatsappStatus } from "./whatsapp";
import { AI_PATH, aiAfter, aiAsked, aiStream, answerWithAi } from "./phone-ai";
import { deliverPhoneRequest } from "./phone-deliver";

export { PHONE_RETRY } from "./phone-deliver";

export const PHONE_HOOK_PREFIX = "/api/phone/";
const MAX_BODY = 64 * 1024;

const twiml = (xml: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${xml}</Response>`, { status, headers: { "content-type": "text/xml; charset=utf-8" } });

/** The body as text, or null past `max` bytes (read no further). */
export async function readCapped(request: Request, max: number): Promise<string | null> {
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
  // The sound of a call an AI has (phone-ai.ts): checks Twilio's signature itself
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return aiStream(request, env, waitUntil);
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
  let signed: boolean;
  try {
    signed = await signedByAccount(env, row.account_sid, await subAuthToken(env as PhoneEnv, row), (token) => validTwilioRequest(token, request.url, signature, contentType, body));
  } catch {
    // Not known whether Ireland signed it: Twilio tries again
    return new Response("Try again", { status: 503, headers: { "Retry-After": "5" } });
  }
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
  // A company that holds customer data, while Twilio has no DPA with us
  // (subprocessors.ts; for its WhatsApp: Meta too), or an EU company whose owner blocks
  // phone outside the EU (outside-eu.ts): nothing goes on to its apps or
  // its WhatsApp; a call hears why
  let noDpa: string | null;
  try {
    noDpa = (await requireDpaStrict(env.DB, companyId, "twilio")) || (await outsideEuRefusalStrict(env.DB, companyId, "phone"));
    if (!noDpa && app === WA_HOOK_APP) noDpa = await requireDpaStrict(env.DB, companyId, "whatsapp");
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
    if (rest === "inbound") {
      // A first message to us from someone's account page (text-us.ts)
      if (TEXT_US_CODE.test(form.get("Body") || "")) await textUsFrom(env.DB, companyId, form);
      return whatsappInbound(env, row, form);
    }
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
  const phoneApp = { app, env: envPart === "live" ? "production" : "preview" } as const;
  // Twilio asks what comes after an AI's part of the call (phone-ai.ts): the app's own path, with how it ended
  const ai = rest.startsWith(AI_PATH) ? await aiAfter(env, row, phoneApp, rest, form) : null;
  if (ai === false) return new Response("Not found", { status: 404 });
  // A text to us: whose number it is, for the founder (text-us.ts)
  let sent = body;
  if (form?.get("MessageSid") && rest === "phone/sms" && envPart === "live") {
    const account = await textUsFrom(env.DB, companyId, form);
    if (account) {
      form.set("FirmkitAccount", account);
      sent = form.toString();
    }
  }
  let out = await deliverPhoneRequest(env, companyId, row.account_sid!, ai || { ...phoneApp, method: request.method, path: "/" + rest, query: q, contentType, body: sent });
  // Paused, and Twilio has it active for a moment (setNumberRegion, or a pause
  // under way): the app knows of it, and no call or text comes of it
  if (row.status === "suspended" && (await inIreland(env as PhoneEnv, row.account_sid))) {
    if (!form?.get("CallSid") || form.get("MessageSid")) return twiml("");
    return twiml(form.get("CallStatus") === "ringing" ? "<Reject/>" : "<Hangup/>");
  }
  // The app gives the call to an AI: the platform opens it, for this call only
  const asked = aiAsked(out);
  if (asked !== null) out = await answerWithAi(env, row, phoneApp, form, out, asked, url.origin);
  // The app's answer sends a WhatsApp message: not while Meta has no DPA (whatsapp-gate.ts)
  if (twimlSendsWhatsApp(out.body)) {
    const no = await requireDpaStrict(env.DB, companyId, "whatsapp").catch(() => "unread");
    if (no) return no === "unread" ? new Response("Try again", { status: 503, headers: { "Retry-After": "5" } }) : twiml("");
  }
  const status = out.status >= 200 && out.status < 600 ? out.status : 502;
  return new Response(status === 204 || status === 304 ? null : out.body, { status, headers: { "content-type": out.contentType || "text/xml; charset=utf-8", "cache-control": "no-store" } });
}
