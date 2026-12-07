// Existing Company plan subscriptions onto the $20 price (Jan, 7 Dec 2026):
// every subscription moves to the new price (STRIPE_PRICE_COMPANY) with at
// least PLAN_MOVE_MIN_COMPANIES companies. A 1-company subscriber (who paid
// $50) gets 2 companies for $40; one with more keeps its count at $20 each.
//
// Admin-only, through the admin route (admin.ts POST
// /admin/api/billing/plan-move): a dry run by default that lists each
// subscription (customer, current price and quantity, new price and
// quantity, the monthly change); `apply: true` swaps the subscription
// item's price and quantity with proration_behavior "none" (no charge or
// credit now: the next invoice is the new amount), under an Idempotency-Key
// per subscription, price and quantity. Past-due (and unpaid) subscriptions
// are listed and flagged, and moved only with includePastDue. Our own
// records follow at once (user_billing.subscribed_company_count, and the
// companies that fit the new slots become active: plan.ts planActive), so
// activateCompany allows the second company without waiting for Stripe's
// customer.subscription.updated event (which sets the same), and the
// price per company (plan_unit_cents): the apps' included usage becomes
// $10 a company from the next calendar month (plan_legacy_until: the
// old $50 runs to the end of the month of the move; usage.ts
// includedForPrice). Only subscriptions on a monthly price above the new
// one move: one already at $20 (or less) a company stays as it is, whatever
// its quantity; a price that isn't monthly in USD is left alone.
//
// What is moved is read from Stripe every time: a subscription already on
// the new price with enough companies is "nothing to do", so running it
// twice changes nothing.

import type Stripe from "stripe";
import type { Env } from "../../platform/types";
import { getStripe } from "./stripe";
import { planActive } from "../../platform/plan";

/** The fewest companies a moved subscription covers */
export const PLAN_MOVE_MIN_COMPANIES = 2;
/** The new price must be this (cents a month, USD) before anything is applied */
export const PLAN_MOVE_UNIT_CENTS = 2000;
/** Statuses moved by default; past_due and unpaid only when asked */
const MOVE_STATUSES = ["active", "trialing"];
const FLAG_STATUSES = ["past_due", "unpaid"];

export interface PlanPrice {
  id: string;
  product: string;
  unitAmount: number | null;
  currency: string;
  interval: string | null;
  intervalCount: number;
}

export interface PlanSubscription {
  id: string;
  customer: string;
  status: string;
  item: { id: string; quantity: number; price: PlanPrice };
}

export interface PlanMove {
  subscription: string;
  customer: string;
  status: string;
  from: { price: string; unitAmount: number | null; currency: string; quantity: number; monthly: number | null };
  to: { price: string; unitAmount: number; currency: string; quantity: number; monthly: number };
  /** to.monthly - from.monthly (cents; null when the old price isn't monthly or known) */
  monthlyChange: number | null;
  /** past_due or unpaid: listed, moved only with includePastDue */
  flag?: string;
  /** What the apply step does with it */
  action: "move" | "skip" | "nothing to do";
  done?: boolean;
  error?: string;
}

/** A price's amount per month (cents), or null when it can't be said. */
export function monthlyOf(p: PlanPrice, quantity: number): number | null {
  if (p.unitAmount === null) return null;
  const n = Math.max(1, p.intervalCount || 1);
  const per = p.interval === "month" ? p.unitAmount / n : p.interval === "year" ? p.unitAmount / (12 * n) : null;
  return per === null ? null : Math.round(per * quantity);
}

/** The start of the next calendar month (UTC), ISO: the old included usage runs until then */
export const nextMonthStartIso = (nowMs: number) => new Date(Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth() + 1, 1)).toISOString();

/** One subscription's move (pure). Only subscriptions on a monthly price
 *  above the new one move: one already on the new price, or on any price
 *  per company at or below it (a subscriber who started at $20 with one
 *  company), is "nothing to do" whatever its quantity (nobody gets a second
 *  company they didn't ask for); a price that isn't monthly in USD is left
 *  alone (flagged). */
export function planMoveOf(sub: PlanSubscription, to: PlanPrice, opts: { includePastDue?: boolean } = {}): PlanMove {
  const p = sub.item.price;
  const have = sub.item.quantity || 1;
  const from = { price: p.id, unitAmount: p.unitAmount, currency: p.currency, quantity: have, monthly: monthlyOf(p, have) };
  const monthlyUsd = p.currency === "usd" && p.interval === "month" && (p.intervalCount || 1) === 1 ? p.unitAmount : null;
  const flagged = FLAG_STATUSES.includes(sub.status);
  const notMonthly = monthlyUsd === null;
  const already = !notMonthly && (p.id === to.id || (monthlyUsd as number) <= (to.unitAmount ?? 0));
  const stays = notMonthly || already;
  const quantity = stays ? have : Math.max(have, PLAN_MOVE_MIN_COMPANIES);
  const toMonthly = stays ? (from.monthly ?? 0) : (monthlyOf(to, quantity) ?? 0);
  const movable = MOVE_STATUSES.includes(sub.status) || (flagged && opts.includePastDue === true);
  return {
    subscription: sub.id,
    customer: sub.customer,
    status: sub.status,
    from,
    to: stays ? { price: p.id, unitAmount: p.unitAmount ?? 0, currency: p.currency, quantity, monthly: toMonthly } : { price: to.id, unitAmount: to.unitAmount ?? 0, currency: to.currency, quantity, monthly: toMonthly },
    monthlyChange: stays ? 0 : from.monthly === null ? null : toMonthly - from.monthly,
    ...(notMonthly ? { flag: "not a monthly USD price: left alone" } : flagged ? { flag: `${sub.status}: moved only with includePastDue` } : {}),
    action: notMonthly ? "skip" : already ? "nothing to do" : movable ? "move" : "skip"
  };
}

