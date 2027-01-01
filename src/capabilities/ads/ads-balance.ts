// The money of ad campaigns (Firmkit company files: plans/social-and-ads.md,
// research/ads-legal.md). A founder has ONE balance, their usage credit
// (payments/wallet.ts), and it is the only way to pay for ads (Jan, 20 Dec
// 2026; the separate ad top-up by iDEAL, bank transfer or card is gone).
// The ledger here (ad_balance_ledger, per company and owner) is ours: what
// campaigns set aside of it, and what they gave back.
//
// - payCampaign: at launch, the campaign's total cap (network spend + fee)
//   leaves the founder's balance and is reserved, in one D1
//   transaction. Only credit they paid for, at least ADS.holdDays old,
//   within the limit that rises with history (a card payment can be charged
//   back for 120 days; our own company has a fixed limit, AD_OWN_CAP);
//   only for accounts with the BV (it sells the ads).
// - returnUnused: what a closed campaign didn't use goes back to the
//   founder's balance, at once and by itself; what that missed, the cron
//   brings back (sweepUnused). None while frozen (sanctions).
// - VAT: paid once, when the credit is bought (payments/stripe-tax.ts), for
//   everything the credit buys. So ads add none, and there is no invoice
//   for them: the purchase of the credit has it (Jan, 20 Dec 2026). Each
//   month what ran is fixed per campaign, network cost and our fee
//   (closeMonth), and the founder gets it by email (ads.ts reportMonth).
// No cash-out, no interest, no transfers between companies or owners.
import { sharedAccountFor, type AdsEnv } from "./ad-network";
import { AD_BALANCE, ADS, ADS_SELLER } from "./ads-const";
import { AVAILABLE_SQL } from "../payments/wallet";
import { CREDIT_TO_ADS, REFUNDABLE_KINDS, WALLET_REFUND_DELAY_MS, expiryRule, lotsOf } from "../payments/credit-lots";
import { getIdentity } from "../../platform/company-identity";
import { notifyCompanies } from "../payments/wallet-stripe";
import { BV, BV_ALL_FROM, day, partyOf } from "../../platform/entity";
import { balanceLimit, bannedReason, cardUsedCents, CARD_USED_SQL, founderStanding, holdOf, olderOpenCents, recordKey } from "./ads-risk";

export type BalanceEnv = AdsEnv & {
  ADS_STRIPE_SECRET_KEY?: string;
  ADS_STRIPE_WEBHOOK_SECRET?: string;
  BETTER_AUTH_URL?: string;
  /** Whose the account is (campaignMoney) */
  BV_FROM?: string;
};

const MICROS = 1_000_000;
/** The UK and Switzerland: ads for businesses only (ads-approval.ts BUSINESS_ONLY_COUNTRIES) */
const BUSINESS_ONLY = ["GB", "CH"];
const CENT = 10_000;
const DAY_MS = 86_400_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** The BV's Stripe is set up here. */
export const balanceConfigured = (env: BalanceEnv) => !!env.ADS_STRIPE_SECRET_KEY;

// ---------- The BV's Stripe ----------

/** Form-encode Stripe's way (a[b][0]=c). */
export function stripeForm(obj: Record<string, unknown>, prefix = "", out = new URLSearchParams()): URLSearchParams {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((x, i) => (typeof x === "object" ? stripeForm(x as Record<string, unknown>, `${key}[${i}]`, out) : out.append(`${key}[${i}]`, String(x))));
    else if (typeof v === "object") stripeForm(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}

/** The Stripe API version of every call to the BV's account. */
export const BV_STRIPE_VERSION = "2025-03-31.basil";

/** One call to the BV's Stripe account. A refusal throws with Stripe's message (never the key). */
export async function bvStripe(env: BalanceEnv, method: "GET" | "POST" | "DELETE", path: string, params: Record<string, unknown> = {}, idempotencyKey?: string): Promise<any> {
  if (!env.ADS_STRIPE_SECRET_KEY) throw new Error("Paying for ads isn't set up yet.");
  const form = stripeForm(params).toString();
  const res = await fetch(`https://api.stripe.com${path}${method === "GET" && form ? `?${form}` : ""}`, {
    method,
    headers: {
      authorization: `Bearer ${env.ADS_STRIPE_SECRET_KEY}`,
      // Pinned: the fields read here (refunds, sessions) are this version's
      "stripe-version": BV_STRIPE_VERSION,
      ...(method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {})
    },
    body: method === "POST" ? form : undefined,
    signal: AbortSignal.timeout(30_000)
  });
  const j = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) throw new Error(`Stripe: ${String(j?.error?.message || res.status).slice(0, 300)}`);
  return j;
}

