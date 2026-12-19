// Founders in a country where Stripe takes no businesses. Apart from
// stripe-countries.ts, which every server loads at its start (app-part).
import { stripeTakes, US_TERRITORIES } from "./stripe-countries";

/** A country we know, where nobody can have a Stripe account of ours: the
 *  step and the setup list then offer orders without Stripe (founder-step.ts
 *  "order"; the launch skill's local-orders.md). Not known, or a US
 *  territory (United States there): false */
export const noStripeIn = (cc: string | null | undefined): boolean => {
  const c = String(cc || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== "XX" && !stripeTakes(c) && !US_TERRITORIES.has(c);
};
/** For the founder's AI, after a refusal */
export const NO_STRIPE_HINT = "They can still take orders on the website without Stripe: the launch skill's local-orders.md.";
