// Pricing v3 (Jan, 8 Dec 2026; Firmkit company files: research/pricing-v3.md): companies are free
// and unlimited, usage is paid from the usage wallet at cost + 10% above a
// small allowance per account, and a saved card with auto-recharge on
// ("auto-charge ready") is the abuse gate instead of the subscription.
// Live for everyone since 8 Dec (PRICING_V3_START): free unlimited
// companies, no slots, no trial or plan offers, own domain and more apps
// without a plan, the card gate instead of the subscription (apps that could
// run then are grandfathered: v3_grandfather), the agent's purchases within
// the founder's limits, the builder share, renewals from the wallet for
// domains without a card.
// PRICING_V3_BILLING_FROM (an ISO time, UTC; unset, empty or not a time:
// off; the combined notice's date, Jan approves it): what charges existing
// customers differently: usage at cost + 10%, the shared allowance for every
// account without a card, the billing lifecycle (grace and overdraft, the
// monthly limit's pauses, statements and notices), renewals from the wallet
// for every domain, /terms.
import type { Env } from "./types";

/** The free allowance per account and month (USD), shared by all the
 *  account's companies: what they may use before the wallet pays. Change
 *  it here only. */
export const FREE_ALLOWANCE_USD = 2;
/** The builder's part of our revenue from a company they handed over
 *  (basis points: 5000 = 50%), and for how long after the handover */
export const BUILDER_SHARE_BPS = 5000;
export const BUILDER_SHARE_MONTHS = 12;

/** When v3 went live (ms): builder shares count from here (builder-share.ts). */
export const PRICING_V3_START = Date.parse("2026-12-08T11:00:00Z");

/** When v3's billing part starts (ms), or Infinity: PRICING_V3_BILLING_FROM. */
export function pricingV3BillingStart(env: { PRICING_V3_BILLING_FROM?: string }): number {
  const raw = String(env?.PRICING_V3_BILLING_FROM || "").trim();
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : Infinity;
}

/** v3's billing part is on now (see the top of this file). */
export const pricingV3BillingOn = (env: { PRICING_V3_BILLING_FROM?: string } | null | undefined, nowMs = Date.now()): boolean =>
  !!env && pricingV3BillingStart(env) <= nowMs;

/** SQL: user ?u's saved card with auto-recharge on, or with a monthly top-up
 *  that charges (trialing, active, past_due; not paused: nothing charges then; monthly-topup.ts): the gate. */
export const AUTO_CHARGE_READY_SQL = (u: string) =>
  `EXISTS (SELECT 1 FROM wallet w WHERE w.user_id = ${u} AND w.payment_method_id IS NOT NULL AND (w.auto_on = 1 OR EXISTS (SELECT 1 FROM monthly_topup m WHERE m.user_id = w.user_id AND m.status IN ('trialing', 'active', 'past_due'))))`;
/** Days a paid thing stays paused after its owner lost the gate (or the
 *  wallet ran empty) before it is let go: phone numbers released
 *  (phone.ts), email on own domains removed (mail-domain.ts). */
export const GATE_GRACE_DAYS = 14;

/** The founder's card and auto-recharge: whether the agent may charge. */
export interface AutoCharge {
  ready: boolean;
  card: string | null;
  autoRecharge: boolean;
  /** A monthly top-up runs (monthly-topup.ts): with the card, the gate too */
  monthly: boolean;
}

/** A saved card's stored name as people read it ("visa 4242", stored before
 *  26 Dec 2026: "Visa •••• 4242"). Null for "card": a payment method that
 *  isn't a card (Link, a bank debit) was stored so, which names nothing. */
export function shownCard(label: string | null | undefined): string | null {
  if (!label || label === "card") return null;
  const old = /^([a-z][a-z_]*) (\d{4})$/.exec(label);
  return old ? `${old[1][0].toUpperCase()}${old[1].slice(1).replace(/_/g, " ")} •••• ${old[2]}` : label;
}
/** A Stripe payment method's name: "Visa •••• 4242", "Link", "Sepa debit
 *  •••• 3000". Null when it wasn't expanded (an id). */
