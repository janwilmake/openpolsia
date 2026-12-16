// OpenPolsia's fee on a company's sales (Jan, 6 Dec 2026): a flat 10% of
// each payment, Stripe's own processing fees included (OpenPolsia pays them
// out of it). Stripe takes it when the payment is made, with the Platform
// pricing rule in Stripe's dashboard (stripe-connect.ts), and that fee is
// final: on a refund or a lost dispute the fee on that part goes back
// (stripe-connect.ts, "OpenPolsia's fee on refunds").
//
// Before, the fee went by monthly revenue in brackets (fee-tiers.ts):
// Stripe took 20% and the difference came back after each month
// (stripe-fee-rebates.ts). The change, at feeFlatFrom:
// - payments made before it keep the brackets, with their month's refund
//   (December 2026: early January, as before);
// - the months up to FEE_NOTICE_DAYS after it still go by the brackets as a
//   ceiling: a month whose fee comes to more than the brackets of its whole
//   revenue would (above about €1,400 a month the brackets were lower) gets
//   the difference back after the month, so nobody's fee goes up within the
//   30 days' notice the terms promise. After those months the monthly check
//   takes no new month (fee-tiers.ts bracketMonths).
//
// Big volume ("Selling more than $10,000 a month? Talk to us"): a company's
// own rate, company.fee_bps, set only through the admin-only route
// (admin.ts) when a deal is made. Stripe takes what its rule for that
// account says, so the deal is set there too (Stripe's dashboard, per
// account); the column is what the founder and the AI are told, what the
// dashboard's estimate uses, and the monthly check's target for its
// payments (stripe-fee-rebates.ts: what Stripe took above it comes back
// after the month); /admin/metrics lists payments where Stripe took more
// than it, and the owner gets an email for new ones (feeOverRateAlert).

import type { Env } from "../../platform/types";
import { alertOwner } from "../../platform/owner-alert";

/** The daily check (worker.ts): new payments (the last 2 days) where Stripe
 *  took more than the fee email the owner, at most once a day. The monthly
 *  check gives the difference back after the month either way. */
export async function feeOverRateAlert(env: Pick<Env, "DB" | "ADMIN_EMAILS" | "RESEND_API_KEY" | "FEE_FLAT_FROM" | "FEE_TIERS_FROM">, nowMs = Date.now()): Promise<boolean> {
  const since = new Date(nowMs - 2 * 86400_000).toISOString();
  const rows = await feeOverRate(env.DB, await feeFlatFrom(env), Date.parse(since));
  if (!rows.length) return false;
  const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const items = rows
    .map((r) => `<li>${esc(r.mode)} · company ${esc(r.company_id)} · ${Number(r.payments) || 0} payment(s) · ${Number(r.over) || 0} ${esc(r.currency)} (smallest unit) above the fee</li>`)
    .join("");
  return alertOwner(
    env,
    "fee_over_rate",
    "Stripe took more than the fee",
    `<p>Payments of the last 2 days where Stripe took more than the fee (10%, at least €0.30, or the company's own rate). Check Stripe's Platform pricing rule (and the account's own rule for a deal). The monthly check gives the difference back after the month.</p><ul>${items}</ul><p>/admin/metrics lists them too.</p>`,
    20 * 3600_000
  );
}

/** The fee in basis points (1000 = 10%) */
export const FEE_BPS = 1000;
/** The least fee on one payment (Jan, 7 Dec 2026): €0.30, and about the
 *  same in other currencies, in each one's smallest unit. Stripe's Platform
 *  pricing rule has the same minimums; a currency not listed has none. */
export const FEE_MIN: Readonly<Record<string, number>> = {
  eur: 30, usd: 35, gbp: 25, chf: 30, cad: 50, aud: 55, nzd: 60, sek: 350, nok: 350, dkk: 225, pln: 130, czk: 750,
  huf: 12000, ron: 150, bgn: 60, jpy: 50, sgd: 45, hkd: 250, mxn: 650, brl: 180, inr: 2700
};
/** The fee in words, for the founder and the AI */
export const FEE_TEXT = "10% of each payment (at least €0.30), Stripe's fees included";

