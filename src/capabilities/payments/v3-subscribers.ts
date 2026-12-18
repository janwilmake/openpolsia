// The old Company plan's subscriptions become monthly top-ups (Jan, 18 Dec
// 2026; before that, 8 Dec, the plan would end with 2 months of credit).
// Companies are free now, so the same amount a month goes into the
// founder's wallet (monthly-topup.ts): the same Stripe subscription, card
// and billing day, another item ("Monthly usage credit"), nothing prorated,
// and a paused one charges again from its next billing day.
//
// Only Jan does it: the table on /admin (planTopupSection) shows each
// customer, amount and next charge, with one button per row. POST
// /admin/api/billing/v3-subscribers (admin.ts) is the same: a dry run
// without `subscription`; {subscription, cents} changes that one, when the
// amount is still what Jan saw. No email first, and not tied to the day the
// prices start (Jan, 18 Dec: "just unpause it now", "no notice needed").
//
// - top-up: an active one with an amount in the monthly top-up's bounds.
// - end: a trial, an unpaid one, or an account that already has a monthly
//   top-up: cancelled at the end of its period, nothing more is charged.
// - skip: cancelled by the founder already, an unknown customer, a price
//   that isn't monthly in USD.
//
// A row is read from Stripe every time, and one that was changed is no
// longer on the plan's product, so a second click changes nothing. Our own
// records (user_billing) follow at once, or with Stripe's event when that
// failed (both syncMonthly).
//
// Their card is saved to the wallet with it, but they never chose that their
// AI may buy on it: its limit for one purchase starts at $0, so a domain or
// a phone number waits for their yes until they raise it.
import type Stripe from "stripe";
import type { Env } from "../../platform/types";
import { getStripe } from "./stripe";
import { monthlyOf as perMonth, planMoveStripe, type PlanPrice } from "./plan-move";
import { LIVE_SQL, MONTHLY, MONTHLY_KIND, itemPrice, monthlyStripe, subOf, syncMonthly, type MonthlySub } from "./monthly-topup";
import { ensureWalletStatement } from "./wallet";
import { stripeTaxOn } from "./stripe-tax";

const STATUSES = ["active", "trialing", "past_due", "unpaid"];

/** A plan subscription as this needs it. */
export interface OldPlan {
  id: string;
  customer: string;
  status: string;
  paused: boolean;
  /** The founder (or we) cancelled it already: it ends by itself */
  ending: boolean;
  /** A discount on it: each charge, and so the credit, is lower */
  discount: boolean;
  /** The next charge (unix seconds) */
  next: number | null;
  /** The card it charges (its own, else the customer's) */
  card: string | null;
  item: { id: string; quantity: number; price: PlanPrice };
}

export interface PlanRow {
  subscription: string;
  customer: string;
  userId: string | null;
  email: string | null;
  status: string;
  paused: boolean;
  discount: boolean;
  /** Stripe has a card to charge */
  card: boolean;
  /** A month, before tax and discount (USD cents) */
  cents: number;
  /** What its last paid invoice came to, without tax (cents) */
  lastPaidCents: number | null;
  nextChargeOn: string | null;
  action: "top-up" | "end" | "skip";
  why?: string;
}

