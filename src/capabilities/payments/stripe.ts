import Stripe from "stripe";
import { autoChargeOf, pricingV3On } from "../../platform/pricing";
import type { Env } from "../../platform/types";
import { recordRevenue } from "../../platform/metrics";
import { releaseUserDomains } from "../domains/domains";
import { releaseUserMailDomains } from "../email/mail-domain";
import { planActive, wakeCompany } from "../../platform/plan";
import { LEGACY_PLAN_CENTS } from "../../platform/usage";
import { handleWalletEvent, TOPUP_KIND } from "./wallet-stripe";
import { handleDomainSaleEvent } from "../domains/domain-sales";
import { PLAN_PRICE, recordFunnel, TRIAL_DAYS } from "../../platform/paywall";
import { alertOwner } from "../../platform/owner-alert";
import type { StripeSubscriptionLite } from "../../platform/trial-funnel";

/** The trial's end while a subscription is trialing (user_billing
 *  trial_ends_at, migration 0063), else NULL. Never fails the webhook (a
 *  deploy before the migration only loses the trial's end). */
async function setTrialEnd(env: Env, where: { userId: string } | { subscriptionId: string }, sub: { status?: string; trial_end?: number | null }): Promise<void> {
  const at = sub.status === "trialing" && sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
  try {
    if ("userId" in where) await env.DB.prepare(`UPDATE user_billing SET trial_ends_at = ? WHERE user_id = ?`).bind(at, where.userId).run();
    else await env.DB.prepare(`UPDATE user_billing SET trial_ends_at = ? WHERE stripe_subscription_id = ?`).bind(at, where.subscriptionId).run();
  } catch (e) {
    console.error("trial end not stored", String(e).slice(0, 160));
  }
}

/** The plan's price per company (user_billing.plan_unit_cents, migration
 *  0069): it sets the apps' included usage (usage.ts includedForPrice).
 *  Never fails the webhook (a deploy before the migration only keeps the
 *  old included amount). */
export async function setPlanPrice(env: Env, where: { userId: string } | { subscriptionId: string }, sub: { created?: number; items?: { data?: { price?: { unit_amount?: number | null } }[] } }, nowMs = Date.now()): Promise<void> {
  const unit = sub.items?.data?.[0]?.price?.unit_amount;
  if (!Number.isInteger(unit)) return;
  try {
    if ("userId" in where) await env.DB.prepare(`UPDATE user_billing SET plan_unit_cents = ? WHERE user_id = ?`).bind(unit, where.userId).run();
    // A subscription that drops from the old price (5000 and up; unknown for one older than a day) to the new: the old
    // included usage runs to the end of this month (as the plan move does: also when its own write failed)
    else
      await env.DB.prepare(
        `UPDATE user_billing SET plan_legacy_until = CASE WHEN ?1 < ?4 AND (plan_unit_cents >= ?4 OR (plan_unit_cents IS NULL AND ?5 < ?6)) THEN COALESCE(plan_legacy_until, ?3) ELSE plan_legacy_until END,
           plan_unit_cents = ?1 WHERE stripe_subscription_id = ?2`
      )
        .bind(unit, where.subscriptionId, new Date(Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth() + 1, 1)).toISOString(), LEGACY_PLAN_CENTS, Number(sub.created) || 0, Math.floor(nowMs / 1000) - 86400)
        .run();
  } catch (e) {
    console.error("plan price not stored", String(e).slice(0, 160));
  }
}

export function getStripe(env: Env): Stripe {
  return new Stripe(env.STRIPE_SECRET_KEY);
}

export async function createOrGetCustomer(
  env: Env,
  userId: string,
  email: string
): Promise<string> {
  // Check if we already have a customer ID
  const row = await env.DB.prepare(
    `SELECT stripe_customer_id FROM user_billing WHERE user_id = ?`
  )
    .bind(userId)
    .first<{ stripe_customer_id: string | null }>();

  if (row?.stripe_customer_id) {
    return row.stripe_customer_id;
  }

  // Create Stripe customer
  const stripe = getStripe(env);
  const customer = await stripe.customers.create({
    email,
    metadata: { user_id: userId },
  });

  // Upsert into user_billing
  await env.DB.prepare(
    `INSERT INTO user_billing (user_id, stripe_customer_id) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET stripe_customer_id = ?`
  )
    .bind(userId, customer.id, customer.id)
    .run();

  return customer.id;
}

