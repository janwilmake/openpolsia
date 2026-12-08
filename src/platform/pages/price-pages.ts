// The public pages say what is true now (worker.ts renders every static
// page through renderPricePage):
// - the Company plan's price as Stripe has it (stripe.ts planPriceCheck: the
//   price STRIPE_PRICE_COMPANY names, or the last one read): $50 before the
//   switch, $20 after; unknown (never read): no amount at all, never a guess;
// - the apps' use a new subscriber gets included, by that price (usage.ts
//   includedForPrice: $50 on the old price, $10 on the new);
// - the fee on sales: the flat 10% (at least €0.30) only once FEE_FLAT_FROM
//   is set (fee.ts flatStartOf), the brackets before. In the HTML,
//   <!--if:flat-->...<!--/if:flat--> and <!--if:brackets-->...<!--/if:brackets-->
//   keep one of the two; {{FEE_SALES}} is the fee in one line;
// - apps' usage above the included amount at cost + 10% only once the
//   month USAGE_MARKUP_FROM starts has come (usage.ts usageMarkupOn), at
//   cost before: <!--if:markup-->...<!--/if:markup--> and
//   <!--if:atcost-->...<!--/if:atcost--> keep one of the two;
// - VAT only once we collect it (STRIPE_TAX on): "excl. VAT" and reverse
//   charge then, "no VAT yet" before;
// - the flat fee's start and the last bracket month (fee-tiers.ts
//   withFeeDates);
// - pricing v3 (pricing.ts pricingV3On: PRICING_V3_FROM has come): free
//   companies, usage at cost + 10%, the card gate.
//   <!--if:v3-->...<!--/if:v3--> and <!--if:plan-->...<!--/if:plan-->
//   keep one of the two (the plan's while the flag is unset);
//   {{FREE_ALLOWANCE_USD}} is the free allowance a month ("$2");
//   {{COST_LINE}} is what it costs in one sentence, for a FAQ answer (the
//   FAQ's JSON-LD strips tags, so a block there would keep both texts).
import type { Env } from "../types";
import { planPriceCheck, stripeTaxOn, usdText } from "../../capabilities/payments/stripe";
import { withFeeDates } from "../../capabilities/payments/fee-tiers";
import { flatFeeOn } from "../../capabilities/payments/fee";
import { includedForPrice, usageMarkupOn } from "../usage";
import { FREE_ALLOWANCE_USD, pricingV3BillingOn, pricingV3On } from "../pricing";
import { CREDIT_VALID } from "../../capabilities/payments/credit-lots";

/** The fee on sales in one line, before and after the switch */
export const FEE_SALES_FLAT = "10% of each payment (at least €0.30), Stripe's fees included";
export const FEE_SALES_BRACKETS = "20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe's fees included";

/** What it costs in one sentence (a FAQ answer: no tags, no quotes) */
export const COST_LINE_PLAN = "The Company plan ({{PLAN_PRICE_TEXT}}) adds apps with code, your own domain and payments.";
export const COST_LINE_V3 =
  "Companies are free. Usage above {{FREE_ALLOWANCE_USD}} a month is paid from your wallet at cost + 10%; apps with code, a phone number and ads need a saved card with auto-recharge.";

/** The markers of the public pages filled in. `planCents`: the plan's
 *  price a month per company as Stripe has it, null when unknown; `v3`:
 *  pricing v3 is on. */
