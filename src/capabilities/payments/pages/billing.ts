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

/** Pricing v3's billing page (mcp-account.ts handleBillingPage): the card
 *  and auto-recharge, both limits, this month, last month's statement;
 *  every change is the founder's own click (a same-origin POST). */
export interface BillingV3View {
  email: string;
  card: string | null;
  autoOn: boolean;
  belowUsd: number;
  amountUsd: number;
  balanceUsd: number;
  allowance: { usd: number; usedUsd: number };
  purchaseLimitUsd: number;
  monthlyLimitUsd: number;
  spentUsd: number;
  maxLimitUsd: number;
  failed: { at: string; graceEndsAt: string | null } | null;
  paused: string | null;
  companies: { name: string; usd: number }[];
  statement: { month: string; costUsd: number; earnedUsd: number; netUsd: number } | null;
  subscribed: boolean;
  /** The monthly top-up running (monthly-topup.ts), or null */
  monthly?: { amountUsd: number; status: string; nextChargeOn: string | null } | null;
  /** The amount filled in (the agent's propose, /pricing), USD */
  monthlyAsk?: number;
  monthlyMin?: number;
  monthlyMax?: number;
  bonusUsd?: number;
  /** Credit expiring in the next 30 days */
  expiring?: { usd: number; firstOn: string } | null;
  done?: string;
}

export function billingV3HTML(v: BillingV3View, brand: Brand = DEFAULT_BRAND): string {
  const m = (n: number) => `$${n.toFixed(2)}`;
  const row = (k: string, val: string) => `<tr><td>${escapeHtml(k)}</td><td>${val}</td></tr>`;
  const bad = v.failed
    ? `<p class="can">Your card was declined. ${v.paused ? "AI, outgoing calls and texts and bulk email are paused." : `Everything runs until ${escapeHtml((v.failed.graceEndsAt ?? "").slice(0, 10))}; ads are stopped.`} Pay below and it all goes on.</p>`
    : v.paused
      ? `<p class="can">${escapeHtml(v.paused)}</p>`
      : "";
  return page(
    `Billing — ${brand.name}`,
    `<h1>Billing</h1>
<p class="muted">${escapeHtml(v.email)}</p>
${v.done ? `<p class="can">${escapeHtml(v.done)}</p>` : ""}${bad}
${monthlyHTML(v)}
<table>
${row("Card", v.card ? escapeHtml(v.card) : "none")}
${row("Auto-recharge", v.autoOn ? `on: below ${m(v.belowUsd)}, add ${m(v.amountUsd)}` : "off")}
${row("Wallet", m(v.balanceUsd))}
${v.expiring ? row("Expires soon", `${m(v.expiring.usd)} on ${escapeHtml(v.expiring.firstOn)}`) : ""}
${row("Free this month", `${m(v.allowance.usedUsd)} of ${m(v.allowance.usd)}`)}
${row("Spent this month", `${m(v.spentUsd)} of ${m(v.monthlyLimitUsd)}`)}
${row("Your AI may buy", `up to ${m(v.purchaseLimitUsd)} at a time`)}
</table>
<form method="post" action="/billing"><input type="hidden" name="op" value="topup">
<label>Pay ${v.card ? "" : "and save a card "}(USD) <input name="amount" type="number" min="10" max="1000" value="20"></label>
<label><input type="checkbox" name="auto" value="1"${v.autoOn || !v.card ? " checked" : ""}> Auto-recharge: below $5, add $20</label>
<button type="submit">${v.card ? "Pay" : "Add card"}</button></form>
${v.card ? `<form method="post" action="/billing"><input type="hidden" name="op" value="auto"><input type="hidden" name="on" value="${v.autoOn ? "0" : "1"}"><button type="submit">${v.autoOn ? "Turn auto-recharge off" : "Turn auto-recharge on"}</button></form>` : ""}
<form method="post" action="/billing"><input type="hidden" name="op" value="limits">
<label>Monthly limit (USD) <input name="monthly" type="number" min="0" max="${v.maxLimitUsd}" value="${v.monthlyLimitUsd}"></label>
<label>One purchase by your AI (USD) <input name="purchase" type="number" min="0" max="${v.maxLimitUsd}" value="${v.purchaseLimitUsd}"></label>
<button type="submit">Save limits</button></form>
${v.companies.length ? `<h2>This month per company</h2><table>${v.companies.map((c) => row(c.name, m(c.usd))).join("")}</table>` : ""}
${v.statement ? `<h2>${escapeHtml(v.statement.month)}</h2><table>${row("Cost", m(v.statement.costUsd))}${v.statement.earnedUsd ? row("Builder share", m(v.statement.earnedUsd)) + row("Net", m(v.statement.netUsd)) : ""}</table>` : ""}
${v.subscribed ? `<form method="post" action="/billing"><input type="hidden" name="op" value="portal"><button type="submit">Old plan: invoices</button></form>` : ""}
<p class="can"><a href="/pricing">Pricing</a></p>`
  );
}

/** The monthly top-up's part of /billing: what runs, or the form that
 *  starts it (the amount the agent proposed filled in). */
function monthlyHTML(v: BillingV3View): string {
  const m = (n: number) => `$${n % 1 ? n.toFixed(2) : n}`;
  const min = v.monthlyMin ?? 10;
  const max = v.monthlyMax ?? 1000;
  const mo = v.monthly;
  const amount = (val: number, label: string) =>
    `<label>${escapeHtml(label)} (USD a month) <input name="amount" type="number" min="${min}" max="${max}" step="1" value="${val}"></label>`;
  const op = (act: string, text: string) => `<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="${act}"><button type="submit">${escapeHtml(text)}</button></form>`;
  if (!mo) {
    const ask = v.monthlyAsk ?? 50;
    return `<h2>Monthly top-up</h2>
<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="set">
${amount(ask, "Add to your wallet each month")}
<button type="submit">Start ${escapeHtml(m(ask))} a month</button></form>
<p class="can">${v.card ? "On your saved card." : `Your card is saved on Stripe's page; $${v.bonusUsd ?? 5} bonus on your first card.`} Change, pause or stop any time.</p>`;
  }
  const state =
    mo.status === "paused" ? "paused" : mo.status === "past_due" ? "last charge failed: update your card" : mo.nextChargeOn ? `next on ${escapeHtml(mo.nextChargeOn)}` : "on";
  const ask = v.monthlyAsk && v.monthlyAsk !== mo.amountUsd ? v.monthlyAsk : mo.amountUsd;
  return `<h2>Monthly top-up: ${escapeHtml(m(mo.amountUsd))} a month</h2>
<p class="muted">${state}</p>
<form method="post" action="/billing"><input type="hidden" name="op" value="monthly"><input type="hidden" name="act" value="set">
${amount(ask, "Amount")}
<button type="submit">${mo.status === "paused" ? "Resume" : "Change"}</button></form>
${mo.status === "paused" ? "" : op("pause", "Pause")}${op("stop", "Stop")}`;
}