// ---------- Reading ----------

/** What a company's ads hold for its owner outside its campaigns' reservations (micros): normally 0. */
export async function balanceOf(db: D1Database, companyId: string, userId: string): Promise<number> {
  const r = await db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE company_id = ? AND user_id = ?`).bind(companyId, userId).first<{ n: number }>();
  return Number(r?.n) || 0;
}

/** What we hold for a founder account, as SQL: its balances and what its open campaigns still have reserved (micros). */
const HELD_SQL = (user: string) =>
  `((SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE user_id = ${user})
    + (SELECT COALESCE(SUM(MAX(reserved_micros - charged_micros, 0)), 0) FROM ad_campaign WHERE user_id = ${user} AND funding = 'balance' AND status IN ('launching', 'active', 'paused', 'stopped', 'approved')))`;

export async function heldFor(db: D1Database, userId: string): Promise<number> {
  const r = await db.prepare(`SELECT ${HELD_SQL("?1")} AS n`).bind(userId).first<{ n: number }>();
  return Number(r?.n) || 0;
}

export interface AdProfile {
  company_id: string;
  user_id: string | null;
  stripe_customer: string | null;
  registration_number: string | null;
  vat_number: string | null;
  vat_checked: string | null;
  ended_at: string | null;
  ended_reason: string | null;
  frozen_at: string | null;
  frozen_reason: string | null;
}

export async function adProfile(db: D1Database, companyId: string): Promise<AdProfile | null> {
  return db.prepare(`SELECT * FROM ad_profile WHERE company_id = ?`).bind(companyId).first<AdProfile>();
}

async function setProfile(db: D1Database, companyId: string, sets: Record<string, unknown>, now = Date.now()): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO ad_profile (company_id, updated_at) VALUES (?, ?)`).bind(companyId, nowIso(now)).run();
  const keys = Object.keys(sets);
  await db
    .prepare(`UPDATE ad_profile SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE company_id = ?`)
    .bind(...keys.map((k) => sets[k] ?? null), nowIso(now), companyId)
    .run();
}

/** The business's registration and VAT numbers (none: treated as a consumer). */
export async function setBusinessNumbers(db: D1Database, companyId: string, o: { registrationNumber?: unknown; vatNumber?: unknown }): Promise<{ ok: true } | { ok: false; error: string }> {
  const clean = (v: unknown) => String(v ?? "").replace(/[\s.]/g, "").toUpperCase().slice(0, 40);
  const reg = o.registrationNumber === undefined ? undefined : clean(o.registrationNumber);
  const vat = o.vatNumber === undefined ? undefined : clean(o.vatNumber);
  if (reg !== undefined && reg && !/^[A-Z0-9-]{4,30}$/.test(reg)) return { ok: false, error: "registrationNumber: the business register number (KvK and the like), letters and digits." };
  if (vat !== undefined && vat && !/^[A-Z]{2}[A-Z0-9]{2,14}$/.test(vat)) return { ok: false, error: "vatNumber: the VAT number with its country code, like NL123456789B01." };
  await setProfile(db, companyId, { ...(reg !== undefined ? { registration_number: reg || null } : {}), ...(vat !== undefined ? { vat_number: vat || null, vat_checked: null } : {}) });
  return { ok: true };
}

