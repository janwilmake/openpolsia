// Inbound email for a company, from two places, handled the same way:
// - Cloudflare Email Routing: <slug>@openpolsia.com (worker.ts email(),
//   fromCloudflare);
// - Resend: any address at a company's own domain, once that domain is
//   verified and receiving (mail-domain.ts), through the webhook
//   POST /webhooks/resend-inbound (handleResendInbound).
// Both become an InboundMail and go to handleInboundMail:
// 1. The email is stored in the company's inbox (the AI sees mail from
//    outside only inside untrusted markers).
// 2. An email from the founder (isFromOwner) is an instruction: a chat
//    turn, answered by email in the same thread (/inbound/founder-email;
//    from the webhook the company runs it in the background, so the webhook
//    answers right away). Strict, and when in doubt it's not the founder:
//    exactly one From header that is exactly "addr" or "Name <addr>" (no
//    address, quote, comment, group or list in the name), the envelope
//    sender the same address, and the sender authenticated for the owner's
//    domain: through Cloudflare by the topmost Authentication-Results
//    header only, written by mx.cloudflare.net (a sender can add its own
//    below it; ARC results are ignored); through Resend by DMARC pass.
// 3. Automated mail (auto-replies, bounces, lists, and the company's own
//    addresses: <slug>@openpolsia.com and its own-domain address) is never
//    answered and never waits for a reply, so nothing can loop.
//
// The webhook: the Svix-style signature (svix-id, svix-timestamp,
// svix-signature; RESEND_WEBHOOK_SECRET, whsec_...) is checked with
// WebCrypto, timestamps older than 5 minutes are refused. Only
// email.received counts. The payload has no body or headers, so the email
// is fetched from Resend's receiving API. A company gets it only when one
// of the To or Cc addresses is at one of our verified, receiving domains
// (To and Cc are written by the sender too: what makes it safe is that the
// domain must be ours). received_for is ignored (Resend takes it from
// Received headers), and so is Bcc: mail that reaches us only by Bcc or a
// mailing list isn't delivered. Each company gets the email once. Resend retries webhooks: the
// email id is claimed in D1 (mail_inbound_seen) first, so it's handled once;
// when something fails before it's stored, the claim is given back and the
// webhook answers 5xx, so Resend tries again.

import type { Env, Company } from "./types";
import { isAutomatedEmail } from "./cards";
import { addressIn, decodeMimeWords } from "./mail";
import { isCompanyInactive } from "./plan";
import { companiesForRecipients } from "./mail-domain";

export interface HeaderGetter {
  get(name: string): string | null;
}

/** One inbound email, wherever it came from. */
export interface InboundMail {
  /** The (first) From header as sent, for the inbox */
  from: string;
  /** Every From header value (founder detection needs exactly one) */
  fromHeaders: string[];
  /** The envelope sender (MAIL FROM; Resend: the Return-Path). "" for the
   *  null sender of a bounce (<>); null when unknown (no Return-Path, or more
   *  than one) */
  envelopeFrom: string | null;
  /** The company address it was sent to */
  to: string;
  /** Decoded, one line */
  subject: string;
  text: string;
  headers: HeaderGetter;
  messageId: string;
  references: string;
  /** Cloudflare: the topmost Authentication-Results header (the one its MX
   *  added on top; anything below may come from the sender) */
  authResults?: string | null;
  /** Cloudflare: where the authentication headers are (no addresses), for
   *  the "inbound auth shape" log line (authShape) */
  authShape?: string;
  /** Cloudflare: "<index>:authentication-results" of the header the founder check read, or "none" */
  authUsed?: string;
  /** Resend: SPF / DKIM / DMARC as its receiving server computed them */
  authentication?: { spf?: string | null; dkim?: string | null; dmarc?: string | null } | null;
}

/** The authserv-id of Cloudflare Email Routing's MX in its authentication
 *  results (as in its ARC-Authentication-Results: "i=1; mx.cloudflare.net; ...") */
export const CLOUDFLARE_AUTHSERV_ID = "mx.cloudflare.net";

const LOCAL_DOMAIN = "[^\\s@<>()\\[\\],:;\"\\\\]+@[^\\s@<>()\\[\\],:;\"\\\\]+";

/** The address of a From value that is exactly "addr", "<addr>" or
 *  "Name <addr>" / "\"Name\" <addr>" with a plain name (no @, < >, quotes
 *  inside, ( ), commas, colons or semicolons); else "" (a display name or
 *  comment holding an address, a group, a list: not trusted). */
