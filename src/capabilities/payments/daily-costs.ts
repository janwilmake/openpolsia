// The billing page's two daily charts (pages/daily-chart.ts). "Cost per
// day": what the account
// paid each UTC day this month, per company, from the same rows as the
// monthly limit counts (agent-spend.ts SPENT: the wallet's spend kinds, what came
// back of them taken off, and the agent's purchases by card or under way),
// in one D1 statement. Its month total is SPENT, to the cent. A second
// reads what the apps used (company_usage_day, at cost) for App usage's
// parts: measured, so they need not add up to what was booked (a booking
// is the month so far minus what was booked before: late corrections, the
// free part).
// "Sales per day": the owner's companies' live sales (stripe_charge, as
// the Sales of finances.ts salesOf), per day of the charge, one chart in
// USD: other currencies at today's ECB reference rate (ads/ads-fx.ts, the
// one exchange rate source; a currency without a rate is left out and
// named); refunds and lost disputes as a part (on the charge's day: when
// they happened is not stored). Its 8 colors go to the companies that sold
// most; a company in both charts has one color in both, one only in sales
// a color no company in Cost per day has, while there is one (8 hues, the
// palette's: past them a color of a company not in this chart).
// A wallet row sits on its `day` (usage and phone: the day it was booked
// for, the reconcile books through yesterday) when that is in this month,
// else on the day it was booked (created_at): a last month's usage booked
// on the 1st counts in this month's spend, so it is a bar of this month.
import { CARD_SPEND_WHERE, spentCentsOf } from "./agent-spend";
import { SPEND_KINDS_SQL, WALLET_SPEND_WHERE } from "../../platform/pricing";
import { LIVE_SALES_SQL } from "./finances";
import { USAGE_METRICS, dayOf, monthOf, type UsageMetric } from "../../platform/usage";
import { usdPerUnit } from "../ads/ads-fx";
import { decimalsOf } from "./money";
import { RESEARCH_KIND, RESEARCH_LABEL } from "../research/research-price";
import { X_READS_KIND, X_READS_LABEL } from "../social/x-price";

/** Colors in the palette; past them companies are "Other". */
export const CHART_SERIES = 8;

/** A line of a tooltip: a kind and its amount, with its parts (a domain, a
 *  number, refunds; App usage: what the apps used, measured at cost, which
 *  need not add up to what was booked) */
export interface PaidLine {
  label: string;
  amount: number;
  subs?: PaidLine[];
  /** subs measured, not paid */
  measured?: boolean;
}
export interface DailyCell {
  /** The series (index into DayChart.series) */
  s: number;
  amount: number;
  /** Per kind, dearest first */
  lines: PaidLine[];
}
export interface DayChart {
  /** "2026-12" */
  month: string;
  /** Every day of the month, "2026-12-01" on */
  days: string[];
  /** Today (UTC): its bar is not complete */
  today: string;
  /** Amounts: null in USD; else in this currency's smallest unit */
  currency: string | null;
  /** The companies, dearest first ("Account": rows without a company), then
   *  "Other" (id null; `count` companies); color: the palette's slot (null:
   *  neutral); lines: the month per kind */
  series: { id: string | null; name: string; amount: number; count?: number; color: number | null; lines: PaidLine[] }[];
  /** Per day: a cell per series, in series order */
  cells: Record<string, DailyCell[]>;
  /** The month so far (Cost per day: as the monthly limit counts it) */
  total: number;
  /** Any app usage this month: today's comes tomorrow */
  usage?: boolean;
}
export interface DailyCharts {
  /** The month shown ("2026-12"), the one before (back as far as the
   *  ledger and the sales go) and after (never past this month), or null */
  month: string;
  prev: string | null;
  next: string | null;
  /** Only this company's (its page) */
  companyId: string | null;
  paid: DayChart | null;
  /** In USD (currency null), every currency converted; null: no sales */
  sales: DayChart | null;
  /** The rates the sales were converted at (USD per unit), other currencies only */
  rates: { currency: string; usdPer: number }[];
  /** Currencies sold in without a rate now: not in the sales chart */
  unconverted: string[];
}

interface Row {
  src: "w" | "c";
  kind: string;
  micros: number;
  company: string | null;
  /** The bar's day */
  day: string;
  /** The ledger's own day (usage: the day booked for) */
  lday: string | null;
  ref: string;
  note: string | null;
  name: string | null;
}

