// The monthly refund that makes OpenPolsia's fee the bracket price
// (fee-tiers.ts). Stripe's Platform pricing tool took 20% of every
// payment; after a month is over, OpenPolsia refunds per company and mode
// what it kept above the brackets: POST /v1/application_fees/<fee>/refunds
// as the platform, the same call that returns the fee on refunds
// (stripe-connect.ts).
//
// Retiring (6 Dec 2026): the fee is a flat 10% from feeFlatFrom on (fee.ts).
// Only the months of fee-tiers.ts bracketMonths are checked: December 2026
// up to the month 30 days after the flat start. In them the bracket fee is
// a ceiling: the month's fee (monthTarget) is the lower of the brackets on
// its whole revenue and the brackets on the payments from before the flat
// start plus 10% of those from it. So payments from before keep the
// brackets, and no month of the notice period costs more than the brackets
// would. Payments that Stripe took at 10% need nothing here unless the
// brackets come lower (above about €1,400 a month), or Stripe still took
// 20% of them. Later months are checked too, by each payment's own fee alone
// (the company's rate and the minimum): what Stripe took above it comes back
// (a deal's rate, a Dashboard rule set wrong); refunds there get their share
// at once and mark the month for another check.
// (A refund of a bracket month's payment is left to that month's check.)
//
// What is owed is read from Stripe every time, never from what we wrote:
// - the month's payments: the company's charges created in that month
//   (UTC), paid, as Stripe has them now; revenue = captured less the
//   refunds that succeeded or that Stripe holds for lack of balance
//   (heldForBalance; another pending one still counts as revenue, and the
//   month is checked again a day later until none is pending), and less
//   lost disputes (like refunds, when lost from the start of that rule;
//   open and won ones count as revenue);
// - what OpenPolsia kept: each payment's application fee less everything
//   refunded of it (fee returns on refunds, earlier rebates, anything), and
//   less what Stripe still has to return for refunds made through the API
//   with refund_application_fee (Stripe may return that later than the
//   refund, so it is never counted as ours to give);
// - every currency in euro cents: euros as they are, another currency at
//   the rate Stripe converted OpenPolsia's fees in it to euros (their
//   balance transactions), else the rate a payment in it settled in euros
//   at. The brackets apply once, to the company's whole month; the bracket
//   fee is split over the currencies in proportion to what was kept in
//   each. A currency without any rate stays at 20% on its own when
//   OpenPolsia kept at least 20% of its revenue in it (each unit of revenue
//   adds at most 20% to the bracket fee, so the others can't be refunded
//   too much); otherwise the whole month stays at 20% (never refunded on a
//   guess);
// - owed = kept less the bracket fee, never below 0, and per fee never
//   more than is left of it (Stripe refuses more too).
// So a check that runs twice, or stops half way (a crash, a Stripe error,
// the call budget), refunds only what is still owed the next time: what
// went back already is no longer kept. A month whose kept fee went up
// again (a refund failed after a rebate) has nothing owed: OpenPolsia
// takes nothing back. Each refund carries metadata[openpolsia_rebate]=
// <month> and an Idempotency-Key built from the fee and what was refunded
// of it before, so two checks at the same moment post it once (the
// table's lease keeps them apart anyway). Stripe answers a key it saw
// again with its first answer, a 500 too, for 24 hours: a refund that
// failed that way goes through once the key is gone (the month is tried
// again every 6 hours), never twice.
//
// A company that sells, or sold, through its founder's own Stripe account
// (stripe-owner.ts) has its payments there read too: those with its tag, or
// placed as its own by an event. Both accounts' payments are one month of the company,
// with the brackets once; another company's on the same account are never
// counted or refunded here.
//
// A refund of a payment from a month that is over (and goes by the
// brackets) doesn't get 20% of it back by itself (stripe-connect.ts,
// stripe-proxy.ts): it marks the month due, and the next check here gives
// back what the lower revenue changes. Each month is also checked a
// second time a week after the first (captures or events that came late).
//
// A month that stays pending for a week (a refund stuck in requires_action,
// a few cents between Stripe's rounding and ours) is finished without
// holding anything back, and noted on /admin/metrics.
//
// An account Stripe says our key can't reach (any more) is left out when our
// own records say it can never have taken a payment (neverPaid): nothing can
// be owed there. Any other one fails, and keeps failing, on /admin/metrics.
//
// The cron (hourly) gives each month at most REBATE_LIMITS.callsPerMonth
// Stripe calls; a month that needs more goes on in the next runs (what was
// refunded stays refunded) after the others. One that makes no progress
// several times is marked failed for /admin/metrics; the admin route
// checks it with more calls.

import type { Env } from "../../platform/types";
import { platformCall, platformKey, getAccount, addRevenue, feeShare, countedLostDisputes, heldForBalance, StripeApiError, STRIPE_MODES, FEE_BY_STRIPE, type StripeAccountRow, type StripeMode } from "./stripe-connect";
import { sharedChargesOf, sharedRead } from "./stripe-owner";
import { bracketFee, bracketMonths, checkedMonth, feeBrackets, feeTiersFrom, inBrackets, isMonth, monthOf, monthRange, previousMonth, STRIPE_FEE_BPS, type BracketMonths } from "./fee-tiers";
import { FEE_BPS, companyFeeBps, feeCurrencyKnown, feeFlatFrom, paymentFee } from "./fee";

/** Per cron run: months checked (live first) and Stripe calls; per month
 *  in a run: Stripe calls; how long a check may take; the wait after a
 *  failure, after running out of calls, and while a refund is pending; how
 *  long a month waits for pending refunds at most; runs out of calls without progress before a month is marked failed; the
 *  day after a month before its first check; the second look (days after
 *  the month); pages of 100 payments a month at most */