export function strictFromAddress(value: unknown): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v || v.length > 400) return "";
  let m = v.match(new RegExp(`^<?(${LOCAL_DOMAIN})>?$`));
  if (m && (v.startsWith("<") === v.endsWith(">"))) return m[1].toLowerCase();
  m = v.match(new RegExp(`^(?:"([^"@<>(),:;\\\\]*)"|([^"@<>(),:;\\\\]*?))\\s*<(${LOCAL_DOMAIN})>$`));
  return m ? m[3].toLowerCase() : "";
}

/** The Return-Path / envelope value: the address, "" for <>, null when it
 *  isn't exactly one plain address. */
export function envelopeAddress(value: unknown): string | null {
  const v = typeof value === "string" ? value.trim() : "";
  if (/^<\s*>$/.test(v)) return "";
  const m = v.match(new RegExp(`^<?(${LOCAL_DOMAIN})>?$`));
  return m && v.startsWith("<") === v.endsWith(">") ? m[1].toLowerCase() : null;
}

/** The header block of a raw message: [lowercase name, unfolded value], top first. */
export function rawHeaders(raw: string): [string, string][] {
  const end = raw.search(/\r?\n\r?\n/);
  const block = end === -1 ? raw : raw.slice(0, end);
  const out: [string, string][] = [];
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1][1] += " " + line.trim();
    else {
      const i = line.indexOf(":");
      if (i > 0) out.push([line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()]);
    }
    if (out.length > 500) break;
  }
  return out;
}

/** The order and authors of the top 5 Authentication-Results /
 *  ARC-Authentication-Results / ARC-Seal headers, compact and without
 *  addresses: "index:name:authserv-id:i=N". Logged on the Cloudflare path
 *  to see what Email Routing really writes (see CLOUDFLARE_AUTHSERV_ID). */
export function authShape(block: [string, string][]): string {
  const clean = (x: string) => x.toLowerCase().replace(/[^a-z0-9.=-]/g, "").slice(0, 60);
  const out: string[] = [];
  block.forEach(([name, value], index) => {
    if (out.length >= 5 || !["authentication-results", "arc-authentication-results", "arc-seal"].includes(name)) return;
    const parts = value.split(";").map((p) => p.trim());
    const i = parts.find((p) => /^i=\d+$/i.test(p));
    const id = name === "arc-seal" ? "" : (name === "authentication-results" ? parts[0] : parts.find((p) => p && !/^i=/i.test(p)) || "").split(/\s+/)[0];
    out.push([index, name, clean(id || ""), i ? clean(i) : ""].filter((x) => x !== "").join(":"));
  });
  return out.join(",") || "none";
}

/** One Authentication-Results value passes for `domain` only when it was
 *  written by Cloudflare's MX and, in it, DMARC passed for header.from of
 *  that domain, or DKIM (header.d / header.i) or SPF (smtp.mailfrom) passed
 *  for that domain. Comments in parentheses are ignored. */
export function cloudflareAuthPasses(value: string | null | undefined, domain: string): boolean {
  if (!value || !domain) return false;
  let v = value.toLowerCase();
  for (let i = 0; i < 3; i++) v = v.replace(/\([^()]*\)/g, " ");
  const parts = v.split(";").map((x) => x.trim());
  if ((parts[0] || "").split(/\s+/)[0] !== CLOUDFLARE_AUTHSERV_ID) return false;
  const esc = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const end = "(?=\\s|$)";
  return parts.slice(1).some(
    (r) =>
      new RegExp(`^dmarc=pass\\b.*\\bheader\\.from=${esc}${end}`).test(r) ||
      new RegExp(`^dkim=pass\\b.*\\bheader\\.(?:d=${esc}|i=[^\\s@]*@${esc})${end}`).test(r) ||
      new RegExp(`^spf=pass\\b.*\\bsmtp\\.mailfrom=[^\\s@]*@${esc}${end}`).test(r)
  );
}

/** True only when an inbound email really comes from the founder (see the
 *  top of this file): exactly one strict From header and the envelope
 *  sender both exactly the owner's address, and authenticated for the
 *  owner's domain. Resend: DMARC pass (its spf and dkim results don't say
 *  for which domain they passed). Cloudflare: the topmost
 *  Authentication-Results, by mx.cloudflare.net (cloudflareAuthPasses).
 *  Anything else (also a founder's domain without a DMARC policy, through
 *  Resend) is a normal, untrusted email. */
