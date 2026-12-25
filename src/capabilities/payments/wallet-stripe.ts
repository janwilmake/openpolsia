// The usage wallet and Stripe (wallet.ts is the ledger): top-ups through
// Stripe Checkout in payment mode on OpenPolsia's own Stripe account (not
// Connect), auto-recharge with the card a
// top-up saved, and the webhook events that credit or debit the wallet.
//
// - topUpSession: the founder's Stripe customer (created if needed), one
//   line "<brand> usage credit", $10 to $1,000, an invoice after payment.
//   saveCard: setup_future_usage off_session, for auto-recharge.
// - VAT (Jan, 6 Dec 2026, behind STRIPE_TAX: stripe-tax.ts checkoutTaxParams):
//   taxed at top-up, on top of the credit (the credit is only for our own
//   SaaS, one kind of supply; Firmkit company files: research/company-credits.md had "no VAT at
//   top-up, VAT when spent", but nothing taxed the spending). A top-up's
//   Checkout adds it (automatic_tax); a charge of the saved card goes by a
//   Stripe invoice (invoice-charge.ts). So every payment has an invoice, and
//   Stripe records the VAT and lowers it on refunds. The credit is
//   credit_cents, never the tax; a refund debits its share of the credit.
// - Credit only from the verified webhook (stripe.ts handleWebhook passes
//   the event here first): checkout.session.completed and
//   checkout.session.async_payment_succeeded of a top-up's session, and
//   payment_intent.succeeded of a top-up or recharge. The PaymentIntent is
//   read back from Stripe (status, amount, currency), and credited once per
//   PaymentIntent (wallet_ledger ref pi:<id>), whichever event comes first.
// - charge.refunded, charge.dispute.created and charge.dispute.closed (won)
//   of a wallet payment debit (or credit back) the wallet; it may go below
//   zero, which stops wallet spending until a top-up.
// - Auto-recharge (off by default): when a company's draw leaves the
//   available credit below the threshold, one off-session PaymentIntent for
//   the set amount, at most one in flight (claimed in D1 first), at most the
//   monthly maximum of recharges. A failed charge turns auto-recharge off
//   and emails the owner once.
// - After every change to a balance, the owner's companies hear of it
//   (CompanyDO.appWalletChanged): apps stopped for an empty wallet run again.
import { payerFailed, paysNow, paysFor } from "./payer";
import { LIFECYCLE, cardName, pricingV3BillingOn, shownCard } from "../../platform/pricing";
import { late } from "../../late";
import { alertOwner } from "../../platform/owner-alert";
import { checkoutTaxParams, notCharged, stripeTaxOn, SAAS_TAX_CODE } from "./stripe-tax";
import { reserveDailyCap } from "../../platform/caps";
import { sendPlatformEmail } from "../email/mail";
import { brandOf, type Brand } from "../../platform/brand";
import { monthOf } from "../../platform/usage";
import {
  WALLET,
  creditDisputeWon,
  creditPayment,
  debitDispute,
  debitRefund,
  money,
  usdOf,
  walletNumbers,
  walletSettings
} from "./wallet";
import { expiryRule } from "./credit-lots";
import { mandateFromCheckout, mandateMetadata, type MandateAsk } from "./agent-mandate";
import { chargeWhenBonusUsed, grantCardBonus, handleMonthlyEvent, monthlyOnCard } from "./monthly-topup";
import { CARD_KIND, companyCardRow, saveOwnCard } from "./company-card";
import { companyStripe } from "./company-stripe";
import { escapeHtml, type Env } from "../../platform/types";
import { companyDo } from "../../platform/company-region";

/** metadata.op_kind of a top-up (Checkout Session and its PaymentIntent)
 *  and of a recharge (PaymentIntent): the Stripe account is shared with
 *  other products, so only these are the wallet's. */
export const TOPUP_KIND = "wallet_topup";
export const RECHARGE_KIND = "wallet_recharge";

type WalletEnv = Pick<Env, "DB" | "STRIPE_SECRET_KEY" | "RESEND_API_KEY" | "COMPANY_DO" | "STRIPE_TAX"> & Partial<Pick<Env, "PRICING_V3_BILLING_FROM" | "TEAM_PAYER">>;

/** What a PaymentIntent tells the wallet. */
export interface WalletPayment {
  id: string;
  status: string;
  amount_received: number;
  currency: string;
  metadata: Record<string, string>;
  customer: string | null;
  setup_future_usage: string | null;
  payment_method: { id: string; type?: string; card?: { brand?: string; last4?: string; fingerprint?: string } } | string | null;
}

/** A top-up's Checkout Session; with STRIPE_TAX on, VAT on top of the
 *  credit (an exclusive price with the SaaS tax code, stripe-tax.ts
 *  checkoutTaxParams). Pure. */
