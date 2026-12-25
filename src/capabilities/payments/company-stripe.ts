// What a company's own card and billing details (company-card.ts) ask of
// Stripe: its customer, the page that saves a card, a card taken off.
import { late } from "../../late";
import { cardName } from "../../platform/pricing";
import type { Env } from "../../platform/types";
import { chosenCards, companyCardMissing, companyCardRow, forgetCompanyCard, type OwnCard } from "./company-card";

/** Stripe, replaced in the checks (no network there). */
export const companyStripe = {
  /** Made twice at once: the first is kept, the other pays one purchase */
  async create(env: Env, o: { userId: string; email: string; companyId: string; company: string }): Promise<string> {
    const c = await (await late()).getStripe(env).customers.create({ email: o.email, name: o.company.slice(0, 200), metadata: { user_id: o.userId, company_id: o.companyId } });
    return c.id;
  },
  /** False: deleted at Stripe, with its cards. Not known (Stripe down): true */
  async alive(env: Env, customer: string): Promise<boolean> {
    try {
      return !(await (await late()).getStripe(env).customers.retrieve(customer)).deleted;
    } catch (e) {
      return (e as { code?: string })?.code !== "resource_missing";
    }
  },
  /** One nobody uses (made at the same moment as the one kept) */
  async remove(env: Env, customer: string): Promise<void> {
    await (await late()).getStripe(env).customers.del(customer);
  },
  /** Which company a payment was for, on which card and customer: written at its Checkout, whatever moved since */
  async payment(env: Partial<Pick<Env, "STRIPE_SECRET_KEY">>, id: string): Promise<{ companyId: string | null; card: string | null; customer: string | null }> {
    const pi = await (await late()).getStripe(env as Env).paymentIntents.retrieve(id);
    const of = (x: string | { id: string } | null | undefined) => (typeof x === "string" ? x : (x?.id ?? null));
    return { companyId: pi.metadata?.company_id || null, card: of(pi.payment_method), customer: of(pi.customer) };
  },
  /** Stripe's page that saves a card, nothing paid: its URL */
  async cardPage(env: Env, params: Record<string, unknown>): Promise<string> {
    return (await (await late()).getStripe(env).checkout.sessions.create(params as any)).url!;
  },
  /** What was saved on it, as Stripe has it now */
  async setup(env: Env, id: string): Promise<CardSetup> {
    const si = await (await late()).getStripe(env).setupIntents.retrieve(id, { expand: ["payment_method"] });
    const pm = si.payment_method && typeof si.payment_method === "object" ? si.payment_method : null;
    return { id: si.id, created: si.created, status: si.status, customer: typeof si.customer === "string" ? si.customer : (si.customer?.id ?? null), card: pm ? { id: pm.id, label: cardName(pm), address: pm.billing_details?.address ?? null } : null, metadata: (si.metadata || {}) as Record<string, string> };
  },
  /** Whether a card was given since on a newer page for the same (the main card, or that company's own) */
  async newerSetup(env: Env, s: CardSetup): Promise<boolean> {
    const { data } = await (await late()).getStripe(env).setupIntents.list({ customer: s.customer!, created: { gt: s.created }, limit: 100 });
    return data.some((x) => x.status === "succeeded" && x.metadata?.op_kind === s.metadata.op_kind && (x.metadata?.company_id || "") === (s.metadata.company_id || ""));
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
  /** Unix seconds */
  created: number;
  status: string;
  customer: string | null;
  card: { id: string; label: string | null; address?: { country?: string | null } | null } | null;
  metadata: Record<string, string>;
}

type CardEnv = Pick<Env, "DB"> & Partial<Pick<Env, "STRIPE_SECRET_KEY">>;

/** The own cards of the owner's companies: the chosen ones, else one given
 *  at a domain's Checkout before the table. That one is on the domain's row,
 *  and a domain can have moved to another company since, so it counts for
 *  the company that Stripe's payment names, never by the row. (A purchase we
 *  charged to a saved card ourselves, oneclick_at, gave none.) Stripe
 *  doesn't answer: "gone" for now, so nothing is charged on a guess. */
export async function ownCards(env: CardEnv, userId: string): Promise<Map<string, OwnCard>> {
  const chosen = await chosenCards(env.DB, userId);
  const { results: given } = await env.DB.prepare(
    `SELECT company_id AS id, payment_method_id AS pm, payment_intent_id AS pi, card_label AS label, card_gone_at AS gone FROM domain_registration
      WHERE user_id = ? AND sandbox = 0 AND checkout_session_id IS NOT NULL AND oneclick_at IS NULL
        AND payment_method_id IS NOT NULL AND payment_intent_id IS NOT NULL AND refund_id IS NULL AND state IN ('registered', 'transferred_out', 'lapsed')
      ORDER BY paid_at DESC LIMIT 25`
  )
    .bind(userId)
    .all<{ id: string; pm: string; pi: string; label: string | null; gone: string | null }>();
  const out = new Map<string, OwnCard>();
  const read = await Promise.all(
    given.map(async (r) => {
      try {
        const p = await companyStripe.payment(env, r.pi);
        if (!p.companyId || !p.customer || p.card !== r.pm) return null;
        return { companyId: p.companyId, customer: p.customer, paymentMethod: r.pm, label: r.label, gone: !!r.gone, chosenAt: null };
      } catch (e) {
        if ((e as { code?: string })?.code === "resource_missing") return null;
        console.error("company card: payment not read", String((e as Error)?.message || e).slice(0, 160));
        return { companyId: r.id, customer: "", paymentMethod: r.pm, label: r.label, gone: true, chosenAt: null };
      }
    })
  );
  for (const c of read) if (c && !out.has(c.companyId)) out.set(c.companyId, c);
  for (const [id, c] of chosen) c ? out.set(id, c) : out.delete(id);
  return out;
}
export async function ownCard(env: CardEnv, userId: string, companyId: string): Promise<OwnCard | null> {
  // (chosen or taken off: known here, Stripe isn't asked)
  const chosen = (await chosenCards(env.DB, userId)).get(companyId);
  return chosen !== undefined ? chosen : ((await ownCards(env, userId)).get(companyId) ?? null);
}

/** The company's own Stripe customer, made at its first Checkout; again when
 *  it was deleted at Stripe (its card went with it: gone, no other pays). */
export async function companyCustomer(env: Env, o: { userId: string; email: string; companyId: string; company: string }): Promise<string> {
  const had = await companyCardRow(env.DB, o.companyId, o.userId);
  if (had && (await companyStripe.alive(env, had.stripe_customer_id))) return had.stripe_customer_id;
  const id = await companyStripe.create(env, o);
  const at = new Date().toISOString();
  if (had)
    await env.DB.prepare(
      `UPDATE company_card SET stripe_customer_id = ?1, gone_at = CASE WHEN payment_method_id IS NULL THEN NULL ELSE COALESCE(gone_at, ?2) END, updated_at = ?2 WHERE company_id = ?3 AND user_id = ?4 AND stripe_customer_id = ?5`
    )
      .bind(id, at, o.companyId, o.userId, had.stripe_customer_id)
      .run();
  else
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
  // Two at once: the one written first is the company's, this one goes
  const kept = (await companyCardRow(env.DB, o.companyId, o.userId))?.stripe_customer_id;
  if (!kept || kept === id) return id;
  await companyStripe.remove(env, id).catch((e) => console.error("company customer: spare one not removed", id, String((e as Error)?.message || e).slice(0, 160)));
  return kept;
}

/** The company is deleted: its card (also one given before the table) can't
 *  be charged any more, its row goes. Never the account's main card. The
 *  customer stays at Stripe, with the invoices. */
export async function dropCompanyCard(env: Env, companyId: string, userId: string): Promise<void> {
  const card = await ownCard(env, userId, companyId);
  // (no customer: Stripe didn't say whose it is)
  if (card?.customer && !(await env.DB.prepare(`SELECT 1 AS x FROM wallet WHERE payment_method_id = ?`).bind(card.paymentMethod).first())) await detachCard(env, card.paymentMethod);
  await forgetCompanyCard(env.DB, companyId);
}
/** Best effort: the row that names it goes anyway */
export const detachCard = (env: Env, paymentMethod: string): Promise<void> =>
  companyStripe.detach(env, paymentMethod).catch((e) => console.error("card not detached", String((e as Error)?.message || e).slice(0, 160)));

/** The company's own card removed: the main card pays from now on. False:
 *  it had none. */
export async function removeOwnCard(env: Env, o: { companyId: string; company: string; userId: string; email: string }): Promise<boolean> {
  const card = await ownCard(env, o.userId, o.companyId);
  if (!card) return false;
  const customer = await companyCustomer(env, o);
  const at = new Date().toISOString();
  await env.DB.prepare(`UPDATE company_card SET payment_method_id = NULL, card_label = NULL, gone_at = NULL, chosen_at = ?1, updated_at = ?1 WHERE company_id = ?2 AND user_id = ?3`).bind(at, o.companyId, o.userId).run();
  // Off its customer too, when that is the company's own (one given earlier sits on the account's: never charged again, by the row)
  if (card.customer === customer) await detachCard(env, card.paymentMethod);
  return true;
}
