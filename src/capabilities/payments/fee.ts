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
// own rate, company.fee_bps, set by the owner through the admin route
// (admin.ts) when a deal is made. Stripe takes what its rule for that
// account says, so the deal is set there too (Stripe's dashboard, per
// account); the column is what the founder and the AI are told, what the
// dashboard's estimate uses, and /admin/metrics lists payments where Stripe
// took more than it.

import type { Env } from "../../platform/types";

/** The fee in basis points (1000 = 10%) */
export const FEE_BPS = 1000;
/** The fee in words, for the founder and the AI */
export const FEE_TEXT = "10% of each payment, Stripe's fees included";
/** Big volume: a lower rate by agreement */
export const BIG_VOLUME_TEXT = "Selling more than $10,000 a month? Talk to us for a lower rate: support@firmkit.cc";
/** Days after the change in which no month costs more than the brackets */
export const FEE_NOTICE_DAYS = 30;

/** "10%", "7.5%" */
export const percentText = (bps: number) => `${Math.round(bps) / 100}%`;

let flatStartCache: number | null = null;
/** For the tests: read the start again. */
export const forgetFeeFlatFrom = () => (flatStartCache = null);

/** From when (unix seconds) the flat fee applies: the FEE_FLAT_FROM var (an
 *  ISO time: when Stripe's Platform pricing rule became 10%), else the time
 *  migration 0069 ran. When neither can be read: never (Infinity), so the
 *  brackets go on as before. */
export async function feeFlatFrom(env: Pick<Env, "DB" | "FEE_FLAT_FROM">): Promise<number> {
  const v = Date.parse(env.FEE_FLAT_FROM || "");
  if (Number.isFinite(v)) return v / 1000;
  if (flatStartCache !== null) return flatStartCache;
  try {
    const row = await env.DB.prepare("SELECT at FROM stripe_fee_flat_start WHERE id = 1").first<{ at: string }>();
    const at = Date.parse(row?.at || "");
    if (!Number.isFinite(at)) throw new Error("no start time");
    return (flatStartCache = at / 1000);
  } catch (e) {
    console.error("stripe flat fee: no start time (migration 0069?); the brackets go on", String(e).slice(0, 200));
    return Infinity;
  }
}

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
/** Payments from the flat fee's start where Stripe took more than the
 *  company's rate: Stripe's Platform pricing rule (or a deal's rule for
 *  that account) isn't set as it should be. For /admin/metrics. In the
 *  bracket months the monthly check gives back what was taken above the
 *  month's fee; after them nothing does by itself. */
export async function feeOverRate(db: D1Database, flatFrom: number): Promise<FeeOverRate[]> {
  if (!Number.isFinite(flatFrom)) return [];
  const { results } = await db
    .prepare(
      `SELECT s.company_id, s.mode, s.currency, COUNT(*) AS payments, SUM(s.fee - (s.captured * COALESCE(c.fee_bps, ?1) + 9999) / 10000) AS over, MAX(s.created_at) AS last
       FROM stripe_charge s LEFT JOIN "company" c ON c.id = s.company_id
       WHERE s.created_at >= ?2 AND s.fee IS NOT NULL AND s.captured > 0 AND s.fee > (s.captured * COALESCE(c.fee_bps, ?1) + 9999) / 10000 + 1
       GROUP BY s.company_id, s.mode, s.currency ORDER BY last DESC LIMIT 50`
    )
    .bind(FEE_BPS, new Date(flatFrom * 1000).toISOString())
    .all<FeeOverRate>();
  return results || [];
}

/** The fee in words for a company: the standard one, or its own rate. */
export const feeText = (bps: number) => (bps === FEE_BPS ? FEE_TEXT : `${percentText(bps)} of each payment (this company's own rate), Stripe's fees included`);
