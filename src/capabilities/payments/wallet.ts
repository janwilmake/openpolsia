// The usage wallet: one prepaid USD balance per user account, for what
// their companies' apps use above the free allowance (usage.ts
// USAGE_CAPS; the owner's shared $2 a month, at Cloudflare's list prices,
// 1:1; above it cost + 10% from USAGE_MARKUP_FROM on, usage.ts markupOf).
// Decisions of 6 December 2026 (Jan):
// - Per company and month the included amount is spent first, then the
//   wallet, up to the company's wallet cap (default $50, 0 to $1,000; the
//   founder lowers it at once, raises it with a confirm link). The cap
//   reached or the wallet empty: the budget stop (usage.ts
//   budgetReachedPage), as before.
// - Wallet spending only while reconciliation with Cloudflare's own numbers
//   runs (usage.ts raiseAllowed: RECONCILE_OK and a successful run in the
//   last 3 days), as for raised budgets: OpenPolsia's count could be low,
//   and the wallet is real money. Off, a paid company stops at its
//   included amount and every answer says why ("paused").
// - Credit only for OpenPolsia's own services, not transferable to anyone
//   else, no cash-out, refunded when the account closes (support, admin
//   adjustment), valid 12 months (expireCredits; credit from before 1 Feb
//   2027 counts as added then: Jan, 8 Dec 2026): research/company-credits.md (Firmkit company files).
//
// How spending stays within the balance, with many companies on one wallet
// at once: a company never spends the balance itself. Its company DO draws
// a small hold (holdStep) from the available balance (balance less
// every open hold) in one conditional D1 statement, as its cost nears its
// limit (included + held); the budget's limit grows with each hold, never
// past the cap. Two companies can't hold the same dollar: each draw checks
// what is available in the same statement that takes it. What a company
// actually used of its hold is booked to the ledger as spend once a UTC day
// (and for a month that ended, until WALLET.closeDays after it, when
// Cloudflare's numbers for its last days have come); then the month closes
// and its unused hold goes back. A booking is a compare-and-set on what was
// booked before (one D1 batch, its ledger row keyed by it), so a retry or
// two at once never book twice. The amount booked is the month's cost as
// the budget counts it (the higher of ours and Cloudflare's once
// RECONCILE_ENFORCE is on, usage.ts costOf) above the included amount,
// never more than the hold. A month that cost under a cent books nothing
// and draws nothing (usage.ts USAGE_FREE_UNDER, monthUse).
//
// The ledger (wallet_ledger, migration 0055) is append-only; the balance is
// its sum. Top-ups and recharges are credited only from Stripe's verified
// webhook (wallet-stripe.ts), keyed by the PaymentIntent; refunds and
// disputes of them debit it (it may go below zero: then no company draws,
// and the ones that hold stop at what they used).
import { isDbTrouble } from "../../platform/db-retry";
import type { CompanyUsage, UsageStatus, WalletLimit } from "../../platform/usage";
import { dayOf, monthOf, monthStart, nextMonthStart, USAGE_CAPS, USAGE_FREE_UNDER } from "../../platform/usage";
import { FREE_ALLOWANCE_USD, OVERDRAFT_SQL, autoChargeOf, monthBounds, shownCard } from "../../platform/pricing";
import { ARRANGEMENT_SQL, PAYER_SQL } from "./payer-of";
import { CREDIT_KINDS, CREDIT_VALID, expiredLeft, expiringSoon, expiryCandidates, expiryRule, lotsOf } from "./credit-lots";

export const WALLET = {
  /** A company's monthly wallet cap (USD) without a setting, and the most */
  capDefault: 50,
  capMax: 1000,
  /** One top-up (USD) */
  topUpMin: 10,
  topUpMax: 1000,
  /** Auto-recharge defaults (USD): below this available, charge this, at
   *  most this much a month (the most it may be raised to: autoMonthMaxLimit) */
  autoBelow: 5,
  autoAmount: 20,
  autoMonthMax: 100,
  autoMonthMaxLimit: 1000,
  /** A hold is drawn in steps of at most about this much (USD), when the
   *  cost is within lowWater of the limit; smaller for a company that cost
   *  little so far (holdStep) */
  chunk: 2,
  lowWater: 1,
  /** A month stays open (booked again) this many days after it ends */
  closeDays: 3,
  /** Credit is valid this many months after it was added (the terms of
   *  2027-02-01; Jan, 8 Dec 2026: was 24) ... */
  validMonths: CREDIT_VALID.months,
  /** ... counted from this time for credit added before it (nobody loses
   *  credit before 1 Feb 2028) */
  validFrom: CREDIT_VALID.from,
  /** The wallet-low email (auto-recharge off): available below this (USD) */
  lowAlert: 5,
  /** The company DO reads D1's view again at most this often, and draws
   *  again this long after a draw found nothing */
  checkMs: 10 * 60_000,
  retryMs: 60_000,
  /** While D1 can't be asked for a draw the apps run on, at most this long
   *  and at most this much (USD) past the budget (apps.ts usageStatus) */
  undecidedMs: 3600_000,
  undecidedUsd: 10,
  /** A recharge in flight longer than this is given up (its webhook lost) */
  inflightStaleMs: 24 * 3600_000
} as const;

/** Micro-dollars: the ledger's unit. */
export const MICROS = 1_000_000;
const CENT = 10_000;
export const microsOf = (usd: number) => Math.round(usd * MICROS);
export const usdOf = (micros: number) => (Number(micros) || 0) / MICROS;
/** Dollars and cents in text: "$12.34" (a fraction of a cent shows as $0.00). */
export const money = (usd: number) => `${usd < 0 ? "-" : ""}$${Math.abs(Math.round(usd * 100) / 100).toFixed(2)}`;


const BALANCE = (user: string) => `(SELECT COALESCE(SUM(amount_micros), 0) FROM wallet_ledger WHERE user_id = ${user})`;
const RESERVED = (user: string) => `(SELECT COALESCE(SUM(MAX(held_micros - booked_micros, 0)), 0) FROM wallet_month WHERE user_id = ${user} AND closed = 0)`;
/** SQL: what user ?u can draw (micro-dollars; below zero after a refund or a dispute) */
export const AVAILABLE_SQL = (user: string) => `(${BALANCE(user)} - ${RESERVED(user)})`;
/** Whether someone else than the owner may pay (payer-of.ts). on: who pays
 *  and their limit are asked there. based: the month's base_micros counts (a
 *  payer changed in it; also once it is off again). Neither: the owner. */
export interface PayerMode {
  on: boolean;
  based: boolean;
}
const OWNER_PAYS: PayerMode = { on: false, based: false };
/** SQL: the company's limit this month, for the wallet_month row `row`: the
 *  payer's (the owner's: wallet_company), on top of what others spent in it */
const CAP = (company: string, o: PayerMode = OWNER_PAYS, row = "wallet_month") => {
  const theirs = o.on ? `(SELECT ${ARRANGEMENT_SQL("limit_cents", "cp")} FROM "company" cp WHERE cp.id = ${company}), ` : "";
  return `(${o.based ? `${row}.base_micros + ` : ""}COALESCE(${theirs}(SELECT cap_cents FROM wallet_company WHERE company_id = ${company}), ${WALLET.capDefault * 100}) * ${CENT})`;
};
/** SQL: who pays for company ?1 */
const PAYS = (o: PayerMode) => `(SELECT ${PAYER_SQL(o.on, "cp")} FROM "company" cp WHERE cp.id = ?1)`;

const nowIso = (now = Date.now()) => new Date(now).toISOString();

// ---------- Reading ----------

/** The balance (the ledger's sum), what open holds keep, and what is
 *  available to draw (micro-dollars). */
export async function walletNumbers(db: D1Database, userId: string): Promise<{ balance: number; reserved: number; available: number }> {
  const r = await db.prepare(`SELECT ${BALANCE("?1")} AS balance, ${RESERVED("?1")} AS reserved`).bind(userId).first<{ balance: number; reserved: number }>();
  const balance = Number(r?.balance) || 0;
  const reserved = Number(r?.reserved) || 0;
  return { balance, reserved, available: balance - reserved };
}

