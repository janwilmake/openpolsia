// A charge of a saved card while VAT is on (STRIPE_TAX, stripe-tax.ts): by
// a Stripe invoice, so Stripe works out the VAT (the customer's address and
// VAT number, reverse charge), numbers the invoice and keeps it with the
// customer's others (the billing portal), and records the VAT; a refund of
// the payment lowers it by itself (docs.stripe.com/tax/invoicing/refunds).
// Auto-recharge and a top-up on the saved card (wallet-stripe.ts), a
// domain's renewal (domain-sales.ts). Checkout and the monthly top-up make
// their invoices themselves.
import type Stripe from "stripe";
import { cardUnusable, surelyRefused } from "./wallet-stripe";

export interface InvoiceCharge {
  customer: string;
  paymentMethod: string;
  /** Without VAT: it comes on top */
  cents: number;
  description: string;
  /** On the payment, for the webhook; with tax_cents and invoice */
  metadata: Record<string, string>;
  /** One per charge: a retry with the same key is the same invoice and the same payment */
  key: string;
  taxCode?: string;
  /** The same key may come again after an unclear answer */
  retries?: boolean;
}

type Api = Pick<Stripe, "customers" | "paymentMethods" | "invoices" | "invoiceItems" | "paymentIntents">;

/** Countries where Stripe needs a postal code too */
const WITH_POSTAL = new Set(["US", "CA", "IN"]);

/** The customer's address for the VAT: theirs, else the card's is saved as
 *  theirs when it is enough to go by (a Checkout later writes over it). */
async function taxAddress(stripe: Api, o: InvoiceCharge): Promise<void> {
  const c = await stripe.customers.retrieve(o.customer);
  if (c.deleted || c.address?.country) return;
  const pm = await stripe.paymentMethods.retrieve(o.paymentMethod);
  const at = pm.billing_details?.address;
  const country = at?.country || pm.card?.country || "";
  if (!/^[A-Z]{2}$/.test(country) || (WITH_POSTAL.has(country) && !at?.postal_code)) throw Object.assign(new Error("No address to work out the VAT by"), { code: "customer_tax_location_invalid", statusCode: 400 });
  await stripe.customers.update(o.customer, { address: { country, ...(at?.postal_code ? { postal_code: at.postal_code } : {}) } });
}

/** Charge the saved card off-session by an invoice: its PaymentIntent.
 *  Throws Stripe's error (the card's: the invoice is voided). */
export async function invoiceCharge(stripe: Api, o: InvoiceCharge): Promise<Stripe.PaymentIntent> {
  let invoice = "";
  let payment: string;
  // (a draft can't be voided: deleted. Which it is isn't always known: the finalize's answer can get lost)
  const voided = () => stripe.invoices.voidInvoice(invoice).catch(() => stripe.invoices.del(invoice)).catch((e) => console.error("invoice not voided", invoice, String((e as Error)?.message || e).slice(0, 160)));
  try {
    await taxAddress(stripe, o);
    const draft = await stripe.invoices.create(
      {
        customer: o.customer,
        currency: "usd",
        collection_method: "charge_automatically",
        default_payment_method: o.paymentMethod,
        // Only we charge it, once
        auto_advance: false,
        automatic_tax: { enabled: true },
        pending_invoice_items_behavior: "exclude",
        description: o.description,
        metadata: o.metadata
      },
      { idempotencyKey: `${o.key}-invoice` }
    );
    invoice = draft.id!;
    await stripe.invoiceItems.create(
      { customer: o.customer, invoice, currency: "usd", amount: o.cents, description: o.description, tax_behavior: "exclusive", ...(o.taxCode ? { tax_code: o.taxCode } : {}) },
      { idempotencyKey: `${o.key}-item` }
    );
    const final = await stripe.invoices.finalizeInvoice(invoice, { auto_advance: false, expand: ["payments"] }, { idempotencyKey: `${o.key}-final` });
    const pi = final.payments?.data?.[0]?.payment?.payment_intent;
    const id = typeof pi === "string" ? pi : pi?.id;
    // (a balance on the Stripe customer changes what is due: never less paid than the credit we give for it)
    if (!id || final.amount_due !== final.total) throw Object.assign(new Error(`invoice ${invoice}: ${final.amount_due} due of ${final.total} (a balance on the Stripe customer)`), { statusCode: 400 });
    payment = id;
    const metadata = { ...o.metadata, invoice, tax_cents: String(final.total - o.cents) };
    // The same key again: paid already (its answer got lost, or the founder paid it), or voided since
    const was = await stripe.paymentIntents.retrieve(payment);
    // (a slow payment is booked by its webhook later, which needs our metadata)
    if (was.status === "processing") await stripe.paymentIntents.update(payment, { metadata }).catch((e) => console.error("metadata not saved", payment, String((e as Error)?.message || e).slice(0, 160)));
    if (was.status === "succeeded" || was.status === "processing") return { ...was, metadata: { ...was.metadata, ...metadata } };
    if (was.status === "canceled") throw Object.assign(new Error(`invoice ${invoice} was voided`), { statusCode: 400 });
    // Before it is paid: the webhook knows the payment by these
    await stripe.paymentIntents.update(payment, { description: o.description, metadata });
  } catch (e) {
    // No open invoice left behind, unless the same key comes again for it (retries)
    if (invoice && (surelyRefused(e as { statusCode?: number }) || !o.retries)) await voided();
    throw Object.assign(e as Error, { notCharged: true });
  }
  try {
    await stripe.invoices.pay(invoice, { payment_method: o.paymentMethod, off_session: true }, { idempotencyKey: `${o.key}-pay` });
  } catch (e) {
    // Declined, or the card needs its holder
    if (cardUnusable(e as { type?: string }) || surelyRefused(e as { statusCode?: number })) await voided();
    throw e;
  }
  return stripe.paymentIntents.retrieve(payment);
}
