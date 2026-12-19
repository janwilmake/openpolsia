// Mail to an app: the routing action "app" (mail-routes.ts) hands an email
// to the live version's email(message, env, ctx) handler, as Cloudflare
// Email Routing does with a Worker.
//
//   handleResendInbound, mailToApp (inbound-mail.ts) -> deliverToApp here
//     -> company DO POST /app-email (apps.ts deliverEmail: is it live and
//        on, the company's limits; logs, metering)
//     -> the app's sandbox or App "main": EMAIL_OP (app-runtime.ts EMAIL_JS)
//
// The app gets the original message (Resend's `raw`, only from Resend's own
// hosts), streamed, so no server holds it, up to APP_EMAIL.maxBytes; when it
// can't be had, one made from the fields Resend read (builtMime, without
// attachments). On top of it are our own Authentication-Results and
// Received-SPF, from Resend's verdict. Every one the message came with is
// taken out, also ARC's: its sender can write those, and the app can't tell
// which one is real.
//
// The app takes it, or refuses it (setReject: no bounce, see
// mail-routes.ts). Anything else (no handler, an error, too slow, off, a
// limit) and the email goes to the company inbox, with why in the app's
// log. Once per email: a row in mail_app_run (migration 0182) from before
// the handler runs until that is settled. One left over by a server that
// stopped midway goes to the inbox (sweepAppMail in inbound-mail.ts, every
// 15 minutes), never to the app again.

import type { Env } from "../../platform/types";
import { APP_EMAIL } from "../hosting/app-serve";
import { addressIn } from "./mail";
import { strictFromAddress, type InboundMail, type ResendReceivedEmail } from "./inbound-mail";

/** Who our Authentication-Results says checked the mail: Resend's server */
export const RESEND_AUTHSERV_ID = "resend.com";

const enc = new TextEncoder();

/** A header block's bytes as text and back, one character a byte */
const bytesToText = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
};
const textToBytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

// ---------- What the receiving server said ----------

/** The one From address, read so that an app's parser can't see another:
 *  as strictFromAddress, and a quoted name may hold commas and the like. */
function plainFrom(value: unknown): string {
  const strict = strictFromAddress(value);
  if (strict) return strict;
  const m = /^"[^"\\<>@]*"\s*(<[^<>]*>)$/.exec(typeof value === "string" ? value.trim() : "");
  return m ? strictFromAddress(m[1]) : "";
}

/** Authentication-Results and Received-SPF for the app, from Resend's
 *  verdict (RFC 8601 words; its "gray" is none, for SPF neutral). DMARC is
 *  pass only for exactly one From address, the one Resend read. */
export function verdictHeaders(mail: Pick<InboundMail, "authentication" | "fromHeaders" | "envelopeFrom" | "resendFrom">): [string, string][] {
  const a = mail.authentication || {};
  const word = (v: unknown, gray: string) => (v === "pass" || v === "fail" ? v : v === "gray" ? gray : v === "processing_failed" ? "temperror" : "none");
  const from = mail.fromHeaders.length === 1 ? plainFrom(mail.fromHeaders[0]) : "";
  const plain = !!from && plainFrom(mail.resendFrom) === from;
  const spf = word(a.spf, "neutral");
  const dmarc = word(a.dmarc, "none");
  const envelope = mail.envelopeFrom || "";
  return [
    [
      "Authentication-Results",
      `${RESEND_AUTHSERV_ID}; spf=${spf}${envelope ? ` smtp.mailfrom=${envelope}` : ""}; dkim=${word(a.dkim, "none")}; dmarc=${dmarc === "pass" && !plain ? "permerror" : dmarc}${plain ? ` header.from=${from.slice(from.lastIndexOf("@") + 1)}` : ""}`
    ],
    ["Received-SPF", `${spf} (${RESEND_AUTHSERV_ID})${envelope ? ` envelope-from="${envelope}"` : ""}`]
  ];
}

// ---------- The message ----------

/** Headers only the receiving server may write */
const SERVER_HEADERS = new Set(["authentication-results", "arc-authentication-results", "received-spf"]);

/** The header block (bytes, without the blank line after it) with `top`
 *  first and without SERVER_HEADERS; also its fields, unfolded, for
 *  message.headers. A line that is no header field, and a bare CR or NUL
 *  that some parsers end a line at, could hide one: gone. */
export function cleanHead(head: Uint8Array, top: [string, string][]): { bytes: Uint8Array; headers: [string, string][] } {
  const fields: { name: string; lines: string[] }[] = [];
  let field: { name: string; lines: string[] } | null = null;
  for (const raw of bytesToText(head).split("\n")) {
    const line = raw.replace(/\r+$/, "").replace(/[\r\0]/g, " ");
    if (!line.trim()) continue;
    if (/^[ \t]/.test(line)) {
      field?.lines.push(line);
      continue;
    }
    const m = /^([!-9;-~]+)[ \t]*:/.exec(line);
    field = m && !SERVER_HEADERS.has(m[1].toLowerCase()) ? { name: m[1], lines: [line] } : null;
    if (field) fields.push(field);
  }
  const utf8 = new TextDecoder();
  return {
    bytes: textToBytes([...top.map(([n, v]) => `${n}: ${v}`), ...fields.flatMap((f) => f.lines)].map((l) => l + "\r\n").join("")),
    headers: [
      ...top,
      ...fields.map((f): [string, string] => [f.name, utf8.decode(textToBytes([f.lines[0].slice(f.lines[0].indexOf(":") + 1), ...f.lines.slice(1)].map((l) => l.trim()).join(" "))).trim()])
    ]
  };
}