export function topUpSessionParams(env: Pick<Env, "STRIPE_TAX"> & Partial<Pick<Env, "PRICING_V3_BILLING_FROM">>, o: TopUpAsk) {
  // (the box "Agents buying", ticked: stored with the card it saves, settlePayment)
  const metadata = { op_kind: TOPUP_KIND, user_id: o.userId, credit_cents: String(o.cents), ...(o.saveCard ? mandateMetadata(o.mandate) : {}) };
  const tax = stripeTaxOn(env);
  return {
    mode: "payment" as const,
    customer: o.customer,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: o.cents,
          product_data: { name: `${o.brand.name} usage credit`, ...(tax ? { tax_code: SAAS_TAX_CODE } : {}) },
          ...(tax ? { tax_behavior: "exclusive" as const } : {})
        }
      }
    ],
    payment_intent_data: { metadata, description: `${o.brand.name} usage credit`, ...(o.saveCard ? { setup_future_usage: "off_session" as const } : {}) },
    metadata,
    invoice_creation: { enabled: true, invoice_data: { description: `Prepaid usage credit for ${o.brand.name}'s services`, metadata } },
    custom_text: { submit: { message: CREDIT_TERMS(o.brand) } },
    ...checkoutTaxParams(env),
    success_url: `${o.returnUrl}?wallet=topped-up`,
    cancel_url: `${o.returnUrl}?wallet=cancelled`
  };
}

/** A charge of the saved card, without VAT (with it: invoice-charge.ts). Pure. */
export function rechargeParams(o: Recharge) {
  return {
    amount: o.cents,
    currency: "usd",
    customer: o.customer,
    payment_method: o.paymentMethod,
    off_session: true,
    confirm: true,
    description: `${o.brand.name} usage credit${o.topUp ? "" : " (auto-recharge)"}`,
    metadata: { op_kind: o.topUp ? TOPUP_KIND : RECHARGE_KIND, user_id: o.userId, credit_cents: String(o.cents), claim: o.key }
  };
}

interface Recharge {
  customer: string;
  paymentMethod: string;
  cents: number;
  userId: string;
  key: string;
  brand: Brand;
  topUp?: boolean;
  /** No invoice, though STRIPE_TAX is on (rechargeNow) */
  noVat?: boolean;
}

/** A top-up's Checkout; mandate: the box "Agents buying" ticked on our page (agent-mandate.ts) */
type TopUpAsk = { customer: string; cents: number; userId: string; saveCard: boolean; returnUrl: string; brand: Brand; mandate?: MandateAsk | null };

/** Stripe for the wallet, replaced in the checks (no network there). */
export const walletStripe = {
  customer: async (env: Env, userId: string, email: string) => (await late()).createOrGetCustomer(env, userId, email),
  /** A Checkout Session for a top-up: its URL. */
  async topUpSession(env: WalletEnv, o: TopUpAsk): Promise<string> {
    const stripe = (await late()).getStripe(env as Env);
    const session = await stripe.checkout.sessions.create(topUpSessionParams(env, o));
    return session.url!;
  },
  /** Close an open Checkout page, so it can't be paid any more. Not open
   *  (paid, or closed before): Stripe's error. */
  async closeSession(env: WalletEnv, id: string): Promise<boolean> {
    const stripe = (await late()).getStripe(env as Env);
    return (await stripe.checkout.sessions.expire(id)).status === "expired";
  },
  /** The customer's top-up pages of the last hour that are open, or were
   *  paid (payment: its PaymentIntent). */
  async recentTopUps(env: WalletEnv, customer: string): Promise<{ id: string; open: boolean; cents: number; payment: string | null }[]> {
    const stripe = (await late()).getStripe(env as Env);
    const list = await stripe.checkout.sessions.list({ customer, created: { gte: Math.floor(Date.now() / 1000) - 3600 }, limit: 100 });
    return list.data
      .filter((s) => s.metadata?.op_kind === TOPUP_KIND && s.status !== "expired")
      .map((s) => ({ id: s.id, open: s.status === "open", cents: Number(s.metadata?.credit_cents) || 0, payment: typeof s.payment_intent === "string" ? s.payment_intent : (s.payment_intent?.id ?? null) }));
  },
  /** An off-session charge of the saved card (auto-recharge, a top-up by a
   *  yes in the chat); with STRIPE_TAX on by an invoice, VAT on top. */
  async recharge(env: WalletEnv, o: Recharge): Promise<WalletPayment> {
    const stripe = (await late()).getStripe(env as Env);
    const p = rechargeParams(o);
    const pi =
      stripeTaxOn(env) && !o.noVat
        ? await (await late()).invoiceCharge(stripe, { customer: o.customer, paymentMethod: o.paymentMethod, cents: o.cents, description: p.description, metadata: p.metadata, key: o.key, taxCode: SAAS_TAX_CODE, retries: !o.topUp })
        : await stripe.paymentIntents.create(p, { idempotencyKey: o.key });
    return pi as unknown as WalletPayment;
  },
  /** A saved payment method's name (cardName), or null. */
  async cardLabel(env: Pick<Env, "STRIPE_SECRET_KEY">, paymentMethod: string): Promise<string | null> {
    return cardName(await (await late()).getStripe(env as Env).paymentMethods.retrieve(paymentMethod));
  },
  /** A PaymentIntent as Stripe has it now, with its payment method. */
  async payment(env: WalletEnv, id: string): Promise<WalletPayment> {
    const stripe = (await late()).getStripe(env as Env);
    return (await stripe.paymentIntents.retrieve(id, { expand: ["payment_method"] })) as unknown as WalletPayment;
  },
  /** The PaymentIntent of a charge (a refund's or dispute's event that
   *  doesn't name it: the webhook endpoint's older API version), or null. */
  async paymentOfCharge(env: WalletEnv, charge: string): Promise<string | null> {
    const stripe = (await late()).getStripe(env as Env);
    const c = await stripe.charges.retrieve(charge);
    return typeof c.payment_intent === "string" ? c.payment_intent : (c.payment_intent?.id ?? null);
  }
};

