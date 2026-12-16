// The dashboard's Get paid button and its CSS (the page: get-paid.ts),
// apart so the dashboard's page code stays light.
import { countryName, stripeTakes } from "../../capabilities/payments/stripe-countries";
import { GET_PAID_PATH } from "../founder-step";
import { escapeHtml } from "../types";

/** "Stripe isn't in Cameroon yet.", or null */
export const notInStripe = (country: string | null): string | null => (country && !stripeTakes(country) ? `Stripe isn't in ${countryName(country)} yet.` : null);

/** The dashboard's header button; with a country Stripe doesn't take, it says so on it */
export function getPaidButton(country: string | null): string {
  const no = notInStripe(country)?.slice(0, -1) ?? "";
  return `<a class="cta sec gp" href="${GET_PAID_PATH}"${no ? ` title="${escapeHtml(no)}"` : ""}>Get paid${no ? `<small>${escapeHtml(no)}</small>` : ""}</a>`;
}
export const GET_PAID_CSS = `.cta.gp{display:inline-flex;flex-direction:column;align-items:flex-start;line-height:1.2}.cta.gp small{font-weight:400;font-size:12px;color:var(--muted)}
.gpf{display:grid;gap:12px;justify-items:start;padding:16px 0}.gpf label{display:grid;gap:4px;font-size:13px;color:var(--muted)}
.gpf select{font:15px var(--sans);color:var(--ink);background:var(--paper);border:1px solid var(--rule);border-radius:10px;padding:9px 12px;min-width:240px}
.gpf .no{color:var(--red);max-width:560px}.gpf .no[hidden]{display:none}.gpf button[disabled]{opacity:.5;cursor:not-allowed}`;