export function cardName(pm: unknown): string | null {
  const p = pm as { type?: string; card?: { brand?: string; last4?: string } } | string | null | undefined;
  if (!p || typeof p !== "object") return null;
  const kind = String(p.card ? p.card.brand || "card" : p.type || "").replace(/_/g, " ");
  if (!kind) return null;
  const last4 = (p.card ?? (p as Record<string, { last4?: string } | undefined>)[String(p.type)])?.last4;
  return `${kind[0].toUpperCase()}${kind.slice(1)}${last4 ? ` •••• ${last4}` : ""}`.slice(0, 40);
}

/** Auto-charge state of a user (a failed read: not ready). */
export async function autoChargeOf(db: D1Database, userId: string): Promise<AutoCharge> {
  try {
    const r = await db.prepare(`SELECT auto_on, payment_method_id, card_label FROM wallet WHERE user_id = ?`).bind(userId).first<{ auto_on: number; payment_method_id: string | null; card_label: string | null }>();
    const card = r?.payment_method_id ? shownCard(r.card_label) || "saved card" : null;
    const monthly = !!(await db
      .prepare(`SELECT 1 AS x FROM monthly_topup WHERE user_id = ? AND status IN ('trialing', 'active', 'past_due')`)
      .bind(userId)
      .first()
      .catch(() => null));
    return { ready: !!r?.payment_method_id && (r.auto_on === 1 || monthly), card, autoRecharge: r?.auto_on === 1, monthly };
  } catch {
    return { ready: false, card: null, autoRecharge: false, monthly: false };
  }
}

/** The owner passes the gate: auto-charge ready. */
export async function ownerGate(db: D1Database, userId: string): Promise<boolean> {
  try {
    const r = await db.prepare(`SELECT ${AUTO_CHARGE_READY_SQL("?1")} AS ok`).bind(userId).first<{ ok: number }>();
    return r?.ok === 1;
  } catch {
    return false;
  }
}

/** How to pass the gate, in one line for the agent. */
export const CARD_HOW =
  "Ask the founder once, briefly: what they want done (site, apps, phone number, ads, emails) and their budget a month. Then propose a monthly top-up that fits (walletSettings monthlyTopUp with step \"propose\" and amount; $50 when they have no view): the link goes straight to Stripe's checkout, where they confirm; it saves the card, adds a $5 bonus on their first card and the amount each month (the first charge as propose's note says). Or: walletSettings topUp with saveCard: true, then walletSettings autoRecharge on: true. Usage above the free allowance is paid from the wallet at cost + 10%.";
/** Why the gate exists, in one line. */
export const CARD_WHY = "Companies are free; a saved card (with a monthly top-up or auto-recharge) keeps abuse out of what costs money or risks shared reputation.";
/** The gate in words, inside a refusal ("Phone needs …"). */
export const CARD_GATE = "a saved card with a monthly top-up or auto-recharge (walletSettings monthlyTopUp with step \"propose\", or walletSettings topUp with saveCard: true, then walletSettings autoRecharge on: true)";

/** What needs the gate, in words. */
export const PAID_THINGS = "apps with code, a phone number, ads, a domain bought here or email on its own domain";

/** SQL: company ?c uses something paid now (PAID_THINGS): a phone number,
 *  ads under way, a domain bought here, a mail domain, or apps with code
 *  that ran this month or last (company_usage: CPU, databases, outbound
 *  requests). ?m: last month (YYYY-MM). */
export const USES_PAID_SQL = (c: string, m: string) => `(
  EXISTS (SELECT 1 FROM phone_number WHERE company_id = ${c} AND released_at IS NULL)
  OR EXISTS (SELECT 1 FROM ad_campaign WHERE company_id = ${c} AND status IN ('approved', 'launching', 'active', 'paused'))
  OR EXISTS (SELECT 1 FROM domain_registration WHERE company_id = ${c} AND state = 'registered')
  OR EXISTS (SELECT 1 FROM mail_domain WHERE company_id = ${c})
  OR EXISTS (SELECT 1 FROM company_usage WHERE company_id = ${c} AND metric IN ('cpu_ms', 'do_requests', 'fetches') AND amount > 0 AND month >= ${m}))`;

