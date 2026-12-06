// /pricing and /terms say what is true now (worker.ts renders them):
// - the Company plan's price as Stripe has it (stripe.ts planPriceCheck): $20
//   once STRIPE_PRICE_COMPANY is the $20 price, else the price it really is
//   (unknown, e.g. Stripe down: the $20 the plan is);
// - VAT only once we collect it (STRIPE_TAX on): "excl. VAT" and reverse
//   charge then, "no VAT yet" before;
// - the flat fee's start and the last bracket month (fee-tiers.ts
//   withFeeDates).
import type { Env } from "../types";
import { PLAN_UNIT_CENTS, planPriceCheck, stripeTaxOn } from "../../capabilities/payments/stripe";
import { withFeeDates } from "../../capabilities/payments/fee-tiers";

const usd = (cents: number) => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** The markers of public/pricing.html and public/terms.html filled in. */
export function priceTexts(o: { planCents: number; tax: boolean }): Record<string, string> {
  return {
    "{{PLAN_USD}}": usd(o.planCents),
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

/** The page with its markers filled in (only /pricing and /terms have them). */
export async function renderPricePage(path: string, html: string, env: Env): Promise<string> {
  if (path !== "/pricing" && path !== "/terms") return html;
  const check = path === "/pricing" ? await planPriceCheck(env).catch(() => null) : null;
  const planCents = check && check.monthlyUsdCents !== null ? check.monthlyUsdCents : PLAN_UNIT_CENTS;
  const out = fillMarkers(html, priceTexts({ planCents, tax: stripeTaxOn(env) }));
  return path === "/terms" ? withFeeDates(out, env) : out;
}
