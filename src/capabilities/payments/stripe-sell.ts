// Putting something on sale: a new product, price or payment link. The
// founder confirms it with their signed-in click, without a passkey
// (Jan, 20 December 2026): a new passkey works only after a day, so no
// outside founder ever finished a first sale, and the money only comes in,
// to the founder's own Stripe account. An app's own live key may make these
// without any approval already (stripe-proxy.ts APP_GATED).
//
// Deny by default: only these three creates, and only with the parameters
// named here. Anything else keeps the passkey: a discount, code, trial or
// free amount, a price customers choose themselves, moving a lookup key
// (what an app sells would change), switching a link off, every change of
// something that exists, refunds, and whatever Stripe adds later. A payment
// link on a price by its id too: that price can be free or the customer's
// own choice, and it isn't in the request; with the price in it, it is.
import type { HeldRequest } from "./stripe-proxy";

/** A price's own parameters (/v1/prices, price_data, default_price_data) */
const PRICE = ["currency", "unit_amount", "unit_amount_decimal", "recurring[interval]", "recurring[interval_count]", "tax_behavior"];
/** A product's (/v1/products, product_data) */
const PRODUCT = ["name", "description", "images[]", "tax_code", "unit_label"];
const inside = (at: string, names: string[]) => names.map((n) => at + "[" + n.replace(/^[a-z_]+/, "$&]"));

const SELLS: Record<string, Set<string>> = {
  "/v1/products": new Set([...PRODUCT, "active", "shippable", "url", "marketing_features[][name]", ...inside("default_price_data", PRICE)]),
  "/v1/prices": new Set([...PRICE, "active", "nickname", "product", ...inside("product_data", PRODUCT)]),
  "/v1/payment_links": new Set([
    "line_items[][quantity]",
    "line_items[][adjustable_quantity][enabled]",
    "line_items[][adjustable_quantity][minimum]",
    "line_items[][adjustable_quantity][maximum]",
    ...inside("line_items[][price_data]", [...PRICE, "product", ...inside("product_data", PRODUCT)]),
    "currency",
    "after_completion[type]",
    "after_completion[redirect][url]",
    "after_completion[hosted_confirmation][custom_message]",
    "billing_address_collection",
    "customer_creation",
    "phone_number_collection[enabled]",
    "shipping_address_collection[allowed_countries][]",
    "shipping_options[][shipping_rate]",
    "submit_type",
    "tax_id_collection[enabled]",
    "consent_collection[terms_of_service]",
    "custom_text[after_submit][message]",
    "custom_text[shipping_address][message]",
    "custom_text[submit][message]",
    "custom_text[terms_of_service_acceptance][message]",
    "restrictions[completed_sessions][limit]",
    "inactive_message"
  ])
};

/** An amount, at least one whole cent (nothing for free, or rounded to it) */
const isAmount = (name: string) => /(^|\[)unit_amount(_decimal)?\]?$/.test(name);
const PAID = /^(?=\d*[1-9])\d{1,12}(\.\d{1,12})?$/;

/** Does this held request only put something on sale (no passkey needed)?
 *  Names count only in Stripe's own spelling: lowercase, a[b][0][c] or
 *  a[b][][c]; any other one keeps the passkey. */
export function sellsOnly(held: Partial<HeldRequest> | null | undefined): boolean {
  if (!held || held.method !== "POST" || held.query) return false;
  const path = String(held.path || "");
  const names = Object.hasOwn(SELLS, path) ? SELLS[path] : null;
  if (!names) return false;
  const params = [...new URLSearchParams(String(held.body || ""))];
  if (!params.length) return false;
  return params.every(([raw, value]) => {
    // The caller's own notes; ours (the company's tag) is set by the proxy
    if (/^metadata\[[a-z0-9_-]{1,40}\]$/i.test(raw)) return raw.startsWith("metadata[") && !/openpolsia/i.test(raw);
    if (!/^[a-z_]+(\[[a-z0-9_]*\])*$/.test(raw)) return false;
    const name = raw.replace(/\[\d*\]/g, "[]");
    if (!names.has(name)) return false;
    if (isAmount(name)) return PAID.test(value);
    if (/\[(quantity|minimum)\]$/.test(name)) return /^[1-9]\d{0,5}$/.test(value);
    if (name === "after_completion[redirect][url]") return value.startsWith("https://");
    return true;
  });
}