/** The PaymentIntent an event's charge or dispute belongs to: named on it,
 *  else read from its charge at Stripe (only when the ledger has wallet
 *  payments at all, so other products' refunds cost no call; a Stripe error
 *  throws). */
export async function paymentOf(env: WalletEnv, o: any, chargeId: unknown): Promise<string | null> {
  const named = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
  if (named) return named;
  if (typeof chargeId !== "string" || !chargeId.startsWith("ch_") || !env.STRIPE_SECRET_KEY) return null;
  const any = await env.DB.prepare(`SELECT 1 FROM wallet_ledger WHERE kind IN ('topup', 'recharge', 'monthly') LIMIT 1`).first();
  if (!any) return null;
  // A Stripe error is thrown on: the webhook answers 500 and Stripe sends
  // the event again, so a refund or dispute is never skipped for it
  return walletStripe.paymentOfCharge(env, chargeId);
}

/** The terms of credit, on the Checkout page and in topUpLink's answer. */
export const CREDIT_TERMS = (brand: Brand) =>
  `Usage credit for ${brand.name}'s own services. Not transferable, no cash-out; unused credit you paid for is refunded when you close your account; valid ${WALLET.validMonths} months (credit added before 1 February 2027: until 1 February 2028).`;

// ---------- Emails and the companies ----------

async function owner(db: D1Database, userId: string): Promise<{ email: string; brand: Brand } | null> {
  const u = await db.prepare(`SELECT email, brand FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null; brand: string | null }>();
  return u?.email ? { email: u.email, brand: brandOf(u.brand) } : null;
}

export async function emailOwner(env: Pick<Env, "DB"> & Partial<Pick<Env, "RESEND_API_KEY">>, userId: string, subject: string, lines: string[], key: string): Promise<void> {
  const to = await owner(env.DB, userId);
  if (!to || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "usage_email"))) return;
  await sendPlatformEmail(env.RESEND_API_KEY, { to: to.email, subject, text: ["Hi,", "", ...lines, "", "OpenPolsia"].join("\n"), brand: to.brand }, key);
}

/** Tell every company of the user that the wallet changed: a stop for an
 *  empty wallet or a lower cap is decided again (CompanyDO.appWalletChanged). */
export async function notifyCompanies(env: Pick<Env, "DB" | "COMPANY_DO">, userId: string, only?: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ?`).bind(userId).all<{ id: string }>();
  // (and the ones in others' names that they pay for: payer.ts)
  const others = await paysFor(env, userId).catch(() => []);
  await Promise.all(
    [...(results ?? []), ...others]
      .filter((c) => !only || c.id === only)
      .map(async (c) => {
        try {
          const stub = companyDo(env, c.id) as unknown as { appWalletChanged(): Promise<unknown> };
          await stub.appWalletChanged();
        } catch (e) {
          console.error("wallet: company not told", String(e).slice(0, 200));
        }
      })
  );
}

/**
 * After a company drew from the wallet (or found it empty): with
 * auto-recharge on and the available credit below its threshold, recharge;
 * when that didn't charge (off, a failed card, the monthly maximum, a
 * Stripe error), the wallet-low email (once a month, and only for a wallet
 * that ever had credit).
 */
