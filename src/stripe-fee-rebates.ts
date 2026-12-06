// The monthly refund that makes OpenPolsia's fee the bracket price
// (fee-tiers.ts). Stripe's Platform pricing tool takes 20% of every
// payment; after a month is over, OpenPolsia refunds per company, mode and
// currency what it kept above the brackets: POST
// /v1/application_fees/<fee>/refunds as the platform, the same call that
// returns the fee on refunds (stripe-connect.ts).
//
// What is owed is read from Stripe every time, never from what we wrote:
// - the month's payments: the company's charges created in that month
//   (UTC), paid, as Stripe has them now; revenue = captured less refunded;
// - what OpenPolsia kept: each payment's application fee less everything
//   refunded of it (fee returns on refunds, earlier rebates, anything);
// - owed = kept less the bracket fee on the revenue, never below 0, and
//   per fee never more than is left of it (Stripe refuses more too).
// So a check that runs twice, or stops half way (a crash, a Stripe error,
// the call budget), refunds only what is still owed the next time: what
// went back already is no longer kept. Each refund carries
// metadata[openpolsia_rebate]=<month> and an Idempotency-Key built from
// the fee and what was refunded of it before, so two checks at the same
// moment post it once (the table's lease keeps them apart anyway). Stripe
// answers a key it saw again with its first answer, a 500 too, for 24
// hours: a refund that failed that way goes through once the key is gone
// (the month is tried again every 6 hours), never twice.
//
// A refund of a payment from a month that is over (and goes by the
// brackets) doesn't get 20% of it back by itself (stripe-connect.ts,
// stripe-proxy.ts): it marks the month due, and the next check here gives
// back what the lower revenue changes. Each month is also checked a
// second time a week after the first (captures or events that came late).
//
// Disputes: a lost dispute isn't a refund; Stripe keeps OpenPolsia's fee
// on it, and the revenue counts as paid (as before the brackets).

import type { Env } from "./types";
import { platformCall, platformKey, getAccount, addRevenue, StripeApiError, STRIPE_MODES, type StripeMode } from "./stripe-connect";
import { bracketFee, feeTiersFrom, isMonth, monthOf, monthRange, previousMonth } from "./fee-tiers";

/** Per cron run: months checked (live first) and Stripe calls; how long a
 *  check may take, the wait after a failure, the day after a month before
 *  its first check, the second look (days after the month), pages of 100
 *  payments a month at most */
export const REBATE_LIMITS = { monthsPerRun: 50, callsPerRun: 300, leaseMs: 15 * 60_000, retryMs: 6 * 3600_000, graceMs: 24 * 3600_000, secondLookDays: 8, maxPages: 40 };

export interface PlannedRebate {
  fee: string;
  charge: string;
  amount: number;
  /** Refunded of the fee before (as read): part of the Idempotency-Key */
  refundedBefore: number;
}

/** What to refund for one currency of a month: kept less the bracket fee,
 *  from the fees with the most left first (fewest calls). Pure. */
