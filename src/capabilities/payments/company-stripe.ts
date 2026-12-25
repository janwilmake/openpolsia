// What a company's own card and billing details (company-card.ts) ask of
// Stripe: its customer, the page that saves a card, a card taken off.
import { late } from "../../late";
import { cardName } from "../../platform/pricing";
import type { Env } from "../../platform/types";
import { companyCardMissing, companyCardRow, ownCard } from "./company-card";

/** Stripe, replaced in the checks (no network there). */
export const companyStripe = {
  /** Made twice at once: the first is kept, the other pays one purchase */
  async create(env: Env, o: { userId: string; email: string; companyId: string; company: string }): Promise<string> {
    const c = await (await late()).getStripe(env).customers.create({ email: o.email, name: o.company.slice(0, 200), metadata: { user_id: o.userId, company_id: o.companyId } });
    return c.id;
  },
  /** Stripe's page that saves a card, nothing paid: its URL */
  async cardPage(env: Env, params: Record<string, unknown>): Promise<string> {
    return (await (await late()).getStripe(env).checkout.sessions.create(params as any)).url!;
  },
  /** What was saved on it, as Stripe has it now */
  async setup(env: Env, id: string): Promise<CardSetup> {
    const si = await (await late()).getStripe(env).setupIntents.retrieve(id, { expand: ["payment_method"] });
    const pm = si.payment_method && typeof si.payment_method === "object" ? si.payment_method : null;
    return { id: si.id, status: si.status, customer: typeof si.customer === "string" ? si.customer : (si.customer?.id ?? null), card: pm ? { id: pm.id, label: cardName(pm), address: pm.billing_details?.address ?? null } : null, metadata: (si.metadata || {}) as Record<string, string> };
  },
  /** Handled: its event again changes nothing. A customer without an
   *  address gets the card's (VAT goes by it); one it has stays. */
  async setupDone(env: Env, s: CardSetup): Promise<void> {
    const stripe = (await late()).getStripe(env);
    await stripe.setupIntents.update(s.id, { metadata: { done: "1" } });
    if (!s.customer || !s.card?.address?.country) return;
    const c = await stripe.customers.retrieve(s.customer);
    if (!c.deleted && !c.address?.country) await stripe.customers.update(s.customer, { address: s.card.address as any });
  },
  /** A card taken off its customer: it can't be charged any more */
  async detach(env: Env, paymentMethod: string): Promise<void> {
    await (await late()).getStripe(env).paymentMethods.detach(paymentMethod);
  }
};

export interface CardSetup {
  id: string;
  status: string;
  customer: string | null;
  card: { id: string; label: string | null; address?: { country?: string | null } | null } | null;
  metadata: Record<string, string>;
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

/** The company's own card removed: the main card pays from now on. False:
 *  it had none. */
export async function removeOwnCard(env: Env, o: { companyId: string; company: string; userId: string; email: string }): Promise<boolean> {
  const card = await ownCard(env.DB, o.userId, o.companyId);
  if (!card) return false;
  const customer = await companyCustomer(env, o);
  const at = new Date().toISOString();
  await env.DB.prepare(`UPDATE company_card SET payment_method_id = NULL, card_label = NULL, gone_at = NULL, chosen_at = ?1, updated_at = ?1 WHERE company_id = ?2 AND user_id = ?3`).bind(at, o.companyId, o.userId).run();
  // Off its customer too, when that is the company's own (one given earlier sits on the account's: never charged again, by the row)
  if (card.customer === customer) await companyStripe.detach(env, card.paymentMethod).catch((e) => console.error("company card: not detached", String((e as Error)?.message || e).slice(0, 160)));
  return true;
}
