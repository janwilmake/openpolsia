// The public pages say what is true now (worker.ts renders every static
// page through renderPricePage):
// - the Company plan's price as Stripe has it (stripe.ts planPriceCheck): $20
//   once STRIPE_PRICE_COMPANY is the $20 price, else the price it really is
//   (unknown, e.g. Stripe down: the $20 the plan is);
// - the fee on sales: the flat 10% (at least €0.30) only once FEE_FLAT_FROM
//   is set (fee.ts flatStartOf), the brackets before. In the HTML,
//   <!--if:flat-->...<!--/if:flat--> and <!--if:brackets-->...<!--/if:brackets-->
//   keep one of the two; {{FEE_SALES}} is the fee in one line;
// - VAT only once we collect it (STRIPE_TAX on): "excl. VAT" and reverse
//   charge then, "no VAT yet" before;
// - the flat fee's start and the last bracket month (fee-tiers.ts
//   withFeeDates).
import type { Env } from "../types";
import { PLAN_UNIT_CENTS, planPriceCheck, stripeTaxOn } from "../../capabilities/payments/stripe";
import { withFeeDates } from "../../capabilities/payments/fee-tiers";
import { flatFeeOn } from "../../capabilities/payments/fee";

const usd = (cents: number) => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** The fee on sales in one line, before and after the switch */
export const FEE_SALES_FLAT = "10% of each payment (at least €0.30), Stripe's fees included";
export const FEE_SALES_BRACKETS = "20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe's fees included";

/** The markers of the public pages filled in. */
export function priceTexts(o: { planCents: number; tax: boolean; flat?: boolean }): Record<string, string> {
  return {
    "{{PLAN_USD}}": usd(o.planCents),
    "{{FEE_SALES}}": o.flat ? FEE_SALES_FLAT : FEE_SALES_BRACKETS,
    "{{VAT_EXCL}}": o.tax ? ", excl. VAT" : "",
    "{{VAT_PLUS}}": o.tax ? " (plus VAT where applicable)" : "",
    "{{VAT_TOPUP}}": o.tax ? " plus VAT where applicable" : "",
    "{{VAT_Q}}": o.tax ? " VAT?" : "",
    "{{VAT_FAQ}}": o.tax
      ? "All prices are in US dollars and exclude VAT. Where VAT applies, Stripe adds it at checkout; an EU business with a valid VAT number pays none (reverse charge)."
      : "All prices are in US dollars.",
    "{{VAT_TERMS}}": o.tax
      ? "Prices exclude VAT. Where VAT or a similar tax applies, it is added at checkout and on each invoice, also on wallet top-ups. If you buy as an EU business and give a valid VAT number, you pay no VAT and account for it yourself (reverse charge)."
      : "We don't charge VAT on our prices yet. Before we start, we tell you; from then on it is added at checkout and on each invoice where it applies (an EU business with a valid VAT number pays none: reverse charge)."
  };
}

export const fillMarkers = (html: string, texts: Record<string, string>) => Object.entries(texts).reduce((h, [k, v]) => h.replaceAll(k, v), html);

/** Keep the flat fee's blocks or the brackets' (the other one goes). */
export function feeBlocks(html: string, flat: boolean): string {
  const drop = flat ? "brackets" : "flat";
  const keep = flat ? "flat" : "brackets";
  return html
    .replace(new RegExp(`<!--if:${drop}-->[\\s\\S]*?<!--/if:${drop}-->`, "g"), "")
    .replace(new RegExp(`<!--/?if:${keep}-->`, "g"), "");
}

/** The page with its markers filled in and the fee's blocks chosen. */
export async function renderPricePage(path: string, html: string, env: Env): Promise<string> {
  if (!html.includes("{{") && !html.includes("<!--if:")) return html;
  const flat = flatFeeOn(env);
  const check = html.includes("{{PLAN_USD}}") ? await planPriceCheck(env).catch(() => null) : null;
  const planCents = check && check.monthlyUsdCents !== null ? check.monthlyUsdCents : PLAN_UNIT_CENTS;
  const out = fillMarkers(feeBlocks(html, flat), priceTexts({ planCents, tax: stripeTaxOn(env), flat }));
  return path === "/terms" ? withFeeDates(out, env) : out;
}