/** Credit added in the last few days doesn't pay for ads going live (cleared funds). */
export async function balanceCleared(db: D1Database, companyId: string, userId: string, holdDays: number, now = Date.now()): Promise<boolean> {
  const r = await db
    .prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? AND kind IN ('topup', 'adjustment') AND amount_micros > 0 AND created_at > ?`)
    .bind(companyId, userId, nowIso(now - holdDays * DAY_MS))
    .first<{ n: number }>();
  return (await balanceOf(db, companyId, userId)) - (Number(r?.n) || 0) >= 0;
}

// ---------- Reserve and release ----------

/** The statement that reserves a campaign's total cap: only when what is held covers it, and not while the
 *  service is ended or frozen; once per campaign (its ref). */
const reserveStatement = (db: D1Database, o: { companyId: string; userId: string; campaignId: string; micros: number; note: string; now: number }) =>
  db
    .prepare(
      `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, campaign_id, note, created_at)
       SELECT ?1, ?2, 'reserve', ?3, ?4, ?5, ?6, ?7
        WHERE (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?1 AND user_id = ?2) >= ?8
          AND NOT EXISTS (SELECT 1 FROM ad_profile WHERE company_id = ?1 AND (ended_at IS NOT NULL OR frozen_at IS NOT NULL))`
    )
    .bind(o.companyId, o.userId, -o.micros, `reserve:${o.campaignId}`, o.campaignId, o.note.slice(0, 300), nowIso(o.now), o.micros);

/** What a closed campaign didn't use, back to the balance (once). */
export async function releaseToBalance(db: D1Database, o: { companyId: string; userId: string; campaignId: string; micros: number; note: string; now?: number }): Promise<void> {
  if (o.micros <= 0) return;
  await db
    .prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, campaign_id, note, created_at) VALUES (?, ?, 'release', ?, ?, ?, ?, ?)`)
    .bind(o.companyId, o.userId, Math.round(o.micros), `release:${o.campaignId}`, o.campaignId, o.note.slice(0, 300), nowIso(o.now))
    .run();
}

/** A campaign's reservation (micros) when it is from the balance, for a check. */
export async function reservedFromBalance(db: D1Database, campaignId: string): Promise<{ userId: string; micros: number } | null> {
  const r = await db.prepare(`SELECT user_id, amount_micros FROM ad_balance_ledger WHERE ref = ?`).bind(`reserve:${campaignId}`).first<{ user_id: string; amount_micros: number }>();
  return r ? { userId: r.user_id, micros: -Number(r.amount_micros) } : null;
}

/** SQL: a payment for the user's usage credit is disputed at the bank, or the dispute was lost (wallet.ts debitDispute, creditDisputeWon) */
const DISPUTED_SQL = (u: string) => `EXISTS (SELECT 1 FROM wallet_ledger d WHERE d.user_id = ${u} AND d.kind = 'dispute' AND NOT EXISTS (SELECT 1 FROM wallet_ledger w WHERE w.ref = 'dispute_won:' || substr(d.ref, 9)))`;

/** A row of ad_topup: what a campaign took from the founder's balance, and how much of it went back. */
interface TakenRow {
  id: string;
  company_id: string;
  user_id: string;
  amount_cents: number;
  refunded_cents: number;
}

interface PayingCompany {
  id: string;
  name: string;
  email: string | null;
  made: string;
}

