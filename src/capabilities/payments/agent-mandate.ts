// "Agents buying in other apps" (Open Access: app-open-pages.ts
// openAutoPay): ONE mandate per payer, a person, never a company switch
// (Jan, 24 Dec 2026). It covers every company that person pays for
// (payer-of.ts payerOf): a team member's useApp spends the company payer's
// mandate and its monthly most. The caller's identity and credit at the
// seller stay per company (app-open-token.ts).
//
// Asked at the card moment: an unticked box on our own page just before
// Stripe's Checkout (/billing's top-up and monthly top-up, /pay/<company>).
// Ticked, the Checkout carries what the box said (mandateMetadata); the
// verified webhook writes the mandate once the card is saved
// (wallet-stripe.ts settlePayment, monthly-topup.ts syncMonthly), with the
// card and customer it covers. Never pre-ticked, never implied by terms.
// Or at the first 402: useApp's answer links the payer to
// AGENTS_BUYING_PATH (signed in as them), which goes to its card on
// /account: the same line, a slider for the most, Allow and Turn off.
//
// An order in another company's app isn't this: each has its own yes
// (confirm-in-chat.ts) and counts nowhere here.
//
// One record per person (agent_mandate, migration 0203): the text as shown,
// its version and page, the time, the customer and card. Turned off: kept
// for the record (revoked_at), and the next top-up's claim reads it in the
// same statement, so it stops at once. A card that isn't the one it
// covers: no top-up (the 402's link asks again).
//
// Light imports only: wallet-stripe.ts (in the first part) reads it.
import type { Brand } from "../../platform/brand";
import { ownCard } from "./company-stripe";
import { shownCard } from "../../platform/pricing";
import { payerOf, type PayerEnv } from "./payer-of";

export const MANDATE = {
  /** The monthly most it starts with (about-EUR cents): four €5 top-ups */
  defaultCents: 2000,
  /** The least and most a person may set (/account's slider) */
  minCents: 2000,
  maxCents: 100_000,
  /** The text's version (mandateText): stored with each consent */
  version: "2026-12-25"
} as const;

/** The 402's link, and where /account's card posts (pages/agents-buying.ts) */
export const AGENTS_BUYING_PATH = "/account/agents-buying";

/** Where the consent was given */
export type MandatePage = "billing" | "monthly" | "payer" | "link" | "account";
const PAGES: readonly MandatePage[] = ["billing", "monthly", "payer", "link", "account"];

/** An amount in whole EUR as shown ("20"), else with cents */
export const eurText = (cents: number): string => (cents % 100 ? (cents / 100).toFixed(2) : String(cents / 100));

/** The line, as the box and the page show it and as it is stored */
export function mandateText(brand: Pick<Brand, "name">, monthMaxCents: number): string {
  return `Let the AI of every company I pay for buy from other apps on ${brand.name} with my saved card, up to €${eurText(monthMaxCents)} a month in all. Receipts by email; off anytime on my account page.`;
}

