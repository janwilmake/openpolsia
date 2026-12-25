// A company's own billing on our own Stripe account (table company_card,
// migration 0205): its own Stripe customer, so the name, address and VAT
// number typed at a Checkout for this company go on this company's invoices
// only. One customer per account did both: a purchase for one company
// rewrote the details on every later invoice, wallet top-ups too. What the
// account's main card pays stays on the account's customer (stripe.ts
// createOrGetCustomer), with the account's own details.
//
// And the company's own card, which pays for that company only: its domains
// (bought by the AI or with one click), their renewals, its orders in other
// apps. Without one: the account's main card, the wallet's (wallet-stripe.ts
// walletCard). Usage, phone numbers, auto-recharge and the monthly top-up
// are the shared wallet's: the main card, always. An own card that fails or
// is gone never falls back to another. Given on Stripe's page: at a domain's
// Checkout when its box was ticked, or from /billing (cardPage, a Checkout
// in setup mode: nothing is paid). What asks Stripe: company-stripe.ts; here
// only the records, so the pages and agent-mandate.ts stay light.
import type { Brand } from "../../platform/brand";

/** The metadata of a card given on /billing's Stripe page */
export const CARD_KIND = "card";

export interface CompanyCardRow {
  company_id: string;
  user_id: string;
  stripe_customer_id: string;
  payment_method_id: string | null;
  card_label: string | null;
  chosen_at: string | null;
  gone_at: string | null;
}

/** Before migration 0205 */
export const companyCardMissing = (e: unknown) => /no such table: company_card/i.test(String((e as Error)?.message ?? e));

/** The company's row, only while it is this owner's; null: none (or before the migration). */
export async function companyCardRow(db: D1Database, companyId: string, userId: string): Promise<CompanyCardRow | null> {
  return db
    .prepare(`SELECT * FROM company_card WHERE company_id = ? AND user_id = ?`)
    .bind(companyId, userId)
    .first<CompanyCardRow>()
    .catch((e) => {
      if (companyCardMissing(e)) return null;
      throw e;
    });
}

/** The company is deleted: its row goes. */
export async function forgetCompanyCard(db: D1Database, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM company_card WHERE company_id = ?`).bind(companyId).run();
}

// ---------- The company's own card ----------

export interface OwnCard {
  companyId: string;
  customer: string;
  paymentMethod: string;
  label: string | null;
  /** Stripe can't use it any more: nothing is charged, no other card either */
  gone: boolean;
  /** Given for the company since the table (its renewals too); else at a
   *  domain's Checkout before it: the domains it buys only, as was said there */
  chosen: boolean;
}

/** The own cards of the owner's companies (one: companyId). A card given at
 *  a Checkout before the table is on the domain's row: a purchase we charged
 *  to a saved card ourselves (oneclick_at) gave none, whatever its row says. */
export async function ownCards(db: D1Database, userId: string, companyId: string | null = null): Promise<Map<string, OwnCard>> {
  const out = new Map<string, OwnCard>();
  const { results: given } = await db
    .prepare(
      `SELECT company_id AS id, payment_method_id AS pm, stripe_customer_id AS customer, card_label AS label, card_gone_at AS gone FROM domain_registration
        WHERE user_id = ?1 AND (?2 IS NULL OR company_id = ?2) AND sandbox = 0 AND checkout_session_id IS NOT NULL AND oneclick_at IS NULL
          AND payment_method_id IS NOT NULL AND stripe_customer_id IS NOT NULL AND refund_id IS NULL AND state IN ('registered', 'transferred_out', 'lapsed')
        ORDER BY paid_at`
    )
    .bind(userId, companyId)
    .all<{ id: string; pm: string; customer: string; label: string | null; gone: string | null }>();
  for (const r of given) out.set(r.id, { companyId: r.id, customer: r.customer, paymentMethod: r.pm, label: r.label, gone: !!r.gone, chosen: false });
  const { results: rows } = await db
    .prepare(`SELECT * FROM company_card WHERE user_id = ?1 AND (?2 IS NULL OR company_id = ?2) AND chosen_at IS NOT NULL`)
    .bind(userId, companyId)
    .all<CompanyCardRow>()
    .catch((e) => {
      if (companyCardMissing(e)) return { results: [] as CompanyCardRow[] };
      throw e;
    });
  for (const r of rows) {
    if (r.payment_method_id) out.set(r.company_id, { companyId: r.company_id, customer: r.stripe_customer_id, paymentMethod: r.payment_method_id, label: r.card_label, gone: !!r.gone_at, chosen: true });
    else out.delete(r.company_id);
  }
  return out;
}
export const ownCard = async (db: D1Database, userId: string, companyId: string): Promise<OwnCard | null> => (await ownCards(db, userId, companyId)).get(companyId) ?? null;

/** A card given for the company, on its own customer: from now on it pays.
 *  Only while the giver owns the company. */
export async function saveOwnCard(db: D1Database, o: { companyId: string; userId: string; customer: string; paymentMethod: string; label: string | null }): Promise<void> {
  await db
    .prepare(
      `INSERT INTO company_card (company_id, user_id, stripe_customer_id, payment_method_id, card_label, chosen_at, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?6, ?6 WHERE EXISTS (SELECT 1 FROM "company" WHERE id = ?1 AND user_id = ?2)
       ON CONFLICT(company_id) DO UPDATE SET user_id = excluded.user_id, stripe_customer_id = excluded.stripe_customer_id, payment_method_id = excluded.payment_method_id,
         card_label = excluded.card_label, chosen_at = excluded.chosen_at, gone_at = NULL, updated_at = excluded.updated_at`
    )
    .bind(o.companyId, o.userId, o.customer, o.paymentMethod, o.label, new Date().toISOString())
    .run()
    .catch((e) => {
      if (!companyCardMissing(e)) throw e;
    });
}

/** Stripe can't use this card any more */
export async function cardGone(db: D1Database, paymentMethod: string): Promise<void> {
  const at = new Date().toISOString();
  await db.prepare(`UPDATE domain_registration SET card_gone_at = ? WHERE payment_method_id = ? AND card_gone_at IS NULL`).bind(at, paymentMethod).run();
  await db.prepare(`UPDATE company_card SET gone_at = ? WHERE payment_method_id = ? AND gone_at IS NULL`).bind(at, paymentMethod).run().catch((e) => {
    if (!companyCardMissing(e)) throw e;
  });
}

// ---------- A card given on /billing (nothing paid) ----------

/** Stripe's page for it. company: its own card; none: the main card. Pure. */
export function cardPageParams(o: { customer: string; userId: string; company?: { id: string; name: string } | null; returnUrl: string; brand: Pick<Brand, "name"> }) {
  const metadata = { op_kind: CARD_KIND, user_id: o.userId, ...(o.company ? { company_id: o.company.id } : {}) };
  return {
    mode: "setup" as const,
    customer: o.customer,
    payment_method_types: ["card"],
    billing_address_collection: "required" as const,
    setup_intent_data: { metadata },
    metadata,
    custom_text: {
      submit: {
        message: o.company
          ? `Nothing is charged now. ${o.brand.name} charges this card later, only for ${o.company.name.slice(0, 200)}: domains, their renewals and orders you confirm.`
          : `Nothing is charged now. This becomes your main card at ${o.brand.name}, charged later for your wallet, your monthly top-up and every company without a card of its own.`
      }
    },
    success_url: `${o.returnUrl}?card=saved#cards`,
    cancel_url: `${o.returnUrl}#cards`
  };
}