/** Stripe for this (replaced in the checks). */
export const v3SubscribersStripe = {
  product: async (env: Env) => (await planMoveStripe.price(env, env.STRIPE_PRICE_COMPANY!)).product,
  async subscriptions(env: Env, product: string): Promise<OldPlan[]> {
    const out: OldPlan[] = [];
    for (const status of STATUSES) {
      const subs = await getStripe(env)
        .subscriptions.list({ status: status as Stripe.SubscriptionListParams.Status, limit: 100, expand: ["data.customer"] })
        .autoPagingToArray({ limit: 5000 });
      for (const s of subs as any[]) {
        const item = s.items.data.find((i: any) => (typeof i.price.product === "string" ? i.price.product : i.price.product.id) === product);
        if (!item) continue;
        const idOf = (v: any): string | null => (typeof v === "string" ? v : (v?.id ?? null));
        const p = item.price;
        out.push({
          id: s.id,
          customer: idOf(s.customer)!,
          status: s.status,
          paused: !!s.pause_collection,
          ending: !!(s.cancel_at_period_end || s.cancel_at),
          discount: !!(s.discount || s.discounts?.length || item.discounts?.length || s.customer?.discount),
          next: s.status === "trialing" && s.trial_end ? Number(s.trial_end) : Number(item.current_period_end ?? s.current_period_end) || null,
          card: idOf(s.default_payment_method) ?? idOf(s.customer?.invoice_settings?.default_payment_method),
          item: {
            id: item.id,
            quantity: item.quantity ?? 1,
            price: { id: p.id, product, unitAmount: p.unit_amount ?? null, currency: p.currency, interval: p.recurring?.interval ?? null, intervalCount: p.recurring?.interval_count ?? 1 }
          }
        });
      }
    }
    return out;
  },
  /** Its last paid invoice, without tax (null: none) */
  async lastPaidCents(env: Env, subscription: string): Promise<number | null> {
    const inv = (await getStripe(env).invoices.list({ subscription, status: "paid", limit: 1 })).data[0];
    if (!inv) return null;
    const excl = (inv as { total_excluding_tax?: number | null }).total_excluding_tax;
    return Math.max(0, Math.min(inv.amount_paid, typeof excl === "number" ? excl : inv.amount_paid));
  },
  async toTopup(env: Env, s: OldPlan, userId: string, cents: number): Promise<MonthlySub> {
    const product = await monthlyStripe.product(env);
    const params = {
      items: [{ id: s.item.id, quantity: 1, price_data: itemPrice(env, product, cents) }],
      proration_behavior: "none",
      pause_collection: "",
      description: "Monthly usage credit",
      metadata: { op_kind: MONTHLY_KIND, user_id: userId, op_was: "company plan" },
      ...(s.card ? { default_payment_method: s.card } : {}),
      ...(stripeTaxOn(env) ? { automatic_tax: { enabled: true } } : {}),
      expand: ["default_payment_method"]
    };
    return subOf(await getStripe(env).subscriptions.update(s.id, params as unknown as Stripe.SubscriptionUpdateParams, { idempotencyKey: `openpolsia-plan-topup-${s.id}-${cents}` }));
  },
  async cancelAtPeriodEnd(env: Env, subscription: string): Promise<void> {
    await getStripe(env).subscriptions.update(subscription, { cancel_at_period_end: true, metadata: { op_v3: "plan ends: pricing v3" } } as Stripe.SubscriptionUpdateParams, {
      idempotencyKey: `openpolsia-v3-cancel-${subscription}`
    });
  }
};

/** What happens with one (pure). */
export function planRowOf(s: OldPlan, o: { userId: string | null; email: string | null; hasTopup: boolean; lastPaidCents: number | null }): PlanRow {
  const p = s.item.price;
  const cents = p.currency === "usd" && p.interval === "month" && p.intervalCount === 1 ? (perMonth(p, s.item.quantity) ?? 0) : 0;
  const row = {
    subscription: s.id,
    customer: s.customer,
    userId: o.userId,
    email: o.email,
    status: s.status,
    paused: s.paused,
    discount: s.discount,
    card: !!s.card,
    cents,
    lastPaidCents: o.lastPaidCents,
    nextChargeOn: s.next ? new Date(s.next * 1000).toISOString().slice(0, 10) : null
  };
  const skip = (why: string): PlanRow => ({ ...row, action: "skip", why });
  const end = (why: string): PlanRow => ({ ...row, action: "end", why });
  if (!o.userId) return skip("no account has this Stripe customer");
  if (s.ending) return skip("cancelled already: it ends by itself");
  if (s.status !== "active") return end(`${s.status}: nothing more is charged`);
  if (o.hasTopup) return end("has a monthly top-up already");
  if (!cents) return skip("not a monthly price in USD");
  if (cents < MONTHLY.min * 100 || cents > MONTHLY.max * 100) return skip(`a monthly top-up is $${MONTHLY.min} to $${MONTHLY.max}`);
  return { ...row, action: "top-up" };
}