/** Whose balance may pay for a company's ads: its owner's, not frozen, ended, banned, held or in a country we don't serve. */
async function mayPay(env: BalanceEnv, o: { companyId: string; userId: string }, now: number): Promise<{ ok: true; company: PayingCompany; country: string } | { ok: false; error: string }> {
  const company = await env.DB.prepare(`SELECT c.id, c.name, c.user_id, u.email, u.createdAt AS made FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ id: string; name: string; user_id: string; email: string | null; made: string }>();
  if (!company || company.user_id !== o.userId) return { ok: false, error: "Ads are paid from the balance of the company's owner." };
  const p = await adProfile(env.DB, o.companyId);
  if (p?.frozen_at) return { ok: false, error: "The ads of this company are frozen while a check runs." };
  // The UK and Switzerland: businesses only
  const i = await getIdentity(env.DB, o.companyId);
  const country = String(i?.country || "").toUpperCase();
  if (["RU", "BY", "IR", "KP", "SY"].includes(country)) return { ok: false, error: "We don't run ads for businesses or people in Russia, Belarus, Iran, North Korea or Syria." };
  if (!p?.registration_number && BUSINESS_ONLY.includes(country)) return { ok: false, error: "In the United Kingdom and Switzerland we sell ads to businesses only: add the business's registration number first (adBalance business)." };
  if (p?.ended_at) return { ok: false, error: "The ads service of this company has ended." };
  // A banned person, or one held for a review: no money in
  await recordKey(env, o.userId, "email", company.email, now);
  // (the card their balance was paid with, where we know it: a ban follows it)
  const card = await env.DB.prepare(`SELECT fingerprint FROM card_bonus WHERE user_id = ?`).bind(o.userId).first<{ fingerprint: string | null }>().catch(() => null);
  await recordKey(env, o.userId, "card", card?.fingerprint, now);
  const banned = await bannedReason(env.DB, o.userId);
  if (banned) return { ok: false, error: `Ads aren't possible for this account: ${banned}.` };
  const hold = await holdOf(env.DB, o.userId);
  if (hold) return { ok: false, error: "The ads of this account wait for a person's review." };
  return { ok: true, company, country };
}

/** What the founder's balance can pay for ads now. */
interface AdMoney {
  /** Paid credit at least ADS.holdDays old, not expired (micros) */
  paidMicros: number;
  /** The limit for ads per limitDays (ads-risk.ts balanceLimit), and what is used of it (cents) */
  capCents: number;
  usedCents: number;
  /** The part of usedCents set aside before those days and not spent yet (our own company only) */
  olderCents: number;
  limitDays: number;
  limitText: string;
  /** The wallet's last ledger row when this was read: anything booked since refuses the payment */
  last: number;
}

async function adMoney(env: BalanceEnv, companyId: string, userId: string, now: number): Promise<AdMoney> {
  const db = env.DB;
  // Read before the lots: whatever is booked after it refuses payCampaign's debit
  const last = Number((await db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM wallet_ledger WHERE user_id = ?`).bind(userId).first<{ n: number }>())?.n) || 0;
  const paidMicros = (await lotsOf(db, userId, expiryRule(env, now)))
    .filter((l) => (REFUNDABLE_KINDS as readonly string[]).includes(l.kind) && Date.parse(l.expiresAt) > now && Date.parse(l.addedAt) <= now - ADS.holdDays * DAY_MS)
    .reduce((n, l) => n + l.left, 0);
  const limit = balanceLimit(env, companyId, await founderStanding(env, userId, now));
  const olderCents = sharedAccountFor(env, companyId) ? await olderOpenCents(db, userId, now, limit.days) : 0;
  return { paidMicros, capCents: Math.floor(limit.usd * 100), limitDays: limit.days, limitText: limit.text, usedCents: (await cardUsedCents(db, userId, now, limit.days)) + olderCents, olderCents, last };
}

const usdText = (cents: number) => `$${(Math.max(0, Math.floor(cents)) / 100).toFixed(2)}`;

/**
 * Can the founder's balance pay for a campaign now? Asked before they are
 * shown the confirm link (propose), and again at the launch. needCents: what
 * has to come from the balance (the cap, less what the company's ads hold
 * already).
 */
export async function campaignMoney(env: BalanceEnv, o: { companyId: string; userId: string; micros: number }, now = Date.now()): Promise<{ ok: true; needCents: number; money: AdMoney | null } | { ok: false; error: string }> {
  if (!balanceConfigured(env)) return { ok: false, error: "Paying for ads isn't set up yet." };
  const may = await mayPay(env, o, now);
  if (!may.ok) return may;
  const held = await balanceOf(env.DB, o.companyId, o.userId);
  if (held < 0) return { ok: false, error: "What was set aside for this company's ads is below zero: write to support." };
  const needCents = Math.ceil((o.micros - held) / CENT);
  if (needCents <= 0) return { ok: true, needCents: 0, money: null };
  if (partyOf({ BV_FROM: env.BV_FROM || "" }, may.company.made, now) !== BV) return { ok: false, error: `Ads can be paid once this account is with ${BV.name}, from ${day(Date.parse(BV_ALL_FROM))}.` };
  if (await env.DB.prepare(`SELECT 1 AS x WHERE ${DISPUTED_SQL("?1")}`).bind(o.userId).first()) return { ok: false, error: "A payment for the balance is disputed at the bank, or that dispute was lost, so it can't pay for ads." };
  const m = await adMoney(env, o.companyId, o.userId, now);
  // The limit first: more credit wouldn't help
  const room = m.capCents - m.usedCents + o.micros / CENT - needCents;
  if (m.usedCents + needCents > m.capCents)
    return { ok: false, error: `A campaign with this total cap is over the account's limit for ads: ${m.limitText}, ${usdText(m.usedCents)} of it used.${sharedAccountFor(env, o.companyId) ? "" : " The limit rises with history."}${room >= ADS.minTotalUsd * 100 ? ` Lower the total cap to at most ${usdText(room)}.` : ""}` };
  if (m.paidMicros < needCents * CENT)
    return { ok: false, error: `The balance has ${usdText(m.paidMicros / CENT)} that can pay for ads, and this campaign needs ${usdText(needCents)}. Ads are paid from the founder's normal balance: credit they paid for, ${ADS.holdDays} days after the payment (credit we gave them doesn't count). Add money to the balance (wallet topup), or lower the total cap.` };
  return { ok: true, needCents, money: m };
}

/**
 * Pay for a campaign: its total cap from the founder's balance, reserved for
 * it, in one D1 transaction (the wallet's debit CREDIT_TO_ADS, the ad_topup
 * row "wallet:<campaign>", the ledger's credit and the reservation: all or
 * nothing). The debit's statement checks everything again, also that the
 * wallet's ledger didn't change since it was read. Once per campaign ("dup").
 * Two launches at the same moment: the second finds the rows there (OR IGNORE).
 * It counts in the limit: a card may have paid the credit, and its chargeback
 * comes to the wallet while the ads already ran (ads.ts walletDispute stops
 * the founder's ads then).
 */
export async function payCampaign(env: BalanceEnv, o: { companyId: string; userId: string; campaignId: string; micros: number; note: string }, now = Date.now()): Promise<{ ok: true; dup?: true } | { ok: false; error: string }> {
  const db = env.DB;
  const micros = Math.round(o.micros);
  const paid = async () => !!(await db.prepare(`SELECT 1 AS x FROM ad_balance_ledger WHERE ref = ?`).bind(`reserve:${o.campaignId}`).first());
  if (await paid()) return { ok: true, dup: true };
  const can = await campaignMoney(env, { ...o, micros }, now);
  if (!can.ok) return can;
  const reserve = reserveStatement(db, { ...o, micros, now });
  const changed = { ok: false as const, error: "Nothing was paid: the balance changed at the same moment. Launch it again." };
  if (!can.money) {
    if ((await reserve.run()).meta?.changes) return { ok: true };
    return (await paid()) ? { ok: true, dup: true } : changed;
  }
  const cents = can.needCents;
  const take = cents * CENT;
  const id = `wallet:${o.campaignId}`;
  const ref = `ads:${id}`;
  const at = nowIso(now);
  const out = await db.batch([
    db
      .prepare(
        `INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at)
         SELECT ?1, '${CREDIT_TO_ADS}', -?2, ?3, ?4, ?12, ?5
          WHERE ${AVAILABLE_SQL("?1")} >= ?2
            AND (SELECT COALESCE(MAX(id), 0) FROM wallet_ledger WHERE user_id = ?1) = ?6
            AND ${HELD_SQL("?1")} + ?2 <= ?7
            AND ${CARD_USED_SQL("?1", "?8")} + ?9 <= ?10
            AND NOT ${DISPUTED_SQL("?1")}
            AND NOT EXISTS (SELECT 1 FROM ad_profile WHERE company_id = ?3 AND (ended_at IS NOT NULL OR frozen_at IS NOT NULL))
            AND NOT EXISTS (SELECT 1 FROM ad_balance_ledger WHERE ref = ?13)
            AND (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?3 AND user_id = ?1) + ?2 >= ?11`
      )
      .bind(o.userId, take, o.companyId, ref, at, can.money.last, AD_BALANCE.capPerFounderUsd * MICROS, nowIso(now - can.money.limitDays * DAY_MS), cents, can.money.capCents - can.money.olderCents, micros, `ads: ${o.note}`.slice(0, 300), `reserve:${o.campaignId}`),
    db
      .prepare(
        `INSERT OR IGNORE INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, paid_at, method, charge_currency, charge_cents)
         SELECT ?1, ?2, ?3, ?4, 'usd', 'paid', ?5, ?5, 'wallet', 'usd', ?4 WHERE EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?6)`
      )
      .bind(id, o.companyId, o.userId, cents, at, ref),
    db
      .prepare(
        `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, campaign_id, note, created_at)
         SELECT ?1, ?2, 'credit_in', ?3, ?4, ?7, 'from the founder''s balance', ?5 WHERE EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?6)`
      )
      .bind(o.companyId, o.userId, take, `topup:${id}`, at, ref, o.campaignId),
    reserve
  ]);
  if (out[3]?.meta?.changes) return { ok: true };
  return (await paid()) ? { ok: true, dup: true } : changed;
}

/** What a campaign took and has left, back to the founder's balance:
 *  one D1 transaction, checked against the balance and against a second
 *  return at once. False: nothing moved. A deleted account whose wallet was
 *  refunded already (account.ts refundClosedWallets) gets another refund,
 *  its usual delay from now (refundWallet books the first one if its webhook is late). */
async function returnToWallet(db: D1Database, t: TakenRow, cents: number, reason: string, now: number): Promise<boolean> {
  const ref = `refund:${t.id}:${t.refunded_cents}`;
  const at = nowIso(now);
  const there = `EXISTS (SELECT 1 FROM ad_topup WHERE id = ?1 AND refunded_cents = ?2)`;
  const [debit] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, note, created_at)
         SELECT ?3, ?4, 'credit_back', -?5, ?6, ?7, ?8 WHERE ${there} AND (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?3 AND user_id = ?4) >= ?5`
      )
      .bind(t.id, t.refunded_cents, t.company_id, t.user_id, cents * CENT, ref, `back to the founder's balance (${reason})`, at),
    // (the same conditions: the ads ledger's debit is there, and this row's total didn't move yet)
    db
      .prepare(
        `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at)
         SELECT ?3, '${CREDIT_TO_ADS}', ?4, ?5, ?6, 'ads: not used, back', ?7 WHERE ${there} AND EXISTS (SELECT 1 FROM ad_balance_ledger WHERE ref = ?8)`
      )
      .bind(t.id, t.refunded_cents, t.user_id, cents * CENT, t.company_id, `ads:${ref}`, at, ref),
    db.prepare(`UPDATE ad_topup SET refunded_cents = ?2 + ?3 WHERE id = ?1 AND refunded_cents = ?2 AND EXISTS (SELECT 1 FROM ad_balance_ledger WHERE ref = ?4)`).bind(t.id, t.refunded_cents, cents, ref),
    db
      .prepare(`UPDATE account_deletion SET wallet_refund_at = NULL, wallet_refund_after = ?2 WHERE user_id = ?1 AND done_at IS NOT NULL AND wallet_refund_at IS NOT NULL AND EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?3)`)
      .bind(t.user_id, nowIso(now + WALLET_REFUND_DELAY_MS), `ads:${ref}`)
  ]);
  return !!debit?.meta?.changes;
}

