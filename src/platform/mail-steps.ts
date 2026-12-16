// The emails after sign-up: "We email you your next step, sometimes with a
// short story about Firmkit. At most one a week. [ ] No thanks" (approved by
// Jan, 16 Dec 2026; the EU Court's C-654/23 and the Telecommunicatiewet
// 11.7: a clear choice at sign-up, free, the box the no, unticked).
// Shown small next to the terms line wherever someone signs in with
// sign-in-choices.ts (the window on the home page and the door pages,
// /sign-in, its step in "Get started"); the box goes with Google, Microsoft
// and the emailed link alike (sign-in.ts, auth.ts signInPageAuth); the
// emailed link's own page shows the line again for a new address, and only
// what is posted there counts.
// Stored only when that sign-in makes the account (choice, time, the text
// and language they saw: migration 0167); someone signing in again changes
// nothing. Changed on /account (account-routes.ts). In the export and gone
// with the account (account.ts). No row: never asked (an invite's page, the
// admin's, an account from before), so none of these emails: mayEmailSteps.
import { MAIL_LINE, MAIL_NO, mailLineText } from "./pages/sign-in-choices";
import { isLang, type Lang } from "./strings";

export type MailStepsChoice = "yes" | "no";

/** What someone chose under the line, with what they saw */
export interface MailStepsSeen {
  choice: MailStepsChoice;
  lang: Lang;
  text: string;
}

/** The switch on /account and the line next to it (English: the page is) */
export const MAIL_STEPS_LABEL = "Emails with your next step";
export const mailStepsHint = (brand: string): string => `At most one a week, sometimes with a short story about ${brand}.`;
/** ... as text, stored with a change there */
export const mailStepsAccountText = (brand: string): string => `[${MAIL_STEPS_LABEL}] ${mailStepsHint(brand)}`;

/** The choice in a sign-in form, when its page showed the line; else null */
export function mailStepsOf(form: URLSearchParams | null | undefined, brand: string): MailStepsSeen | null {
  const lang = form?.get(MAIL_LINE);
  if (!isLang(lang)) return null;
  return { choice: form!.get(MAIL_NO) === "1" ? "no" : "yes", lang, text: mailLineText(lang, brand) };
}

/** In an emailed sign-in link: only a no (mail=no), which ticks the box on
 *  the link's own page. Never a yes: anyone can ask for a link to any
 *  address, so the yes is given on that page, by whoever opens it */
export function mailStepsParams(seen: MailStepsSeen | null): string {
  return seen?.choice === "no" ? "&mail=no" : "";
}
/** A choice from the OAuth state (auth.ts), checked again */
export function mailStepsFromLink(mail: string | null | undefined, lang: string | null | undefined, brand: string): MailStepsSeen | null {
  if ((mail !== "yes" && mail !== "no") || !isLang(lang)) return null;
  return { choice: mail, lang, text: mailLineText(lang, brand) };
}

/** At sign-up: once per account, never over a choice already there */
export async function recordMailStepsAtSignUp(db: D1Database, userId: string, seen: MailStepsSeen, now = new Date()): Promise<void> {
  const at = now.toISOString();
  await db
    .prepare(`INSERT INTO mail_steps (user_id, choice, at, text, lang, via, asked_at) VALUES (?, ?, ?, ?, ?, 'sign-up', ?) ON CONFLICT(user_id) DO NOTHING`)
    .bind(userId, seen.choice, at, seen.text.slice(0, 500), seen.lang, at)
    .run();
}

/** Their choice now: null when never asked */
export async function mailStepsChoice(db: D1Database, userId: string): Promise<MailStepsChoice | null> {
  const r = await db.prepare(`SELECT choice FROM mail_steps WHERE user_id = ?`).bind(userId).first<{ choice: MailStepsChoice }>();
  return r?.choice ?? null;
}

/** Whether these emails may go to them: only a yes they gave */
export const mayEmailSteps = async (db: D1Database, userId: string): Promise<boolean> => (await mailStepsChoice(db, userId).catch(() => null)) === "yes";

/** A change on /account: the switch and the line next to it, as they saw
 *  it. On again: emails that ended (step-mail.ts) go on */
export async function setMailSteps(db: D1Database, userId: string, on: boolean, text: string, now = new Date()): Promise<void> {
  const at = now.toISOString();
  await db
    .prepare(
      `INSERT INTO mail_steps (user_id, choice, at, text, lang, via, asked_at) VALUES (?1, ?2, ?3, ?4, 'en', 'account', ?3)
       ON CONFLICT(user_id) DO UPDATE SET choice = ?2, at = ?3, text = ?4, lang = 'en', via = 'account',
         ended = CASE ?2 WHEN 'yes' THEN NULL ELSE ended END, idle = CASE ?2 WHEN 'yes' THEN 0 ELSE idle END`
    )
    .bind(userId, on ? "yes" : "no", at, text.slice(0, 500))
    .run();
}