/** `text` in lines of 76 characters of base64 */
function base64Lines(text: string): string {
  const b = enc.encode(text);
  const out: string[] = [];
  for (let i = 0; i < b.length; i += 57) out.push(btoa(String.fromCharCode(...b.subarray(i, i + 57))));
  return out.join("\r\n");
}

/** A header value: as it is when plain ASCII, else RFC 2047 words */
function headerText(value: string): string {
  const v = value.replace(/[\r\n\0]+\s*/g, " ").trim();
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let part = "";
  for (const c of v) {
    if (enc.encode(part + c).length > 45) {
      words.push(part);
      part = "";
    }
    part += c;
  }
  return [...words, part].map((w) => `=?UTF-8?B?${btoa(String.fromCharCode(...enc.encode(w)))}?=`).join("\r\n ");
}

/** A message from the fields of Resend's API, when the original can't be
 *  had: its headers (not the ones about the body's form), its text and
 *  HTML. Its attachments aren't in it. */
export function builtMime(e: ResendReceivedEmail, to: string): Uint8Array {
  const lines: string[] = [];
  const seen = new Set<string>();
  const add = (name: string, value: string) => {
    if (!/^[!-9;-~]+$/.test(name)) return;
    seen.add(name.toLowerCase());
    lines.push(`${name}: ${headerText(value)}`);
  };
  for (const [name, value] of Object.entries(e.headers && typeof e.headers === "object" ? e.headers : {})) {
    if (value === null || value === undefined || /^(content-.*|mime-version)$/i.test(name)) continue;
    for (const v of Array.isArray(value) ? value : [value]) add(name, String(v));
  }
  const missing: [string, string][] = [["From", String(e.from || "")], ["To", to], ["Subject", String(e.subject || "")], ["Message-ID", String(e.message_id || "")]];
  for (const [name, value] of missing) if (value && !seen.has(name.toLowerCase())) add(name, value);
  const part = (type: string, text: string) => `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Lines(text)}\r\n`;
  const parts = [...(e.text || !e.html ? [part("text/plain", String(e.text || ""))] : []), ...(e.html ? [part("text/html", String(e.html))] : [])];
  const boundary = `=_${crypto.randomUUID()}`;
  const body = parts.length === 1 ? parts[0] : `Content-Type: multipart/alternative; boundary="${boundary}"\r\n\r\n${parts.map((p) => `--${boundary}\r\n${p}`).join("")}--${boundary}--\r\n`;
  return enc.encode([...lines, "MIME-Version: 1.0", body].join("\r\n"));
}

/** Where Resend keeps originals ("a signed CloudFront URL": its own names) */
function resendUrl(value: unknown): string | null {
  try {
    const u = new URL(String(value));
    const host = u.hostname.toLowerCase();
    return u.protocol === "https:" && !u.port && !u.username && !u.password && (host.endsWith(".resend.com") || host === "cdn.resend.app") ? u.toString() : null;
  } catch {
    return null;
  }
}

type Source = { body: ReadableStream<Uint8Array>; original: boolean } | { tooLarge: true };

/** The original message, else one built from the fields. */
async function messageOf(e: ResendReceivedEmail, to: string): Promise<Source> {
  const url = resendUrl(e.raw?.download_url);
  if (e.raw?.download_url && !url) console.log("mail to app: the original isn't at a Resend host");
  if (url) {
    try {
      const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(APP_EMAIL.runMs) });
      if (res.ok && res.body) {
        if (Number(res.headers.get("content-length")) > APP_EMAIL.maxBytes) {
          await res.body.cancel().catch(() => {});
          return { tooLarge: true };
        }
        return { body: res.body, original: true };
      }
      await res.body?.cancel().catch(() => {});
      console.log("mail to app: the original wasn't there", res.status);
    } catch (err) {
      console.log("mail to app: the original couldn't be read", String(err).slice(0, 120));
    }
  }
  const built = builtMime(e, to);
  return built.length > APP_EMAIL.maxBytes ? { tooLarge: true } : { body: new Response(built as Uint8Array<ArrayBuffer>).body!, original: false };
}

/** Where the header block ends: [its length, where the body starts], or null
 *  when the blank line isn't in `b` yet. */
function headEnd(b: Uint8Array): [number, number] | null {
  if (b[0] === 10) return [0, 1];
  if (b[0] === 13 && b[1] === 10) return [0, 2];
  for (let i = b.indexOf(10); i !== -1; i = b.indexOf(10, i + 1)) {
    if (b[i + 1] === 10) return [i + 1, i + 2];
    if (b[i + 1] === 13 && b[i + 2] === 10) return [i + 1, i + 3];
  }
  return null;
}

