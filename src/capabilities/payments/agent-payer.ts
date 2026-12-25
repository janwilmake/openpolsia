// Which card pays for a company's agents in another company's app, and
// whether a top-up may run without asking; what was bought so. The mandate
// itself: agent-mandate.ts (in the first part, for a Checkout's webhook).
import { shownCard } from "../../platform/pricing";
import { mandateMissing, mandateOn, mandateRecord, type Mandate } from "./agent-mandate";
import { ownCard } from "./company-stripe";
import { payerOf, type PayerEnv } from "./payer-of";

/** SQL: a top-up row (not an order: app-open-pages.ts openPayOrder) that
 *  counts toward the month's most (a refused
 *  payment that reached Stripe counts: it may still be paid) */
export const COUNTS_SQL = (t: string) => `(${t}.id NOT LIKE 'fkor%' AND (${t}.status != 'failed' OR ${t}.payment_intent IS NOT NULL))`;

/** What agents bought this calendar month (UTC) with this person's mandate,
 *  per company that called (about-EUR cents; a payment that may still go
 *  through counts, as in the cap) */
export async function mandateSpent(db: D1Database, userId: string, now = Date.now()): Promise<{ companyId: string; name: string; eurCents: number }[]> {
  const from = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
  const rows = await db
    .prepare(
      `SELECT ch.payer_company_id AS id, COALESCE(c.name, 'A deleted company') AS name, SUM(ch.eur_cents) AS cents FROM open_autopay_charge ch LEFT JOIN "company" c ON c.id = ch.payer_company_id
        WHERE ch.payer_user_id = ? AND ch.created_at >= ? AND ${COUNTS_SQL("ch")}
        GROUP BY ch.payer_company_id ORDER BY cents DESC, name`
    )
    .bind(userId, from)
    .all<{ id: string; name: string; cents: number }>()
    .then(
      (r) => r.results,
      (e) => {
        if (mandateMissing(e)) return [];
        throw e;
      }
    );
  return rows.map((r) => ({ companyId: String(r.id), name: String(r.name), eurCents: Number(r.cents) || 0 }));
}

/** The person's saved wallet card, as agents' purchases use it; null: none */
export async function buyingCard(db: D1Database, userId: string): Promise<{ pm: string; customer: string; label: string } | null> {
  const c = await db
    .prepare(`SELECT w.payment_method_id AS pm, w.card_label AS label, b.stripe_customer_id AS customer FROM wallet w JOIN user_billing b ON b.user_id = w.user_id WHERE w.user_id = ?`)
    .bind(userId)
    .first<{ pm: string | null; label: string | null; customer: string | null }>();
  return c?.pm && c.customer ? { pm: c.pm, customer: c.customer, label: shownCard(c.label) || "saved card" } : null;
}

/** On, and for the saved card: what pays (agentPayer's "ok") */
export const covers = (m: Mandate | null, card: { pm: string; customer: string } | null): m is Mandate => mandateOn(m) && !!card && m.paymentMethod === card.pm && m.customer === card.customer;

/** /account's card (account-pages.ts AgentsBuyingView): on (its most) or
 *  off, the saved card, whether it covers that one, this month per company */
export async function agentsBuyingView(db: D1Database, userId: string, now = Date.now()): Promise<{ monthMaxCents: number | null; card: string | null; covered: boolean; spent: { name: string; eurCents: number }[] }> {
  const [m, card, spent] = await Promise.all([mandateRecord(db, userId), buyingCard(db, userId), mandateSpent(db, userId, now)]);
  return { monthMaxCents: mandateOn(m) ? m.monthMaxCents : null, card: card?.label ?? null, covered: covers(m, card), spent: spent.map(({ name, eurCents }) => ({ name, eurCents })) };
}

/** SQL: the calling company ${c} and the seller ${s} are tied: someone
 *  who runs or pays for the seller (its owner, an admin, its payer ${sp})
 *  is in the calling company (its owner, any member) or is its payer ${cp}.
 *  Then no top-up: it would move the payer's money to people of the
 *  calling side (the 402 and its buy link instead). */
export const TIED_SQL = (c: string, s: string, cp: string, sp: string) =>
  `EXISTS (SELECT 1 FROM (SELECT user_id AS u FROM "company" WHERE id = ${s} UNION SELECT user_id FROM company_member WHERE company_id = ${s} AND role = 'admin' UNION SELECT ${sp}) su
     WHERE su.u = ${cp} OR su.u IN (SELECT user_id FROM "company" WHERE id = ${c} UNION SELECT user_id FROM company_member WHERE company_id = ${c}))`;

/** Who pays for a calling company's agents at a seller, and whether a
 *  top-up may run (why "ok"): its payer (payer-of.ts) gave their mandate,
 *  it is on, and it covers their saved card of their customer. Never at a
 *  seller tied to the calling company (TIED_SQL: "seller"). Null: no such
 *  company, or the caller is the seller. */
export interface AgentPayer {
  userId: string;
  ownerId: string;
  /** The seller's payer (the claim checks TIED_SQL again with it) */
  sellerPayerId: string;
  mandate: Mandate | null;
  email: string | null;
  /** The card that pays for this company (an order they say yes to is paid
   *  with it, mandate or not): its own, else their main one. Its own is
   *  gone: null, no other */
  card: { pm: string; customer: string; label: string; own: boolean } | null;
  /** "own": the company has its own card, and the mandate is for the main one only */
  why: "ok" | "seller" | "own" | "none" | "off" | "card";
}
export async function agentPayer(env: PayerEnv, payerCompanyId: string, sellerCompanyId: string): Promise<AgentPayer | null> {
  if (payerCompanyId === sellerCompanyId) return null;
  const [payer, seller] = await Promise.all([payerOf(env, payerCompanyId), payerOf(env, sellerCompanyId)]);
  if (!payer || !seller) return null;
  const [mandate, own, card, tied] = await Promise.all([
    mandateRecord(env.DB, payer.userId),
    ownCard(env, payer.userId, payerCompanyId),
    env.DB.prepare(`SELECT w.payment_method_id AS pm, w.card_label AS label, b.stripe_customer_id AS customer, u.email AS email FROM "user" u LEFT JOIN wallet w ON w.user_id = u.id LEFT JOIN user_billing b ON b.user_id = u.id WHERE u.id = ?`)
      .bind(payer.userId)
      .first<{ pm: string | null; label: string | null; customer: string | null; email: string | null }>(),
    env.DB.prepare(`SELECT ${TIED_SQL("?1", "?2", "?3", "?4")} AS tied`)
      .bind(payerCompanyId, sellerCompanyId, payer.userId, seller.userId)
      .first<{ tied: number }>()
  ]);
  const why: AgentPayer["why"] =
    seller.ownerId === payer.userId || seller.userId === payer.userId || !!tied?.tied
      ? "seller"
      : own
        ? "own"
        : !mandate
        ? "none"
        : !mandateOn(mandate)
          ? "off"
          : !card?.pm || card.pm !== mandate.paymentMethod || card.customer !== mandate.customer
            ? "card"
            : "ok";
  return { userId: payer.userId, ownerId: payer.ownerId, sellerPayerId: seller.userId, mandate, email: card?.email ?? null, card: own ? (own.gone ? null : { pm: own.paymentMethod, customer: own.customer, label: shownCard(own.label) || "saved card", own: true }) : card?.pm && card.customer ? { pm: card.pm, customer: card.customer, label: shownCard(card.label) || "saved card", own: false } : null, why };
}
