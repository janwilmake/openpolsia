// How much other mail to ideas@ goes on to the admins (replies.ts): a flood
// is counted, for one line in the daily report (monitor.ts).
import { addDailyAmount, capDay, reserveDailyLimit } from "../caps";

/** A day (UTC) */
export const FORWARDS_PER_DAY = 50;
const LEFT = "ideas_mail_left";

/** Send this one on? No: it is counted. Not countable either: yes */
export const mayForward = async (db: D1Database): Promise<boolean> => (await reserveDailyLimit(db, "ideas_mail", FORWARDS_PER_DAY)) || (await addDailyAmount(db, LEFT, 1, capDay())) === null;

/** What was only counted yesterday */
export async function ideasMailLeft(db: D1Database, now = Date.now()): Promise<number> {
  return Number(await db.prepare(`SELECT n FROM daily_cap WHERE day = ? AND kind = '${LEFT}'`).bind(capDay(now - 86400_000)).first<number>("n")) || 0;
}