export interface WalletSettings {
  exists: boolean;
  autoOn: boolean;
  belowCents: number;
  amountCents: number;
  monthMaxCents: number;
  paymentMethod: string | null;
  card: string | null;
  inflight: string | null;
  lowAlertMonth: string | null;
}

export async function walletSettings(db: D1Database, userId: string): Promise<WalletSettings> {
  const r = await db.prepare(`SELECT * FROM wallet WHERE user_id = ?`).bind(userId).first<Record<string, any>>();
  return {
    exists: !!r,
    autoOn: r?.auto_on === 1,
    belowCents: Number(r?.auto_below_cents ?? WALLET.autoBelow * 100),
    amountCents: Number(r?.auto_amount_cents ?? WALLET.autoAmount * 100),
    monthMaxCents: Number(r?.auto_month_max_cents ?? WALLET.autoMonthMax * 100),
    paymentMethod: r?.payment_method_id ?? null,
    card: shownCard(r?.card_label),
    inflight: r?.recharge_inflight ?? null,
    lowAlertMonth: r?.low_alert_month ?? null
  };
}

/** The wallet row with its defaults (once per user). */
export function ensureWalletStatement(db: D1Database, userId: string, now = Date.now()): D1PreparedStatement {
  return db.prepare(`INSERT OR IGNORE INTO wallet (user_id, created_at, updated_at) VALUES (?1, ?2, ?2)`).bind(userId, nowIso(now));
}

/** A company's monthly wallet cap (USD). */
export async function companyCap(db: D1Database, companyId: string): Promise<number> {
  const r = await db.prepare(`SELECT cap_cents FROM wallet_company WHERE company_id = ?`).bind(companyId).first<{ cap_cents: number }>();
  return r ? Number(r.cap_cents) / 100 : WALLET.capDefault;
}

