// The monthly top-up and the card-save bonus (Jan, 8 Dec 2026).
//
// - Monthly top-up: a Stripe subscription on our own Stripe account (the
//   wallet's customer), one item "Monthly usage credit" at the amount the
//   founder picked (USD, MONTHLY.min to MONTHLY.max; VAT on top as for
//   top-ups when STRIPE_TAX is on). Each paid invoice adds its amount
//   without tax to the wallet (ledger kind 'monthly', ref pi:<its
//   PaymentIntent>, so refunds and disputes debit it as a top-up's do).
//   Starting it is the founder's own confirmation, two ways (Jan, 8 Dec):
//   the link (the agent's propose, /pricing's Start: /billing?monthly=N)
//   goes straight to Stripe's Checkout with the trial below
//   (monthlyLinkCheckout: only without a live one, never a subscription
//   made off-session); the Start button on /billing starts it with the
//   first charge now (setMonthlyByFounder: on the saved card, else
//   Checkout). Raising and resuming are their click on /billing; lowering,
//   pausing and stopping run at once from the agent too. A live one (trialing, active, paused, past_due)
//   with a saved card passes the card gate like auto-recharge
//   (pricing.ts AUTO_CHARGE_READY_SQL). Auto-recharge stays the safety net.
// - Card-save bonus instead of a trial: when an account saves its first
//   card (a top-up with saveCard, or the monthly top-up's Checkout),
//   MONTHLY.bonusUsd is added at once (ledger kind 'card_bonus'): once per
//   account, and once per card (its Stripe fingerprint; no fingerprint: no
//   bonus). Bonus credit is never refunded or paid out (credit-lots.ts).
// - The first monthly charge, from the link: 3 days after the bonus (a
//   Stripe trial), or as soon as the bonus is used up (the available credit
//   below MONTHLY.trialEndBelowUsd: wallet-stripe.ts walletCheck ends the
//   trial), whichever is first. Without a bonus (a card that brought one to
//   another account), at once. From /billing's button: at once, no trial.
// - Only the verified webhook credits (handleMonthlyEvent, run first by
//   wallet-stripe.ts handleWalletEvent): subscriptions and invoices are read
//   back from Stripe, so the webhook endpoint's old API version doesn't
//   matter.
import { MONTHLY, cardName, pricingV3BillingOn, shownCard } from "../../platform/pricing";
import { lockFor, reserveDailyLimit } from "../../platform/caps";
import { late } from "../../late";
import { checkoutTaxParams, stripeTaxOn, SAAS_TAX_CODE } from "./stripe-tax";
import { ensureWalletStatement, money } from "./wallet";
import { cardUnusable, emailOwner, notifyCompanies, surelyRefused } from "./wallet-stripe";
import { mandateFromCheckout, mandateMetadata, type MandateAsk } from "./agent-mandate";
import type { Brand } from "../../platform/brand";
import type { Env } from "../../platform/types";

/** metadata.op_kind of the subscription and its Checkout Session */
export const MONTHLY_KIND = "wallet_monthly";
/** Our one Stripe product for it (a fixed id, made on first use, test and live alike) */
export const MONTHLY_PRODUCT = "op_wallet_monthly_topup";

/** In platform/pricing.ts (a module with no imports: wallet-tools reads it while modules load) */
export { MONTHLY };
/** Checkout sessions the link (a GET of /billing?monthly=N) makes per founder and day */
export const MONTHLY_LINK_CHECKOUTS_PER_DAY = 10;

/** Statuses that keep the card gate (with a saved card). */
export const LIVE_STATUSES = ["trialing", "active", "paused", "past_due"] as const;
export const LIVE_SQL = `('trialing', 'active', 'paused', 'past_due')`;

type MonthlyEnv = Pick<Env, "DB" | "STRIPE_SECRET_KEY" | "COMPANY_DO" | "STRIPE_TAX"> & Partial<Pick<Env, "PRICING_V3_BILLING_FROM" | "RESEND_API_KEY">>;

const nowIso = (now = Date.now()) => new Date(now).toISOString();
const CENT = 10_000;

/** A subscription as the wallet needs it. */
export interface MonthlySub {
  id: string;
  customer: string;
  status: string;
  paused: boolean;
  userId: string | null;
  itemId: string | null;
  cents: number;
  product: string | null;
  /** The next invoice (unix seconds): the trial's end, or the period's */
  next: number | null;
  card: { id: string; label: string | null; fingerprint: string | null } | null;
  /** Its metadata, when the box "Agents buying" was ticked (agent-mandate.ts) */
  metadata?: Record<string, string>;
}

/** An invoice of it, read back from Stripe. */
export interface MonthlyInvoice {
  id: string;
  status: string;
  subscription: string | null;
  paidCents: number;
  /** Without tax */
  creditCents: number;
  paymentIntent: string | null;
}

