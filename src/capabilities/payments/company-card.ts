// A company's own billing on our own Stripe account (table company_card,
// migration 0205): its own Stripe customer, so the name, address and VAT
// number typed at a Checkout for this company go on this company's invoices
// only. One customer per account did both: a purchase for one company
// rewrote the details on every later invoice, wallet top-ups too. What the
// account's main card pays stays on the account's customer (stripe.ts
// createOrGetCustomer), with the account's own details.
import { getStripe } from "./stripe";
import type { Env } from "../../platform/types";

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

/** Stripe, replaced in the checks (no network there). */
export const companyStripe = {
  /** Made twice at once: the first is kept, the other pays one purchase */
  async create(env: Env, o: { userId: string; email: string; companyId: string; company: string }): Promise<string> {
    const c = await getStripe(env).customers.create({ email: o.email, name: o.company.slice(0, 200), metadata: { user_id: o.userId, company_id: o.companyId } });
    return c.id;
  }
};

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

/** The company's own Stripe customer, made at its first Checkout. */
export async function companyCustomer(env: Env, o: { userId: string; email: string; companyId: string; company: string }): Promise<string> {
  const had = await companyCardRow(env.DB, o.companyId, o.userId);
  if (had) return had.stripe_customer_id;
  const id = await companyStripe.create(env, o);
  const at = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO company_card (company_id, user_id, stripe_customer_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)
     ON CONFLICT(company_id) DO UPDATE SET user_id = excluded.user_id, stripe_customer_id = excluded.stripe_customer_id, payment_method_id = NULL, card_label = NULL, chosen_at = NULL, gone_at = NULL, updated_at = excluded.updated_at
      WHERE company_card.user_id != excluded.user_id`
  )
    .bind(o.companyId, o.userId, id, at)
    .run()
    .catch((e) => {
      if (!companyCardMissing(e)) throw e;
    });
  return id;
}

/** The company is deleted: its row goes. */
export async function forgetCompanyCard(db: D1Database, companyId: string): Promise<void> {
  await db.prepare(`DELETE FROM company_card WHERE company_id = ?`).bind(companyId).run();
}