/** Recharges credited this calendar month (UTC), micro-dollars. */
export async function rechargedThisMonth(db: D1Database, userId: string, now = Date.now()): Promise<number> {
  const r = await db
    .prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM wallet_ledger WHERE user_id = ? AND kind = 'recharge' AND created_at >= ?`)
    .bind(userId, nowIso(monthStart(now)))
    .first<{ n: number }>();
  return Number(r?.n) || 0;
}

/** What the company DO needs of D1 for one month: its hold, what was
 *  booked, its cap, and the owner's balance and available credit (below
 *  zero: frozen). Pricing v3 (`v3`): the available credit includes the
 *  grace's overdraft (pricing.ts OVERDRAFT_SQL, as drawHold), so a wallet
 *  below zero in its grace isn't frozen; after the grace it is. */
export async function companyWalletState(
  db: D1Database,
  companyId: string,
  month: string,
  o: { v3?: boolean; now?: number; payer?: PayerMode } = {}
): Promise<{ held: number; booked: number; capCents: number; balance: number; available: number }> {
  const now = o.now ?? Date.now();
  const b = monthBounds(now);
  const overdraft = o.v3 ? OVERDRAFT_SQL("c.user_id", `'${nowIso(now)}'`, `'${b.last}'`, `'${b.month}'`) : "0";
  const r = await db
    .prepare(
      `SELECT COALESCE(m.held_micros, 0) AS held, COALESCE(m.booked_micros, 0) AS booked,
              ${o.payer?.based ? "COALESCE(m.base_micros, 0)" : "0"} AS base,
              COALESCE(${o.payer?.on ? "c.limit_cents, " : ""}(SELECT cap_cents FROM wallet_company WHERE company_id = ?1), ${WALLET.capDefault * 100}) AS cap_cents,
              ${BALANCE("c.user_id")} AS balance, ${RESERVED("c.user_id")} AS reserved, ${overdraft} AS overdraft
         FROM ${o.payer?.on ? `(SELECT cp.id, ${PAYER_SQL(true, "cp")} AS user_id, ${ARRANGEMENT_SQL("limit_cents", "cp")} AS limit_cents FROM "company" cp WHERE cp.id = ?1)` : `"company"`} c
              LEFT JOIN wallet_month m ON m.company_id = c.id AND m.month = ?2
        WHERE c.id = ?1`
    )
    .bind(companyId, month)
    .first<{ held: number; booked: number; base: number; cap_cents: number; balance: number; reserved: number; overdraft: number }>();
  const balance = Number(r?.balance) || 0;
  return {
    held: Number(r?.held) || 0,
    booked: Number(r?.booked) || 0,
    capCents: r ? Number(r.cap_cents) + (Number(r.base) || 0) / CENT : WALLET.capDefault * 100,
    balance,
    available: balance - (Number(r?.reserved) || 0) + (Number(r?.overdraft) || 0)
  };
}

// ---------- Holds and spend (the company DO) ----------

/** "moved": someone else pays than this company's month is in the name of (CompanyWallet.settle first) */
export type DrawResult = { held: number; drew: number; userId: string; available: number } | { error: "empty" | "cap" | "none" | "moved"; held: number; userId: string | null };

/**
 * Take up to `want` micro-dollars of the owner's available balance for
 * this company's month (its hold), within the company's cap. The amount is
 * checked against what is available in the statement that takes it, so two
 * companies (or two draws) at once can't hold the same dollar; a draw that
 * lost such a race tries once more with what is left.
 */
export async function drawHold(db: D1Database, companyId: string, month: string, want: number, now = Date.now(), v3 = false, payer: PayerMode = OWNER_PAYS): Promise<DrawResult> {
  // Pricing v3: during the grace after a failed recharge the wallet may go
  // below zero (pricing.ts OVERDRAFT_SQL); before v3 the column may not exist
  const b = monthBounds(now);
  const overdraft = (u: string) => (v3 ? OVERDRAFT_SQL(u, `'${nowIso(now)}'`, `'${b.last}'`, `'${b.month}'`) : "0");
  await db
    .prepare(
      `INSERT INTO wallet_month (company_id, month, user_id, held_micros, booked_micros, closed, updated_at)
       SELECT ?1, ?2, ${PAYER_SQL(payer.on)}, 0, 0, 0, ?3 FROM "company" c WHERE c.id = ?1
       ON CONFLICT(company_id, month) DO NOTHING`
    )
    .bind(companyId, month, nowIso(now))
    .run();
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await db
      .prepare(
        `SELECT m.user_id, m.held_micros AS held, m.closed, ${CAP("?1", payer, "m")} AS cap, ${payer.on ? PAYS(payer) : "m.user_id"} AS pays, ${BALANCE("m.user_id")} - ${RESERVED("m.user_id")} + ${overdraft("m.user_id")} AS available
           FROM wallet_month m WHERE m.company_id = ?1 AND m.month = ?2`
      )
      .bind(companyId, month)
      .first<{ user_id: string; held: number; closed: number; cap: number; pays: string | null; available: number }>();
    if (r && r.pays !== r.user_id) return { error: "moved", held: Number(r.held) || 0, userId: r.user_id };
    if (!r || r.closed) return { error: "none", held: Number(r?.held) || 0, userId: r?.user_id ?? null };
    const held = Number(r.held) || 0;
    const room = Number(r.cap) - held;
    const available = Number(r.available) || 0;
    if (room <= 0) return { error: "cap", held, userId: r.user_id };
    const amount = Math.floor(Math.min(want, room, available));
    // Less than a cent left: empty
    if (amount < CENT) return { error: "empty", held, userId: r.user_id };
    const out = await db
      .prepare(
        `UPDATE wallet_month SET held_micros = held_micros + ?3, updated_at = ?4
          WHERE company_id = ?1 AND month = ?2 AND closed = 0
            AND held_micros + ?3 <= ${CAP("?1", payer)}${payer.on ? `
            AND user_id = ${PAYS(payer)}` : ""}
            AND ${BALANCE("wallet_month.user_id")} - ${RESERVED("wallet_month.user_id")} + ${overdraft("wallet_month.user_id")} >= ?3
          RETURNING held_micros`
      )
      .bind(companyId, month, amount, nowIso(now))
      .first<{ held_micros: number }>();
    if (out) return { held: Number(out.held_micros), drew: amount, userId: r.user_id, available: available - amount };
  }
  const r = await db.prepare(`SELECT user_id, held_micros FROM wallet_month WHERE company_id = ? AND month = ?`).bind(companyId, month).first<{ user_id: string; held_micros: number }>();
  return { error: "empty", held: Number(r?.held_micros) || 0, userId: r?.user_id ?? null };
}

// ---------- The free allowance (pricing v3: pricing.ts) ----------

/** One draw of the account's monthly allowance (micro-dollars), and how
 *  close the cost may come to the included amount before the next */
export const ALLOWANCE = { chunk: 200_000, lowWater: 50_000 } as const;

/** One hold of the wallet (USD) and how close the cost may come to the limit
 *  before the next, for a company that cost this much this month: as much as
 *  it cost so far, from $0.20 up to WALLET.chunk. So a company that used a
 *  cent holds about $0.20, not $2, and an owner with many small companies
 *  doesn't have the whole wallet held while nearly nothing is spent. One
 *  that stays under a cent holds nothing (CompanyWallet.wants). */
export function holdStep(cost: number): { chunk: number; lowWater: number } {
  const chunk = Math.min(WALLET.chunk, Math.max(ALLOWANCE.chunk / 1e6, cost));
  return { chunk, lowWater: (chunk * WALLET.lowWater) / WALLET.chunk };
}

/**
 * Take up to `want` micro-dollars of the free allowance of the company's
 * owner (or of who pays for it: payer-of.ts)
 * for `month` (FREE_ALLOWANCE_USD per account, shared by its companies):
 * the company's included amount grows by what this returns. One
 * conditional statement takes it, so two companies (or two draws) at once
 * never pass the allowance; a draw that lost such a race tries once more.
 * 0: nothing left (or less than a cent).
 */
export async function drawAllowance(db: D1Database, companyId: string, month: string, want: number, now = Date.now(), payerOn = false): Promise<number> {
  const who = `(SELECT ${PAYER_SQL(payerOn)} FROM "company" c WHERE c.id = ?1)`;
  const max = microsOf(FREE_ALLOWANCE_USD);
  await db
    .prepare(
      `INSERT INTO allowance_month (user_id, month, used_micros, updated_at) SELECT ${PAYER_SQL(payerOn)}, ?2, 0, ?3 FROM "company" c WHERE c.id = ?1
       ON CONFLICT(user_id, month) DO NOTHING`
    )
    .bind(companyId, month, nowIso(now))
    .run();
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await db
      .prepare(`SELECT a.used_micros AS used FROM allowance_month a WHERE a.user_id = ${who} AND a.month = ?2`)
      .bind(companyId, month)
      .first<{ used: number }>();
    if (!r) return 0;
    const amount = Math.floor(Math.min(want, max - (Number(r.used) || 0)));
    if (amount < CENT) return 0;
    const out = await db
      .prepare(
        `UPDATE allowance_month SET used_micros = used_micros + ?3, updated_at = ?5
          WHERE user_id = ${who} AND month = ?2 AND used_micros + ?3 <= ?4
          RETURNING used_micros`
      )
      .bind(companyId, month, amount, max, nowIso(now))
      .first<{ used_micros: number }>();
    if (out) return amount;
  }
  return 0;
}

/** The account's allowance this month: used and left (USD). */
export async function allowanceOf(db: D1Database, userId: string, now = Date.now()): Promise<{ usd: number; usedUsd: number; leftUsd: number }> {
  const r = await db
    .prepare(`SELECT used_micros FROM allowance_month WHERE user_id = ? AND month = ?`)
    .bind(userId, monthOf(now))
    .first<{ used_micros: number }>()
    .catch(() => null);
  const used = usdOf(Number(r?.used_micros) || 0);
  return { usd: FREE_ALLOWANCE_USD, usedUsd: Math.round(used * 100) / 100, leftUsd: Math.round(Math.max(0, FREE_ALLOWANCE_USD - used) * 100) / 100 };
}

/** What the other companies with the same payer as this one cost this month
 *  (USD), as each last wrote it to D1 (usage.ts mirrorUsage, minutes old at
 *  most while it runs). What they drew of the allowance says less: each
 *  draws ahead of its use (ALLOWANCE), so many small companies empty it
 *  long before they used it. */
export async function othersUsed(db: D1Database, companyId: string, month: string, payerOn = false): Promise<number> {
  const payer = `(SELECT ${PAYER_SQL(payerOn)} FROM "company" c WHERE c.id = ?1)`;
  // (their own companies and the ones they ever paid for, by index: never every company's usage)
  const theirs = `SELECT id FROM "company" WHERE user_id = ${payer}${payerOn ? ` UNION SELECT company_id FROM company_payer WHERE user_id = ${payer}` : ""}`;
  const r = await db
    .prepare(
      `SELECT COALESCE(SUM(u.amount), 0) AS usd FROM "company" o CROSS JOIN company_usage u ON u.company_id = o.id AND u.month = ?2 AND u.app = '' AND u.metric = 'counted_usd'
        WHERE o.id IN (${theirs}) AND o.id != ?1 AND ${PAYER_SQL(payerOn, "o")} = ${payer}`
    )
    .bind(companyId, month)
    .first<{ usd: number }>();
  return Number(r?.usd) || 0;
}

/** What a month's `cost` (USD, with the mark-up: usage.ts costOf) takes from
 *  the wallet (micro-dollars): the part above the included amount; nothing
 *  while the whole month is under a cent (USAGE_FREE_UNDER). */
export const monthUse = (cost: number, included: number): number => (cost < USAGE_FREE_UNDER ? 0 : microsOf(Math.max(0, cost - included)));

/**
 * Book what the company used of its month's hold (`used`: the month's
 * cost above the included amount, micro-dollars) to the ledger: the part
 * not booked yet, never more than the hold. A compare-and-set on the
 * amount booked before, in one batch with its ledger row (keyed by it), so
 * a repeat or two at once book it once. Returns the amount booked now.
 */
export async function bookSpend(db: D1Database, o: { companyId: string; month: string; day: string; used: number; now?: number }): Promise<number> {
  const now = o.now ?? Date.now();
  const r = await db
    .prepare(`SELECT held_micros AS held, booked_micros AS booked FROM wallet_month WHERE company_id = ? AND month = ?`)
    .bind(o.companyId, o.month)
    .first<{ held: number; booked: number }>();
  if (!r) return 0;
  const booked = Number(r.booked) || 0;
  const target = Math.min(Math.max(0, Math.floor(o.used)), Number(r.held) || 0);
  if (target <= booked) return 0;
  const [, update] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, day, ref, note, created_at)
         SELECT user_id, 'spend', ?1, company_id, ?2, ?3, ?4, ?5 FROM wallet_month WHERE company_id = ?6 AND month = ?7 AND booked_micros = ?8`
      )
      .bind(-(target - booked), o.day, `spend:${o.companyId}:${o.month}:${booked}`, `apps ${o.month}`, nowIso(now), o.companyId, o.month, booked),
    db
      .prepare(`UPDATE wallet_month SET booked_micros = ?1, updated_at = ?2 WHERE company_id = ?3 AND month = ?4 AND booked_micros = ?5`)
      .bind(target, nowIso(now), o.companyId, o.month, booked)
  ]);
  return update?.meta?.changes ? target - booked : 0;
}

/** Who pays for the company now, and this month's row: whose name it is in
 *  and what was booked. */
export async function payerMonth(db: D1Database, companyId: string, month: string, on: boolean): Promise<{ owner: string; payer: string; row: { userId: string; booked: number; closed: boolean } | null } | null> {
  const r = await db
    .prepare(
      `SELECT c.user_id AS owner, ${PAYER_SQL(on)} AS payer, m.user_id AS row_user, m.booked_micros AS booked, m.closed AS closed
         FROM "company" c LEFT JOIN wallet_month m ON m.company_id = c.id AND m.month = ?2 WHERE c.id = ?1`
    )
    .bind(companyId, month)
    .first<{ owner: string; payer: string; row_user: string | null; booked: number | null; closed: number | null }>();
  return r ? { owner: r.owner, payer: r.payer, row: r.row_user ? { userId: r.row_user, booked: Number(r.booked) || 0, closed: r.closed === 1 } : null } : null;
}