const APP_USAGE = "App usage";
const host = (s: string | null) => (s || "").match(/\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})\b/i)?.[1]?.toLowerCase() ?? null;
const number = (s: string | null) => (s || "").match(/\+\d{6,15}/)?.[0] ?? null;

/** A row's kind in plain words and its part (never an id) */
function lineOf(r: Row): { label: string; sub: string | null } {
  switch (r.kind) {
    case "spend":
      return { label: APP_USAGE, sub: null };
    case "phone":
      return /^phone number/i.test(r.note || "") ? { label: "Phone numbers", sub: number(r.note) } : { label: "Calls and texts", sub: null };
    case "phone_number":
      return { label: "Phone numbers", sub: number(r.note) };
    case "domain":
      return { label: "Domains", sub: host(r.note) };
    case "social":
      return { label: "Social accounts", sub: (r.note || "").match(/^(.{1,40}?) account through/)?.[1] ?? null };
    case "app_domain":
      return { label: "App users' domains", sub: null };
    case X_READS_KIND:
      return { label: X_READS_LABEL, sub: null };
    case RESEARCH_KIND:
      return { label: RESEARCH_LABEL, sub: null };
    default:
      return { label: "Other", sub: null };
  }
}

/** The charge a credit gives back (its ref), if it is one */
const chargeRefOf = (ref: string) => (/:(back|less)$/.test(ref) ? ref.slice(0, -5) : ref.startsWith("phone:buy-back:") ? `phone:buy:${ref.slice(15)}` : null);

// The statements' arguments: ?1 the user, ?2 and ?5 the month's start and
// the next's (ISO), ?3 and ?4 its first and last day, ?6 one company or
// null, ?7 the others' companies the user pays for (JSON: named too)
const ONE = (col: string) => `AND (?6 IS NULL OR ${col} = ?6)`;
/** The rows the monthly limit counts (SPENT, of that month): the wallet's and the
 *  card's, the company's name with them while it is the user's (or one
 *  they pay for): a former company's is never named. */
const ROWS_SQL = `SELECT x.*, c.name AS name FROM (
  SELECT 'w' AS src, kind, -amount_micros AS micros, company_id AS company, CASE WHEN day BETWEEN ?3 AND ?4 THEN day ELSE substr(created_at, 1, 10) END AS day, day AS lday, ref, note
    FROM wallet_ledger WHERE ${WALLET_SPEND_WHERE("?1", "?2", "?5")} ${ONE("company_id")}
  UNION ALL
  SELECT 'c', kind, cents * 10000, company_id, substr(created_at, 1, 10), NULL, ref, what
    FROM agent_purchase WHERE ${CARD_SPEND_WHERE("?1", "?2")} AND created_at < ?5 ${ONE("company_id")}
) x LEFT JOIN "company" c ON c.id = x.company AND (c.user_id = ?1 OR c.id IN (SELECT value FROM json_each(?7)))`;
/** What the apps of the companies with app usage that month used per day
 *  (usage-days.ts mirrorDays: at cost, per metric) */
const USAGE_SQL = `SELECT company_id AS company, day, items FROM company_usage_day
  WHERE company_id IN (SELECT company_id FROM wallet_ledger WHERE ${WALLET_SPEND_WHERE("?1", "?2", "?5")} AND kind = 'spend' ${ONE("company_id")}) AND day BETWEEN ?3 AND ?4`;
/** The live sales per company, currency and day (finances.ts's rows) */
const SALES_SQL = `SELECT s.company_id AS company, c.name AS name, s.currency AS currency, substr(s.created_at, 1, 10) AS day, COUNT(*) AS n, SUM(s.captured) AS amount, SUM(s.refunded + s.disputed_lost) AS back
  FROM ${LIVE_SALES_SQL} AND s.created_at < ?5 ${ONE("s.company_id")} GROUP BY s.company_id, s.currency, substr(s.created_at, 1, 10)`;
/** How far back there is anything to show: the first spend or sale */
const FIRST_SQL = `SELECT MIN(m) AS m FROM (
  SELECT MIN(created_at) AS m FROM wallet_ledger WHERE user_id = ?1 AND kind IN ${SPEND_KINDS_SQL} ${ONE("company_id")}
  UNION ALL SELECT MIN(created_at) FROM agent_purchase WHERE user_id = ?1 ${ONE("company_id")}
  UNION ALL SELECT MIN(s.created_at) FROM ${LIVE_SALES_SQL.replace("s.created_at >= ?2", "1")} ${ONE("s.company_id")})`;

