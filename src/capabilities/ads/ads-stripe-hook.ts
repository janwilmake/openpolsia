// The BV's Stripe webhook for ads (ADS_STRIPE_WEBHOOK_SECRET), POST
// /api/webhooks/ads-stripe, the signature checked: the founder's identity
// check (ads-kyc.ts), and Stripe's early fraud warnings. Ads are paid from
// the founder's balance (ads-balance.ts), whose payments are on the same
// Stripe account: a fraud warning on one stops every campaign of theirs at
// once, Tier 0 until a person decides (Firmkit company files:
// research/ads-legal.md "Fraud rules"). Disputes of those payments come with
// the wallet's own webhook (stripe.ts, ads.ts walletDispute).
import type { Env } from "../../platform/types";
import { verifyStripeSignature } from "../payments/stripe-connect";
import type { BalanceEnv } from "./ads-balance";
import { holdAndStop } from "./ads";
import { kycEvent } from "./ads-kyc";

export const ADS_STRIPE_HOOK_PATH = "/api/webhooks/ads-stripe";

/** What the BV's webhook endpoint listens to (admin stripe-webhook-events sets them). */
export const ADS_STRIPE_EVENTS = [
  "radar.early_fraud_warning.created",
  "identity.verification_session.verified",
  "identity.verification_session.requires_input",
  "identity.verification_session.canceled"
];

/** An early fraud warning on a payment for a founder's balance: their ads stop and wait for a person (once per
 *  warning, also when a person cleared it and Stripe sends it again). A payment that isn't the wallet's: nothing. */
async function fraudWarning(env: BalanceEnv, w: { id?: string; payment_intent?: string | { id?: string } }): Promise<void> {
  const pi = typeof w.payment_intent === "string" ? w.payment_intent : w.payment_intent?.id;
  if (!pi || !w.id) return;
  const who = await env.DB.prepare(`SELECT user_id FROM wallet_ledger WHERE ref = 'pi:' || ?`).bind(pi).first<{ user_id: string }>();
  if (!who) return;
  if (await env.DB.prepare(`SELECT 1 AS x FROM ad_hold WHERE user_id = ? AND instr(reason, ?) > 0`).bind(who.user_id, `(${w.id})`).first()) return;
  await holdAndStop(env, who.user_id, "fraud", `Stripe's early fraud warning on a payment for the balance (${w.id})`);
}

export async function handleAdsStripeWebhook(request: Request, env: Env): Promise<Response> {
  const e = env as unknown as BalanceEnv;
  const secret = e.ADS_STRIPE_WEBHOOK_SECRET || "";
  const payload = await request.text();
  if (!secret || !(await verifyStripeSignature(payload, request.headers.get("stripe-signature"), secret))) return new Response("Bad signature", { status: 400 });
  let event: any;
  try {
    event = JSON.parse(payload);
  } catch {
    return new Response("Bad payload", { status: 400 });
  }
  const o = event?.data?.object || {};
  try {
    switch (event?.type) {
      case "radar.early_fraud_warning.created":
        await fraudWarning(e, o);
        break;
      case "identity.verification_session.verified":
      case "identity.verification_session.requires_input":
      case "identity.verification_session.canceled":
        await kycEvent(e, o);
        break;
    }
  } catch (err) {
    // Stripe retries: a failed booking is tried again
    console.error("ads: stripe hook failed", event?.type, String((err as Error)?.message || err).slice(0, 200));
    return new Response("Retry", { status: 500 });
  }
  return Response.json({ received: true });
}