/** Stripe's subscription (current API) in short. */
export function subOf(s: any): MonthlySub {
  const item = s?.items?.data?.[0];
  const pm = s?.default_payment_method;
  return {
    id: String(s.id),
    customer: typeof s.customer === "string" ? s.customer : String(s.customer?.id || ""),
    status: String(s.status || ""),
    paused: !!s.pause_collection,
    userId: s.metadata?.user_id ? String(s.metadata.user_id) : null,
    itemId: item?.id ?? null,
    cents: Number(item?.price?.unit_amount) || 0,
    product: typeof item?.price?.product === "string" ? item.price.product : (item?.price?.product?.id ?? null),
    next: s.status === "trialing" && s.trial_end ? Number(s.trial_end) : Number(item?.current_period_end ?? s.current_period_end) || null,
    card:
      pm && typeof pm === "object"
        ? { id: String(pm.id), label: cardName(pm), fingerprint: pm.card?.fingerprint ? String(pm.card.fingerprint) : null }
        : typeof pm === "string"
          ? { id: pm, label: null, fingerprint: null }
          : null,
    // (only with the box "Agents buying" ticked: agent-mandate.ts)
    ...(s?.metadata?.agents_mandate ? { metadata: { ...s.metadata } } : {})
  };
}

/** Stripe's invoice (current API) in short. */
export function invoiceOf(i: any): MonthlyInvoice {
  const pay = (i?.payments?.data ?? []).find((p: any) => p?.payment?.payment_intent && (p.status === "paid" || !p.status));
  const pi = pay?.payment?.payment_intent ?? i?.payment_intent;
  const paid = Number(i?.amount_paid) || 0;
  const excl = Number(i?.total_excluding_tax ?? i?.subtotal ?? paid);
  return {
    id: String(i.id),
    status: String(i.status || ""),
    subscription: i?.parent?.subscription_details?.subscription ?? (typeof i?.subscription === "string" ? i.subscription : (i?.subscription?.id ?? null)),
    paidCents: paid,
    creditCents: Math.max(0, Math.min(paid, Number.isFinite(excl) ? excl : paid)),
    paymentIntent: pi ? (typeof pi === "string" ? pi : String(pi.id)) : null
  };
}

let productReady = "";
/** Stripe, replaced in the checks (no network there). */
export const monthlyStripe = {
  /** Our product, made once (a fixed id, so no store is needed). */
  async product(env: MonthlyEnv): Promise<string> {
    if (productReady === MONTHLY_PRODUCT) return MONTHLY_PRODUCT;
    const stripe = (await late()).getStripe(env as Env);
    try {
      await stripe.products.retrieve(MONTHLY_PRODUCT);
    } catch (e) {
      if ((e as { code?: string })?.code !== "resource_missing") throw e;
      await stripe.products
        .create({ id: MONTHLY_PRODUCT, name: "Monthly usage credit", tax_code: SAAS_TAX_CODE, metadata: { op_kind: MONTHLY_KIND } })
        .catch((err) => {
          if ((err as { code?: string })?.code !== "resource_already_exists") throw err;
        });
    }
    productReady = MONTHLY_PRODUCT;
    return MONTHLY_PRODUCT;
  },
  async checkout(env: MonthlyEnv, params: Record<string, unknown>): Promise<string> {
    const s = await (await late()).getStripe(env as Env).checkout.sessions.create(params as any);
    return s.url!;
  },
  async create(env: MonthlyEnv, params: Record<string, unknown>, key: string): Promise<MonthlySub> {
    return subOf(await (await late()).getStripe(env as Env).subscriptions.create(params as any, { idempotencyKey: key }));
  },
  /** Before a new one is started on the saved card: the customer's open
   *  Checkout pages for one are closed (an error when one can't be: being
   *  paid), and the one that runs at Stripe by now is named (paid on such a
   *  page, its webhook not in yet). */
  async before(env: MonthlyEnv, customer: string): Promise<string | null> {
    const stripe = (await late()).getStripe(env as Env);
    const ours = (o: { metadata?: Record<string, string> | null }) => o.metadata?.op_kind === MONTHLY_KIND;
    for (const s of (await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })).data) if (ours(s)) await stripe.checkout.sessions.expire(s.id);
    return (await stripe.subscriptions.list({ customer, limit: 100 })).data.find((s) => ours(s) && live(s.status))?.id ?? null;
  },
  async update(env: MonthlyEnv, id: string, params: Record<string, unknown>): Promise<MonthlySub> {
    return subOf(await (await late()).getStripe(env as Env).subscriptions.update(id, params as any));
  },
  async cancel(env: MonthlyEnv, id: string): Promise<void> {
    await (await late()).getStripe(env as Env).subscriptions.cancel(id, { invoice_now: false, prorate: false });
  },
  async retrieve(env: MonthlyEnv, id: string): Promise<MonthlySub> {
    return subOf(await (await late()).getStripe(env as Env).subscriptions.retrieve(id, { expand: ["default_payment_method"] }));
  },
  async invoice(env: MonthlyEnv, id: string): Promise<MonthlyInvoice> {
    return invoiceOf(await (await late()).getStripe(env as Env).invoices.retrieve(id, { expand: ["payments"] } as any));
  }
};

