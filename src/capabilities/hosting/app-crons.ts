// Scheduled jobs of worker apps, like Cloudflare Workers cron triggers.
//
//   apps/<app>/openpolsia.json   {"crons": [{"name": "newsletter", "schedule": "0 9 * * 1"}]}
//   index.js                     export default { async scheduled(event, env, ctx) { ... } }
//                                or, in class App: async scheduled(event) { ... }
//
// event = {name, scheduledTime (ms), cron}. Schedules are standard 5-field
// cron (minute hour day-of-month month day-of-week) in UTC, with numbers,
// names (JAN-DEC, SUN-SAT), *, lists, ranges and steps; day of week 0 or 7 is
// Sunday (Cloudflare's own cron triggers count 1 = Sunday; this is the
// classic Vixie cron). When both day fields are restricted, a day matches
// either (Vixie).
// Like Cloudflare, a cron can run every minute ("* * * * *"), and
// a company has at most CRON_LIMITS.perCompany (Cloudflare's paid limit per
// account; there is none per Worker). deployApp checks the list
// (parseCrons): unique names, at most that many, a scheduled handler in
// the code (hasScheduledHandler, a static check; the wrapper also answers
// clearly when there is none), and the company's total (deploy and
// syncCrons).
//
// Only the live (production) version is scheduled: CompanyApps.syncCrons
// keeps the app_cron table in step with it (promote, rollback, delete,
// turning off), and the company DO wakes for the earliest next_at through
// its one alarm, together with tasks (alarmWithCrons): a minute's tick
// touches only that company and only its due crons (app_cron by next_at),
// never a scan of all companies. The company DO only dispatches a due run:
// it records the run (app_cron_run, started) and hands it to the cron's
// runner (app-cron-runner.ts: a Durable Object per app, environment, cron
// and slot), which runs it from its own alarm and reports the result back.
// So a run may take CRON_LIMITS.timeoutMs (15 minutes, like Cloudflare's
// cron triggers) without holding up the company's other crons, posts or
// tasks. A run goes through the app's wrapper as an internal operation
// (SCHEDULED_OP in app-runtime.ts), inside the app's own sandbox or App
// "main" (a class App: its database), with its normal env, secrets, FILES
// and limits; the runner stops it at its deadline, waitUntil work
// included, on whatever runtime the app runs. Catch-up: a cron that is due runs once and its next time is
// computed from now, so missed runs never pile up. A run still going when
// the cron comes due again doesn't stop the next one (as on Cloudflare), up
// to CRON_LIMITS.overlap runs of one cron at once (counted from the run
// records, each in a slot of its own); past that a run is skipped (logged).
// A run whose runner restarted midway is reported failed by the runner's
// next alarm; one with no result long after its deadline (graceMs) counts
// as failed too. Runs are metered as the app's usage (requests and CPU for
// a stateless app, its object's for class App), at cost + 10% like all of
// it. Gating (an active trial or subscription, an active company) and the
// daily cap pause the crons (app_cron_state, CronPause): no alarm for them
// while paused. Preview crons never run on schedule: runAppCron runs one by
// hand (preview to test, production for a small fix); its answer waits
// CRON_LIMITS.answerMs at most, then says the run goes on.
//
// This file has no imports, so the tests can run it in Node.