export function planRebate(input: { revenue: number; eurPerUnit: number; fees: { id: string; charge: string; remaining: number; refunded: number }[] }): {
  kept: number;
  target: number;
  owed: number;
  refunds: PlannedRebate[];
} {
  const fees = input.fees.filter((f) => Number.isInteger(f.remaining) && f.remaining > 0);
  const kept = fees.reduce((n, f) => n + f.remaining, 0);
  const target = bracketFee(Math.max(0, input.revenue), input.eurPerUnit);
  const owed = Math.max(0, kept - target);
  const refunds: PlannedRebate[] = [];
  let left = owed;
  for (const f of [...fees].sort((a, b) => b.remaining - a.remaining || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (left <= 0) break;
    const amount = Math.min(f.remaining, left);
    refunds.push({ fee: f.id, charge: f.charge, amount, refundedBefore: f.refunded });
    left -= amount;
  }
  return { kept, target, owed, refunds };
}

export interface RebateCurrency {
  currency: string;
  payments: number;
  revenue: number;
  /** Fees less what was refunded of them, before this check */
  kept: number;
  target: number;
  /** Owed now (before this check's refunds) */
  owed: number;
  /** Euro cents per unit (1 for euros), null when there is no rate */
  eurPerUnit: number | null;
  /** Refunded for the brackets before this check (Stripe's metadata) */
  rebatedBefore: number;
  refunds: PlannedRebate[];
  /** Refunds that went through in this check */
  done: PlannedRebate[];
  /** Payments left out: their fee is in another currency than they settle in */
  leftOut: number;
  skipped?: string;
}

export interface RebateResult {
  month: string;
  mode: StripeMode;
  apply: boolean;
  currencies: RebateCurrency[];
  error?: string;
}

/** Ran out of Stripe calls for this cron run: the month stays due. */
export class RebateBudgetError extends Error {}

interface Budget {
  calls: number;
}

/** One company's month, one mode: read from Stripe, and with `apply` the
 *  refunds made. Throws for a Stripe failure while reading (nothing was
 *  refunded then); a failure while refunding is in `error`, with what went
 *  through before it in `done`. */
export async function rebateMonth(
  env: Env,
  mode: StripeMode,
  companyId: string,
  month: string,
  opts: { apply: boolean; budget?: Budget; nowMs?: number }
): Promise<RebateResult> {
  if (!isMonth(month)) throw new Error("month is like 2026-12");
  const nowMs = opts.nowMs ?? Date.now();
  if (month >= monthOf(nowMs / 1000)) throw new Error(`${month} isn't over yet.`);
  const from = feeTiersFrom(env);
  if (!from || month < from) throw new Error(`${month} doesn't go by the brackets (FEE_TIERS_FROM is ${from || "not set"}).`);
  const acct = await getAccount(env.DB, companyId, mode);
  const result: RebateResult = { month, mode, apply: opts.apply, currencies: [] };
  if (!acct) return result;
  const budget = opts.budget || { calls: Infinity };
  const call = async (...a: Parameters<typeof platformCall>) => {
    if (budget.calls <= 0) throw new RebateBudgetError("out of Stripe calls for this run");
    budget.calls--;
    return platformCall(...a);
  };
  const { start, end } = monthRange(month);

  // The month's payments, with their balance transaction (what they settle in)
  const charges: any[] = [];
  let after: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= REBATE_LIMITS.maxPages) throw new Error(`more than ${REBATE_LIMITS.maxPages * 100} payments in ${month}: check it with the admin route`);
    const list = await call(
      env,
      mode,
      "GET",
      "/v1/charges",
      { created: { gte: start, lt: end }, limit: 100, expand: ["data.balance_transaction"], ...(after ? { starting_after: after } : {}) },
      { account: acct.account_id }
    );
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    charges.push(...data);
    if (!list?.has_more || !data.length) break;
    after = String(data[data.length - 1].id);
  }

  type Row = { charge: any; currency: string; revenue: number; fee: any | null };
  const groups = new Map<string, { rows: Row[]; leftOut: number }>();
  const group = (c: string) => groups.get(c) || (groups.set(c, { rows: [], leftOut: 0 }), groups.get(c)!);
  for (const ch of charges) {
    if (!ch || ch.object !== "charge" || typeof ch.id !== "string") continue;
    if (typeof ch.livemode === "boolean" && ch.livemode !== (mode === "live")) continue;
    // Only this month's (the list's own filter, checked again)
    if (!(Number(ch.created) >= start && Number(ch.created) < end)) continue;
    const captured = Number.isInteger(ch.amount_captured) ? ch.amount_captured : 0;
    if (!(captured > 0) || !(ch.paid === true || ch.status === "succeeded")) continue;
    const refunded = Math.min(captured, Math.max(0, Number(ch.amount_refunded) || 0));
    const chCur = String(ch.currency || "").toLowerCase();
    const bt = ch.balance_transaction && typeof ch.balance_transaction === "object" ? ch.balance_transaction : null;
    const currency = String(bt?.currency || chCur).toLowerCase();
    if (!currency) continue;
    // Revenue in the currency it settles in: exact when it is the payment's own
    let revenue: number;
    if (currency === chCur) revenue = captured - refunded;
    else if (bt && Number.isInteger(bt.amount) && bt.amount > 0) revenue = Math.round((bt.amount * (captured - refunded)) / captured);
    else continue;
    // OpenPolsia's fee on it, as the platform (with its own balance transaction: the rate to euros)
    const feeId = typeof ch.application_fee === "string" ? ch.application_fee : typeof ch.application_fee?.id === "string" ? ch.application_fee.id : null;
    let fee: any = null;
    if (feeId) {
      if (!/^fee_[A-Za-z0-9_]+$/.test(feeId)) throw new Error(`charge ${ch.id} has an odd fee id`);
      fee = await call(env, mode, "GET", `/v1/application_fees/${feeId}`, { expand: ["balance_transaction"] });
      const feeAccount = typeof fee?.account === "string" ? fee.account : fee?.account?.id;
      const feeCharge = typeof fee?.charge === "string" ? fee.charge : fee?.charge?.id;
      // Only a fee of this account, for this charge
      if (feeAccount !== acct.account_id || feeCharge !== ch.id || !Number.isInteger(fee?.amount)) fee = null;
    }
    const g = group(currency);
    // A fee in another currency than the payment settles in can't be
    // weighed against its revenue: the payment is left out (its fee stays)
    if (fee && String(fee.currency || "").toLowerCase() !== currency) {
      g.leftOut++;
      continue;
    }
    g.rows.push({ charge: ch, currency, revenue, fee });
  }

  for (const [currency, g] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const withFee = g.rows.filter((r) => r.fee);
    // Euro cents per unit: 1 for euros, else the rate Stripe converted
    // OpenPolsia's fees to euros at (their balance transactions)
    let eurPerUnit: number | null = currency === "eur" ? 1 : null;
    if (eurPerUnit === null) {
      let units = 0;
      let cents = 0;
      for (const r of withFee) {
        const bt = r.fee.balance_transaction;
        if (bt && typeof bt === "object" && String(bt.currency).toLowerCase() === "eur" && Number.isInteger(bt.amount) && bt.amount > 0 && r.fee.amount > 0) {
          units += r.fee.amount;
          cents += bt.amount;
        }
      }
      if (units > 0 && cents > 0) eurPerUnit = cents / units;
    }
    // What went back for the brackets before (all checks of this month)
    let rebatedBefore = 0;
    for (const r of withFee) rebatedBefore += await rebatedFor(r.fee, month, call, env, mode);
    const fees = withFee.map((r) => ({
      id: String(r.fee.id),
      charge: String(r.charge.id),
      remaining: Math.max(0, r.fee.amount - (Number(r.fee.amount_refunded) || 0)),
      refunded: Number(r.fee.amount_refunded) || 0
    }));
    const revenue = g.rows.reduce((n, r) => n + r.revenue, 0);
    const line: RebateCurrency = {
      currency,
      payments: g.rows.length,
      revenue,
      kept: fees.reduce((n, f) => n + f.remaining, 0),
      target: 0,
      owed: 0,
      eurPerUnit,
      rebatedBefore,
      refunds: [],
      done: [],
      leftOut: g.leftOut
    };
    if (eurPerUnit === null) {
      line.skipped = withFee.length ? "no exchange rate to euros for this currency: Stripe's 20% stands" : undefined;
      line.target = line.kept;
    } else {
      const plan = planRebate({ revenue, eurPerUnit, fees });
      line.target = plan.target;
      line.owed = plan.owed;
      line.refunds = plan.refunds;
    }
    result.currencies.push(line);
  }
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
      } catch (e) {
        result.error =
          e instanceof StripeApiError ? `Stripe answered ${e.status} for ${r.fee}: ${e.message}` : `${r.fee}: ${String((e as Error)?.message || e).slice(0, 200)}`;
        break;
      }
    }
    if (result.error || outOfCalls) break;
  }
  const now = new Date(nowMs).toISOString();
  for (const line of result.currencies) {
    const done = line.done.reduce((n, r) => n + r.amount, 0);
    await env.DB.prepare(
      `INSERT INTO stripe_fee_rebate (company_id, mode, month, currency, payments, revenue, kept, target, rebated, skipped, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id, mode, month, currency) DO UPDATE SET payments = excluded.payments, revenue = excluded.revenue, kept = excluded.kept,
         target = excluded.target, rebated = excluded.rebated, skipped = excluded.skipped, at = excluded.at`
    )
      .bind(companyId, mode, month, line.currency, line.payments, line.revenue, line.kept - done, line.target, line.rebatedBefore + done, line.skipped || null, now)
      .run();
    // The dashboard's rows: the fee less what was refunded of it
    for (const r of line.done) {
      const ch = charges.find((c) => c.id === r.charge);
      if (ch) await addRevenue(env.DB, companyId, mode, { type: "charge.updated", data: { object: ch } }).catch(() => null);
      await env.DB.prepare("UPDATE stripe_charge SET fee_refunded = MAX(fee_refunded, ?), updated_at = ? WHERE charge_id = ? AND company_id = ?")
        .bind(r.refundedBefore + r.amount, now, r.charge, companyId)
        .run()
        .catch((e: unknown) => console.error("stripe fee rebate not stored on the charge", String(e).slice(0, 200)));
    }
  }
  // The rest of the refunds next time (read again from Stripe then)
  if (outOfCalls) throw new RebateBudgetError("out of Stripe calls for this run");
  return result;
}