/** A part of a chart: its day, company, line and amount */
interface Entry {
  day: string;
  key: string;
  name: string;
  label: string;
  sub: string | null;
  amount: number;
  /** The sub's own amount (else `amount`) */
  subAmount?: number;
  /** Sales: how many */
  n?: number;
  /** App usage: the company, and the day its booking was for */
  usage?: { company: string; day: string | null };
}
/** Lines being summed: kind -> amount and its parts */
type Acc = Map<string, { amount: number; n: number; subs: Map<string, number>; used: Map<string, number>; seen: Set<string> }>;
const metricName = (k: string) => USAGE_METRICS[k as UsageMetric] ?? k;
const toLines = (acc: Acc, scale: number): PaidLine[] =>
  [...acc.entries()]
    .filter(([, g]) => g.amount !== 0)
    .sort((a, b) => b[1].amount - a[1].amount || (a[0] < b[0] ? -1 : 1))
    .map(([label, g]) => {
      const subs = (g.used.size ? [...g.used.entries()].map(([k, v]) => ({ label: metricName(k), amount: v })) : [...g.subs.entries()].map(([k, v]) => ({ label: k, amount: v / scale })))
        .filter((x) => x.amount !== 0)
        .sort((a, b) => b.amount - a.amount);
      return { label: g.n ? `${g.n} ${g.n === 1 ? "sale" : "sales"}` : label, amount: g.amount / scale, ...(subs.length ? { subs } : {}), ...(g.used.size && subs.length ? { measured: true } : {}) };
    });

/** A month's chart from its parts: the CHART_SERIES largest companies a
 *  color each, the rest "Other". colors: the slots companies have already
 *  (the paid chart's, for sales): such a company keeps its own; one
 *  without takes a slot none of them has, the largest first, and when
 *  none is left one of a company not in this chart. */
