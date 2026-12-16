// Where Stripe takes a business: the one list for setupPayments, the
// account we make (stripe-connect.ts ensureLiveAccount) and the dashboard's
// "Get paid" (get-paid.ts), so a founder hears it before Stripe's form, not
// after approving a card that then fails.
//
// Source: stripe.com/global, read 16 Dec 2026 (the page has no date of its
// own). Its 44 countries for businesses. Left out on purpose:
// - India and Indonesia: "Preview", by Stripe's sales only.
// - Ivory Coast, Ghana, Kenya, Nigeria and South Africa: "extended network",
//   which is Paystack (a Stripe company with its own sign-up), not a Stripe
//   account we can make.
// Stripe's own answer when the account is made stays the last word (a
// country here it refuses comes back as its error, as before).
// Two founders picked a country outside it in December (Cameroon, Ghana).

export const STRIPE_SOURCE = "stripe.com/global, 16 Dec 2026";

export const STRIPE_COUNTRIES = [
  "AE", "AT", "AU", "BE", "BG", "BR", "CA", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB", "GI", "GR", "HK", "HR", "HU",
  "IE", "IT", "JP", "LI", "LT", "LU", "LV", "MT", "MX", "MY", "NL", "NO", "NZ", "PL", "PT", "RO", "SE", "SG", "SI", "SK", "TH", "US"
] as const;

/** Through Paystack, Stripe's company there (its own sign-up, not ours) */
const PAYSTACK = new Set(["CI", "GH", "KE", "NG", "ZA"]);
const SET = new Set<string>(STRIPE_COUNTRIES);

export const stripeTakes = (cc: string | null | undefined): boolean => SET.has(String(cc || "").trim().toUpperCase());

/** "Cameroon"; the code itself when it isn't a country */
export function countryName(cc: string): string {
  const c = String(cc || "").trim().toUpperCase();
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(c) || c;
  } catch {
    return c;
  }
}

/** The supported countries by name, A to Z: [code, name] */
export const stripeCountryOptions = (): [string, string][] =>
  STRIPE_COUNTRIES.map((c): [string, string] => [c, countryName(c)]).sort((a, b) => a[1].localeCompare(b[1], "en"));

/** One sentence when Stripe doesn't take a business there, else null */
export function stripeCountryRefusal(cc: string | null | undefined): string | null {
  const c = String(cc || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || SET.has(c)) return null;
  const name = countryName(c);
  return `Stripe doesn't take businesses in ${name} yet (${STRIPE_SOURCE}), so payments can't be set up here for one there.${PAYSTACK.has(c) ? ` In ${name}, Stripe works through Paystack, which has its own sign-up.` : ""} A business registered in a country Stripe supports can use that country.`;
}
