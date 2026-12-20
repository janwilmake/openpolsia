// Builder share (pricing v3, Firmkit company files: research/pricing-v3.md): whoever built a
// company and handed it over gets BUILDER_SHARE_BPS (50%) of OpenPolsia's
// revenue from it for BUILDER_SHARE_MONTHS (12) from the handover, as
// usage-wallet credit, once a month (the daily cron, from the 5th: the
// month's numbers have settled by then).
//
// - Who: company_builder (migration 0094), filled by a D1 trigger when a
//   company's owner changes the first time (handover.ts handOver; an agent
//   trial's claim doesn't count). Paid only while the builder isn't the
//   company's owner again.
// - Revenue (never pass-through cost), per company and month, counted only
//   inside the window and from v3's start on (PRICING_V3_START, 8 Dec:
//   a handover before then counts from then):
//   * the sales fee: live stripe_charge fee less fee_refunded, by the
//     day the payment was made, in USD (ads-fx.ts, ECB rates);
//   * the usage markup: company_usage markup_usd (the 10% above the
//     included amount, written by the company DO each few minutes);
//   * phone: 10/110 of what the wallet paid for numbers, calls and texts;
//   * ads: the fee on what ran (ad_invoice.fee_micros: ads-balance.ts closeMonth);
//   * domains: the margin of purchases and renewals (amount - cost).
//   A monthly figure (markup, phone, ads) counts for the part of the month
//   inside the window.
// - Credit: one ledger row per company and month (kind builder_share, ref
//   builder:<company>:<month>), with builder_share keeping the detail. A
//   rerun books nothing twice (the ref is unique).
import { BUILDER_SHARE_BPS, BUILDER_SHARE_MONTHS, PRICING_V3_START } from "../../platform/pricing";
import { usdPerUnit } from "../ads/ads-fx";
import type { Env } from "../../platform/types";
import { decimalsOf } from "./money";

const MICROS = 1_000_000;

/** UTC month "YYYY-MM" → [start, end) in ms */
export function monthRange(month: string): [number, number] {
  const [y, m] = month.split("-").map(Number);
  return [Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1)];
}
const addMonths = (ms: number, n: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
};
export const prevMonth = (now = Date.now()) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
};

export interface ShareDetail {
  feeUsd: number;
  markupUsd: number;
  phoneUsd: number;
  adsUsd: number;
  domainUsd: number;
  /** The part of the month inside the window (0 to 1) */
  part: number;
}

/** The window [from, to) of a builder's share (never before v3's start), or null. */
export function shareWindow(handedOverAt: string): [number, number] | null {
  const at = Date.parse(handedOverAt);
  if (!Number.isFinite(at)) return null;
  const from = Math.max(at, PRICING_V3_START);
  const to = addMonths(at, BUILDER_SHARE_MONTHS);
  return from < to ? [from, to] : null;
}

/** Stripe's processing fee we pay out of the sales fee, per payment (its
 *  standard card price: basis points of the amount plus a fixed part in
 *  the currency's smallest unit) */
export const STRIPE_COST = { bps: 290, fixed: 30 } as const;

/** Our revenue from one company in [from, to) of one month (USD), by source. */
export async function companyRevenue(db: D1Database, companyId: string, month: string, from: number, to: number): Promise<ShareDetail> {
  const [ms, me] = monthRange(month);
  const a = Math.max(ms, from);
  const b = Math.min(me, to);
  const part = b > a ? (b - a) / (me - ms) : 0;
  if (!part) return { feeUsd: 0, markupUsd: 0, phoneUsd: 0, adsUsd: 0, domainUsd: 0, part: 0 };
  const iso = (t: number) => new Date(t).toISOString();
  const q = async <T>(sql: string, ...v: unknown[]): Promise<T[]> => ((await db.prepare(sql).bind(...v).all<T>().catch(() => null))?.results ?? []) as T[];
  // The sales fee, per currency, for payments made inside the window: what
  // we keep of it, so less Stripe's processing fee we pay out of it (not
  // stored per payment: STRIPE_COST, Stripe's standard card price, an
  // upper bound for most cards) and less the month's bracket refunds
  let feeUsd = 0;
  const rebates = new Map(
    (
      await q<{ currency: string; n: number }>(`SELECT currency, SUM(rebated) AS n FROM stripe_fee_rebate WHERE company_id = ? AND mode = 'live' AND month = ? GROUP BY currency`, companyId, month)
    ).map((r) => [String(r.currency).toLowerCase(), (Number(r.n) || 0) * part])
  );
  for (const r of await q<{ currency: string; n: number }>(
    `SELECT currency, SUM(MAX(COALESCE(fee, 0) - fee_refunded - (captured * ${STRIPE_COST.bps} / 10000.0 + ${STRIPE_COST.fixed}), 0)) AS n
       FROM stripe_charge WHERE company_id = ? AND mode = 'live' AND created_at >= ? AND created_at < ? GROUP BY currency`,
    companyId,
    iso(a),
    iso(b)
  )) {
    const cur = String(r.currency).toLowerCase();
    const n = (Number(r.n) || 0) - (rebates.get(cur) ?? 0);
    if (n > 0) feeUsd += (n / 10 ** decimalsOf(cur)) * (await usdPerUnit(cur).catch(() => 0));
  }
  const one = async (sql: string, ...v: unknown[]) => Number((await q<{ n: number }>(sql, ...v))[0]?.n) || 0;
  const markupUsd = (await one(`SELECT amount AS n FROM company_usage WHERE company_id = ? AND month = ? AND app = '' AND metric = 'markup_usd'`, companyId, month)) * part;
  // Phone: the wallet's debits (negative amounts) for the month, 10/110 of them ours
  const phoneUsd = ((-(await one(`SELECT SUM(amount_micros) AS n FROM wallet_ledger WHERE company_id = ? AND kind = 'phone' AND created_at >= ? AND created_at < ?`, companyId, iso(ms), iso(me))) / MICROS) * 10) / 110 * part;
  const adsUsd = ((await one(`SELECT fee_micros AS n FROM ad_invoice WHERE company_id = ? AND period = ? AND status = 'paid'`, companyId, month)) / MICROS) * part;
  const domainUsd =
    (await one(
      `SELECT SUM(CASE WHEN p.kind = 'refund' THEN -(p.amount_cents - COALESCE(p.tax_cents, 0) - COALESCE(p.cost_cents, 0)) ELSE p.amount_cents - COALESCE(p.tax_cents, 0) - COALESCE(p.cost_cents, 0) END) AS n
         FROM domain_payment p JOIN domain_registration r ON r.id = p.registration_id
        WHERE r.company_id = ? AND p.state = 'succeeded' AND p.created_at >= ? AND p.created_at < ?
          -- A payment that never counted (a second one for the same year): its refund doesn't either
          AND (p.kind != 'refund' OR p.payment_intent_id IS NULL OR EXISTS (
            SELECT 1 FROM domain_payment c WHERE c.kind != 'refund' AND c.state = 'succeeded' AND c.payment_intent_id IN (p.payment_intent_id, REPLACE(p.payment_intent_id, ':back', ''))))`,
      companyId,
      iso(a),
      iso(b)
    )) / 100;
  const r2 = (x: number) => Math.max(0, Math.round(x * 1e6) / 1e6);
  return { feeUsd: r2(feeUsd), markupUsd: r2(markupUsd), phoneUsd: r2(phoneUsd), adsUsd: r2(adsUsd), domainUsd: r2(domainUsd), part };
}

