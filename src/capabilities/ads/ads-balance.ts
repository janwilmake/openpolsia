// The money of ad campaigns (Firmkit company files: plans/social-and-ads.md,
// research/ads-legal.md). A founder has ONE balance, their usage credit
// (payments/wallet.ts), and it is the only way to pay for ads (Jan, 20 Dec
// 2026; the separate ad top-up by iDEAL, bank transfer or card is gone).
// The ledger here (ad_balance_ledger, per company and owner) is ours: what
// campaigns set aside of it, and what they gave back.
//
// - payCampaign: at launch, the campaign's total cap (network spend + fee +
//   VAT) leaves the founder's balance and is reserved, in one D1
//   transaction. Only credit they paid for, at least ADS.holdDays old,
//   within the limit that rises with history (a card payment can be charged
//   back for 120 days); only for accounts with the BV (it sells the ads).
// - returnUnused: what a closed campaign didn't use goes back to the
//   founder's balance, at once and by itself; what that missed, the cron
//   brings back (sweepUnused). None while frozen (sanctions).
// - Each month an invoice on the BV's Stripe for what ran: network media and
//   our fee as two lines (tax code AD_BALANCE.taxCode; VAT by Stripe Tax
//   with ADS_STRIPE_TAX), marked paid out of band (paid from the balance).
// No cash-out, no interest, no transfers between companies or owners.
import type { AdsEnv } from "./ad-network";
import { AD_BALANCE, ADS, ADS_SELLER, AD_CARD_WINDOW_DAYS } from "./ads-const";
import { AVAILABLE_SQL } from "../payments/wallet";
import { CREDIT_TO_ADS, REFUNDABLE_KINDS, WALLET_REFUND_DELAY_MS, expiryRule, lotsOf } from "../payments/credit-lots";
import { stripeTaxOn } from "../payments/stripe-tax";
import { notifyCompanies } from "../payments/wallet-stripe";
import { BV, BV_ALL_FROM, day, partyOf } from "../../platform/entity";
import { getIdentity } from "../../platform/company-identity";
import { bannedReason, cardUsedCents, CARD_USED_SQL, founderStanding, holdOf, recordKey } from "./ads-risk";
import { sha256Hex } from "../../platform/encode";

export type BalanceEnv = AdsEnv & {
  ADS_STRIPE_SECRET_KEY?: string;
  ADS_STRIPE_WEBHOOK_SECRET?: string;
  ADS_STRIPE_TAX?: string;
  BETTER_AUTH_URL?: string;
  /** Whose the account is, and whether usage credit was taxed (campaignMoney) */
  BV_FROM?: string;
  STRIPE_TAX?: string;
};

const MICROS = 1_000_000;
/** The UK and Switzerland: ads for businesses only (ads-approval.ts BUSINESS_ONLY_COUNTRIES) */
const BUSINESS_ONLY = ["GB", "CH"];
const CENT = 10_000;
const DAY_MS = 86_400_000;
const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** The BV's Stripe is set up here. */
export const balanceConfigured = (env: BalanceEnv) => !!env.ADS_STRIPE_SECRET_KEY;
/** VAT on the monthly invoice by Stripe Tax */
const taxOn = (env: BalanceEnv) => env.ADS_STRIPE_TAX === "1" || env.ADS_STRIPE_TAX === "true";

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
      // Pinned: the fields read here (invoice totals, refunds, sessions) are this version's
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

const EU = new Set(["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE"]);

/** The VAT rate a campaign is reserved with (basis points), as Stripe Tax
 *  will charge it on the monthly invoice: the Netherlands 21%; elsewhere in
 *  the EU 0 with a VAT number (reverse charge), else 21% (Dutch VAT below
 *  the EU's €10,000 threshold); outside the EU 0. Without ADS_STRIPE_TAX: 0. */
