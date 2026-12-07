// The BV's Stripe webhook (its own account and secret: ADS_STRIPE_WEBHOOK_SECRET),
// POST /api/webhooks/ads-stripe, the signature checked: top-ups credited,
// refunds and disputes booked (ads-balance.ts). A dispute freezes the
// company's ad balance and pauses its campaigns at once (research/ads-legal.md
// "Fraud rules"); a person decides after.
import type { Env } from "../../platform/types";
import { verifyStripeSignature } from "../payments/stripe-connect";
import { bookDispute, bookRefunds, creditTopUp, refundUpdated, type BalanceEnv } from "./ads-balance";
import { pauseCampaign, type CampaignRow } from "./ads";
import { kycEvent } from "./ads-kyc";

export const ADS_STRIPE_HOOK_PATH = "/api/webhooks/ads-stripe";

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
        if (o?.metadata?.ads_topup === "1") await creditTopUp(e.DB, o);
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
        const d = await bookDispute(e, o, false);
        // Everything of the company stops at once
        if (d) {
          const { results } = await e.DB.prepare(`SELECT * FROM ad_campaign WHERE company_id = ? AND status = 'active'`).bind(d.companyId).all<CampaignRow>();
          for (const row of results ?? []) await pauseCampaign(e, row, "frozen").catch((err) => console.error("ads: dispute pause failed", row.id, String((err as Error)?.message || err).slice(0, 200)));
        }
        break;
      }
      case "charge.dispute.closed":
        await bookDispute(e, o, true);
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