/** The least fee on one payment in this currency (smallest unit; 0: none) */
export const feeMinOf = (currency: string) => FEE_MIN[String(currency || "").toLowerCase()] ?? 0;
/** A currency whose minimum is known (FEE_MIN): only its payments are checked
 *  against their own fee (the monthly check, /admin/metrics); another one
 *  could have a minimum in Stripe's rule we don't know, so nothing is refunded
 *  or flagged for it on a guess. */
export const feeCurrencyKnown = (currency: string) => Object.prototype.hasOwnProperty.call(FEE_MIN, String(currency || "").toLowerCase());

/** OpenPolsia's fee on one payment of `amount` (smallest unit): `bps` of
 *  it rounded up, at least the currency's minimum, never more than the
 *  payment. A refund or lost dispute gets its share of this back. */
export function paymentFee(amount: number, currency: string, bps = FEE_BPS): number {
  if (!(amount > 0)) return 0;
  return Math.min(amount, Math.max(Math.ceil((amount * bps) / 10_000), feeMinOf(currency)));
}
/** Big volume: a lower rate by agreement */
export const BIG_VOLUME_TEXT = "Selling more than $10,000 a month? Talk to us for a lower rate: support@firmkit.ai";
/** Days after the change in which no month costs more than the brackets */
export const FEE_NOTICE_DAYS = 30;

/** "10%", "7.5%" */
export const percentText = (bps: number) => `${Math.round(bps) / 100}%`;

/** What is wrong with FEE_FLAT_FROM, or null (unset is fine: no switch yet).
 *  Not a time, or before the first bracket month (FEE_TIERS_FROM): it
 *  counts as unset, and /admin/metrics says so. */
export function feeFlatFromProblem(env: Pick<Env, "FEE_FLAT_FROM" | "FEE_TIERS_FROM">): string | null {
  const raw = String(env.FEE_FLAT_FROM || "").trim();
  if (!raw) return null;
  const v = Date.parse(raw);
  if (!Number.isFinite(v)) return `FEE_FLAT_FROM (${raw.slice(0, 40)}) isn't a time: the flat fee hasn't started`;
  const tiers = String(env.FEE_TIERS_FROM || "").trim();
  const tiersStart = /^\d{4}-\d{2}$/.test(tiers) ? Date.parse(`${tiers}-01T00:00:00Z`) : NaN;
  if (Number.isFinite(tiersStart) && v < tiersStart) return `FEE_FLAT_FROM (${raw.slice(0, 40)}) is before FEE_TIERS_FROM (${tiers}): the flat fee hasn't started`;
  return null;
}

/** From when (unix seconds) the flat fee applies: the FEE_FLAT_FROM var (an
 *  ISO time: the minute Stripe's Platform pricing rule changed, set in the
 *  deploy). Unset, not a time, or before FEE_TIERS_FROM: never (Infinity),
 *  so the brackets go on and the pages keep saying them. */
export function flatStartOf(env: Pick<Env, "FEE_FLAT_FROM" | "FEE_TIERS_FROM">): number {
  if (!String(env.FEE_FLAT_FROM || "").trim() || feeFlatFromProblem(env)) return Infinity;
  return Date.parse(String(env.FEE_FLAT_FROM).trim()) / 1000;
}
/** flatStartOf, for the callers that await it */
export async function feeFlatFrom(env: Pick<Env, "FEE_FLAT_FROM" | "FEE_TIERS_FROM">): Promise<number> {
  return flatStartOf(env);
}
/** The flat fee is what founders are told now: its start is set and has come. */
export const flatFeeOn = (env: Pick<Env, "FEE_FLAT_FROM" | "FEE_TIERS_FROM">, nowMs = Date.now()) => flatStartOf(env) * 1000 <= nowMs;
/** The fee in words now: the flat fee, or the tiers before it (setupPayments' cards, the client's email, Get paid) */
export const feeTextNow = (env: Pick<Env, "FEE_FLAT_FROM" | "FEE_TIERS_FROM">) => (flatFeeOn(env) ? FEE_TEXT : "20% of the first €100 a month, less above (down to 5%)");

