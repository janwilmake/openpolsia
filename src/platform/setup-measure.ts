// Measuring the setup plan (Firmkit company files: plans/setup-plan.md
// "Measure"; migration 0209, setup_item): for each company and item it ever
// had in its plan, when it came in (its place, who chose it), when our data
// first said it was done, when it left before that, and the company's
// visitors, sign-ups and live payments (how many, and the amounts per currency) in the 14 days before it was done and
// the 14 after. Read only by /admin/setup: nothing in MCP answers.
//
// Written by
// - savePlan (setup-plan.ts), after the plan is saved: what came in (done
//   already or not, from D1 as the job reads it), what left before it was
//   done, what came back, the default's items the AI kept (theirs now)
//   (recordPlan). Not for eval companies. Never makes savePlan fail;
// - once a day (measureSetup, the hourly cron at 06 UTC), for the companies
//   used in the last 30 days (not evals, not agent trials): the same for a
//   plan savePlan never saw (the type's default: source "default"; one
//   moved in by moveToCompany or saved before 0209), done_at the first day
//   our data says done, and the 14 days before and after once they are over
//   (around: company_traffic_day keeps about a month, so they are kept).
//   The facts are D1's only (readSetupFacts without the object): privacy,
//   installable (mobile-app), newsletter and the apps' errors (fix) never
//   get done_at here.
//
// An item already done when it came in has was_open 0 (one the job saw
// first: done when it looked): counted as done, not in the days to done nor
// the before and after. A fact source that failed writes nothing for those
// companies that day (strict): a failure isn't "not done".
//
// The rows go with the company for good (companies.ts, in the batch that
// deletes its row; an eval company's too, admin.ts; none are written for one),
// are in the account export, and don't move with moveToCompany: the before
// and after are the old company's visitors and payments, and its analytics
// history stays with it too. The new company's come from its own plan.
import { measuringOn } from "./measure-terms";
import { readPlans, readSetupFacts, itemState, isSetupItem, SETUP_ITEM_IDS, type CompanyPlan, type PlanItem, type SetupFacts, type SetupItemId } from "./setup-plan";
import { notEvalCompany, notEvalUser } from "./evals";
import { trafficKeptFrom } from "../capabilities/analytics/analytics";
import type { ContextSource } from "./company-context";
import type { Env } from "./types";

const DAY = 86400_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** The days before and after done_at that are counted */
export const AROUND_DAYS = 14;
/** The daily job: companies used in these days, at most so many a run (the most recently used) */
const JOB_DAYS = 30;
const JOB_MAX = 1000;
/** ... and rows whose 14 days after are counted, at most, a run */
const AROUND_MAX = 500;
const CHUNK = 100;

export type MeasureSource = "founder" | "teammate" | "routine" | "default";
const SOURCES: readonly string[] = ["founder", "teammate", "routine"];

/** A query on setup_item before migration 0209 is applied */
export const measureMissing = (e: unknown): boolean => /no such table:? (\w+\.)?setup_item\b/i.test(String((e as Error)?.message ?? e));

interface Row {
  company_id: string;
  item: string;
  source: string;
  done_at: string | null;
  removed_at: string | null;
  was_open: number;
}

/** What one pass changed */
export interface Changed {
  planned: number;
  /** Left the plan before done (the default's ones too: replaced) */
  removed: number;
  /** The default's items the AI's plan kept: the AI's now */
  adopted: number;
  back: number;
  done: number;
  opened: number;
}
const noChange = (): Changed => ({ planned: 0, removed: 0, adopted: 0, back: 0, done: 0, opened: 0 });

/** The writes that bring one company's rows in line with its plan; none for
 *  a row that wouldn't change. With facts: also done and open (without:
 *  savePlan when they couldn't be read, only what came in, left and came
 *  back). A new row only while the company is there (its delete may be
 *  under way: companies.ts deletes the rows with the company's). */