export async function walletCheck(env: WalletEnv, userId: string, now = Date.now()): Promise<void> {
  const [nums, s] = await Promise.all([walletNumbers(env.DB, userId), walletSettings(env.DB, userId)]);
  if (!s.exists) return;
  // The card-save bonus used up while the monthly top-up waits for its
  // first charge: that charge now, instead of a recharge (monthly-topup.ts)
  if (await chargeWhenBonusUsed(env, userId, nums.available, now).catch(() => false)) return;
  if (s.autoOn && nums.available < s.belowCents * 10_000) {
    const r = await rechargeNow(env, userId, now);
    if (r === "charged" || r === "pending") return;
  }
  const after = (await walletNumbers(env.DB, userId)).available;
  if (after >= WALLET.lowAlert * 1_000_000) return;
  const month = monthOf(now);
  const claimed = await env.DB.prepare(`UPDATE wallet SET low_alert_month = ?1 WHERE user_id = ?2 AND (low_alert_month IS NULL OR low_alert_month != ?1) RETURNING user_id`)
    .bind(month, userId)
    .first();
  if (!claimed) return;
  const left = Math.max(0, usdOf(after));
  await emailOwner(
    env,
    userId,
    `Your usage wallet is low: ${money(left)} left`,
    [
      `Your OpenPolsia wallet has ${money(left)} available. It pays what your apps use above the included amount.`,
      "When it is empty, apps that need it pause (visitors see a \"paused for this month\" page) until you add credit or the month ends. Your websites' pages and files stay online.",
      "In Claude, ask OpenPolsia for a top-up link (walletSettings topUp), or to turn on auto-recharge (walletSettings autoRecharge)."
    ],
    `wallet-low-${userId}-${month}`
  );
}

/** The account's main card: the wallet's, with its Stripe customer. A name
 *  we don't have is read from Stripe, then kept. Null: none saved. */
export async function walletCard(env: Pick<Env, "DB" | "STRIPE_SECRET_KEY">, userId: string): Promise<{ customer: string; paymentMethod: string; label: string | null } | null> {
  const w = await env.DB.prepare(
    `SELECT w.payment_method_id AS pm, w.card_label AS label, b.stripe_customer_id AS customer FROM wallet w JOIN user_billing b ON b.user_id = w.user_id WHERE w.user_id = ? AND w.payment_method_id IS NOT NULL AND b.stripe_customer_id IS NOT NULL`
  )
    .bind(userId)
    .first<{ pm: string; label: string | null; customer: string }>();
  if (!w) return null;
  let label = shownCard(w.label);
  if (!label && env.STRIPE_SECRET_KEY) {
    label = await walletStripe.cardLabel(env, w.pm).catch((e) => (console.error("wallet: card not read", String((e as Error)?.message || e).slice(0, 160)), null));
    if (label) await env.DB.prepare(`UPDATE wallet SET card_label = ? WHERE user_id = ? AND payment_method_id = ?`).bind(label, userId, w.pm).run();
  }
  return { customer: w.customer, paymentMethod: w.pm, label };
}

/** The main card changed, for the wallet, auto-recharge and the monthly
 *  top-up at once. Agents buying covered the old card: the payer allows it
 *  again (agent-mandate.ts covers). Only an account that has one: the first
 *  comes with a first payment. */
export async function setMainCard(env: WalletEnv, userId: string, card: { id: string; label: string | null }): Promise<boolean> {
  const r = await env.DB.prepare(`UPDATE wallet SET payment_method_id = ?, card_label = ?, updated_at = ? WHERE user_id = ? AND payment_method_id IS NOT NULL`).bind(card.id, card.label, new Date().toISOString(), userId).run();
  if (!r.meta?.changes) return false;
  await monthlyOnCard(env, userId, card.id);
  await notifyCompanies(env, userId).catch(() => undefined);
  return true;
}

/** A card given on /billing's Stripe page (the webhook; read back from
 *  Stripe): the company's own, or the main one. Once. */
export async function settleCard(env: Env, setupIntent: string): Promise<void> {
  const s = await companyStripe.setup(env, setupIntent);
  const { user_id: userId, company_id: companyId, op_kind, done } = s.metadata;
  if (s.status !== "succeeded" || !s.card || !s.customer || op_kind !== CARD_KIND || !userId || done) return;
  if (companyId) {
    if ((await companyCardRow(env.DB, companyId, userId))?.stripe_customer_id !== s.customer) return console.error("card given for a company that changed hands", companyId);
    await saveOwnCard(env.DB, { companyId, userId, customer: s.customer, paymentMethod: s.card.id, label: s.card.label });
  } else {
    if (!(await env.DB.prepare(`SELECT 1 AS x FROM user_billing WHERE user_id = ? AND stripe_customer_id = ?`).bind(userId, s.customer).first())) return;
    await setMainCard(env, userId, s.card);
  }
  await companyStripe.setupDone(env, s).catch((e) => console.error("card given, not marked at Stripe", String((e as Error)?.message || e).slice(0, 160)));
}

/** A top-up's page. Its card becomes the main one only for an account
 *  without one: else it pays this once (Change card on /billing). */
export async function topUpPage(env: WalletEnv, o: TopUpAsk): Promise<string> {
  const saveCard = o.saveCard && !(await walletSettings(env.DB, o.userId)).paymentMethod;
  return walletStripe.topUpSession(env, { ...o, saveCard, mandate: saveCard ? o.mandate : null });
}

// ---------- Auto-recharge ----------

/** After a Stripe error that isn't the card's: the next try waits this long. */
export const RECHARGE_BACKOFF_MS = 15 * 60_000;