export const REBATE_LIMITS = {
  monthsPerRun: 50,
  callsPerRun: 600,
  callsPerMonth: 200,
  leaseMs: 15 * 60_000,
  retryMs: 6 * 3600_000,
  busyRetryMs: 3600_000,
  pendingRetryMs: 24 * 3600_000,
  pendingMaxMs: 7 * 86400_000,
  maxBusyTries: 6,
  graceMs: 24 * 3600_000,
  secondLookDays: 8,
  maxPages: 100
};
/** The admin route's calls for one month, at most (a Worker may make 1,000) */
export const ADMIN_MAX_CALLS = 900;

export interface PlannedRebate {
  fee: string;
  charge: string;
  amount: number;
  /** Refunded of the fee before (as read): part of the Idempotency-Key */
  refundedBefore: number;
}

export interface MonthFee {
  id: string;
  charge: string;
  currency: string;
  /** The account it was paid on, when the month has more than one */
  account?: string;
  /** What OpenPolsia may still give back of it (left, less Stripe's pending share) */
  remaining: number;
  /** amount_refunded as read */
  refunded: number;
  /** A payment from the flat start: its own fee (the company's rate and
   *  minimum, fee.ts paymentFee) on what wasn't refunded, in the fee's
   *  currency; unset when it can't be said (another currency, one without
   *  a known minimum) */
  due?: number;
}

export interface PlanCurrency {
  currency: string;
  /** Payments that settle in it, and their revenue */
  payments: number;
  revenue: number;
  /** Of the revenue: payments from the flat fee's start (fee.ts), and their fee */
  flatRevenue: number;
  flatFee: number;
  /** Fees in it: what was kept, the bracket fee's share, owed */
  kept: number;
  target: number;
  owed: number;
  /** Euro cents per unit */
  eurPerUnit: number | null;
  refunds: PlannedRebate[];
  /** Why this currency alone stays at 20% */
  skipped?: string;
}

