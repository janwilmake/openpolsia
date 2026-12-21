import Stripe from "stripe";
import type { Env } from "../../platform/types";
import { handleWalletEvent, paymentOf } from "./wallet-stripe";
import { walletDispute } from "../ads/ads";
import { handleDomainSaleEvent } from "../domains/domain-sales";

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
// Stripe account (wallet top-ups and recharges, domains), behind
// STRIPE_TAX = "1" (on from 21 Dec 2026). In the Dashboard: head office NL,
// the Dutch registration as a small seller (EU consumers pay Dutch VAT up to
// €10,000 a year across the border; OSS before that), default tax code.
// Prices are exclusive of VAT. Checkout asks for the billing address
// (kept on the customer, so off-session recharges can be taxed) and a tax
// id: a business in another EU country than the Netherlands with a valid VAT id gets the reverse charge.
// Founders' own sales (Connect accounts) are not touched: their tax is
// their own setup.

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
  // A disputed payment for usage credit stops the ads it may have paid for, before the wallet books it
  if (event.type === "charge.dispute.created" || (event.type === "charge.dispute.closed" && event.data.object.status === "lost")) {
    const o = event.data.object as any;
    const payment = await paymentOf(env, o, typeof o.charge === "string" ? o.charge : o.charge?.id);
    if (payment) await walletDispute(env, { id: String(o.id), payment, lost: event.type === "charge.dispute.closed" });
  }
  // The usage wallet's top-ups, recharges, their refunds and disputes
  // and the monthly top-up's subscription (wallet-stripe.ts)
  await handleWalletEvent(env, event as unknown as { type: string; data: { object: any } });

  // Anything else (also what an old plan's subscription or invoice still
  // sends: there is no plan any more) is answered 200 and ignored
  return Response.json({ received: true });
}