function writesFor(db: D1Database, companyId: string, plan: CompanyPlan, rows: readonly Row[], o: { source: MeasureSource; now: number; facts?: SetupFacts }, n: Changed): D1PreparedStatement[] {
  const now = iso(o.now);
  const out: D1PreparedStatement[] = [];
  const mine = new Map(rows.filter((r) => r.company_id === companyId).map((r) => [r.item, r]));
  const inPlan = new Set<string>(plan.items.map((p) => p.item));
  // (with the plan's item: socials is done by its channels, as the founder sees it)
  const isDone = (p: PlanItem) => !!o.facts && itemState(p.item, o.facts, p).state === "done";
  // (an AI plan savePlan didn't see: when it was written, not after now)
  const plannedAt = o.source !== "default" && plan.at && plan.at < now ? plan.at : now;
  plan.items.forEach((p, i) => {
    const r = mine.get(p.item);
    const done = isDone(p);
    if (!r) {
      n.planned++;
      if (done) n.done++;
      out.push(
        db
          .prepare(
            `INSERT INTO setup_item (company_id, item, planned_at, position, source, done_at, was_open) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?1) ON CONFLICT (company_id, item) DO NOTHING`
          )
          .bind(companyId, p.item, plannedAt, i + 1, o.source, done ? now : null, o.facts && !done ? 1 : 0)
      );
      return;
    }
    if (r.removed_at) {
      n.back++;
      out.push(db.prepare(`UPDATE setup_item SET removed_at = NULL WHERE company_id = ? AND item = ? AND removed_at IS NOT NULL`).bind(companyId, p.item));
    }
    // The AI's plan kept one of the default's: the AI chose it now (its first time stays)
    if (r.source === "default" && o.source !== "default") {
      n.adopted++;
      out.push(db.prepare(`UPDATE setup_item SET source = ? WHERE company_id = ? AND item = ? AND source = 'default'`).bind(o.source, companyId, p.item));
    }
    if (!o.facts || r.done_at) return;
    if (done) {
      n.done++;
      out.push(db.prepare(`UPDATE setup_item SET done_at = ? WHERE company_id = ? AND item = ? AND done_at IS NULL`).bind(now, companyId, p.item));
    } else if (!Number(r.was_open)) {
      n.opened++;
      out.push(db.prepare(`UPDATE setup_item SET was_open = 1 WHERE company_id = ? AND item = ? AND was_open = 0 AND done_at IS NULL`).bind(companyId, p.item));
    }
  });
  // Left the plan before it was done (one of the default's: replaced, /admin/setup tells them apart by source)
  for (const r of mine.values())
    if (!inPlan.has(r.item) && !r.done_at && !r.removed_at) {
      n.removed++;
      out.push(db.prepare(`UPDATE setup_item SET removed_at = ? WHERE company_id = ? AND item = ? AND done_at IS NULL AND removed_at IS NULL`).bind(now, companyId, r.item));
    }
  return out;
}

const rowsOf = (db: D1Database, ids: readonly string[]) =>
  db
    .prepare(`SELECT company_id, item, source, done_at, removed_at, was_open FROM setup_item WHERE company_id IN (SELECT value FROM json_each(?1))`)
    .bind(JSON.stringify(ids))
    .all<Row>()
    .then((r) => r.results ?? []);

/** Who chose a plan's items, as recorded */
const sourceOfPlan = (plan: CompanyPlan, saved?: ContextSource): MeasureSource =>
  plan.by === "default" ? "default" : saved && SOURCES.includes(saved) ? (saved as MeasureSource) : plan.source && SOURCES.includes(plan.source) ? (plan.source as MeasureSource) : "founder";

/** After savePlan: the company's plan as it is now (its own, or the default
 *  again) recorded, with what our data says is done now (D1 only, as the
 *  job: an item planned and done the same day is done after it was
 *  planned). Not for an eval company. Never throws: before migration 0209
 *  it does nothing, anything else is logged; facts that can't be read: the
 *  plan alone. */
export async function recordPlan(db: D1Database, companyId: string, source: ContextSource, now = Date.now()): Promise<void> {
  // (nothing before the privacy version that names it: measure-terms.ts)
  if (!measuringOn(now)) return;
  try {
    const co = await db.prepare(`SELECT id, user_id FROM "company" WHERE id = ? AND ${notEvalCompany("id")}`).bind(companyId).first<{ id: string; user_id: string }>();
    if (!co) return;
    const [plans, rows, facts] = await Promise.all([
      readPlans(db, [companyId]),
      rowsOf(db, [companyId]),
      readSetupFacts({ DB: db }, [co], { strict: true }).catch((e) => (console.error("setup plan facts not read", String((e as Error)?.message || e).slice(0, 120)), null))
    ]);
    const plan = plans.get(companyId);
    if (!plan) return;
    const writes = writesFor(db, companyId, plan, rows, { source: sourceOfPlan(plan, source), now, facts: facts?.get(companyId) }, noChange());
    if (writes.length) await db.batch(writes);
  } catch (e) {
    if (!measureMissing(e)) console.error("setup plan not measured", String((e as Error)?.message || e).slice(0, 120));
  }
}