export interface MonthPlan {
  /** The month in euro cents (0 when skipped) */
  revenueEur: number;
  /** Of it, payments from the flat fee's start */
  flatRevenueEur: number;
  keptEur: number;
  targetEur: number;
  currencies: PlanCurrency[];
  skipped?: string;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A month's fee in euro cents: the brackets on its whole revenue, or, when
 *  lower, the brackets on the payments from before the flat fee's start
 *  plus the flat fee of those from it (`flatFeeEur`: each payment's fee,
 *  fee.ts paymentFee, on what wasn't refunded; without it 10% of their
 *  revenue). Without flat payments: the brackets. `ceiling` false (a month
 *  after the bracket months): the flat fee alone. */
export function monthTarget(revenueEur: number, flatRevenueEur: number, flatFeeEur?: number, ceiling = true): number {
  const flat = Math.max(0, Math.min(revenueEur, flatRevenueEur));
  const fee = Math.max(0, Math.ceil((flatFeeEur ?? (flat * FEE_BPS) / 10_000) - 1e-9));
  const own = bracketFee(revenueEur - flat) + fee;
  return ceiling ? Math.min(bracketFee(revenueEur), own) : own;
}

/** One company's month: its fee (monthTarget) once on the revenue of all
 *  currencies in euro cents, split over the currencies in proportion to
 *  what was kept in each, and in each currency the fees with the most left
 *  first (fewest calls). `rates`: euro cents per unit. A currency without a
 *  rate stays as Stripe took it on its own when what was kept in it is at
 *  least the most its revenue can add to the month's fee (20% of the part
 *  from before the flat start, the flat fee of the rest), else the whole
 *  month does. A flat payment's `flatFee`: its fee by the company's rate
 *  and minimum on what wasn't refunded (without it, 10% of its revenue).
 *  `ceiling` false: no bracket ceiling (a month after the bracket months).
 *  Pure. */
export function planMonth(input: {
  payments: { currency: string; revenue: number; flat?: boolean; flatFee?: number }[];
  fees: MonthFee[];
  rates: Record<string, number>;
  ceiling?: boolean;
}): MonthPlan {
  const fees = input.fees.filter((f) => Number.isInteger(f.remaining) && f.remaining > 0);
  const cur = new Map<string, PlanCurrency>();
  const line = (c: string) => {
    if (!cur.has(c)) cur.set(c, { currency: c, payments: 0, revenue: 0, flatRevenue: 0, flatFee: 0, kept: 0, target: 0, owed: 0, eurPerUnit: input.rates[c] > 0 ? input.rates[c] : null, refunds: [] });
    return cur.get(c)!;
  };
  for (const p of input.payments) {
    const l = line(p.currency);
    l.payments++;
    l.revenue += Math.max(0, p.revenue);
    if (p.flat) {
      l.flatRevenue += Math.max(0, p.revenue);
      l.flatFee += Math.max(0, p.flatFee ?? (Math.max(0, p.revenue) * FEE_BPS) / 10_000);
    }
  }
  for (const f of fees) line(f.currency).kept += f.remaining;
  const currencies = [...cur.values()].sort((a, b) => (a.currency < b.currency ? -1 : 1));
  for (const l of currencies) l.target = l.kept;
  if (input.ceiling === false) {
    // After the bracket months each payment by its own fee: what is left of
    // a fee above its due comes back, less one unit of rounding per payment
    // (Stripe rounds its own way); a fee without a due is left as it is
    for (const f of fees) {
      if (f.due === undefined || !Number.isFinite(f.due)) continue;
      const owed = Math.max(0, f.remaining - Math.ceil(f.due - 1e-9) - 1);
      if (!(owed > 0)) continue;
      const l = line(f.currency);
      l.owed += owed;
      l.refunds.push({ fee: f.id, charge: f.charge, amount: owed, refundedBefore: f.refunded });
    }
    for (const l of currencies) l.target = l.kept - l.owed;
    const eur = (pick: (l: PlanCurrency) => number) => Math.floor(currencies.reduce((n, l) => n + pick(l) * (l.eurPerUnit || 0), 0) + 1e-9);
    return { revenueEur: eur((l) => l.revenue), flatRevenueEur: eur((l) => l.flatRevenue), keptEur: eur((l) => l.kept), targetEur: eur((l) => l.target), currencies };
  }
  const missing = currencies.filter((l) => l.eurPerUnit === null && (l.revenue > 0 || l.kept > 0));
  // Without a rate a currency's revenue can't join the month. Leaving it out
  // is safe only when it keeps the most it can add: each unit of revenue
  // adds at most 20% to the bracket fee, and one from the flat start at most
  // 10% to the other term, so the month's fee of the rest plus that is never
  // below the month's fee of all
  const unsafe = missing.filter((l) => l.kept * 10_000 < (l.revenue - l.flatRevenue) * STRIPE_FEE_BPS + l.flatFee * 10_000);
  if (unsafe.length) return { revenueEur: 0, flatRevenueEur: 0, keptEur: 0, targetEur: 0, currencies, skipped: `no exchange rate to euros for ${unsafe.map((l) => l.currency).join(", ")}: what Stripe took stands` };
  for (const l of missing) l.skipped = `no exchange rate to euros for ${l.currency}: what Stripe took stands for it`;
  const rated = currencies.filter((l) => l.eurPerUnit !== null);
  // Revenue rounded up (a higher fee), kept rounded down: never more than owed
  const revenueEur = Math.ceil(rated.reduce((n, l) => n + l.revenue * (l.eurPerUnit || 0), 0) - 1e-9);
  const flatRevenueEur = Math.max(0, Math.min(revenueEur, Math.ceil(rated.reduce((n, l) => n + l.flatRevenue * (l.eurPerUnit || 0), 0) - 1e-9)));
  const keptEur = rated.reduce((n, l) => n + l.kept * (l.eurPerUnit || 0), 0);
  const flatFeeEur = rated.reduce((n, l) => n + l.flatFee * (l.eurPerUnit || 0), 0);
  const targetEur = monthTarget(revenueEur, flatRevenueEur, flatFeeEur, true);
  const plan: MonthPlan = { revenueEur, flatRevenueEur, keptEur: Math.floor(keptEur + 1e-9), targetEur, currencies };
  if (!(keptEur > targetEur)) return plan;
  const share = targetEur / keptEur;
  for (const l of rated) {
    l.target = Math.min(l.kept, Math.ceil(l.kept * share - 1e-9));
    l.owed = l.kept - l.target;
    // Each account its part of what was kept on it: after a handover they
    // are two people's (one account, the usual: all of it)
    const its = fees.filter((x) => x.currency === l.currency).sort((a, b) => b.remaining - a.remaining || byId(a, b));
    const accounts = [...new Set(its.map((f) => f.account))];
    let kept = 0;
    let given = 0;
    accounts.forEach((account, i) => {
      const list = its.filter((f) => f.account === account);
      kept += list.reduce((n, f) => n + f.remaining, 0);
      const upTo = i === accounts.length - 1 ? l.owed : Math.floor((l.owed * kept) / l.kept);
      let left = upTo - given;
      given = upTo;
      for (const f of list) {
        if (left <= 0) break;
        const amount = Math.min(f.remaining, left);
        l.refunds.push({ fee: f.id, charge: f.charge, amount, refundedBefore: f.refunded });
        left -= amount;
      }
    });
  }
  return plan;
}

export interface RebateCurrency extends PlanCurrency {
  /** Refunded for the brackets before this check (Stripe's metadata) */
  rebatedBefore: number;
  /** Refunds that went through in this check */
  done: PlannedRebate[];
}

export interface RebateResult {
  month: string;
  mode: StripeMode;
  apply: boolean;
  revenueEur: number;
  /** Of it, payments from the flat fee's start */
  flatRevenueEur: number;
  keptEur: number;
  targetEur: number;
  currencies: RebateCurrency[];
  /** A refund on the month's payments is pending (or Stripe still has to
   *  return its fee share): checked again a day later */
  pending: boolean;
  /** Pending refunds and Stripe's unreturned share were not held back (after a week) */
  released?: boolean;
  /** Its own account can't be reached at Stripe and never took a payment: left out */
  unreachable?: boolean;
  skipped?: string;
  error?: string;
}

/** Ran out of Stripe calls: the month goes on next time. `refunded`: how
 *  many refunds went through before (progress). */
export class RebateBudgetError extends Error {
  constructor(public refunded = 0) {
    super("out of Stripe calls for this month in this run");
  }
}

export interface Budget {
  calls: number;
}

type Call = (...a: Parameters<typeof platformCall>) => Promise<any>;
const PENDING_REFUND = ["pending", "requires_action"];
const objOr = (v: any) => (v && typeof v === "object" ? v : null);

/** Every page of a list (`first`: an embedded list, used when complete). */
async function allOf(call: Call, env: Env, mode: StripeMode, path: string, params: Record<string, unknown>, account?: string, first?: any): Promise<any[]> {
  if (first && Array.isArray(first.data) && !first.has_more) return first.data;
  const out: any[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const list = await call(env, mode, "GET", path, { ...params, limit: 100, ...(after ? { starting_after: after } : {}) }, account ? { account } : {});
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    out.push(...data);
    if (!list?.has_more || !data.length) return out;
    after = String(data[data.length - 1].id);
  }
  throw new Error(`more than 1,000 items at ${path}`);
}

/** Stripe's answer for an account the key has no access to (also every
 *  account's, with another platform's key), not a right the key misses. */
const noAccess = (e: unknown) => e instanceof StripeApiError && e.status === 403 && (e.body?.error?.code === "account_invalid" || /does not have access to account/.test(e.message));

/** By our own records a company's account never took a payment: Stripe's
 *  form never finished and payments never on (the last Stripe told us), no
 *  payment stored in this mode, and none read by an earlier month's check
 *  (one on the founder's own account counts too: rather a failure too many). */
async function neverPaid(db: D1Database, acct: StripeAccountRow): Promise<boolean> {
  if (acct.details_submitted || acct.charges_enabled || acct.onboarded_by_email) return false;
  return !(await db
    .prepare(
      `SELECT 1 AS x FROM stripe_charge WHERE company_id = ?1 AND mode = ?2
       UNION ALL SELECT 1 FROM stripe_fee_rebate WHERE company_id = ?1 AND mode = ?2 LIMIT 1`
    )
    .bind(acct.company_id, acct.mode)
    .first());
}

/** Why a month gets no check (before FEE_TIERS_FROM, or no check at all), or null. */
function notBracketMonth(env: Pick<Env, "FEE_TIERS_FROM">, b: BracketMonths | null, month: string): string | null {
  if (checkedMonth(b, month)) return null;
  return `${month} isn't checked (FEE_TIERS_FROM is ${feeTiersFrom(env) || "not set"}).`;
}

/** One company's month, one mode: read from Stripe, and with `apply` the
 *  refunds made. Throws for a Stripe failure while reading (nothing was
 *  refunded then) and RebateBudgetError when out of calls; a failure while
 *  refunding is in `error`, with what went through before it in `done`. */
export async function rebateMonth(
  env: Env,
  mode: StripeMode,
  companyId: string,
  month: string,
  opts: { apply: boolean; budget?: Budget; nowMs?: number; holdPending?: boolean }
): Promise<RebateResult> {
  if (!isMonth(month)) throw new Error("month is like 2026-12");
  const nowMs = opts.nowMs ?? Date.now();
  if (month >= monthOf(nowMs / 1000)) throw new Error(`${month} isn't over yet.`);
  const flatFrom = await feeFlatFrom(env);
  // The company's rate (its own by agreement, else 10%) for the payments from the flat start
  const bps = await companyFeeBps(env.DB, companyId);
  const months = bracketMonths(env, flatFrom);
  const outside = notBracketMonth(env, months, month);
  if (outside) throw new Error(outside);
  const result: RebateResult = { month, mode, apply: opts.apply, revenueEur: 0, flatRevenueEur: 0, keptEur: 0, targetEur: 0, currencies: [], pending: false };
  const hold = opts.holdPending !== false;
  if (!hold) result.released = true;
  const { start, end } = monthRange(month);
  // Its own account, and the founder's it sold through (only its own payments there)
  const acct = await getAccount(env.DB, companyId, mode);
  const sources: { account: string; its: (ch: any) => boolean }[] = [
    ...(acct ? [{ account: acct.account_id, its: () => true }] : []),
    ...(mode === "live" ? await sharedChargesOf(env.DB, companyId, end) : [])
  ];
  if (!sources.length) return result;
  const budget = opts.budget || { calls: Infinity };
  let refundsDone = 0;
  const call: Call = async (...a) => {
    if (budget.calls <= 0) throw new RebateBudgetError(refundsDone);
    budget.calls--;
    return platformCall(...a);
  };

  // The month's payments with their balance transaction (what they settle
  // in), refunds and OpenPolsia's fee in one list; without the fee when
  // Stripe won't expand it here (then each fee is read on its own)
  const charges: any[] = [];
  const accountOf = new Map<any, string>();
  let expand = ["data.balance_transaction", "data.refunds", "data.application_fee", "data.application_fee.balance_transaction"];
  for (const { account, its } of sources) {
    let after: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= REBATE_LIMITS.maxPages) throw new Error(`more than ${REBATE_LIMITS.maxPages * 100} payments in ${month}`);
      const params = { created: { gte: start, lt: end }, limit: 100, expand, ...(after ? { starting_after: after } : {}) };
      let list: any;
      try {
        list = await call(env, mode, "GET", "/v1/charges", params, { account });
      } catch (e) {
        // Nothing can be owed there: on to the founder's account, if any
        // (only when its first page is refused: payments read are payments)
        if (!after && acct && account === acct.account_id && noAccess(e) && (await neverPaid(env.DB, acct))) {
          console.warn(`stripe fee rebate: account left out, no access and never a payment (${mode} ${month})`, companyId);
          result.unreachable = true;
          break;
        }
        // Any 4xx but a rate limit: the list again without the fee (read on its own then)
        if (!(e instanceof StripeApiError && e.status >= 400 && e.status < 500 && e.status !== 429 && expand.length > 2)) throw e;
        console.warn(`stripe fee rebate: charge list with fees refused (${e.status}), reading fees one by one`, String(e.message).slice(0, 200));
        expand = ["data.balance_transaction", "data.refunds"];
        page--;
        continue;
      }
      const data: any[] = Array.isArray(list?.data) ? list.data : [];
      for (const ch of data) {
        if (!its(ch)) continue;
        charges.push(ch);
        accountOf.set(ch, account);
      }
      if (!list?.has_more || !data.length) break;
      after = String(data[data.length - 1].id);
    }
  }

  const payments: { currency: string; revenue: number; flat: boolean; flatFee?: number }[] = [];
  const fees: MonthFee[] = [];
  const feeObjects = new Map<string, any>();
  const units: Record<string, number> = {};
  const cents: Record<string, number> = {};
  // Fallback rates: payments in a currency that settled in euros
  const chUnits: Record<string, number> = {};
  const chCents: Record<string, number> = {};
  const unmeasured: string[] = [];
  const rebatedBefore: Record<string, number> = {};
  for (const ch of charges) {
    if (!ch || ch.object !== "charge" || typeof ch.id !== "string") continue;
    const account = accountOf.get(ch)!;
    if (typeof ch.livemode === "boolean" && ch.livemode !== (mode === "live")) continue;
    // Only this month's (the list's own filter, checked again)
    if (!(Number(ch.created) >= start && Number(ch.created) < end)) continue;
    const captured = Number.isInteger(ch.amount_captured) ? ch.amount_captured : 0;
    if (!(captured > 0) || !(ch.paid === true || ch.status === "succeeded")) continue;
    // Refunds: only those that went through, or wait for our fee
    // (heldForBalance); one pending keeps the month open
    const refunds: any[] =
      Number(ch.amount_refunded) > 0 || objOr(ch.refunds)?.data?.length ? await allOf(call, env, mode, "/v1/refunds", { charge: ch.id }, account, objOr(ch.refunds)) : [];
    let refunded = 0;
    for (const r of refunds) {
      if ((r?.status === "succeeded" || heldForBalance(r)) && Number.isInteger(r.amount)) refunded += r.amount;
      if (PENDING_REFUND.includes(r?.status)) result.pending = true;
    }
    let lost = 0;
    // Lost disputes count like refunds (fee-tiers.ts): those lost from the
    // start of that rule (stripe-connect.ts: countedLostDisputes)
    if (ch.disputed) {
      const lostList = (await allOf(call, env, mode, "/v1/disputes", { charge: ch.id }, account)).filter((d) => d?.status === "lost" && typeof d.id === "string" && Number.isInteger(d.amount));
      const counted = await countedLostDisputes(env, companyId, mode, lostList.map((d) => String(d.id)));
      for (const d of lostList) if (counted.has(d.id)) lost += d.amount;
    }
    const net = Math.max(0, captured - Math.min(captured, refunded + lost));
    const chCur = String(ch.currency || "").toLowerCase();
    const bt = objOr(ch.balance_transaction);
    const currency = String(bt?.currency || chCur).toLowerCase();
    // Revenue in the currency it settles in: exact when it is the payment's own
    if (chCur && chCur !== "eur" && currency === "eur" && Number.isInteger(bt?.amount) && bt.amount > 0) {
      chUnits[chCur] = (chUnits[chCur] || 0) + captured;
      chCents[chCur] = (chCents[chCur] || 0) + bt.amount;
    }
    // From the flat fee's start: its fee (the company's rate, at least the
    // minimum, fee.ts paymentFee) on the part not refunded, in the month's
    // fee, unless the brackets come lower
    const flat = Number(ch.created) >= flatFrom;
    const ownFee = flat ? (paymentFee(captured, chCur, bps) * net) / captured : undefined;
    if (currency === chCur) payments.push({ currency, revenue: net, flat, flatFee: ownFee });
    else if (bt && Number.isInteger(bt.amount) && bt.amount > 0)
      payments.push({ currency, revenue: Math.round((bt.amount * net) / captured), flat, flatFee: ownFee === undefined ? undefined : (ownFee * bt.amount) / captured });
    else unmeasured.push(ch.id);
    // OpenPolsia's fee on it, as the platform
    const feeId = typeof ch.application_fee === "string" ? ch.application_fee : typeof ch.application_fee?.id === "string" ? ch.application_fee.id : null;
    if (!feeId) continue;
    if (!/^fee_[A-Za-z0-9_]+$/.test(feeId)) throw new Error(`charge ${ch.id} has an odd fee id`);
    let fee = objOr(ch.application_fee)?.object === "application_fee" ? ch.application_fee : null;
    if (!fee) fee = await call(env, mode, "GET", `/v1/application_fees/${feeId}`, { expand: ["balance_transaction"] });
    const feeAccount = typeof fee?.account === "string" ? fee.account : fee?.account?.id;
    const feeCharge = typeof fee?.charge === "string" ? fee.charge : fee?.charge?.id;
    // Only a fee of this account, for this charge (another counts as none: its revenue stays in)
    if (feeAccount !== account || feeCharge !== ch.id || !Number.isInteger(fee?.amount) || !Number.isInteger(Number(fee?.amount_refunded ?? 0))) continue;
    const feeCur = String(fee.currency || "").toLowerCase();
    const feeRefunded = Number(fee.amount_refunded) || 0;
    // The fee's own refunds, read only when some of it was refunded
    const feeRefunds = feeRefunded > 0 ? await allOf(call, env, mode, `/v1/application_fees/${fee.id}/refunds`, {}, undefined, objOr(fee.refunds)) : [];
    const ours = feeRefunds.reduce((n, fr) => n + (fr?.metadata?.openpolsia_refund || fr?.metadata?.openpolsia_dispute || fr?.metadata?.openpolsia_rebate ? Number(fr.amount) || 0 : 0), 0);
    for (const fr of feeRefunds) if (fr?.metadata?.openpolsia_rebate === month) rebatedBefore[feeCur] = (rebatedBefore[feeCur] || 0) + (Number(fr.amount) || 0);
    // Refunds made through the API: Stripe returns their share of the fee,
    // maybe later than the refund. What it hasn't returned yet isn't ours to give
    let total = 0;
    let stripeOwes = 0;
    for (const r of [...refunds].sort((a, b) => Number(a.created) - Number(b.created) || byId(a, b))) {
      if (r?.status !== "succeeded" && !PENDING_REFUND.includes(r?.status)) continue;
      const before = feeShare(fee.amount, captured, total);
      total += Number(r.amount) || 0;
      if (r?.metadata?.openpolsia_fee === FEE_BY_STRIPE) stripeOwes += feeShare(fee.amount, captured, total) - before;
    }
    const stripePending = hold ? Math.max(0, stripeOwes - Math.max(0, feeRefunded - ours)) : 0;
    if (Math.max(0, stripeOwes - Math.max(0, feeRefunded - ours)) > 1) result.pending = true;
    // Its due: the payment's own fee, when it is in the fee's currency and that currency's minimum is known (fee.ts FEE_MIN)
    const due = ownFee !== undefined && feeCur === chCur && feeCurrencyKnown(chCur) ? ownFee : undefined;
    fees.push({ id: String(fee.id), charge: ch.id, currency: feeCur, account, remaining: Math.max(0, fee.amount - feeRefunded - stripePending), refunded: feeRefunded, ...(due !== undefined ? { due } : {}) });
    feeObjects.set(String(fee.id), fee);
    // The rate to euros: what OpenPolsia's fee became in its euro balance
    if (feeCur !== "eur") {
      const fbt = objOr(fee.balance_transaction);
      if (fbt && String(fbt.currency).toLowerCase() === "eur" && Number.isInteger(fbt.amount) && fbt.amount > 0 && fee.amount > 0) {
        units[feeCur] = (units[feeCur] || 0) + fee.amount;
        cents[feeCur] = (cents[feeCur] || 0) + fbt.amount;
      }
    }
  }
  // A currency with fees but no expanded balance transaction: one read
  for (const f of fees) {
    if (f.currency === "eur" || units[f.currency]) continue;
    const fee = feeObjects.get(f.id);
    if (typeof fee?.balance_transaction !== "string" || !(fee.amount > 0)) continue;
    const fbt = await call(env, mode, "GET", `/v1/balance_transactions/${fee.balance_transaction}`);
    if (String(fbt?.currency).toLowerCase() === "eur" && Number.isInteger(fbt.amount) && fbt.amount > 0) {
      units[f.currency] = fee.amount;
      cents[f.currency] = fbt.amount;
    }
  }
  const rates: Record<string, number> = { eur: 1 };
  for (const c of Object.keys(units)) if (units[c] > 0 && cents[c] > 0) rates[c] = cents[c] / units[c];
  for (const c of Object.keys(chUnits)) if (!rates[c] && chUnits[c] > 0 && chCents[c] > 0) rates[c] = chCents[c] / chUnits[c];

  // A bracket month: the brackets as a ceiling; later ones each payment's own fee alone
  const plan = planMonth({ payments, fees, rates, ceiling: inBrackets(months, month) });
  result.revenueEur = plan.revenueEur;
  result.flatRevenueEur = plan.flatRevenueEur;
  result.keptEur = plan.keptEur;
  result.targetEur = plan.targetEur;
  result.skipped = unmeasured.length ? `payments not measurable in what they settle in (${unmeasured.slice(0, 3).join(", ")}): what Stripe took stands` : plan.skipped;
  result.currencies = plan.currencies.map((l) => ({ ...l, rebatedBefore: rebatedBefore[l.currency] || 0, done: [] }));
  if (result.skipped) for (const l of result.currencies) Object.assign(l, { target: l.kept, owed: 0, refunds: [] });
  if (!opts.apply) return result;

  // The refunds, then what the dashboard and the table show
  let outOfCalls = false;
  for (const line of result.currencies) {
    for (const r of line.refunds) {
      if (budget.calls <= 0) {
        outOfCalls = true;
        break;
      }
      try {
        await call(
          env,
          mode,
          "POST",
          `/v1/application_fees/${r.fee}/refunds`,
          { amount: r.amount, metadata: { openpolsia_rebate: month, openpolsia_company: companyId } },
          { idempotencyKey: `openpolsia-fee-rebate-${r.fee}-${r.refundedBefore}` }
        );
        line.done.push(r);
        refundsDone++;
      } catch (e) {
        result.error =
          e instanceof StripeApiError ? `Stripe answered ${e.status} for ${r.fee}: ${e.message}` : `${r.fee}: ${String((e as Error)?.message || e).slice(0, 200)}`;
        break;
      }
    }
    if (result.error || outOfCalls) break;
  }
  const now = new Date(nowMs).toISOString();
  // The fee where the charge didn't say it (no application_fee_amount on it):
  // the dashboard and /admin/metrics read it from here
  for (const fee of feeObjects.values()) {
    const charge = typeof fee?.charge === "string" ? fee.charge : fee?.charge?.id;
    if (charge && Number.isInteger(fee?.amount))
      await env.DB.prepare("UPDATE stripe_charge SET fee = ? WHERE charge_id = ? AND company_id = ? AND fee IS NULL").bind(fee.amount, charge, companyId).run().catch(() => null);
  }
  // A deleted company's fee still goes back (to the founder's account), but nothing of its payments is stored again
  const gone = !(await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(companyId).first());
  for (const line of result.currencies) {
    const done = line.done.reduce((n, r) => n + r.amount, 0);
    await env.DB.prepare(
      `INSERT INTO stripe_fee_rebate (company_id, mode, month, currency, payments, revenue, kept, target, rebated, skipped, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id, mode, month, currency) DO UPDATE SET payments = excluded.payments, revenue = excluded.revenue, kept = excluded.kept,
         target = excluded.target, rebated = excluded.rebated, skipped = excluded.skipped, at = excluded.at`
    )
      .bind(companyId, mode, month, line.currency, line.payments, line.revenue, line.kept - done, line.target, line.rebatedBefore + done, result.skipped || line.skipped || null, now)
      .run();
    // The dashboard's rows: the fee less what was refunded of it
    for (const r of gone ? [] : line.done) {
      const ch = charges.find((c) => c.id === r.charge);
      if (ch) await addRevenue(env.DB, companyId, mode, { type: "charge.updated", data: { object: ch } }).catch(() => null);
      await env.DB.prepare("UPDATE stripe_charge SET fee_refunded = MAX(fee_refunded, ?), updated_at = ? WHERE charge_id = ? AND company_id = ?")
        .bind(r.refundedBefore + r.amount, now, r.charge, companyId)
        .run()
        .catch((e: unknown) => console.error("stripe fee rebate not stored on the charge", String(e).slice(0, 200)));
    }
  }
  // The rest of the refunds next time (read again from Stripe then)
  if (outOfCalls) throw new RebateBudgetError(refundsDone);
  return result;
}

