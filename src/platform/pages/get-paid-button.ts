// The dashboard's Get paid button and its CSS (the page: get-paid.ts),
// apart so the dashboard's page code stays light.
import { countryName, type PayCountry } from "../../capabilities/payments/stripe-countries";
import { noStripeIn } from "../../capabilities/payments/no-stripe";
export type { PayCountry };
import { GET_PAID_PATH } from "../founder-step";
import { escapeHtml } from "../types";

/** "Stripe account in Netherlands · change": the list only on that click.
 *  Where Stripe takes no businesses it says that, and the same list */
export function countryLine(c: PayCountry, pickHref = `${GET_PAID_PATH}?pick=1`): string {
  if (noStripeIn(c.country)) return `<span class="gpc">Stripe isn't in ${escapeHtml(countryName(c.country))} yet · <a href="${escapeHtml(pickHref)}">business in another country?</a></span>`;
  return `<span class="gpc">Stripe account in ${escapeHtml(countryName(c.country))} · <a href="${escapeHtml(pickHref)}">change</a></span>`;
}

/** Above the country line when the form becomes their Stripe for every company they run alone */
export const FOR_ALL_LINE = `<span class="gpc">This is your Stripe for all companies you run alone.</span>`;

/** The dashboard's header button, with its lines above it */
export function getPaidButton(c: PayCountry | null, forAll = false): string {
  return `<span class="gpb">${forAll ? FOR_ALL_LINE : ""}${c ? countryLine(c) : ""}<a class="cta sec" href="${GET_PAID_PATH}">Get paid</a></span>`;
}
export const GET_PAID_CSS = `.gpb{display:inline-flex;flex-direction:column;align-items:flex-end;gap:2px}.gpc{font-size:12px;color:var(--muted)}.gpc a{color:var(--muted)}
.gpf{display:grid;gap:12px;justify-items:start;padding:16px 0}.gpf label{display:grid;gap:4px;font-size:13px;color:var(--muted)}
.gpf select{font:15px var(--sans);color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-radius:10px;padding:9px 12px;min-width:240px}
.gpf label small{font-size:12px}.gpw{margin:12px 0 0}.gpn{margin:0 0 4px;text-align:right}.gpf .no{color:var(--red);max-width:560px}.gpf .no[hidden]{display:none}.gpf button[disabled]{opacity:.5;cursor:not-allowed}`;