/** A month goes on in another payer's name, after a last booking in the old
 *  one's: the rest of the old one's hold goes back, the new one starts with
 *  none, and base_micros is what others spent in it (what the new payer
 *  spent in it before counts against their limit). One statement, only
 *  while `from` has it and `to` pays; null: not done. A closed month (a
 *  handover: the new owner's wallet pays from the next one) opens again only
 *  with `reopen`. */
export async function moveMonth(db: D1Database, o: { companyId: string; month: string; from: string; to: string; on: boolean; reopen: boolean; now?: number }): Promise<{ booked: number } | null> {
  const r = await db
    .prepare(
      `UPDATE wallet_month SET user_id = ?4, held_micros = booked_micros,${o.reopen ? " closed = 0," : ""} updated_at = ?5,
              base_micros = MAX(0, booked_micros - COALESCE((SELECT -SUM(l.amount_micros) FROM wallet_ledger l
                WHERE l.user_id = ?4 AND l.company_id = ?1 AND l.kind = 'spend' AND l.ref >= 'spend:' || ?1 || ':' || ?2 || ':' AND l.ref < 'spend:' || ?1 || ':' || ?2 || ';'), 0))
        WHERE company_id = ?1 AND month = ?2 AND user_id = ?3 AND ?4 = ${PAYS({ on: o.on, based: true })}
        RETURNING booked_micros`
    )
    .bind(o.companyId, o.month, o.from, o.to, nowIso(o.now))
    .first<{ booked_micros: number }>();
  return r ? { booked: Number(r.booked_micros) || 0 } : null;
}

/** A month is over and booked for the last time: its unbooked hold goes back. */
export async function closeMonth(db: D1Database, companyId: string, month: string): Promise<void> {
  await db.prepare(`UPDATE wallet_month SET closed = 1, updated_at = ? WHERE company_id = ? AND month = ? AND closed = 0`).bind(nowIso(), companyId, month).run();
}

// ---------- Credits and debits (the webhook, the admin) ----------

/** A paid top-up or recharge (from Stripe's verified webhook or the
 *  recharge's own answer): credited once per PaymentIntent. True when it
 *  was credited now. */
export async function creditPayment(
  db: D1Database,
  o: { userId: string; kind: "topup" | "recharge"; cents: number; paymentIntent: string; note?: string; now?: number }
): Promise<boolean> {
  if (!(Number.isInteger(o.cents) && o.cents > 0) || !o.paymentIntent) return false;
  const now = o.now ?? Date.now();
  const [, ins] = await db.batch([
    ensureWalletStatement(db, o.userId, now),
    db
      .prepare(`INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(o.userId, o.kind, o.cents * CENT, `pi:${o.paymentIntent}`, o.paymentIntent, o.note ?? null, nowIso(now))
  ]);
  return !!ins?.meta?.changes;
}

/** A refund of a top-up or recharge (charge.refunded: what was refunded so
 *  far, cents): the part not debited yet, never more than was credited.
 *  paidCents: what the payment was; when it is more than the credit (VAT
 *  on top), the refund debits its share of the credit (refunded × credit
 *  / paid, rounded down). Null when the payment isn't a wallet payment or
 *  nothing is new. */
export async function debitRefund(db: D1Database, o: { paymentIntent: string; charge: string; refundedCents: number; paidCents?: number; now?: number }): Promise<{ userId: string; micros: number } | null> {
  const cum = Math.max(0, Math.floor(o.refundedCents)) * CENT;
  const paid = Math.max(0, Math.floor(o.paidCents || 0)) * CENT;
  if (!o.paymentIntent || !cum) return null;
  const share = "(CASE WHEN ?5 > c.amount_micros THEN CAST((?3 * c.amount_micros) / ?5 AS INTEGER) ELSE ?3 END)";
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, note, created_at)
       SELECT c.user_id, 'refund', -(MIN(${share}, c.amount_micros) - d.done), 'refund:' || ?2 || ':' || ?3, ?1, 'refunded at Stripe', ?4
         FROM (SELECT user_id, amount_micros FROM wallet_ledger WHERE ref = 'pi:' || ?1) c,
              (SELECT COALESCE(-SUM(amount_micros), 0) AS done FROM wallet_ledger WHERE stripe_id = ?1 AND kind = 'refund') d
        WHERE MIN(${share}, c.amount_micros) > d.done
       RETURNING user_id, amount_micros`
    )
    .bind(o.paymentIntent, o.charge, cum, nowIso(o.now), paid)
    .first<{ user_id: string; amount_micros: number }>();
  return r ? { userId: r.user_id, micros: -Number(r.amount_micros) } : null;
}

/** A dispute on a top-up or recharge: its amount is debited at once (once
 *  per dispute), never more than was credited less what was refunded and
 *  disputed of it already; won (or an inquiry closed with a warning), it is
 *  credited back (once). paidCents: what the payment was; with VAT on top
 *  of the credit, the dispute debits its share of the credit (disputed ×
 *  credit / paid, rounded down). */
export async function debitDispute(db: D1Database, o: { paymentIntent: string; dispute: string; cents: number; paidCents?: number; now?: number }): Promise<{ userId: string } | null> {
  const share = "(CASE WHEN ?5 > c.amount_micros THEN CAST((?3 * c.amount_micros) / ?5 AS INTEGER) ELSE ?3 END)";
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, note, created_at)
       SELECT c.user_id, 'dispute', -MIN(${share}, c.amount_micros - d.done), 'dispute:' || ?2, ?1, 'disputed at Stripe', ?4
         FROM (SELECT user_id, amount_micros FROM wallet_ledger WHERE ref = 'pi:' || ?1) c,
              (SELECT COALESCE(-SUM(amount_micros), 0) AS done FROM wallet_ledger WHERE stripe_id = ?1 AND kind IN ('refund', 'dispute')) d
        WHERE c.amount_micros - d.done > 0 AND ?3 > 0
       RETURNING user_id`
    )
    .bind(o.paymentIntent, o.dispute, Math.max(0, Math.floor(o.cents)) * CENT, nowIso(o.now), Math.max(0, Math.floor(o.paidCents || 0)) * CENT)
    .first<{ user_id: string }>();
  return r ? { userId: r.user_id } : null;
}
export async function creditDisputeWon(db: D1Database, o: { dispute: string; now?: number }): Promise<{ userId: string } | null> {
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, note, created_at)
       SELECT user_id, 'dispute_won', -amount_micros, 'dispute_won:' || ?1, stripe_id, 'dispute won', ?2 FROM wallet_ledger WHERE ref = 'dispute:' || ?1
       RETURNING user_id`
    )
    .bind(o.dispute, nowIso(o.now))
    .first<{ user_id: string }>();
  return r ? { userId: r.user_id } : null;
}

/**
 * A charge for a resold service that isn't apps' usage (phone.ts: a phone
 * number's month, a day's calls and texts), booked straight to the ledger
 * as kind `kind`, keyed by `ref` (a repeat books nothing). `prepaid`: only
 * when the available balance (less every open hold) covers it, checked in
 * the statement that books it, as a hold is; without it the charge is
 * booked whatever is left (usage that already happened: the balance may go
 * below zero, and the caller stops the service). A negative amount is a
 * credit back (a refund of a charge that failed), always booked.
 * `seen`: a charge worked out from the rows whose ref starts with `prefix`
 * (x-costs.ts chargeXReads) is booked only while there are still `rows` of
 * them, checked in the same statement (the ledger is append-only).
 * "charged", "dup" (that ref was booked before) or "short" (with `seen`
 * also: a row came in between).
 */
