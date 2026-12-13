// Is this founder's daily ideas routine on? From the recorded runs only
// (ideas_run: those that ended in sendIdeas, with an email or a skip), never
// from what an AI says or only read. A run the founder asked for in a chat
// (founderAsks) shows nothing about the routine, so it doesn't count.
// - never: no run; tried: ran on one day
// - on: ran on two or more days, the last within 48 hours, or until a
//   day after a pause a run chose (the next run is that morning)
// - stopped: they said no or stopped the emails, or it was on and ran no more
// Offered by their own AI (the server's instructions say how): an answer has
// offer: true after something went live and in whoami once something is live,
// at most once a week, never after a no or a stop.
// No imports: the dashboard, whoami and the metrics use it.

const DAY = 86400_000;
export const ON_MS = 2 * DAY;
export const AFTER_PAUSE_MS = DAY;
export const OFFER_EVERY_MS = 7 * DAY;

export type IdeasOn = "never" | "tried" | "on" | "stopped";
export interface IdeasStatus {
  state: IdeasOn;
  /** The last run by itself, ISO */
  lastRun: string | null;
  /** No email before this, ISO: a pause a run chose, or 20 hours after the last one */
  nextFrom: string | null;
  /** The last run within 48 hours, or no more than a day after a pause */
  fresh: boolean;
}
/** One email in this time (ideas.ts) */
export const EVERY_MS = 20 * 3600_000;

export async function ideasStatus(db: D1Database, userId: string, now = Date.now()): Promise<IdeasStatus> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS days, MAX(at) AS last, (SELECT stopped_at FROM ideas_state WHERE user_id = ?1) AS stopped, (SELECT skip_until FROM ideas_state WHERE user_id = ?1) AS skip,
              (SELECT MAX(at) FROM ideas_email WHERE user_id = ?1) AS emailed FROM ideas_run WHERE user_id = ?1 AND asked = 0`
    )
    .bind(userId)
    .first<{ days: number; last: string | null; stopped: string | null; skip: string | null; emailed: string | null }>();
  const days = Number(r?.days) || 0;
  const lastRun = r?.last ?? null;
  const at = new Date(now).toISOString();
  const fresh = (!!lastRun && now - Date.parse(lastRun) < ON_MS) || (!!r?.skip && r.skip > new Date(now - AFTER_PAUSE_MS).toISOString());
  const next = [r?.skip ?? "", r?.emailed ? new Date(Date.parse(r.emailed) + EVERY_MS).toISOString() : ""].sort()[1];
  return { state: r?.stopped ? "stopped" : !days ? "never" : days === 1 ? "tried" : fresh ? "on" : "stopped", lastRun, nextFrom: next > at ? next : null, fresh };
}

/** Ran once, and the second run is still to come */
export const justOn = (s: IdeasStatus): boolean => s.state === "tried" && s.fresh;

/** The status for an answer to the founder's AI; live: something of theirs
 *  is live, so it may be time to offer. Of two calls at once one offers. */
export async function ideasForAnswer(db: D1Database, userId: string, live: boolean, now = Date.now()): Promise<{ state: IdeasOn; lastRun?: string; offer?: true }> {
  const s = await ideasStatus(db, userId, now);
  const out = { state: s.state, ...(s.lastRun ? { lastRun: s.lastRun } : {}) };
  if (!live || (s.state !== "never" && s.state !== "tried") || justOn(s)) return out;
  const at = new Date(now).toISOString();
  const mine = await db
    .prepare(
      `INSERT INTO ideas_state (user_id, first_offered_at, offered_at) VALUES (?1, ?2, ?2)
       ON CONFLICT(user_id) DO UPDATE SET first_offered_at = COALESCE(first_offered_at, ?2), offered_at = ?2
       WHERE stopped_at IS NULL AND (offered_at IS NULL OR offered_at <= ?3) RETURNING user_id`
    )
    .bind(userId, at, new Date(now - OFFER_EVERY_MS).toISOString())
    .first();
  return mine ? { ...out, offer: true } : out;
}

/** Has this founder something live, in a company of their own? */
export const somethingLive = async (db: D1Database, userId: string): Promise<boolean> =>
  !!(await db.prepare(`SELECT 1 AS x FROM company_app a JOIN "company" c ON c.id = a.company_id WHERE c.user_id = ? AND a.live = 1 LIMIT 1`).bind(userId).first());

/** May this founder get the one email to see what it is like? Not once any
 *  went out, the routine is on, or they stopped, and only with something
 *  live: asked when it is planned and again when it is sent */
export async function mayTaste(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  const s = await ideasStatus(db, userId, now);
  if (s.state === "on" || s.state === "stopped") return false;
  return !(await db.prepare(`SELECT 1 AS x FROM ideas_email WHERE user_id = ?`).bind(userId).first()) && (await somethingLive(db, userId));
}

/** What the clock in a time zone shows, as if it were UTC */
const clock = (ms: number, timeZone: string | null): number => (timeZone ? Date.parse(new Date(ms).toLocaleString("sv-SE", { timeZone }).replace(" ", "T") + "Z") : ms);

/** How many days from today the next morning run that may send an email is:
 *  08:07 where they are (the setup-routines skill) */
export function daysToEmail(nextFrom: string | null, timeZone: string | null, now: number): number {
  const from = clock(Math.max(now, Date.parse(nextFrom || "") || 0), timeZone);
  const run = Math.floor(from / DAY) * DAY + 8 * 3600_000 + 7 * 60_000;
  return Math.floor((run < from ? run + DAY : run) / DAY) - Math.floor(clock(now, timeZone) / DAY);
}

/** Tomorrow 09:00 in the founder's time zone, else 08:00 UTC */
export function nextMorning(timeZone: string | null, now: number): number {
  const tomorrow = Math.floor(now / DAY) * DAY + DAY;
  if (!timeZone) return tomorrow + 8 * 3600_000;
  const there = (ms: number) => clock(ms, timeZone);
  const wanted = Math.floor(there(now) / DAY) * DAY + DAY + 9 * 3600_000;
  let at = wanted;
  // Twice: the offset on that morning, also when the clocks change that night
  for (let k = 0; k < 2; k++) at += wanted - there(at);
  return at;
}