// ---------- VAT on our own sales (Stripe Tax) ----------
// Jan, 6 Dec 2026: Stripe Tax on everything founders buy from us on our own
// Stripe account (the Company plan, wallet top-ups and recharges), behind
// STRIPE_TAX = "1" until Stripe Tax is set up in the Dashboard (head
// office, NL and EU OSS registrations, default tax code). Prices are
// exclusive of VAT: the Company plan's price (STRIPE_PRICE_COMPANY) must
// have tax_behavior "exclusive". Checkout asks for the billing address
// (kept on the customer, so off-session recharges can be taxed) and a tax
// id: an EU business with a valid VAT id gets the reverse charge.
// Founders' own sales (Connect accounts) are not touched: their tax is
// their own setup.

/** Stripe Tax on our own checkouts is on (Jan turns it on once the Dashboard is set up). */
export const stripeTaxOn = (env: Pick<Env, "STRIPE_TAX">) => env.STRIPE_TAX === "1";
/** Stripe's tax code for what we sell: Software as a service (SaaS) - business use */
export const SAAS_TAX_CODE = "txcd_10103001";

/** The Company plan's price as Stripe has it (STRIPE_PRICE_COMPANY): the
 *  pages show its amount, and /admin/metrics warns when it isn't the $20
 *  price (exclusive of tax). Unknown (no key, Stripe down): null. */