/** Whether a Stripe error means the saved card can't be charged (declined,
 *  needs authentication, detached or gone): auto-recharge goes off. */
export function cardUnusable(err: { type?: string; code?: string; param?: string }): boolean {
  if (err?.type === "StripeCardError") return true;
  if (["authentication_required", "card_declined", "expired_card", "payment_method_unactivated", "payment_method_not_available", "payment_intent_payment_attempt_failed", "invoice_payment_intent_requires_action"].includes(String(err?.code))) return true;
  // The payment method itself is missing, detached or of another customer
  return err?.type === "StripeInvalidRequestError" && (err.param === "payment_method" || /^resource_missing$|^payment_method_/.test(String(err.code)));
}

/** Whether Stripe surely refused a charge call: it answered 4xx. Not when
 *  the same idempotency key was there before (409, or with other settings),
 *  or for too many calls (429): Stripe's library tries again by itself, and
 *  an earlier try may have charged. */
export const surelyRefused = (err: { type?: string; statusCode?: number } | null | undefined): boolean => {
  const s = Number(err?.statusCode);
  return s >= 400 && s < 500 && s !== 409 && s !== 429 && err?.type !== "StripeIdempotencyError";
};

/**
 * One recharge, if one may run now: auto-recharge on with a saved card, the
 * available credit below the threshold, nothing in flight (or stuck a day,
 * or a Stripe error's backoff over), and this month's recharges plus this
 * one within the monthly maximum. The claim is one conditional statement,
 * so two companies drawing at once start one recharge. A claim that got no
 * answer from Stripe keeps its id, and the next try sends the same
 * idempotency key: a charge whose answer was lost is never made twice.
 */
export async function rechargeNow(env: WalletEnv, userId: string, now = Date.now(), o: { needCents?: number } = {}): Promise<"charged" | "pending" | "failed" | "skipped"> {
  const db = env.DB;
  // A purchase (agent-spend.ts, pricing v3) that needs more than is
  // available: recharge when below what it needs too, and at least the
  // shortfall (never less than the set amount); the monthly maximum holds
  const need = Math.max(0, Math.round(o.needCents ?? 0));
  const shortfall = need ? Math.max(0, need * 10_000 - (await walletNumbers(db, userId)).available) : 0;
  const atLeast = Math.ceil(shortfall / 10_000);
  const fresh = `rc_${crypto.randomUUID()}`;
  const iso = new Date(now).toISOString();
  const monthFrom = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)).toISOString();
  const row = await db
    .prepare(
      `UPDATE wallet SET recharge_inflight = CASE WHEN recharge_inflight LIKE 'rc!_%' ESCAPE '!' THEN recharge_inflight ELSE ?2 END, recharge_inflight_at = ?3, updated_at = ?3
        WHERE user_id = ?1 AND auto_on = 1 AND payment_method_id IS NOT NULL${pricingV3BillingOn(env) ? " AND recharge_failed_at IS NULL" : ""}
          AND (recharge_inflight IS NULL OR recharge_inflight_at < ?4)
          AND (SELECT COALESCE(SUM(amount_micros), 0) FROM wallet_ledger WHERE user_id = ?1 AND kind = 'recharge' AND created_at >= ?5) + MAX(auto_amount_cents, ?7) * 10000 <= auto_month_max_cents * 10000
          AND (SELECT COALESCE(SUM(amount_micros), 0) FROM wallet_ledger WHERE user_id = ?1)
            - (SELECT COALESCE(SUM(MAX(held_micros - booked_micros, 0)), 0) FROM wallet_month WHERE user_id = ?1 AND closed = 0) < MAX(auto_below_cents * 10000, ?6)
        RETURNING MAX(auto_amount_cents, ?7) AS cents, payment_method_id AS pm, recharge_inflight AS claim`
    )
    .bind(userId, fresh, iso, new Date(now - WALLET.inflightStaleMs).toISOString(), monthFrom, need * 10_000, atLeast)
    .first<{ cents: number; pm: string; claim: string }>();
  if (!row) return "skipped";
  const claim = row.claim;
  const billing = await db.prepare(`SELECT stripe_customer_id FROM user_billing WHERE user_id = ?`).bind(userId).first<{ stripe_customer_id: string | null }>();
  const to = await owner(db, userId);
  if (!billing?.stripe_customer_id || !env.STRIPE_SECRET_KEY) {
    await rechargeFailed(env, userId, claim, "no Stripe customer");
    return "failed";
  }
  let pi: WalletPayment;
  try {
    const o = { customer: billing.stripe_customer_id, paymentMethod: row.pm, cents: Number(row.cents), userId, key: claim, brand: to?.brand || brandOf(null) };
    pi = await walletStripe.recharge(env, o).catch(async (e) => {
      if (!notCharged(e) || cardUnusable(e)) throw e;
      // The invoice couldn't be made (no address to work out the VAT by, a
      // balance on the Stripe customer, Stripe Tax off): we hear of it, and
      // when Stripe surely refused it the founder's wallet is still filled,
      // without VAT. Anything unclear is tried again with the same key
      const sure = surelyRefused(e);
      const told = (kind: string, subject: string, what: string) => alertOwner(env, kind, subject, `<p>User ${escapeHtml(userId)}: ${escapeHtml(String((e as Error)?.message || e).slice(0, 300))}. ${what}</p>`, 86400_000);
      if (!sure) {
        await told(`recharge_no_invoice:${userId}`, "A recharge waits for its VAT invoice", "It is tried again every 15 minutes.");
        throw e;
      }
      const done = await walletStripe.recharge(env, { ...o, noVat: true });
      await told(`recharge_no_vat:${claim}`, "A recharge without a VAT invoice", "Charged without VAT and without an invoice: fix it at Stripe and make the invoice by hand.");
      return done;
    });
  } catch (e) {
    const err = e as { type?: string; code?: string; param?: string; message?: string };
    // The card can't be charged (declined, needs authentication, detached
    // or gone): off, and the owner hears of it once
    if (cardUnusable(err)) {
      await rechargeFailed(env, userId, claim, err.code || "declined");
      return "failed";
    }
    console.error("wallet: recharge not sent", String(err?.message || e).slice(0, 200));
    // The same key was used with other settings (the amount changed): a new
    // claim next time. Otherwise (Stripe unreachable, its answer lost) the
    // claim is kept, so the next try after the backoff sends the same key
    const next = err?.type === "StripeIdempotencyError" ? null : claim;
    await db
      .prepare(`UPDATE wallet SET recharge_inflight = ?, recharge_inflight_at = ? WHERE user_id = ? AND recharge_inflight = ?`)
      .bind(next, new Date(now - WALLET.inflightStaleMs + RECHARGE_BACKOFF_MS).toISOString(), userId, claim)
      .run();
    return "skipped";
  }
  if (pi.status === "succeeded") {
    await settlePayment(env, pi.id, pi);
    return "charged";
  }
  if (pi.status === "processing") {
    // The webhook ends it (payment_intent.succeeded or payment_failed)
    await db.prepare(`UPDATE wallet SET recharge_inflight = ? WHERE user_id = ? AND recharge_inflight = ?`).bind(pi.id, userId, claim).run();
    return "pending";
  }
  await rechargeFailed(env, userId, claim, pi.status);
  return "failed";
}