function chartOf(entries: Entry[], o: { now: number; currency: string | null; scale: number; colors?: Map<string, number>; used?: Map<string, Map<string, Record<string, number>>> }): DayChart {
  const month = monthOf(o.now);
  const names = new Map<string, string>();
  const byCompany = new Map<string, number>();
  for (const e of entries) {
    names.set(e.key, e.name);
    byCompany.set(e.key, (byCompany.get(e.key) || 0) + e.amount);
  }
  const ranked = [...byCompany.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = new Set(ranked.slice(0, CHART_SERIES).map(([k]) => k));
  const taken = new Set(o.colors?.values() ?? []);
  const slots = Array.from({ length: CHART_SERIES }, (_, i) => i);
  // Free first; then the slots of companies with a color not in this chart
  const kept = new Set([...(o.colors ?? [])].filter(([k]) => top.has(k)).map(([, c]) => c));
  const free = [...slots.filter((i) => !taken.has(i)), ...slots.filter((i) => taken.has(i) && !kept.has(i))];
  const own: [string, number, number][] = [];
  const rest: [string, number][] = [];
  for (const [k, a] of ranked) {
    const c = top.has(k) ? o.colors?.get(k) ?? free.shift() : undefined;
    if (c === undefined) rest.push([k, a]);
    else own.push([k, a, c]);
  }
  const index = new Map(own.map(([k], i) => [k, i]));
  const other = own.length;
  // Summed per day and series, and per series for the month
  const dayAcc = new Map<string, Map<number, Acc>>();
  const monthAcc = new Map<number, Acc>();
  const add = (acc: Acc, e: Entry) => {
    const g = acc.get(e.label) ?? { amount: 0, n: 0, subs: new Map(), used: new Map(), seen: new Set() };
    acc.set(e.label, g);
    g.amount += e.amount;
    g.n += e.n ?? 0;
    if (e.sub) g.subs.set(e.sub, (g.subs.get(e.sub) || 0) + (e.subAmount ?? e.amount));
    if (!e.usage) return;
    // What its apps used on the day this booking was for: only days this
    // user was booked for (a company that changed hands: never the other
    // owner's days); the month's sublist sums these days
    const d = e.usage.day;
    const days = o.used?.get(e.usage.company);
    if (d) {
      const id = `${e.usage.company}|${d}`;
      if (!g.seen.has(id)) {
        g.seen.add(id);
        for (const [k, v] of Object.entries(days?.get(d) ?? {})) if (Number(v) > 0) g.used.set(k, (g.used.get(k) || 0) + Number(v));
      }
    }
  };
  for (const e of entries) {
    const s = index.get(e.key) ?? other;
    const day = dayAcc.get(e.day) ?? new Map<number, Acc>();
    dayAcc.set(e.day, day);
    if (!day.has(s)) day.set(s, new Map());
    add(day.get(s)!, e);
    if (!monthAcc.has(s)) monthAcc.set(s, new Map());
    add(monthAcc.get(s)!, e);
  }
  const series: DayChart["series"] = own.map(([k, a, color], i) => ({ id: k, name: names.get(k)!, amount: a / o.scale, color, lines: toLines(monthAcc.get(i) ?? new Map(), o.scale) }));
  if (rest.length) series.push({ id: null, name: "Other", amount: rest.reduce((t, [, a]) => t + a, 0) / o.scale, count: rest.length, color: null, lines: toLines(monthAcc.get(other) ?? new Map(), o.scale) });
  const cells: DayChart["cells"] = {};
  for (const [day, m] of dayAcc) {
    const list: DailyCell[] = [];
    for (const [s, acc] of [...m.entries()].sort((a, b) => a[0] - b[0])) {
      const lines = toLines(acc, o.scale);
      if (lines.length) list.push({ s, amount: lines.reduce((t, l) => t + l.amount, 0), lines });
    }
    if (list.length) cells[day] = list;
  }
  const days: string[] = [];
  for (let t = Date.parse(`${month}-01T00:00:00Z`); monthOf(t) === month; t += 86400_000) days.push(dayOf(t));
  return { month, days, today: dayOf(o.now), currency: o.currency, series, cells, total: entries.reduce((t, e) => t + e.amount, 0) / o.scale };
}

/** "2026-12" one month on (or back) */
export const monthStep = (month: string, by: number) => monthOf(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + by, 1));
/** A ?month= that can be shown: "YYYY-MM", not past this one; else this one */
export const chartMonth = (q: string | null, now = Date.now()) => (q && /^\d{4}-(0[1-9]|1[0-2])$/.test(q) && q <= monthOf(now) ? q : monthOf(now));

/** A month's charts of the account (or one of its companies): what it
 *  paid, and what its companies sold. */
export async function dailyChartsOf(db: D1Database, userId: string, o: { now?: number; month?: string; companyId?: string | null; paysFor?: string[]; usdPer?: (currency: string) => Promise<number> } = {}): Promise<DailyCharts> {
  const now = o.now ?? Date.now();
  const month = o.month ?? monthOf(now);
  const next = monthStep(month, 1);
  const last = dayOf(Date.parse(`${next}-01T00:00:00Z`) - 1);
  const companyId = o.companyId ?? null;
  const args = [userId, `${month}-01T00:00:00.000Z`, `${month}-01`, last, `${next}-01T00:00:00.000Z`, companyId, JSON.stringify(o.paysFor ?? [])];
  // (each statement gets as many as its highest ?N: D1 refuses more)
  const upTo6 = args.slice(0, 6);
  const [{ results }, used, sold, first] = await Promise.all([
    db.prepare(ROWS_SQL).bind(...args).all<Row>(),
    // (no day table yet: the paid lines alone)
    db.prepare(USAGE_SQL).bind(...upTo6).all<{ company: string; day: string; items: string }>().then((r) => r.results ?? [], () => []),
    db.prepare(SALES_SQL).bind(...upTo6).all<{ company: string; name: string; currency: string; day: string; n: number; amount: number; back: number }>().then((r) => r.results ?? [], () => []),
    db.prepare(FIRST_SQL).bind(...upTo6).first<{ m: string | null }>().catch(() => null)
  ]);
  // A month in the chart's terms: its days, today's mark (this month only)
  const at = Math.min(now, Date.parse(`${next}-01T00:00:00Z`) - 1);
  const paid = paidChart((results ?? []).map((r) => ({ ...r, micros: Math.round(Number(r.micros) || 0) })), used, at, month === monthOf(now));
  const colors = new Map<string, number>();
  for (const s of paid?.series ?? []) if (s.id !== null && s.color !== null) colors.set(s.id, s.color);
  // Sales: one chart in USD, each currency at its rate (USD per unit)
  const currencies = [...new Set(sold.map((r) => String(r.currency || "").toLowerCase()))];
  const rateOf = new Map<string, number | null>(
    await Promise.all(currencies.map(async (cur): Promise<[string, number | null]> => [cur, cur === "usd" ? 1 : await rateWithin(o.usdPer ?? usdPerUnit, cur)]))
  );
  const entries: Entry[] = [];
  for (const r of sold) {
    const cur = String(r.currency || "").toLowerCase();
    const rate = rateOf.get(cur);
    if (!rate) continue;
    const usd = (n: number) => ((Number(n) || 0) / 10 ** decimalsOf(cur)) * rate;
    const back = Number(r.back) || 0;
    entries.push({ day: r.day, key: r.company, name: r.name, label: "Sales", n: Number(r.n) || 0, amount: usd(r.amount), ...(back > 0 ? { sub: "Refunds", subAmount: -usd(back) } : { sub: null }) });
  }
  const chart = entries.length ? { ...chartOf(entries, { now: at, currency: null, scale: 1, colors }), today: dayOf(now) } : null;
  const sales = chart && chart.total > 0 ? chart : null;
  const rates = currencies.filter((c) => c !== "usd" && rateOf.get(c)).sort().map((c) => ({ currency: c, usdPer: rateOf.get(c)! }));
  const unconverted = currencies.filter((c) => !rateOf.get(c)).sort();
  const from = first?.m ? first.m.slice(0, 7) : month;
  return { month, prev: month > from ? monthStep(month, -1) : null, next: month < monthOf(now) ? next : null, companyId, paid, sales, rates, unconverted };
}

