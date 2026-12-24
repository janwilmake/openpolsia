// OpenPolsia's own mail (sign-in links, notices to founders, alerts to the
// owner) through Cloudflare Email Sending, with Resend as the fallback: a
// company's bounces at Resend then can't stop it.
//
// Off until wrangler.json has the binding (env.prod); that is the switch:
//   "send_email": [{ "name": "PLATFORM_MAIL", "allowed_sender_addresses":
//     ["noreply@openpolsia.com", "noreply@firmkit.ai", "monitor@openpolsia.com"] }]
// First each sender's domain is onboarded: Cloudflare dashboard, Compute >
// Email Service > Email Sending. It adds cf-bounce.<domain> (MX and SPF) and
// cf-bounce._domainkey.<domain> (DKIM), and leaves what is there alone.
// "Drop suppressed recipients" stays off there: on, Cloudflare says yes to a
// mail it doesn't send, and Resend is never asked.
//
// Not through here: mail of companies and their apps (Cloudflare's Email
// Sending is for transactional mail, and their bounces are theirs), notices
// to every founder (notices.ts), mail with an unsubscribe link, a person's
// mail to another (PlatformEmail.sentFor: an invite, a handover).

import { env as workerEnv } from "cloudflare:workers";
import { dbOf } from "./db-read-only";
import { sha256Hex } from "./encode";

export interface PlatformMail {
  from: { email: string; name: string };
  to: string | string[];
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
}

/** Cloudflare has this long to answer, then Resend sends it (twice, when
 *  Cloudflare did take it: better than never) */
export const CLOUDFLARE_MAIL = { timeoutMs: 10_000 };

interface Bindings {
  PLATFORM_MAIL?: { send(mail: PlatformMail): Promise<{ messageId: string }> };
  DB?: D1Database;
}

/** Cloudflare has no idempotency keys (Resend keeps them 24 hours): a key
 *  that went out is kept in daily_cap, as a hash, for a few days. */
const keyRow = async (key: string) => `platform_mail:${await sha256Hex(key)}`;

async function wentOut(db: D1Database | undefined, key: string): Promise<boolean> {
  const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
  return !!(await db?.prepare(`SELECT 1 FROM daily_cap WHERE kind = ? AND day >= ?`).bind(await keyRow(key), yesterday).first());
}

/** Send through Cloudflare when the binding is there, else (or when it
 *  refuses, for any reason) as before through `resend`. True when one of
 *  them took it. The same key is sent once. */
export async function sendPlatformMail(mail: PlatformMail, key: string | undefined, resend: () => Promise<boolean>): Promise<boolean> {
  const { PLATFORM_MAIL: cloudflare } = workerEnv as unknown as Bindings;
  const DB = dbOf(workerEnv as unknown as Bindings);
  if (!cloudflare) return resend();
  try {
    if (key && (await wentOut(DB, key))) return true;
  } catch (e) {
    // Not known whether it went out: Resend knows its own keys
    console.log("platform email: key not checked", String(e).slice(0, 120));
    return resend();
  }
  let sent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("no answer in time")), CLOUDFLARE_MAIL.timeoutMs)));
    await Promise.race([cloudflare.send(mail), late]);
    sent = true;
  } catch (e) {
    console.log("platform email: Cloudflare refused, sent with Resend", String((e as { code?: string })?.code || e).slice(0, 120));
  } finally {
    clearTimeout(timer);
  }
  sent ||= await resend();
  if (sent && key) {
    await DB?.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, 1) ON CONFLICT(day, kind) DO NOTHING`)
      .bind(new Date().toISOString().slice(0, 10), await keyRow(key))
      .run()
      .catch((e) => console.log("platform email: key not kept", String(e).slice(0, 120)));
  }
  return sent;
}
