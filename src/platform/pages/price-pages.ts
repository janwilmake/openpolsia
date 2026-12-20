// The public pages say what is true now (worker.ts renders every static
// page through renderPricePage):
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
// - the terms' billing part of pricing v3 (pricing.ts pricingV3BillingOn:
//   PRICING_V3_BILLING_FROM has come): <!--if:v3-->...<!--/if:v3--> and
//   <!--if:plan-->...<!--/if:plan--> keep one of the two (the terms, and
//   the transcription price on /pricing);
//   {{FREE_ALLOWANCE_USD}} is the free allowance a month ("$2");
//   {{COST_LINE}} is what it costs in one sentence, for a FAQ answer (the
//   FAQ's JSON-LD strips tags, so a block there would keep both texts);
// - whether people can start alone (waitlistOn): <!--if:diy-->...<!--/if:diy-->
//   only without a waiting list, <!--if:waitlist--> only with one;
// - who an account is with (entity.ts): <!--if:bv-->...<!--/if:bv--> from
//   BV_FROM, <!--if:w-->...<!--/if:w--> before (terms, privacy, DPA,
//   security); {{BV_FROM}}, {{BV_ALL_FROM}} and {{W_UNTIL}} are its days;
// - the sub-processors on /security and /dpa (Annex 3): {{SUBPROCESSORS}}, the W and BV rows (ENTITY_SUBPROCESSOR_ROWS) and the rows from
//   subprocessor-list.ts (a new one only from its listedFrom day).
import { microsoftOn, waitlistOn, type Env } from "../types";
import { withMicrosoft } from "./sign-in-choices";
import { stripeTaxOn } from "../../capabilities/payments/stripe-tax";
import { withFeeDates } from "../../capabilities/payments/fee-tiers";
import { flatFeeOn } from "../../capabilities/payments/fee";
import { usageMarkupOn } from "../usage";
import { FREE_ALLOWANCE_USD, pricingV3BillingOn } from "../pricing";
import { bvSignsUp, entityTexts } from "../entity";
import { CREDIT_VALID } from "../../capabilities/payments/credit-lots";
import { APP_DAILY_REQUESTS, APP_FREE_CPU_MS } from "../../capabilities/hosting/app-serve";
import { subprocessorRows } from "../subprocessor-list";

/** The fee on sales in one line, before and after the switch */
export const FEE_SALES_FLAT = "10% of each payment (at least €0.30), Stripe's fees included";
export const FEE_SALES_BRACKETS = "20% of the first €100 a month, 10% up to €1,000, 7.5% up to €10,000, 5% above; Stripe's fees included";

/** What it costs in one sentence (a FAQ answer: no tags, no quotes) */
export const COST_LINE =
  "Companies are free. Usage above {{FREE_ALLOWANCE_USD}} a month is paid from your wallet at cost + 10%; small apps with code are free; bigger apps, a phone number and ads need a saved card with auto-recharge.";

/** The markers of the public pages filled in. */
export function priceTexts(o: { tax: boolean; flat?: boolean }): Record<string, string> {
  return {
    // First: it holds a marker of its own ({{FREE_ALLOWANCE_USD}})
    "{{COST_LINE}}": COST_LINE,
    "{{FREE_ALLOWANCE_USD}}": `$${FREE_ALLOWANCE_USD}`,
    // A small worker app without a card (app-serve.ts)
    "{{FREE_APP_CPU_MS}}": String(APP_FREE_CPU_MS),
    "{{FREE_APP_REQUESTS}}": APP_DAILY_REQUESTS.free.toLocaleString("en-US"),
    // How long credit stays valid (credit-lots.ts): 12 months from the notice's date (v3's billing part), 24 before
    "{{CREDIT_MONTHS}}": String(CREDIT_VALID.months),
    "{{FEE_SALES}}": o.flat ? FEE_SALES_FLAT : FEE_SALES_BRACKETS,
    "{{VAT_EXCL}}": o.tax ? ", excl. VAT" : "",
    "{{VAT_PLUS}}": o.tax ? " (plus VAT where applicable)" : "",
    "{{VAT_TOPUP}}": o.tax ? " plus VAT where applicable" : "",
    "{{VAT_Q}}": o.tax ? " VAT?" : "",
    // Everything in dollars but the fee on sales (its €0.30 minimum, or the brackets in euros)
    "{{VAT_FAQ}}":
      (o.tax ? "All prices are in US dollars and exclude VAT." : "All prices are in US dollars.") +
      (o.flat ? " The sales-fee minimum is €0.30 (or about the same in the payment's currency)." : " The fee on sales is counted in euros.") +
      (o.tax ? " Where VAT applies, Stripe adds it at checkout; a business in another EU country than the Netherlands with a valid VAT number pays none (reverse charge)." : ""),
    // The terms' VAT paragraph: only once we collect VAT (the terms didn't have one before)
    "{{VAT_TERMS}}": o.tax
      ? "<p>\n      Prices exclude VAT. Where VAT or a similar tax applies, it is added at checkout and on each invoice, also on wallet top-ups. If you buy as a business in another EU country than the Netherlands and give a valid VAT number, you pay no VAT and account for it yourself (reverse charge).\n    </p>"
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

/** Keep pricing v3's blocks or the plan's (the terms' billing part). */
export const v3Blocks = (html: string, v3: boolean): string => pickBlocks(html, v3, "v3", "plan");

/** Keep the BV's blocks or W's (who an account is with). */
export const entityBlocks = (html: string, bv: boolean): string => pickBlocks(html, bv, "bv", "w");

/** The table of sub-processors, one source for /security and /dpa's Annex 3
 *  ({{SUBPROCESSORS}}): who runs the systems while the contract moves to the
 *  BV (entity.ts; its blocks and days filled in below), then the list
 *  (subprocessor-list.ts, each from its listedFrom day). */
const ENTITY_SUBPROCESSOR_ROWS = `<!--if:bv--><tr><td>W (KvK 64843769)</td><td>Only for accounts made on or after {{BV_FROM}}, up to and including {{W_UNTIL}}: runs the systems for Wilmake B.V. (<a href="/dpa">DPA</a>). Everything stored on the service</td><td>Netherlands</td></tr>
      <tr><td>Wilmake B.V. (KvK 42216559)</td><td>Only for accounts made before {{BV_FROM}}, up to and including {{W_UNTIL}}: holds our accounts at Stripe, Twilio and the ad networks for W. What those three rows say</td><td>Netherlands</td></tr>
      <!--/if:bv-->
      `;

/** The page with its markers filled in and the blocks chosen. now: for who
 *  an account is with and the fee on sales (a version published ahead of its date). */
export async function renderPricePage(path: string, html: string, env: Env, now = Date.now()): Promise<string> {
  if (!html.includes("{{") && !html.includes("<!--if:")) return html;
  html = withMicrosoft(html, microsoftOn(env));
  if (html.includes("{{SUBPROCESSORS}}")) html = html.replace("{{SUBPROCESSORS}}", ENTITY_SUBPROCESSOR_ROWS + subprocessorRows(now));
  const flat = flatFeeOn(env, now);
  // The terms change on the notice's date (v3's billing part)
  const picked = entityBlocks(pickBlocks(v3Blocks(markupBlocks(feeBlocks(html, flat), usageMarkupOn(env)), pricingV3BillingOn(env)), !waitlistOn(env), "diy", "waitlist"), bvSignsUp(env, now));
  const out = fillMarkers(picked, { ...priceTexts({ tax: stripeTaxOn(env), flat }), ...entityTexts(env) });
  return path === "/terms" ? withFeeDates(out, env) : out;
}