// ---------- One month's row (the cron and the admin route) ----------

const iso = (ms: number) => new Date(ms).toISOString();
const errorText = (e: unknown) => (e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e).slice(0, 300));

export type RowOutcome = "done" | "due" | "pending" | "busy" | "failed" | "locked";

/** Check one company's month with the row's lease, and bring the row up to
 *  date: done (or due for its second look, or again when marked while it
 *  ran), pending (a refund pending: again in a day), busy (out of calls:
 *  again in an hour, after the others; failed after maxBusyTries without
 *  progress when it had the whole allotment), failed (again in 6 hours),
 *  locked (another check holds the lease). */
export async function checkMonth(
  env: Env,
  key: { companyId: string; mode: StripeMode; month: string },
  opts: { nowMs?: number; budget: Budget; fullAllotment: boolean; limits?: typeof REBATE_LIMITS }
): Promise<{ outcome: RowOutcome; result?: RebateResult; error?: string }> {
  const limits = opts.limits || REBATE_LIMITS;
  const nowMs = opts.nowMs ?? Date.now();
  const k = [key.companyId, key.mode, key.month];
  // A row for the admin route's month too
  await env.DB.prepare("INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at) VALUES (?, ?, ?, 'due', ?) ON CONFLICT(company_id, mode, month) DO NOTHING")
    .bind(...k, iso(nowMs))
    .run();
  const claimed = await env.DB.prepare("UPDATE stripe_fee_month SET lease_until = ? WHERE company_id = ? AND mode = ? AND month = ? AND (lease_until IS NULL OR lease_until < ?)")
    .bind(iso(nowMs + limits.leaseMs), ...k, iso(nowMs))
    .run();
  if (!claimed.meta?.changes) return { outcome: "locked" };
  const row = await env.DB.prepare("SELECT marks, tries, pending_since FROM stripe_fee_month WHERE company_id = ? AND mode = ? AND month = ?")
    .bind(...k)
    .first<{ marks: number; tries: number; pending_since: string | null }>();
  const marks = Number(row?.marks) || 0;
  const where = "WHERE company_id = ? AND mode = ? AND month = ?";
  // Pending for a week: finished without holding anything back
  const since = row?.pending_since ? Date.parse(row.pending_since) : NaN;
  const holdPending = !(nowMs - since >= limits.pendingMaxMs);
  let result: RebateResult;
  try {
    result = await rebateMonth(env, key.mode, key.companyId, key.month, { apply: true, budget: opts.budget, nowMs, holdPending });
  } catch (e) {
    if (e instanceof RebateBudgetError) {
      const stuck = e.refunded === 0 && opts.fullAllotment;
      const tries = (Number(row?.tries) || 0) + (stuck ? 1 : 0);
      if (tries >= limits.maxBusyTries) {
        const why = `needs more than ${limits.callsPerMonth} Stripe calls (${tries} runs without progress): check it with the admin route`;
        await env.DB.prepare(`UPDATE stripe_fee_month SET state = 'error', error = ?, tries = ?, due_at = ?, lease_until = NULL, checked_at = ? ${where}`)
          .bind(why, tries, iso(nowMs + limits.retryMs), iso(nowMs), ...k)
          .run();
        return { outcome: "failed", error: why };
      }
      // The others first; what went back stays
      await env.DB.prepare(`UPDATE stripe_fee_month SET tries = ?, due_at = ?, lease_until = NULL, checked_at = ? ${where}`)
        .bind(stuck ? tries : 0, iso(nowMs + limits.busyRetryMs), iso(nowMs), ...k)
        .run();
      return { outcome: "busy" };
    }
    const why = errorText(e);
    await env.DB.prepare(`UPDATE stripe_fee_month SET state = 'error', error = ?, due_at = ?, lease_until = NULL, checked_at = ? ${where}`)
      .bind(why.slice(0, 500), iso(nowMs + limits.retryMs), iso(nowMs), ...k)
      .run();
    return { outcome: "failed", error: why };
  }
  if (result.error) {
    await env.DB.prepare(`UPDATE stripe_fee_month SET state = 'error', error = ?, tries = 0, due_at = ?, lease_until = NULL, checked_at = ? ${where}`)
      .bind(result.error.slice(0, 500), iso(nowMs + limits.retryMs), iso(nowMs), ...k)
      .run();
    return { outcome: "failed", result, error: result.error };
  }
  if (result.pending && holdPending) {
    // Again in a day, or at once when it was marked while this ran
    await env.DB.prepare(
      `UPDATE stripe_fee_month SET state = 'due', error = NULL, note = NULL, tries = 0, lease_until = NULL, checked_at = ?, pending_since = COALESCE(pending_since, ?),
         due_at = CASE WHEN marks != ? THEN MIN(due_at, ?) ELSE ? END ${where}`
    )
      .bind(iso(nowMs), iso(nowMs), marks, iso(nowMs), iso(nowMs + limits.pendingRetryMs), ...k)
      .run();
    return { outcome: "pending", result };
  }
  // Still pending after a week: noted; pending_since stays so later checks don't hold back either
  const note = result.pending
    ? `refunds or Stripe's fee return still pending since ${String(row?.pending_since).slice(0, 10)}: finished without waiting (revenue counts them as paid)`
    : null;
  // Done, unless it was marked due while it ran; the first check gets a
  // second one a week after the month
  const second = iso(Math.max(nowMs + 3600_000, (monthRange(key.month).end + limits.secondLookDays * 86400) * 1000));
  await env.DB.prepare(
    `UPDATE stripe_fee_month SET runs = runs + 1, checked_at = ?, error = NULL, tries = 0, lease_until = NULL, note = ?,
       pending_since = CASE WHEN ? IS NULL THEN NULL ELSE pending_since END,
       state = CASE WHEN marks != ? THEN 'due' WHEN runs + 1 < 2 THEN 'due' ELSE 'done' END,
       due_at = CASE WHEN marks != ? THEN MIN(due_at, ?) WHEN runs + 1 < 2 THEN ? ELSE due_at END
     ${where}`
  )
    .bind(iso(nowMs), note, note, marks, marks, iso(nowMs), second, ...k)
    .run();
  const after = await env.DB.prepare(`SELECT state FROM stripe_fee_month ${where}`).bind(...k).first<{ state: string }>();
  return { outcome: after?.state === "done" ? "done" : "due", result };
}

