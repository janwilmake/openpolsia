// OpenPolsia's earlier platform fee, by monthly revenue, counted like tax
// brackets: 20% of the first €100 a company takes in a calendar month (UTC),
// 10% of the part up to €1,000, 7.5% up to €10,000 and 5% above. €150 in a
// month costs 20% × 100 + 10% × 50 = €25.
//
// Retired (Jan, 6 Dec 2026): the fee is a flat 10% of each payment from
// feeFlatFrom on (fee.ts). The brackets stay for the months that need them
// (bracketMonths): from FEE_TIERS_FROM ("2026-12") to the month
// FEE_NOTICE_DAYS after the flat start. In those months the monthly check
// (stripe-fee-rebates.ts) refunds what was taken above the brackets: the
// payments before the flat start (Stripe took 20% of them) keep the
// brackets, and no month in the notice period costs more than the brackets
// of its whole revenue. Later months are still checked once over
// (checkedMonth), without the brackets: what Stripe took above each
// payment's fee by the company's rate comes back (a deal's rate, a
// Dashboard rule set wrong). The tables stay.
//
// Stripe can't take this itself: its Platform pricing tool has no rule on
// an account's volume, and per-account pricing is set in the Dashboard
// only; a fee set per payment (application_fee_amount) can't follow the
// month either for payment links and subscription renewals. So Stripe's
// Platform pricing took 20% of every payment, and early each month
// OpenPolsia refunds the difference for the month before
// (stripe-fee-rebates.ts). This file is the arithmetic and the months,
// with no Stripe calls.
//
// Revenue is what customers paid less refunds and lost disputes (the
// customer's bank took the money back; decided 6 Dec 2026): a lost
// dispute counts like a refund, with no fee on that money. Stripe keeps
// OpenPolsia's fee on a dispute, so it is refunded like a refund's
// (stripe-connect.ts, stripe-fee-rebates.ts). Won and open disputes change
// nothing.
//
// Currencies: the brackets are in euros. A month is counted per currency
// the payments settle in (the connected account's balance), which for
// almost every company is one currency. In euros it is exact; another
// currency is converted with the rate Stripe used for OpenPolsia's fees on
// those payments (their balance transactions), or, without one, left as
// Stripe took it (never refunded on a guess).

import type { Env } from "../../platform/types";
import type { StripeMode } from "./stripe-connect";
import { FEE_NOTICE_DAYS, feeFlatFrom } from "./fee";

/** The brackets: up to `upTo` euro cents a month, `bps` basis points
 *  (2000 = 20%) of the part in that bracket. */
export const FEE_BRACKETS: { upTo: number; bps: number }[] = [
  { upTo: 100_00, bps: 2000 },
  { upTo: 1_000_00, bps: 1000 },
  { upTo: 10_000_00, bps: 750 },
  { upTo: Infinity, bps: 500 }
];
/** The brackets in words, for the founder and the AI */
export const BRACKETS_TEXT = "20% of the first €100 a month, 10% of the part up to €1,000, 7.5% up to €10,000 and 5% above";
/** What Stripe took of every payment under the brackets (the Platform pricing tool's rule then) */
export const STRIPE_FEE_BPS = 2000;

/** The month's fee for `revenue` (smallest unit of the currency), rounded
 *  up to a whole unit. `eurPerUnit`: euro cents one unit is worth (1 for
 *  euros); the brackets move with it. Never more than 20% of the revenue
 *  (rounded up), never less than 0. */
export function bracketFee(revenue: number, eurPerUnit = 1): number {
  if (!(revenue > 0) || !(eurPerUnit > 0)) return 0;
  if (eurPerUnit === 1 && Number.isInteger(revenue)) {
    // Exact in integers: cents × basis points
    let total = 0;
    let from = 0;
    for (const b of FEE_BRACKETS) {
      if (revenue <= from) break;
      total += (Math.min(revenue, b.upTo) - from) * b.bps;
      from = b.upTo;
    }
    return Math.ceil(total / 10_000);
  }
  let total = 0;
  let from = 0;
  for (const b of FEE_BRACKETS) {
    const upTo = b.upTo / eurPerUnit;
    if (revenue <= from) break;
    total += ((Math.min(revenue, upTo) - from) * b.bps) / 10_000;
    from = upTo;
  }
  // A float a hair over a whole unit isn't one more
  return Math.min(Math.ceil(total - 1e-9), Math.ceil((revenue * STRIPE_FEE_BPS) / 10_000));
}