export function isFromOwner(mail: Pick<InboundMail, "fromHeaders" | "envelopeFrom" | "authResults" | "authentication">, ownerEmail: string): boolean {
  const owner = ownerEmail.trim().toLowerCase();
  if (!owner || mail.fromHeaders.length !== 1) return false;
  if (strictFromAddress(mail.fromHeaders[0]) !== owner || (mail.envelopeFrom || "").toLowerCase() !== owner) return false;
  if (mail.authentication !== undefined) return mail.authentication?.dmarc === "pass";
  return cloudflareAuthPasses(mail.authResults, owner.split("@")[1]);
}

/** The company's own addresses: <slug>@openpolsia.com, and the one on its
 *  own domain when it has one (any state: mail from it is ours too). */
export async function ownAddresses(db: D1Database, company: Pick<Company, "id" | "slug">): Promise<string[]> {
  const own = [`${company.slug}@openpolsia.com`];
  const row = await db
    .prepare(`SELECT domain, local_part FROM mail_domain WHERE company_id = ?`)
    .bind(company.id)
    .first<{ domain: string; local_part: string }>()
    .catch(() => null);
  if (row?.domain && row.local_part) own.push(`${row.local_part}@${row.domain}`);
  return own;
}

/** Store the email in the company's inbox and, when the founder wrote it,
 *  run it as a chat turn answered by email. `background`: the company takes
 *  the turn and runs it itself (ctx.waitUntil in the Durable Object), so
 *  the caller (the webhook, which Resend gives a short time) answers right
 *  away; without it, the turn is awaited (Cloudflare's email handler). */
export async function handleInboundMail(
  env: Pick<Env, "DB" | "COMPANY_DO">,
  company: Pick<Company, "id" | "slug" | "user_id">,
  mail: InboundMail,
  opts: { background?: boolean } = {}
): Promise<{ fromFounder: boolean; automated: boolean }> {
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(company.id));
  const owner = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(company.user_id).first<{ email: string }>();
  const ownerEmail = (owner?.email || "").toLowerCase();
  const fromFounder = !!ownerEmail && isFromOwner(mail, ownerEmail);
  // Auto-replies, bounces and the company's own mail are never answered:
  // that would loop (an out-of-office reply to our reply, and so on)
  // Without a known envelope sender (no Return-Path) the From address counts;
  // an empty one (<>, a bounce) is automated
  const automated = isAutomatedEmail(mail.headers, mail.envelopeFrom ?? addressIn(mail.from), await ownAddresses(env.DB, company), mail.subject);
  const body = mail.text || "(empty)";

  // A customer email a person wrote waits for a reply: the daily routine
  // (or the founder in chat) drafts one as a card. Automated mail doesn't.
  const stored = await stub.fetch(
    new Request("https://do/emails", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        subject: mail.subject,
        body,
        // The From header's address (what a reply goes to), else the envelope
        from_addr: addressIn(mail.from) || mail.envelopeFrom || "",
        to_addr: mail.to,
        reply_to: addressIn(mail.headers.get("reply-to")) || undefined,
        // The AI sees mail from outside only inside untrusted markers
        origin: fromFounder ? "founder" : "external",
        needs_reply: !fromFounder && !automated
      })
    })
  );
  if (!stored.ok) throw new Error(`storing inbound email failed: ${stored.status}`);

  if (fromFounder && !automated) {
    // A chat turn, answered by email in the same thread. Drop the quoted
    // earlier conversation.
    const fresh = body.split(/\r?\n(?:On .{5,200} wrote:|-{2,} ?Original Message|>)/)[0].trim().slice(0, 4000) || body.slice(0, 4000);
    // A failed lookup only means "not inactive": a throw would make Resend retry and store it twice
    const inactive = await isCompanyInactive(env as Env, company.user_id, company.id).catch(() => false);
    const turn = await stub.fetch(
      new Request("https://do/inbound/founder-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: fresh,
          subject: mail.subject,
          messageId: mail.messageId,
          references: mail.references,
          inactive,
          ...(opts.background ? { background: true } : {})
        })
      })
    ).catch(() => null);
    // The email is stored already: a retry would store it twice, so this is only logged
    if (!turn?.ok) console.log("founder email turn failed", turn?.status ?? "unreachable");
  }
  return { fromFounder, automated };
}

// --- Cloudflare Email Routing ---

/** The InboundMail of a Cloudflare email (subject decoded, a plain text
 *  body from the raw message: text/plain, else text/html without tags). */
