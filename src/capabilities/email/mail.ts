// Sending email from a company address through Resend. Used by the AI's
// sendMail tool, approved email_reply cards and the replies to the founder's
// own emails. Every sent email is stored in the company's email table, with
// the address it really went out from.
//
// The address (mailIdentity): <local>@<their domain> once the company's own
// email domain is verified at Resend (mail-domain.ts), else
// <slug>@openpolsia.app. On the own domain without receiving (it has its own
// mail, e.g. Google Workspace) Reply-To is <slug>@openpolsia.app, so replies
// still reach the AI; with receiving there is no Reply-To.
//
// The daily limit is reserved in the company's SQLite before the send (one
// synchronous UPDATE ... WHERE n < limit), so two sends running at the same
// time can't both take the last place. A failed send gives its place back.
// The same table (mail_quota) holds other daily per-company counts (app
// visits, Git commits and links).
import { sha256Hex } from "../../platform/encode";

import { companyAddress } from "../../platform/hosts";
import { DEFAULT_BRAND, brandText, type Brand } from "../../platform/brand";

/** Max emails a day per company (AI email and approved replies), to protect
 *  deliverability for all. */
export const DAILY_EMAIL_LIMIT = 20;

export const MAIL_QUOTA_TABLE_SQL = `CREATE TABLE IF NOT EXISTS mail_quota (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
)`;

export interface MailSender {
  sql: any;
  resendApiKey: string;
  companySlug: string;
  companyName: string;
  /** Eval companies (evals.ts): the email is stored as sent but never
   *  leaves OpenPolsia */
  mailDryRun?: boolean;
  /** With both: the company's own email domain is used once verified */
  db?: D1Database;
  companyId?: string;
}

/** The company's own email domain as mail_domain stores it (mail-domain.ts). */
export interface MailDomainIdentityRow {
  domain: string;
  local_part: string;
  status: string;
  receiving: number;
}

/** The From address and Reply-To for a company: the own domain only once
 *  verified; Reply-To only when replies can't come back to that domain. */
export function mailIdentity(slug: string, row: MailDomainIdentityRow | null): { address: string; replyTo: string | null } {
  const platform = companyAddress(slug);
  if (!row || row.status !== "verified" || !row.domain || !row.local_part) return { address: platform, replyTo: null };
  return { address: `${row.local_part}@${row.domain}`, replyTo: row.receiving === 1 ? null : platform };
}

/** The company's verified email domain row, or null (none, not verified,
 *  no table yet, or D1 failed: then the openpolsia.app address is used). */
export async function verifiedMailDomain(db: D1Database | undefined, companyId: string | undefined): Promise<MailDomainIdentityRow | null> {
  if (!db || !companyId) return null;
  try {
    return await db
      .prepare(`SELECT domain, local_part, status, receiving FROM mail_domain WHERE company_id = ? AND status = 'verified'`)
      .bind(companyId)
      .first<MailDomainIdentityRow>();
  } catch {
    return null;
  }
}

/** The company's own address on its own domain once verified, else null
 *  (for the AI's system prompt). */
export async function ownDomainAddress(db: D1Database | undefined, companyId: string | undefined): Promise<string | null> {
  const row = await verifiedMailDomain(db, companyId);
  return row ? mailIdentity("", row).address : null;
}

export type SendResult =
  | { sent: true; resend_id: string; email_id: string; dryRun?: true }
  | { error: string; details?: string };

const ADDR = "[^\\s<>@,;\"']+@[^\\s<>@,;\"']+\\.[^\\s<>@,;\"']+";

/** The one address in "a@b.co" or "Name <a@b.co>", or "" when the text is
 *  not exactly one address. */
export function singleAddress(to: string): string {
  const t = String(to || "").trim();
  const m = t.match(new RegExp(`^(${ADDR})$`)) || t.match(new RegExp(`^[^<>@,;]*<(${ADDR})>$`));
  return m ? m[1].toLowerCase() : "";
}

/** An address that must never be sent to: a .invalid domain (RFC 2606),
 *  such as an agent trial's placeholder founder (mcp-trial.ts). Sending
 *  there would only bounce and hurt the sending domain's reputation. */
export function undeliverable(to: string): boolean {
  return /\.invalid>?\s*$/i.test(String(to || "").trim());
}

/** The first address in a header such as From or Reply-To. */
export function addressIn(header: string | null | undefined): string {
  const t = String(header || "");
  return (t.match(new RegExp(`<(${ADDR})>`))?.[1] || t.match(new RegExp(ADDR))?.[0] || "").toLowerCase();
}