// ---------- Back to the founder's balance ----------

/** What is left of the credit we gave (admin corrections) for a company's ads (micros): the ledger walked in its
 *  order. A campaign takes the gift first and spends it first; what it didn't use of it is a gift again. */
async function givenLeft(db: D1Database, companyId: string, userId: string): Promise<number> {
  const { results } = await db
    .prepare(`SELECT kind, amount_micros, ref FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? AND kind IN ('adjustment', 'reserve', 'release') ORDER BY id`)
    .bind(companyId, userId)
    .all<{ kind: string; amount_micros: number; ref: string }>();
  let gift = 0;
  const took = new Map<string, { gift: number; all: number }>();
  for (const r of results ?? []) {
    const n = Number(r.amount_micros) || 0;
    const campaign = String(r.ref).split(":")[1] || "";
    if (r.kind === "adjustment") gift += n;
    else if (r.kind === "reserve") {
      const part = Math.min(Math.max(0, gift), -n);
      took.set(campaign, { gift: part, all: -n });
      gift -= part;
    } else {
      const t = took.get(campaign);
      if (t) gift += Math.max(0, t.gift - Math.max(0, t.all - n));
    }
  }
  return Math.max(0, gift);
}

/**
 * What the company's ads hold and no campaign has reserved goes back to the
 * founder's balance: to what the closed campaign took first (campaignId),
 * then to the newest. What is left of credit we gave (givenLeft) stays for the
 * next campaign. Nothing while frozen or while a sanctions check is open.
 */
