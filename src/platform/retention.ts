// Retention, for the owner (/admin/metrics, GET /admin/api/retention, the
// daily report). The north star: weekly active founders (WAF), the founders
// who made at least one DOING call over MCP in a 7-day window: a call that
// changed something (deploy, write, send, card, domain, payments, posts...)
// and went through (ok). Reads (whoami, list*, read*, overview, status) and
// failed calls count as "only read".
//
// Who counts: real founders. Not the owner (ADMIN_EMAILS), eval users nor
// agent-trial placeholder users (evals.ts notEvalUser).
//
// Data: mcp_call (kept 30 days, mcp.ts) through mcp_grant to "user". So the
// history outlives the call log, the daily cron rolls the complete days of
// the last LIVE_DAYS + 1 days up into founder_activity_day (migration 0067),
// one row per founder and UTC day; POST /admin/api/retention/backfill does
// the same at once. Writing a day again replaces its rows: safe to repeat.
// Reports read the last LIVE_DAYS days from mcp_call itself, older days
// from the rollup.
//
// Weeks start on Monday (UTC). Cohorts: founders by the week of their first
// doing call, and how many of them made one in week +1, +2 and +4 (complete
// weeks only). Only founders who first connected after the data starts are
// in a cohort, so someone active before it doesn't look new.
import { notEvalUser } from "./evals";
import { adminEmails } from "./types";
import { weekOf } from "./source-funnel";
import { clientOf } from "./trial-funnel";
import { TOOL_META } from "../mcp/mcp-tool-meta";

const DAY = 86400_000;
/** Days read from mcp_call itself (it keeps 30; these are always complete) */
export const LIVE_DAYS = 28;

/** Calls logged as tools that aren't in tools/list: an upload or a link the
 *  founder opened (mcp-upload.ts, social-connect.ts, mcp-secret.ts) and the
 *  views' tools (mcp-apps.ts); saveFile while it is off (mcp-file-transfer.ts) */
const EXTRA_DOING = ["saveFile", "decideCard", "stripeRule", "postRule", "upload", "socialConnect", "secretLink", "routineLink"];
/** Not read-only, but changes nothing about a company (screenshotPage:
 *  only with saveAs, mostly it looks) */
export const NOT_DOING = new Set(["switchCompany", "screenshotPage"]);

/** The tools that count as doing: every tool not marked readOnlyHint
 *  (mcp-tool-meta.ts), and the extra calls above. */
export const DOING_TOOLS: string[] = [
  ...new Set([...Object.entries(TOOL_META).filter(([n, m]) => !m.annotations.readOnlyHint && !NOT_DOING.has(n)).map(([n]) => n), ...EXTRA_DOING])
]
  .filter((n) => /^[A-Za-z]+$/.test(n))
  .sort();

export const isDoingTool = (tool: string) => DOING_TOOLS.includes(tool);

/** SQL: true when the call in `m` was a doing call that went through. */
const doingSql = (m: string) => `(${m}.ok = 1 AND ${m}.tool IN (${DOING_TOOLS.map((t) => `'${t}'`).join(", ")}))`;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => day(Date.parse(d + "T00:00:00Z") + n * DAY);
const short = (list: string, max: number) => (list || "").split(",").filter(Boolean).slice(0, max).join(",").slice(0, 400);

export interface ActivityRow {
  day: string;
  user_id: string;
  email: string | null;
  doing_calls: number;
  read_calls: number;
  /** comma-separated */
  tools: string;
  companies: string;
}

/** Per founder and day, from mcp_call: days in [fromDay, toDay). */
async function callRows(db: D1Database, fromDay: string, toDay: string): Promise<ActivityRow[]> {
  const doing = doingSql("m");
  const r = await db
    .prepare(
      `SELECT substr(m.at, 1, 10) AS day, g.user_id, u.email,
              SUM(CASE WHEN ${doing} THEN 1 ELSE 0 END) AS doing_calls,
              SUM(CASE WHEN ${doing} THEN 0 ELSE 1 END) AS read_calls,
              group_concat(DISTINCT CASE WHEN ${doing} THEN m.tool END) AS tools,
              group_concat(DISTINCT NULLIF(m.company_id, '')) AS companies
         FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id JOIN "user" u ON u.id = g.user_id
        WHERE m.at >= ?1 AND m.at < ?2 AND ${notEvalUser("g.user_id")}
        GROUP BY day, g.user_id`
    )
    .bind(fromDay, toDay)
    .all<ActivityRow>();
  return (r.results ?? []).map((x) => ({
    ...x,
    doing_calls: Number(x.doing_calls) || 0,
    read_calls: Number(x.read_calls) || 0,
    tools: short(x.tools ?? "", 30),
    companies: short(x.companies ?? "", 20)
  }));
}

