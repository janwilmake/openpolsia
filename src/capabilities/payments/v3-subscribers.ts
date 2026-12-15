// Pricing v3's end of the Company plan for existing subscribers (Jan,
// approved 8 Dec 2026; Firmkit company files: research/pricing-v3.md): each subscription is
// cancelled at the end of the period already paid (no new charge, no
// refund), and the founder gets usage-wallet credit of EARLY_BUILDER_MONTHS
// (2) months of what they pay a month now. Their companies stay active (no
// slots any more).
//
// POST /admin/api/billing/v3-subscribers (admin.ts): a dry run by default
// (per subscription: the customer's user, status, monthly fee, the credit,
// the period's end); {apply: true} does it. Refused unless PRICING_V3_BILLING_FROM
// is set. Idempotent: the cancel has an idempotency key per subscription,
// the credit a ledger ref per subscription (plan_credit:<sub>), so a rerun
// changes nothing twice.
import type Stripe from "stripe";
import type { Env } from "../../platform/types";
import { getStripe } from "./stripe";
import { monthlyOf, planMoveStripe, type PlanSubscription } from "./plan-move";
import { EARLY_BUILDER_MONTHS, pricingV3BillingStart } from "../../platform/pricing";
import { usdPerUnit } from "../ads/ads-fx";

const STATUSES = ["active", "trialing", "past_due", "unpaid"];

export interface SubscriberEnd {
  subscription: string;
  customer: string;
  userId: string | null;
  status: string;
  monthlyCents: number | null;
  currency: string;
  /** The credit (USD cents): 2 months of the fee; none for a trial, an unpaid one or an unknown price */
  creditCents: number;
  action: "cancel and credit" | "cancel" | "skip";
  why?: string;
  done?: { cancelled: boolean; credited: boolean };
  error?: string;
}

/** Stripe for this route (replaced in the checks). */
export const v3SubscribersStripe = {
  subscriptions: (env: Env, product: string) => planMoveStripe.subscriptions(env, product, STATUSES),
  product: async (env: Env) => (await planMoveStripe.price(env, env.STRIPE_PRICE_COMPANY!)).product,
  /** What the subscription's last paid invoice came to, without tax (the
   *  currency's smallest unit; null: none paid). Coupons and discounts are
   *  in it, so a comped plan gets no credit for a price it never paid. */
  async lastPaidCents(env: Env, subscription: string): Promise<number | null> {
    const list = await getStripe(env).invoices.list({ subscription, status: "paid", limit: 1 });
    const inv = list.data[0];
    if (!inv) return null;
    const excl = (inv as { total_excluding_tax?: number | null }).total_excluding_tax;
    return Math.max(0, Math.min(inv.amount_paid, typeof excl === "number" ? excl : inv.amount_paid));
  },
  async cancelAtPeriodEnd(env: Env, subscription: string): Promise<void> {
    await getStripe(env).subscriptions.update(subscription, { cancel_at_period_end: true, metadata: { op_v3: "plan ends: pricing v3" } } as Stripe.SubscriptionUpdateParams, {
      idempotencyKey: `openpolsia-v3-cancel-${subscription}`
    });
  }
};

/** One subscription's end (pure but for the FX rate). `paidCents`: its
 *  last paid invoice without tax (null: none); the credit's month is the
 *  lower of that and the list price a month. */
export async function subscriberEndOf(s: PlanSubscription, userId: string | null, paidCents: number | null = null): Promise<SubscriberEnd> {
  const list = monthlyOf(s.item.price, s.item.quantity || 1);
  const monthly = list === null ? null : Math.min(list, paidCents ?? 0);
  const base = { subscription: s.id, customer: s.customer, userId, status: s.status, monthlyCents: monthly, currency: s.item.price.currency };
  if (!userId) return { ...base, creditCents: 0, action: "skip", why: "no OpenPolsia account has this Stripe customer" };
  // A trial hasn't paid anything; past_due/unpaid: the period isn't paid
  if (s.status !== "active") return { ...base, creditCents: 0, action: "cancel", why: `${s.status}: cancelled at period end, no credit (nothing paid for it)` };
  if (monthly === null) return { ...base, creditCents: 0, action: "cancel", why: "price not monthly or unknown: no credit, Jan decides by hand (admin adjustment)" };
  if (!monthly) return { ...base, creditCents: 0, action: "cancel", why: "no paid invoice (or paid nothing: a coupon): no credit" };
  const rate = await usdPerUnit(s.item.price.currency).catch(() => 0);
  if (!rate) return { ...base, creditCents: 0, action: "cancel", why: `no ${s.item.price.currency} rate: credit by hand` };
  return { ...base, creditCents: Math.round(monthly * EARLY_BUILDER_MONTHS * rate), action: "cancel and credit" };
}

export async function v3Subscribers(env: Env, opts: { apply?: boolean; now?: number } = {}): Promise<{ apply: boolean; ends: SubscriberEnd[]; totals: { subscriptions: number; creditUsd: number }; error?: string }> {
  if (!Number.isFinite(pricingV3BillingStart(env))) return { apply: !!opts.apply, ends: [], totals: { subscriptions: 0, creditUsd: 0 }, error: "PRICING_V3_BILLING_FROM isn't set: nothing runs before the notice's date" };
  const now = opts.now ?? Date.now();
  const product = await v3SubscribersStripe.product(env);
  const subs = await v3SubscribersStripe.subscriptions(env, product);
  const ends: SubscriberEnd[] = [];
  for (const s of subs) {
    const u = await env.DB.prepare(`SELECT user_id FROM user_billing WHERE stripe_customer_id = ?`).bind(s.customer).first<{ user_id: string }>().catch(() => null);
    const paid = u && s.status === "active" ? await v3SubscribersStripe.lastPaidCents(env, s.id).catch(() => null) : null;
    ends.push(await subscriberEndOf(s, u?.user_id ?? null, paid));
  }
  const totals = { subscriptions: ends.length, creditUsd: ends.reduce((n, e) => n + e.creditCents, 0) / 100 };
  if (!opts.apply) return { apply: false, ends, totals };
  for (const e of ends) {
    if (e.action === "skip") continue;
    const done = { cancelled: false, credited: false };
    try {
      await v3SubscribersStripe.cancelAtPeriodEnd(env, e.subscription);
      done.cancelled = true;
      const at = new Date(now).toISOString();
      const stmts = [
        // Their companies: all active (no slots under v3)
        env.DB.prepare(`UPDATE "company" SET active = 1, activated_at = COALESCE(activated_at, ?) WHERE user_id = ? AND active != 1`).bind(at, e.userId)
      ];
      if (e.creditCents > 0) {
        stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO wallet (user_id, created_at, updated_at) VALUES (?1, ?2, ?2)`).bind(e.userId, at));
        stmts.push(
          env.DB.prepare(`INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, note, actor, created_at) VALUES (?, 'plan_credit', ?, ?, ?, 'pricing-v3', ?)`).bind(
            e.userId,
            e.creditCents * 10_000,
            `plan_credit:${e.subscription}`,
            `Company plan ends: ${EARLY_BUILDER_MONTHS} months of your fee as credit`,
            at
          )
        );
      }
      const out = await env.DB.batch(stmts);
      done.credited = e.creditCents > 0 && Number(out[out.length - 1]?.meta?.changes) > 0;
    } catch (err) {
      e.error = String((err as Error)?.message || err).slice(0, 300);
    }
    e.done = done;
  }
  return { apply: true, ends, totals };
}