export async function returnUnused(env: BalanceEnv, companyId: string, userId: string, o: { reason: string; campaignId?: string }, now = Date.now()): Promise<{ returnedUsd: number }> {
  const db = env.DB;
  const p = await adProfile(db, companyId);
  if (p?.frozen_at) throw new Error("The ads of this company are frozen: nothing goes back.");
  const hit = await db.prepare(`SELECT 1 AS x FROM ad_sanction_hit WHERE user_id = ? AND status IN ('open', 'confirmed') LIMIT 1`).bind(userId).first();
  if (hit) throw new Error("A sanctions check is open or confirmed: nothing goes back.");
  const bal = Math.max(0, await balanceOf(db, companyId, userId));
  let available = bal - Math.min(await givenLeft(db, companyId, userId), bal);
  const { results } = await db
    .prepare(`SELECT id, company_id, user_id, amount_cents, refunded_cents FROM ad_topup WHERE company_id = ?1 AND user_id = ?2 AND status = 'paid' AND method = 'wallet' AND amount_cents > refunded_cents ORDER BY (id = ?3) DESC, paid_at DESC`)
    .bind(companyId, userId, `wallet:${o.campaignId || ""}`)
    .all<TakenRow>();
  let returned = 0;
  for (const t of results ?? []) {
    const cents = Math.floor(Math.min(available / CENT, t.amount_cents - t.refunded_cents));
    if (cents < 1) break;
    if (!(await returnToWallet(db, t, cents, o.reason, now))) break;
    returned += cents;
    available -= cents * CENT;
  }
  // Their apps see the credit at once, as with every other credit
  if (returned) await notifyCompanies(env as unknown as Parameters<typeof notifyCompanies>[0], userId).catch(() => undefined);
  return { returnedUsd: returned / 100 };
}

