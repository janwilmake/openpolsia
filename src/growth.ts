// The default weekly growth routine: "an employee that brings customers".
// It is a recurring task like the weekly founder update (company-do.ts):
// added once for new and existing companies, run only for trial and paid
// companies (free: skipped without an AI call), and the founder can edit,
// pause or delete it like any task. It runs a few hours before the weekly
// founder update, so the update can report what it tried and what came of
// it. Its memory is the document "Growth log" (one section per week).
//
// This file has no imports, so scripts/growth-test.ts can run it in Node.

export const GROWTH_ROUTINE = "growth";
export const GROWTH_TITLE = "Weekly growth";
export const GROWTH_LOG = "Growth log";
/** How long before the weekly founder update the growth routine runs */
export const GROWTH_LEAD_MS = 3 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** The first verdict, and the time between verdicts after it */
export const FIRST_VERDICT_DAY = 14;
export const VERDICT_EVERY_DAYS = 28;

export const GROWTH_DESCRIPTION = `Bring this company customers: you are the employee who finds them, not a website builder.
1. Look back. Read the document "${GROWTH_LOG}" (create it if missing, starting with "Started: <today>"). Last 7 days: getAnalytics (range 7d) for the website (app "site") and each live app for visitors, sources (?ref= tags show as sources), pages and form submissions; new sign-ups and enquiries with queryAppDb, from every app table that holds form submissions (signups, enquiries, contacts, leads, or any with an email column; signups.ref is the source); sales and revenue with stripeStatus. listCards shows which posts and emails the founder did. Write last week's results into the log.
2. Choose one or two small experiments with a concrete goal, e.g. "10 sign-ups from LinkedIn this week" or "home page sign-up rate from 2% to 4%". Favour what worked. Every link you hand out gets ?ref=<channel>.
3. Do yourself what you may: small copy or page fixes (deployApp, testApp; bigger changes need the founder first) and research (webSearch). What needs the founder becomes a card (check listCards first; at most 3 new): a post with the exact text (the founder posts it with the card's buttons: never say you posted), outreach emails as email_reply cards (personal, at most 20 a day, with the "no thanks" line), a price or offer change or anything big as a decision. Getting paid means a checkout on the site through OpenPolsia's payments (see Payments): if the site has nothing to buy, create one yourself (a payment link or Checkout; no approval unless it gives something away).
4. Add this week to the log: hypothesis, action, goal metric, result (later). End with two lines for the weekly update: "Tried X, result Y. N cards wait for you."
5. On day ${FIRST_VERDICT_DAY} and every 4 weeks after (see the run context), add a "Verdict": keep going, adjust or pivot, with the numbers and an honest reason. A pivot keeps the sign-up list and the subdomain.
Never invent numbers, reviews or claims; with no traffic, say so. This weekly task runs while the company has an active trial or subscription; the founder can change, pause or delete it.`;

/** The line a growth or weekly-update run gets with the website's address,
 *  so every link it hands out (posts, emails, the update) is the one
 *  visitors should use: the own domain once active (app-address.ts). */
export function routineSiteLine(siteUrl: string, ownDomain: boolean): string {
  return ownDomain
    ? `The website's address is ${siteUrl} (the company's own domain). Use it in every link you write or propose; the openpolsia.com address only redirects there.`
    : `The website's address is ${siteUrl}. Use it in every link you write or propose.`;
}

/** Routines that only run for trial and paid companies: for free
 *  companies the alarm moves them a week ahead, without an AI call. */
export function trialOrPaidOnly(routine: string | null | undefined): boolean {
  return routine === "weekly_update" || routine === GROWTH_ROUTINE;
}

/** The part of the DO's SqlStorage used here (also a Node shim in tests). */
export interface Sql {
  exec(query: string, ...bindings: any[]): Iterable<any> & { toArray(): any[] };
}

/** When the growth routine first runs: GROWTH_LEAD_MS before the weekly
 *  founder update (same weekday), at least a few minutes from now; without
 *  a weekly update to follow, after `fallbackMs`. */
export function growthFirstRunAt(sql: Sql, now: number, fallbackMs: number): number {
  const row = sql
    .exec("SELECT next_run_at FROM task WHERE routine = 'weekly_update' AND recurrence = 'weekly' AND next_run_at IS NOT NULL ORDER BY created_at ASC LIMIT 1")
    .toArray()[0] as { next_run_at: string } | undefined;
  const update = row ? Date.parse(row.next_run_at) : NaN;
  if (!Number.isFinite(update)) return now + fallbackMs;
  // An overdue update runs now, and next a week from now
  let at = Math.max(update, now) - GROWTH_LEAD_MS;
  // Too close or past: the same slot next week, so it still runs before an update
  while (at <= now + 5 * 60 * 1000) at += WEEK_MS;
  return at;
}

/** Add the weekly growth routine once (true when it was added). */
export function addGrowthRoutine(sql: Sql, now: number, fallbackMs: number): boolean {
  if (sql.exec("SELECT 1 FROM task WHERE routine = ? LIMIT 1", GROWTH_ROUTINE).toArray().length) return false;
  sql.exec(
    "INSERT INTO task (id, title, description, status, recurrence, next_run_at, routine, created_at) VALUES (?, ?, ?, 'todo', 'weekly', ?, ?, ?)",
    crypto.randomUUID(),
    GROWTH_TITLE,
    GROWTH_DESCRIPTION,
    new Date(growthFirstRunAt(sql, now, fallbackMs)).toISOString(),
    GROWTH_ROUTINE,
    new Date(now).toISOString()
  );
  return true;
}

/** The dated line added to a growth run's task text: today, the day since
 *  growth started (the first run for a trial or paid company), and whether
 *  the verdict is due (day 14, then every 4 weeks; a day's slack because
 *  weekly runs drift by minutes). */
export function growthRunContext(now: number, startedAt: number, lastVerdictAt: number | null): { text: string; verdictDue: boolean } {
  const day = Math.max(0, Math.floor((now - startedAt) / DAY_MS));
  const verdictDue = day >= FIRST_VERDICT_DAY - 1 && (lastVerdictAt === null || now - lastVerdictAt >= (VERDICT_EVERY_DAYS - 1) * DAY_MS);
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const verdict = verdictDue
    ? "A verdict is due in this run (step 5)."
    : lastVerdictAt === null
      ? `No verdict this run: the first is due on day ${FIRST_VERDICT_DAY}.`
      : `No verdict this run: the last one was on ${iso(lastVerdictAt)}, the next is due 4 weeks after it.`;
  return { text: `Run context: today is ${iso(now)} (UTC). Growth started on ${iso(startedAt)}; this is day ${day}. ${verdict}`, verdictDue };
}
