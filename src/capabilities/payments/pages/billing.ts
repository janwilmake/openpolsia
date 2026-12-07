// /billing (mcp-account.ts handleBillingPage): the founder's stable billing
// address, on both brands. A subscriber goes straight on to Stripe's
// billing portal; on the free plan this page: the plan, its limits, one
// Subscribe button (a POST to /billing, same-origin only: worker.ts) and
// the pricing page. The secret link pages' look and headers
// (pages/mcp-secret.ts): no script, never framed or cached, no referrer;
// the form may go on to Stripe only.
import { escapeHtml } from "../../../platform/types";
import { DEFAULT_BRAND, type Brand } from "../../../platform/brand";
import { SECRET_PAGE_HEADERS, page } from "../../../mcp/pages/mcp-secret";
import { PLAN_PRICE } from "../../../platform/paywall";

/** The page's headers: the form posts here, and goes on to Stripe's
 *  Checkout or its billing portal (a 303). */
export const BILLING_PAGE_HEADERS: Record<string, string> = {
  ...SECRET_PAGE_HEADERS,
  "Content-Security-Policy": SECRET_PAGE_HEADERS["Content-Security-Policy"].replace(
    "form-action 'self'",
    "form-action 'self' https://checkout.stripe.com https://billing.stripe.com"
  )
};

/** What the free plan has, in short lines (public/pricing.html says it in full). */
export const FREE_PLAN_LIMITS = [
  "Website and one static app",
  "Apps' use up to $1 a month",
  "20 emails a day per company",
  "2 Git repos, 100 MB of files"
];

/** The free plan's page for the signed-in founder. trialUsed: they had a
 *  subscription or a trial before (one trial per founder). */
export function billingPageHTML(email: string, brand: Brand = DEFAULT_BRAND, trialUsed = false, price = PLAN_PRICE): string {
  return page(
    `Billing — ${brand.name}`,
    `<h1>Free plan</h1>
<p class="muted">${escapeHtml(email)}</p>
<ul>${FREE_PLAN_LIMITS.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
<form method="post" action="/billing"><button type="submit">Subscribe</button></form>
<p class="can">Company plan, ${trialUsed ? escapeHtml(price) : "3-day free trial"}. <a href="/pricing">Pricing</a></p>`
  );
}

/** A one-line message (signed out, Stripe unavailable). */
export function billingMessageHTML(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p><p class="can"><a href="/billing">Billing</a></p>`);
}