export interface PlanPriceCheck {
  id: string;
  /** cents a month, USD; null when not a monthly USD price */
  monthlyUsdCents: number | null;
  taxBehavior: string | null;
  /** $20.00 a month, tax exclusive */
  ok: boolean;
}
export const PLAN_UNIT_CENTS = 2000;
/** How long a read of the plan's price may take */
export const PLAN_PRICE_TIMEOUT_MS = 2_500;
let planPriceCache: { at: number; key: string; value: PlanPriceCheck | null } | null = null;
/** For the tests: read the price again. */
export const forgetPlanPrice = () => (planPriceCache = null);
export async function planPriceCheck(env: Pick<Env, "STRIPE_SECRET_KEY" | "STRIPE_PRICE_COMPANY"> & { PLAN_PRICE_CENTS?: string }, read = (id: string) => getStripe(env as Env).prices.retrieve(id), maxAgeMs = 10 * 60_000): Promise<PlanPriceCheck | null> {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_PRICE_COMPANY) return null;
  if (planPriceCache && planPriceCache.key === env.STRIPE_PRICE_COMPANY && Date.now() - planPriceCache.at < maxAgeMs) return planPriceCache.value;
  let value: PlanPriceCheck | null = null;
  try {
    // At most PLAN_PRICE_TIMEOUT_MS: a page or a tool never waits on Stripe longer (then: the last price, or no amount)
    let timer: ReturnType<typeof setTimeout> | undefined;
    const p = await Promise.race([
      read(env.STRIPE_PRICE_COMPANY),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer within ${PLAN_PRICE_TIMEOUT_MS} ms`)), PLAN_PRICE_TIMEOUT_MS)))
    ]).finally(() => clearTimeout(timer));
    const monthly = p.currency === "usd" && p.recurring?.interval === "month" && (p.recurring?.interval_count ?? 1) === 1 && Number.isInteger(p.unit_amount) ? (p.unit_amount as number) : null;
    value = { id: p.id, monthlyUsdCents: monthly, taxBehavior: p.tax_behavior ?? null, ok: monthly === PLAN_UNIT_CENTS && p.tax_behavior === "exclusive" };
  } catch (e) {
    console.error("plan price not read", String((e as Error)?.message || e).slice(0, 160));
    // Stripe unreachable: the last price read stays (tried again in a
    // minute); never a guess
    const last = planPriceCache?.key === env.STRIPE_PRICE_COMPANY ? planPriceCache.value : null;
    // Never read: the configured price (PLAN_PRICE_CENTS, kept beside
    // STRIPE_PRICE_COMPANY), not ok, so nothing that needs Stripe's own
    // answer (the plan move, VAT) runs on it
    const configured = Number(env.PLAN_PRICE_CENTS);
    const value = last ?? (Number.isInteger(configured) && configured > 0 ? { id: env.STRIPE_PRICE_COMPANY, monthlyUsdCents: configured, taxBehavior: null, ok: false } : null);
    planPriceCache = { at: Date.now() - 9 * 60_000, key: env.STRIPE_PRICE_COMPANY, value };
    return value;
  }
  planPriceCache = { at: Date.now(), key: env.STRIPE_PRICE_COMPANY, value };
  return value;
}

/** A price in cents as text: "$20", "$19.99" */
export const usdText = (cents: number) => `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`;

/** The plan's price in words for the founder and the AI ("$20 a month per
 *  company"): the price Stripe charges (STRIPE_PRICE_COMPANY, or the last
 *  one read), else PLAN_PRICE, which names no amount (never a guess). */
export async function planPriceText(env: Pick<Env, "STRIPE_SECRET_KEY" | "STRIPE_PRICE_COMPANY"> & { PLAN_PRICE_CENTS?: string }): Promise<string> {
  const c = await planPriceCheck(env).catch(() => null);
  const cents = c?.monthlyUsdCents;
  return typeof cents === "number" && cents > 0 ? `${usdText(cents)} a month per company` : PLAN_PRICE;
}

/** The Checkout Session parameters for VAT (none while STRIPE_TAX is off). */
export function checkoutTaxParams(env: Pick<Env, "STRIPE_TAX">): {
  automatic_tax?: { enabled: true };
  billing_address_collection?: "required";
  tax_id_collection?: { enabled: true };
  customer_update?: { address: "auto"; name: "auto" };
} {
  if (!stripeTaxOn(env)) return {};
  return {
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    customer_update: { address: "auto", name: "auto" }
  };
}

/** The Company plan's Checkout Session (without the customer's URLs). */
export function planCheckoutParams(env: Pick<Env, "STRIPE_PRICE_COMPANY" | "STRIPE_TAX">, customerId: string, quantity: number, returnUrl: string, opts: { trial?: boolean; priceTaxExclusive?: boolean } = {}) {
  return {
    customer: customerId,
    mode: "subscription" as const,
    line_items: [{ price: env.STRIPE_PRICE_COMPANY, quantity }],
    ...(opts.trial ? { subscription_data: { trial_period_days: TRIAL_DAYS } } : {}),
    // VAT only on a price that says it is exclusive of tax (Checkout refuses automatic tax otherwise)
    ...(opts.priceTaxExclusive === false ? {} : checkoutTaxParams(env)),
    success_url: `${returnUrl}?billing=success`,
    cancel_url: `${returnUrl}?billing=cancelled`
  };
}

/** Checkout for the Company plan. trial: the 3-day trial (TRIAL_DAYS),
 *  only for a founder who never had a subscription or a trial
 *  (mcp-account.ts checkoutFor decides). With STRIPE_TAX on, VAT is added
 *  (checkoutTaxParams) and the subscription keeps automatic tax on its
 *  invoices. */
export async function createCheckoutSession(
  env: Env,
  customerId: string,
  quantity: number,
  returnUrl: string,
  opts: { trial?: boolean } = {}
): Promise<string> {
  const stripe = getStripe(env);
  const check = stripeTaxOn(env) ? await planPriceCheck(env) : null;
  const session = await stripe.checkout.sessions.create(planCheckoutParams(env, customerId, quantity, returnUrl, { ...opts, priceTaxExclusive: !stripeTaxOn(env) || check?.taxBehavior === "exclusive" }));
  return session.url!;
}

/** Subscription states that still hold the founder's plan (or will):
 *  a new Checkout next to one of these would make a second subscription. */
export const LIVE_SUBSCRIPTION_STATES = ["active", "trialing", "past_due", "unpaid", "incomplete", "paused"];

/** A Stripe customer's subscriptions, ended ones included: did they ever
 *  have one (no second trial), and is one still live (no second checkout:
 *  the billing portal instead)? */
export async function customerSubscriptions(env: Env, customerId: string): Promise<{ any: boolean; live: boolean }> {
  const stripe = getStripe(env);
  const subs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 }).autoPagingToArray({ limit: 1000 });
  return { any: subs.length > 0, live: subs.some((s) => LIVE_SUBSCRIPTION_STATES.includes(s.status)) };
}

export async function createPortalSession(
  env: Env,
  customerId: string,
  returnUrl: string
): Promise<string> {
  const stripe = getStripe(env);
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });
  return session.url;
}

/** The billing portal straight at changing the subscription (the number of
 *  companies): the founder picks it and confirms on Stripe's page, and the
 *  webhook (customer.subscription.updated) syncs the plan. */
export async function createSubscriptionUpdateSession(
  env: Env,
  customerId: string,
  subscriptionId: string,
  returnUrl: string
): Promise<string> {
  const stripe = getStripe(env);
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
    flow_data: { type: "subscription_update", subscription_update: { subscription: subscriptionId } },
  });
  return session.url;
}

/** A second subscription (two Checkouts at once, the other one live):
 *  cancel it at once, without a proration invoice, and give back what its
 *  first invoice took (a Checkout without a trial charges at once). The
 *  refund's idempotency key is per subscription, so a replayed webhook
 *  refunds once. text: for the owner's alert. */
export async function cancelSecondSubscription(stripe: Stripe, subId: string): Promise<{ cancelled: boolean; refunded: boolean; text: string }> {
  let sub: Stripe.Subscription | null = null;
  try {
    sub = await stripe.subscriptions.cancel(subId, { invoice_now: false, prorate: false });
  } catch (e) {
    // A replayed webhook: cancelled already is fine
    const now = await stripe.subscriptions.retrieve(subId).catch(() => null);
    if (now?.status === "canceled") sub = now;
    else console.error("second subscription not cancelled", String(e).slice(0, 200));
  }
  try {
    const latest = sub?.latest_invoice ?? (await stripe.subscriptions.retrieve(subId)).latest_invoice;
    const invoiceId = typeof latest === "string" ? latest : latest?.id;
    if (!invoiceId) return { cancelled: !!sub, refunded: false, text: "Nothing was charged for it (no invoice)." };
    const inv = (await stripe.invoices.retrieve(invoiceId)) as any;
    const paid = Number(inv.amount_paid) || 0;
    if (inv.status !== "paid" || paid <= 0) return { cancelled: !!sub, refunded: false, text: `Nothing was charged for it (invoice ${invoiceId}: ${inv.status}, ${paid} paid).` };
    // The payment of that invoice (newer API: payment_intent; older: charge)
    const pi = typeof inv.payment_intent === "string" ? inv.payment_intent : inv.payment_intent?.id;
    const charge = typeof inv.charge === "string" ? inv.charge : inv.charge?.id;
    if (!pi && !charge) return { cancelled: !!sub, refunded: false, text: `Its invoice ${invoiceId} was paid (${paid} ${inv.currency}) but has no payment to refund: refund it in Stripe.` };
    const refund = await stripe.refunds.create(pi ? { payment_intent: pi } : { charge }, { idempotencyKey: `second-sub-refund-${subId}` });
    return { cancelled: !!sub, refunded: true, text: `Its first invoice ${invoiceId} was paid: ${paid} ${String(inv.currency || "").toUpperCase()} (smallest unit) refunded in full (refund ${refund.id}).` };
  } catch (e) {
    console.error("second subscription not refunded", String(e).slice(0, 200));
    return { cancelled: !!sub, refunded: false, text: `Its invoice couldn't be checked or refunded (${String((e as Error)?.message || e).slice(0, 120)}): check it in Stripe.` };
  }
}

export async function handleWebhook(
  env: Env,
  request: Request
): Promise<Response> {
  const stripe = getStripe(env);
  const body = await request.text();
  const sig = request.headers.get("stripe-signature");

  if (!sig) {
    return Response.json({ error: "Missing signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      body,
      sig,
      env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err: any) {
    return Response.json(
      { error: "Invalid signature: " + err.message },
      { status: 400 }
    );
  }

  // Domains bought here: purchases, renewals, and refunds or disputes of
  // their payments (domain-sales.ts)
  // A domain event that failed (not set up, D1 or Stripe errors): 500, so
  // Stripe sends it again; nothing is acknowledged that wasn't handled
  let domainEvent = false;
  try {
    domainEvent = await handleDomainSaleEvent(env, event as unknown as { type: string; data: { object: any } });
  } catch (e) {
    console.error("domain stripe event failed", event.type, String((e as Error)?.message || e).slice(0, 200));
    return Response.json({ error: "Domain event not handled, retry" }, { status: 500 });
  }
  if (domainEvent) return Response.json({ received: true });
  // The usage wallet's top-ups, recharges, their refunds and disputes
  // (wallet-stripe.ts); everything else is the subscription's
  if (await handleWalletEvent(env, event as unknown as { type: string; data: { object: any } })) return Response.json({ received: true });

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === "subscription" && session.subscription) {
        // Activate company subscription
        const subId =
          typeof session.subscription === "string"
            ? session.subscription
            : session.subscription.id;

        // Find user by customer ID
        const customerId =
          typeof session.customer === "string"
            ? session.customer
            : session.customer?.id;

        if (customerId) {
          const billing = await env.DB.prepare(
            `SELECT user_id FROM user_billing WHERE stripe_customer_id = ?`
          )
            .bind(customerId)
            .first<{ user_id: string }>();

          if (billing) {
            // A second subscription next to a live one (two checkouts open
            // at once): cancel the new one, tell the owner
            const had = await env.DB.prepare(`SELECT stripe_subscription_id, subscription_status FROM user_billing WHERE user_id = ?`)
              .bind(billing.user_id)
              .first<{ stripe_subscription_id: string | null; subscription_status: string | null }>();
            if (had?.stripe_subscription_id && had.stripe_subscription_id !== subId && LIVE_SUBSCRIPTION_STATES.includes(had.subscription_status || "")) {
              const outcome = await cancelSecondSubscription(stripe, subId);
              await alertOwner(
                env,
                `second_subscription:${billing.user_id}`,
                "A second Company plan subscription was cancelled",
                `<p>A founder finished a second Checkout while a subscription was live. The new one (${subId}) ${outcome.cancelled ? "was cancelled" : "could NOT be cancelled: cancel it in Stripe"}; the plan stays on ${had.stripe_subscription_id}. ${outcome.text}</p>`
              ).catch(() => false);
              break;
            }
            // Fetch subscription to get quantity (number of companies)
            const subscription = await stripe.subscriptions.retrieve(subId);
            const quantity = subscription.items.data[0]?.quantity ?? 1;

            await env.DB.prepare(
              `UPDATE user_billing SET stripe_subscription_id = ?, subscription_status = 'active', subscribed_company_count = ?
               WHERE user_id = ?`
            )
              .bind(subId, quantity, billing.user_id)
              .run();
            // The plan's companies become active (oldest first), and every
            // active company hears that the plan is on (paused app crons)
            await setPlanPrice(env, { userId: billing.user_id }, subscription);
            await planActive(env, billing.user_id, quantity);
            // The funnel (paywall.ts): a trial started (or, without a
            // trial, a subscription that pays from the start)
            await setTrialEnd(env, { userId: billing.user_id }, subscription as any);
            if ((subscription as any).status === "trialing") {
              await recordFunnel(env.DB, billing.user_id, "trial_started", { at: new Date(event.created * 1000).toISOString() });
            }
          }
        }
      }
      break;
    }

    case "invoice.paid": {
      // Subscription payments. Only OpenPolsia's own customers count (the
      // Stripe account is shared with other products), and $0 trial
      // invoices are skipped.
      const invoice = event.data.object as Stripe.Invoice;
      // A wallet top-up's invoice (wallet-stripe.ts, invoice_creation) is
      // prepaid credit, not subscription revenue
      if ((invoice as any).metadata?.op_kind === TOPUP_KIND) break;
      // ... and a domain's (domain-sales.ts) is mostly Cloudflare's price, passed on
      if (String((invoice as any).metadata?.op_kind || "").startsWith("domain_")) break;
      const customerId =
        typeof invoice.customer === "string"
          ? invoice.customer
          : invoice.customer?.id;
      // This endpoint uses API version 2017-12-14, whose invoices may lack
      // amount_paid; fall back to total when the invoice is paid.
      const raw = invoice as any;
      const paidCents: number =
        raw.amount_paid ?? (raw.paid ? raw.total ?? raw.amount_due ?? 0 : 0);
      if (customerId && invoice.id && paidCents > 0) {
        const billing = await env.DB.prepare(
          `SELECT user_id FROM user_billing WHERE stripe_customer_id = ?`
        )
          .bind(customerId)
          .first<{ user_id: string }>();
        if (billing) {
          await recordRevenue(env.DB, {
            id: invoice.id,
            createdAt: new Date(event.created * 1000).toISOString(),
            userId: billing.user_id,
            stripeCustomerId: customerId,
            amountUsd: paidCents / 100,
            kind: "subscription",
            billingReason: raw.billing_reason ?? null
          });
          // The funnel: the first paid subscription invoice (after the trial)
          await recordFunnel(env.DB, billing.user_id, "paid", { at: new Date(event.created * 1000).toISOString() });
        }
      }
      break;
    }

    case "customer.subscription.updated": {
      const sub = event.data.object as Stripe.Subscription;
      const status = sub.status === "active" || sub.status === "trialing"
        ? "active"
        : sub.status;
      const quantity = sub.items.data[0]?.quantity ?? 1;
      await env.DB.prepare(
        `UPDATE user_billing SET subscription_status = ?, subscribed_company_count = ? WHERE stripe_subscription_id = ?`
      )
        .bind(status, quantity, sub.id)
        .run();
      await setTrialEnd(env, { subscriptionId: sub.id }, sub as any);
      await setPlanPrice(env, { subscriptionId: sub.id }, sub);
      // Fewer companies on the plan: the newest active ones become inactive.
      // More: inactive ones fill the new slots (oldest first). Every active
      // company is woken (e.g. back from past_due: paused app crons resume)
      if (status === "active") {
        const owner = await env.DB.prepare(`SELECT user_id FROM user_billing WHERE stripe_subscription_id = ?`)
          .bind(sub.id)
          .first<{ user_id: string }>();
        if (owner?.user_id) await planActive(env, owner.user_id, quantity);
      }
      break;
    }

    case "customer.subscription.deleted": {
      const sub = event.data.object as Stripe.Subscription;
      // Custom domains and email on own domains are Company plan features:
      // release them (the AI goes back to <slug>@openpolsia.app)
      const owner = await env.DB.prepare(`SELECT user_id FROM user_billing WHERE stripe_subscription_id = ?`)
        .bind(sub.id)
        .first<{ user_id: string }>();
      if (owner?.user_id) {
        // The funnel: the subscription ended (before a paid invoice: a cancelled trial)
        await recordFunnel(env.DB, owner.user_id, "cancelled", { at: new Date(event.created * 1000).toISOString() });
        await setTrialEnd(env, { userId: owner.user_id }, {});
        // Pricing v3 (pricing.ts): an own domain needs no plan, and email on
        // it stays while the owner's card gate holds
        const v3 = pricingV3On(env);
        if (!v3) {
          await releaseUserDomains(env, owner.user_id).catch((e) =>
            console.log("custom domain release on cancel failed", String(e).slice(0, 120))
          );
        }
        if (!v3 || !(await autoChargeOf(env.DB, owner.user_id)).ready) {
          await releaseUserMailDomains(env, owner.user_id).catch((e) =>
            console.log("mail domain release on cancel failed", String(e).slice(0, 120))
          );
        }
      }
      await env.DB.prepare(
        `UPDATE user_billing SET subscription_status = 'cancelled', stripe_subscription_id = NULL WHERE stripe_subscription_id = ?`
      )
        .bind(sub.id)
        .run();
      // Back on the free plan, every company can use its credits again
      // (the active flags stay, ignored without a subscription): start
      // what waited in the inactive ones
      if (owner?.user_id) {
        const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ? AND (active IS NULL OR active != 1)`)
          .bind(owner.user_id)
          .all<{ id: string }>();
        for (const c of results) await wakeCompany(env, c.id);
      }
      break;
    }
  }

  return Response.json({ received: true });
}

export interface SubscriptionStats {
  paying: number;
  payingCompanies: number;
  trialing: number;
  pastDue: number;
  unpaid: number;
  mrr: number;
  renewNext7Days: number;
  trialsEndNext3Days: number;
}

/** Current OpenPolsia subscriptions straight from Stripe (company plan only),
 *  so the owner can see paying customers without handling the key locally. */
export async function subscriptionStats(env: Env): Promise<SubscriptionStats> {
  const stripe = getStripe(env);
  const now = Date.now() / 1000;
  const stats: SubscriptionStats = {
    paying: 0, payingCompanies: 0, trialing: 0, pastDue: 0, unpaid: 0, mrr: 0, renewNext7Days: 0, trialsEndNext3Days: 0
  };
  const productOf = (i: Stripe.SubscriptionItem) => (typeof i.price.product === "string" ? i.price.product : i.price.product.id);
  const statuses = ["active", "trialing", "past_due", "unpaid"] as const;
  const lists = await Promise.all(
    statuses.map((status) => stripe.subscriptions.list({ status, limit: 100 }).autoPagingToArray({ limit: 1000 }))
  );
  // The company plan's product (older subscriptions may be on another price of it)
  let product: string | null = null;
  for (const subs of lists)
    for (const sub of subs)
      for (const i of sub.items.data) if (i.price.id === env.STRIPE_PRICE_COMPANY) product = productOf(i);

  statuses.forEach((status, idx) => {
    for (const sub of lists[idx]) {
      const item = sub.items.data.find((i) => i.price.id === env.STRIPE_PRICE_COMPANY || (product && productOf(i) === product));
      if (!item) continue;
      const qty = item.quantity ?? 1;
      const periodEnd = (item as any).current_period_end ?? (sub as any).current_period_end ?? 0;
      if (status === "active") {
        stats.paying++;
        stats.payingCompanies += qty;
        const amount = ((item.price.unit_amount ?? 0) / 100) * qty;
        const interval = item.price.recurring?.interval;
        stats.mrr += interval === "year" ? amount / 12 : interval === "week" ? (amount * 52) / 12 : amount;
        if (periodEnd && periodEnd - now < 7 * 86400) stats.renewNext7Days++;
      } else if (status === "trialing") {
        stats.trialing++;
        if (sub.trial_end && sub.trial_end - now < 3 * 86400) stats.trialsEndNext3Days++;
      } else if (status === "past_due") {
        stats.pastDue++;
      } else {
        stats.unpaid++;
      }
    }
  });
  stats.mrr = Math.round(stats.mrr * 100) / 100;
  return stats;
}

/** Every Company plan subscription Stripe has (all statuses, ended ones
 *  included), for the trial funnel's backfill (trial-funnel.ts). The
 *  account is shared with other products: only the Company plan's price,
 *  or another price of its product. */
export async function companyPlanSubscriptions(env: Env): Promise<StripeSubscriptionLite[]> {
  const stripe = getStripe(env);
  const subs = await stripe.subscriptions.list({ status: "all", limit: 100 }).autoPagingToArray({ limit: 5000 });
  const productOf = (i: Stripe.SubscriptionItem) => (typeof i.price.product === "string" ? i.price.product : i.price.product.id);
  let product: string | null = null;
  for (const sub of subs) for (const i of sub.items.data) if (i.price.id === env.STRIPE_PRICE_COMPANY) product = productOf(i);
  return subs
    .filter((sub) => sub.items.data.some((i) => i.price.id === env.STRIPE_PRICE_COMPANY || (product && productOf(i) === product)))
    .map((sub) => ({
      id: sub.id,
      customer: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      status: sub.status,
      created: sub.created,
      trial_start: sub.trial_start ?? null,
      trial_end: sub.trial_end ?? null,
      canceled_at: sub.canceled_at ?? null,
      ended_at: sub.ended_at ?? null
    }));
}