/** A top-up on the saved card, by the founder's yes in the chat
 *  (confirm-in-chat.ts): the recharge's own charge (VAT too), booked as a
 *  top-up. key: one per yes. "page": the card or its VAT needs the founder
 *  on Stripe's page; nothing was charged. "refused": Stripe said no, nothing
 *  was charged. "pending": Stripe settles it (the webhook books it). */
export async function topUpOnCard(env: WalletEnv, userId: string, cents: number, key: string): Promise<"charged" | "pending" | "page" | "refused"> {
  const w = await env.DB.prepare(`SELECT w.payment_method_id AS pm, b.stripe_customer_id AS customer FROM wallet w JOIN user_billing b ON b.user_id = w.user_id WHERE w.user_id = ?`).bind(userId).first<{ pm: string | null; customer: string | null }>();
  if (!w?.pm || !w.customer || !env.STRIPE_SECRET_KEY) return "page";
  const to = await owner(env.DB, userId);
  let pi: WalletPayment;
  try {
    pi = await walletStripe.recharge(env, { customer: w.customer, paymentMethod: w.pm, cents, key, userId, brand: to?.brand || brandOf(null), topUp: true });
  } catch (e) {
    // (no address for the VAT, or Stripe's tax is down: its page asks for one)
    if (cardUnusable(e as { type?: string }) || notCharged(e)) return "page";
    console.error("wallet: top-up on the card failed", String((e as Error)?.message || e).slice(0, 200));
    return surelyRefused(e as { statusCode?: number }) ? "refused" : "pending";
  }
  if (pi.status === "succeeded") {
    // (failed: the webhook books it)
    await settlePayment(env, pi.id, pi).catch((e) => console.error("wallet: top-up paid, left to the webhook", String(e).slice(0, 160)));
    return "charged";
  }
  return pi.status === "processing" ? "pending" : "page";
}

/** A recharge failed: auto-recharge off, nothing in flight, and one email
 *  (only when this turned it off). */
