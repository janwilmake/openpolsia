// /dashboard's numbers per company (pages/account-pages.ts), next to its
// social accounts: this month's visitors (with a trend) and forms sent, its
// phone numbers, this month's revenue and cost. Each kind is one D1 read
// for all the user's companies, from what is already stored (never a
// company DO, Stripe's or Twilio's API on a page load); a kind's read that
// fails leaves that kind out. Only what is worth a look is kept (the
// thresholds below); the rest is left out, never shown as zero.
// - Visitors and forms sent (anyone in the company, as its analytics):
//   company_traffic_day (migration 0112, copied by the company DO from its
//   analytics): production apps, humans only. Visitors: each app's unique
//   visitors per day, summed over the month's days and the apps (a visitor
//   can't be followed across days or apps: nothing stored links them).
//   Forms sent (signups here): every form post the analytics count, log-ins
//   and spam included, and sign-ups posted by script
//   (POST /signup), the one source: a static site's sign-up form, an
//   app's form and a script's sign-up each count once there, while
//   static_signup and the list have only some of them (analytics.ts
//   trafficDays). Trend: this month up to today against the same days
//   of last month (1st to today's day, or last month's last).
// - Phone numbers: phone_number, not released, of every company the user
//   is in (as the company's page). Which channels are on per number
//   (voice, SMS, WhatsApp) isn't stored: only the number.
// - Revenue (the owner only): the company's live Stripe Connect charges
//   created this calendar month (UTC), stripe_charge: captured less
//   refunded and lost disputes, per currency (as paymentsSummary counts
//   them; a refund is counted with its charge's month).
// - Cost (the owner only, the payer: billing-cycle.ts): what the owner
//   pays for the company this month, at our prices (cost + margin):
//     wallet use: wallet_ledger's spend kinds (SPEND_KINDS_SQL: apps and
//       AI, phone, domains renewed from the wallet), as /billing and the
//       statement count it (finances.ts walletUses);
//     domains paid by card: domain_payment (finances.ts paymentsOf's rule:
//       charged, less their refunds);
//     ads: each ad-balance campaign's charge this month (its charge now
//       less its charge at last month's end, ad_campaign_period; as
//       adsReport counts a month), our fee and VAT included; a campaign
//       whose month start isn't known is left out, never counted from zero.
//   One number, its parts in the title.
// - MCP calls (anyone in the company): how busy the founder's AI is, per
//   UTC day for the last MCP_DAYS days ending today, from mcp_call (every
//   tools/call, logged with the company it worked on;
//   kept 30 days, mcp.ts; index mcp_call_company, migration 0113). Failed
//   calls count; a link's use logged there (NOT_TOOL_CALLS: an upload, a
//   pasted secret, a connected account) doesn't. Shown only when the days
//   hold any call.
import { SPEND_KINDS_SQL } from "./pricing";
import { accessSql, withMembers } from "./members";
import { formatPhone } from "../capabilities/phone/phone-format";
import { X_READS_KIND, X_READS_LABEL } from "../capabilities/social/x-reads-price";

export interface OverviewPhone {
  /** E.164 */
  number: string;
  /** As people write it: "+31 20 123 4567" */
  text: string;
}
export interface OverviewMoney {
  /** This month's revenue per currency (smallest unit), only above zero */
  revenue: { currency: string; amount: number }[];
  /** This month's cost (USD micros), above zero, or 0 */
  costMicros: number;
  /** Its parts, largest first: "Apps and AI", "Phone and WhatsApp", "Domains", "Ads" */
  costParts: { what: string; micros: number }[];
}
/** This month's traffic, each part only when it passes its threshold */
export interface OverviewTraffic {
  visitors?: number;
  /** Against the same days of last month */
  trend?: "up" | "down";
  signups?: number;
}
export interface OverviewExtras {
  traffic: OverviewTraffic;
  /** MCP calls per UTC day, MCP_DAYS of them, oldest first, ending today; only when any is above 0 */
  mcpCalls?: number[];
  phones: OverviewPhone[];
  money: OverviewMoney;
}

