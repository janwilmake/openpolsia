// Is this founder's daily ideas routine on? From the recorded runs only
// (ideas_run: those that ended in sendIdeas, with an email or a skip), never
// from what an AI says or only read. A run the founder asked for in a chat
// (founderAsks) shows nothing about the routine, so it doesn't count.
// - never: no run; tried: ran on one day
// - on: ran on two or more days, the last within 48 hours, or until a
//   day after a pause a run chose (the next run is that morning)
// - stopped: they said no or stopped the emails, or it was on and ran no more
// Offered by their own AI (the server's instructions say how), as early as
// there is something to have ideas about: an answer has offer: true after a
// first version was deployed or went live, and in whoami from then on. Only
// while nothing shows that it was tried: never after any run (also one in
// the chat), a no or a stop. Three times at most: an offer may get lost
// while they build, so the second comes from the next day on, the last one
// a week later.
// No imports: the dashboard, whoami and the metrics use it.

const DAY = 86400_000;
export const ON_MS = 2 * DAY;
export const AFTER_PAUSE_MS = DAY;
export const OFFER_AGAIN_MS = DAY;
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
/** One email in this time (ideas.ts; news 2, sent without a run, holds up no ideas) */
export const EVERY_MS = 20 * 3600_000;

export async function ideasStatus(db: D1Database, userId: string, now = Date.now()): Promise<IdeasStatus> {
  const r = await db
    .prepare(
      `SELECT COUNT(*) AS days, MAX(at) AS last, (SELECT stopped_at FROM ideas_state WHERE user_id = ?1) AS stopped, (SELECT skip_until FROM ideas_state WHERE user_id = ?1) AS skip,
              (SELECT MAX(at) FROM ideas_email WHERE user_id = ?1 AND news <> 2) AS emailed FROM ideas_run WHERE user_id = ?1 AND asked = 0`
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

/** The last email that had ideas, with them (the dashboard's line opens them) */
export interface LastIdeas {
  /** When it went out, ISO */
  at: string;
  ideas: { title: string; code: string; app: string | null; lang: string; company: string }[];
}

/** The founder's last email with ideas (one with only the routines' news has
 *  none); null: none, or its companies are gone */
export async function lastIdeas(db: D1Database, userId: string): Promise<LastIdeas | null> {
  const { results } = await db
    .prepare(
      `SELECT e.at, i.title, i.code, i.app, i.lang, c.name AS company FROM ideas_email e JOIN idea i ON i.email_id = e.id JOIN "company" c ON c.id = i.company_id AND c.user_id = i.user_id
        WHERE e.id = (SELECT id FROM ideas_email WHERE user_id = ?1 AND news = 0 ORDER BY at DESC LIMIT 1) ORDER BY i.rowid`
    )
    .bind(userId)
    .all<{ at: string; title: string; code: string; app: string | null; lang: string; company: string }>();
  const rows = results ?? [];
  return rows.length ? { at: rows[0].at, ideas: rows.map((r) => ({ title: r.title, code: r.code, app: r.app, lang: r.lang, company: r.company })) } : null;
}

/** Ran once, and the second run is still to come */
export const justOn = (s: IdeasStatus): boolean => s.state === "tried" && s.fresh;

/** The status for an answer to the founder's AI; built: something of theirs
 *  is there to look at, so it may be time to offer. Of two calls at once one offers.
 *  (lang, skip_at: a run left them; the runs themselves are kept for half a year) */
export async function ideasForAnswer(db: D1Database, userId: string, built: boolean, now = Date.now(), waits?: () => Promise<boolean>): Promise<{ state: IdeasOn; lastRun?: string; offer?: true }> {
  const s = await ideasStatus(db, userId, now);
  const out = { state: s.state, ...(s.lastRun ? { lastRun: s.lastRun } : {}) };
  if (!built || s.state !== "never") return out;
  // (something that goes first: the first day's post, founder-step.ts firstPostWaits)
  if (waits && (await waits())) return out;
  const mine = await db
    .prepare(
      `INSERT INTO ideas_state (user_id, first_offered_at, offered_at) SELECT ?1, ?2, ?2 WHERE NOT EXISTS (SELECT 1 FROM ideas_run WHERE user_id = ?1)
       ON CONFLICT(user_id) DO UPDATE SET first_offered_at = COALESCE(first_offered_at, ?2), offered_at = ?2
       WHERE stopped_at IS NULL AND lang IS NULL AND skip_at IS NULL AND (offered_at IS NULL
          OR (offered_at = first_offered_at AND offered_at <= ?3 AND NOT EXISTS (SELECT 1 FROM ideas_taste t WHERE t.user_id = ?1))
          OR (offered_at <= ?4 AND julianday(offered_at) - julianday(first_offered_at) < 7)) RETURNING user_id`
    )
    .bind(userId, new Date(now).toISOString(), new Date(now - OFFER_AGAIN_MS).toISOString(), new Date(now - OFFER_EVERY_MS).toISOString())
    .first();
  return mine ? { ...out, offer: true } : out;
}

/** Has this founder deployed something, also only a preview, in a company of their own?
 *  (live -1: no website yet, git/repo-index.ts) */
export const somethingBuilt = async (db: D1Database, userId: string): Promise<boolean> =>
  !!(await db.prepare(`SELECT 1 AS x FROM company_app a JOIN "company" c ON c.id = a.company_id WHERE c.user_id = ? AND a.live >= 0 LIMIT 1`).bind(userId).first());

/** May this founder get the one email to see what it is like? Not once any
 *  went out, the routine is on, or they stopped, and only with something
 *  built: asked when it is planned and again when it is sent */
export async function mayTaste(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  const s = await ideasStatus(db, userId, now);
  if (s.state === "on" || s.state === "stopped") return false;
  return !(await db.prepare(`SELECT 1 AS x FROM ideas_email WHERE user_id = ? AND news = 0`).bind(userId).first()) && (await somethingBuilt(db, userId));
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
