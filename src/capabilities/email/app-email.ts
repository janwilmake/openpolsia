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
import { companyDo } from "../../platform/company-region";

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

/** The domain of an address as it may stand in our header: letters, digits,
 *  dots and hyphens, nothing else. "" for any other. What is before the @ is
 *  the sender's to choose (dmarc=pass@evil.example is an address), so it
 *  never goes in there. */
function plainDomain(address: string | null | undefined): string {
  const a = String(address || "");
  const d = a.slice(a.lastIndexOf("@") + 1).toLowerCase();
  return a.includes("@") && d.length <= 253 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(d) ? d : "";
}

/** Authentication-Results and Received-SPF for the app, from Resend's
 *  verdict (RFC 8601 words; its "gray" is none, for SPF neutral). `from`:
 *  the From fields of the very message the app gets. DMARC is pass only for
 *  exactly one, a plain address, the one Resend read; the header then ends
 *  in "; dmarc=pass header.from=<its domain>", which the skill tells apps
 *  to look for. Nothing in either header is the sender's text but domains
 *  (plainDomain). */
export function verdictHeaders(mail: Pick<InboundMail, "authentication" | "envelopeFrom" | "resendFrom">, from: string[]): [string, string][] {
  const a = mail.authentication || {};
  const word = (v: unknown, gray: string) => (v === "pass" || v === "fail" ? v : v === "gray" ? gray : v === "processing_failed" ? "temperror" : "none");
  const address = from.length === 1 ? plainFrom(from[0]) : "";
  const fromDomain = address && plainFrom(mail.resendFrom) === address ? plainDomain(address) : "";
  const spf = word(a.spf, "neutral");
  const dmarc = word(a.dmarc, "none");
  const mailFrom = plainDomain(mail.envelopeFrom);
  return [
    [
      "Authentication-Results",
      `${RESEND_AUTHSERV_ID}; spf=${spf}${mailFrom ? ` smtp.mailfrom=${mailFrom}` : ""}; dkim=${word(a.dkim, "none")}; dmarc=${dmarc === "pass" && !fromDomain ? "permerror" : dmarc}${fromDomain ? ` header.from=${fromDomain}` : ""}`
    ],
    ["Received-SPF", `${spf} (${RESEND_AUTHSERV_ID}) identity=mailfrom`]
  ];
}

// ---------- The message ----------

/** Headers only the receiving server may write */
const SERVER_HEADERS = new Set(["authentication-results", "arc-authentication-results", "received-spf"]);

/** Without the spaces, tabs and CRs at its end. Not trim(), which takes the
 *  byte A0 too (the end of a raw "\u00e0"), and not /\s+$/, which takes
 *  quadratic time on a long run in the middle. */
function trimRight(line: string): string {
  let n = line.length;
  while (n && " \t\r".includes(line[n - 1])) n--;
  return line.slice(0, n);
}
const trimLine = (line: string): string => trimRight(line).replace(/^[ \t]+/, "");

/** A header field's first line: its name */
const FIELD = /^([!-9;-~]+)[ \t]*:/;

/** The header block (bytes, without the blank line after it) without
 *  SERVER_HEADERS and with ours on top (`top` gets the From fields that stay
 *  in it); also its fields, unfolded, for message.headers. A line that is no header field, and a bare CR or NUL
 *  that some parsers end a line at, could hide one: gone. */
export function cleanHead(head: Uint8Array, topFor: (from: string[]) => [string, string][]): { bytes: Uint8Array; headers: [string, string][] } {
  const fields: { name: string; lines: string[] }[] = [];
  let field: { name: string; lines: string[] } | null = null;
  for (const raw of bytesToText(head).split("\n")) {
    const line = trimRight(raw).replace(/[\r\0]/g, " ");
    if (!trimLine(line)) continue;
    if (/^[ \t]/.test(line)) {
      field?.lines.push(line);
      continue;
    }
    const m = FIELD.exec(line);
    field = m && !SERVER_HEADERS.has(m[1].toLowerCase()) ? { name: m[1], lines: [line] } : null;
    if (field) fields.push(field);
  }
  const utf8 = new TextDecoder();
  const unfolded = fields.map((f): [string, string] => [f.name, utf8.decode(textToBytes([f.lines[0].slice(f.lines[0].indexOf(":") + 1), ...f.lines.slice(1)].map(trimLine).join(" "))).trim()]);
  const top = topFor(unfolded.filter(([n]) => n.toLowerCase() === "from").map(([, v]) => v));
  return {
    bytes: textToBytes([...top.map(([n, v]) => `${n}: ${v}`), ...fields.flatMap((f) => f.lines)].map((l) => l + "\r\n").join("")),
    headers: [...top, ...unfolded]
  };
}