/** The daily cron and the backfill: the complete days of the last `days`
 *  (at most LIVE_DAYS + 1, what the call log still holds whole) into
 *  founder_activity_day. A day written again is replaced. */
export async function rollupFounderActivity(db: D1Database, opts: { now?: number; days?: number } = {}): Promise<{ from: string; to: string; rows: number }> {
  const now = opts.now ?? Date.now();
  const days = Math.min(Math.max(Math.floor(opts.days ?? LIVE_DAYS + 1), 1), LIVE_DAYS + 1);
  const to = day(now);
  const from = addDays(to, -days);
  const rows = await callRows(db, from, to);
  const put = db.prepare(
    `INSERT INTO founder_activity_day (day, user_id, doing_calls, read_calls, tools, companies) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(day, user_id) DO UPDATE SET doing_calls = excluded.doing_calls, read_calls = excluded.read_calls, tools = excluded.tools, companies = excluded.companies`
  );
  for (let i = 0; i < rows.length; i += 50) {
    await db.batch(rows.slice(i, i + 50).map((r) => put.bind(r.day, r.user_id, r.doing_calls, r.read_calls, r.tools, r.companies)));
  }
  return { from, to: addDays(to, -1), rows: rows.length };
}

/** Founder days in [fromDay, now]: the last LIVE_DAYS from mcp_call, older
 *  ones from the rollup (none when migration 0067 isn't applied). The
 *  owner is left out. */
async function activity(db: D1Database, fromDay: string, now: number, owner: string[]): Promise<{ rows: ActivityRow[]; rollup: boolean }> {
  const liveFrom = addDays(day(now), -(LIVE_DAYS - 1));
  const live = await callRows(db, fromDay > liveFrom ? fromDay : liveFrom, addDays(day(now), 1));
  let older: ActivityRow[] = [];
  let rollup = true;
  if (fromDay < liveFrom) {
    try {
      older =
        (
          await db
            .prepare(
              `SELECT a.day, a.user_id, u.email, a.doing_calls, a.read_calls, a.tools, a.companies
                 FROM founder_activity_day a LEFT JOIN "user" u ON u.id = a.user_id
                WHERE a.day >= ? AND a.day < ?`
            )
            .bind(fromDay, liveFrom)
            .all<ActivityRow>()
        ).results ?? [];
    } catch {
      rollup = false;
    }
  }
  const isOwner = (r: ActivityRow) => !!r.email && owner.includes(r.email.toLowerCase());
  return { rows: [...older, ...live].filter((r) => !isOwner(r)), rollup };
}

/** "•••@domain": the address without its local part. */
export function maskEmail(email: string | null): string {
  const at = (email || "").lastIndexOf("@");
  return at < 0 ? "•••" : "•••" + (email as string).slice(at);
}

export interface WeekRow {
  /** Monday */
  week: string;
  /** Founders with a doing call */
  doing: number;
  /** Founders with calls, none of them doing */
  readOnly: number;
  doingCalls: number;
  /** This week, not over yet */
  partial: boolean;
}

export interface CohortRow {
  /** The week of the founders' first doing call */
  week: string;
  founders: number;
  /** Of them, with a doing call in week +1, +2, +4 (null: not over yet) */
  w1: number | null;
  w2: number | null;
  w4: number | null;
}

export interface ActiveFounder {
  userId: string;
  /** Masked: the domain only */
  email: string;
  companies: string[];
  doingCalls: number;
  lastTool: string;
  lastAt: string;
  client: string;
}

export interface RetentionReport {
  now: string;
  /** The first day with data (rollup or call log), null without any */
  dataSince: string | null;
  /** false: migration 0067 isn't applied (older weeks are empty) */
  rollup: boolean;
  /** Rolling: the last 7 days (today included) and the 7 before */
  waf: { last7: number; prior7: number; readOnly7: number };
  /** Newest first: this week and the `weeks` before */
  weeks: WeekRow[];
  /** Newest first */
  cohorts: CohortRow[];
  /** Founders with a doing call in the last 7 days, most calls first */
  active: ActiveFounder[];
  /** Companies on a paid plan now (covered, not on trial), and on trial */
  paid: { companies: number; onTrial: number } | null;
}