export const CRON_LIMITS = {
  /** Live crons of a company, all apps together (Cloudflare Workers Paid:
   *  1,000 cron triggers per account; none per Worker); one app's list too */
  perCompany: 1000,
  /** Wall time of one run, its waitUntil work included (Cloudflare's cron
   *  triggers: 15 minutes); the runner stops it then (it aborts the call
   *  into the sandbox), and a database object is aborted (the runner's own alarm may also run 15 minutes, so
   *  it ends a run about 20 s before that to record the result:
   *  app-cron-runner.ts) */
  timeoutMs: 15 * 60_000,
  /** A run with no result this long after its deadline counts as failed
   *  (its runner is gone): its slot is free again. Longer than its runner
   *  may take after the deadline (app-cron-runner.ts CRON_RUNNER: a start
   *  up to 5 minutes late, the stop grace, the watchdog, 10 report tries
   *  30 s apart), so a run that went fine is never swept */
  graceMs: 15 * 60_000,
  /** runAppCron waits this long for the run's result, then answers that
   *  it goes on (listApps and appLogs show the result) */
  answerMs: 30_000,
  /** Runs of one cron (app, environment, name) going at once: a run still
   *  going when the next comes due doesn't stop it (as on Cloudflare);
   *  past this many the new one is skipped, so they never pile up */
  overlap: 3,
  /** Runs the company DO hands to their runners at once in one tick (the
   *  rest follow as these are handed over, within the same tick) */
  parallel: 50,
  /** Runs recorded per cron (the newest) */
  keepRuns: 20,
  /** A cron that keeps failing becomes the app's error (and its routine
   *  event) again at most this often */
  errorEveryMs: 3600_000,
  /** The alarm handler goes on looking at crons that come due while
   *  handovers (or the task part) still go, at most this long (then the
   *  next alarm takes over) */
  alarmMaxMs: 10 * 60_000,
  /** Runs per company per UTC day, scheduled and manual together: only a
   *  guard against a runaway (1,000 crons every minute are 1,440,000); the
   *  monthly budget and the wallet are the real limit */
  perDay: 1_500_000,
  /** A positive plan check is trusted this long (the company DO asks D1
   *  at most this often, not on every minute's tick) */
  allowedCacheMs: 5 * 60_000,
  /** The plan check failed (D1): the due runs wait this long and try again */
  retryMs: 5 * 60_000,
  /** Length of a cron name */
  nameChars: 40
} as const;

export interface CronSpec {
  name: string;
  schedule: string;
  /** A wrangler cron trigger: the text as wrangler.toml has it, which the
   *  handler's event.cron carries (code compares it, as on Cloudflare);
   *  `schedule` is the same time in classic cron (wranglerCrons) */
  cron?: string;
}

/** Cloudflare's day of week (1 = Sunday ... 7 = Saturday) as classic cron's
 *  (0 = Sunday): every number one lower; names, * and steps of * stay
 *  ("*\/2" is Sun, Tue, Thu, Sat in both). */
function cloudflareWeekdays(field: string): string {
  return field
    .split(",")
    .map((item) => {
      const m = item.match(/^(\d{1,2})(?:-(\d{1,2}))?(\/\d{1,2})?$/);
      if (!m) return item;
      const shift = (n: string) => String(Math.max(0, Number(n) - 1));
      return shift(m[1]) + (m[2] ? "-" + shift(m[2]) : "") + (m[3] || "");
    })
    .join(",");
}

/** [triggers] crons of a wrangler config (a list of schedules): the ones
 *  that run here as crons named cron-1, cron-2, ... (event.cron is the
 *  wrangler text), and a note for each that can't (a schedule this cron
 *  doesn't know, past CRON_LIMITS.perCompany). Never an error: the app
 *  deploys without it. */
export function wranglerCrons(raw: unknown, file: string): { crons: CronSpec[]; notes: string[] } {
  const crons: CronSpec[] = [];
  const notes: string[] = [];
  if (!Array.isArray(raw)) return { crons, notes: raw === undefined ? [] : [`${file}: [triggers] crons must be a list of schedules; none were set up.`] };
  for (const [i, x] of raw.entries()) {
    const text = typeof x === "string" ? x.trim().replace(/\s+/g, " ") : "";
    if (!text) {
      notes.push(`${file}: the cron trigger ${JSON.stringify(x)} isn't a schedule; left out.`);
      continue;
    }
    if (crons.length >= CRON_LIMITS.perCompany) {
      notes.push(`${file}: the cron "${text}" is left out: at most ${CRON_LIMITS.perCompany} crons per company.`);
      continue;
    }
    const parts = text.split(" ");
    const schedule = parts.length === 5 ? [...parts.slice(0, 4), cloudflareWeekdays(parts[4])].join(" ") : text;
    const one = parseCrons([{ name: `cron-${i + 1}`, schedule }], file);
    if ("error" in one) {
      notes.push(`${one.error.replace(/\.$/, "")}; this cron doesn't run here.`);
      continue;
    }
    crons.push({ ...one[0], cron: text });
  }
  return { crons, notes };
}