// ---------- The service ends ----------

/** The ads service of a company ends (the founder, us, a transfer): no new campaigns; what they didn't use goes back as they close. */
export async function markEnded(db: D1Database, companyId: string, reason: string, now = Date.now()): Promise<void> {
  await setProfile(db, companyId, { ended_at: nowIso(now), ended_reason: reason.slice(0, 100) }, now);
}

/** What still waits here and no campaign has reserved (a return that was cut off),
 *  back to the founder's balance; also a former owner's, and an ended service's. Each company at most every 6 hours. */
export async function sweepUnused(env: BalanceEnv, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT l.company_id, l.user_id FROM ad_balance_ledger l LEFT JOIN ad_profile p ON p.company_id = l.company_id
      WHERE p.frozen_at IS NULL
        AND (p.refund_tried_at IS NULL OR p.refund_tried_at < ?1)
        AND EXISTS (SELECT 1 FROM ad_topup t WHERE t.company_id = l.company_id AND t.user_id = l.user_id AND t.status = 'paid' AND t.method = 'wallet' AND t.amount_cents > t.refunded_cents)
      GROUP BY l.company_id, l.user_id HAVING SUM(l.amount_micros) >= ${CENT} ORDER BY MIN(l.id) LIMIT 50`
  )
    .bind(nowIso(now - 6 * 3600_000))
    .all<{ company_id: string; user_id: string }>();
  let n = 0;
  for (const r of results ?? []) {
    await setProfile(env.DB, r.company_id, { refund_tried_at: nowIso(now) }, now);
    try {
      if ((await returnUnused(env, r.company_id, r.user_id, { reason: "not used" }, now)).returnedUsd) n++;
    } catch (e) {
      console.error("ads: unused money not returned", r.company_id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return n;
}

// ---------- The month's end ----------

/** What one company's campaigns ran for in a month, fixed once (ad_invoice,
 *  named so from when Stripe made an invoice of it): per
 *  campaign its latest month-end snapshot of that month or before, less what
 *  earlier months had, never the overage; and our fee on it. It moves no
 *  money: the limits (ads-risk.ts) and the builder share (builder-share.ts)
 *  count from it. All in one transaction; null: nothing ran, or done before. */
export async function closeMonth(db: D1Database, companyId: string, period: string, now = Date.now()): Promise<{ mediaUsd: number; feeUsd: number } | null> {
  if (await db.prepare(`SELECT 1 AS x FROM ad_invoice WHERE company_id = ? AND period = ?`).bind(companyId, period).first()) return null;
  const { results } = await db
    .prepare(
      `SELECT a.id, a.invoiced_micros, a.fee_bps,
              (SELECT billable_micros FROM ad_campaign_period s WHERE s.campaign_id = a.id AND s.period <= ?2 ORDER BY s.period DESC LIMIT 1) AS upto
         FROM ad_campaign a WHERE a.company_id = ?1 AND a.funding = 'balance' AND a.user_id IS NOT NULL`
    )
    .bind(companyId, period)
    .all<{ id: string; invoiced_micros: number; fee_bps: number; upto: number | null }>();
  const lines = (results ?? []).map((r) => ({ ...r, media: Math.floor(((Number(r.upto) || 0) - r.invoiced_micros) / CENT) })).filter((r) => r.media >= 1).map((r) => ({ ...r, fee: Math.round((r.media * r.fee_bps) / 10_000) }));
  if (!lines.length) return null;
  const media = lines.reduce((s, l) => s + l.media, 0);
  const fee = lines.reduce((s, l) => s + l.fee, 0);
  // The month's row first: two runs at the same moment, the second fails on it and books nothing
  const done = await db
    .batch([
      db.prepare(`INSERT INTO ad_invoice (company_id, period, media_micros, fee_micros, total_cents, tax_cents, status, created_at) VALUES (?, ?, ?, ?, ?, 0, 'paid', ?)`).bind(companyId, period, media * CENT, fee * CENT, media + fee, nowIso(now)),
      ...lines.map((l) => db.prepare(`UPDATE ad_campaign SET invoiced_micros = MAX(invoiced_micros, ?) WHERE id = ?`).bind(l.invoiced_micros + l.media * CENT, l.id))
    ])
    .catch((e) => {
      if (/UNIQUE/i.test(String((e as Error)?.message || e))) return null;
      throw e;
    });
  return done ? { mediaUsd: media / 100, feeUsd: fee / 100 } : null;
}

/** Daily, in the first days of a month: last month's end for every company whose ads ran up to then. */
export async function closeMonths(env: Pick<BalanceEnv, "DB">, now = Date.now()): Promise<number> {
  const d = new Date(now);
  if (d.getUTCDate() > 10) return 0;
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT a.company_id FROM ad_campaign a JOIN ad_campaign_period s ON s.campaign_id = a.id
      WHERE a.funding = 'balance' AND s.period <= ?1 AND s.billable_micros - a.invoiced_micros >= ${CENT}
        AND NOT EXISTS (SELECT 1 FROM ad_invoice i WHERE i.company_id = a.company_id AND i.period = ?1) LIMIT 200`
  )
    .bind(prev)
    .all<{ company_id: string }>();
  let n = 0;
  for (const r of results ?? []) {
    try {
      if (await closeMonth(env.DB, r.company_id, prev, now)) n++;
    } catch (e) {
      console.error("ads: month not closed", r.company_id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return n;
}

// ---------- The founder's view ----------

/** How ads are paid, for the founder's AI (also the answer to the old adBalance topup). */
export const PAYING = `From the founder's normal balance, by itself: when they confirm a campaign, its total cap is set aside from it, and what the campaign doesn't use comes back. There is no separate ad balance to top up. Only credit they paid for counts, from ${ADS.holdDays} days after the payment. Is the balance too low: wallet topup.`;

export async function balanceView(env: BalanceEnv, companyId: string, userId: string, now = Date.now()) {
  const db = env.DB;
  const [bal, open, p, ledger, m] = await Promise.all([
    balanceOf(db, companyId, userId),
    db.prepare(`SELECT COALESCE(SUM(MAX(reserved_micros - charged_micros, 0)), 0) AS n FROM ad_campaign WHERE company_id = ? AND user_id = ? AND funding = 'balance' AND status IN ('launching', 'active', 'paused', 'stopped', 'approved')`).bind(companyId, userId).first<{ n: number }>(),
    adProfile(db, companyId),
    db.prepare(`SELECT kind, amount_micros, note, created_at FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? ORDER BY id DESC LIMIT 15`).bind(companyId, userId).all<{ kind: string; amount_micros: number; note: string | null; created_at: string }>(),
    adMoney(env, companyId, userId, now)
  ]);
  return {
    set_up: balanceConfigured(env),
    seller: ADS_SELLER.name,
    paying: PAYING,
    canPayForAdsUsd: Math.max(0, Math.floor(Math.min(m.paidMicros / CENT, m.capCents - m.usedCents))) / 100,
    limit: `${m.limitText} for this account, ${usdText(m.usedCents)} of it used${sharedAccountFor(env, companyId) ? "" : "; it rises with history"}`,
    setAsideForCampaignsUsd: Math.round(((Number(open?.n) || 0) / MICROS) * 100) / 100,
    ...(bal >= CENT ? { onItsWayBackUsd: Math.floor(bal / CENT) / 100 } : {}),
    ...(p?.ended_at ? { ended: `${p.ended_at.slice(0, 10)}: what isn't used goes back to the founder's balance as the campaigns close` } : {}),
    ...(p?.frozen_at ? { frozen: "while a check runs: nothing runs or goes back" } : {}),
    business: { registrationNumber: p?.registration_number || null, vatNumber: p?.vat_number || null },
    ledger: (ledger.results ?? []).map((l) => ({ at: l.created_at.slice(0, 16).replace("T", " "), kind: l.kind, usd: Math.round((l.amount_micros / MICROS) * 100) / 100, ...(l.note ? { note: l.note } : {}) }))
  };
}
