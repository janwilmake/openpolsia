// Inbound email for a company, from two places, handled the same way:
// - Cloudflare Email Routing: <slug>@openpolsia.com (worker.ts email(),
//   fromCloudflare);
// - Resend: any address at a company's own domain, once that domain is
//   verified and receiving (mail-domain.ts), through the webhook
//   POST /webhooks/resend-inbound (handleResendInbound).
// Both become an InboundMail and go to handleInboundMail:
// 1. The email is stored in the company's inbox (the AI sees mail from
//    outside only inside untrusted markers).
// 2. An email from the founder (isFromOwner: the address and the
//    sender's authentication must match; through Resend that means DMARC
//    pass) is an instruction: a chat turn, answered by email in the same
//    thread (/inbound/founder-email; from the webhook the company runs it in
//    the background, so the webhook answers right away).
// 3. Automated mail (auto-replies, bounces, lists, and the company's own
//    addresses: <slug>@openpolsia.com and its own-domain address) is never
//    answered and never waits for a reply, so nothing can loop.
//
// The webhook: the Svix-style signature (svix-id, svix-timestamp,
// svix-signature; RESEND_WEBHOOK_SECRET, whsec_...) is checked with
// WebCrypto, timestamps older than 5 minutes are refused. Only
// email.received counts. The payload has no body or headers, so the email
// is fetched from Resend's receiving API. Routing uses only the To and Cc
// addresses (not Bcc or received_for, which come from forgeable Received
// headers); each company addressed gets the email once. Resend retries webhooks: the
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
  /** The From header as sent */
  from: string;
  /** The envelope sender (MAIL FROM; Resend: the Return-Path) */
  envelopeFrom: string;
  /** The company address it was sent to */
  to: string;
  /** Decoded, one line */
  subject: string;
  text: string;
  headers: HeaderGetter;
  messageId: string;
  references: string;
  /** SPF / DKIM / DMARC as the receiving server computed them (Resend).
   *  Absent: read the Authentication-Results headers (Cloudflare). */
  authentication?: { spf?: string | null; dkim?: string | null; dmarc?: string | null } | null;
}

/** True only when an inbound email really comes from the founder: the
 *  envelope sender and the From address must both be exactly the owner's
 *  address, and the sender must be authenticated for the owner's domain.
 *  Cloudflare: DKIM (header.d) or SPF (smtp.mailfrom) pass for that domain
 *  in Authentication-Results. Resend: DMARC must pass. Resend's spf and dkim
 *  results don't say for which domain they passed (a valid signature of any
 *  domain is "pass"), so only DMARC, which is aligned with the From domain,
 *  proves it. Anything else (a founder's domain without a DMARC policy too)
 *  is treated as a normal, untrusted email. */
export function isFromOwner(mail: Pick<InboundMail, "from" | "envelopeFrom" | "headers" | "authentication">, ownerEmail: string): boolean {
  const owner = ownerEmail.trim().toLowerCase();
  const envelope = (mail.envelopeFrom || "").trim().toLowerCase();
  const fromHeader = (mail.from || "").toLowerCase();
  const fromAddr = (fromHeader.match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] || fromHeader.trim()).replace(/^mailto:/, "");
  if (!owner || envelope !== owner || fromAddr !== owner) return false;
  if (mail.authentication) return mail.authentication.dmarc === "pass";
  const domain = owner.split("@")[1];
  const auth = [mail.headers.get("authentication-results"), mail.headers.get("arc-authentication-results")]
    .filter(Boolean)
    .join(" ; ")
    .toLowerCase();
  const esc = domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const end = "(?=[\\s;)]|$)";
  const dkim = new RegExp(`dkim=pass[^;]*header\\.(?:d=${esc}|i=[^;\\s@]*@${esc})${end}`).test(auth);
  const spf = new RegExp(`spf=pass[^;]*smtp\\.mailfrom=[^;\\s@]*@${esc}${end}`).test(auth);
  return dkim || spf;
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
  // Without an envelope sender (Resend without a Return-Path), the From address
  const automated = isAutomatedEmail(mail.headers, mail.envelopeFrom || addressIn(mail.from), await ownAddresses(env.DB, company), mail.subject);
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
        from_addr: addressIn(mail.from) || mail.envelopeFrom,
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
    const turn = await stub.fetch(
      new Request("https://do/inbound/founder-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: fresh,
          subject: mail.subject,
          messageId: mail.messageId,
          references: mail.references,
          inactive: await isCompanyInactive(env as Env, company.user_id, company.id),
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

  return {
    from: message.headers.get("from") || "",
    envelopeFrom: message.from,
    to: message.to,
    subject,
    text: body,
    headers: message.headers,
    messageId: message.headers.get("message-id") || "",
    references: message.headers.get("references") || ""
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
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    lower.set(k.toLowerCase(), (Array.isArray(v) ? v.join(", ") : String(v)).slice(0, 8000));
  }
  const headers: HeaderGetter = { get: (name) => lower.get(name.toLowerCase()) ?? null };
  const from = headers.get("from") || String(e.from || "");
  const text = typeof e.text === "string" && e.text.trim() ? e.text : String(e.html || "").replace(/<[^>]+>/g, "");
  return {
    from,
    // The Return-Path is the envelope sender; without it, nothing proves
    // the founder sent it (isFromOwner needs both)
    envelopeFrom: addressIn(headers.get("return-path")),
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
  // To and Cc only: Bcc and received_for come from Received headers, which
  // anyone can write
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