/** Decode RFC 2047 encoded words in a header (=?UTF-8?B?...?= and ?Q?). */
export function decodeMimeWords(s: string): string {
  const decode = (charset: string, bytes: Uint8Array) => {
    try {
      return new TextDecoder(charset.toLowerCase()).decode(bytes);
    } catch {
      return /^(iso-8859-1|latin1|us-ascii|windows-1252)$/i.test(charset)
        ? String.fromCharCode(...bytes)
        : new TextDecoder().decode(bytes);
    }
  };
  return String(s || "")
    .replace(/(=\?[^?\s]+\?[bq]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bq]\?)/gi, "$1")
    .replace(/=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?\s]*)\?=/gi, (whole, charset: string, enc: string, text: string) => {
      try {
        let bytes: Uint8Array;
        if (enc.toLowerCase() === "b") {
          const bin = atob(text);
          bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        } else {
          const raw = text.replace(/_/g, " ");
          const out: number[] = [];
          for (let i = 0; i < raw.length; i++) {
            if (raw[i] === "=" && /^[0-9a-f]{2}$/i.test(raw.slice(i + 1, i + 3))) {
              out.push(parseInt(raw.slice(i + 1, i + 3), 16));
              i += 2;
            } else out.push(raw.charCodeAt(i));
          }
          bytes = Uint8Array.from(out);
        }
        return decode(charset, bytes);
      } catch {
        return whole;
      }
    });
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** Take one of today's `limit` places for `kind` in the company's SQLite
 *  (one UPDATE, so it can't race); false when they are used up. */
export function reserveDailyCount(sql: any, kind: string, limit: number): boolean {
  const day = today();
  sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, ?, 0) ON CONFLICT(day, kind) DO NOTHING", day, kind);
  return [...sql.exec("UPDATE mail_quota SET n = n + 1 WHERE day = ? AND kind = ? AND n < ? RETURNING n", day, kind, limit)].length > 0;
}

/** Today's count of this kind. */
export function dailyCount(sql: any, kind: string): number {
  const row = [...sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = ?", today(), kind)][0] as { n: number } | undefined;
  return Number(row?.n) || 0;
}

/** Add k to today's count (counted after the fact, e.g. app requests
 *  served at the edge, see app-edge.ts) and return the new count; unlike
 *  reserveDailyCount it may pass the limit. */
export function addDailyCount(sql: any, kind: string, k: number): number {
  const day = today();
  sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, ?, 0) ON CONFLICT(day, kind) DO NOTHING", day, kind);
  const row = [...sql.exec("UPDATE mail_quota SET n = n + ? WHERE day = ? AND kind = ? RETURNING n", k, day, kind)][0] as { n: number } | undefined;
  return Number(row?.n) || 0;
}

/** Give back a place taken with reserveDailyCount. */
export function releaseDailyCount(sql: any, kind: string) {
  sql.exec("UPDATE mail_quota SET n = n - 1 WHERE day = ? AND kind = ? AND n > 0", today(), kind);
}

/** Take one place of today's email budget (and drop rows older than a
 *  week); false when it is used up. */
function reserveMailQuota(sql: any): boolean {
  sql.exec("DELETE FROM mail_quota WHERE day < ?", new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10));
  return reserveDailyCount(sql, "mail", DAILY_EMAIL_LIMIT);
}

/** A short stable hash, e.g. for Resend idempotency keys. */
export async function shortHash(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 24);
}