/** `text` in lines of 76 characters of base64 */
function base64Lines(text: string): string {
  const b = enc.encode(text);
  const out: string[] = [];
  for (let i = 0; i < b.length; i += 57) out.push(btoa(String.fromCharCode(...b.subarray(i, i + 57))));
  return out.join("\r\n");
}

/** A header value: what isn't plain ASCII in it as RFC 2047 words (the
 *  addresses next to a name stay as they are); such words with only spaces
 *  between them together. Word by word: a pattern over the whole value takes
 *  quadratic time on a long one, and the sender chose it. */
function headerText(value: string): string {
  // [word, what is after it, word, ...]
  const parts = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim().split(/([ <>"@,;:]+)/);
  let out = "";
  let words = "";
  let gap = "";
  for (let i = 0; i < parts.length; i += 2) {
    const plain = /^[\x00-\x7f]*$/.test(parts[i]);
    if (words && (plain || gap.trim())) {
      out += encodedWords(words);
      words = "";
    }
    if (plain) out += gap + parts[i];
    else if (words) words += gap + parts[i];
    else {
      out += gap;
      words = parts[i];
    }
    gap = parts[i + 1] || "";
  }
  return out + (words && encodedWords(words)) + gap;
}
function encodedWords(v: string): string {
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

/** Where Resend keeps originals. Its docs say "a signed CloudFront URL" and
 *  show a name under resend.com; a link on another host isn't followed, and
 *  the app's log and ours name that host (never the link, which is signed). */
export const resendHost = (u: URL) => u.protocol === "https:" && !u.port && !u.username && !u.password && (u.hostname.endsWith(".resend.com") || u.hostname === "cdn.resend.app");

/** The scheme and host of a link, for a log line */
function hostOf(link: unknown, base?: string): string {
  try {
    const u = new URL(String(link), base);
    return `${u.protocol}//${u.host}`.slice(0, 300);
  } catch {
    return "an unreadable link";
  }
}

/** size: its bytes, when known. built: why it isn't the original */
type Source = { body: ReadableStream<Uint8Array>; size: number | null; built?: string } | { tooLarge: true };

/** About how large the message is, from the fields (attachments are a third
 *  larger as base64); null when an attachment's size isn't there */
function sizeOf(e: ResendReceivedEmail): number | null {
  const files = (e.attachments || []).map((a) => Number(a?.size));
  return files.every((n) => n > 0) ? Math.ceil(files.reduce((n, f) => n + f * 1.4, 0)) + 4 * (String(e.text || "").length + String(e.html || "").length) + 65_536 : null;
}

/** The original message, else one built from the fields. */
async function messageOf(e: ResendReceivedEmail, to: string): Promise<Source> {
  const link = e.raw?.download_url;
  let why = "Resend gave no link to it";
  let url: URL | null = null;
  try {
    url = link ? new URL(String(link)) : null;
  } catch {}
  if (link && !(url && resendHost(url))) why = `Resend's link is on a host we don't know: ${hostOf(link)}`;
  else if (url) {
    try {
      const res = await fetch(url.href, { redirect: "manual", signal: AbortSignal.timeout(APP_EMAIL.runMs) });
      if (res.ok && res.body) {
        // (compressed on the way: not its own length)
        const size = res.headers.has("content-encoding") ? null : Number(res.headers.get("content-length")) || null;
        if (size && size > APP_EMAIL.maxBytes) {
          await res.body.cancel().catch(() => {});
          return { tooLarge: true };
        }
        return { body: res.body, size: size ?? sizeOf(e) };
      }
      await res.body?.cancel().catch(() => {});
      const to = res.headers.get("location");
      why = `${url.hostname} answered ${res.status}${to ? ` (to ${hostOf(to, url.href)})` : ""}`;
    } catch (err) {
      // (an error's text may hold the link)
      why = `${url.hostname} couldn't be reached (${String((err as Error)?.name || "error").slice(0, 40)})`;
    }
  }
  console.log("mail to app: no original:", why);
  const built = builtMime(e, to);
  return built.length > APP_EMAIL.maxBytes ? { tooLarge: true } : { body: new Response(built as Uint8Array<ArrayBuffer>).body!, size: built.length, built: why };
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

/** Where the header block ends in a message without a blank line: at its
 *  first line that is neither a field nor the rest of one. From there on it
 *  is the body, as mail programs read it. */
function headWithoutBlank(b: Uint8Array): number {
  let at = 0;
  for (const line of bytesToText(b).split("\n")) {
    if (line.trim() && !/^[ \t]/.test(line) && !FIELD.test(line)) return at;
    at += line.length + 1;
  }
  return b.length;
}

/** EMAIL_OP's body (runtime-api.ts): the line of JSON, then the message with
 *  its header block cleaned, its body streamed on. null: its header block
 *  is too large. Past maxBytes the stream fails (the app can't read it). */
export async function emailOpBody(source: ReadableStream<Uint8Array>, meta: { from: string; to: string; timeoutMs: number }, topFor: (from: string[]) => [string, string][]): Promise<ReadableStream<Uint8Array> | null> {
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
  if ((end ? end[0] : got.length) > APP_EMAIL.headBytes) {
    await reader.cancel().catch(() => {});
    return null;
  }
  const none = end ? 0 : headWithoutBlank(got);
  const [headLength, bodyStart] = end || [none, none];
  const head = cleanHead(got.subarray(0, headLength), topFor);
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

const toAppEmail = (env: Pick<Env, "COMPANY_DO" | "DB">, a: AppRef & { why?: string }, init?: RequestInit) =>
  companyDo(env, a.company).fetch(new Request(`https://do/app-email?${new URLSearchParams({ app: a.app, rule: a.rule, ...(a.why ? { why: a.why } : {}) })}`, { method: "POST", ...init }));

/** Say in the app's log that the company inbox has an email, and why. */
export async function emailKept(env: Pick<Env, "COMPANY_DO" | "DB">, a: AppRef, why: string): Promise<void> {
  try {
    await (await toAppEmail(env, { ...a, why })).body?.cancel();
  } catch (e) {
    console.log("mail to app: log line not kept", String(e).slice(0, 120));
  }
}

/** Hand the email to the app. taken: it is the app's now (rejected: its
 *  setReject; nothing is kept). false: the inbox gets it; the app's log
 *  says why. */
export async function deliverToApp(env: Pick<Env, "COMPANY_DO" | "DB">, a: AppRef, email: ResendReceivedEmail, mail: InboundMail): Promise<{ taken: boolean; rejected?: boolean }> {
  const kept = async (why: string) => {
    await emailKept(env, a, why);
    return { taken: false };
  };
  const source = await messageOf(email, mail.to);
  const large = `it is larger than ${APP_EMAIL.maxBytes / 1048576} MB.`;
  if ("tooLarge" in source) return kept(large);
  // As the rest of inbound-mail.ts: without a known envelope sender the From address counts
  const body = await emailOpBody(source.body, { from: mail.envelopeFrom ?? addressIn(mail.from), to: mail.to, timeoutMs: APP_EMAIL.runMs }, (from) => verdictHeaders(mail, from));
  if (!body) return kept("its headers are too large.");
  const res = await toAppEmail(env, a, {
    headers: { "Content-Type": "application/octet-stream", "x-mail-size": String(source.size || APP_EMAIL.maxBytes), ...(source.built ? { "x-mail-note": `the original message couldn't be had (${source.built.replace(/[^\x20-\x7e]/g, "?").slice(0, 400)}): the app got its text and HTML, without attachments` } : {}) },
    body,
    // A streamed body (the fetch standard asks for it; Workers don't need it)
    duplex: "half"
  } as RequestInit);
  if (!res.ok) throw new Error(`the company answered ${res.status}`);
  const out = await res.json<{ ok?: unknown; rejected?: unknown }>();
  return { taken: out.ok === true, rejected: out.ok === true && out.rejected === true };
}

// ---------- Once per email ----------

/** Take this email for the app, once: its claim (mail_inbound_seen, as every
 *  inbound email's) and its row in mail_app_run in one transaction, so a
 *  server that stops right after leaves no email that nobody has.
 *  "claimed": ours; "before": it was taken before; null: it couldn't be
 *  written down (D1 failing). */
export async function claimAppMail(db: D1Database, claim: string, emailId: string, companyId: string, address: string, app: string): Promise<"claimed" | "before" | null> {
  const now = new Date().toISOString();
  try {
    const out = await db.batch([
      db
        .prepare(`INSERT INTO mail_app_run (email_id, company_id, address, app, at) SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM mail_inbound_seen WHERE email_id = ?) ON CONFLICT DO NOTHING`)
        .bind(emailId, companyId, address, app, now, claim),
      db.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING`).bind(claim, now)
    ]);
    return out[1].meta.changes ? "claimed" : "before";
  } catch (e) {
    console.log("mail to app: not written down, to the inbox", String(e).slice(0, 120));
    return null;
  }
}

export async function endAppMail(db: D1Database, emailId: string, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM mail_app_run WHERE email_id = ? AND company_id = ?`).bind(emailId, companyId).run();
}

/** The mail of an email test (mail-test.ts) that a rule kept from the inbox:
 *  it did arrive, and where it went. Never throws. */
export async function mailTestArrived(db: D1Database, companyId: string, subject: string, where: string): Promise<void> {
  const id = /^Mail test ([a-z0-9]{20})$/.exec(subject)?.[1];
  if (id) await db.prepare(`UPDATE mail_test SET in_where = ? WHERE id = ? AND company_id = ?`).bind(where, id, companyId).run().catch((e) => console.log("mail test not marked", String(e).slice(0, 120)));
}
