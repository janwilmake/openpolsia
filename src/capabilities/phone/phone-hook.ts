// Twilio's requests for a company: every number's voice and SMS URL, every
// status and recording callback, every TwiML action an app gives, and the
// daily cap's usage trigger, all at
//
//   /api/phone/<company>/<app>/<live|preview>/<path>   forwarded to the app's /<path>
//   /api/phone/<company>/_none/live/<voice|sms|fallback>   a number without an app
//   /api/phone/<company>/_trigger                       the daily spend cap's trigger
//
// Twilio signs each request with the subaccount's auth token
// (X-Twilio-Signature). Apps never get that token (it is the account's
// full access): the platform checks the signature here, then the company DO
// forwards the request to the app, signed with the app's own PHONE_SECRET
// (apps.ts deliverPhone), and the app's answer (TwiML) goes back to Twilio.
// A request whose signature doesn't check is refused (403), except the
// trigger: it only makes the platform read today's spend from Twilio itself.
// An app that makes calls itself gives Twilio env.PHONE_URL + "/its/path"
// as the call's Url, StatusCallback and the like; relative TwiML URLs
// ("gathered", not "/gathered") resolve under the same address.
import type { Env } from "../../platform/types";
import { validAppName } from "../hosting/apps";
import { phoneAccount, subAuthToken, capReached, type PhoneEnv } from "./phone";
import { validTwilioRequest } from "./twilio";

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

export async function handlePhoneHook(request: Request, env: Env, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.slice(PHONE_HOOK_PREFIX.length).split("/");
  const companyId = decodeURIComponent(parts[0] || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(companyId)) return new Response("Not found", { status: 404 });
  if (request.method !== "POST" && request.method !== "GET") return new Response("Method not allowed", { status: 405 });
  // The daily cap's trigger: whoever calls, only a check of Twilio's own
  // numbers (capReached: at most once in 5 minutes per company)
  if (parts[1] === "_trigger" && parts.length === 2) {
    waitUntil(capReached(env as PhoneEnv, companyId).catch((e) => console.error("phone: cap check failed", String(e).slice(0, 200))));
    return new Response(null, { status: 204 });
  }
  // No signature: refused before any work
  const signature = request.headers.get("x-twilio-signature");
  if (!signature) return new Response("Bad signature", { status: 403 });
  const len = Number(request.headers.get("content-length") || 0);
  if (len > MAX_BODY) return new Response("Too large", { status: 413 });
  const body = request.method === "POST" ? await readCapped(request, MAX_BODY) : "";
  if (body === null) return new Response("Too large", { status: 413 });
  const row = await phoneAccount(env.DB, companyId);
  if (!row || !row.account_sid || row.status === "closed") return new Response("Not found", { status: 404 });
  const contentType = request.headers.get("content-type") || "";
  const token = await subAuthToken(env as PhoneEnv, row);
  const signed = !!token && (await validTwilioRequest(token, request.url, signature, contentType, body));
  if (!signed) return new Response("Bad signature", { status: 403 });
  // A form post from Twilio names the account: it must be this company's
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    const sid = new URLSearchParams(body).get("AccountSid");
    if (sid && sid !== row.account_sid) return new Response("Wrong account", { status: 403 });
  }

  const app = parts[1] || "";
  const envPart = parts[2] || "";
  const rest = parts.slice(3).join("/");
  if (app === "_none") {
    if (rest === "sms") return twiml("");
    return twiml('<Say>Sorry, this number is not taking calls right now. Goodbye.</Say><Hangup/>');
  }
  if (!validAppName(app) || (envPart !== "live" && envPart !== "preview") || !rest) return new Response("Not found", { status: 404 });
  // Twilio's own bodySHA256 stays out of the app's query
  const query = new URLSearchParams(url.search);
  query.delete("bodySHA256");
  const q = query.toString();
  let out: { status: number; contentType: string; body: string; error?: string };
  try {
    const res = await env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)).fetch(
      new Request("https://do/phone/deliver", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app, env: envPart === "live" ? "production" : "preview", method: request.method, path: "/" + rest, query: q, contentType, body })
      })
    );
    out = res.ok ? await res.json() : { status: 502, contentType: "text/plain", body: "", error: `company answered ${res.status}` };
  } catch (e) {
    out = { status: 502, contentType: "text/plain", body: "", error: String((e as Error)?.message || e).slice(0, 200) };
  }
  if (out.error) console.log("phone: delivery", companyId, app, out.status, out.error.slice(0, 200));
  const status = out.status >= 200 && out.status < 600 ? out.status : 502;
  return new Response(status === 204 || status === 304 ? null : out.body, { status, headers: { "content-type": out.contentType || "text/xml; charset=utf-8", "cache-control": "no-store" } });
}