/** A company's own rate (basis points) when the owner set one, else null. */
export async function companyFeeOverride(db: D1Database, companyId: string): Promise<number | null> {
  try {
    const row = await db.prepare(`SELECT fee_bps FROM "company" WHERE id = ?`).bind(companyId).first<{ fee_bps: number | null }>();
    const v = row?.fee_bps;
    return typeof v === "number" && validFeeBps(v) ? v : null;
  } catch {
    return null;
  }
}

/** The rate (basis points) for a company's payments: its own, else 10%. */
export async function companyFeeBps(db: D1Database, companyId: string): Promise<number> {
  return (await companyFeeOverride(db, companyId)) ?? FEE_BPS;
}

/** A rate the owner may set: whole basis points from 0 to the standard fee. */
export const validFeeBps = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= FEE_BPS;

export interface FeeOverRate {
  company_id: string;
  mode: string;
  /** Payments from the flat start where Stripe took more than the rate (one unit of rounding allowed) */
  payments: number;
  /** Taken above the rate, in the currency's smallest unit */
  over: number;
  currency: string;
  last: string;
}
/** SQL: the fee due on a stripe_charge s of "company" c (paymentFee): the
 *  rate rounded up, at least the currency's minimum, at most the payment */
export function feeDueSql(): string {
  const min = `(CASE lower(s.currency) ${Object.entries(FEE_MIN)
    .map(([c, n]) => `WHEN '${c.replace(/[^a-z]/g, "")}' THEN ${Math.floor(n)}`)
    .join(" ")} ELSE 0 END)`;
  // Integers throughout (a bound number may arrive as REAL): the rate as a literal, the division cast
  return `MIN(s.captured, MAX(CAST((s.captured * COALESCE(c.fee_bps, ${Math.floor(FEE_BPS)}) + 9999) / 10000 AS INTEGER), ${min}))`;
}

/** Payments from the flat fee's start where Stripe took more than the
 *  company's rate: Stripe's Platform pricing rule (or a deal's rule for
 *  that account) isn't set as it should be. For /admin/metrics. In the
 *  bracket months the monthly check gives back what was taken above the
 *  month's fee; after them nothing does by itself. */
export async function feeOverRate(db: D1Database, flatFrom: number, sinceMs = 0): Promise<FeeOverRate[]> {
  if (!Number.isFinite(flatFrom)) return [];
  const due = feeDueSql();
  const { results } = await db
    .prepare(
      `SELECT s.company_id, s.mode, s.currency, COUNT(*) AS payments, SUM(s.fee - ${due}) AS over, MAX(s.created_at) AS last
       FROM stripe_charge s LEFT JOIN "company" c ON c.id = s.company_id
       WHERE s.created_at >= ?1 AND lower(s.currency) IN (${Object.keys(FEE_MIN).map((c) => `'${c.replace(/[^a-z]/g, "")}'`).join(", ")}) AND s.fee IS NOT NULL AND s.captured > 0 AND s.fee > ${due} + 1
       GROUP BY s.company_id, s.mode, s.currency ORDER BY last DESC LIMIT 50`
    )
    .bind(new Date(Math.max(flatFrom * 1000, sinceMs)).toISOString())
    .all<FeeOverRate>();
  return results || [];
}

/** The fee in words for a company: the standard one, or its own rate. */
export const feeText = (bps: number) => (bps === FEE_BPS ? FEE_TEXT : `${percentText(bps)} of each payment (at least €0.30; this company's own rate), Stripe's fees included`);
