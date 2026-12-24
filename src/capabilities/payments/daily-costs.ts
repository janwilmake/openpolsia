// The billing page's daily chart (pages/billing.ts dailyChartHTML): what
// the account's companies cost per UTC day this month, from D1's
// company_usage_day (usage.ts mirrorDays) in one query, never a company DO.
// Each day as the budget counts it, at list prices before the mark-up: the
// 10% above the free allowance is a share of the month above the included
// amount (usage.ts markupOf), not of a day, so it is shown once, for the
// month (company_usage markup_usd, as the company DO last mirrored it).
import { FREE_ALLOWANCE_USD } from "../../platform/pricing";
import { USAGE_METRICS, dayOf, monthOf, type UsageMetric } from "../../platform/usage";

/** Companies with a color of their own; the rest are "Other". */
export const CHART_SERIES = 8;

export interface DailyItem {
  label: string;
  usd: number;
}
export interface DailyCell {
  /** The series (index into DailyCosts.series) */
  s: number;
  usd: number;
  /** Its items, dearest first */
  items: DailyItem[];
}
export interface DailyCosts {
  /** "2026-12" */
  month: string;
  /** Every day of the month, "2026-12-01" on */
  days: string[];
  /** Today (UTC): its bar is not complete */
  today: string;
  /** The companies with their own color, dearest first, then "Other"
   *  (id null; `count` companies) when there are more */
  series: { id: string | null; name: string; usd: number; count?: number }[];
  /** Per day: a cell per series that cost something, in series order */
  cells: Record<string, DailyCell[]>;
  /** The month so far at list prices (the bars) */
  total: number;
  /** Our mark-up this month (the 10% above the free allowance) */
  markup: number;
  /** The account's free allowance (USD a month, all companies together) */
  allowance: number;
  /** Where the bars passed the allowance: the day, and how far into its
   *  bar (0 to 1); null while they haven't */
  freeOut: { day: string; at: number } | null;
}

const label = (k: string) => USAGE_METRICS[k as UsageMetric] ?? k;

/** This month of these companies (the ones whose usage the founder pays:
 *  mcp-account.ts). null: nothing to show (no usage, or D1 said nothing). */
export async function dailyCostsOf(db: D1Database, companies: { id: string; name: string }[], now = Date.now()): Promise<DailyCosts | null> {
  if (!companies.length) return null;
  const month = monthOf(now);
  // One statement: the days, and each company's mark-up of the month (day '')
  const { results } = await db
    .prepare(
      `SELECT company_id, day, cost_usd AS usd, items FROM company_usage_day WHERE company_id IN (SELECT value FROM json_each(?1)) AND day >= ?2 AND day < ?3
       UNION ALL SELECT company_id, '' AS day, amount AS usd, '' AS items FROM company_usage WHERE company_id IN (SELECT value FROM json_each(?1)) AND month = ?4 AND app = '' AND metric = 'markup_usd'`
    )
    .bind(JSON.stringify(companies.map((c) => c.id)), `${month}-01`, `${month}-99`, month)
    .all<{ company_id: string; day: string; usd: number; items: string }>();
  let markup = 0;
  const byCompany = new Map<string, number>();
  const rows: { id: string; day: string; usd: number; items: Record<string, number> }[] = [];
  for (const r of results ?? []) {
    const usd = Number(r.usd) || 0;
    if (!r.day) {
      markup += Math.max(0, usd);
      continue;
    }
    if (!(usd > 0)) continue;
    let items: Record<string, number> = {};
    try {
      const j = JSON.parse(r.items || "{}");
      if (j && typeof j === "object" && !Array.isArray(j)) items = j;
    } catch {}
    rows.push({ id: r.company_id, day: r.day, usd, items });
    byCompany.set(r.company_id, (byCompany.get(r.company_id) || 0) + usd);
  }
  if (!rows.length) return null;
  // The dearest CHART_SERIES companies by name; the rest together
  const names = new Map(companies.map((c) => [c.id, c.name]));
  const ranked = [...byCompany.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const own = ranked.slice(0, CHART_SERIES);
  const rest = ranked.slice(own.length);
  const series: DailyCosts["series"] = own.map(([id, usd]) => ({ id, name: names.get(id) ?? id, usd }));
  if (rest.length) series.push({ id: null, name: "Other", usd: rest.reduce((a, [, n]) => a + n, 0), count: rest.length });
  const index = new Map(own.map(([id], i) => [id, i]));
  const other = series.length - 1;
  // Per day and series: the cost and the items (Other: summed)
  const sums = new Map<string, Map<number, { usd: number; items: Map<string, number> }>>();
  for (const r of rows) {
    const s = index.get(r.id) ?? other;
    const day = sums.get(r.day) ?? new Map();
    sums.set(r.day, day);
    const cell = day.get(s) ?? { usd: 0, items: new Map<string, number>() };
    day.set(s, cell);
    cell.usd += r.usd;
    for (const [k, v] of Object.entries(r.items)) if (Number(v) > 0) cell.items.set(k, (cell.items.get(k) || 0) + Number(v));
  }
  const cells: DailyCosts["cells"] = {};
  for (const [day, m] of sums) {
    cells[day] = [...m.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([s, c]) => ({ s, usd: c.usd, items: [...c.items.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: label(k), usd: v })) }));
  }
  const first = Date.parse(`${month}-01T00:00:00Z`);
  const days: string[] = [];
  for (let t = first; monthOf(t) === month; t += 86400_000) days.push(dayOf(t));
  // Where the running total passed the free allowance
  let run = 0;
  let freeOut: DailyCosts["freeOut"] = null;
  for (const day of days) {
    const usd = (cells[day] ?? []).reduce((a, c) => a + c.usd, 0);
    if (!freeOut && usd > 0 && run + usd > FREE_ALLOWANCE_USD) freeOut = { day, at: Math.min(1, Math.max(0, (FREE_ALLOWANCE_USD - run) / usd)) };
    run += usd;
  }
  return { month, days, today: dayOf(now), series, cells, total: run, markup, allowance: FREE_ALLOWANCE_USD, freeOut };
}