export async function fromCloudflare(message: ForwardableEmailMessage): Promise<InboundMail> {
  const rawEmail = await new Response(message.raw).text();
  const subject = decodeMimeWords(message.headers.get("subject") || "").replace(/[\r\n]+\s*/g, " ").trim() || "(no subject)";

  let body = "";
  const contentType = message.headers.get("content-type") || "";
  if (contentType.includes("multipart")) {
    // Try to find the text/plain part
    const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/);
    if (boundaryMatch) {
      const parts = rawEmail.split("--" + boundaryMatch[1]);
      for (const part of parts) {
        if (part.includes("text/plain")) {
          const bodyStart = part.indexOf("\r\n\r\n") || part.indexOf("\n\n");
          if (bodyStart !== -1) {
            body = part.slice(bodyStart + 4).trim();
            break;
          }
        }
      }
      if (!body) {
        // Fallback: the text/html part
        for (const part of parts) {
          if (part.includes("text/html")) {
            const bodyStart = part.indexOf("\r\n\r\n") || part.indexOf("\n\n");
            if (bodyStart !== -1) {
              body = part.slice(bodyStart + 4).replace(/<[^>]+>/g, "").trim();
              break;
            }
          }
        }
      }
    }
  } else {
    // Simple single-part email
    const bodyStart = rawEmail.indexOf("\r\n\r\n") || rawEmail.indexOf("\n\n");
    if (bodyStart !== -1) body = rawEmail.slice(bodyStart + 4).trim();
  }

  // From the raw block: every From header, and the topmost
  // Authentication-Results (Cloudflare's; Headers.get would join all of them)
  const block = rawHeaders(rawEmail);
  const fromHeaders = block.filter(([n]) => n === "from").map(([, v]) => v);
  return {
    from: fromHeaders[0] || message.headers.get("from") || "",
    fromHeaders,
    envelopeFrom: envelopeAddress(message.from) ?? (String(message.from || "").trim() ? null : ""),
    to: message.to,
    subject,
    text: body,
    headers: message.headers,
    messageId: message.headers.get("message-id") || "",
    references: message.headers.get("references") || "",
    authResults: block.find(([n]) => n === "authentication-results")?.[1] ?? null,
    authShape: authShape(block),
    authUsed: (() => {
      const i = block.findIndex(([n]) => n === "authentication-results");
      return i === -1 ? "none" : `${i}:authentication-results`;
    })()
  };
}

// --- Resend's inbound webhook ---

const enc = new TextEncoder();

function b64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

/** Equal strings, in time that doesn't depend on where they differ. */
function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Resend's (Svix) webhook signature: HMAC-SHA256 over "id.timestamp.body"
 *  with the base64 key after "whsec_", base64, in svix-signature as one or
 *  more space-separated "v1,<signature>". The timestamp (seconds) must be
 *  within `toleranceSec` of now. */
export async function verifyWebhookSignature(secret: string, headers: HeaderGetter, body: string, now = Date.now(), toleranceSec = 300): Promise<boolean> {
  const id = headers.get("svix-id") || "";
  const ts = headers.get("svix-timestamp") || "";
  const sig = headers.get("svix-signature") || "";
  if (!secret || !id || !sig || !/^\d{1,12}$/.test(ts)) return false;
  if (Math.abs(now / 1000 - Number(ts)) > toleranceSec) return false;
  let key: Uint8Array<ArrayBuffer>;
  try {
    const bin = atob(secret.startsWith("whsec_") ? secret.slice(6) : secret);
    key = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  if (!key.length) return false;
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = b64(new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(`${id}.${ts}.${body}`))));
  return sig
    .split(" ")
    .map((p) => p.split(","))
    .some(([v, s]) => v === "v1" && !!s && sameString(s, expected));
}

/** A received email as Resend's receiving API returns it (the fields we use). */
export interface ResendReceivedEmail {
  id?: string;
  from?: string;
  to?: string[] | string;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  headers?: Record<string, string | string[] | null | undefined> | null;
  message_id?: string | null;
  authentication?: { spf?: string | null; dkim?: string | null; dmarc?: string | null } | null;
}