export const APP_CRON_SQL = `
  CREATE TABLE IF NOT EXISTS app_cron (
    app TEXT NOT NULL,
    name TEXT NOT NULL,
    schedule TEXT NOT NULL,
    next_at INTEGER NOT NULL,
    PRIMARY KEY (app, name)
  );
  CREATE INDEX IF NOT EXISTS app_cron_next ON app_cron (next_at);
  CREATE TABLE IF NOT EXISTS app_cron_run (
    id TEXT PRIMARY KEY,
    app TEXT NOT NULL,
    env TEXT NOT NULL,
    name TEXT NOT NULL,
    cron TEXT NOT NULL,
    scheduled_at INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    ok INTEGER,
    error TEXT,
    ms INTEGER,
    manual INTEGER NOT NULL DEFAULT 0,
    slot INTEGER
  );
  CREATE INDEX IF NOT EXISTS app_cron_run_by_app ON app_cron_run (app, started_at);
  CREATE INDEX IF NOT EXISTS app_cron_run_open ON app_cron_run (app, env, name) WHERE ok IS NULL;
  CREATE TABLE IF NOT EXISTS app_cron_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

/** Why the crons of a company don't run now (app_cron_state "pause"):
 *  "plan" (no active trial or subscription, or the company is inactive:
 *  until /wake, a promote or the plan seen paid again) or "limit" (the
 *  day's runs are used up: until the next UTC day). While paused no alarm
 *  is set for crons. */
export interface CronPause {
  reason: "plan" | "limit";
  /** UTC day it was set (YYYY-MM-DD) */
  day: string;
}

// ---------- Cron expressions ----------

export interface ParsedCron {
  minutes: number[];
  hours: number[];
  days: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
  /** The day-of-month / day-of-week field starts with "*" (Vixie: then a
   *  day must match both fields, else either) */
  daysStar: boolean;
  weekdaysStar: boolean;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *"
};
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const FIELDS = [
  { label: "minute", min: 0, max: 59, names: null },
  { label: "hour", min: 0, max: 23, names: null },
  { label: "day of month", min: 1, max: 31, names: null },
  { label: "month", min: 1, max: 12, names: MONTHS },
  { label: "day of week", min: 0, max: 7, names: WEEKDAYS }
] as const;
const EXAMPLE = `"0 9 * * 1" (Mondays at 09:00 UTC)`;

function fieldValue(raw: string, f: (typeof FIELDS)[number]): number | { error: string } {
  if (/^\d{1,2}$/.test(raw)) {
    const n = Number(raw);
    if (n < f.min || n > f.max) return { error: `${raw} is out of range for the ${f.label} (${f.min}-${f.max})` };
    return n;
  }
  const i = f.names ? f.names.indexOf(raw.toUpperCase() as never) : -1;
  if (i >= 0) return f.names === MONTHS ? i + 1 : i;
  return { error: `"${raw}" isn't a valid ${f.label}` };
}