export async function vatBpsFor(env: BalanceEnv, companyId: string): Promise<number> {
  if (!taxOn(env)) return 0;
  const country = String((await getIdentity(env.DB, companyId))?.country || "").toUpperCase();
  if (country === "NL") return 2100;
  if (!EU.has(country)) return 0;
  return (await adProfile(env.DB, companyId))?.vat_number ? 0 : 2100;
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

// ---------- The company at the BV's Stripe ----------

/** The company's customer at the BV's Stripe (made once): its name,
 *  address and VAT number, for the invoices and Stripe Tax. */
async function customerOf(env: BalanceEnv, company: { id: string; name: string }, email: string | null): Promise<string> {
  const p = await adProfile(env.DB, company.id);
  if (p?.stripe_customer) return p.stripe_customer;
  const i = await getIdentity(env.DB, company.id);
  const details = {
    name: String(i?.organization || i?.name || company.name).slice(0, 200),
    ...(email ? { email } : {}),
    ...(i?.country ? { address: { country: i.country, line1: i.street, city: i.city, postal_code: i.postalCode, state: i.state } } : {})
  };
  // One made before (its id not kept here): found by the company's id, its details brought up to date; never a
  // second one (a search that fails fails the invoice: tried again, never a duplicate)
  const found = await bvStripe(env, "GET", "/v1/customers/search", { query: `metadata['company_id']:'${company.id.replace(/[^A-Za-z0-9_-]/g, "")}'`, limit: 1 });
  const c = found?.data?.[0]
    ? await bvStripe(env, "POST", `/v1/customers/${found.data[0].id}`, details)
    : // (the key carries the details: they can change between tries within the key's day)
      await bvStripe(env, "POST", "/v1/customers", { ...details, metadata: { company_id: company.id } }, `adcust-${company.id}-${(await sha256Hex(JSON.stringify(details))).slice(0, 12)}`);
  if (!/^cus_/.test(String(c?.id))) throw new Error("Stripe: no customer came back");
  if (p?.vat_number) await bvStripe(env, "POST", `/v1/customers/${c.id}/tax_ids`, { type: "eu_vat", value: p.vat_number }).catch((e) => console.error("ads: tax id not added", String(e?.message || e).slice(0, 200)));
  await setProfile(env.DB, company.id, { stripe_customer: c.id });
  return c.id;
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
  /** The limit for ads per AD_CARD_WINDOW_DAYS, and what is used of it (cents) */
  capCents: number;
  usedCents: number;
  capEur: number;
  /** The wallet's last ledger row when this was read: anything booked since refuses the payment */
  last: number;
}

async function adMoney(env: BalanceEnv, userId: string, now: number): Promise<AdMoney> {
  const db = env.DB;
  // Read before the lots: whatever is booked after it refuses payCampaign's debit
  const last = Number((await db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM wallet_ledger WHERE user_id = ?`).bind(userId).first<{ n: number }>())?.n) || 0;
  const paidMicros = (await lotsOf(db, userId, expiryRule(env, now)))
    .filter((l) => (REFUNDABLE_KINDS as readonly string[]).includes(l.kind) && Date.parse(l.expiresAt) > now && Date.parse(l.addedAt) <= now - ADS.holdDays * DAY_MS)
    .reduce((n, l) => n + l.left, 0);
  const st = await founderStanding(env, userId, now);
  return { paidMicros, capCents: Math.floor(st.cardCapUsd * 100), capEur: st.cardCapEur, usedCents: await cardUsedCents(db, userId, now), last };
}

const usdText = (cents: number) => `$${(Math.max(0, Math.floor(cents)) / 100).toFixed(2)}`;

/**
 * Can the founder's balance pay for a campaign now? Asked before they are
 * shown the confirm link (propose), and again at the launch. needCents: what
 * has to come from the balance (the cap, less what the company's ads hold
 * already). Not with VAT on top-ups (STRIPE_TAX): ads would be taxed twice.
 */
export async function campaignMoney(env: BalanceEnv, o: { companyId: string; userId: string; micros: number }, now = Date.now()): Promise<{ ok: true; needCents: number; money: AdMoney | null; company: PayingCompany } | { ok: false; error: string }> {
  if (!balanceConfigured(env)) return { ok: false, error: "Paying for ads isn't set up yet." };
  const may = await mayPay(env, o, now);
  if (!may.ok) return may;
  const held = await balanceOf(env.DB, o.companyId, o.userId);
  if (held < 0) return { ok: false, error: "What was set aside for this company's ads is below zero: write to support." };
  const company = may.company;
  const needCents = Math.ceil((o.micros - held) / CENT);
  if (needCents <= 0) return { ok: true, needCents: 0, money: null, company };
  if (partyOf({ BV_FROM: env.BV_FROM || "" }, may.company.made, now) !== BV) return { ok: false, error: `Ads can be paid once this account is with ${BV.name}, from ${day(Date.parse(BV_ALL_FROM))}.` };
  if (stripeTaxOn({ STRIPE_TAX: env.STRIPE_TAX || "" })) return { ok: false, error: "VAT was already paid on this balance, so it can't pay for ads yet. Write to support." };
  if (await env.DB.prepare(`SELECT 1 AS x WHERE ${DISPUTED_SQL("?1")}`).bind(o.userId).first()) return { ok: false, error: "A payment for the balance is disputed at the bank, or that dispute was lost, so it can't pay for ads." };
  const m = await adMoney(env, o.userId, now);
  // The limit first: more credit wouldn't help
  const room = m.capCents - m.usedCents + o.micros / CENT - needCents;
  if (m.usedCents + needCents > m.capCents)
    return { ok: false, error: `A campaign with this total cap is over the account's limit for ads: €${m.capEur} (about ${usdText(m.capCents)}) per ${AD_CARD_WINDOW_DAYS} days, ${usdText(m.usedCents)} of it used. The limit rises with history.${room >= ADS.minTotalUsd * 100 ? ` Lower the total cap to at most ${usdText(room)}.` : ""}` };
  if (m.paidMicros < needCents * CENT)
    return { ok: false, error: `The balance has ${usdText(m.paidMicros / CENT)} that can pay for ads, and this campaign needs ${usdText(needCents)}. Ads are paid from the founder's normal balance: credit they paid for, ${ADS.holdDays} days after the payment (credit we gave them doesn't count). Add money to the balance (wallet topup), or lower the total cap.` };
  return { ok: true, needCents, money: m, company };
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
  // Whom the monthly invoice is for, made before any money moves: a company or an account deleted later is still invoiced
  await customerOf(env, can.company, can.company.email);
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
      .bind(o.userId, take, o.companyId, ref, at, can.money.last, AD_BALANCE.capPerFounderUsd * MICROS, nowIso(now - AD_CARD_WINDOW_DAYS * DAY_MS), cents, can.money.capCents, micros, `ads: ${o.note}`.slice(0, 300), `reserve:${o.campaignId}`),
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
    if (r.kind === "adjustment") gift = Math.max(0, gift + n);
    else if (r.kind === "reserve") {
      const part = Math.min(gift, -n);
      took.set(campaign, { gift: part, all: -n });
      gift -= part;
    } else {
      const t = took.get(campaign);
      if (t) gift += Math.max(0, t.gift - Math.max(0, t.all - n));
    }
  }
  return gift;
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

/** What still waits here and no campaign has reserved (a return that was cut off, VAT the invoice didn't charge),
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

// ---------- The monthly invoice ----------

/** The invoice of one company and month (the BV's Stripe). Claimed once
 *  per company and month (ad_invoice) with its lines fixed then
 *  (ad_invoice_line: per campaign its latest month-end snapshot of that
 *  month or before, less what was invoiced, never the overage): a retry
 *  bills exactly those. The Stripe invoice's id is kept as soon as it
 *  exists; a draft gets only the lines it lacks (by their metadata); then
 *  finalized and paid out of band (from the balance). The VAT the balance
 *  paid above what the invoice charges goes back to each owner. */
export async function invoiceCompany(env: BalanceEnv, companyId: string, period: string, now = Date.now()): Promise<{ invoice: string; mediaUsd: number; feeUsd: number } | null> {
  const db = env.DB;
  const had = await db.prepare(`SELECT status FROM ad_invoice WHERE company_id = ? AND period = ?`).bind(companyId, period).first<{ status: string }>();
  if (had && had.status !== "pending") return null;
  if (!had) {
    // The lines first, then the claim with them in one batch: a cut-off leaves both or neither
    const { results } = await db
      .prepare(
        `SELECT a.id, a.network, a.name, a.invoiced_micros, a.fee_bps, a.vat_bps, a.user_id,
                (SELECT billable_micros FROM ad_campaign_period s WHERE s.campaign_id = a.id AND s.period <= ?2 ORDER BY s.period DESC LIMIT 1) AS upto
           FROM ad_campaign a WHERE a.company_id = ?1 AND a.funding = 'balance' AND a.user_id IS NOT NULL`
      )
      .bind(companyId, period)
      .all<{ id: string; network: string; name: string; invoiced_micros: number; fee_bps: number; vat_bps: number; user_id: string; upto: number | null }>();
    const writes: D1PreparedStatement[] = [db.prepare(`INSERT INTO ad_invoice (company_id, period, status, created_at) VALUES (?, ?, 'pending', ?)`).bind(companyId, period, nowIso(now))];
    for (const r of results ?? []) {
      const m = Math.floor(((Number(r.upto) || 0) - r.invoiced_micros) / CENT);
      if (m < 1) continue;
      writes.push(
        db
          .prepare(`INSERT INTO ad_invoice_line (company_id, period, campaign_id, user_id, network, name, media_cents, fee_cents, fee_bps, vat_bps, upto_micros) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(companyId, period, r.id, r.user_id, r.network, r.name, m, Math.round((m * r.fee_bps) / 10_000), r.fee_bps, r.vat_bps || 0, r.invoiced_micros + m * CENT)
      );
    }
    try {
      await db.batch(writes);
    } catch {
      // Claimed by another run at the same moment
    }
  }
  const state = await db.prepare(`SELECT status, stripe_id FROM ad_invoice WHERE company_id = ? AND period = ?`).bind(companyId, period).first<{ status: string; stripe_id: string | null }>();
  if (state?.status !== "pending") return null;
  const { results: lines } = await db.prepare(`SELECT * FROM ad_invoice_line WHERE company_id = ? AND period = ? ORDER BY campaign_id`).bind(companyId, period).all<{ campaign_id: string; user_id: string; network: string; name: string; media_cents: number; fee_cents: number; fee_bps: number; vat_bps: number; upto_micros: number }>();
  const list = lines ?? [];
  if (!list.length) {
    await db.prepare(`UPDATE ad_invoice SET status = 'nothing' WHERE company_id = ? AND period = ? AND status = 'pending'`).bind(companyId, period).run();
    return null;
  }
  const key = `adinv-${companyId}-${period}`;
  let inv: any = null;
  if (state.stripe_id) inv = await bvStripe(env, "GET", `/v1/invoices/${state.stripe_id}`);
  else {
    // Made and cut off before its id was kept: found by its key (an error here stops, never a second invoice)
    const found = await bvStripe(env, "GET", "/v1/invoices/search", { query: `metadata['ads_key']:'${key}'` });
    inv = found?.data?.[0] || null;
  }
  // A draft in another currency (made before the invoice's currency was set): deleted, made again in USD
  if (inv && inv.status === "draft" && inv.currency && inv.currency !== "usd") {
    await bvStripe(env, "DELETE", `/v1/invoices/${inv.id}`);
    inv = null;
  }
  if (!inv) {
    const p = await adProfile(db, companyId);
    const company = await db.prepare(`SELECT c.id, c.name, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ id: string; name: string; email: string | null }>();
    const customer = p?.stripe_customer || (company ? await customerOf(env, company, company.email) : null);
    if (!customer) {
      console.error("ads: no customer to invoice", companyId, period);
      return null;
    }
    inv = await bvStripe(
      env,
      "POST",
      "/v1/invoices",
      {
        customer,
        // The balance and its lines are in dollars (the BV's account defaults to euros)
        currency: "usd",
        collection_method: "send_invoice",
        days_until_due: 0,
        auto_advance: false,
        pending_invoice_items_behavior: "exclude",
        automatic_tax: { enabled: taxOn(env) ? "true" : "false" },
        description: `Advertising services, ${period}`,
        footer: `Paid from your prepaid balance. ${ADS_SELLER.name}, ${ADS_SELLER.address}, KvK ${ADS_SELLER.kvk}${ADS_SELLER.vat ? `, VAT ${ADS_SELLER.vat}` : ""}.`,
        metadata: { company_id: companyId, period, ads_key: key }
      },
      `${key}-usd`
    );
  }
  await db.prepare(`UPDATE ad_invoice SET stripe_id = ? WHERE company_id = ? AND period = ?`).bind(String(inv.id), companyId, period).run();
  if (inv.status === "draft") {
    // Only the lines it lacks (a draft cut off half-way)
    const made = new Set<string>();
    for (let after: string | null = null, i = 0; i < 50; i++) {
      const page: any = await bvStripe(env, "GET", "/v1/invoiceitems", { invoice: inv.id, limit: 100, ...(after ? { starting_after: after } : {}) });
      for (const l of page?.data || []) made.add(`${l?.metadata?.ads_campaign}:${l?.metadata?.ads_kind}`);
      if (!page?.has_more || !page?.data?.length) break;
      after = String(page.data[page.data.length - 1].id);
    }
    for (const l of list) {
      const base = { customer: inv.customer, invoice: inv.id, currency: "usd", tax_behavior: "exclusive", tax_code: AD_BALANCE.taxCode };
      if (!made.has(`${l.campaign_id}:media`))
        await bvStripe(env, "POST", "/v1/invoiceitems", { ...base, amount: l.media_cents, description: `Advertising services, ${period}: ${l.network} media, campaign "${l.name}"`.slice(0, 250), metadata: { ads_campaign: l.campaign_id, ads_kind: "media" } });
      if (l.fee_cents > 0 && !made.has(`${l.campaign_id}:fee`))
        await bvStripe(env, "POST", "/v1/invoiceitems", { ...base, amount: l.fee_cents, description: `Management fee ${l.fee_bps / 100}%, ${l.network}, campaign "${l.name}"`.slice(0, 250), metadata: { ads_campaign: l.campaign_id, ads_kind: "fee" } });
    }
    inv = await bvStripe(env, "POST", `/v1/invoices/${inv.id}/finalize`, {}, `${key}-fin-${inv.id}`);
  }
  if (inv.status !== "paid") inv = await bvStripe(env, "POST", `/v1/invoices/${inv.id}/pay`, { paid_out_of_band: "true" }, `${key}-pay-${inv.id}`);
  // What each campaign is invoiced up to: exactly its line
  for (const l of list) await db.prepare(`UPDATE ad_campaign SET invoiced_micros = MAX(invoiced_micros, ?) WHERE id = ?`).bind(l.upto_micros, l.campaign_id).run();
  const media = list.reduce((s, l) => s + l.media_cents, 0);
  const fee = list.reduce((s, l) => s + l.fee_cents, 0);
  // The tax Stripe charged (total less total excluding tax: the same on every API version)
  const tax = Math.max(0, (Number(inv?.total) || 0) - (Number(inv?.total_excluding_tax ?? inv?.total) || 0));
  await db.prepare(`UPDATE ad_invoice SET media_micros = ?, fee_micros = ?, total_cents = ?, tax_cents = ?, status = 'paid' WHERE company_id = ? AND period = ?`)
    .bind(media * CENT, fee * CENT, Number(inv?.total) || null, tax, companyId, period)
    .run();
  // The VAT reserved above what Stripe Tax charged (a VAT number added later): back to each owner, in proportion
  const reserved = new Map<string, number>();
  for (const l of list) reserved.set(l.user_id, (reserved.get(l.user_id) || 0) + Math.round(((l.media_cents + l.fee_cents) * l.vat_bps) / 10_000));
  const totalReserved = [...reserved.values()].reduce((s, v) => s + v, 0);
  const back = totalReserved - tax;
  if (back > 0) {
    for (const [user, v] of reserved) {
      const share = Math.floor((back * v) / totalReserved);
      if (share > 0)
        await db.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'vat_back', ?, ?, ?, ?, ?)`)
          .bind(companyId, user, share * CENT, `vat_back:${inv.id}:${user}`, inv.id, `VAT reserved above the invoice's (${period})`, nowIso(now))
          .run();
    }
  }
  return { invoice: String(inv.id), mediaUsd: media / 100, feeUsd: fee / 100 };
}

/** Daily: in the first days of a month, last month's invoice for every company with spend to invoice up to then. */
export async function invoiceMonth(env: BalanceEnv, now = Date.now()): Promise<number> {
  if (!balanceConfigured(env)) return 0;
  const d = new Date(now);
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  let n = 0;
  // Earlier months' claims still pending (finalizing kept failing): finished first, and the owner hears of it
  const { results: stuck } = await env.DB.prepare(`SELECT company_id, period FROM ad_invoice WHERE status = 'pending' AND period < ? LIMIT 50`).bind(prev).all<{ company_id: string; period: string }>();
  for (const s of stuck ?? []) {
    try {
      if (await invoiceCompany(env, s.company_id, s.period, now)) n++;
    } catch (e) {
      console.error("ads: a stuck invoice still fails", s.company_id, s.period, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  if (d.getUTCDate() > 10) return n;
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT a.company_id FROM ad_campaign a JOIN ad_campaign_period s ON s.campaign_id = a.id
      WHERE a.funding = 'balance' AND s.period <= ? AND s.billable_micros - a.invoiced_micros >= ${CENT}
        AND NOT EXISTS (SELECT 1 FROM ad_invoice i WHERE i.company_id = a.company_id AND i.period = ? AND i.status != 'pending')
        AND NOT EXISTS (SELECT 1 FROM ad_invoice i2 WHERE i2.company_id = a.company_id AND i2.status = 'pending' AND i2.period < ?) LIMIT 200`
  )
    .bind(prev, prev, prev)
    .all<{ company_id: string }>();
  for (const r of results ?? []) {
    try {
      if (await invoiceCompany(env, r.company_id, prev, now)) n++;
    } catch (e) {
      console.error("ads: invoice failed", r.company_id, String((e as Error)?.message || e).slice(0, 200));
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
    adMoney(env, userId, now)
  ]);
  return {
    set_up: balanceConfigured(env),
    seller: ADS_SELLER.name,
    paying: PAYING,
    canPayForAdsUsd: Math.max(0, Math.floor(Math.min(m.paidMicros / CENT, m.capCents - m.usedCents))) / 100,
    limit: `€${m.capEur} (about ${usdText(m.capCents)}) per ${AD_CARD_WINDOW_DAYS} days for this account, ${usdText(m.usedCents)} of it used; it rises with history`,
    setAsideForCampaignsUsd: Math.round(((Number(open?.n) || 0) / MICROS) * 100) / 100,
    ...(bal >= CENT ? { onItsWayBackUsd: Math.floor(bal / CENT) / 100 } : {}),
    ...(p?.ended_at ? { ended: `${p.ended_at.slice(0, 10)}: what isn't used goes back to the founder's balance as the campaigns close` } : {}),
    ...(p?.frozen_at ? { frozen: "while a check runs: nothing runs or goes back" } : {}),
    business: { registrationNumber: p?.registration_number || null, vatNumber: p?.vat_number || null },
    ledger: (ledger.results ?? []).map((l) => ({ at: l.created_at.slice(0, 16).replace("T", " "), kind: l.kind, usd: Math.round((l.amount_micros / MICROS) * 100) / 100, ...(l.note ? { note: l.note } : {}) }))
  };
}
