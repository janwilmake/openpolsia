// The company's usage per UTC day to D1 (company_usage_day, migration
// 0195), for the billing chart's App usage parts (payments/daily-costs.ts).
// Behind late() (late-part.ts): what every server starts doesn't need it;
// the company DO asks for it after each usage mirror (apps.ts
// mirrorUsageNow), in the background.
import { CompanyUsage, DAYS_KEEP_MS, RECONCILED_METRICS, dayOf, monthOf, monthStart, usageCost, type UsageAmounts } from "./usage";

/**
 * A month per UTC day as the budget counts it (CompanyUsage.costOf,
 * status): our count of each day (usage_day, with what waits in memory),
 * and, when the month as a whole counts Cloudflare's numbers (`enforce`
 * and cloudOf higher than ours), its numbers in place of ours for the days
 * it has complete, also a day we counted nothing on. USD at list prices
 * (usageCost), so the days add up to the month's cost before the mark-up:
 * markupOf works on the month above the included amount, not on a day.
 * Storage is integrated up to `now` first. Days that cost nothing are left
 * out.
 */
export function dayCosts(usage: CompanyUsage, month: string, enforce = false, now = Date.now()): { day: string; usd: number; byMetric: Record<string, number> }[] {
  usage.integrate(now);
  usage.ensure();
  const range = [`${month}-01`, `${month}-99`];
  const days = new Set(([...usage.sql.exec("SELECT day FROM usage_day WHERE day >= ? AND day < ?", ...range)] as { day: string }[]).map((r) => r.day));
  // What waits in memory (reports, storage of the last hour): today's and yesterday's at most
  for (const d of [dayOf(now), dayOf(now - 86400_000)]) if (d >= range[0] && d < range[1]) days.add(d);
  let cloud: Map<string, Record<string, number>> | null = null;
  if (enforce) {
    const total: UsageAmounts = {};
    for (const r of usage.rows(month)) total[r.metric] = (total[r.metric] || 0) + Number(r.amount);
    const c = usage.cloudOf(month, total);
    if (c && usageCost(c.amounts).total > usageCost(total).total) {
      cloud = new Map();
      for (const r of [...usage.sql.exec("SELECT day, metric, amount FROM usage_cloud WHERE day >= ? AND day < ?", ...range)] as { day: string; metric: string; amount: number }[]) {
        const d = cloud.get(r.day) || {};
        d[r.metric] = Number(r.amount) || 0;
        cloud.set(r.day, d);
      }
      // A day Cloudflare has and we counted nothing on: cloudOf counts it, so a bar too
      for (const d of cloud.keys()) days.add(d);
    }
  }
  const out: { day: string; usd: number; byMetric: Record<string, number> }[] = [];
  for (const { day, m } of usage.days([...days].sort())) {
    const c = cloud?.get(day);
    if (c) for (const k of RECONCILED_METRICS) m[k] = c[k] || 0;
    const cost = usageCost(m);
    if (cost.total > 0) out.push({ day, usd: cost.total, byMetric: cost.byMetric });
  }
  return out;
}

/** Rounded for D1 and for the change check (a nano-dollar) */
const nano = (n: number) => Math.round(n * 1e9) / 1e9;

/** What mirrorDays last wrote: day -> cost (USD), in the company DO */
function daysMirrored(usage: CompanyUsage): Record<string, number> {
  usage.ensure();
  const row = [...usage.sql.exec("SELECT v FROM usage_setting WHERE k = 'days_mirrored'")][0] as { v: string } | undefined;
  try {
    const v = JSON.parse(row?.v || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * The company's days to D1 (company_usage_day: the cost of each UTC day as
 * the budget counts it, dayCosts, and its items, USD per metric, at list
 * prices before the mark-up): this month, and the last one in the first two
 * days of a month (as mirrorUsage). One row per day, only the days whose
 * cost changed since the last time (usually today alone), in batches of 50;
 * a day of those months written before that costs nothing now is deleted.
 * A batch that fails throws: nothing is noted, all of it again next time.
 */
export async function mirrorDays(db: D1Database, companyId: string, usage: CompanyUsage, enforce = false, now = Date.now()): Promise<number> {
  const months = [monthOf(now)];
  if (now - monthStart(now) < 2 * 86400_000) months.push(monthOf(monthStart(now) - 1));
  const had = daysMirrored(usage);
  const keep: Record<string, number> = {};
  const at = new Date(now).toISOString();
  const stmts: D1PreparedStatement[] = [];
  for (const month of months) {
    for (const d of dayCosts(usage, month, enforce, now)) {
      const cost = nano(d.usd);
      keep[d.day] = cost;
      if (had[d.day] === cost) continue;
      const items: Record<string, number> = {};
      for (const [k, v] of Object.entries(d.byMetric)) if (nano(v) > 0) items[k] = nano(v);
      stmts.push(
        db
          .prepare(
            `INSERT INTO company_usage_day (company_id, day, cost_usd, items, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(company_id, day) DO UPDATE SET cost_usd = excluded.cost_usd, items = excluded.items, updated_at = excluded.updated_at`
          )
          .bind(companyId, d.day, cost, JSON.stringify(items), at)
      );
    }
  }
  for (const day of Object.keys(had)) {
    if (day in keep || !months.includes(day.slice(0, 7))) continue;
    stmts.push(db.prepare("DELETE FROM company_usage_day WHERE company_id = ? AND day = ?").bind(companyId, day));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  usage.sql.exec("INSERT INTO usage_setting (k, v) VALUES ('days_mirrored', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(keep));
  return stmts.length;
}

/** Days past DAYS_KEEP_MS out of company_usage_day (the daily cron). */
export async function pruneUsageDays(db: D1Database, now = Date.now()): Promise<void> {
  await db.prepare("DELETE FROM company_usage_day WHERE day < ?").bind(dayOf(now - DAYS_KEEP_MS)).run();
}