export async function rechargeFailed(env: WalletEnv, userId: string, ref: string, reason: string, paymentIntent?: string): Promise<void> {
  // What they pay for in others' names goes back to its owners (payer.ts)
  // Not for one that isn't the recharge now in flight (Stripe said it late):
  // they accepted since, with a card that was checked then, so it stays on
  const current = await env.DB.prepare(`SELECT 1 AS x FROM wallet WHERE user_id = ? AND recharge_inflight IN (?, ?)`).bind(userId, ref, paymentIntent ?? ref).first();
  if (!current && (await paysNow(env, userId).catch(() => false))) return;
  await payerFailed(env, userId).catch((e) => console.error("payer: not ended after a failed recharge", String(e).slice(0, 160)));
  // Pricing v3 (billing-cycle.ts): auto-recharge stays on; the 7 days of
  // grace start, the card isn't tried again until paid, and the founder
  // hears at once (then daily, billing-cycle.ts billingNotices)
  if (pricingV3BillingOn(env)) {
    const first = await env.DB.prepare(`UPDATE wallet SET recharge_failed_at = ?, updated_at = ? WHERE user_id = ? AND recharge_failed_at IS NULL RETURNING auto_amount_cents AS cents`)
      .bind(new Date().toISOString(), new Date().toISOString(), userId)
      .first<{ cents: number }>();
    await env.DB.prepare(`UPDATE wallet SET recharge_inflight = NULL WHERE user_id = ? AND recharge_inflight IN (?, ?)`).bind(userId, ref, paymentIntent ?? ref).run();
    if (!first) return;
    await emailOwner(env, userId, "Your card was declined: please pay", failedLines(Number(first.cents), reason), `wallet-recharge-failed-${ref}`);
    return;
  }
  const off = await env.DB.prepare(`UPDATE wallet SET auto_on = 0, updated_at = ? WHERE user_id = ? AND auto_on = 1 RETURNING auto_amount_cents AS cents`)
    .bind(new Date().toISOString(), userId)
    .first<{ cents: number }>();
  await env.DB.prepare(`UPDATE wallet SET recharge_inflight = NULL WHERE user_id = ? AND recharge_inflight IN (?, ?)`).bind(userId, ref, paymentIntent ?? ref).run();
  if (!off) return;
  await emailOwner(
    env,
    userId,
    "Auto-recharge failed: it is off now",
    [
      `We couldn't charge your saved card ${money(Number(off.cents) / 100)} for your usage wallet (${String(reason).slice(0, 60)}). Auto-recharge is off now, so it won't try again.`,
      "Apps that need the wallet pause when it is empty. In Claude, ask OpenPolsia for a top-up link (walletSettings topUp); turn auto-recharge on again with walletSettings autoRecharge."
    ],
    `wallet-recharge-failed-${ref}`
  );
}

/** The failed-recharge email (pricing v3): what happens, plainly. */
export function failedLines(cents: number, reason: string): string[] {
  return [
    `We couldn't charge your saved card ${money(cents / 100)} for your usage wallet (${String(reason).slice(0, 60)}).`,
    `Everything keeps running for ${LIFECYCLE.graceDays} days; ads stop now. Pay on your billing page (${BILLING_HINT}): a top-up there, and all goes on as before. If the card is the problem, change it there too (Cards and billing details).`,
    `After ${LIFECYCLE.graceDays} days, AI, outgoing calls and texts and bulk email pause until it is paid. Your website, sign-ups, incoming email and calls and your customers' payments keep running. Nothing is deleted.`
  ];
}
const BILLING_HINT = "/billing, signed in";

// ---------- Payments from the webhook ----------

/** A wallet payment that succeeded: read back from Stripe (or as the
 *  recharge just answered), credited once, its card saved when the
 *  top-up asked for that, the companies told. */
export async function settlePayment(env: WalletEnv, paymentIntent: string, known?: WalletPayment): Promise<boolean> {
  const pi = known ?? (await walletStripe.payment(env, paymentIntent));
  const kind = pi.metadata?.op_kind === TOPUP_KIND ? "topup" : pi.metadata?.op_kind === RECHARGE_KIND ? "recharge" : null;
  const userId = pi.metadata?.user_id;
  if (!kind || !userId || pi.status !== "succeeded" || pi.currency !== "usd") return false;
  // The credit asked for, never more than Stripe received
  const asked = Number(pi.metadata.credit_cents);
  const cents = Math.min(Number.isInteger(asked) && asked > 0 ? asked : pi.amount_received, pi.amount_received);
  const credited = await creditPayment(env.DB, { userId, kind, cents, paymentIntent: pi.id, note: kind === "recharge" ? "auto-recharge" : "top-up" });
  // Pricing v3: paid, so the grace after a failed recharge ends here and everything resumes (billing-cycle.ts)
  if (pricingV3BillingOn(env)) await env.DB.prepare(`UPDATE wallet SET recharge_failed_at = NULL, updated_at = ? WHERE user_id = ? AND recharge_failed_at IS NOT NULL`).bind(new Date().toISOString(), userId).run();
  const pm = pi.payment_method;
  let bonus = false;
  if (kind === "topup" && pi.setup_future_usage === "off_session" && pm) {
    const id = typeof pm === "string" ? pm : pm.id;
    const card = cardName(pm);
    const before = await env.DB.prepare(`SELECT payment_method_id FROM wallet WHERE user_id = ?`).bind(userId).first<{ payment_method_id: string | null }>();
    // The main card only when there was none (or it is that one)
    const main = !before?.payment_method_id || before.payment_method_id === id;
    if (main) await env.DB.prepare(`UPDATE wallet SET payment_method_id = ?, card_label = ?, updated_at = ? WHERE user_id = ?`).bind(id, card, new Date().toISOString(), userId).run();
    // The account's first card: the card-save bonus (once per account and card, monthly-topup.ts)
    if (!before?.payment_method_id) bonus = await grantCardBonus(env, userId, typeof pm === "object" ? (pm.card?.fingerprint ?? null) : null);
    // Agents buying, when its box was ticked: on this card (agent-mandate.ts)
    if (main) await mandateFromCheckout(env.DB, userId, pi.metadata, { customer: typeof pi.customer === "string" ? pi.customer : null, paymentMethod: id, label: card });
  }
  // Only this recharge's own claim (its claim id, or its PaymentIntent once processing)
  if (kind === "recharge") {
    await env.DB.prepare(`UPDATE wallet SET recharge_inflight = NULL WHERE user_id = ? AND recharge_inflight IN (?, ?)`).bind(userId, pi.id, String(pi.metadata?.claim || pi.id)).run();
  }
  if (credited || bonus) await notifyCompanies(env, userId);
  return credited;
}