/**
 * Credit last month's builder shares (or `month`): one row and one ledger
 * credit per company, once. Returns how many were credited. Never before
 * the 5th (the month's numbers settle).
 */
export async function creditBuilderShares(env: Pick<Env, "DB">, o: { now?: number; month?: string; limit?: number } = {}): Promise<{ credited: number; micros: number }> {
  const now = o.now ?? Date.now();
  if (!o.month && new Date(now).getUTCDate() < 5) return { credited: 0, micros: 0 };
  const month = o.month ?? prevMonth(now);
  const [ms, me] = monthRange(month);
  if (me > now) return { credited: 0, micros: 0 };
  const db = env.DB;
  const rows =
    (
      await db
        .prepare(
          `SELECT b.company_id, b.builder_user_id, b.handed_over_at FROM company_builder b JOIN "company" c ON c.id = b.company_id
            WHERE c.user_id != b.builder_user_id AND b.handed_over_at < ?1
              AND NOT EXISTS (SELECT 1 FROM builder_share s WHERE s.company_id = b.company_id AND s.month = ?2)
            LIMIT ?3`
        )
        .bind(new Date(me).toISOString(), month, o.limit ?? 200)
        .all<{ company_id: string; builder_user_id: string; handed_over_at: string }>()
        .catch(() => null)
    )?.results ?? [];
  let credited = 0;
  let total = 0;
  for (const r of rows) {
    const w = shareWindow(r.handed_over_at);
    if (!w || w[1] <= ms || w[0] >= me) {
      // Outside the window this month: noted, so it isn't looked at again
      await db.prepare(`INSERT OR IGNORE INTO builder_share (company_id, month, builder_user_id, revenue_micros, share_micros, detail, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)`)
        .bind(r.company_id, month, r.builder_user_id, JSON.stringify({ outside: true }), new Date(now).toISOString())
        .run();
      continue;
    }
    const d = await companyRevenue(db, r.company_id, month, w[0], w[1]);
    const revenue = Math.round((d.feeUsd + d.markupUsd + d.phoneUsd + d.adsUsd + d.domainUsd) * MICROS);
    const share = Math.floor((revenue * BUILDER_SHARE_BPS) / 10_000);
    const at = new Date(now).toISOString();
    const stmts = [
      db
        .prepare(`INSERT OR IGNORE INTO builder_share (company_id, month, builder_user_id, revenue_micros, share_micros, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(r.company_id, month, r.builder_user_id, revenue, share, JSON.stringify(d), at)
    ];
    if (share > 0) {
      stmts.push(db.prepare(`INSERT OR IGNORE INTO wallet (user_id, created_at, updated_at) VALUES (?1, ?2, ?2)`).bind(r.builder_user_id, at));
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at) VALUES (?1, 'builder_share', ?2, ?3, ?4, ?5, ?6)`
          )
          .bind(r.builder_user_id, share, r.company_id, `builder:${r.company_id}:${month}`, `builder share ${month}: ${BUILDER_SHARE_BPS / 100}% of our revenue from a company you handed over`, at)
      );
    }
    await db.batch(stmts);
    credited++;
    total += share;
  }
  return { credited, micros: total };
}

/** What a builder earned (micro-dollars) in a month, per company (the statement). */
export async function builderEarned(db: D1Database, builderUserId: string, month: string): Promise<{ companyId: string; micros: number }[]> {
  const r = await db
    .prepare(`SELECT company_id, share_micros FROM builder_share WHERE builder_user_id = ? AND month = ? AND share_micros > 0`)
    .bind(builderUserId, month)
    .all<{ company_id: string; share_micros: number }>()
    .catch(() => null);
  return (r?.results ?? []).map((x) => ({ companyId: x.company_id, micros: Number(x.share_micros) }));
}