// When a number is worth a line on the dashboard (else it is left out)
/** Fewer visitors in a month is a test visit or a bot that got through, not an audience */
export const MIN_VISITORS = 20;
/** Forms sent: one is news */
export const MIN_SIGNUPS = 1;
/** Below this many visitors in either period a change is noise (2 to 3 is +50%) */
export const MIN_TREND_VISITORS = 20;
/** A smaller change than this (up or down) is the normal wobble between months */
export const MIN_TREND_CHANGE = 0.1;
/** Any money in is worth seeing */
export const MIN_REVENUE = 1;
/** Under $1 a month (cents of AI, storage) is noise next to what a company costs */
export const MIN_COST_MICROS = 1_000_000;

/** Days of MCP calls on the dashboard (a week: how active a company is now) */
export const MCP_DAYS = 7;
/** Rows of mcp_call that are a link's use, not a tool call the AI made
 *  (mcp-upload.ts, mcp-upload-files.ts, mcp-secret.ts, social-connect.ts),
 *  and the steps before saveFile's own row (mcp-file-transfer.ts) */
export const NOT_TOOL_CALLS = ["upload", "upload-files", "secretLink", "routineLink", "socialConnect", "saveFileStart", "saveFileUpload"];

/** The last `n` UTC days (YYYY-MM-DD), oldest first, ending on `now`'s day */
export function lastDays(now: number, n = MCP_DAYS): string[] {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return Array.from({ length: n }, (_, i) => new Date(today - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}

/** A company's calls on each of `days` (0 on a day without), or undefined when they add up to 0 */
export function mcpShown(days: string[], perDay: Map<string, number> | undefined): number[] | undefined {
  const calls = days.map((d) => perDay?.get(d) || 0);
  return calls.some((n) => n > 0) ? calls : undefined;
}

/** The calendar month (UTC) `now` is in: [from, to) as ISO and as YYYY-MM;
 *  today (YYYY-MM-DD); the same days of last month: its 1st up to today's
 *  day of the month, or its last day when it is shorter. */
export function monthOf(now: number): { from: string; to: string; month: string; today: string; prevFrom: string; prevTo: string } {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const from = new Date(Date.UTC(y, m, 1)).toISOString();
  const to = new Date(Date.UTC(y, m + 1, 1)).toISOString();
  const prevDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const prevFrom = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10);
  const prevTo = new Date(Date.UTC(y, m - 1, Math.min(d.getUTCDate(), prevDays))).toISOString().slice(0, 10);
  return { from, to, month: from.slice(0, 7), today: d.toISOString().slice(0, 10), prevFrom, prevTo };
}

/** What of a month's traffic is shown (the thresholds above) */
export function trafficShown(visitors: number, signups: number, prevVisitors: number): OverviewTraffic {
  const t: OverviewTraffic = {};
  if (visitors >= MIN_VISITORS) t.visitors = visitors;
  if (signups >= MIN_SIGNUPS) t.signups = signups;
  if (t.visitors !== undefined && visitors >= MIN_TREND_VISITORS && prevVisitors >= MIN_TREND_VISITORS) {
    const change = (visitors - prevVisitors) / prevVisitors;
    if (Math.abs(change) >= MIN_TREND_CHANGE) t.trend = change > 0 ? "up" : "down";
  }
  return t;
}

const WALLET_KINDS: Record<string, string> = { spend: "Apps and AI", phone: "Phone and WhatsApp", domain: "Domains", social: "Social accounts", app_domain: "App users' domains", [X_READS_KIND]: X_READS_LABEL };
/** A domain payment whose money moved (finances.ts CHARGED) */
const CHARGED = `('succeeded', 'claimed', 'refunded', 'refund_failed')`;

const none = <T>(what: string) => (e: unknown) => {
  console.error("overview", what, "not read", String((e as Error)?.message || e).slice(0, 160));
  return { results: [] as T[] };
};

/** Phones, revenue and cost of the user's companies (by id); see above. */
export async function companyExtras(db: D1Database, userId: string, now = Date.now()): Promise<Map<string, OverviewExtras>> {
  const { from, to, month, today, prevFrom, prevTo } = monthOf(now);
  type Phone = { company_id: string; number: string; country: string | null };
  type Rev = { company_id: string; currency: string; amount: number };
  type Use = { company_id: string; kind: string; micros: number };
  type Dom = { company_id: string; cents: number };
  type Ad = { company_id: string; charged: number; start: number | null; known: number | null };
  const phoneSql = (where: string) =>
    `SELECT n.company_id, n.number, n.country FROM phone_number n JOIN "company" c ON c.id = n.company_id WHERE ${where} AND n.released_at IS NULL ORDER BY n.created_at, n.number`;
  type Traffic = { company_id: string; visitors: number; signups: number; prev: number };
  const trafficSql = (where: string) =>
    `SELECT t.company_id, SUM(CASE WHEN t.day >= ?2 THEN t.visitors ELSE 0 END) AS visitors, SUM(CASE WHEN t.day >= ?2 THEN t.signups ELSE 0 END) AS signups,
            SUM(CASE WHEN t.day <= ?4 THEN t.visitors ELSE 0 END) AS prev
       FROM company_traffic_day t JOIN "company" c ON c.id = t.company_id
      WHERE ${where} AND t.day >= ?3 AND t.day <= ?5 AND (t.day >= ?2 OR t.day <= ?4) GROUP BY t.company_id`;
  const days = [from.slice(0, 10), prevFrom, prevTo, today] as const;
  type Mcp = { company_id: string; day: string; calls: number };
  const week = lastDays(now);
  const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
  // The company first: mcp_call_company (0113) reads only these companies' calls
  const mcpSql = (where: string) =>
    `SELECT m.company_id, substr(m.at, 1, 10) AS day, COUNT(*) AS calls FROM mcp_call m
      WHERE m.company_id IN (SELECT c.id FROM "company" c WHERE ${where}) AND m.at >= ?2 AND m.at < ?3
        AND m.tool NOT IN (${NOT_TOOL_CALLS.map((t) => `'${t}'`).join(", ")}) GROUP BY m.company_id, day`;
  const [mcp, traffic, phones, revenue, uses, domains, ads] = await Promise.all([
    withMembers(
      () => db.prepare(mcpSql(accessSql("?1"))).bind(userId, week[0], tomorrow).all<Mcp>(),
      () => db.prepare(mcpSql("c.user_id = ?1")).bind(userId, week[0], tomorrow).all<Mcp>()
    ).catch(none<Mcp>("mcp calls")),
    withMembers(
      () => db.prepare(trafficSql(accessSql("?1"))).bind(userId, ...days).all<Traffic>(),
      () => db.prepare(trafficSql("c.user_id = ?1")).bind(userId, ...days).all<Traffic>()
    ).catch(none<Traffic>("traffic")),
    withMembers(
      () => db.prepare(phoneSql(accessSql("?1"))).bind(userId).all<Phone>(),
      () => db.prepare(phoneSql("c.user_id = ?1")).bind(userId).all<Phone>()
    ).catch(none<Phone>("phones")),
    db
      .prepare(
        `SELECT s.company_id, s.currency, SUM(s.captured - s.refunded - s.disputed_lost) AS amount FROM stripe_charge s JOIN "company" c ON c.id = s.company_id
          WHERE c.user_id = ?1 AND s.mode = 'live' AND s.created_at >= ?2 AND s.created_at < ?3 GROUP BY s.company_id, s.currency`
      )
      .bind(userId, from, to)
      .all<Rev>()
      .catch(none<Rev>("revenue")),
    db
      .prepare(
        `SELECT l.company_id, l.kind, -SUM(l.amount_micros) AS micros FROM wallet_ledger l JOIN "company" c ON c.id = l.company_id
          WHERE l.user_id = ?1 AND c.user_id = ?1 AND l.kind IN ${SPEND_KINDS_SQL} AND l.created_at >= ?2 AND l.created_at < ?3 GROUP BY l.company_id, l.kind`
      )
      .bind(userId, from, to)
      .all<Use>()
      .catch(none<Use>("wallet use")),
    db
      .prepare(
        `SELECT r.company_id, SUM(CASE WHEN p.kind = 'refund' THEN -p.amount_cents ELSE p.amount_cents END) AS cents
           FROM domain_payment p JOIN domain_registration r ON r.id = p.registration_id JOIN "company" c ON c.id = r.company_id
          WHERE c.user_id = ?1 AND COALESCE(p.user_id, CASE WHEN r.handed_over_at IS NOT NULL AND p.created_at < r.handed_over_at THEN r.handed_over_from ELSE r.user_id END) = ?1
            AND r.sandbox = 0 AND (p.payment_intent_id IS NULL OR p.payment_intent_id NOT LIKE 'wallet:%') AND p.created_at >= ?2 AND p.created_at < ?3
            AND (
              (p.kind != 'refund' AND p.state IN ${CHARGED})
              OR (p.kind = 'refund' AND p.state = 'succeeded' AND EXISTS (SELECT 1 FROM domain_payment x WHERE x.payment_intent_id = p.payment_intent_id AND x.kind != 'refund' AND x.state IN ${CHARGED}))
            )
          GROUP BY r.company_id`
      )
      .bind(userId, from, to)
      .all<Dom>()
      .catch(none<Dom>("domain payments")),
    db
      .prepare(
        `SELECT a.company_id, a.charged_micros AS charged,
                (SELECT s.charged_micros FROM ad_campaign_period s WHERE s.campaign_id = a.id AND s.period < ?2 ORDER BY s.period DESC LIMIT 1) AS start,
                (SELECT s.has_numbers FROM ad_campaign_period s WHERE s.campaign_id = a.id AND s.period < ?2 ORDER BY s.period DESC LIMIT 1) AS known
           FROM ad_campaign a JOIN "company" c ON c.id = a.company_id
          WHERE c.user_id = ?1 AND a.user_id = ?1 AND a.funding = 'balance' AND a.launched_at IS NOT NULL AND a.launched_at < ?4 AND (a.closed_at IS NULL OR a.closed_at >= ?3)`
      )
      .bind(userId, month, from, to)
      .all<Ad>()
      .catch(none<Ad>("ads"))
  ]);
  const out = new Map<string, OverviewExtras>();
  const of = (id: string) => {
    let e = out.get(id);
    if (!e) out.set(id, (e = { traffic: {}, phones: [], money: { revenue: [], costMicros: 0, costParts: [] } }));
    return e;
  };
  for (const t of traffic.results || []) {
    const shown = trafficShown(Number(t.visitors) || 0, Number(t.signups) || 0, Number(t.prev) || 0);
    if (Object.keys(shown).length) of(t.company_id).traffic = shown;
  }
  const perDay = new Map<string, Map<string, number>>();
  for (const r of mcp.results || []) {
    const m = perDay.get(r.company_id) || new Map<string, number>();
    m.set(r.day, Number(r.calls) || 0);
    perDay.set(r.company_id, m);
  }
  for (const [id, m] of perDay) {
    const calls = mcpShown(week, m);
    if (calls) of(id).mcpCalls = calls;
  }
  for (const p of phones.results || []) of(p.company_id).phones.push({ number: p.number, text: formatPhone(p.number, p.country) });
  for (const r of revenue.results || []) if (Number(r.amount) >= MIN_REVENUE) of(r.company_id).money.revenue.push({ currency: String(r.currency).toLowerCase(), amount: Number(r.amount) });
  const part = (id: string, what: string, micros: number) => {
    if (!(micros > 0)) return;
    const m = of(id).money;
    const p = m.costParts.find((x) => x.what === what);
    if (p) p.micros += micros;
    else m.costParts.push({ what, micros });
    m.costMicros += micros;
  };
  for (const u of uses.results || []) part(u.company_id, WALLET_KINDS[u.kind] || "Other", Number(u.micros));
  for (const d of domains.results || []) part(d.company_id, "Domains", Number(d.cents) * 10_000);
  for (const a of ads.results || []) {
    // A month-end row without numbers (from before they were kept): unknown, left out
    if (a.start !== null && a.start !== undefined && !Number(a.known)) continue;
    part(a.company_id, "Ads", Math.max(0, Number(a.charged) - Number(a.start || 0)));
  }
  for (const e of out.values()) {
    // Under MIN_COST_MICROS: noise, left out with its parts
    if (e.money.costMicros < MIN_COST_MICROS) e.money = { ...e.money, costMicros: 0, costParts: [] };
    e.money.revenue.sort((a, b) => b.amount - a.amount);
    e.money.costParts.sort((a, b) => b.micros - a.micros);
  }
  return out;
}