/** Refunded of a fee for this month's brackets (our metadata). */
async function rebatedFor(fee: any, month: string, call: (...a: Parameters<typeof platformCall>) => Promise<any>, env: Env, mode: StripeMode): Promise<number> {
  const sum = (data: any[]) => data.reduce((n, fr) => n + (fr?.metadata?.openpolsia_rebate === month && Number.isInteger(fr.amount) ? fr.amount : 0), 0);
  if (!(Number(fee.amount_refunded) > 0)) return 0;
  const embedded = fee.refunds;
  if (embedded && Array.isArray(embedded.data) && !embedded.has_more) return sum(embedded.data);
  let total = 0;
  let after: string | undefined;
  for (let page = 0; page < 10; page++) {
    const list = await call(env, mode, "GET", `/v1/application_fees/${fee.id}/refunds`, { limit: 100, ...(after ? { starting_after: after } : {}) });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    total += sum(data);
    if (!list?.has_more || !data.length) break;
    after = String(data[data.length - 1].id);
  }
  return total;
}

// ---------- The cron ----------

const iso = (ms: number) => new Date(ms).toISOString();

/** The hourly cron: months that are over get a row per connected account
 *  (a day after they end), and a few due rows are checked. Nothing at all
 *  without FEE_TIERS_FROM. */
