// Twilio's REST API with plain fetch (no SDK), for phone.ts.
//
// Two kinds of credentials:
// - our main account's Main API key (TWILIO_API_KEY_SID and _SECRET, see
//   types.ts): the Accounts resource (subaccounts: create, fetch with their
//   auth token, suspend, close) and the 2010-04-01 API of any subaccount
//   (numbers, usage, usage triggers, addresses), and the Pricing API;
// - a subaccount's own SID and auth token: the v1/v2 APIs on other hosts
//   (voice dialing permissions, iam keys, numbers regulatory compliance,
//   Trust Hub, messaging), which act on the account whose credentials
//   call them. The auth token is also what Twilio signs that subaccount's
//   webhooks with (X-Twilio-Signature).
// Never logged: credentials, auth tokens, key secrets. Errors carry
// Twilio's code and message only.
import type { Env } from "../../platform/types";

export const TWILIO_HOSTS = {
  api: "https://api.twilio.com/2010-04-01",
  voice: "https://voice.twilio.com/v1",
  iam: "https://iam.twilio.com/v1",
  numbers: "https://numbers.twilio.com/v2",
  numbersUpload: "https://numbers-upload.twilio.com/v2",
  trusthub: "https://trusthub.twilio.com/v1",
  messaging: "https://messaging.twilio.com/v1",
  /** WhatsApp senders (Channels/Senders, whatsapp.ts): JSON bodies */
  messagingV2: "https://messaging.twilio.com/v2",
  /** WhatsApp templates (Content API, whatsapp.ts): JSON bodies */
  content: "https://content.twilio.com/v1",
  pricing: "https://pricing.twilio.com/v1"
} as const;

export interface TwilioCreds {
  user: string;
  pass: string;
}

/** Our main account's Main API key, or null when phone isn't set up. */
export function mainCreds(env: Pick<Env, "TWILIO_ACCOUNT_SID" | "TWILIO_API_KEY_SID" | "TWILIO_API_KEY_SECRET">): TwilioCreds | null {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_API_KEY_SID || !env.TWILIO_API_KEY_SECRET) return null;
  return { user: env.TWILIO_API_KEY_SID, pass: env.TWILIO_API_KEY_SECRET };
}

/** For the Accounts resource only (a subaccount's create, its auth token,
 *  suspend, resume, close): the main account's SID and Auth Token when
 *  TWILIO_AUTH_TOKEN is set, since Twilio blanks auth_token in every
 *  answer to an API key (checked live, 7 Dec 2026); else the Main key.
 *  Everything else uses the Main key (mainCreds) or the subaccount's own
 *  credentials. */
export function accountsCreds(env: Pick<Env, "TWILIO_ACCOUNT_SID" | "TWILIO_API_KEY_SID" | "TWILIO_API_KEY_SECRET" | "TWILIO_AUTH_TOKEN">): TwilioCreds | null {
  if (env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN) return { user: env.TWILIO_ACCOUNT_SID, pass: env.TWILIO_AUTH_TOKEN };
  return mainCreds(env);
}

export class TwilioError extends Error {
  constructor(
    public status: number,
    public code: number | null,
    message: string
  ) {
    super(message);
  }
}

export type Params = Record<string, string | number | boolean | undefined | null | (string | number)[]>;

/** Form body of params (arrays as repeated keys; undefined and null left out). */
export function formOf(params: Params): URLSearchParams {
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) for (const x of v) f.append(k, String(x));
    else f.append(k, String(v));
  }
  return f;
}

const b64 = (s: string) => btoa(Array.from(new TextEncoder().encode(s), (c) => String.fromCharCode(c)).join(""));

/**
 * One call. GET and DELETE send params in the query; POST as a form, or
 * `body` as given (multipart uploads), or `json` as JSON (the Senders and
 * Content APIs). Answers the parsed JSON ({} for a 204); throws
 * TwilioError with Twilio's code and message otherwise.
 */