/** EMAIL_OP's body (runtime-api.ts): the line of JSON, then the message with
 *  its header block cleaned, its body streamed on. null: its header block
 *  is too large. Past maxBytes the stream fails (the app can't read it). */
export async function emailOpBody(source: ReadableStream<Uint8Array>, meta: { from: string; to: string; timeoutMs: number }, top: [string, string][]): Promise<ReadableStream<Uint8Array> | null> {
  const reader = source.getReader();
  let got = new Uint8Array(0);
  let end = headEnd(got);
  while (!end) {
    const r = await reader.read();
    if (r.done) break;
    const more = new Uint8Array(got.length + r.value.length);
    more.set(got);
    more.set(r.value, got.length);
    got = more;
    end = headEnd(got);
    if (!end && got.length > APP_EMAIL.headBytes) break;
  }
  const [headLength, bodyStart] = end || [got.length, got.length];
  if (headLength > APP_EMAIL.headBytes) {
    await reader.cancel().catch(() => {});
    return null;
  }
  const head = cleanHead(got.subarray(0, headLength), top);
  let size = got.length;
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc.encode(JSON.stringify({ ...meta, headers: head.headers }) + "\n"));
      c.enqueue(head.bytes);
      c.enqueue(enc.encode("\r\n"));
      if (bodyStart < got.length) c.enqueue(got.subarray(bodyStart));
    },
    async pull(c) {
      const r = await reader.read();
      if (r.done) return c.close();
      size += r.value.length;
      if (size > APP_EMAIL.maxBytes) {
        await reader.cancel().catch(() => {});
        return c.error(new Error("The email is too large."));
      }
      c.enqueue(r.value);
    },
    cancel: (why) => reader.cancel(why)
  });
}

// ---------- To the company's object ----------

type AppRef = { company: string; app: string; rule: string };

const companyDo = (env: Pick<Env, "COMPANY_DO">, path: string, a: AppRef, init: RequestInit) =>
  env.COMPANY_DO.get(env.COMPANY_DO.idFromName(a.company)).fetch(new Request(`https://do${path}?${new URLSearchParams({ app: a.app, rule: a.rule })}`, { method: "POST", ...init }));

/** Say in the app's log that the company inbox has an email, and why. */
export async function emailKept(env: Pick<Env, "COMPANY_DO">, a: AppRef, why: string): Promise<void> {
  try {
    await (await companyDo(env, "/app-email/kept", a, { body: JSON.stringify({ why }) })).body?.cancel();
  } catch (e) {
    console.log("mail to app: log line not kept", String(e).slice(0, 120));
  }
}

/** Hand the email to the app. taken: it is the app's now (rejected: its
 *  setReject; nothing is kept). false: the inbox gets it; the app's log
 *  says why. */
export async function deliverToApp(env: Pick<Env, "COMPANY_DO">, a: AppRef, email: ResendReceivedEmail, mail: InboundMail): Promise<{ taken: boolean; rejected?: boolean }> {
  const kept = async (why: string) => {
    await emailKept(env, a, why);
    return { taken: false };
  };
  const source = await messageOf(email, mail.to);
  const large = `it is larger than ${APP_EMAIL.maxBytes / 1048576} MB.`;
  if ("tooLarge" in source) return kept(large);
  // As the rest of inbound-mail.ts: without a known envelope sender the From address counts
  const body = await emailOpBody(source.body, { from: mail.envelopeFrom ?? addressIn(mail.from), to: mail.to, timeoutMs: APP_EMAIL.runMs }, verdictHeaders(mail));
  if (!body) return kept("its headers are too large.");
  const res = await companyDo(env, "/app-email", a, {
    headers: { "Content-Type": "application/octet-stream", ...(source.original ? {} : { "x-mail-built": "1" }) },
    body,
    // A streamed body (the fetch standard asks for it; Workers don't need it)
    duplex: "half"
  } as RequestInit);
  if (!res.ok) throw new Error(`the company answered ${res.status}`);
  const out = await res.json<{ ok?: unknown; rejected?: unknown }>();
  return { taken: out.ok === true, rejected: out.ok === true && out.rejected === true };
}

// ---------- Once per email ----------

/** The app is about to get this email: false when it can't be written down
 *  (D1 failing), or it was before; then the inbox gets it. */
export async function startAppMail(db: D1Database, emailId: string, companyId: string, address: string, app: string): Promise<boolean> {
  try {
    return !!(await db
      .prepare(`INSERT INTO mail_app_run (email_id, company_id, address, app, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING email_id`)
      .bind(emailId, companyId, address, app, new Date().toISOString())
      .first());
  } catch (e) {
    console.log("mail to app: not written down, to the inbox", String(e).slice(0, 120));
    return false;
  }
}

export async function endAppMail(db: D1Database, emailId: string, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM mail_app_run WHERE email_id = ? AND company_id = ?`).bind(emailId, companyId).run();
}