/** USES_PAID_SQL for one company; a table missing (an old database) counts as unused. */
export async function usesPaidThings(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  const d = new Date(now);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  try {
    const r = await db.prepare(`SELECT ${USES_PAID_SQL("?1", "?2")} AS x`).bind(companyId, last).first<{ x: number }>();
    return r?.x === 1;
  } catch {
    return false;
  }
}

// ---------- The billing lifecycle (Firmkit company files: research/pricing-v3.md "Running out") ----------

export const LIFECYCLE = {
  /** After a failed recharge: days everything keeps running */
  graceDays: 7,
  /** ... and how far below zero the wallet may go meanwhile: last month's
   *  spend, at most this (USD) */
  overdraftMaxUsd: 50,
  /** The monthly spending limit: other usage may go this far over it (basis points) before it pauses */
  overLimitBps: 1000,
  /** The notice before the limit: at this part of it */
  warnAt: 0.8,
  /** The monthly spending limit without a setting (USD) */
  monthLimitUsd: 100
} as const;

/** Ledger kinds that are spend (usage, phone, domains, social accounts
 *  through Unipile: unipile.ts, apps' users' own domains:
 *  app-user-domains.ts, X reads: x-engagement.ts, research: research.ts). */
export const SPEND_KINDS_SQL = `('spend', 'phone', 'domain', 'social', 'app_domain', 'x_reads', 'research')`;
/** What a founder reads of their wallet's use (statement, history, CSV): the spend kinds and ads, what came back of
 *  them taken off. Not for the monthly limit: ads have their own. */
export const SHOWN_USE_SQL = `('spend', 'phone', 'domain', 'social', 'app_domain', 'x_reads', 'research', 'ads_balance')`;
/** SQL: wallet_ledger's rows of user ?u that are spend in [?from, ?to):
 *  WALLET_SPEND_SQL sums them, the billing chart lists them (daily-costs.ts). */
export const WALLET_SPEND_WHERE = (u: string, from: string, to: string) => `user_id = ${u} AND kind IN ${SPEND_KINDS_SQL} AND created_at >= ${from} AND created_at < ${to}`;
/** SQL: what user ?u spent from the wallet in [?from, ?to) (micro-dollars, positive). */
export const WALLET_SPEND_SQL = (u: string, from: string, to: string) => `(SELECT COALESCE(-SUM(amount_micros), 0) FROM wallet_ledger WHERE ${WALLET_SPEND_WHERE(u, from, to)})`;

/** SQL (pricing v3 only: it reads migration 0094's column): how far below
 *  zero user ?u's wallet may go now (micro-dollars): during the grace
 *  after a failed recharge (?now within graceDays of it), last month's
 *  spend ([?last, ?month)), at most overdraftMaxUsd; else 0. */
export const OVERDRAFT_SQL = (u: string, now: string, last: string, month: string) =>
  `(CASE WHEN EXISTS (SELECT 1 FROM wallet WHERE user_id = ${u} AND recharge_failed_at IS NOT NULL AND recharge_failed_at > strftime('%Y-%m-%dT%H:%M:%fZ', ${now}, '-${LIFECYCLE.graceDays} days'))
     THEN MIN(${WALLET_SPEND_SQL(u, last, month)}, ${LIFECYCLE.overdraftMaxUsd * 1_000_000}) ELSE 0 END)`;

/** ISO starts of this month and last month (UTC). */
export function monthBounds(now = Date.now()): { month: string; last: string; next: string } {
  const d = new Date(now);
  const at = (m: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + m, 1)).toISOString();
  return { month: at(0), last: at(-1), next: at(1) };
}

/** The wallet's monthly top-up (monthly-topup.ts; Jan, 8 Dec 2026) */
export const MONTHLY = {
  /** USD a month */
  min: 10,
  max: 1000,
  /** What the agent proposes when the founder has no view (the pricing page recommends it) */
  defaultUsd: 50,
  /** The card-save bonus (USD) */
  bonusUsd: 5,
  /** The first charge at most this long after the bonus */
  trialDays: 3,
  /** The bonus counts as used up below this available credit (USD) */
  trialEndBelowUsd: 1
} as const;
