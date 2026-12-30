// An app's own requests to Twilio (AppGateway in apps.ts, behind late()), in
// a company that holds customer data while Meta has no DPA with us
// (subprocessors.ts "whatsapp"): the apps' key can send messages, and a
// company's WhatsApp number is in the same subaccount as its phone. So with
// the company's own subaccount:
// - a request with a whatsapp: address in it is refused (a message's text may
//   say it), as is TwiML in a call that sends one;
// - what Twilio answers about messages, calls and alerts leaves WhatsApp's out: gone
//   from a list, 403 for one of them, its files too. Only as JSON: a list as
//   XML or CSV is refused (calls: when it has one).
// phone-hook.ts refuses an app's TwiML answer with one (twimlSendsWhatsApp).
// Out of reach: the key used outside our platform (the founder's own code can
// copy it), and TwiML that Twilio fetches from an outside address.
import type { Env } from "../../platform/types";
import { requireDpaStrict } from "../../platform/subprocessors";

const MAX_FORM = 1024 * 1024;
const WA = /whatsapp\s*(:|%3a|&#0*58;|&#x0*3a;|&colon;)/i;
/** A message's own text: may say "whatsapp:" */
const TEXT = /^(body|contentvariables)$/i;

/** An app's TwiML that reaches a WhatsApp address: one in a tag, or <Dial>'s <WhatsApp> (not a message's words) */
export const twimlSendsWhatsApp = (xml: string): boolean =>
  [...String(xml).matchAll(/<[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>/gi)].some((m) => /^<whatsapp\b/i.test(m[0]) || WA.test(m[0].replace(/&#(x[0-9a-f]+|\d+);/gi, (_, n) => String.fromCharCode(/^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n)))));

const no = (message: string, status = 403) => Response.json({ code: status, status, message: `Blocked by OpenPolsia: ${message}` }, { status });

const has = (name: string, value: string) => (/^twiml$/i.test(name) ? twimlSendsWhatsApp(value) : !TEXT.test(name) && WA.test(value));

/** The request goes to the company's own subaccount: by its address or its key. Unclear counts as ours. */
async function ours(env: Pick<Env, "DB">, companyId: string, request: Request, url: URL): Promise<boolean> {
  const r = await env.DB.prepare(`SELECT account_sid, key_sid FROM phone_account WHERE company_id = ?`).bind(companyId).first<{ account_sid: string | null; key_sid: string | null }>();
  if (!r?.account_sid) return false;
  let who = "";
  try {
    who = atob((request.headers.get("authorization") || "").replace(/^\s*basic\s+/i, "").trim());
  } catch {
    return true;
  }
  return [r.account_sid, r.key_sid].some((sid) => !!sid && (decodeURIComponent(url.pathname).includes(sid) || who.startsWith(sid + ":")));
}

/** What Twilio's JSON says is WhatsApp's: any field but the text */
const isWa = (o: unknown): boolean => !!o && typeof o === "object" && Object.entries(o).some(([k, v]) => has(k, typeof v === "string" ? v : JSON.stringify(v ?? null)));

/** The app's request to Twilio, sent by `send` (AppGateway's own way out). */
export async function twilioWithoutWhatsApp(env: Pick<Env, "DB">, companyId: string, request: Request, send: (r: Request) => Promise<Response>): Promise<Response> {
  let refusal: string | null;
  const url = new URL(request.url);
  try {
    refusal = await requireDpaStrict(env.DB, companyId, "whatsapp");
    if (!refusal || !(await ours(env, companyId, request, url))) return send(request);
  } catch {
    return no("the company's settings couldn't be read just now. Try again in a minute.", 503);
  }
  for (const [k, v] of url.searchParams) if (has(k, v)) return no(refusal);
  let out = request;
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    const raw = await readUpTo(request.body, MAX_FORM);
    if (!raw) return no("a request to Twilio is at most 1 MB here.", 413);
    const type = request.headers.get("content-type") || "";
    let form: [string, unknown][] | null = null;
    if (/^\s*(application\/x-www-form-urlencoded|multipart\/form-data)/i.test(type)) form = await new Response(raw, { headers: { "content-type": type } }).formData().then((f) => [...(f as any).entries()], () => null);
    // Not a form we can read: any whatsapp: in it
    if (form ? form.some(([k, v]) => has(k, String(v))) : WA.test(new TextDecoder().decode(raw))) return no(refusal);
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    out = new Request(request.url, { method: request.method, headers, body: raw });
  }
  const path = decodeURIComponent(url.pathname);
  const about = path.match(/^(.*\/Messages)(?:\/([A-Za-z0-9]+))?(\/.*)?(?:\.(json|csv|xml))?\/?$/i);
  const alerts = /\/Alerts(\/|$)/i.test(path);
  // Calls read: a list, or one
  const calls = request.method === "GET" && /\/Calls(?:\/[A-Za-z0-9]+)?(?:\.(json|csv|xml))?\/?$/i.test(path);
  if (!about && !alerts && !calls) return send(out);
  // A message's files: whose message it is, asked first
  if (about?.[2] && about[3]) {
    const auth = request.headers.get("authorization");
    const parent = await send(new Request(`${url.origin}${about[1]}/${about[2]}.json`, { headers: auth ? { authorization: auth } : {} }));
    if (!parent.ok) return parent;
    if (isWa(await parent.json().catch(() => ({ from: "whatsapp:" })))) return no(refusal);
    return send(out);
  }
  if (about && !/\.json\/?$/i.test(path) && (request.method === "GET" || request.method === "HEAD")) return no(`ask Twilio for messages as JSON (${about[1].split("/").pop()}.json). ${refusal}`);
  const res = await send(out);
  if (!res.ok || res.status === 204 || request.method === "HEAD") return res;
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  const headers = new Headers(res.headers);
  for (const h of ["content-length", "content-encoding", "etag"]) headers.delete(h);
  const list = about ? "messages" : calls ? "calls" : "alerts";
  // (XML: what a send or a change asked for as XML says)
  if (!data) return WA.test(text) ? no(refusal) : new Response(text, { status: res.status, headers });
  if (Array.isArray(data[list])) data[list] = data[list].filter((m: unknown) => !isWa(m));
  else if (isWa(data)) return no(refusal);
  return new Response(JSON.stringify(data), { status: res.status, headers });
}

async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for (const reader = body.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((n += value.byteLength) > max) return void (await reader.cancel().catch(() => {})), null;
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) all.set(p, at), (at += p.byteLength);
  return all;
}
