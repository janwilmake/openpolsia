// The BV's Stripe webhook (its own account and secret: ADS_STRIPE_WEBHOOK_SECRET),
// POST /api/webhooks/ads-stripe, the signature checked: top-ups credited
// (a bank transfer once it arrives; a prepaid card refused), refunds and
// disputes booked (ads-balance.ts). A dispute or an early fraud warning
// freezes the company's ad balance and stops every campaign of the founder
// at once, Tier 0 until a person decides (Firmkit company files: research/ads-legal.md "Fraud
// rules"); a lost dispute bans the person from ads.
import type { Env } from "../../platform/types";
import { verifyStripeSignature } from "../payments/stripe-connect";
import { bookDispute, bookFraudWarning, bookRefunds, creditTopUp, eventOwner, refundUpdated, type BalanceEnv } from "./ads-balance";
import { holdAndStop } from "./ads";
import { banPerson, linkedUsers } from "./ads-risk";
import { kycEvent } from "./ads-kyc";

export const ADS_STRIPE_HOOK_PATH = "/api/webhooks/ads-stripe";

/** What the BV's webhook endpoint listens to (admin stripe-webhook-events sets them). */
export const ADS_STRIPE_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  "charge.refund.updated",
  "charge.dispute.created",
  "charge.dispute.closed",
  "radar.early_fraud_warning.created",
  "identity.verification_session.verified",
  "identity.verification_session.requires_input",
  "identity.verification_session.canceled"
];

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
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
        if (o?.metadata?.ads_topup === "1") await creditTopUp(e, o);
        break;
      case "checkout.session.async_payment_failed":
        if (o?.metadata?.ads_topup === "1") await e.DB.prepare(`UPDATE ad_topup SET status = 'failed' WHERE id = ? AND status IN ('open', 'awaiting')`).bind(String(o.id)).run();
        break;
      case "checkout.session.expired":
        if (o?.metadata?.ads_topup === "1") await e.DB.prepare(`UPDATE ad_topup SET status = 'expired' WHERE id = ? AND status = 'open'`).bind(String(o.id)).run();
        break;
      case "charge.refunded":
        await bookRefunds(e, o);
        break;
      case "charge.refund.updated":
        await refundUpdated(e, o);
        break;
      case "charge.dispute.created": {
        // Every campaign of the founder stops at once, Tier 0 until a person decides: before the dispute
        // is booked (a retry that finds it booked did both; a redelivery after a person cleared it does nothing)
        const who = await eventOwner(e.DB, o?.payment_intent, `dispute:${String(o.id)}`);
        if (who && !who.seen) await holdAndStop(e, who.userId, "dispute", `a top-up of the ad balance is disputed at the bank (${String(o.id)})`);
        await bookDispute(e, o, false);
        break;
      }
      case "charge.dispute.closed": {
        const d = await bookDispute(e, o, true);
        // Lost: the person is banned from ads, and every account that shares their ID, a card or their email stops
        if (d && o?.status === "lost") {
          await banPerson(e.DB, d.userId, `a lost dispute on the ad balance (${String(o.id)})`, "stripe");
          for (const u of await linkedUsers(e.DB, d.userId)) await holdAndStop(e, u, "banned", `banned from ads: a lost dispute (${String(o.id)})`);
        }
        break;
      }
      case "radar.early_fraud_warning.created": {
        const w = await bookFraudWarning(e, o);
        if (w?.isNew) await holdAndStop(e, w.userId, "fraud", `Stripe's early fraud warning on a top-up of the ad balance (${String(o.id)})`);
        break;
      }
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
