// The emails with someone's next step: personal help building their
// business, part of the product, each with its stop link (Jan, 18 Dec 2026).
// Sign-in no longer asks (16-18 Dec it showed "We email you your next
// step ... [ ] No thanks" and stored the choice, migration 0167); those rows
// stay and are honoured: a stored no means none of these emails. Changed on
// /account (account-routes.ts). In the export and gone with the account
// (account.ts). mayEmailSteps: still only a stored yes (the step emails,
// #689, decide their own audience).
export type MailStepsChoice = "yes" | "no";

/** The switch on /account and the line next to it (English: the page is) */
export const MAIL_STEPS_LABEL = "Emails with your next step";
export const MAIL_STEPS_HINT = "Personal help building your business, max once a week.";
/** ... as text, stored with a change there */
export const MAIL_STEPS_ACCOUNT_TEXT = `[${MAIL_STEPS_LABEL}] ${MAIL_STEPS_HINT}`;

/** Their choice now: null when never asked (or not since sign-in stopped asking) */
export async function mailStepsChoice(db: D1Database, userId: string): Promise<MailStepsChoice | null> {
  const r = await db.prepare(`SELECT choice FROM mail_steps WHERE user_id = ?`).bind(userId).first<{ choice: MailStepsChoice }>();
  return r?.choice ?? null;
}

/** Whether these emails may go to them: only a yes they gave */
export const mayEmailSteps = async (db: D1Database, userId: string): Promise<boolean> => (await mailStepsChoice(db, userId).catch(() => null)) === "yes";

/** A change on /account: the switch and the line next to it, as they saw it */
export async function setMailSteps(db: D1Database, userId: string, on: boolean, text: string, now = new Date()): Promise<void> {
  const at = now.toISOString();
  await db
    .prepare(
      `INSERT INTO mail_steps (user_id, choice, at, text, lang, via, asked_at) VALUES (?1, ?2, ?3, ?4, 'en', 'account', ?3)
       ON CONFLICT(user_id) DO UPDATE SET choice = ?2, at = ?3, text = ?4, lang = 'en', via = 'account'`
    )
    .bind(userId, on ? "yes" : "no", at, text.slice(0, 500))
    .run();
}