/** WAF, the weeks, the cohorts and this week's founders. */
export async function retentionReport(
  env: { DB: D1Database; ADMIN_EMAILS?: string },
  opts: { now?: number; weeks?: number; cohortWeeks?: number; activeLimit?: number } = {}
): Promise<RetentionReport> {
  const db = env.DB;
  const now = opts.now ?? Date.now();
  const owner = adminEmails(env);
  const today = day(now);
  const thisWeek = weekOf(new Date(now).toISOString());
  const nWeeks = Math.min(Math.max(opts.weeks ?? 12, 1), 52);
  const nCohorts = Math.min(Math.max(opts.cohortWeeks ?? 8, 1), 52);
  const from = addDays(thisWeek, -7 * Math.max(nWeeks, nCohorts));
  const { rows, rollup } = await activity(db, from < addDays(today, -13) ? from : addDays(today, -13), now, owner);

  // Per week and founder
  const byWeek = new Map<string, Map<string, { doing: number; read: number }>>();
  for (const r of rows) {
    const w = weekOf(r.day);
    const m = byWeek.get(w) ?? new Map();
    const u = m.get(r.user_id) ?? { doing: 0, read: 0 };
    u.doing += r.doing_calls;
    u.read += r.read_calls;
    m.set(r.user_id, u);
    byWeek.set(w, m);
  }
  const weeks: WeekRow[] = [];
  for (let i = 0; i <= nWeeks; i++) {
    const week = addDays(thisWeek, -7 * i);
    const m = [...(byWeek.get(week)?.values() ?? [])];
    weeks.push({ week, doing: m.filter((u) => u.doing > 0).length, readOnly: m.filter((u) => u.doing === 0).length, doingCalls: m.reduce((a, u) => a + u.doing, 0), partial: i === 0 });
  }

  // Rolling 7 days
  const window = (fromDay: string, toDay: string) => {
    const m = new Map<string, number>();
    for (const r of rows) if (r.day >= fromDay && r.day <= toDay) m.set(r.user_id, (m.get(r.user_id) ?? 0) + r.doing_calls);
    return m;
  };
  const last = window(addDays(today, -6), today);
  const prior = window(addDays(today, -13), addDays(today, -7));
  const waf = { last7: [...last.values()].filter((n) => n > 0).length, prior7: [...prior.values()].filter((n) => n > 0).length, readOnly7: [...last.values()].filter((n) => n === 0).length };

  // Cohorts: the first doing day over all the data, the first connection
  const first = new Map<string, string>();
  const firsts: { user_id: string; day: string }[] = rows.filter((r) => r.doing_calls > 0);
  const starts: string[] = [];
  if (rollup) {
    try {
      const old = await db
        .prepare(`SELECT a.user_id, u.email, MIN(a.day) AS day FROM founder_activity_day a LEFT JOIN "user" u ON u.id = a.user_id WHERE a.doing_calls > 0 GROUP BY a.user_id`)
        .all<{ user_id: string; email: string | null; day: string }>();
      firsts.push(...(old.results ?? []).filter((r) => !(r.email && owner.includes(r.email.toLowerCase()))));
      const d = (await db.prepare(`SELECT MIN(day) AS d FROM founder_activity_day`).first<{ d: string | null }>())?.d;
      if (d) starts.push(d);
    } catch {}
  }
  for (const r of firsts) if (!first.has(r.user_id) || r.day < (first.get(r.user_id) as string)) first.set(r.user_id, r.day);
  const oldestCall = (await db.prepare(`SELECT MIN(at) AS d FROM mcp_call`).first<{ d: string | null }>())?.d;
  if (oldestCall) starts.push(oldestCall.slice(0, 10));
  const dataSince = starts.length ? starts.sort()[0] : null;
  const grants = await db.prepare(`SELECT user_id, MIN(created_at) AS at FROM mcp_grant GROUP BY user_id`).all<{ user_id: string; at: string }>();
  const connected = new Map((grants.results ?? []).map((g) => [g.user_id, String(g.at).slice(0, 10)]));
  const doingIn = (u: string, w: string) => (byWeek.get(w)?.get(u)?.doing ?? 0) > 0;
  const cohorts: CohortRow[] = [];
  for (let i = 0; i < nCohorts; i++) {
    const week = addDays(thisWeek, -7 * i);
    const members = [...first.entries()].filter(([u, d]) => weekOf(d) === week && dataSince !== null && (connected.get(u) ?? "") >= dataSince).map(([u]) => u);
    const after = (k: number) => (addDays(week, 7 * k) < thisWeek ? members.filter((u) => doingIn(u, addDays(week, 7 * k))).length : null);
    cohorts.push({ week, founders: members.length, w1: after(1), w2: after(2), w4: after(4) });
  }

  // This week's founders: their last doing call, client and companies
  const recent = rows.filter((r) => r.day >= addDays(today, -6) && r.doing_calls > 0);
  const per = new Map<string, { email: string | null; doing: number; companies: Set<string> }>();
  for (const r of recent) {
    const p = per.get(r.user_id) ?? { email: r.email, doing: 0, companies: new Set<string>() };
    p.doing += r.doing_calls;
    for (const c of r.companies.split(",").filter(Boolean)) p.companies.add(c);
    per.set(r.user_id, p);
  }
  const lastCalls = await db
    .prepare(
      `SELECT g.user_id, m.tool, MAX(m.at) AS at, m.client_name, g.client_id
         FROM mcp_call m JOIN mcp_grant g ON g.id = m.grant_id
        WHERE m.at >= ? AND ${doingSql("m")}
        GROUP BY g.user_id`
    )
    .bind(addDays(today, -6))
    .all<{ user_id: string; tool: string; at: string; client_name: string | null; client_id: string }>();
  const lastOf = new Map((lastCalls.results ?? []).map((c) => [c.user_id, c]));
  const ids = [...new Set([...per.values()].flatMap((p) => [...p.companies]))];
  const names = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    const r = await db.prepare(`SELECT id, name FROM "company" WHERE id IN (${part.map(() => "?").join(", ")})`).bind(...part).all<{ id: string; name: string }>();
    for (const c of r.results ?? []) names.set(c.id, c.name);
  }
  const active: ActiveFounder[] = [...per.entries()]
    .map(([userId, p]) => {
      const l = lastOf.get(userId);
      return {
        userId,
        email: maskEmail(p.email),
        companies: [...p.companies].map((c) => names.get(c) ?? c),
        doingCalls: p.doing,
        lastTool: l?.tool ?? "",
        lastAt: l?.at ?? "",
        client: l ? clientOf({ client_id: l.client_id, client_name: l.client_name }) : ""
      };
    })
    .sort((a, b) => b.doingCalls - a.doingCalls || (a.lastAt < b.lastAt ? 1 : -1))
    .slice(0, opts.activeLimit ?? 50);

  return { now: new Date(now).toISOString(), dataSince, rollup, waf, weeks, cohorts, active, paid: await paidCompanies(db, owner, now).catch(() => null) };
}