export interface MeasureRun extends Changed {
  companies: number;
  /** Chunks left for tomorrow: a fact source failed (a failure isn't "not done") */
  skipped: number;
  /** Rows whose 14 days after are now counted */
  counted: number;
  /** More companies were used lately than one run takes */
  capped: boolean;
}

/** The daily job (see the top). null: migration 0209 isn't applied, or measuring hasn't started (measure-terms.ts) */
export async function measureSetup(env: Pick<Env, "DB">, o: { now?: number; limit?: number } = {}): Promise<MeasureRun | null> {
  const db = env.DB;
  const now = o.now ?? Date.now();
  const limit = o.limit ?? JOB_MAX;
  // (nothing before the privacy version that names it: measure-terms.ts)
  if (!measuringOn(now)) return null;
  try {
    await db.prepare(`SELECT 1 FROM setup_item LIMIT 1`).all();
  } catch (e) {
    if (measureMissing(e)) return null;
    throw e;
  }
  const { results } = await db
    .prepare(
      `SELECT c.id, c.user_id FROM "company" c WHERE COALESCE(c.last_used_at, c.created_at) >= ?1 AND ${notEvalCompany("c.id")} AND ${notEvalUser("c.user_id")}
       ORDER BY COALESCE(c.last_used_at, c.created_at) DESC LIMIT ?2`
    )
    .bind(iso(now - JOB_DAYS * DAY), limit)
    .all<{ id: string; user_id: string }>();
  const cos = results ?? [];
  const n = noChange();
  let skipped = 0;
  for (let i = 0; i < cos.length; i += CHUNK) {
    const part = cos.slice(i, i + CHUNK);
    const ids = part.map((c) => c.id);
    // (D1 only: the objects' privacy, installable, newsletter and errors aren't asked)
    const facts = await readSetupFacts({ DB: db }, part, { strict: true }).catch((e) => (console.error("setup measure facts not read", String((e as Error)?.message || e).slice(0, 120)), null));
    if (!facts) {
      skipped++;
      continue;
    }
    const [plans, rows] = await Promise.all([readPlans(db, ids), rowsOf(db, ids)]);
    const writes = part.flatMap((c) => {
      const plan = plans.get(c.id);
      const f = facts.get(c.id);
      return plan && f ? writesFor(db, c.id, plan, rows, { source: sourceOfPlan(plan), now, facts: f }, n) : [];
    });
    if (writes.length) await db.batch(writes);
  }
  return { companies: cos.length, skipped, ...n, counted: await countAround(db, now), capped: cos.length >= limit };
}

// ---------- The 14 days before and after ----------

export interface Window {
  visitors: number;
  /** Forms sent (company_traffic_day signups: every form post) */
  signups: number;
  /** Live payments (captured), and what they brought less refunds and lost disputes, per currency (minor units) */
  payments: number;
  paid: Record<string, number>;
}
export interface Around {
  before: Window;
  after: Window;
  /** The days before reached past what company_traffic_day still kept: not counted */
  cut?: true;
}
const noWindow = (): Window => ({ visitors: 0, signups: 0, payments: 0, paid: {} });

/** Items done (after they were planned) at least 15 days ago, not counted
 *  yet: their before and after kept (around) */
