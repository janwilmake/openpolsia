// Emails to the platform owner (ADMIN_EMAILS, sent by platform-mail.ts): the daily
// report and alerts (monitor.ts), and alerts from features such as email on
// own domains (mail-domain.ts). An alert of one kind goes out at most once
// per interval (alert_log, migration 0010).
import { adminEmails, type Env } from "./types";
import { sendPlatformMail } from "./platform-mail";

/** True when it went out. o.text: a plain-text part (the admin cards,
 *  admin-card.ts); o.fromName: the name on the monitor's address */
export async function sendOwnerEmail(env: Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">, subject: string, html: string, o: { text?: string; fromName?: string } = {}): Promise<boolean> {
  const to = adminEmails(env);
  if (!to.length || !env.RESEND_API_KEY) return false;
  const from = { email: "monitor@openpolsia.com", name: o.fromName || "OpenPolsia Monitor" };
  const text = o.text ? { text: o.text } : {};
  return sendPlatformMail({ from, to, subject, html, ...text }, undefined, async () => {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: `${from.name} <${from.email}>`, to, subject, html, ...text })
    });
    if (!res.ok) console.error("monitor email failed", res.status, (await res.text()).slice(0, 300));
    return res.ok;
  });
}

/** An alert of `kind`, unless one went out less than `everyMs` ago. The
 *  time is claimed first, so two at once send one email. */
export async function alertOwner(
  env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY">,
  kind: string,
  subject: string,
  html: string,
  everyMs = 6 * 3600 * 1000
): Promise<boolean> {
  const now = new Date();
  const claimed = await env.DB.prepare(
    `INSERT INTO alert_log (kind, last_sent) VALUES (?1, ?2)
     ON CONFLICT(kind) DO UPDATE SET last_sent = excluded.last_sent WHERE alert_log.last_sent < ?3
     RETURNING kind`
  )
    .bind(kind, now.toISOString(), new Date(now.getTime() - everyMs).toISOString())
    .first()
    .catch((e) => {
      console.error("alert_log failed", String(e).slice(0, 200));
      return null;
    });
  if (!claimed) return false;
  await sendOwnerEmail(env, subject, html);
  return true;
}

/** Claim an email to a founder that all their companies would send (`kind`
 *  names the account and the month): true for the first only. D1 fails:
 *  true, one email too many beats none. */
export async function claimAccountAlert(db: D1Database, kind: string): Promise<boolean> {
  try {
    return !!(await db.prepare(`INSERT INTO alert_log (kind, last_sent) VALUES (?, ?) ON CONFLICT(kind) DO NOTHING RETURNING kind`).bind(kind, new Date().toISOString()).first());
  } catch (e) {
    console.error("account alert not claimed", String(e).slice(0, 200));
    return true;
  }
}
/** Not sent after all: another company may claim it. */
export async function releaseAccountAlert(db: D1Database, kind: string): Promise<void> {
  const drop = () => db.prepare(`DELETE FROM alert_log WHERE kind = ?`).bind(kind).run();
  await drop().catch(drop).catch((e) => console.error("account alert not released", String(e).slice(0, 200)));
}

/** An email to the admins (ADMIN_EMAILS) when the platform needs a person;
 *  nothing when no admin or no Resend key is set, never throws */
export async function alertAdmins(env: { ADMIN_EMAILS?: string; RESEND_API_KEY?: string }, subject: string, html: string): Promise<void> {
  if (env.ADMIN_EMAILS && env.RESEND_API_KEY) await sendOwnerEmail({ ADMIN_EMAILS: env.ADMIN_EMAILS, RESEND_API_KEY: env.RESEND_API_KEY }, subject, html).catch(() => {});
}