/** The form field of the box (never checked by default) */
export const MANDATE_FIELD = "agents";
/** The box, for a form that goes on to Stripe's Checkout: unticked */
export function mandateBox(brand: Pick<Brand, "name">): string {
  const text = mandateText(brand, MANDATE.defaultCents).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<label class="check agents"><input type="checkbox" name="${MANDATE_FIELD}" value="1" autocomplete="off"> ${text}</label>`;
}

/** What a ticked box said: carried in the Checkout's metadata */
export interface MandateAsk {
  cents: number;
  text: string;
  page: MandatePage;
  /** The click (ms): a webhook of a Checkout older than the record changes nothing */
  at: number;
}
/** The box ticked (form field MANDATE_FIELD = "1"): what it said, else null */
export function mandateAsk(brand: Pick<Brand, "name">, page: MandatePage, ticked: boolean, now = Date.now()): MandateAsk | null {
  return ticked ? { cents: MANDATE.defaultCents, text: mandateText(brand, MANDATE.defaultCents), page, at: now } : null;
}
/** Stripe metadata (values at most 500 characters) */
export function mandateMetadata(a: MandateAsk | null | undefined): Record<string, string> {
  return a ? { agents_mandate: String(a.cents), agents_mandate_page: a.page, agents_mandate_at: String(a.at), agents_mandate_text: a.text.slice(0, 500) } : {};
}
/** Back from Stripe's metadata: only one we wrote, whole */
export function askOf(metadata: Record<string, unknown> | null | undefined): MandateAsk | null {
  const cents = Number(metadata?.agents_mandate);
  const at = Number(metadata?.agents_mandate_at);
  const page = String(metadata?.agents_mandate_page || "") as MandatePage;
  const text = String(metadata?.agents_mandate_text || "");
  if (!Number.isInteger(cents) || cents <= 0 || cents > MANDATE.maxCents || !Number.isFinite(at) || at <= 0 || !PAGES.includes(page) || !text) return null;
  return { cents, text, page, at };
}

export interface Mandate {
  userId: string;
  monthMaxCents: number;
  text: string;
  version: string;
  page: string;
  consentedAt: string;
  customer: string;
  paymentMethod: string;
  card: string | null;
  /** Turned off (then it pays nothing) */
  revokedAt: string | null;
}

/** Before migration 0203: no mandates (nobody's agents buy) */
export const mandateMissing = (e: unknown) => /no such (table: agent_mandate|column: payer_user_id)/i.test(String((e as Error)?.message ?? e));

/** The person's mandate, on or off; null: none (or before migration 0203) */
export async function mandateRecord(db: D1Database, userId: string): Promise<Mandate | null> {
  const r = await db
    .prepare(`SELECT user_id, month_max_cents, consent_text, consent_version, consent_page, consented_at, stripe_customer_id, payment_method_id, card_label, revoked_at FROM agent_mandate WHERE user_id = ?`)
    .bind(userId)
    .first<Record<string, any>>()
    .catch((e) => {
      if (mandateMissing(e)) return null;
      throw e;
    });
  if (!r) return null;
  return {
    userId: String(r.user_id),
    monthMaxCents: Number(r.month_max_cents) || 0,
    text: String(r.consent_text),
    version: String(r.consent_version),
    page: String(r.consent_page),
    consentedAt: String(r.consented_at),
    customer: String(r.stripe_customer_id),
    paymentMethod: String(r.payment_method_id),
    card: r.card_label ? String(r.card_label) : null,
    revokedAt: r.revoked_at ? String(r.revoked_at) : null
  };
}

/** On: not turned off, a monthly most */
export const mandateOn = (m: Mandate | null): m is Mandate => !!m && !m.revokedAt && m.monthMaxCents > 0;

/** SQL: the payer ?u's mandate is on for card ?pm (the top-up's claim reads it in its own statement) */
export const MANDATE_ON_SQL = (u: string, pm: string) => `EXISTS (SELECT 1 FROM agent_mandate m WHERE m.user_id = ${u} AND m.revoked_at IS NULL AND m.month_max_cents > 0 AND m.payment_method_id = ${pm})`;
/** SQL: its monthly most (0 when off) */
export const MANDATE_MAX_SQL = (u: string) => `COALESCE((SELECT m.month_max_cents FROM agent_mandate m WHERE m.user_id = ${u} AND m.revoked_at IS NULL), 0)`;

/** Give (or change) the mandate: the text as shown, the card it covers.
 *  Only for an account that still exists (a webhook after a deletion
 *  writes nothing), and only when nothing newer is on record (a Checkout's webhook that comes
 *  after a turn-off, or again, changes nothing). True when written. */
export async function grantMandate(
  db: D1Database,
  g: { userId: string; cents: number; text: string; page: MandatePage; at: number; customer: string; paymentMethod: string; card?: string | null }
): Promise<boolean> {
  if (!Number.isInteger(g.cents) || g.cents <= 0 || g.cents > MANDATE.maxCents || !g.customer || !g.paymentMethod) return false;
  const at = new Date(g.at).toISOString();
  const r = await db
    .prepare(
      `INSERT INTO agent_mandate (user_id, month_max_cents, consent_text, consent_version, consent_page, stripe_customer_id, payment_method_id, card_label, consented_at, revoked_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, ?9 WHERE EXISTS (SELECT 1 FROM "user" WHERE id = ?1)
       ON CONFLICT(user_id) DO UPDATE SET month_max_cents = excluded.month_max_cents, consent_text = excluded.consent_text, consent_version = excluded.consent_version,
         consent_page = excluded.consent_page, stripe_customer_id = excluded.stripe_customer_id, payment_method_id = excluded.payment_method_id, card_label = excluded.card_label,
         consented_at = excluded.consented_at, revoked_at = NULL, updated_at = excluded.updated_at
       WHERE agent_mandate.updated_at < excluded.updated_at`
    )
    .bind(g.userId, g.cents, g.text, MANDATE.version, g.page, g.customer, g.paymentMethod, g.card ? g.card.slice(0, 40) : null, at)
    .run();
  return Number(r.meta?.changes) > 0;
}

/** Turn it off, at once: the record stays */
export async function revokeMandate(db: D1Database, userId: string, now = Date.now()): Promise<boolean> {
  const at = new Date(now).toISOString();
  const r = await db.prepare(`UPDATE agent_mandate SET revoked_at = ?1, updated_at = ?1 WHERE user_id = ?2 AND revoked_at IS NULL`).bind(at, userId).run();
  return Number(r.meta?.changes) > 0;
}

/** After a Checkout that saved a card: the mandate its box asked for, on
 *  that card. Never throws (the payment is credited all the same). */
export async function mandateFromCheckout(db: D1Database, userId: string, metadata: Record<string, unknown> | null | undefined, card: { customer: string | null; paymentMethod: string; label?: string | null }): Promise<boolean> {
  const ask = askOf(metadata);
  if (!ask || !card.customer) return false;
  try {
    return await grantMandate(db, { userId, cents: ask.cents, text: ask.text, page: ask.page, at: ask.at, customer: card.customer, paymentMethod: card.paymentMethod, card: card.label ?? null });
  } catch (e) {
    console.error("agents buying: mandate not stored", userId, String((e as Error)?.message || e).slice(0, 160));
    return false;
  }
}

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