export interface TierView {
  /** Revenue this month (net of refunds), euro cents */
  revenue: number;
  /** The fee on it by the brackets, euro cents */
  fee: number;
  /** fee / revenue, in % (one decimal); 20 when there is no revenue yet */
  effectivePercent: number;
  /** The rate of the next euro, in % */
  ratePercent: number;
  /** Where the next, lower rate starts (euro cents), and that rate in % */
  next: { at: number; ratePercent: number } | null;
}

/** Where a month with `revenue` euro cents stands in the brackets. */
export function tierView(revenue: number): TierView {
  const r = Math.max(0, Math.round(revenue) || 0);
  const fee = bracketFee(r);
  const i = FEE_BRACKETS.findIndex((b) => r < b.upTo);
  const b = FEE_BRACKETS[i];
  const n = FEE_BRACKETS[i + 1];
  return {
    revenue: r,
    fee,
    effectivePercent: r > 0 ? Math.round((fee / r) * 1000) / 10 : STRIPE_FEE_BPS / 100,
    ratePercent: b.bps / 100,
    next: n ? { at: b.upTo, ratePercent: n.bps / 100 } : null
  };
}

// ---------- Months (UTC) ----------

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
/** "2026-12" for a time in unix seconds, in UTC */
export function monthOf(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 7);
}
/** The first second of a month and of the month after it (unix seconds) */
export function monthRange(month: string): { start: number; end: number } {
  const m = MONTH.exec(month);
  if (!m) throw new Error(`not a month: ${month}`);
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  return { start: Date.UTC(y, mo, 1) / 1000, end: Date.UTC(y, mo + 1, 1) / 1000 };
}
export const isMonth = (s: unknown): s is string => typeof s === "string" && MONTH.test(s);
export const previousMonth = (month: string) => monthOf(monthRange(month).start - 1);

/** The first month whose fee goes by the brackets (the FEE_TIERS_FROM var,
 *  "2026-12"), or null: then nothing is refunded and Stripe's 20% stands. */
export function feeTiersFrom(env: Pick<Env, "FEE_TIERS_FROM">): string | null {
  const v = String(env.FEE_TIERS_FROM || "").trim();
  return isMonth(v) ? v : null;
}

/** The months that go by the brackets: from FEE_TIERS_FROM to `until`, the
 *  month FEE_NOTICE_DAYS after the flat fee's start (null while it has no
 *  start: no end). Null when no month does. */
export interface BracketMonths {
  from: string;
  until: string | null;
}
export function bracketMonths(env: Pick<Env, "FEE_TIERS_FROM">, flatFrom: number): BracketMonths | null {
  const from = feeTiersFrom(env);
  if (!from) return null;
  const until = Number.isFinite(flatFrom) ? monthOf(flatFrom + FEE_NOTICE_DAYS * 86400) : null;
  if (until && until < from) return null;
  return { from, until };
}
/** bracketMonths with the flat fee's start read (fee.ts: feeFlatFrom) */
export async function feeBrackets(env: Pick<Env, "DB" | "FEE_TIERS_FROM" | "FEE_FLAT_FROM">): Promise<BracketMonths | null> {
  return bracketMonths(env, await feeFlatFrom(env));
}
export const inBrackets = (b: BracketMonths | null, month: string): boolean => !!b && month >= b.from && (!b.until || month <= b.until);
/** A month the monthly check looks at: every month from FEE_TIERS_FROM on
 *  (the bracket months with the brackets as a ceiling, later ones by each
 *  payment's own fee alone). */
export const checkedMonth = (b: BracketMonths | null, month: string): boolean => !!b && month >= b.from;