export async function chargeWallet(
  db: D1Database,
  o: { userId: string; companyId: string; kind: string; micros: number; ref: string; note: string; day?: string; prepaid: boolean; now?: number; seen?: { prefix: string; rows: number } }
): Promise<"charged" | "dup" | "short"> {
  const micros = Math.round(o.micros);
  if (!micros) return "dup";
  const amount = -micros;
  const guard = o.prepaid && micros > 0 ? `WHERE ${BALANCE("?1")} - ${RESERVED("?1")} >= ?9` : `WHERE ?9 = ?9`;
  const still = o.seen ? ` AND (SELECT COUNT(*) FROM wallet_ledger WHERE ref >= ?10 AND ref < ?11) = ?12` : "";
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, day, ref, note, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 ${guard}${still}`
    )
    .bind(o.userId, o.kind, amount, o.companyId, o.day ?? null, o.ref, o.note.slice(0, 300), nowIso(o.now), micros, ...(o.seen ? [o.seen.prefix, `${o.seen.prefix}~`, o.seen.rows] : []))
    .run();
  if (r.meta?.changes) return "charged";
  const had = await db.prepare(`SELECT 1 AS x FROM wallet_ledger WHERE ref = ?`).bind(o.ref).first();
  return had ? "dup" : "short";
}

/** Why an admin adjustment is refused (admin.ts), or null: a number of
 *  whole cents, not 0, at most $1,000 either way, with a reason. */
export function adjustmentError(usd: unknown, reason: string): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || Math.round(usd * 100) === 0 || Math.abs(usd) > 1000) return "usd: a number of at least a cent, not 0, at most 1000 either way (+ credits, - debits)";
  if (reason.trim().length < 3) return "reason: why (kept in the ledger and the audit log)";
  return null;
}

/** The admin's adjustment (admin.ts, audited there): credit or debit, with
 *  the reason and who did it. */
export async function adjustWallet(db: D1Database, o: { userId: string; usd: number; reason: string; actor: string; now?: number }): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  const now = o.now ?? Date.now();
  await db.batch([
    ensureWalletStatement(db, o.userId, now),
    db
      .prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, note, actor, created_at) VALUES (?, 'adjustment', ?, ?, ?, ?, ?)`)
      .bind(o.userId, microsOf(o.usd), `adj:${id}`, o.reason.slice(0, 300), o.actor.slice(0, 120), nowIso(now))
  ]);
  return { id };
}

/**
 * Credit is valid WALLET.validMonths after it was added (credit added
 * before WALLET.validFrom counts as added then): what is left of credit
 * older than that is booked as expiry. Spending uses the oldest
 * credit first, and so do the holds companies have now (they are spending
 * that will be booked), so neither is counted against newer credit. Daily
 * (worker.ts cron); once a day per user (its ref has the day); only users
 * with something to expire. Per lot (credit-lots.ts): a refund takes
 * from its own payment's lot, bonus credit is spent like the rest.
 */
export async function expireCredits(db: D1Database, now = Date.now(), env?: { PRICING_V3_BILLING_FROM?: string }): Promise<number> {
  const rule = expiryRule(env, now);
  // Lots added (or counted from) before this may have expired
  const d = new Date(now);
  const cutoff = nowIso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - rule.validMonths, d.getUTCDate() + 1));
  if (rule.floor && rule.floor >= cutoff) return 0;
  // Users with old credit possibly left, not booked today yet
  const users = await expiryCandidates(db, rule, cutoff, {
    minMicros: CENT,
    limit: 2000,
    extra: `AND user_id NOT IN (SELECT user_id FROM wallet_ledger WHERE kind = 'expiry' AND ref LIKE '%:${dayOf(now)}')`
  });
  let n = 0;
  for (const user_id of users) {
    const micros = expiredLeft(await lotsOf(db, user_id, rule), now);
    if (micros < CENT) continue;
    const out = await db
      .prepare(`INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, ref, note, created_at) VALUES (?, 'expiry', ?, ?, ?, ?)`)
      .bind(user_id, -Math.floor(micros), `expiry:${user_id}:${dayOf(now)}`, `credit older than ${rule.validMonths} months`, nowIso(now))
      .run();
    if (out.meta?.changes) n++;
  }
  return n;
}

/** Credit that expires in the next 30 days (the rule in effect), for the
 *  wallet tool and whoami; null when none. */
export async function expiringView(db: D1Database, userId: string, env: { PRICING_V3_BILLING_FROM?: string }, now = Date.now()): Promise<{ usd: number; firstOn: string; validMonths: number } | null> {
  const rule = expiryRule(env, now);
  // Nothing old enough to expire within 30 days: no ledger walk
  const d = new Date(now);
  const cutoff = nowIso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - rule.validMonths, d.getUTCDate() + 31));
  if (rule.floor && rule.floor >= cutoff) return null;
  if (!(await expiryCandidates(db, rule, cutoff, { minMicros: CENT, limit: 1, userId }).catch(() => [])).length) return null;
  const soon = expiringSoon(await lotsOf(db, userId, rule).catch(() => []), now);
  if (soon.micros < CENT || !soon.first) return null;
  return { usd: Math.round(soon.micros / CENT) / 100, firstOn: soon.first.slice(0, 10), validMonths: rule.validMonths };
}

// ---------- Settings (the tools) ----------

/** Set a company's wallet cap (cents). The apps stop at the new cap at
 *  once (the budget uses the lower of hold and cap, and no draw passes the
 *  cap), but the hold itself is left as it is: part of it may be used and
 *  not booked yet, and shrinking it here would let that go unpaid. The
 *  company DO trims it to the cap right after its next booking (trimHold). */
export async function setCompanyCap(db: D1Database, userId: string, companyId: string, cents: number, now = Date.now()): Promise<void> {
  await db
    .prepare(
      `INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(company_id) DO UPDATE SET cap_cents = excluded.cap_cents, user_id = excluded.user_id, updated_at = excluded.updated_at`
    )
    .bind(companyId, userId, cents, nowIso(now))
    .run();
}

/** Right after a booking (the company DO, which knows what was used): a
 *  hold above the company's cap goes back down to it, never below what was
 *  booked. Safe there: the apps were limited to the lower of hold and cap,
 *  so what they used is booked or within the cap. */
export async function trimHold(db: D1Database, companyId: string, month: string, now = Date.now(), payer: PayerMode = OWNER_PAYS): Promise<void> {
  await db
    .prepare(`UPDATE wallet_month SET held_micros = MAX(booked_micros, ${CAP("?1", payer)}), updated_at = ?3 WHERE company_id = ?1 AND month = ?2 AND closed = 0 AND held_micros > ${CAP("?1", payer)}`)
    .bind(companyId, month, nowIso(now))
    .run();
}

/** A deleted company: whatever it still holds goes back (after its final
 *  booking, CompanyWallet.book final). */
export function closeCompanyWalletStatement(db: D1Database, companyId: string, now = Date.now()): D1PreparedStatement {
  return db.prepare(`UPDATE wallet_month SET closed = 1, updated_at = ? WHERE company_id = ? AND closed = 0`).bind(nowIso(now), companyId);
}

/** Auto-recharge settings (the ones given), the wallet row made if needed. */
export async function setAutoRecharge(
  db: D1Database,
  userId: string,
  p: { on?: boolean; belowCents?: number; amountCents?: number; monthMaxCents?: number },
  now = Date.now()
): Promise<void> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (p.on !== undefined) (sets.push("auto_on = ?"), args.push(p.on ? 1 : 0));
  if (p.belowCents !== undefined) (sets.push("auto_below_cents = ?"), args.push(p.belowCents));
  if (p.amountCents !== undefined) (sets.push("auto_amount_cents = ?"), args.push(p.amountCents));
  if (p.monthMaxCents !== undefined) (sets.push("auto_month_max_cents = ?"), args.push(p.monthMaxCents));
  sets.push("updated_at = ?");
  args.push(nowIso(now));
  await db.batch([ensureWalletStatement(db, userId, now), db.prepare(`UPDATE wallet SET ${sets.join(", ")} WHERE user_id = ?`).bind(...args, userId)]);
}

// ---------- The view (the wallet tool, the admin) ----------