/** The admin route: a dry run (no lease, nothing written), or the check with
 *  the lease and up to `calls` Stripe calls, which also clears a failed row. */
export async function adminRebateMonth(
  env: Env,
  companyId: string,
  mode: StripeMode,
  month: string,
  opts: { apply: boolean; calls?: number; nowMs?: number }
): Promise<{ outcome?: RowOutcome; result?: RebateResult; error?: string }> {
  const calls = Math.max(1, Math.min(ADMIN_MAX_CALLS, Math.floor(opts.calls || REBATE_LIMITS.callsPerMonth)));
  if (!opts.apply) {
    try {
      return { result: await rebateMonth(env, mode, companyId, month, { apply: false, budget: { calls }, nowMs: opts.nowMs }) };
    } catch (e) {
      return { error: e instanceof RebateBudgetError ? `needs more than ${calls} Stripe calls: pass a higher calls` : errorText(e) };
    }
  }
  // The same checks as the dry run before a row is made
  if (!isMonth(month)) return { error: "month is like 2026-12" };
  const nowMs = opts.nowMs ?? Date.now();
  if (month >= monthOf(nowMs / 1000)) return { error: `${month} isn't over yet.` };
  const outside = notBracketMonth(env, await feeBrackets(env), month);
  if (outside) return { error: outside };
  const r = await checkMonth(env, { companyId, mode, month }, { nowMs, budget: { calls }, fullAllotment: false });
  return r.outcome === "busy" ? { ...r, error: `needs more than ${calls} Stripe calls: what went back stays; pass a higher calls` } : r;
}