function parseField(raw: string, f: (typeof FIELDS)[number]): Set<number> | { error: string } {
  const out = new Set<number>();
  for (const item of raw.split(",")) {
    if (!item) return { error: `the ${f.label} field has an empty item` };
    const m = item.match(/^([^/]+)(?:\/(\d{1,2}))?$/);
    if (!m) return { error: `"${item}" isn't a valid ${f.label}` };
    let lo: number, hi: number;
    if (m[1] === "*") {
      lo = f.min;
      hi = f.label === "day of week" ? 6 : f.max;
    } else {
      const range = m[1].split("-");
      if (range.length > 2) return { error: `"${item}" isn't a valid ${f.label}` };
      const a = fieldValue(range[0], f);
      if (typeof a !== "number") return a;
      lo = a;
      if (range.length === 2) {
        const b = fieldValue(range[1], f);
        if (typeof b !== "number") return b;
        hi = b;
        if (hi < lo) return { error: `the range ${m[1]} runs backwards (${f.label})` };
      } else hi = m[2] ? (f.label === "day of week" ? 6 : f.max) : lo;
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (step < 1) return { error: `a step of 0 in "${item}"` };
    for (let v = lo; v <= hi; v += step) out.add(f.label === "day of week" && v === 7 ? 0 : v);
  }
  return out;
}

/**
 * A 5-field cron expression (or @hourly, @daily, @weekly, @monthly,
 * @yearly), or why it isn't one. Unsupported extensions (L, W, #, ?, a
 * seconds field) are refused by name.
 */
export function parseCron(expr: unknown): ParsedCron | { error: string } {
  let s = String(expr ?? "").trim().replace(/\s+/g, " ");
  if (!s) return { error: `the schedule is empty; give 5 fields like ${EXAMPLE}` };
  if (s.startsWith("@")) {
    const m = MACROS[s.toLowerCase()];
    if (!m) return { error: `"${s}" isn't known; use 5 fields like ${EXAMPLE}, or @hourly, @daily, @weekly, @monthly` };
    s = m;
  }
  if (/[LW#?]/i.test(s.replace(/\b(JUL|WED|SAT|TUE|THU|FRI|SUN|MON|JAN|FEB|MAR|APR|MAY|JUN|AUG|SEP|OCT|NOV|DEC)\b/gi, ""))) {
    return { error: `"${s}" uses L, W, # or ?, which standard cron doesn't have; use numbers, names (MON, JAN), *, lists (1,3), ranges (1-5) and steps (*/15)` };
  }
  const parts = s.split(" ");
  if (parts.length !== 5) {
    return { error: `"${s}" has ${parts.length} field${parts.length === 1 ? "" : "s"}; a schedule has 5: minute hour day-of-month month day-of-week, like ${EXAMPLE}` };
  }
  const sets: Set<number>[] = [];
  for (let i = 0; i < 5; i++) {
    const r = parseField(parts[i], FIELDS[i]);
    if (!(r instanceof Set)) return { error: `"${s}": ${r.error}` };
    sets.push(r);
  }
  const sorted = (x: Set<number>) => [...x].sort((a, b) => a - b);
  return {
    minutes: sorted(sets[0]),
    hours: sorted(sets[1]),
    days: sets[2],
    months: sets[3],
    weekdays: sets[4],
    daysStar: parts[2].startsWith("*"),
    weekdaysStar: parts[4].startsWith("*")
  };
}

function dayMatches(c: ParsedCron, d: Date): boolean {
  const dom = c.days.has(d.getUTCDate());
  const dow = c.weekdays.has(d.getUTCDay());
  return c.daysStar || c.weekdaysStar ? dom && dow : dom || dow;
}

/** The first time the schedule fires strictly after `after` (ms, UTC,
 *  whole minutes), or null when it never does within 5 years (31 February). */
export function nextCronTime(c: ParsedCron, after: number): number | null {
  let t = Math.floor(after / 60_000) * 60_000 + 60_000;
  const limit = after + 5 * 366 * 86400_000;
  const minutes = new Set(c.minutes);
  const hours = new Set(c.hours);
  while (t <= limit) {
    const d = new Date(t);
    const y = d.getUTCFullYear(), mo = d.getUTCMonth(), day = d.getUTCDate(), h = d.getUTCHours();
    if (!c.months.has(mo + 1)) {
      t = Date.UTC(y, mo + 1, 1);
      continue;
    }
    if (!dayMatches(c, d)) {
      t = Date.UTC(y, mo, day + 1);
      continue;
    }
    if (!hours.has(h)) {
      t = Date.UTC(y, mo, day, h + 1);
      continue;
    }
    if (!minutes.has(d.getUTCMinutes())) {
      const m = c.minutes.find((x) => x > d.getUTCMinutes());
      t = m === undefined ? Date.UTC(y, mo, day, h + 1) : Date.UTC(y, mo, day, h, m);
      continue;
    }
    return t;
  }
  return null;
}

/** "crons" of openpolsia.json, checked: a list of {name, schedule}. */
export function parseCrons(raw: unknown, file = "openpolsia.json"): CronSpec[] | { error: string } {
  const example = `"crons": [{"name": "newsletter", "schedule": "0 9 * * 1"}]`;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return { error: `"crons" in ${file} must be a list, like ${example}.` };
  if (raw.length > CRON_LIMITS.perCompany) return { error: `${file} lists ${raw.length} crons; at most ${CRON_LIMITS.perCompany} per company.` };
  const out: CronSpec[] = [];
  const seen = new Set<string>();
  for (const x of raw) {
    if (!x || typeof x !== "object" || Array.isArray(x)) return { error: `Each cron in ${file} is an object with a name and a schedule, like ${example}.` };
    const extra = Object.keys(x).filter((k) => k !== "name" && k !== "schedule");
    if (extra.length) return { error: `A cron in ${file} has unknown keys (${extra.slice(0, 3).join(", ")}); only "name" and "schedule", like ${example}.` };
    const name = typeof (x as any).name === "string" ? (x as any).name.trim() : "";
    if (!new RegExp(`^[a-z0-9][a-z0-9-]{0,${CRON_LIMITS.nameChars - 1}}$`).test(name)) {
      return { error: `${file}: the cron name ${JSON.stringify((x as any).name ?? "")} isn't valid: lowercase letters, digits and -, at most ${CRON_LIMITS.nameChars} characters, like "newsletter".` };
    }
    if (seen.has(name)) return { error: `${file}: two crons are named "${name}"; each needs its own name.` };
    seen.add(name);
    if (typeof (x as any).schedule !== "string") return { error: `${file}: the cron "${name}" needs a schedule (a string), like "0 9 * * 1".` };
    const schedule = (x as any).schedule.trim().replace(/\s+/g, " ");
    const c = parseCron(schedule);
    if ("error" in c) return { error: `${file}: the cron "${name}": ${c.error}.` };
    if (nextCronTime(c, Date.now()) === null) return { error: `${file}: the cron "${name}" ("${schedule}") never runs (no such date).` };
    out.push({ name, schedule });
  }
  return out;
}

/** "crons" of a deployed version's openpolsia.json, read leniently at run
 *  time: every entry that is valid on its own is kept (the first
 *  CRON_LIMITS.perCompany, unique names), the rest is left out; never an error
 *  (deployApp is the strict check). */
export function lenientCrons(raw: unknown): CronSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: CronSpec[] = [];
  for (const x of raw) {
    if (out.length >= CRON_LIMITS.perCompany) break;
    // A wrangler cron stored with the version keeps its text (event.cron)
    const cron = x && typeof x === "object" && typeof (x as any).cron === "string" ? String((x as any).cron).slice(0, 100) : null;
    const one = parseCrons([cron ? { name: (x as any).name, schedule: (x as any).schedule } : x]);
    if ("error" in one || !one.length || out.some((c) => c.name === one[0].name)) continue;
    out.push(cron ? { ...one[0], cron } : one[0]);
  }
  return out;
}

/** The next run of a schedule after `after`, or null (bad or never). */
export function nextRunOf(schedule: string, after: number): number | null {
  const c = parseCron(schedule);
  return "error" in c ? null : nextCronTime(c, after);
}

/**
 * The code has a scheduled handler: a static check on the app's server
 * modules (deployApp), looking for `scheduled(`, `scheduled:` or
 * `scheduled =` (a method, a property or a field) or a shorthand
 * `{ fetch, scheduled }`. It can be fooled (a comment), so the wrapper also
 * answers a run without a handler with a clear error.
 */
export function hasScheduledHandler(files: { path: string; content: string }[]): boolean {
  return files.some((f) => /\.m?js$/i.test(f.path) && /\bscheduled\s*(\(|:|=[^=]|,|\})/.test(f.content));
}

// ---------- Run records ----------

export interface CronRunRow {
  id: string;
  app: string;
  env: "preview" | "production";
  name: string;
  cron: string;
  scheduled_at: number;
  started_at: number;
  finished_at: number | null;
  ok: number | null;
  error: string | null;
  ms: number | null;
  manual: number;
  /** Its runner's slot (0 .. CRON_LIMITS.overlap - 1) */
  slot: number | null;
}

/** A run as the AI and the dashboard see it (the error is app output: wrap
 *  or escape it). */
export function cronRunView(r: CronRunRow, now = Date.now()) {
  const stuck = r.ok === null && r.started_at < now - CRON_LIMITS.timeoutMs - CRON_LIMITS.graceMs;
  return {
    id: r.id,
    env: r.env,
    name: r.name,
    scheduledAt: new Date(Number(r.scheduled_at)).toISOString(),
    startedAt: new Date(Number(r.started_at)).toISOString(),
    finishedAt: r.finished_at === null ? null : new Date(Number(r.finished_at)).toISOString(),
    status: r.ok === null ? (stuck ? "unknown" : "running") : r.ok ? "ok" : "failed",
    ms: r.ms === null ? null : Number(r.ms),
    manual: !!r.manual,
    error: r.error
  };
}

// ---------- The company DO's alarm ----------

/** The alarm time to set so that `want` isn't missed, or null when the
 *  current alarm already comes first (an earlier alarm is never moved). */
export function earlierAlarm(current: number | null, want: number | null): number | null {
  if (want === null) return null;
  return current === null || current > want ? want : null;
}

/** What one look at the due crons came to: "retry" when the plan check
 *  failed (D1), so the due runs wait CRON_LIMITS.retryMs and try again. */
export type CronTick = "ok" | "retry";

export interface CronAlarmHost {
  /** Run the production crons that are due: resolves when they were
   *  handed to their runners, or (the object form) once they are claimed,
   *  `done` when they were handed over (a run itself is never awaited
   *  here). When the company may not run crons, they pause (nextCronAt is
   *  then null, or the next day for the daily limit). */
  runDueCrons(): Promise<CronTick | { tick: CronTick; done: Promise<unknown> }>;
  /** The time the alarm must wake for crons (ms), or null (none, or paused) */
  nextCronAt(): number | null;
  /** The task part of the alarm (sets its own next alarm) */
  runTasks(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
}

/**
 * The company DO's alarm with crons: due crons are handed to their runners
 * right away, beside the task part (the runs themselves go on in the
 * runners, never awaited here). While handovers still go (or the task part
 * does), crons that come due meanwhile are looked at on an in-memory timer
 * (the platform doesn't fire the alarm again while this handler runs), so a
 * cron every minute runs every minute, and a run still going doesn't stop
 * the next (as on Cloudflare; CRON_LIMITS.overlap and the company's
 * CRON_LIMITS.parallel keep them from piling up). That goes on for at most
 * CRON_LIMITS.alarmMaxMs. Afterwards the alarm is moved earlier
 * for the next cron if the task part set a later one (or none); after a
 * failed plan check, no earlier than CRON_LIMITS.retryMs from now. When the
 * task part throws, the cron runs are awaited and the error rethrown
 * without touching the alarm (the platform retries the alarm).
 */
export async function alarmWithCrons(h: CronAlarmHost, opts: { minTimerMs?: number; retryMs?: number; maxMs?: number } = {}): Promise<void> {
  const started = Date.now();
  const ticks = new Set<Promise<void>>();
  const runs = new Set<Promise<unknown>>();
  let retry = false;
  const track = <T>(set: Set<Promise<T>>, p: Promise<T>) => {
    set.add(p);
    p.finally(() => set.delete(p)).catch(() => {});
  };
  const tick = () => {
    const p = (async () => {
      let r: CronTick | { tick: CronTick; done: Promise<unknown> };
      try {
        r = await h.runDueCrons();
      } catch (e) {
        console.error("crons: run failed", String(e).slice(0, 200));
        r = "retry";
      }
      if ((typeof r === "string" ? r : r.tick) === "retry") retry = true;
      if (typeof r !== "string") track(runs, r.done.catch(() => {}));
    })();
    track(ticks, p);
    return p;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const arm = () => {
    if (stopped || retry || Date.now() - started > (opts.maxMs ?? CRON_LIMITS.alarmMaxMs)) return;
    let at: number | null = null;
    try {
      at = h.nextCronAt();
    } catch {}
    if (at === null) return;
    timer = setTimeout(() => {
      if (!stopped) tick().then(arm);
    }, Math.max(opts.minTimerMs ?? 1000, at - Date.now()));
  };
  tick().then(arm);
  let tasksDone = false;
  try {
    await h.runTasks();
    tasksDone = true;
  } finally {
    // The runs (and looks) still going; the timer may add more meanwhile
    while (ticks.size || runs.size) await Promise.all([...ticks, ...runs]);
    stopped = true;
    clearTimeout(timer);
    if (tasksDone) {
      try {
        let at = h.nextCronAt();
        if (retry && at !== null) at = Math.max(at, Date.now() + (opts.retryMs ?? CRON_LIMITS.retryMs));
        const want = earlierAlarm(await h.getAlarm(), at);
        if (want !== null) await h.setAlarm(want);
      } catch (e) {
        console.error("crons: alarm not set", String(e).slice(0, 200));
      }
    }
  }
}