/**
 * The wallet's events of OpenPolsia's own Stripe webhook (stripe.ts runs
 * this after the domains'): true when the event was the wallet's (handled),
 * false when it is none of ours (ignored).
 */
export async function handleWalletEvent(env: WalletEnv, event: { type: string; data: { object: any } }): Promise<boolean> {
  // The monthly top-up's subscription and invoices (monthly-topup.ts)
  if (await handleMonthlyEvent(env, event)) return true;
  const o = event.data.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded": {
      // A card given on /billing, nothing paid (company-card.ts)
      if (o.mode === "setup" && o.metadata?.op_kind === CARD_KIND) {
        const si = typeof o.setup_intent === "string" ? o.setup_intent : o.setup_intent?.id;
        if (si && o.status === "complete") await settleCard(env as Env, si);
        return true;
      }
      if (o.mode !== "payment" || o.metadata?.op_kind !== TOPUP_KIND) return false;
      const pi = typeof o.payment_intent === "string" ? o.payment_intent : o.payment_intent?.id;
      // Not paid yet (a bank debit): async_payment_succeeded or
      // payment_intent.succeeded credits it
      if (pi && (o.payment_status === "paid" || event.type === "checkout.session.async_payment_succeeded")) await settlePayment(env, pi);
      return true;
    }
    case "payment_intent.succeeded": {
      if (o.metadata?.op_kind !== TOPUP_KIND && o.metadata?.op_kind !== RECHARGE_KIND) return false;
      await settlePayment(env, String(o.id));
      return true;
    }
    case "payment_intent.payment_failed": {
      if (o.metadata?.op_kind !== RECHARGE_KIND) return o.metadata?.op_kind === TOPUP_KIND;
      const userId = String(o.metadata?.user_id || "");
      if (userId) await rechargeFailed(env, userId, String(o.metadata?.claim || o.id), String(o.last_payment_error?.code || o.last_payment_error?.decline_code || "declined"), String(o.id));
      return true;
    }
    case "charge.refunded": {
      const pi = await paymentOf(env, o, o.id);
      if (!pi) return false;
      // paidCents: with VAT the payment is more than the credit; a refund debits its share of the credit
      const r = await debitRefund(env.DB, { paymentIntent: pi, charge: String(o.id), refundedCents: Number(o.amount_refunded) || 0, paidCents: Number(o.amount) || 0 });
      if (r) await notifyCompanies(env, r.userId);
      return !!r;
    }
    case "charge.dispute.created": {
      const pi = await paymentOf(env, o, typeof o.charge === "string" ? o.charge : o.charge?.id);
      if (!pi) return false;
      // A wallet payment: what was paid (with VAT it is more than the credit),
      // so a partial dispute debits its share of the credit
      const ours = await env.DB.prepare(`SELECT 1 AS x FROM wallet_ledger WHERE ref = ?`).bind(`pi:${pi}`).first();
      if (!ours) return false;
      // (only with VAT on: without it the payment is the credit; a failed read debits as before)
      const paid = stripeTaxOn(env) ? Number((await walletStripe.payment(env, pi).catch(() => null))?.amount_received) || 0 : 0;
      const r = await debitDispute(env.DB, { paymentIntent: pi, dispute: String(o.id), cents: Number(o.amount) || 0, paidCents: paid });
      if (r) await notifyCompanies(env, r.userId);
      return !!r;
    }
    case "charge.dispute.closed": {
      if (o.status !== "won" && o.status !== "warning_closed") return false;
      const r = await creditDisputeWon(env.DB, { dispute: String(o.id) });
      if (r) await notifyCompanies(env, r.userId);
      return !!r;
    }
  }
  return false;
}