// ---------- The cron ----------

/** The hourly cron: months that are over get a row per connected account
 *  (a day after they end), and due rows are checked, live first, each with
 *  at most callsPerMonth calls. Every month from FEE_TIERS_FROM on
 *  (fee-tiers.ts checkedMonth: the bracket months with the brackets as a
 *  ceiling, later ones by each payment's own fee); none without it. */
export async function runFeeRebates(env: Env, nowMs = Date.now(), limits = REBATE_LIMITS): Promise<{ checked: number; refunded: number; errors: number; busy: number }> {
  const out = { checked: 0, refunded: 0, errors: 0, busy: 0 };
  const b = await feeBrackets(env);
  if (!b) return out;
  const { from } = b;
  const modes = STRIPE_MODES.filter((m) => platformKey(env, m));
  if (!modes.length) return out;
  // Months over for a day, from FEE_TIERS_FROM on, at most a year back
  const months: string[] = [];
  for (let m = previousMonth(monthOf(nowMs / 1000)); m >= from && months.length < 12; m = previousMonth(m)) {
    if (nowMs >= monthRange(m).end * 1000 + limits.graceMs) months.push(m);
  }
  for (const mode of modes) {
    for (const m of months) {
      await env.DB.prepare(
        `INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at) SELECT company_id, mode, ?, 'due', ? FROM stripe_account WHERE mode = ?
         ON CONFLICT(company_id, mode, month) DO NOTHING`
      )
        .bind(m, iso(monthRange(m).end * 1000 + limits.graceMs), mode)
        .run();
      // ... and per company that sold through its founder's account that
      // month, or had a link there (deleted since, too: the fee is the founder's;
      // moved: the company its sales moved to)
      if (mode !== "live") continue;
      await sharedRead(
        () =>
          env.DB.prepare(
            `INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at)
             SELECT company_id, 'live', ?1, 'due', ?2 FROM stripe_shared_link WHERE link_id IS NOT NULL AND created_at < ?3 AND (off_at IS NULL OR off_at >= ?4)
             UNION SELECT company_id, 'live', ?1, 'due', ?2 FROM stripe_shared_company WHERE moved_to IS NULL AND confirmed_at < ?3 AND (ended_at IS NULL OR ended_at >= ?4)
             ON CONFLICT(company_id, mode, month) DO NOTHING`
          )
            .bind(m, iso(monthRange(m).end * 1000 + limits.graceMs), iso(monthRange(m).end * 1000), iso(monthRange(m).start * 1000))
            .run(),
        null as any
      );
    }
  }
  // Only rows this run can check (a month from FEE_TIERS_FROM on, a mode with a key)
  const { results } = await env.DB.prepare(
    `SELECT company_id, mode, month FROM stripe_fee_month
     WHERE state != 'done' AND due_at <= ? AND (lease_until IS NULL OR lease_until < ?) AND month >= ? AND mode IN (${modes.map(() => "?").join(", ")})
     ORDER BY mode = 'live' DESC, due_at LIMIT ?`
  )
    .bind(iso(nowMs), iso(nowMs), from, ...modes, limits.monthsPerRun)
    .all<{ company_id: string; mode: StripeMode; month: string }>();
  let left = limits.callsPerRun;
  for (const row of results || []) {
    if (left <= 0) break;
    const allotment = Math.min(limits.callsPerMonth, left);
    const budget: Budget = { calls: allotment };
    const r = await checkMonth(env, { companyId: row.company_id, mode: row.mode, month: row.month }, { nowMs, budget, fullAllotment: allotment === limits.callsPerMonth, limits });
    left -= allotment - budget.calls;
    if (r.outcome === "locked") continue;
    out.checked++;
    if (r.result) for (const c of r.result.currencies) out.refunded += c.done.length;
    if (r.outcome === "busy") out.busy++;
    if (r.outcome === "failed") {
      out.errors++;
      console.error(`stripe fee rebate failed (${row.mode} ${row.month})`, row.company_id, String(r.error).slice(0, 200));
    }
  }
  return out;
}

export interface FeeMonthProblem {
  company_id: string;
  mode: StripeMode;
  month: string;
  error: string | null;
  checked_at: string | null;
}
/** Months whose check failed (tried again every 6 hours), and months
 *  finished after a week of pending refunds (for /admin/metrics). */
export async function feeRebateProblems(db: D1Database): Promise<FeeMonthProblem[]> {
  const { results } = await db
    .prepare(
      `SELECT company_id, mode, month, CASE WHEN state = 'error' THEN error ELSE note END AS error, checked_at FROM stripe_fee_month
       WHERE state = 'error' OR note IS NOT NULL ORDER BY month DESC LIMIT 50`
    )
    .all<FeeMonthProblem>();
  return results || [];
}