async function countAround(db: D1Database, now: number): Promise<number> {
  const due = `WITH due AS (SELECT company_id, item, done_at FROM setup_item WHERE around IS NULL AND was_open = 1 AND done_at IS NOT NULL AND done_at <= ?1 ORDER BY done_at, company_id, item LIMIT ${AROUND_MAX})`;
  // (a day more: the last day after is in company_traffic_day by then)
  const bind = iso(now - (AROUND_DAYS + 1) * DAY);
  const [list, traffic, pay] = await Promise.all([
    db.prepare(`${due} SELECT company_id, item, done_at FROM due`).bind(bind).all<{ company_id: string; item: string; done_at: string }>(),
    db
      .prepare(
        `${due} SELECT d.company_id, d.item,
           SUM(CASE WHEN t.day < substr(d.done_at, 1, 10) THEN t.visitors ELSE 0 END) AS vb, SUM(CASE WHEN t.day >= substr(d.done_at, 1, 10) THEN t.visitors ELSE 0 END) AS va,
           SUM(CASE WHEN t.day < substr(d.done_at, 1, 10) THEN t.signups ELSE 0 END) AS sb, SUM(CASE WHEN t.day >= substr(d.done_at, 1, 10) THEN t.signups ELSE 0 END) AS sa
         FROM due d JOIN company_traffic_day t ON t.company_id = d.company_id AND t.day >= date(d.done_at, '-${AROUND_DAYS} days') AND t.day < date(d.done_at, '+${AROUND_DAYS} days')
         GROUP BY 1, 2`
      )
      .bind(bind)
      .all<{ company_id: string; item: string; vb: number; va: number; sb: number; sa: number }>(),
    db
      .prepare(
        `${due} SELECT d.company_id, d.item, s.created_at < d.done_at AS before, lower(s.currency) AS currency, SUM(s.captured > 0) AS n, SUM(s.captured - s.refunded - s.disputed_lost) AS amount
         FROM due d JOIN stripe_charge s ON s.company_id = d.company_id AND s.mode = 'live'
           AND s.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', d.done_at, '-${AROUND_DAYS} days') AND s.created_at < strftime('%Y-%m-%dT%H:%M:%fZ', d.done_at, '+${AROUND_DAYS} days')
         GROUP BY 1, 2, 3, 4`
      )
      .bind(bind)
      .all<{ company_id: string; item: string; before: number; currency: string; n: number; amount: number }>()
  ]);
  const rows = list.results ?? [];
  if (!rows.length) return 0;
  const key = (c: string, i: string) => `${c}\n${i}`;
  const t = new Map((traffic.results ?? []).map((r) => [key(r.company_id, r.item), r]));
  const kept = trafficKeptFrom(now).slice(0, 10);
  const writes = rows.map((r) => {
    const a: Around = { before: noWindow(), after: noWindow() };
    const tr = t.get(key(r.company_id, r.item));
    if (tr) Object.assign(a.before, { visitors: Number(tr.vb) || 0, signups: Number(tr.sb) || 0 }), Object.assign(a.after, { visitors: Number(tr.va) || 0, signups: Number(tr.sa) || 0 });
    for (const p of pay.results ?? [])
      if (p.company_id === r.company_id && p.item === r.item) {
        const w = Number(p.before) ? a.before : a.after;
        w.payments += Number(p.n) || 0;
        if (Number(p.amount)) w.paid[p.currency] = (w.paid[p.currency] ?? 0) + Number(p.amount);
      }
    if (iso(Date.parse(r.done_at) - AROUND_DAYS * DAY).slice(0, 10) < kept) a.cut = true;
    return db.prepare(`UPDATE setup_item SET around = ? WHERE company_id = ? AND item = ? AND around IS NULL`).bind(JSON.stringify(a), r.company_id, r.item);
  });
  await db.batch(writes);
  return writes.length;
}

// ---------- The admin table (/admin/setup) ----------

export interface ItemMeasure {
  /** In a plan ever, by the AI (founder, teammate, routine) and by the default */
  planned: number;
  byAi: number;
  byDefault: number;
  /** Left the plan before it was done: dropped (the AI's), or replaced
   *  (the default's, when the AI wrote a plan or the type changed) */
  removed: number;
  replaced: number;
  /** Done, and of those done already when they came in */
  done: number;
  doneAlready: number;
  /** Median days from planned to done (the ones open when planned); null: none */
  medianDays: number | null;
  /** Done at least 15 days ago with their before and after counted */
  counted: number;
  /** Medians per company of the 14 days */
  visitors: { before: number; after: number } | null;
  signups: { before: number; after: number } | null;
  /** Sums over the companies: live payments and what they brought, per currency */
  payments: { before: number; after: number };
  paid: { before: Record<string, number>; after: Record<string, number> };
}
export interface MeasureReport {
  /** Migration 0209 applied */
  on: boolean;
  items: Record<SetupItemId, ItemMeasure>;
  /** The first item recorded (ISO), null: none yet */
  since: string | null;
}

