// An account's code for plan mails (plan-mail.ts) and the language our emails
// to it are in (plan_mail_code, migration 0177): set when it opens the
// interview (first-run.ts) or the waiting list (waitlist.ts).
import type { Lang } from "./strings";

/** a-z and 2-9 without the look-alikes (i l o 0 1) */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 8;

const newCode = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
};

/** The account's code (made the first time), with the language it last
 *  opened the interview or the waiting list in (all our emails to it use
 *  that). null: not to be had now (the message goes
 *  without it; plan@ still works from their own address) */
export async function planCodeFor(db: D1Database, userId: string, lang: Lang): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const row = await db
        .prepare(`INSERT INTO plan_mail_code (user_id, code, lang, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id) DO UPDATE SET lang = excluded.lang RETURNING code`)
        .bind(userId, newCode(), lang, new Date().toISOString())
        .first<{ code: string }>();
      if (row?.code) return row.code;
    } catch (e) {
      // (a code someone has already: once more with another)
      if (!/UNIQUE/i.test(String(e))) {
        console.error("plan code not made", String(e).slice(0, 120));
        return null;
      }
    }
  }
  return null;
}