/** A rate (USD per unit), or null: none, or none within a few seconds (the page doesn't wait on the ECB) */
async function rateWithin(usdPer: (currency: string) => Promise<number>, currency: string): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), 4000)));
  try {
    const r = await Promise.race([usdPer(currency.toUpperCase()).catch(() => null), late]);
    return r && r > 0 && Number.isFinite(r) ? r : null;
  } finally {
    clearTimeout(timer);
  }
}

/** "Cost per day": the rows the monthly limit counts. null: nothing paid. */
function paidChart(rows: Row[], used: { company: string; day: string; items: string }[], at: number, current: boolean): DayChart | null {
  if (!rows.length) return null;
  // The total exactly as SPENT counts it
  let wallet = 0;
  let card = 0;
  for (const r of rows) r.src === "w" ? (wallet += r.micros) : (card += r.micros / 10000);
  const totalCents = spentCentsOf(wallet, card);
  // What the apps used: company -> day -> metric -> USD
  const usedBy = new Map<string, Map<string, Record<string, number>>>();
  for (const u of used) {
    let items: Record<string, number> = {};
    try {
      const j = JSON.parse(u.items || "{}");
      if (j && typeof j === "object" && !Array.isArray(j)) items = j;
    } catch {}
    const m = usedBy.get(u.company) ?? new Map();
    usedBy.set(u.company, m);
    m.set(u.day, items);
  }
  // A credit given back for a charge of this month comes off that charge
  // (its day, company and line); one for an older charge is its own part
  const byRef = new Map(rows.filter((r) => r.src === "w" && r.micros > 0).map((r) => [r.ref, r]));
  const entries: Entry[] = rows.map((r) => {
    const charge = r.micros < 0 ? byRef.get(chargeRefOf(r.ref) ?? "") : undefined;
    const to = charge ?? r;
    const l = lineOf(to);
    return {
      day: to.day,
      key: to.company === null ? "" : to.name === null ? "?" : to.company,
      name: to.company === null ? "Account" : to.name ?? "Former companies",
      label: l.label,
      sub: !charge && r.micros < 0 && l.sub ? `${l.sub}, given back` : l.sub,
      amount: r.micros,
      ...(to.kind === "spend" && to.company ? { usage: { company: to.company, day: to.lday === to.day ? to.day : null } } : {})
    };
  });
  const chart = chartOf(entries, { now: at, currency: null, scale: 1_000_000, used: usedBy });
  return { ...chart, ...(current ? {} : { today: "" }), total: totalCents / 100, usage: current && rows.some((r) => r.kind === "spend") };
}