async function rows(env: Env): Promise<{ plans: OldPlan[]; rows: PlanRow[] }> {
  const plans = await v3SubscribersStripe.subscriptions(env, await v3SubscribersStripe.product(env));
  const out: PlanRow[] = [];
  for (const s of plans) {
    const u = await env.DB.prepare(
      `SELECT b.user_id, u.email,
              EXISTS (SELECT 1 FROM monthly_topup m WHERE m.user_id = b.user_id AND m.subscription_id IS NOT ?2 AND m.status IN ${LIVE_SQL}) AS has
         FROM user_billing b LEFT JOIN "user" u ON u.id = b.user_id WHERE b.stripe_customer_id = ?1`
    )
      .bind(s.customer, s.id)
      .first<{ user_id: string; email: string | null; has: number }>();
    const paid = u ? await v3SubscribersStripe.lastPaidCents(env, s.id).catch(() => null) : null;
    out.push(planRowOf(s, { userId: u?.user_id ?? null, email: u?.email ?? null, hasTopup: !!u?.has, lastPaidCents: paid }));
  }
  return { plans, rows: out.sort((a, b) => String(a.nextChargeOn).localeCompare(String(b.nextChargeOn))) };
}

export interface PlanTopups {
  rows: PlanRow[];
  error?: string;
  done?: { subscription: string; action: "top-up" | "end"; nextChargeOn: string | null };
}

/** The table, or with `subscription` that one changed. `action` and `cents`:
 *  what Jan saw; something else now is refused. */
export async function v3Subscribers(env: Env, o: { subscription?: string; action?: string; cents?: number; now?: number } = {}): Promise<PlanTopups> {
  const now = o.now ?? Date.now();
  const all = await rows(env);
  if (!o.subscription) return { rows: all.rows };
  const fail = (error: string): PlanTopups => ({ rows: all.rows, error });
  const row = all.rows.find((r) => r.subscription === o.subscription);
  const plan = all.plans.find((p) => p.id === o.subscription);
  if (!row || !plan) return fail("Not on the old plan (any more): reload");
  if (row.action === "skip" || !row.userId) return fail(`Nothing done: ${row.why}`);
  if (row.cents !== o.cents || row.action !== o.action) return fail("It changed since you saw it: reload");
  if (row.action === "end") {
    await v3SubscribersStripe.cancelAtPeriodEnd(env, row.subscription);
    return { rows: all.rows, done: { subscription: row.subscription, action: "end", nextChargeOn: null } };
  }
  // Before the card is saved (above): no purchase without their yes
  await env.DB.batch([
    ensureWalletStatement(env.DB, row.userId, now),
    env.DB.prepare(`UPDATE wallet SET purchase_limit_cents = 0 WHERE user_id = ? AND payment_method_id IS NULL AND purchase_limit_cents IS NULL`).bind(row.userId)
  ]);
  const sub = await v3SubscribersStripe.toTopup(env, plan, row.userId, row.cents);
  // Changed at Stripe: from here its events come to monthly-topup.ts too
  const mine = await syncMonthly(env, sub.id, now, sub);
  if (mine?.subscription_id !== sub.id) return fail("They started a top-up of their own meanwhile: this one was cancelled. Reload");
  // Their companies: all active (no slots any more)
  await env.DB.prepare(`UPDATE "company" SET active = 1, activated_at = COALESCE(activated_at, ?) WHERE user_id = ? AND active != 1`).bind(new Date(now).toISOString(), row.userId).run();
  return { rows: all.rows, done: { subscription: row.subscription, action: "top-up", nextChargeOn: sub.next ? new Date(sub.next * 1000).toISOString().slice(0, 10) : row.nextChargeOn } };
}
