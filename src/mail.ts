// Sending email from a company address (<slug>@openpolsia.com) through
// Resend. Used by the AI's sendMail tool, approved email_reply cards and the
// sign-up confirmation. Every sent email is stored in the company's email
// table.
//
// Daily limits are reserved in the company's SQLite before the send (one
// synchronous UPDATE ... WHERE n < limit), so two sends running at the same
// time can't both take the last place. A failed send gives its place back.

/** Max emails a day per company (AI email and approved replies), to protect
 *  deliverability for all. */
export const DAILY_EMAIL_LIMIT = 20;
/** Sign-up confirmations have their own small budget, outside the 20. */
export const DAILY_SIGNUP_CONFIRMATION_LIMIT = 5;

export type MailQuota = "mail" | "signup";
const LIMITS: Record<MailQuota, number> = { mail: DAILY_EMAIL_LIMIT, signup: DAILY_SIGNUP_CONFIRMATION_LIMIT };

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
}

export type SendResult =
  | { sent: true; resend_id: string; email_id: string }
  | { error: string; details?: string };

const ADDR = "[^\\s<>@,;\"']+@[^\\s<>@,;\"']+\\.[^\\s<>@,;\"']+";

/** The one address in "a@b.co" or "Name <a@b.co>", or "" when the text is
 *  not exactly one address. */
export function singleAddress(to: string): string {
  const t = String(to || "").trim();
  const m = t.match(new RegExp(`^(${ADDR})$`)) || t.match(new RegExp(`^[^<>@,;]*<(${ADDR})>$`));
  return m ? m[1].toLowerCase() : "";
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

/** Give back a place taken with reserveDailyCount. */
export function releaseDailyCount(sql: any, kind: string) {
  sql.exec("UPDATE mail_quota SET n = n - 1 WHERE day = ? AND kind = ? AND n > 0", today(), kind);
}

/** Take one place of today's email budget; false when it is used up. */
export function reserveMailQuota(sql: any, kind: MailQuota, fromAddr: string): boolean {
  const day = today();
  sql.exec("DELETE FROM mail_quota WHERE day < ?", new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10));
  // With no quota rows yet (first use, e.g. the day this shipped), count the
  // emails already sent today, so the budget doesn't start over
  sql.exec(
    `INSERT INTO mail_quota (day, kind, n)
     VALUES (?1, ?2, CASE WHEN ?2 = 'mail' AND (SELECT COUNT(*) FROM mail_quota) = 0
                          THEN (SELECT COUNT(*) FROM email WHERE from_addr = ?3 AND created_at >= ?1) ELSE 0 END)
     ON CONFLICT(day, kind) DO NOTHING`,
    day,
    kind,
    fromAddr
  );
  return reserveDailyCount(sql, kind, LIMITS[kind]);
}

/** Places left today (for a quick check before other work). */
export function mailQuotaLeft(sql: any, kind: MailQuota): number {
  const row = [...sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = ?", today(), kind)][0] as any;
  return LIMITS[kind] - (row?.n ?? 0);
}

const releaseMailQuota = releaseDailyCount;

/** A short stable hash, e.g. for Resend idempotency keys. */
export async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sendCompanyEmail(
  from: MailSender,
  mail: { to: string; subject: string; body: string },
  opts: { quota?: MailQuota; headers?: Record<string, string>; idempotencyKey?: string } = {}
): Promise<SendResult> {
  const sql = from.sql;
  const quota = opts.quota || "mail";
  const fromAddr = `${from.companySlug}@openpolsia.com`;

  const to = singleAddress(mail.to);
  if (!to) return { error: "Not sent: give exactly one valid recipient address." };
  if (!reserveMailQuota(sql, quota, fromAddr)) {
    return quota === "mail"
      ? { error: `Not sent: this company already sent ${DAILY_EMAIL_LIMIT} emails today (the daily limit). Try again tomorrow.` }
      : { error: "Not sent: daily limit for sign-up confirmations reached." };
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
        ...(opts.headers ? { headers: opts.headers } : {})
      })
    });
  } catch (e) {
    releaseMailQuota(sql, quota);
    return { error: "Failed to send email", details: String(e).slice(0, 300) };
  }

  if (!resendRes.ok) {
    releaseMailQuota(sql, quota);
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

/** An email from OpenPolsia itself (noreply@openpolsia.com) to a founder,
 *  e.g. "your domain is live". Not a company email: it isn't stored in the
 *  company's inbox and doesn't use the company's daily budget; the caller
 *  takes a place of a platform-wide daily cap first (caps.ts). Resend sends
 *  the same idempotency key only once within 24 hours. */
export async function sendPlatformEmail(
  resendApiKey: string,
  mail: { to: string; subject: string; text: string },
  idempotencyKey?: string
): Promise<boolean> {
  const to = singleAddress(mail.to);
  if (!to || !resendApiKey) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {})
      },
      body: JSON.stringify({ from: "OpenPolsia <noreply@openpolsia.com>", to: [to], subject: mail.subject, text: mail.text })
    });
    if (!res.ok) console.log("platform email failed", res.status);
    return res.ok;
  } catch (e) {
    console.log("platform email failed", String(e).slice(0, 120));
    return false;
  }
}
