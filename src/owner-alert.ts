// Emails to the platform owner (ADMIN_EMAILS) through Resend: the daily
// report and alerts (monitor.ts), and alerts from features such as email on
// own domains (mail-domain.ts). An alert of one kind goes out at most once
// per interval (alert_log, migration 0010).
import type { Env } from "./types";

export async function sendOwnerEmail(env: Pick<Env, "ADMIN_EMAILS" | "RESEND_API_KEY">, subject: string, html: string): Promise<void> {
  const to = (env.ADMIN_EMAILS || "").split(",").map((e) => e.trim()).filter(Boolean);
  if (!to.length || !env.RESEND_API_KEY) return;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "OpenPolsia Monitor <monitor@openpolsia.com>", to, subject, html })
  });
  if (!res.ok) console.error("monitor email failed", res.status, (await res.text()).slice(0, 300));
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