export const median = (xs: readonly number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const addTo = (to: Record<string, number>, from: Record<string, number>) => {
  for (const [c, v] of Object.entries(from)) if (typeof v === "number") to[c] = (to[c] ?? 0) + v;
};

/** Per item of the menu, over every company's rows (not evals, not agent
 *  trials, not ours: leaveOut emails) */
export async function measureReport(db: D1Database, o: { leaveOut?: string[] } = {}): Promise<MeasureReport> {
  const items = Object.fromEntries(
    SETUP_ITEM_IDS.map((k) => [k, { planned: 0, byAi: 0, byDefault: 0, removed: 0, replaced: 0, done: 0, doneAlready: 0, medianDays: null, counted: 0, visitors: null, signups: null, payments: { before: 0, after: 0 }, paid: { before: {}, after: {} } }])
  ) as unknown as Record<SetupItemId, ItemMeasure>;
  type R = { item: string; planned_at: string; source: string; done_at: string | null; removed_at: string | null; was_open: number; around: string | null };
  let rows: R[];
  try {
    rows =
      (
        await db
          .prepare(
            `SELECT s.item, s.planned_at, s.source, s.done_at, s.removed_at, s.was_open, s.around FROM setup_item s JOIN "company" c ON c.id = s.company_id JOIN "user" u ON u.id = c.user_id
             WHERE ${notEvalCompany("s.company_id")} AND ${notEvalUser("c.user_id")} AND lower(COALESCE(u.email, '')) NOT IN (SELECT value FROM json_each(?1))`
          )
          .bind(JSON.stringify((o.leaveOut ?? []).map((e) => e.toLowerCase())))
          .all<R>()
      ).results ?? [];
  } catch (e) {
    if (measureMissing(e)) return { on: false, items, since: null };
    throw e;
  }
  const days: Record<string, number[]> = {};
  const win: Record<string, { vb: number[]; va: number[]; sb: number[]; sa: number[] }> = {};
  let since: string | null = null;
  for (const r of rows) {
    if (!isSetupItem(r.item)) continue;
    const m = items[r.item];
    if (!since || r.planned_at < since) since = r.planned_at;
    m.planned++;
    if (r.source === "default") m.byDefault++;
    else m.byAi++;
    if (r.removed_at && !r.done_at) {
      if (r.source === "default") m.replaced++;
      else m.removed++;
    }
    if (!r.done_at) continue;
    m.done++;
    if (!Number(r.was_open)) {
      m.doneAlready++;
      continue;
    }
    (days[r.item] ??= []).push((Date.parse(r.done_at) - Date.parse(r.planned_at)) / DAY);
    let a: Around | null = null;
    try {
      a = r.around ? JSON.parse(r.around) : null;
    } catch {}
    if (!a?.before || !a.after || a.cut) continue;
    m.counted++;
    const w = (win[r.item] ??= { vb: [], va: [], sb: [], sa: [] });
    w.vb.push(Number(a.before.visitors) || 0);
    w.va.push(Number(a.after.visitors) || 0);
    w.sb.push(Number(a.before.signups) || 0);
    w.sa.push(Number(a.after.signups) || 0);
    m.payments.before += Number(a.before.payments) || 0;
    m.payments.after += Number(a.after.payments) || 0;
    addTo(m.paid.before, a.before.paid ?? {});
    addTo(m.paid.after, a.after.paid ?? {});
  }
  for (const k of SETUP_ITEM_IDS) {
    const d = median(days[k] ?? []);
    items[k].medianDays = d === null ? null : Math.round(d * 10) / 10;
    const w = win[k];
    if (w) {
      items[k].visitors = { before: median(w.vb)!, after: median(w.va)! };
      items[k].signups = { before: median(w.sb)!, after: median(w.sa)! };
    }
  }
  return { on: true, items, since };
}

/** The delete of the company's rows, for the batch that deletes the company
 *  row (companies.ts deleteCompanyEverything: nothing comes back between
 *  them, a new row needs the company there); before migration 0209 none */
export async function forgetSetupItemsWith(db: D1Database, companyId: string): Promise<D1PreparedStatement[]> {
  try {
    await db.prepare(`SELECT 1 FROM setup_item WHERE company_id = ? LIMIT 1`).bind(companyId).all();
  } catch (e) {
    if (measureMissing(e)) return [];
    throw e;
  }
  return [db.prepare(`DELETE FROM setup_item WHERE company_id = ?`).bind(companyId)];
}

/** The company's rows, for good (the eval companies' deletes, admin.ts) */
export async function forgetSetupItems(db: D1Database, companyId: string): Promise<void> {
  try {
    await db.prepare(`DELETE FROM setup_item WHERE company_id = ?`).bind(companyId).run();
  } catch (e) {
    if (!measureMissing(e)) throw e;
  }
}
