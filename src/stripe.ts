import Stripe from "stripe";
import type { Env } from "./types";
import { recordRevenue } from "./metrics";
import { releaseUserDomains } from "./domains";
import { releaseUserMailDomains } from "./mail-domain";
import { planActive, wakeCompany } from "./plan";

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

export async function createCheckoutSession(
  env: Env,
  customerId: string,
  quantity: number,
  returnUrl: string
): Promise<string> {
  const stripe = getStripe(env);
  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: "subscription",
    line_items: [
      {
        price: env.STRIPE_PRICE_COMPANY,
        quantity,
      },
    ],
    subscription_data: {
      trial_period_days: 3,
    },
    success_url: `${returnUrl}?billing=success`,
    cancel_url: `${returnUrl}?billing=cancelled`,
  });
  return session.url!;
}

export async function createTaskPurchaseSession(
  env: Env,
  customerId: string,
  quantity: number,
  returnUrl: string
): Promise<string> {
  const stripe = getStripe(env);
  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: "payment",
    line_items: [
      {
        price: env.STRIPE_PRICE_TASK,
        quantity,
      },
    ],
    metadata: { type: "task_credits", quantity: String(quantity) },
    success_url: `${returnUrl}?billing=tasks-success`,
    cancel_url: `${returnUrl}?billing=cancelled`,
  });
  return session.url!;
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

export async function updateSubscriptionQuantity(
  env: Env,
  userId: string,
  newQuantity: number
): Promise<{ success: boolean; error?: string }> {
  const billing = await env.DB.prepare(
    `SELECT stripe_subscription_id FROM user_billing WHERE user_id = ?`
  )
    .bind(userId)
    .first<{ stripe_subscription_id: string | null }>();

  if (!billing?.stripe_subscription_id) {
    return { success: false, error: "No active subscription found" };
  }

  const stripe = getStripe(env);
  const subscription = await stripe.subscriptions.retrieve(billing.stripe_subscription_id);
  const itemId = subscription.items.data[0]?.id;

  if (!itemId) {
    return { success: false, error: "No subscription item found" };
  }

  await stripe.subscriptions.update(billing.stripe_subscription_id, {
    items: [{ id: itemId, quantity: newQuantity }],
  });

  await env.DB.prepare(
    `UPDATE user_billing SET subscribed_company_count = ? WHERE user_id = ?`
  )
    .bind(newQuantity, userId)
    .run();

  return { success: true };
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
            await planActive(env, billing.user_id, quantity);
          }
        }
      } else if (session.mode === "payment") {
        // Task credit purchase
        const quantity = parseInt(session.metadata?.quantity || "0", 10);
        const customerId =
          typeof session.customer === "string"
            ? session.customer
            : session.customer?.id;

        if (customerId && quantity > 0) {
          const billing = await env.DB.prepare(
            `SELECT user_id FROM user_billing WHERE stripe_customer_id = ?`
          )
            .bind(customerId)
            .first<{ user_id: string }>();

          if (billing) {
            await env.DB.prepare(
              `UPDATE user_billing SET task_credits = task_credits + ? WHERE user_id = ?`
            )
              .bind(quantity, billing.user_id)
              .run();
            await recordRevenue(env.DB, {
              id: session.id,
              createdAt: new Date(event.created * 1000).toISOString(),
              userId: billing.user_id,
              stripeCustomerId: customerId,
              amountUsd: (session.amount_total ?? 0) / 100,
              kind: "task_credits"
            });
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
      // release them (the AI goes back to <slug>@openpolsia.com)
      const owner = await env.DB.prepare(`SELECT user_id FROM user_billing WHERE stripe_subscription_id = ?`)
        .bind(sub.id)
        .first<{ user_id: string }>();
      if (owner?.user_id) {
        await releaseUserDomains(env, owner.user_id).catch((e) =>
          console.log("custom domain release on cancel failed", String(e).slice(0, 120))
        );
        await releaseUserMailDomains(env, owner.user_id).catch((e) =>
          console.log("mail domain release on cancel failed", String(e).slice(0, 120))
        );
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