const priceOf = (p: Stripe.Price): PlanPrice => ({
  id: p.id,
  product: typeof p.product === "string" ? p.product : p.product.id,
  unitAmount: p.unit_amount ?? null,
  currency: p.currency,
  interval: p.recurring?.interval ?? null,
  intervalCount: p.recurring?.interval_count ?? 1
});

/** Stripe for the move, replaced in the checks (no network there). */
export const planMoveStripe = {
  async price(env: Env, id: string): Promise<PlanPrice> {
    return priceOf(await getStripe(env).prices.retrieve(id));
  },
  /** The product's subscriptions in these statuses, with their item of that product */
  async subscriptions(env: Env, product: string, statuses: string[]): Promise<PlanSubscription[]> {
    const stripe = getStripe(env);
    const out: PlanSubscription[] = [];
    for (const status of statuses) {
      const subs = await stripe.subscriptions.list({ status: status as Stripe.SubscriptionListParams.Status, limit: 100 }).autoPagingToArray({ limit: 5000 });
      for (const s of subs) {
        const item = s.items.data.find((i) => priceOf(i.price).product === product);
        if (item) out.push({ id: s.id, customer: typeof s.customer === "string" ? s.customer : s.customer.id, status: s.status, item: { id: item.id, quantity: item.quantity ?? 1, price: priceOf(item.price) } });
      }
    }
    return out;
  },
  async update(env: Env, o: { subscription: string; item: string; price: string; quantity: number }): Promise<void> {
    await getStripe(env).subscriptions.update(
      o.subscription,
      { items: [{ id: o.item, price: o.price, quantity: o.quantity }], proration_behavior: "none" },
      { idempotencyKey: `openpolsia-plan-move-${o.subscription}-${o.price}-${o.quantity}` }
    );
  }
};

/** The dry run, or with `apply` the moves (one failure doesn't stop the others). */
export async function planMove(
  env: Env,
  opts: { apply?: boolean; includePastDue?: boolean; nowMs?: number } = {}
): Promise<{ apply: boolean; price: PlanPrice; moves: PlanMove[]; totals: { subscriptions: number; toMove: number; monthlyChange: number }; error?: string }> {
  const nowMs = opts.nowMs ?? Date.now();
  const to = await planMoveStripe.price(env, env.STRIPE_PRICE_COMPANY);
  const subs = await planMoveStripe.subscriptions(env, to.product, [...MOVE_STATUSES, ...FLAG_STATUSES]);
  const moves = subs.map((s) => planMoveOf(s, to, opts)).sort((a, b) => (a.status < b.status ? -1 : a.status > b.status ? 1 : a.subscription < b.subscription ? -1 : 1));
  const toMove = moves.filter((m) => m.action === "move");
  const totals = { subscriptions: moves.length, toMove: toMove.length, monthlyChange: toMove.reduce((n, m) => n + (m.monthlyChange ?? 0), 0) };
  const wrongPrice =
    to.unitAmount !== PLAN_MOVE_UNIT_CENTS || to.currency !== "usd" || to.interval !== "month" || to.intervalCount !== 1
      ? `STRIPE_PRICE_COMPANY (${to.id}) isn't $20.00 a month yet (${to.unitAmount ?? "?"} ${to.currency} per ${to.intervalCount} ${to.interval}): create the $20 price and set the secret first`
      : null;
  if (!opts.apply) return { apply: false, price: to, moves, totals, ...(wrongPrice ? { error: wrongPrice } : {}) };
  if (wrongPrice) return { apply: true, price: to, moves, totals, error: wrongPrice };
  for (const m of toMove) {
    const sub = subs.find((s) => s.id === m.subscription)!;
    try {
      await planMoveStripe.update(env, { subscription: m.subscription, item: sub.item.id, price: to.id, quantity: m.to.quantity });
      m.done = true;
    } catch (e) {
      m.error = String((e as Error)?.message || e).slice(0, 300);
      continue;
    }
    // Our records at once: the slots, and the companies that fit them
    try {
      await env.DB.prepare(`UPDATE user_billing SET subscribed_company_count = MAX(COALESCE(subscribed_company_count, 0), ?), plan_unit_cents = ?, plan_legacy_until = ? WHERE stripe_subscription_id = ?`)
        .bind(m.to.quantity, m.to.unitAmount, nextMonthStartIso(nowMs), m.subscription)
        .run();
      const owner = await env.DB.prepare(`SELECT user_id, subscription_status FROM user_billing WHERE stripe_subscription_id = ?`)
        .bind(m.subscription)
        .first<{ user_id: string; subscription_status: string | null }>();
      if (owner?.user_id && owner.subscription_status === "active") await planActive(env, owner.user_id, m.to.quantity);
    } catch (e) {
      m.error = `moved at Stripe; our records follow with its event: ${String((e as Error)?.message || e).slice(0, 200)}`;
    }
  }
  return { apply: true, price: to, moves, totals };
}
