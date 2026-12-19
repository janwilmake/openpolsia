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

/** US territories: a business there signs up with Stripe as United States */
const US_TERRITORIES = new Set(["PR", "GU", "VI", "AS", "MP", "UM"]);
/** Through Paystack, Stripe's company there (its own sign-up, not ours) */
const PAYSTACK = new Set(["CI", "GH", "KE", "NG", "ZA"]);
const SET = new Set<string>(STRIPE_COUNTRIES);

export const stripeTakes = (cc: string | null | undefined): boolean => SET.has(String(cc || "").trim().toUpperCase());

/** A country we know, where nobody can have a Stripe account of ours: the
 *  step and the setup list then offer orders without Stripe (founder-step.ts
 *  "order"; the launch skill's local-orders.md). Not known, or a US
 *  territory (United States there): false */
export const noStripeIn = (cc: string | null | undefined): boolean => {
  const c = String(cc || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== "XX" && !SET.has(c) && !US_TERRITORIES.has(c);
};
/** For the founder's AI, after a refusal */
export const NO_STRIPE_HINT = "They can still take orders on the website without Stripe: the launch skill's local-orders.md.";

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
  if (US_TERRITORIES.has(c)) return `For ${name}, choose United States: Stripe takes businesses there as US ones.`;
  return `Stripe doesn't take businesses in ${name} yet (${STRIPE_SOURCE}), so payments can't be set up here for one there.${PAYSTACK.has(c) ? ` In ${name}, Stripe works through Paystack, which has its own sign-up.` : ""} A business registered in a country Stripe supports can use that country.`;
}

/** The country Stripe's form is opened for: taken, Stripe takes it (else
 *  the founder picks one first, and only their own pick is refused) */
export interface PayCountry {
  country: string;
  taken: boolean;
  /** stored: theirs, kept from a sign-in (Stripe's form may open by itself);
   *  request: this visit's (Cloudflare's), default: the Netherlands: a
   *  guess, so Stripe's form waits for their click */
  source: "stored" | "request" | "default";
}
export const DEFAULT_PAY_COUNTRY = "NL";

/** Where the founder signed up from (founder-country.ts: Cloudflare's guess;
 *  we ask nobody for a country), else where this visit comes from
 *  (requestCountry: countryOf, the caller), else the Netherlands: Get paid and
 *  setupPayments without a country. Never a page or a question just for it:
 *  "change" opens the list, and what they pick is the Stripe account's
 *  country (Jan, 16 Dec 2026: Stripe's own form only confirms the country,
 *  docs.stripe.com/connect/express-accounts, so a wrong one means starting
 *  over). A guess Stripe doesn't take is never refused: they pick first. */
export async function stripeCountryFor(db: D1Database, userId: string, requestCountry?: string | null): Promise<PayCountry> {
  const r = await db.prepare(`SELECT country FROM "user" WHERE id = ?`).bind(userId).first<{ country: string | null }>().catch(() => null);
  const two = (v: unknown) => (/^[A-Z]{2}$/.test(String(v ?? "").trim().toUpperCase()) ? String(v).trim().toUpperCase() : null);
  const stored = two(r?.country);
  const asked = stored ? null : two(requestCountry);
  const country = stored ?? asked ?? DEFAULT_PAY_COUNTRY;
  return { country, taken: stripeTakes(country), source: stored ? "stored" : asked ? "request" : "default" };
}