export interface LedgerRow {
  id: number;
  kind: string;
  amount_micros: number;
  company_id: string | null;
  day: string | null;
  ref: string;
  stripe_id: string | null;
  note: string | null;
  actor: string | null;
  created_at: string;
}

export async function ledgerRows(db: D1Database, userId: string, limit = 10): Promise<LedgerRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM wallet_ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?`)
    .bind(userId, Math.max(1, Math.min(500, limit)))
    .all<LedgerRow>();
  return results ?? [];
}

/** The founder's wallet in short: balance, held and available, this month
 *  per company (from the company DOs' last mirror to D1, usage.ts
 *  mirrorUsage), auto-recharge, the recent ledger. `allowed`: wallet
 *  spending is on (raiseAllowed). paidBy: companies someone in the team
 *  pays for (payer.ts): their email and the use, not this wallet's. */
export async function walletView(db: D1Database, userId: string, o: { allowed: boolean; now?: number; ledger?: number; paidBy?: Map<string, string> }) {
  const now = o.now ?? Date.now();
  const month = monthOf(now);
  const [nums, settings, recharged, auto, companies, ledger] = await Promise.all([
    walletNumbers(db, userId),
    walletSettings(db, userId),
    rechargedThisMonth(db, userId, now),
    autoChargeOf(db, userId),
    db
      .prepare(
        `SELECT c.id, c.slug, c.active,
                (SELECT cap_cents FROM wallet_company w WHERE w.company_id = c.id) AS cap_cents,
                (SELECT held_micros FROM wallet_month m WHERE m.company_id = c.id AND m.month = ?2) AS held,
                (SELECT amount FROM company_usage u WHERE u.company_id = c.id AND u.month = ?2 AND u.app = '' AND u.metric = 'cap_usd') AS included,
                (SELECT amount FROM company_usage u WHERE u.company_id = c.id AND u.month = ?2 AND u.app = '' AND u.metric = 'counted_usd') AS counted,
                (SELECT amount FROM company_usage u WHERE u.company_id = c.id AND u.month = ?2 AND u.app = '' AND u.metric = 'cost_usd') AS cost,
                (SELECT amount FROM company_usage u WHERE u.company_id = c.id AND u.month = ?2 AND u.app = '' AND u.metric = 'wallet_usd') AS wallet
           FROM "company" c WHERE c.user_id = ?1 ORDER BY COALESCE(c.last_used_at, c.created_at) DESC LIMIT 50`
      )
      .bind(userId, month)
      .all<{ id: string; slug: string; active: number | null; cap_cents: number | null; held: number | null; included: number | null; counted: number | null; cost: number | null; wallet: number | null }>(),
    ledgerRows(db, userId, o.ledger ?? 10)
  ]);
  const slugOf = new Map((companies.results ?? []).map((c) => [c.id, c.slug]));
  const cents = (n: number) => Math.round(n * 100) / 100;
  return {
    balanceUsd: cents(usdOf(nums.balance)),
    heldUsd: cents(usdOf(nums.reserved)),
    availableUsd: cents(usdOf(nums.available)),
    spending: o.allowed
      ? "on: above each paid company's included amount, up to its cap"
      : "paused: OpenPolsia's daily check of app usage is behind, a fault on our side (its team was told), so apps stop at the included amount for now. Credit stays.",
    month,
    companies: (companies.results ?? []).map((c) => {
      const paid = auto.ready;
      // (no usage mirrored yet: nothing drawn of the account's allowance)
      const included = Number(c.included ?? (paid ? 0 : USAGE_CAPS.free));
      const counted = Number(c.counted ?? c.cost ?? 0);
      const other = o.paidBy?.get(c.id);
      if (other) return { company: c.slug, paidBy: other, usedUsd: cents(counted) };
      return {
        company: c.slug,
        plan: paid ? "paid" : "free",
        includedUsd: cents(included),
        includedUsedUsd: cents(Math.min(counted, included)),
        ...(paid
          ? {
              walletUsedUsd: cents(Number(c.wallet ?? Math.max(0, counted - included))),
              walletCapUsd: c.cap_cents === null ? WALLET.capDefault : c.cap_cents / 100,
              walletHeldUsd: cents(usdOf(Number(c.held) || 0))
            }
          : {})
      };
    }),
    autoRecharge: {
      on: settings.autoOn,
      belowUsd: settings.belowCents / 100,
      amountUsd: settings.amountCents / 100,
      monthMaxUsd: settings.monthMaxCents / 100,
      rechargedThisMonthUsd: cents(usdOf(recharged)),
      card: settings.card,
      ...(settings.inflight ? { inFlight: true } : {})
    },
    ledger: ledger.map((l) => ({
      at: l.created_at.slice(0, 16).replace("T", " "),
      kind: l.kind,
      usd: Math.round(usdOf(l.amount_micros) * 10000) / 10000,
      ...(l.company_id ? { company: slugOf.get(l.company_id) || l.company_id } : {}),
      ...(l.day ? { day: l.day } : {})
    }))
  };
}

// ---------- The company DO's side ----------

export interface CompanyWalletDeps {
  usage: CompanyUsage;
  db: () => D1Database | undefined;
  companyId: () => Promise<string>;
  /** Pricing v3 on (the grace's overdraft: drawHold) */
  v3?: () => boolean;
  /** Pricing v3: the owner's account is paused (billing-cycle.ts: the
   *  grace ended, or past the monthly limit + 10%): no new holds */
  paused?: () => Promise<boolean>;
  /** After a draw (empty: it found nothing): the owner's side in the
   *  background (auto-recharge, the wallet-low email; wallet-stripe.ts) */
  afterDraw?: (userId: string, empty: boolean) => void;
  /** Someone in the team may pay instead of the owner (payer-of.ts
   *  payersReady). Throws when D1 can't say. */
  payers?: () => Promise<boolean>;
}

/**
 * The wallet as one company DO sees it (CompanyApps.usageStatus): what it
 * holds this month, its cap and whether the balance is below zero, as last
 * read from D1 (kept in usage_setting, "wallet:" keys, so a restart keeps
 * the limit); draws a hold as the cost nears the limit; books what was used
 * once a day.
 */
export class CompanyWallet {
  private checked = 0;
  /** When D1 last had trouble with a draw (0: the last one had an answer) */
  private failedAt = 0;
  constructor(private d: CompanyWalletDeps) {}

  // "skip:<month>": what the company used that nobody is charged for
  // (micro-dollars): under an old plan that ended in the month (keepIncluded),
  // or what an old payer's hold didn't cover. It widens the budget and is
  // never booked.
  //
  // --- Another payer than the owner (payer-of.ts). "payer": who pays as
  // this company last knew, only once it wasn't (only) the owner. A new
  // payer pays only what is used after they took over.

  /** When who pays was last asked; a draw found it changed */
  private payerAt = 0;
  private moved = false;
  private settling: Promise<boolean> | null = null;
  private skip(month: string): number {
    return Number(this.d.usage.walletValue(`skip:${month}`)) || 0;
  }
  skipUsd(month: string): number {
    return usdOf(this.skip(month));
  }
  private async mode(): Promise<PayerMode> {
    const on = (await this.d.payers?.()) ?? false;
    return { on, based: on || this.d.usage.walletValue("payer") !== "" };
  }

  /** Who pays may have changed (a change was made, the mirror): the next
   *  status asks. */
  askPayer() {
    this.moved = true;
  }
  /** Ask now (settle): after askPayer or a draw that found a change, else
   *  every WALLET.checkMs and only for a company that had another payer. */
  payerDue(now = Date.now()): boolean {
    if (!this.d.payers) return false;
    return this.moved || (this.d.usage.walletValue("payer") !== "" && now - this.payerAt >= WALLET.checkMs);
  }

  /** Someone else than the owner pays now, as this company last knew */
  othersPay(): boolean {
    return this.d.usage.walletValue("payer_other") === "1";
  }

  /** An old plan ended in the month: what was used under its included amount
   *  (noted before the plans went, 18 Dec 2026: "included_plan:<month>")
   *  stays free. Skip grows, so that what was billed until now stays what it
   *  was. Before any draw. Only for such an amount: without one (a card
   *  added or taken off, auto-recharge) nothing was promised.
   *  "billed:<month>": the most that was billed before a plan began that
   *  month, so its end doesn't give that back as credit for later use.
   *  Nothing writes either key any more: this can go once December 2026 is
   *  over. */
  keepIncluded(month: string, included: number, costOf: (month: string, included: number) => number) {
    const u = this.d.usage;
    const noted = Number(u.walletValue(`included:${month}`) || NaN);
    if (!(included < noted && u.walletValue(`included_plan:${month}`) === "1")) return;
    const over = (inc: number) => microsOf(Math.max(0, costOf(month, inc) - inc));
    const billed = Math.max(Number(u.walletValue(`billed:${month}`)) || 0, over(noted) - this.skip(month));
    u.setWalletValue(`skip:${month}`, String(Math.max(0, over(included) - billed)));
    this.noteIncluded(month, included);
  }

  /** Follow a change of who pays. What was used until now is booked to who
   *  paid (within their hold), the month goes on in the new payer's name
   *  (moveMonth), and what stays open is nobody's (skip). Each step can be
   *  repeated: cut off anywhere, the next call finishes it. `included`: the
   *  month's included amount now. True when something changed. */
  settle(month: string, now: number, included: number, costOf: (month: string, included: number) => number): Promise<boolean> {
    return (this.settling ??= this.settleNow(month, now, included, costOf)
      .catch((e) => {
        console.error("wallet: payer not settled", String(e).slice(0, 200));
        // (asked again with the next status)
        this.moved = true;
        return false;
      })
      .finally(() => (this.settling = null)));
  }

  private async settleNow(month: string, now: number, included: number, costOf: (month: string, included: number) => number): Promise<boolean> {
    const u = this.d.usage;
    const db = this.d.db();
    if (!db) return false;
    const on = (await this.d.payers?.()) ?? false;
    const key = u.walletValue("payer");
    if (!on && !key) {
      this.moved = false;
      return false;
    }
    const companyId = await this.d.companyId();
    const s = await payerMonth(db, companyId, month, on);
    if (!s) return false;
    this.payerAt = now;
    this.moved = false;
    if (this.othersPay() !== (s.payer !== s.owner)) u.setWalletValue("payer_other", s.payer !== s.owner ? "1" : null);
    if (!key && s.payer === s.owner) return false;
    if (key === s.payer && (!s.row || s.row.userId === s.payer)) return false;
    // Both at one moment: what is used from here on is the new payer's
    const over = (inc: number) => microsOf(Math.max(0, costOf(month, inc) - inc));
    const noted = u.walletValue(`included:${month}`);
    // (under a cent the old payer pays nothing; it is in `total`, so the new one doesn't pay it either, but for its mark-up once the month passes a cent: at most $0.001)
    const before = noted === "" ? 0 : monthUse(costOf(month, Number(noted) || 0), Number(noted) || 0) - this.skip(month);
    const total = over(included);
    let booked = s.row?.booked ?? 0;
    if (s.row && s.row.userId !== s.payer) {
      if (!s.row.closed) await bookSpend(db, { companyId, month, day: dayOf(now), used: before, now });
      const out = await moveMonth(db, { companyId, month, from: s.row.userId, to: s.payer, on, reopen: s.payer !== s.owner, now });
      if (!out) {
        // (changed again meanwhile: the next status looks again)
        this.moved = true;
        return false;
      }
      booked = out.booked;
    }
    u.setWalletValue(`skip:${month}`, String(Math.max(0, total - booked)));
    u.setWalletValue("payer", s.payer);
    u.setWalletValue("empty_at", null);
    this.noteIncluded(month, included);
    u.startedOver(month);
    await this.refresh(month, true, now);
    return true;
  }

  /** The last draw failed on D1, less than WALLET.retryMs ago: whether the
   *  wallet can pay isn't known, so it must not stop the apps. */
  unsure(now = Date.now()): boolean {
    return now - this.failedAt < WALLET.retryMs;
  }

  /** The last draw failed, and not because D1 had trouble (a constraint, a
   *  bug): nothing was granted, so the apps stop as with an empty wallet,
   *  but for another reason. Tried again after WALLET.retryMs. */
  broken(): boolean {
    return this.d.usage.walletValue("broken") === "1";
  }

  /** The wallet's part of the budget now (no D1). */
  limit(month: string, allowed: boolean, now = Date.now()): WalletLimit {
    const u = this.d.usage;
    const held = u.walletValue("held_month") === month ? usdOf(Number(u.walletValue("held"))) : 0;
    const cap = u.walletValue("cap");
    return {
      held,
      cap: cap === "" ? WALLET.capDefault : Number(cap) / 100,
      allowed,
      frozen: u.walletValue("frozen") === "1",
      empty: now - (Number(u.walletValue("empty_at")) || 0) < WALLET.retryMs
    };
  }

  /** The included amount the budget used for a month (booking uses it). Once
   *  it changes, it is no old plan's any more (keepIncluded). */
  noteIncluded(month: string, included: number) {
    const u = this.d.usage;
    if (u.walletValue(`included:${month}`) === String(included)) return;
    u.setWalletValue(`included:${month}`, String(included));
    if (u.walletValue(`included_plan:${month}`)) u.setWalletValue(`included_plan:${month}`, null);
  }

  private store(month: string, s: { held?: number; capCents?: number; available?: number }) {
    const u = this.d.usage;
    if (s.held !== undefined) {
      u.setWalletValue("held_month", month);
      u.setWalletValue("held", String(Math.max(0, Math.round(s.held))));
    }
    if (s.capCents !== undefined) u.setWalletValue("cap", String(s.capCents));
    if (s.available !== undefined) {
      u.setWalletValue("frozen", s.available < 0 ? "1" : "0");
      // (the storage guard: what the owner's credit can still pay, apps.ts)
      u.setWalletValue("available", String(Math.round(s.available)));
    }
  }

  /** The owner's available credit as last read (USD), or null: never read. */
  available(): number | null {
    const v = this.d.usage.walletValue("available");
    return v === "" || v === null || v === undefined ? null : usdOf(Number(v));
  }

  /** Read D1's view again: every WALLET.checkMs while it matters, or now
   *  (force: a top-up, a new cap). A failed read keeps what was known. */
  async refresh(month: string, force = false, now = Date.now()): Promise<void> {
    if (!force && now - this.checked < WALLET.checkMs) return;
    const db = this.d.db();
    if (!db) return;
    this.checked = now;
    try {
      const s = await companyWalletState(db, await this.d.companyId(), month, { v3: this.d.v3?.() ?? false, now, payer: await this.mode() });
      // Frozen when the available credit is below zero: only after a debit
      // (a refund, a dispute, an adjustment), never by draws
      this.store(month, { held: s.held, capCents: s.capCents, available: s.available });
      if (force) this.d.usage.setWalletValue("empty_at", null);
      this.failedAt = 0;
    } catch (e) {
      console.error("wallet: not read", String(e).slice(0, 200));
      // Again in a minute, not after checkMs
      this.checked = now - WALLET.checkMs + WALLET.retryMs;
    }
  }

  /** Whether the budget should draw now: the wallet can give more and the
   *  cost is close to the limit (holdStep). Never while the company stays
   *  under a cent this month (USAGE_FREE_UNDER): that is free and a limit of
   *  0 doesn't stop it (usage.ts status). What it stores now counts to the
   *  month's end: files alone may pass the cent after the month's last look,
   *  and without a hold nothing could be booked then. The status that finds the cent
   *  reached draws before it is counted against the limit (apps.ts
   *  usageStatus). (Jan, 27 Dec 2026: idle companies, and those with a few
   *  stored files, held $0.20 each until their month closed.) */
  wants(st: UsageStatus, now = Date.now()): boolean {
    const paid = () => st.cost >= USAGE_FREE_UNDER || st.cost + this.d.usage.storageRate() * Math.max(0, nextMonthStart(now) - now) >= USAGE_FREE_UNDER;
    return !!st.wallet?.drawable && !this.unsure(now) && st.cost >= st.cap - holdStep(st.cost).lowWater && paid();
  }

  /** Draw a hold: enough to get a step (holdStep) above the cost, within the
   *  cap. True when the limit grew. Only D1 in trouble leaves it open
   *  whether the wallet can pay (unsure); any other failure is a no. */
  async draw(st: UsageStatus, now = Date.now()): Promise<boolean> {
    const w = st.wallet;
    const db = this.d.db();
    if (!w || !db) return false;
    const want = Math.min(w.cap - w.held, Math.max(0, st.cost - st.cap) + holdStep(st.cost).chunk);
    try {
      // Pricing v3: a paused account draws nothing more (its apps stop at
      // their hold, as with an empty wallet; resumes once paid or raised)
      const mode = await this.mode();
      // Someone else pays than this company knows: settled first (usageStatus)
      if (mode.on) {
        const s = await payerMonth(db, await this.d.companyId(), st.month, true);
        if (s && s.payer !== (this.d.usage.walletValue("payer") || s.owner)) {
          this.moved = true;
          return false;
        }
      }
      if ((mode.on || this.d.v3?.()) && (await this.d.paused?.())) {
        this.d.usage.setWalletValue("empty_at", String(now));
        return false;
      }
      const out = await drawHold(db, await this.d.companyId(), st.month, microsOf(want), now, this.d.v3?.() ?? false, mode);
      this.failedAt = 0;
      if ("error" in out && out.error === "moved") {
        this.moved = true;
        return false;
      }
      if (this.broken()) this.d.usage.setWalletValue("broken", null);
      this.store(st.month, { held: out.held, ...("available" in out ? { available: out.available } : {}) });
      if ("error" in out) {
        this.d.usage.setWalletValue("empty_at", String(now));
        if (out.userId && out.error === "empty") this.d.afterDraw?.(out.userId, true);
        return false;
      }
      this.d.usage.setWalletValue("empty_at", null);
      this.d.afterDraw?.(out.userId, false);
      return true;
    } catch (e) {
      console.error("wallet: draw failed", String(e).slice(0, 200));
      if (isDbTrouble(e)) this.failedAt = now;
      else {
        this.d.usage.setWalletValue("broken", "1");
        this.d.usage.setWalletValue("empty_at", String(now));
      }
      return false;
    }
  }

  /**
   * Book what the wallet paid (once a UTC day): for every open month of
   * this company in D1, its cost (`costOf`: as the budget counts it, with
   * the mark-up above the included amount it is given) above the included
   * amount the budget used then, never more than its hold.
   * A month that ended more than WALLET.closeDays ago is booked a last time
   * and closed. `final` (the company is deleted): every open month is booked
   * now and closed, whatever the day. `keepNotes` (it goes to the trash):
   * booked only; it closes with the company's row (company-trash.ts), and
   * opened again it goes on where it was.
   */
  async book(now: number, costOf: (month: string, included: number) => number, includedNow: number, final = false, keepNotes = false): Promise<void> {
    const u = this.d.usage;
    const today = dayOf(now);
    if (!final && u.walletValue("booked_day") === today) return;
    // Never drew or read the wallet: no hold in D1 to book
    if (u.walletValue("held_month") === "") return;
    const db = this.d.db();
    if (!db) return;
    try {
      const companyId = await this.d.companyId();
      const mode = await this.mode();
      const { results } = await db.prepare(`SELECT month FROM wallet_month WHERE company_id = ? AND closed = 0 ORDER BY month`).bind(companyId).all<{ month: string }>();
      const current = monthOf(now);
      for (const { month } of results ?? []) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        // The included amount the budget used then; one noted as 0 (pricing
        // v3: the account's allowance was used up) is a real 0
        const noted = u.walletValue(`included:${month}`);
        const included = noted !== "" && Number.isFinite(Number(noted)) ? Number(noted) : month === current ? includedNow : 0;
        // Without the included amount of a month (never seen here) nothing
        // is booked: never more than was surely used
        if (!(included > 0) && noted === "") {
          if (month < current) await closeMonth(db, companyId, month);
          continue;
        }
        const ended = month < current;
        const end = nextMonthStart(Date.parse(month + "-01T00:00:00Z"));
        const day = ended ? dayOf(end - 1) : dayOf(now - 86400_000) < `${month}-01` ? `${month}-01` : dayOf(now - 86400_000);
        await bookSpend(db, { companyId, month, day, used: monthUse(costOf(month, included), included) - this.skip(month), now });
        if (final || (ended && now >= end + WALLET.closeDays * 86400_000)) {
          if (keepNotes) continue;
          await closeMonth(db, companyId, month);
          u.setWalletValue(`included:${month}`, null);
          for (const k of ["skip", "included_plan", "billed"]) if (u.walletValue(`${k}:${month}`) !== "") u.setWalletValue(`${k}:${month}`, null);
        } else {
          // A cap lowered since the draw: the hold above it goes back now
          // that what was used is booked
          await trimHold(db, companyId, month, now, mode);
        }
      }
      if (!final) u.setWalletValue("booked_day", today);
    } catch (e) {
      console.error("wallet: booking failed", String(e).slice(0, 200));
      if (final) throw e;
    }
  }
}

// ---------- The admin (admin.ts, /admin/metrics) ----------

/** All wallets in short: totals, this month's money in and out, the
 *  wallets with the most credit, and the last ledger rows. */
export async function walletOverview(db: D1Database, o: { limit?: number; now?: number } = {}) {
  const now = o.now ?? Date.now();
  const from = nowIso(monthStart(now));
  const [totals, month, wallets, recent] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(DISTINCT user_id) AS wallets, COALESCE(SUM(amount_micros), 0) AS balance,
                (SELECT COALESCE(SUM(MAX(held_micros - booked_micros, 0)), 0) FROM wallet_month WHERE closed = 0) AS held
           FROM wallet_ledger`
      )
      .first<{ wallets: number; balance: number; held: number }>(),
    db.prepare(`SELECT kind, COUNT(*) AS n, COALESCE(SUM(amount_micros), 0) AS micros FROM wallet_ledger WHERE created_at >= ? GROUP BY kind ORDER BY kind`).bind(from).all<{ kind: string; n: number; micros: number }>(),
    db
      .prepare(
        `SELECT l.user_id, u.email, SUM(l.amount_micros) AS balance, MAX(l.created_at) AS last
           FROM wallet_ledger l LEFT JOIN "user" u ON u.id = l.user_id GROUP BY l.user_id ORDER BY balance DESC LIMIT ?`
      )
      .bind(Math.max(1, Math.min(500, o.limit ?? 50)))
      .all<{ user_id: string; email: string | null; balance: number; last: string }>(),
    db
      .prepare(
        `SELECT l.id, l.kind, l.amount_micros, l.created_at, l.day, u.email, c.slug, l.actor, l.note
           FROM wallet_ledger l LEFT JOIN "user" u ON u.id = l.user_id LEFT JOIN "company" c ON c.id = l.company_id
          ORDER BY l.id DESC LIMIT 20`
      )
      .all<{ id: number; kind: string; amount_micros: number; created_at: string; day: string | null; email: string | null; slug: string | null; actor: string | null; note: string | null }>()
  ]);
  return {
    wallets: Number(totals?.wallets) || 0,
    balanceUsd: usdOf(Number(totals?.balance) || 0),
    heldUsd: usdOf(Number(totals?.held) || 0),
    thisMonth: (month.results ?? []).map((r) => ({ kind: r.kind, n: r.n, usd: usdOf(r.micros) })),
    top: (wallets.results ?? []).map((w) => ({ userId: w.user_id, email: w.email, balanceUsd: usdOf(w.balance), lastAt: w.last })),
    recent: (recent.results ?? []).map((r) => ({ id: r.id, at: r.created_at, email: r.email, kind: r.kind, usd: usdOf(r.amount_micros), company: r.slug, day: r.day, actor: r.actor, note: r.note }))
  };
}