/** The InboundMail of an email from Resend's receiving API, for one recipient. */
export function fromResend(e: ResendReceivedEmail, to: string): InboundMail {
  const raw = e.headers && typeof e.headers === "object" ? e.headers : {};
  const all = new Map<string, string[]>();
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    const key = k.toLowerCase();
    all.set(key, [...(all.get(key) || []), ...(Array.isArray(v) ? v : [v]).map((x) => String(x).slice(0, 8000))]);
  }
  const headers: HeaderGetter = { get: (name) => all.get(name.toLowerCase())?.join(", ") ?? null };
  const fromHeaders = all.get("from") || [];
  const returnPath = all.get("return-path") || [];
  const text = typeof e.text === "string" && e.text.trim() ? e.text : String(e.html || "").replace(/<[^>]+>/g, "");
  return {
    from: fromHeaders[0] || String(e.from || ""),
    fromHeaders,
    // The Return-Path is the envelope sender: exactly one, else unknown
    envelopeFrom: returnPath.length === 1 ? envelopeAddress(returnPath[0]) : null,
    to,
    subject: decodeMimeWords(String(e.subject || headers.get("subject") || "")).replace(/[\r\n]+\s*/g, " ").trim() || "(no subject)",
    text: text.trim().slice(0, 200_000),
    headers,
    messageId: String(e.message_id || headers.get("message-id") || ""),
    references: headers.get("references") || "",
    authentication: e.authentication && typeof e.authentication === "object" ? e.authentication : { spf: null, dkim: null, dmarc: null }
  };
}

const MAX_WEBHOOK_BYTES = 256 * 1024;

/** POST /webhooks/resend-inbound (no session: the signature is the proof). */
export async function handleResendInbound(request: Request, env: Env): Promise<Response> {
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  if (!env.RESEND_WEBHOOK_SECRET || !env.RESEND_API_KEY) return json({ error: "not configured" }, 503);
  const body = await request.text();
  if (body.length > MAX_WEBHOOK_BYTES) return json({ error: "too large" }, 413);
  if (!(await verifyWebhookSignature(env.RESEND_WEBHOOK_SECRET, request.headers, body))) return json({ error: "invalid signature" }, 401);
  let event: { type?: unknown; data?: any };
  try {
    event = JSON.parse(body);
  } catch {
    return json({ error: "bad json" }, 400);
  }
  if (event?.type !== "email.received") return json({ ignored: true });
  const id = String(event.data?.email_id || "");
  if (!/^[A-Za-z0-9-]{1,100}$/.test(id)) return json({ error: "no email id" }, 400);

  const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => addressIn(String(x))).filter(Boolean);
  const d = event.data;
  // To and Cc only, and only our verified receiving domains count (see the top)
  const targets = await companiesForRecipients(env.DB, [...list(d.to), ...list(d.cc)]);
  // Not (or no longer) a receiving domain of a company: nothing to do
  if (!targets.length) return json({ ignored: true });

  // Once per email and company, however often Resend sends it
  const now = new Date().toISOString();
  const key = (companyId: string) => `${id}:${companyId}`;
  const mine: typeof targets = [];
  for (const t of targets) {
    const claimed = await env.DB.prepare(`INSERT INTO mail_inbound_seen (email_id, created_at) VALUES (?, ?) ON CONFLICT(email_id) DO NOTHING RETURNING email_id`)
      .bind(key(t.company_id), now)
      .first();
    if (claimed) mine.push(t);
  }
  if (!mine.length) return json({ duplicate: true });
  const unclaim = (companyId: string) => env.DB.prepare(`DELETE FROM mail_inbound_seen WHERE email_id = ?`).bind(key(companyId)).run().catch(() => null);

  let email: ResendReceivedEmail;
  try {
    const res = await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}` }
    });
    if (!res.ok) throw new Error(`receiving API ${res.status}`);
    email = (await res.json()) as ResendReceivedEmail;
  } catch (e) {
    console.log("resend received email fetch failed", String(e).slice(0, 120));
    for (const t of mine) await unclaim(t.company_id);
    return json({ error: "fetch failed" }, 502);
  }
  let failed = 0;
  for (const t of mine) {
    try {
      const company = await env.DB.prepare(`SELECT id, slug, user_id FROM "company" WHERE id = ?`).bind(t.company_id).first<Company>();
      if (!company) continue;
      await handleInboundMail(env, company, fromResend(email, t.address), { background: true });
    } catch (e) {
      console.log("resend inbound failed", String(e).slice(0, 120));
      await unclaim(t.company_id);
      failed++;
    }
  }
  // Resend tries again; the companies that have it already are skipped
  return failed ? json({ error: "failed" }, 500) : json({ ok: true });
}

/** Daily: forget handled webhook ids after 7 days (Resend retries for about a day and a half). */
export async function pruneInboundSeen(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM mail_inbound_seen WHERE created_at < ?`).bind(new Date(Date.now() - 7 * 86400000).toISOString()).run();
}