export function priceTexts(o: { planCents: number | null; tax: boolean; flat?: boolean; v3?: boolean; billing?: boolean }): Record<string, string> {
  const p = o.planCents;
  return {
    // First: it holds markers of its own ({{PLAN_PRICE_TEXT}}, {{FREE_ALLOWANCE_USD}})
    "{{COST_LINE}}": o.v3 ? COST_LINE_V3 : COST_LINE_PLAN,
    // First: they hold markers of their own ({{VAT_EXCL}})
    "{{PLAN_PRICE_BIG}}": p ? `${usdText(p)} <small>per company / month{{VAT_EXCL}}</small>` : `<small>per company / month, shown at checkout</small>`,
    "{{PLAN_PRICE_TEXT}}": p ? `US${usdText(p)} per company per month` : "a monthly price per company (shown at checkout)",
    "{{PLAN_PRICE_EACH}}": p ? `US${usdText(p)} per month` : "the plan's monthly price (shown at checkout)",
    "{{PLAN_PRICE_META}}": p ? `US${usdText(p)} per month per company` : "the Company plan",
    // What a new subscriber's apps get included, by that price
    "{{INCLUDED_USD}}": p ? `$${includedForPrice(p)}` : "an amount",
    "{{INCLUDED_DOCS}}": p ? `the $${includedForPrice(p)} a month each paid company includes` : "what each paid company's plan includes",
    "{{FREE_ALLOWANCE_USD}}": `$${FREE_ALLOWANCE_USD}`,
    // How long credit stays valid (credit-lots.ts): 12 months from the notice's date (v3's billing part), 24 before
    "{{CREDIT_MONTHS}}": String(CREDIT_VALID.months),
    "{{FEE_SALES}}": o.flat ? FEE_SALES_FLAT : FEE_SALES_BRACKETS,
    "{{VAT_EXCL}}": o.tax ? ", excl. VAT" : "",
    "{{VAT_PLUS}}": o.tax ? " (plus VAT where applicable)" : "",
    "{{VAT_TOPUP}}": o.tax ? " plus VAT where applicable" : "",
    "{{VAT_Q}}": o.tax ? " VAT?" : "",
    "{{VAT_FAQ}}": o.tax
      ? "All prices are in US dollars and exclude VAT. Where VAT applies, Stripe adds it at checkout; an EU business with a valid VAT number pays none (reverse charge)."
      : o.flat
        ? "All prices are in US dollars."
        : "All prices are in US dollars. The fee on sales is counted in euros.",
    // The terms' VAT paragraph: only once we collect VAT (the terms didn't have one before)
    "{{VAT_TERMS}}": o.tax
      ? "<p>\n      Prices exclude VAT. Where VAT or a similar tax applies, it is added at checkout and on each invoice, also on wallet top-ups. If you buy as an EU business and give a valid VAT number, you pay no VAT and account for it yourself (reverse charge).\n    </p>"
      : ""
  };
}

export const fillMarkers = (html: string, texts: Record<string, string>) => Object.entries(texts).reduce((h, [k, v]) => h.replaceAll(k, v), html);

/** Keep the blocks marked `on` when `cond`, else those marked `off` (the
 *  other ones go). */
export function pickBlocks(html: string, cond: boolean, on: string, off: string): string {
  const drop = cond ? off : on;
  const keep = cond ? on : off;
  return html
    .replace(new RegExp(`<!--if:${drop}-->[\\s\\S]*?<!--/if:${drop}-->`, "g"), "")
    .replace(new RegExp(`<!--/?if:${keep}-->`, "g"), "");
}

/** Keep the flat fee's blocks or the brackets' (the other one goes). */
export const feeBlocks = (html: string, flat: boolean): string => pickBlocks(html, flat, "flat", "brackets");

/** Keep the usage mark-up's blocks or the at-cost ones. */
export const markupBlocks = (html: string, markup: boolean): string => pickBlocks(html, markup, "markup", "atcost");

/** Keep pricing v3's blocks or the plan's. */
export const v3Blocks = (html: string, v3: boolean): string => pickBlocks(html, v3, "v3", "plan");

/** The page with its markers filled in and the blocks chosen. */
export async function renderPricePage(path: string, html: string, env: Env): Promise<string> {
  if (!html.includes("{{") && !html.includes("<!--if:")) return html;
  const flat = flatFeeOn(env);
  // The terms change on the notice's date (v3's billing part); the other pages with v3 itself
  const v3 = path === "/terms" ? pricingV3BillingOn(env) : pricingV3On(env);
  const picked = v3Blocks(markupBlocks(feeBlocks(html, flat), usageMarkupOn(env)), v3);
  // Stripe's price only where the page still shows the plan's price
  const check = /\{\{(PLAN_PRICE_|INCLUDED)/.test(picked) || (!v3 && picked.includes("{{COST_LINE}}")) ? await planPriceCheck(env).catch(() => null) : null;
  const planCents = check?.monthlyUsdCents ?? null;
  const out = fillMarkers(picked, priceTexts({ planCents, tax: stripeTaxOn(env), flat, v3, billing: pricingV3BillingOn(env) }));
  return path === "/terms" ? withFeeDates(out, env) : out;
}