/** The checked month a payment made at `created` is in, once that month is
 *  over: a refund or lost dispute of it marks the month for another check
 *  (in a bracket month the check returns the fee; later, the refund already
 *  got its share back at once and the check only settles what is left). */
export function checkedMonthOver(b: BracketMonths | null, created: number, nowMs = Date.now()): string | null {
  if (!b || !Number.isFinite(created) || created <= 0) return null;
  const month = monthOf(created);
  return checkedMonth(b, month) && month < monthOf(nowMs / 1000) ? month : null;
}

/** The month a payment made at `created` (unix seconds) is counted in, when
 *  that month is over and goes by the brackets: its fee is the monthly
 *  job's (a refund on it changes the month's fee, not a share of the
 *  refund). Null for this month's payments and those of months outside the
 *  brackets (before them, or after the flat fee's notice period). */
export function settledMonth(b: BracketMonths | null, created: number, nowMs = Date.now()): string | null {
  if (!b || !Number.isFinite(created) || created <= 0) return null;
  const month = monthOf(created);
  return inBrackets(b, month) && month < monthOf(nowMs / 1000) ? month : null;
}

/** "January 2027" */
export const monthName = (month: string) => new Date(monthRange(month).start * 1000).toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
/** "8 December 2026" (UTC) */
export const dayName = (seconds: number) => new Date(seconds * 1000).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
/** "8 December 2026, 09:00 UTC": the exact switch, so a payment that day is clear */
export const switchName = (seconds: number) => `${dayName(seconds)}, ${new Date(seconds * 1000).toISOString().slice(11, 16)} UTC`;

/** While bracket months are still being settled (up to a month after the
 *  last one): what they mean, for the founder and the AI. Null after. */
export async function bracketNote(env: Pick<Env, "DB" | "FEE_TIERS_FROM" | "FEE_FLAT_FROM">, nowMs = Date.now()): Promise<string | null> {
  const flatFrom = await feeFlatFrom(env);
  const b = bracketMonths(env, flatFrom);
  if (!b || (b.until && monthOf(nowMs / 1000) > monthOf(monthRange(b.until).end))) return null;
  const start = Number.isFinite(flatFrom) ? switchName(flatFrom) : "the change";
  return `Payments from before ${start} went by the earlier monthly brackets (${BRACKETS_TEXT}). Up to ${b.until ? `the end of ${monthName(b.until)}` : "30 days after the change"} no month costs more than those brackets would: what Stripe took above them comes back early the next month.`;
}

/** The terms page's dates (public/terms.html): {{FEE_FLAT_DATE}}, the flat
 *  fee's start, and {{FEE_BRACKETS_UNTIL}}, the last bracket month. */
export async function withFeeDates(html: string, env: Pick<Env, "DB" | "FEE_TIERS_FROM" | "FEE_FLAT_FROM">): Promise<string> {
  if (!html.includes("{{FEE_")) return html;
  const flatFrom = await feeFlatFrom(env);
  const b = bracketMonths(env, flatFrom);
  return html
    .replaceAll("{{FEE_FLAT_DATE}}", Number.isFinite(flatFrom) ? switchName(flatFrom) : "the date we announce by email")
    .replaceAll("{{FEE_BRACKETS_UNTIL}}", b?.until ? monthName(b.until) : "the month 30 days after that date");
}

/** The month's fee is checked again (soon): a refund or capture of one of
 *  its payments came in after it was over. Never throws. */
export async function markFeeMonthDue(db: D1Database, companyId: string, mode: StripeMode, month: string, nowMs = Date.now()): Promise<void> {
  const now = new Date(nowMs).toISOString();
  await db
    .prepare(
      `INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at, marks) VALUES (?, ?, ?, 'due', ?, 1)
       ON CONFLICT(company_id, mode, month) DO UPDATE SET state = 'due', due_at = MIN(due_at, excluded.due_at), marks = marks + 1`
    )
    .bind(companyId, mode, month, now)
    .run()
    .catch((e: unknown) => console.error("stripe fee month not marked", companyId, month, String(e).slice(0, 200)));
}