export async function runFeeRebates(env: Env, nowMs = Date.now(), limits = REBATE_LIMITS): Promise<{ checked: number; refunded: number; errors: number }> {
  const out = { checked: 0, refunded: 0, errors: 0 };
  const from = feeTiersFrom(env);
  if (!from) return out;
  const modes = STRIPE_MODES.filter((m) => platformKey(env, m));
  // Months over for a day, from FEE_TIERS_FROM, at most a year back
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
    }
  }
  const { results } = await env.DB.prepare(
    `SELECT company_id, mode, month, marks FROM stripe_fee_month WHERE state != 'done' AND due_at <= ? AND (lease_until IS NULL OR lease_until < ?) ORDER BY mode = 'live' DESC, due_at LIMIT ?`
  )
    .bind(iso(nowMs), iso(nowMs), limits.monthsPerRun)
    .all<{ company_id: string; mode: StripeMode; month: string; marks: number }>();
  const budget: Budget = { calls: limits.callsPerRun };
  for (const row of results || []) {
    if (!modes.includes(row.mode) || !isMonth(row.month) || row.month < from) continue;
    const key = [row.company_id, row.mode, row.month];
    const claimed = await env.DB.prepare(
      "UPDATE stripe_fee_month SET lease_until = ? WHERE company_id = ? AND mode = ? AND month = ? AND state != 'done' AND (lease_until IS NULL OR lease_until < ?)"
    )
      .bind(iso(nowMs + limits.leaseMs), ...key, iso(nowMs))
      .run();
    if (!claimed.meta?.changes) continue;
    let r: RebateResult | null = null;
    let failure: string | null = null;
    try {
      r = await rebateMonth(env, row.mode, row.company_id, row.month, { apply: true, budget, nowMs });
      failure = r.error || null;
    } catch (e) {
      if (e instanceof RebateBudgetError) {
        // Nothing wrong: the rest next hour
        await env.DB.prepare("UPDATE stripe_fee_month SET lease_until = NULL WHERE company_id = ? AND mode = ? AND month = ?").bind(...key).run();
        break;
      }
      failure = e instanceof StripeApiError ? `Stripe answered ${e.status}: ${e.message}` : String((e as Error)?.message || e).slice(0, 300);
    }
    out.checked++;
    if (r) for (const c of r.currencies) out.refunded += c.done.length;
    if (failure) {
      out.errors++;
      console.error(`stripe fee rebate failed (${row.mode} ${row.month})`, row.company_id, failure.slice(0, 200));
      await env.DB.prepare("UPDATE stripe_fee_month SET state = 'error', error = ?, due_at = ?, lease_until = NULL, checked_at = ? WHERE company_id = ? AND mode = ? AND month = ?")
        .bind(failure.slice(0, 500), iso(nowMs + limits.retryMs), iso(nowMs), ...key)
        .run();
      continue;
    }
    // Done, unless it was marked due while it ran; the first check gets a
    // second one a week after the month
    const second = iso(Math.max(nowMs + 3600_000, (monthRange(row.month).end + limits.secondLookDays * 86400) * 1000));
    await env.DB.prepare(
      `UPDATE stripe_fee_month SET runs = runs + 1, checked_at = ?, error = NULL, lease_until = NULL,
         state = CASE WHEN marks != ? THEN 'due' WHEN runs + 1 < 2 THEN 'due' ELSE 'done' END,
         due_at = CASE WHEN marks != ? THEN due_at WHEN runs + 1 < 2 THEN ? ELSE due_at END
       WHERE company_id = ? AND mode = ? AND month = ?`
    )
      .bind(iso(nowMs), row.marks, row.marks, second, ...key)
      .run();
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
/** Months whose check failed (for /admin/metrics): tried again every 6 hours. */
export async function feeRebateProblems(db: D1Database): Promise<FeeMonthProblem[]> {
  const { results } = await db.prepare("SELECT company_id, mode, month, error, checked_at FROM stripe_fee_month WHERE state = 'error' ORDER BY month DESC LIMIT 50").all<FeeMonthProblem>();
  return results || [];
}
