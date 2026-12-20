// VAT on our own checkouts (stripe.ts), without Stripe's library.
import type { Env } from "../../platform/types";

/** Stripe Tax on our own checkouts is on (Jan turns it on once the Dashboard is set up). */
export const stripeTaxOn = (env: Pick<Env, "STRIPE_TAX">) => env.STRIPE_TAX === "1";
/** Stripe's tax code for what we sell: Software as a service (SaaS) - business use */
export const SAAS_TAX_CODE = "txcd_10103001";

/** The Checkout Session parameters for VAT (none while STRIPE_TAX is off). */
export function checkoutTaxParams(env: Pick<Env, "STRIPE_TAX">): {
  automatic_tax?: { enabled: true };
  billing_address_collection?: "required";
  tax_id_collection?: { enabled: true };
  customer_update?: { address: "auto"; name: "auto" };
} {
  if (!stripeTaxOn(env)) return {};
  return {
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    customer_update: { address: "auto", name: "auto" }
  };
}

// A charge of a saved card by an invoice (invoice-charge.ts, loaded only then), its errors:
/** Thrown before the card was asked: surely nothing was charged. */
export const notCharged = (e: unknown): boolean => (e as { notCharged?: boolean } | null)?.notCharged === true;
/** No address to work out the VAT by (none saved, and none on the card). */
export const noTaxLocation = (e: unknown): boolean => (e as { code?: string } | null)?.code === "customer_tax_location_invalid";