/** The founders WAF counts now: a doing call in the last 7 days (today
 *  included), as waf.last7. For the countries (founder-country.ts). */
export async function weeklyActiveFounderIds(env: { DB: D1Database; ADMIN_EMAILS?: string }, now = Date.now()): Promise<string[]> {
  const { rows } = await activity(env.DB, addDays(day(now), -6), now, adminEmails(env));
  const doing = new Map<string, number>();
  for (const r of rows) doing.set(r.user_id, (doing.get(r.user_id) ?? 0) + r.doing_calls);
  return [...doing].filter(([, n]) => n > 0).map(([u]) => u);
}

/** Each company a paid plan covers now (active, the owner's plan active),
 *  its founder, and whether the plan is still on trial. Not the owner's nor
 *  evals'. */
export async function paidCompanyRows(db: D1Database, owner: string[], now: number): Promise<{ userId: string; onTrial: boolean }[]> {
  const r = await db
    .prepare(
      `SELECT c.user_id, u.email, b.trial_ends_at
         FROM "company" c JOIN user_billing b ON b.user_id = c.user_id JOIN "user" u ON u.id = c.user_id
        WHERE c.active = 1 AND b.subscription_status = 'active' AND ${notEvalUser("c.user_id")}`
    )
    .all<{ user_id: string; email: string; trial_ends_at: string | null }>();
  const at = new Date(now).toISOString();
  return (r.results ?? [])
    .filter((x) => !owner.includes((x.email || "").toLowerCase()))
    .map((x) => ({ userId: x.user_id, onTrial: !!x.trial_ends_at && x.trial_ends_at > at }));
}

/** Companies a paid plan covers now (out of its trial), and those on trial. */
async function paidCompanies(db: D1Database, owner: string[], now: number): Promise<{ companies: number; onTrial: number }> {
  const rows = await paidCompanyRows(db, owner, now);
  const trial = rows.filter((x) => x.onTrial).length;
  return { companies: rows.length - trial, onTrial: trial };
}