export async function sendCompanyEmail(
  from: MailSender,
  mail: { to: string; subject: string; body: string },
  opts: { headers?: Record<string, string>; idempotencyKey?: string } = {}
): Promise<SendResult> {
  const sql = from.sql;
  const identity = mailIdentity(from.companySlug, await verifiedMailDomain(from.db, from.companyId));
  const fromAddr = identity.address;

  const to = singleAddress(mail.to);
  if (!to) return { error: "Not sent: give exactly one valid recipient address." };
  if (undeliverable(to)) return { error: "Not sent: this address can't receive email." };
  if (!reserveMailQuota(sql)) {
    return { error: `Not sent: this company already sent ${DAILY_EMAIL_LIMIT} emails today (the daily limit). Try again tomorrow.` };
  }

  if (from.mailDryRun) {
    const emailId = crypto.randomUUID();
    sql.exec(
      "INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, ?, ?, ?, 'sent', ?)",
      emailId,
      mail.subject,
      mail.body,
      fromAddr,
      to,
      new Date().toISOString()
    );
    return { sent: true, resend_id: "dry-run", email_id: emailId, dryRun: true };
  }

  let resendRes: Response;
  try {
    resendRes = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${from.resendApiKey}`,
        "Content-Type": "application/json",
        // The same key within 24 hours is sent only once by Resend
        ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify({
        from: `${from.companyName} <${fromAddr}>`,
        to: [to],
        subject: mail.subject,
        text: mail.body,
        ...(identity.replyTo ? { reply_to: identity.replyTo } : {}),
        ...(opts.headers ? { headers: opts.headers } : {})
      })
    });
  } catch (e) {
    releaseDailyCount(sql, "mail");
    return { error: "Failed to send email", details: String(e).slice(0, 300) };
  }

  if (!resendRes.ok) {
    releaseDailyCount(sql, "mail");
    const err = await resendRes.text();
    return { error: "Failed to send email", details: err.slice(0, 500) };
  }

  const emailId = crypto.randomUUID();
  sql.exec(
    "INSERT INTO email (id, subject, body, from_addr, to_addr, origin, created_at) VALUES (?, ?, ?, ?, ?, 'sent', ?)",
    emailId,
    mail.subject,
    mail.body,
    fromAddr,
    to,
    new Date().toISOString()
  );

  const resendData = (await resendRes.json().catch(() => ({}))) as any;
  return { sent: true, resend_id: String(resendData?.id ?? ""), email_id: emailId };
}

/** What Resend answered to one send (resendSend). */
export type ResendAnswer =
  | { ok: true; id: string }
  | { ok: false; status: number; message: string; retryAfter?: number };

/** One POST /emails to Resend, as it is: the caller built the payload (app
 *  email, app-mail.ts). Never throws: a network error is status 0. */
export async function resendSend(apiKey: string, payload: Record<string, unknown>, idempotencyKey?: string): Promise<ResendAnswer> {
  const recipients = Array.isArray(payload.to) ? payload.to : [payload.to];
  if (recipients.some((r) => typeof r === "string" && undeliverable(r))) return { ok: false, status: 422, message: "This address can't receive email." };
  let res: Response;
  try {
    res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    return { ok: false, status: 0, message: String((e as Error)?.message || e).slice(0, 300) };
  }
  const text = await res.text().catch(() => "");
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  if (res.ok) return { ok: true, id: String(j?.id ?? "") };
  const retry = Number(res.headers.get("retry-after"));
  return {
    ok: false,
    status: res.status,
    message: String(j?.message || text || `HTTP ${res.status}`).slice(0, 500),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.min(retry, 60) } : {})
  };
}

/** An email from OpenPolsia itself (noreply@openpolsia.com) to a founder,
 *  e.g. "your domain is live". Not a company email: it isn't stored in the
 *  company's inbox and doesn't use the company's daily budget; the caller
 *  takes a place of a platform-wide daily cap first (caps.ts). Resend sends
 *  the same idempotency key only once within 24 hours.
 *  brand: the company's (brand.ts companyBrand): the sender's name, the
 *  text and its links in that brand (a Firmkit founder reads Firmkit and
 *  firmkit.cc). The address stays noreply@openpolsia.com for every brand
 *  until firmkit.cloud is a verified sending domain.
 *  html: also an HTML part (links behind their text). headers: e.g.
 *  List-Unsubscribe. textIsData: the subject and body are sent as given
 *  (text the model wrote: never rewritten into the brand). */
export async function sendPlatformEmail(
  resendApiKey: string,
  mail: { to: string; subject: string; text: string; html?: string; brand?: Brand; headers?: Record<string, string>; textIsData?: boolean },
  idempotencyKey?: string
): Promise<boolean> {
  const to = singleAddress(mail.to);
  if (!to || !resendApiKey || undeliverable(to)) return false;
  const brand = mail.brand || DEFAULT_BRAND;
  const b = (s: string) => (mail.textIsData ? s : brandText(s, brand));
  try {
    const post = () =>
      fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
        },
        body: JSON.stringify({
          from: `${brand.name} <noreply@openpolsia.com>`,
          to: [to],
          subject: b(mail.subject),
          text: b(mail.text),
          ...(mail.html ? { html: b(mail.html) } : {}),
          ...(mail.headers ? { headers: mail.headers } : {})
        })
      });
    let res = await post();
    // Resend's rate limit is the account's (app email shares it): once more a second later
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000));
      res = await post();
    }
    if (!res.ok) console.log("platform email failed", res.status);
    return res.ok;
  } catch (e) {
    console.log("platform email failed", String(e).slice(0, 120));
    return false;
  }
}