export async function twilio(creds: TwilioCreds, method: "GET" | "POST" | "DELETE", url: string, params: Params = {}, opts: { body?: FormData; json?: unknown; timeoutMs?: number } = {}): Promise<any> {
  const u = new URL(url);
  let body: BodyInit | undefined;
  const headers: Record<string, string> = { authorization: "Basic " + b64(`${creds.user}:${creds.pass}`), accept: "application/json" };
  if (method === "POST" && opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers["content-type"] = "application/json";
  } else if (method === "POST") body = opts.body ?? formOf(params);
  else for (const [k, v] of formOf(params)) u.searchParams.append(k, v);
  let res: Response;
  try {
    res = await fetch(u.toString(), { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) });
  } catch (e) {
    throw new TwilioError(0, null, `Twilio didn't answer: ${String((e as Error)?.message || e).slice(0, 120)}`);
  }
  if (res.status === 204) return {};
  const text = await res.text();
  let j: any = {};
  try {
    j = text ? JSON.parse(text) : {};
  } catch {
    j = {};
  }
  if (!res.ok) {
    const code = typeof j?.code === "number" ? j.code : null;
    const msg = typeof j?.message === "string" ? j.message : `HTTP ${res.status}`;
    throw new TwilioError(res.status, code, `Twilio: ${msg.slice(0, 300)}${code ? ` (${code})` : ""}`);
  }
  return j;
}

/** Every page of a 2010-04-01 list (next_page_uri) or a v1/v2 list
 *  (meta.next_page_url), up to `max` items. */
export async function twilioList(creds: TwilioCreds, url: string, key: string, params: Params = {}, max = 1000): Promise<any[]> {
  const out: any[] = [];
  let next: string | null = url;
  let first = true;
  while (next && out.length < max) {
    const j: any = await twilio(creds, "GET", next, first ? params : {});
    first = false;
    const items = Array.isArray(j?.[key]) ? j[key] : typeof j?.meta?.key === "string" && Array.isArray(j[j.meta.key]) ? j[j.meta.key] : [];
    out.push(...items);
    if (typeof j?.next_page_uri === "string" && j.next_page_uri) next = "https://api.twilio.com" + j.next_page_uri;
    else if (typeof j?.meta?.next_page_url === "string" && j.meta.next_page_url) next = j.meta.next_page_url;
    else next = null;
  }
  return out.slice(0, max);
}

// ---------- Webhook signatures (X-Twilio-Signature) ----------

async function hmac(alg: "SHA-1" | "SHA-256", key: string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: alg }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data)));
}
const b64bytes = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Constant-time comparison of two strings. */
export function same(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Twilio's signature of a request: HMAC-SHA1 (the auth token) of the
 *  full URL followed by each POST form parameter, sorted by name, as name
 *  then value; base64. */
export async function twilioSignature(authToken: string, url: string, params: [string, string][] = []): Promise<string> {
  const sorted = [...params].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return b64bytes(await hmac("SHA-1", authToken, url + sorted.map(([k, v]) => k + v).join("")));
}

/** The URL with and without the default port, as Twilio's own helpers try
 *  both (a proxy may add or drop ":443"). */
function urlVariants(url: string): string[] {
  // URL drops a default port: u.toString() is the form without it
  const u = new URL(url);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return [...new Set([url, u.toString(), `${u.protocol}//${u.hostname}:${port}${u.pathname}${u.search}`])];
}

async function sha256hex(s: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

/**
 * Check a request's X-Twilio-Signature with the account's auth token.
 * A form POST: the URL and its form parameters. A JSON (or other) body:
 * the URL (with its bodySHA256 query parameter) and that parameter must be
 * the body's SHA-256. GET: the URL only. `body` is the raw body text.
 */
export async function validTwilioRequest(authToken: string, url: string, signature: string | null, contentType: string, body: string): Promise<boolean> {
  if (!signature || !authToken) return false;
  const u = new URL(url);
  let params: [string, string][] = [];
  if (/application\/x-www-form-urlencoded/i.test(contentType)) {
    params = [...new URLSearchParams(body)];
  } else if (body) {
    const want = u.searchParams.get("bodySHA256");
    if (!want || !same(want.toLowerCase(), await sha256hex(body))) return false;
  }
  for (const v of urlVariants(url)) {
    if (same(await twilioSignature(authToken, v, params), signature)) return true;
  }
  return false;
}

// ---------- Our own signature on what we forward to an app ----------

/** The per-app secret an app checks forwarded requests with (env.PHONE_SECRET):
 *  derived from the platform secret, so nothing is stored. */
export async function appPhoneSecret(authSecret: string, companyId: string, app: string, env: string): Promise<string> {
  return hex(await hmac("SHA-256", authSecret, `phone-hook\u0000${companyId}\u0000${app}\u0000${env}`));
}

/** The x-phone-signature header: t=<unix seconds>,v1=<hex HMAC-SHA256 of
 *  "<t>.<METHOD> <path and query>.<body>">. */
export async function phoneHookSignature(secret: string, method: string, pathAndQuery: string, body: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${hex(await hmac("SHA-256", secret, `${t}.${method.toUpperCase()} ${pathAndQuery}.${body}`))}`;
}