// ---------- The bonus ----------

/**
 * The card-save bonus, once per account and once per card: true when it
 * was credited now. No fingerprint, no bonus.
 */
export async function grantCardBonus(env: MonthlyEnv, userId: string, fingerprint: string | null, now = Date.now()): Promise<boolean> {
  if (!fingerprint) return false;
  const cents = MONTHLY.bonusUsd * 100;
  const db = env.DB;
  const [, , ins] = await db.batch([
    db.prepare(`INSERT OR IGNORE INTO card_bonus (user_id, fingerprint, cents, created_at) VALUES (?, ?, ?, ?)`).bind(userId, fingerprint, cents, nowIso(now)),
    ensureWalletStatement(db, userId, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, note, created_at)
         SELECT user_id, 'card_bonus', cents * ${CENT}, 'card_bonus:' || user_id, 'bonus for adding a card', ?3 FROM card_bonus WHERE user_id = ?1 AND fingerprint = ?2`
      )
      .bind(userId, fingerprint, nowIso(now))
  ]);
  return !!ins?.meta?.changes;
}

/** When the first monthly charge may wait until (ms), or null (at once):
 *  MONTHLY.trialDays after the bonus; an account without one yet (and
 *  without a card: its first card brings it), from now. */
export async function firstChargeAt(db: D1Database, userId: string, now = Date.now()): Promise<number | null> {
  const r = await db
    .prepare(`SELECT (SELECT created_at FROM card_bonus WHERE user_id = ?1) AS bonus, (SELECT payment_method_id FROM wallet WHERE user_id = ?1) AS pm`)
    .bind(userId)
    .first<{ bonus: string | null; pm: string | null }>();
  const days = MONTHLY.trialDays * 86400_000;
  if (r?.bonus) {
    const end = Date.parse(r.bonus) + days;
    return end > now + 3600_000 ? end : null;
  }
  return r?.pm ? null : now + days;
}

/** The trial a Checkout page gets (unix seconds), or null: it must end at
 *  least 48 hours from now. */
const trialEndOf = (end: number | null, now: number): number | null => (end && end > now + 49 * 3600_000 ? Math.floor(end / 1000) : null);
/** Whether the link (monthlyLinkCheckout) would start with a trial now. */
export const linkHasTrial = async (db: D1Database, userId: string, now = Date.now()): Promise<boolean> => trialEndOf(await firstChargeAt(db, userId, now), now) !== null;

// ---------- The subscription mirrored ----------

export interface MonthlyRow {
  user_id: string;
  subscription_id: string | null;
  amount_cents: number;
  status: string;
  next_charge_at: string | null;
  trial_ended_at: string | null;
  /** The card it is charged to; null: not read yet, undefined: before migration 0206 */
  payment_method_id?: string | null;
  card_label?: string | null;
}

export async function monthlyOf(db: D1Database, userId: string): Promise<MonthlyRow | null> {
  return db.prepare(`SELECT * FROM monthly_topup WHERE user_id = ?`).bind(userId).first<MonthlyRow>().catch(() => null);
}

const live = (status: string | null | undefined) => (LIVE_STATUSES as readonly string[]).includes(String(status));

/**
 * Read a subscription back from Stripe and mirror it (monthly_topup); a
 * new one also saves its card to the wallet (when the wallet has none)
 * and, for the account's first card, the bonus; without a bonus a trial
 * ends at once. A second live one next to another: cancelled.
 */
export async function syncMonthly(env: MonthlyEnv, subscriptionId: string, now = Date.now(), known?: MonthlySub): Promise<MonthlyRow | null> {
  const db = env.DB;
  const s = known ?? (await monthlyStripe.retrieve(env, subscriptionId));
  const owner = s.userId
    ? await db.prepare(`SELECT user_id FROM user_billing WHERE user_id = ? AND stripe_customer_id = ?`).bind(s.userId, s.customer).first<{ user_id: string }>()
    : await db.prepare(`SELECT user_id FROM monthly_topup WHERE subscription_id = ?`).bind(s.id).first<{ user_id: string }>();
  if (!owner) {
    console.error("monthly top-up: subscription of no known account", s.id);
    return null;
  }
  const userId = owner.user_id;
  const status = s.paused && live(s.status) ? "paused" : s.status;
  const had = await monthlyOf(db, userId);
  if (had?.subscription_id && had.subscription_id !== s.id && live(had.status) && live(status)) {
    // Two at once (two Checkouts): the newer one goes
    await monthlyStripe.cancel(env, s.id).catch((e) => console.error("monthly top-up: second not cancelled", String(e).slice(0, 200)));
    return had;
  }
  if (had?.subscription_id && had.subscription_id !== s.id && !live(status)) return had;
  // Its card is gone at Stripe (deleted there): paused, never another card
  if (had?.subscription_id === s.id && had.payment_method_id && !s.card && live(s.status) && !s.paused) {
    const paused = await monthlyStripe.update(env, s.id, { pause_collection: { behavior: "void" } });
    await emailOwner(
      env,
      userId,
      "Your monthly top-up is paused: its card is gone",
      [
        `The card of your monthly top-up${had.card_label ? ` (${shownCard(had.card_label) ?? "saved card"})` : ""} was removed at Stripe, so we paused the top-up. No other card is charged for it.`,
        `Resume it on your billing page, on your main card: ${((env as Env).BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing`
      ],
      `monthly-card-gone-${s.id}-${had.payment_method_id}`
    ).catch((e) => console.error("monthly top-up: card gone, not emailed", String(e).slice(0, 160)));
    return syncMonthly(env, s.id, now, { ...paused, paused: true });
  }
  const next = s.next ? new Date(s.next * 1000).toISOString() : null;
  // The wallet's card first (only when it has none: a card saved before
  // stays), with its bonus, before the row says trialing: a draw in between
  // must not see the trial without its bonus (walletCheck would end it)
  let endTrialNow = false;
  let carded = false;
  if (live(status) && s.card) {
    const w = await db.prepare(`SELECT payment_method_id FROM wallet WHERE user_id = ?`).bind(userId).first<{ payment_method_id: string | null }>();
    if (!w?.payment_method_id) {
      await db.batch([
        ensureWalletStatement(db, userId, now),
        db.prepare(`UPDATE wallet SET payment_method_id = ?, card_label = ?, updated_at = ? WHERE user_id = ? AND payment_method_id IS NULL`).bind(s.card.id, s.card.label, nowIso(now), userId)
      ]);
      const bonus = await grantCardBonus(env, userId, s.card.fingerprint, now);
      // No bonus for this card: nothing to use up first, so no trial
      endTrialNow = !bonus && s.status === "trialing" && !(await db.prepare(`SELECT 1 AS x FROM card_bonus WHERE user_id = ?`).bind(userId).first());
    }
    carded = true;
    // Agents buying, when the box was ticked: on the wallet's card, when it is this one (agent-mandate.ts)
    if (s.metadata?.agents_mandate) {
      const walletCard = await db.prepare(`SELECT payment_method_id, card_label FROM wallet WHERE user_id = ?`).bind(userId).first<{ payment_method_id: string | null; card_label: string | null }>();
      if (walletCard?.payment_method_id === s.card.id) await mandateFromCheckout(db, userId, s.metadata, { customer: s.customer, paymentMethod: s.card.id, label: walletCard.card_label || s.card.label });
      else console.error("agents buying: not stored, the subscription's card isn't the wallet's", s.id);
    }
  }
  await db
    .prepare(
      `INSERT INTO monthly_topup (user_id, subscription_id, amount_cents, status, next_charge_at, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(user_id) DO UPDATE SET subscription_id = excluded.subscription_id, amount_cents = excluded.amount_cents, status = excluded.status,
         next_charge_at = excluded.next_charge_at, updated_at = excluded.updated_at,
         trial_ended_at = CASE WHEN monthly_topup.subscription_id IS excluded.subscription_id THEN monthly_topup.trial_ended_at ELSE NULL END`
    )
    .bind(userId, s.id, s.cents || had?.amount_cents || 0, status, live(status) ? next : null, nowIso(now))
    .run();
  if (s.card) {
    await db
      .prepare(`UPDATE monthly_topup SET card_label = COALESCE(?1, CASE WHEN payment_method_id = ?2 THEN card_label END), payment_method_id = ?2 WHERE user_id = ?3`)
      .bind(s.card.label, s.card.id, userId)
      .run()
      .catch((e) => {
        // Before migration 0206
        if (!/no such column/i.test(String((e as Error)?.message ?? e))) throw e;
      });
  }
  if (endTrialNow) await endTrial(env, userId, s.id, now);
  if (carded) await notifyCompanies(env, userId).catch(() => undefined);
  return monthlyOf(db, userId);
}

/** The trial ends now (the first charge): once per subscription. */
async function endTrial(env: MonthlyEnv, userId: string, subscriptionId: string, now = Date.now()): Promise<boolean> {
  const claimed = await env.DB.prepare(`UPDATE monthly_topup SET trial_ended_at = ? WHERE user_id = ? AND subscription_id = ? AND trial_ended_at IS NULL RETURNING user_id`)
    .bind(nowIso(now), userId, subscriptionId)
    .first();
  if (!claimed) return false;
  try {
    await monthlyStripe.update(env, subscriptionId, { trial_end: "now", proration_behavior: "none" });
    return true;
  } catch (e) {
    console.error("monthly top-up: trial not ended", String((e as Error)?.message || e).slice(0, 200));
    await env.DB.prepare(`UPDATE monthly_topup SET trial_ended_at = NULL WHERE user_id = ? AND subscription_id = ?`).bind(userId, subscriptionId).run();
    return false;
  }
}

/** After a draw (wallet-stripe.ts walletCheck), while the monthly top-up
 *  waits for its first charge (trialing, or the trial ended less than a
 *  day ago and no invoice credited since): the bonus used up (below
 *  MONTHLY.trialEndBelowUsd) charges it now. True while that first charge
 *  is pending: no auto-recharge then (the card would be charged twice). */
export async function chargeWhenBonusUsed(env: MonthlyEnv, userId: string, availableMicros: number, now = Date.now()): Promise<boolean> {
  if (!env.STRIPE_SECRET_KEY) return false;
  const r = await env.DB.prepare(
    `SELECT m.subscription_id, m.status, m.trial_ended_at,
            EXISTS (SELECT 1 FROM wallet_ledger l WHERE l.user_id = m.user_id AND l.kind = 'monthly' AND l.created_at >= COALESCE(m.trial_ended_at, m.created_at)) AS credited
       FROM monthly_topup m WHERE m.user_id = ? AND m.status IN ('trialing', 'active', 'past_due')`
  )
    .bind(userId)
    .first<{ subscription_id: string | null; status: string; trial_ended_at: string | null; credited: number }>()
    .catch(() => null);
  if (!r?.subscription_id) return false;
  if (r.trial_ended_at) return !r.credited && Date.parse(r.trial_ended_at) > now - 86400_000;
  if (r.status !== "trialing") return false;
  if (availableMicros < MONTHLY.trialEndBelowUsd * 1_000_000) await endTrial(env, userId, r.subscription_id, now);
  return true;
}

/** A paid invoice of a monthly top-up: its amount without tax credited
 *  once (by its PaymentIntent). True when credited now. */
export async function creditInvoice(env: MonthlyEnv, invoiceId: string, now = Date.now()): Promise<boolean> {
  const inv = await monthlyStripe.invoice(env, invoiceId);
  if (inv.status !== "paid" || !inv.subscription || inv.creditCents <= 0) return false;
  const row = await env.DB.prepare(`SELECT user_id FROM monthly_topup WHERE subscription_id = ?`).bind(inv.subscription).first<{ user_id: string }>();
  const userId = row?.user_id ?? (await syncMonthly(env, inv.subscription, now))?.user_id;
  if (!userId) return false;
  // Paid credit always with its payment (refunds and disputes find it by
  // it): none yet, so Stripe sends the event again (the webhook answers 500)
  if (!inv.paymentIntent) throw new Error(`monthly top-up: paid invoice ${inv.id} without a PaymentIntent`);
  const ref = `pi:${inv.paymentIntent}`;
  const [, ins] = await env.DB.batch([
    ensureWalletStatement(env.DB, userId, now),
    env.DB.prepare(`INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, 'monthly', ?, ?, ?, ?, ?)`).bind(
      userId,
      inv.creditCents * CENT,
      ref,
      inv.paymentIntent,
      `monthly top-up (${inv.id})`,
      nowIso(now)
    )
  ]);
  if (!ins?.meta?.changes) return false;
  // Paid: the grace after a failed recharge ends too (as settlePayment)
  if (pricingV3BillingOn(env)) await env.DB.prepare(`UPDATE wallet SET recharge_failed_at = NULL, updated_at = ? WHERE user_id = ? AND recharge_failed_at IS NOT NULL`).bind(nowIso(now), userId).run();
  await notifyCompanies(env, userId);
  return true;
}

/** Whether a webhook object is the monthly top-up's (its metadata, or a
 *  subscription id we know). */
async function ours(db: D1Database, metadata: any, subscription: string | null): Promise<boolean> {
  if (metadata?.op_kind === MONTHLY_KIND) return true;
  if (!subscription) return false;
  return !!(await db.prepare(`SELECT 1 AS x FROM monthly_topup WHERE subscription_id = ?`).bind(subscription).first().catch(() => null));
}

/** The monthly top-up's webhook events: true when the event was its. */
export async function handleMonthlyEvent(env: MonthlyEnv, event: { type: string; data: { object: any } }): Promise<boolean> {
  const o = event.data.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      if (o.mode !== "subscription" || o.metadata?.op_kind !== MONTHLY_KIND) return false;
      const sub = typeof o.subscription === "string" ? o.subscription : o.subscription?.id;
      if (sub) await syncMonthly(env, sub);
      return true;
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      if (!(await ours(env.DB, o.metadata, String(o.id || "")))) return false;
      await syncMonthly(env, String(o.id));
      return true;
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const sub = o.parent?.subscription_details?.subscription ?? (typeof o.subscription === "string" ? o.subscription : (o.subscription?.id ?? null));
      const meta = o.parent?.subscription_details?.metadata ?? o.subscription_details?.metadata ?? o.lines?.data?.[0]?.metadata;
      if (!(await ours(env.DB, meta, sub))) return false;
      if (event.type === "invoice.paid") await creditInvoice(env, String(o.id));
      else if (sub) await syncMonthly(env, sub);
      return true;
    }
  }
  return false;
}

// ---------- Changes ----------

/** The main card changed (wallet-stripe.ts setMainCard): the monthly
 *  top-up is charged to it too. Not done: /billing keeps showing its card. */
export async function monthlyOnCard(env: MonthlyEnv, userId: string, paymentMethod: string, now = Date.now()): Promise<void> {
  const had = await monthlyOf(env.DB, userId);
  if (!had?.subscription_id || !live(had.status)) return;
  try {
    await monthlyStripe.update(env, had.subscription_id, { default_payment_method: paymentMethod });
    await syncMonthly(env, had.subscription_id, now);
  } catch (e) {
    console.error("monthly top-up: card not changed", had.subscription_id, String((e as Error)?.message || e).slice(0, 200));
  }
}

/** The subscription's item at `cents` (price_data on our product). */
export const itemPrice = (env: Pick<Env, "STRIPE_TAX">, product: string, cents: number) => ({
  currency: "usd",
  product,
  unit_amount: cents,
  recurring: { interval: "month" as const },
  ...(stripeTaxOn(env) ? { tax_behavior: "exclusive" as const } : {})
});

/** The Checkout that saves the card and starts the subscription. Pure. */
export function monthlyCheckoutParams(
  env: Pick<Env, "STRIPE_TAX">,
  o: { customer: string; cents: number; userId: string; product: string; trialEnd: number | null; returnUrl: string; brand: Brand; now?: number; mandate?: MandateAsk | null; mandateNotHere?: boolean }
) {
  const metadata = { op_kind: MONTHLY_KIND, user_id: o.userId, ...mandateMetadata(o.mandate) };
  const trialEnd = trialEndOf(o.trialEnd, o.now ?? Date.now());
  const trial = trialEnd ? { trial_end: trialEnd } : {};
  return {
    mode: "subscription" as const,
    customer: o.customer,
    line_items: [{ quantity: 1, price_data: itemPrice(env, o.product, o.cents) }],
    subscription_data: { metadata, description: `${o.brand.name} monthly usage credit`, ...trial },
    metadata,
    custom_text: { submit: { message: MONTHLY_TERMS(o.brand, o.cents) } },
    ...checkoutTaxParams(env),
    // (agents=card: /billing says the ticked box didn't turn it on)
    success_url: `${o.returnUrl}?monthly=started${o.mandateNotHere ? "&agents=card" : ""}`,
    cancel_url: `${o.returnUrl}?monthly=cancelled`
  };
}

/** The terms, on Stripe's page and /billing. */
export const MONTHLY_TERMS = (brand: Brand, cents: number) =>
  `${money(cents / 100)} of ${brand.name} usage credit added to your wallet every month, until you pause or stop it. A $${MONTHLY.bonusUsd} bonus on your first card. With this card your AI may also buy domains and phone numbers within your limits, with a receipt for each.`;

/** pending: Stripe gave no clear answer, so it may have started */
export type MonthlyOutcome = { ok: true; text: string; redirect?: string; pending?: boolean } | { ok: false; error: string };

/**
 * Start, raise, change or resume the monthly top-up at `cents`: only from
 * the founder's own click (/billing's button, a POST). A live one is
 * changed (from its next charge) and resumed; else it starts with the
 * first charge now (no trial: they typed the amount there), on the saved
 * card, or on Stripe's Checkout (no card, or the card or VAT needs the
 * founder: then nothing was charged). One at a time per user: two yeses, or
 * a yes and /billing, with two amounts are two idempotency keys, and one
 * key for both would still let two start around its minute.
 */
export async function setMonthlyByFounder(env: MonthlyEnv, user: { id: string; email: string }, cents: number, o: { origin: string; brand: Brand; customer: () => Promise<string>; now?: number; mandate?: MandateAsk | null }): Promise<MonthlyOutcome> {
  if (!Number.isInteger(cents) || cents < MONTHLY.min * 100 || cents > MONTHLY.max * 100) return { ok: false, error: `An amount from $${MONTHLY.min} to $${MONTHLY.max} a month.` };
  if (!env.STRIPE_SECRET_KEY) return { ok: false, error: "Payments aren't available right now. Try again later." };
  let release: (() => Promise<void>) | null;
  try {
    release = await lockFor(env.DB, `monthly:${user.id}`);
  } catch (e) {
    console.error("monthly top-up: no lock", String((e as Error)?.message || e).slice(0, 160));
    return { ok: false, error: "Something went wrong on our side. Nothing was started or charged. Try again in a minute." };
  }
  if (!release) return { ok: false, error: "Another change of the monthly top-up is running. Nothing was started or charged for this one. See what it is in a few minutes." };
  let out: MonthlyOutcome | null = null;
  try {
    out = await setMonthlyLocked(env, user, cents, o);
    return out;
  } finally {
    // (no clear answer from Stripe: kept till it ends, so none starts beside it)
    if (!(out?.ok && out.pending)) await release();
  }
}

async function setMonthlyLocked(env: MonthlyEnv, user: { id: string; email: string }, cents: number, o: { origin: string; brand: Brand; customer: () => Promise<string>; now?: number; mandate?: MandateAsk | null }): Promise<MonthlyOutcome> {
  const now = o.now ?? Date.now();
  const db = env.DB;
  const had = await monthlyOf(db, user.id);
  const product = await monthlyStripe.product(env);
  if (had?.subscription_id && live(had.status)) {
    const s = await monthlyStripe.retrieve(env, had.subscription_id);
    const params: Record<string, unknown> = { proration_behavior: "none" };
    if (s.cents !== cents && s.itemId) params.items = [{ id: s.itemId, price_data: itemPrice(env, s.product || product, cents) }];
    if (s.paused) params.pause_collection = "";
    // Its card was deleted at Stripe: their click resumes it on the main card
    const main = s.card ? null : await db.prepare(`SELECT payment_method_id AS pm FROM wallet WHERE user_id = ?`).bind(user.id).first<{ pm: string | null }>();
    if (main?.pm) params.default_payment_method = main.pm;
    if (Object.keys(params).length > 1) await syncMonthly(env, s.id, now, await monthlyStripe.update(env, s.id, params));
    return { ok: true, text: `Monthly top-up: ${money(cents / 100)} a month${s.paused ? ", resumed" : ""}, from the next charge.` };
  }
  const customer = await o.customer();
  const w = await db.prepare(`SELECT payment_method_id FROM wallet WHERE user_id = ?`).bind(user.id).first<{ payment_method_id: string | null }>();
  const returnUrl = o.origin + "/billing";
  if (w?.payment_method_id) {
    let runs: string | null;
    try {
      runs = await monthlyStripe.before(env, customer);
    } catch (e) {
      console.error("monthly top-up: not started, Stripe's pages not closed", String((e as Error)?.message || e).slice(0, 200));
      return { ok: false, error: "Stripe couldn't say whether one was just started on its page, so nothing was started or charged now. Try again in a few minutes." };
    }
    if (runs) {
      await syncMonthly(env, runs, now).catch((e) => console.error("monthly top-up: left to the webhook", String(e).slice(0, 160)));
      return { ok: false, error: "A monthly top-up was just started on Stripe's page. Nothing more was started or charged now." };
    }
    let sub: MonthlySub | null = null;
    try {
      sub = await monthlyStripe.create(
        env,
        {
          customer,
          items: [{ price_data: itemPrice(env, product, cents) }],
          default_payment_method: w.payment_method_id,
          off_session: true,
          payment_behavior: "error_if_incomplete",
          proration_behavior: "none",
          description: `${o.brand.name} monthly usage credit`,
          metadata: { op_kind: MONTHLY_KIND, user_id: user.id, ...mandateMetadata(o.mandate) },
          ...(stripeTaxOn(env) ? { automatic_tax: { enabled: true } } : {})
        },
        `monthly-${user.id}-${cents}-${Math.floor(now / 60_000)}`
      );
    } catch (e) {
      const err = e as { type?: string; code?: string; message?: string };
      console.error("monthly top-up: not started on the saved card", String(err?.message || e).slice(0, 200));
      // The card needs the founder (3-D Secure, declined) or VAT needs an
      // address: nothing was charged, so Stripe's page. Anything else (a
      // time-out) may have started it: never a second page to pay on
      if (!cardUnusable(err) && !["customer_tax_location_invalid", "subscription_payment_intent_requires_action"].includes(String(err?.code))) {
        if (surelyRefused(err)) return { ok: false, error: "Stripe refused it. Nothing was started or charged. Try again later, or write to support." };
        return { ok: true, pending: true, text: `Stripe is confirming the monthly top-up of ${money(cents / 100)}: it shows on the billing page when it has started. Don't start it again now.` };
      }
    }
    if (sub) {
      // (failed: the webhook mirrors it)
      await syncMonthly(env, sub.id, now, sub).catch((e) => console.error("monthly top-up: started, left to the webhook", String(e).slice(0, 160)));
      return { ok: true, text: `Monthly top-up on: ${money(cents / 100)} a month on your saved card, the first now.` };
    }
  }
  // A ticked box with a card already saved: Stripe's page takes another
  // card, and Agents buying covers the wallet's card only (agentPayer).
  // Not carried; /billing says so on the way back
  const otherCard = !!(o.mandate && w?.payment_method_id);
  const url = await monthlyStripe.checkout(
    env,
    monthlyCheckoutParams(env, { customer, cents, userId: user.id, product, trialEnd: null, returnUrl, brand: o.brand, now, mandate: otherCard ? null : o.mandate, mandateNotHere: otherCard })
  );
  return { ok: true, text: "On to Stripe.", redirect: url };
}

/**
 * The link (a GET of /billing?monthly=N: the agent's propose, /pricing's
 * Start), opened signed in: straight to Stripe's Checkout for `cents`, the
 * first charge after the trial (firstChargeAt: MONTHLY.trialDays after the
 * bonus, or when the bonus is used up; Checkout's 48-hour rule). The
 * founder confirms on Stripe's page: this never makes a subscription
 * itself, so a GET charges no saved card. Null (the page, with the amount
 * filled in) for a live one (changing or resuming is their click there),
 * an amount out of bounds, no Stripe, or over the day's sessions.
 */
export async function monthlyLinkCheckout(env: MonthlyEnv, user: { id: string }, cents: number, o: { origin: string; brand: Brand; customer: () => Promise<string>; now?: number }): Promise<string | null> {
  const now = o.now ?? Date.now();
  if (!Number.isInteger(cents) || cents < MONTHLY.min * 100 || cents > MONTHLY.max * 100 || !env.STRIPE_SECRET_KEY) return null;
  const db = env.DB;
  const had = await monthlyOf(db, user.id);
  if (had && live(had.status)) return null;
  if (!(await reserveDailyLimit(db, `billing_monthly_link:${user.id}`, MONTHLY_LINK_CHECKOUTS_PER_DAY))) return null;
  const [product, customer, firstAt] = await Promise.all([monthlyStripe.product(env), o.customer(), firstChargeAt(db, user.id, now)]);
  return monthlyStripe.checkout(env, monthlyCheckoutParams(env, { customer, cents, userId: user.id, product, trialEnd: firstAt, returnUrl: o.origin + "/billing", brand: o.brand, now }));
}

/** Lower (never raise), pause or stop: at once, from the agent too. */
export async function changeMonthly(env: MonthlyEnv, userId: string, op: { lower: number } | "pause" | "stop", now = Date.now()): Promise<MonthlyOutcome> {
  const had = await monthlyOf(env.DB, userId);
  if (!had?.subscription_id || !live(had.status)) return { ok: false, error: "No monthly top-up runs." };
  if (!env.STRIPE_SECRET_KEY) return { ok: false, error: "Payments aren't available right now. Try again later." };
  if (op === "stop") {
    await monthlyStripe.cancel(env, had.subscription_id);
    await env.DB.prepare(`UPDATE monthly_topup SET status = 'canceled', next_charge_at = NULL, updated_at = ? WHERE user_id = ? AND subscription_id = ?`).bind(nowIso(now), userId, had.subscription_id).run();
    await notifyCompanies(env, userId).catch(() => undefined);
    return { ok: true, text: "Monthly top-up stopped. Credit already added stays." };
  }
  if (op === "pause") {
    if (had.status === "paused") return { ok: true, text: "Paused already." };
    await syncMonthly(env, had.subscription_id, now, await monthlyStripe.update(env, had.subscription_id, { pause_collection: { behavior: "void" } }));
    return { ok: true, text: "Monthly top-up paused: no charges until it is resumed. Without auto-recharge, apps past the free limits, a phone number, ads and more email need it resumed (or auto-recharge on) to keep the card gate." };
  }
  const cents = op.lower;
  if (!Number.isInteger(cents) || cents < MONTHLY.min * 100) return { ok: false, error: `At least $${MONTHLY.min} a month (or pause or stop it).` };
  if (cents > had.amount_cents) return { ok: false, error: "Higher only by the founder's own click: propose gives the link." };
  if (cents === had.amount_cents) return { ok: true, text: "Unchanged." };
  const s = await monthlyStripe.retrieve(env, had.subscription_id);
  if (!s.itemId) return { ok: false, error: "The subscription couldn't be read. Try again in a minute." };
  await syncMonthly(env, s.id, now, await monthlyStripe.update(env, s.id, { proration_behavior: "none", items: [{ id: s.itemId, price_data: itemPrice(env, s.product || MONTHLY_PRODUCT, cents) }] }));
  return { ok: true, text: `Lowered to ${money(cents / 100)} a month, from the next charge.` };
}

/** For the wallet tool and whoami: the monthly top-up in a few fields. */
export async function monthlyView(db: D1Database, userId: string, origin: string): Promise<Record<string, unknown>> {
  const r = await monthlyOf(db, userId);
  if (!r || !live(r.status))
    return { on: false, propose: `walletSettings monthlyTopUp with step "propose" and amount (default $${MONTHLY.defaultUsd}): a link straight to Stripe's checkout; the founder confirms there.` };
  return {
    on: r.status !== "paused",
    amountUsd: r.amount_cents / 100,
    status: r.status === "trialing" ? "waiting for the first charge" : r.status,
    ...(r.next_charge_at && r.status !== "paused" ? { nextChargeOn: r.next_charge_at.slice(0, 10) } : {}),
    ...(r.status === "past_due" ? { note: `The last charge failed: the founder updates the card on ${origin}/billing.` } : {})
  };
}

