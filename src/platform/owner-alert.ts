// Emails to the platform owner (ADMIN_EMAILS): the daily report and alerts
// (monitor.ts), and alerts from features such as email on own domains
// (mail-domain.ts). From monitor@openpolsia.com in our look, through
// sendPlatformEmail like every email of ours. An alert of one kind goes out
// at most once per interval (alert_log, migration 0010). Not for an app's
// door (app-part-test): app-ai-catalog.ts leaves its alert to the cron.
import { adminEmails } from "./types";
import { DEFAULT_BRAND, type Brand } from "./brand";
import { emailLayout, isLaidOut, type LaidOutHtml } from "./email-layout";
import { sendPlatformEmail } from "../capabilities/email/mail";
import { htmlToText } from "../capabilities/email/html-text";

/** The sender of every alert (check.mjs: an alert may quote an address to the letter) */
export const ALERT_FROM = "monitor@openpolsia.com";

/** An alert as it is sent: the body in our look, and as text (a link's
 *  address after its words). Already laid out (an admin card,
 *  admin-card.ts): as it is, with its own text. */
export function alertMail(subject: string, html: string | LaidOutHtml, brand: Brand = DEFAULT_BRAND, text?: string): { subject: string; text: string; html: LaidOutHtml } {
  const words = text ?? htmlToText(html.replace(/<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")).trim();
  return { subject, text: words, html: isLaidOut(html) ? (html as LaidOutHtml) : emailLayout({ brand, bodyHtml: html }) };
}

/** An email to each admin (ADMIN_EMAILS); nothing when no admin or no
 *  Resend key is set. Never throws. kind: unless one of that kind went out
 *  less than `everyMs` ago; the time is claimed first, so two at once send
 *  one email, and the answer is whether it was claimed. Without a kind:
 *  whether it went out. html: the body, escaped by the caller (or laid out
 *  already, with o.text); o.fromName: the name on the monitor's address. */
export async function alertOwner(
  env: { DB?: D1Database; ADMIN_EMAILS?: string; RESEND_API_KEY?: string },
  kind: string | null,
  subject: string,
  html: string | LaidOutHtml,
  everyMs = 6 * 3600 * 1000,
  o: { text?: string; fromName?: string } = {}
): Promise<boolean> {
  const to = adminEmails(env);
  if (kind) {
    const now = new Date();
    const claimed = await Promise.resolve()
      .then(() =>
        env
          .DB!.prepare(
            `INSERT INTO alert_log (kind, last_sent) VALUES (?1, ?2)
             ON CONFLICT(kind) DO UPDATE SET last_sent = excluded.last_sent WHERE alert_log.last_sent < ?3
             RETURNING kind`
          )
          .bind(kind, now.toISOString(), new Date(now.getTime() - everyMs).toISOString())
          .first()
      )
      .catch((e) => {
        console.error("alert_log failed", String(e).slice(0, 200));
        return null;
      });
    if (!claimed) return false;
  }
  if (!to.length || !env.RESEND_API_KEY) return !!kind;
  const mail = { ...alertMail(subject, html, DEFAULT_BRAND, o.text), from: ALERT_FROM, fromName: o.fromName || "OpenPolsia Monitor", textIsData: true };
  const sent = await Promise.all(to.map((a) => sendPlatformEmail(env.RESEND_API_KEY!, { ...mail, to: a }).catch(() => false)));
  if (!sent.every(Boolean)) console.error("monitor email failed", subject.slice(0, 80));
  return kind ? true : sent.some(Boolean);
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
