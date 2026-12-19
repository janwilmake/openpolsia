// The ad balance (Firmkit company files: research/ads-legal.md "Payments law", "VAT and filings"):
// ad money is held by the BV (ADS_SELLER), on its own Stripe account
// (ADS_STRIPE_SECRET_KEY), per company and owner, apart from the usage
// wallet. The wallet never pays for an ad itself; for accounts with the BV
// its paid credit can be moved here (topUpFromWallet). W's never.
//
// - Top-up: Checkout on the BV's account, a deposit without VAT ("VAT is
//   invoiced monthly on use"), credited only from the BV's verified
//   webhook (ads-stripe-hook.ts). At most AD_BALANCE.capPerFounderUsd held
//   per founder account across its companies (balance + open reservations).
// - A campaign reserves its total cap (network spend + fee + VAT) at
//   launch, in one guarded statement; what it didn't use goes back at close.
// - Each month an invoice on the BV's Stripe for what ran: network media and
//   our fee as two lines (tax code AD_BALANCE.taxCode; VAT by Stripe Tax
//   with ADS_STRIPE_TAX), marked paid out of band (paid from the balance).
// - Refunds (from usage credit: back to it) only (1) within AD_BALANCE.refundDays of a top-up, (2) when the
//   ads service ends, (3) when we stop it, (4) after our error; always to
//   the payment it came from; none while frozen (sanctions).
// No cash-out, no interest, no transfers between companies or owners.
import type { AdsEnv } from "./ad-network";
import { AD_BALANCE, ADS, ADS_SELLER, AD_CARD_WINDOW_DAYS } from "./ads-const";
import { AVAILABLE_SQL, walletNumbers } from "../payments/wallet";
import { CREDIT_TO_ADS, REFUNDABLE_KINDS, WALLET_REFUND_DELAY_MS, expiryRule, lotsOf } from "../payments/credit-lots";
import { stripeTaxOn } from "../payments/stripe-tax";
import { BV, BV_ALL_FROM, day, partyOf } from "../../platform/entity";
import { getIdentity } from "../../platform/company-identity";
import { bannedReason, cardUsedCents, CARD_USED_SQL, founderStanding, holdOf, placeHold, recordKey } from "./ads-risk";
import { usdPerUnit } from "./ads-fx";
import { alertOwner } from "../../platform/owner-alert";
import { sha256Hex } from "../../platform/encode";

export type BalanceEnv = AdsEnv & {
  ADS_STRIPE_SECRET_KEY?: string;
  ADS_STRIPE_WEBHOOK_SECRET?: string;
  ADS_STRIPE_TAX?: string;
  BETTER_AUTH_URL?: string;
  /** Whose the account is, and whether usage credit was taxed (topUpFromWallet) */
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
  if (!env.ADS_STRIPE_SECRET_KEY) throw new Error("The ad balance isn't set up yet.");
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

/** A company's ad balance for its owner (micros). */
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
    .prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? AND kind IN ('topup', 'adjustment', 'dispute_won') AND amount_micros > 0 AND created_at > ?`)
    .bind(companyId, userId, nowIso(now - holdDays * DAY_MS))
    .first<{ n: number }>();
  return (await balanceOf(db, companyId, userId)) - (Number(r?.n) || 0) >= 0;
}

// ---------- Reserve and release ----------

/** Reserve a campaign's total cap from the balance: only when it covers it,
 *  checked in the statement that books it, and not while the service is
 *  ended or frozen. "reserved", "dup" (booked before) or "short". */
export async function reserveFromBalance(db: D1Database, o: { companyId: string; userId: string; campaignId: string; micros: number; note: string; now?: number }): Promise<"reserved" | "dup" | "short" | "closed"> {
  const p = await adProfile(db, o.companyId);
  if (p?.ended_at || p?.frozen_at) return "closed";
  const ref = `reserve:${o.campaignId}`;
  const r = await db
    .prepare(
      `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, campaign_id, note, created_at)
       SELECT ?1, ?2, 'reserve', ?3, ?4, ?5, ?6, ?7
        WHERE (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?1 AND user_id = ?2) >= ?8
          AND NOT EXISTS (SELECT 1 FROM ad_profile WHERE company_id = ?1 AND (ended_at IS NOT NULL OR frozen_at IS NOT NULL))`
    )
    .bind(o.companyId, o.userId, -Math.round(o.micros), ref, o.campaignId, o.note.slice(0, 300), nowIso(o.now), Math.round(o.micros))
    .run();
  if (r.meta?.changes) return "reserved";
  return (await db.prepare(`SELECT 1 AS x FROM ad_balance_ledger WHERE ref = ?`).bind(ref).first()) ? "dup" : "short";
}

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

// ---------- Top-up ----------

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
  // second one (a search that fails fails the top-up: tried again, never a duplicate)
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

/** How a top-up is paid (Firmkit company files: research/ads-legal.md "Fraud rules"): iDEAL | Wero
 *  and SEPA bank transfers can't be charged back, so they come first and have
 *  no limit of their own; cards (chargebacks for 120 days or more) only up to
 *  the founder's card limit, with 3D Secure, never prepaid. iDEAL and bank
 *  transfers are paid in euros (the ECB's rate of the day), credited in dollars. */
/** (and "wallet": from usage credit, topUpFromWallet) */
export type TopUpMethod = "ideal" | "bank_transfer" | "card";
export const TOPUP_METHODS: TopUpMethod[] = ["ideal", "bank_transfer", "card"];
const EU_SEPA = new Set([...EU, "NO", "IS", "LI", "CH", "GB", "MC", "SM", "AD", "VA"]);

/** SQL: a payment for the user's usage credit is disputed at the bank, or the dispute was lost (wallet.ts debitDispute, creditDisputeWon) */
const DISPUTED_SQL = (u: string) => `EXISTS (SELECT 1 FROM wallet_ledger d WHERE d.user_id = ${u} AND d.kind = 'dispute' AND NOT EXISTS (SELECT 1 FROM wallet_ledger w WHERE w.ref = 'dispute_won:' || substr(d.ref, 9)))`;

/** A method when none is asked for: iDEAL in the Netherlands, a bank transfer elsewhere in SEPA, else card. */
export const defaultMethod = (country: string): TopUpMethod => (country === "NL" ? "ideal" : EU_SEPA.has(country) ? "bank_transfer" : "card");

/** A top-up row with what the payment was in (charge_cents in charge_currency; dollars when unset). */
interface TopUpRow {
  id: string;
  company_id: string;
  user_id: string;
  amount_cents: number;
  refunded_cents: number;
  status: string;
  payment_intent: string | null;
  method: string | null;
  charge_currency: string | null;
  charge_cents: number | null;
}
const inOther = (t: Pick<TopUpRow, "charge_currency" | "charge_cents">) => !!t.charge_currency && t.charge_currency !== "usd" && Number(t.charge_cents) > 0;
/** An amount of the payment's currency in dollar cents (the rate it was made at). */
export const usdOfCharge = (t: Pick<TopUpRow, "charge_currency" | "charge_cents" | "amount_cents">, x: number) => (inOther(t) ? Math.round((x * t.amount_cents) / Number(t.charge_cents)) : x);
/** Dollar cents in the payment's currency (never more than was paid for them). */
export const chargeOfUsd = (t: Pick<TopUpRow, "charge_currency" | "charge_cents" | "amount_cents">, usd: number) => (inOther(t) ? Math.floor((usd * Number(t.charge_cents)) / t.amount_cents) : usd);

/** Who may add money to a company's ad balance, whichever way it comes: its owner, not frozen, ended, banned, held or in a country we don't serve. */
async function mayAddMoney(env: BalanceEnv, o: { companyId: string; userId: string }, now: number): Promise<{ ok: true; company: { id: string; name: string; email: string | null; made: string }; country: string } | { ok: false; error: string }> {
  const company = await env.DB.prepare(`SELECT c.id, c.name, c.user_id, u.email, u.createdAt AS made FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ id: string; name: string; user_id: string; email: string | null; made: string }>();
  if (!company || company.user_id !== o.userId) return { ok: false, error: "Only the company's owner adds money to its ad balance." };
  const p = await adProfile(env.DB, o.companyId);
  if (p?.frozen_at) return { ok: false, error: "The ad balance is frozen while a check runs." };
  // The UK and Switzerland: businesses only
  const i = await getIdentity(env.DB, o.companyId);
  const country = String(i?.country || "").toUpperCase();
  if (["RU", "BY", "IR", "KP", "SY"].includes(country)) return { ok: false, error: "We don't run ads for businesses or people in Russia, Belarus, Iran, North Korea or Syria." };
  if (!p?.registration_number && BUSINESS_ONLY.includes(country)) return { ok: false, error: "In the United Kingdom and Switzerland we sell ads to businesses only: add the business's registration number first (adBalance business)." };
  if (p?.ended_at) return { ok: false, error: "The ads service of this company has ended." };
  // A banned person, or one held for a review: no money in
  await recordKey(env, o.userId, "email", company.email, now);
  const banned = await bannedReason(env.DB, o.userId);
  if (banned) return { ok: false, error: `Ads aren't possible for this account: ${banned}.` };
  const hold = await holdOf(env.DB, o.userId);
  if (hold) return { ok: false, error: "The ads of this account wait for a person's review; top-ups too." };
  return { ok: true, company, country };
}

/** A Checkout link to add money to the company's ad balance (the owner's). */
export async function createTopUp(
  env: BalanceEnv,
  o: { companyId: string; userId: string; usd: number; returnOrigin: string; method?: TopUpMethod },
  now = Date.now()
): Promise<{ ok: true; url: string; amountUsd: number; method: TopUpMethod; chargeEur?: number } | { ok: false; error: string }> {
  if (!balanceConfigured(env)) return { ok: false, error: "The ad balance isn't set up yet." };
  const cents = Math.round(Number(o.usd) * 100);
  if (!Number.isFinite(cents) || cents < AD_BALANCE.topUpMinUsd * 100 || cents > AD_BALANCE.topUpMaxUsd * 100) return { ok: false, error: `amountUsd: ${AD_BALANCE.topUpMinUsd} to ${AD_BALANCE.topUpMaxUsd}.` };
  if (o.method !== undefined && !TOPUP_METHODS.includes(o.method)) return { ok: false, error: `method: ${TOPUP_METHODS.join(", ")}.` };
  const may = await mayAddMoney(env, o, now);
  if (!may.ok) return may;
  const { company, country } = may;
  const method = o.method || defaultMethod(country);
  // Cards: within the founder's card limit (card top-ups of the last 120 days, open ones too)
  let cardCapCents = 0;
  if (method === "card") {
    const st = await founderStanding(env, o.userId, now);
    cardCapCents = Math.floor(st.cardCapUsd * 100);
    const used = await cardUsedCents(env.DB, o.userId, now);
    if (used + cents > cardCapCents)
      return {
        ok: false,
        error: `Card top-ups are limited to €${st.cardCapEur} (about $${st.cardCapUsd}) per ${AD_CARD_WINDOW_DAYS} days for this account (used: $${(used / 100).toFixed(2)}); the limit rises with history. Pay by iDEAL (method ideal) or bank transfer (method bank_transfer) instead: no limit of their own.`
      };
  }
  // Euros for iDEAL and bank transfers, at the ECB's rate of the day (no rate: no top-up)
  let chargeCents = cents;
  if (method !== "card") {
    const rate = await usdPerUnit("EUR").catch(() => 0);
    if (!(rate > 0)) return { ok: false, error: "The exchange rate isn't available right now; try again in a few minutes." };
    chargeCents = Math.ceil(cents / rate);
  }
  // The cap per founder account (held now, open top-ups, this one), and for a card its
  // limit: the top-up is claimed in the statement that checks them, so two at once can't both pass
  const claim = `pending:${crypto.randomUUID()}`;
  const ins = await env.DB.prepare(
    `INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, method, charge_currency, charge_cents)
     SELECT ?1, ?2, ?3, ?4, 'usd', 'open', ?5, ?9, ?10, ?11
      WHERE ${HELD_SQL("?3")} + (SELECT COALESCE(SUM(amount_cents), 0) FROM ad_topup WHERE user_id = ?3 AND ((status = 'open' AND created_at > ?6) OR status = 'awaiting')) * ${CENT} + ?4 * ${CENT} <= ?7
        AND (?9 != 'card' OR ${CARD_USED_SQL("?3", "?12", "?6")} + ?4 <= ?8)`
  )
    // (a bank transfer awaiting counts whatever its age: expireAwaiting cancels it after AD_BALANCE.awaitDays)
    .bind(claim, company.id, o.userId, cents, nowIso(now), nowIso(now - DAY_MS), AD_BALANCE.capPerFounderUsd * MICROS, cardCapCents, method, method === "card" ? "usd" : "eur", chargeCents, nowIso(now - AD_CARD_WINDOW_DAYS * DAY_MS))
    .run();
  const held = await heldFor(env.DB, o.userId);
  if (!ins.meta?.changes) return { ok: false, error: method === "card" ? `Not within the card limit or the $${AD_BALANCE.capPerFounderUsd} held per founder account (now $${(held / MICROS).toFixed(2)}, open top-ups included).` : `At most $${AD_BALANCE.capPerFounderUsd} may be held for ads per founder account (now $${(held / MICROS).toFixed(2)}, open top-ups included).` };
  const drop = () => env.DB.prepare(`DELETE FROM ad_topup WHERE id = ?`).bind(claim).run();
  let s: any;
  try {
    s = await makeSession(env, company, { method, cents, chargeCents }, o, claim);
  } catch (e) {
    await drop();
    throw e;
  }
  if (!/^cs_/.test(String(s?.id)) || !s?.url) {
    await drop();
    return { ok: false, error: "Stripe didn't give a payment page; try again." };
  }
  await env.DB.prepare(`UPDATE ad_topup SET id = ? WHERE id = ?`).bind(s.id, claim).run();
  return { ok: true, url: String(s.url), amountUsd: cents / 100, method, ...(method !== "card" ? { chargeEur: chargeCents / 100 } : {}) };
}

/**
 * Usage credit to the ad balance, without a payment (Jan, 19 Dec 2026):
 * only where both are the BV's (entity.ts partyOf: W's wallet never pays
 * the BV), and only credit the founder paid for, at least ADS.holdDays ago
 * (a bonus never becomes ads, nor a refund). The wallet's debit
 * (CREDIT_TO_ADS), its ad_topup row (method "wallet") and the ad balance's
 * credit are one D1 transaction; the debit's statement checks everything
 * again, also that the wallet's ledger didn't change since it was read.
 * It counts in the card limit: a card may have paid the credit, and its
 * chargeback comes to the wallet while the ads already ran (wallet-stripe.ts
 * stops the founder's ads then), and none moves while a dispute of it is
 * open or lost. Unused, it goes back to the wallet
 * (refundTopUps), never to a card. Not with VAT on the wallet's top-ups
 * (STRIPE_TAX): ads would be taxed twice.
 */
export async function topUpFromWallet(env: BalanceEnv, o: { companyId: string; userId: string; usd: number }, now = Date.now()): Promise<{ ok: true; amountUsd: number; walletLeftUsd: number } | { ok: false; error: string }> {
  if (!balanceConfigured(env)) return { ok: false, error: "The ad balance isn't set up yet." };
  const cents = Math.round(Number(o.usd) * 100);
  if (!Number.isFinite(cents) || cents < AD_BALANCE.topUpMinUsd * 100 || cents > AD_BALANCE.topUpMaxUsd * 100) return { ok: false, error: `amountUsd: ${AD_BALANCE.topUpMinUsd} to ${AD_BALANCE.topUpMaxUsd}.` };
  const may = await mayAddMoney(env, o, now);
  if (!may.ok) return may;
  if (partyOf({ BV_FROM: env.BV_FROM || "" }, may.company.made, now) !== BV) return { ok: false, error: `Usage credit can pay for ads once this account is with ${BV.name}, from ${day(Date.parse(BV_ALL_FROM))}. Until then: method ideal, bank_transfer or card.` };
  if (stripeTaxOn({ STRIPE_TAX: env.STRIPE_TAX || "" })) return { ok: false, error: "VAT was already paid on usage credit, so it can't pay for ads. Use method ideal, bank_transfer or card." };
  const db = env.DB;
  const micros = cents * CENT;
  if (await db.prepare(`SELECT 1 AS x WHERE ${DISPUTED_SQL("?1")}`).bind(o.userId).first()) return { ok: false, error: "A payment for usage credit is disputed at the bank, or that dispute was lost, so usage credit can't pay for ads. Use method ideal or bank_transfer." };
  // Read before the lots: whatever is booked after it refuses the debit below
  const last = Number((await db.prepare(`SELECT COALESCE(MAX(id), 0) AS n FROM wallet_ledger WHERE user_id = ?`).bind(o.userId).first<{ n: number }>())?.n) || 0;
  const paid = (await lotsOf(db, o.userId, expiryRule(env, now)))
    .filter((l) => (REFUNDABLE_KINDS as readonly string[]).includes(l.kind) && Date.parse(l.expiresAt) > now && Date.parse(l.addedAt) <= now - ADS.holdDays * DAY_MS)
    .reduce((n, l) => n + l.left, 0);
  if (paid < micros) return { ok: false, error: `The wallet has $${(Math.floor(paid / CENT) / 100).toFixed(2)} that can go to ads: credit you paid for at least ${ADS.holdDays} days ago (credit we gave you can't).` };
  const st = await founderStanding(env, o.userId, now);
  const capCents = Math.floor(st.cardCapUsd * 100);
  const used = await cardUsedCents(db, o.userId, now);
  if (used + cents > capCents) return { ok: false, error: `Card top-ups and usage credit together are limited to €${st.cardCapEur} (about $${st.cardCapUsd}) per ${AD_CARD_WINDOW_DAYS} days for this account (used: $${(used / 100).toFixed(2)}); the limit rises with history. iDEAL and bank transfers have no limit of their own.` };
  const id = `wallet:${crypto.randomUUID()}`;
  const ref = `ads:${id}`;
  const at = nowIso(now);
  const [debit] = await db.batch([
    db
      .prepare(
        `INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at)
         SELECT ?1, '${CREDIT_TO_ADS}', -?2, ?3, ?4, 'to the ad balance', ?5
          WHERE ${AVAILABLE_SQL("?1")} >= ?2
            AND (SELECT COALESCE(MAX(id), 0) FROM wallet_ledger WHERE user_id = ?1) = ?6
            AND ${HELD_SQL("?1")} + (SELECT COALESCE(SUM(amount_cents), 0) FROM ad_topup WHERE user_id = ?1 AND ((status = 'open' AND created_at > ?7) OR status = 'awaiting')) * ${CENT} + ?2 <= ?8
            AND ${CARD_USED_SQL("?1", "?9", "?7")} + ?10 <= ?11
            AND NOT ${DISPUTED_SQL("?1")}
            AND NOT EXISTS (SELECT 1 FROM ad_profile WHERE company_id = ?3 AND (ended_at IS NOT NULL OR frozen_at IS NOT NULL))`
      )
      .bind(o.userId, micros, o.companyId, ref, at, last, nowIso(now - DAY_MS), AD_BALANCE.capPerFounderUsd * MICROS, nowIso(now - AD_CARD_WINDOW_DAYS * DAY_MS), cents, capCents),
    db
      .prepare(
        `INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at, paid_at, method, charge_currency, charge_cents)
         SELECT ?1, ?2, ?3, ?4, 'usd', 'paid', ?5, ?5, 'wallet', 'usd', ?4 WHERE EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?6)`
      )
      .bind(id, o.companyId, o.userId, cents, at, ref),
    db
      .prepare(
        `INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, note, created_at)
         SELECT ?1, ?2, 'credit_in', ?3, ?4, 'from usage credit', ?5 WHERE EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?6)`
      )
      .bind(o.companyId, o.userId, micros, `topup:${id}`, at, ref)
  ]);
  if (!debit?.meta?.changes) return { ok: false, error: `Nothing was moved: the wallet or the ad balance changed meanwhile, or more than $${AD_BALANCE.capPerFounderUsd} would be held for this account. Check both (wallet, adBalance) and try again.` };
  return { ok: true, amountUsd: cents / 100, walletLeftUsd: Math.floor((await walletNumbers(db, o.userId)).available / CENT) / 100 };
}

/** What a top-up from usage credit has left, back to the wallet it came from:
 *  one D1 transaction, checked against the balance and against a second
 *  return at once. False: nothing moved. A deleted account whose wallet was
 *  refunded already (account.ts refundClosedWallets) gets another refund,
 *  its usual delay from now (refundWallet books the first one if its webhook is late). */
async function returnToWallet(db: D1Database, t: TopUpRow, cents: number, reason: RefundReason, now: number): Promise<boolean> {
  const ref = `refund:${t.id}:${t.refunded_cents}`;
  const at = nowIso(now);
  const there = `EXISTS (SELECT 1 FROM ad_topup WHERE id = ?1 AND refunded_cents = ?2)`;
  const [debit] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, note, created_at)
         SELECT ?3, ?4, 'credit_back', -?5, ?6, ?7, ?8 WHERE ${there} AND (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?3 AND user_id = ?4) >= ?5`
      )
      .bind(t.id, t.refunded_cents, t.company_id, t.user_id, cents * CENT, ref, `back to usage credit (${reason})`, at),
    // (the same conditions: the ad balance's debit is there, and this top-up's total didn't move yet)
    db
      .prepare(
        `INSERT OR IGNORE INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, note, created_at)
         SELECT ?3, '${CREDIT_TO_ADS}', ?4, ?5, ?6, 'back from the ad balance', ?7 WHERE ${there} AND EXISTS (SELECT 1 FROM ad_balance_ledger WHERE ref = ?8)`
      )
      .bind(t.id, t.refunded_cents, t.user_id, cents * CENT, t.company_id, `ads:${ref}`, at, ref),
    db.prepare(`UPDATE ad_topup SET refunded_cents = ?2 + ?3 WHERE id = ?1 AND refunded_cents = ?2 AND EXISTS (SELECT 1 FROM ad_balance_ledger WHERE ref = ?4)`).bind(t.id, t.refunded_cents, cents, ref),
    db
      .prepare(`UPDATE account_deletion SET wallet_refund_at = NULL, wallet_refund_after = ?2 WHERE user_id = ?1 AND done_at IS NOT NULL AND wallet_refund_at IS NOT NULL AND EXISTS (SELECT 1 FROM wallet_ledger WHERE ref = ?3)`)
      .bind(t.user_id, nowIso(now + WALLET_REFUND_DELAY_MS), `ads:${ref}`)
  ]);
  return !!debit?.meta?.changes;
}

async function makeSession(env: BalanceEnv, company: { id: string; name: string; email: string | null }, pay: { method: TopUpMethod; cents: number; chargeCents: number }, o: { userId: string; returnOrigin: string }, claim: string): Promise<any> {
  const customer = await customerOf(env, company, company.email);
  const eur = pay.method !== "card";
  const name = `Ad balance deposit: ${company.name}${eur ? ` ($${(pay.cents / 100).toFixed(2)})` : ""}`.slice(0, 200);
  return bvStripe(env, "POST", "/v1/checkout/sessions", {
    mode: "payment",
    customer,
    ...(pay.method === "card"
      ? // 3D Secure asked whenever the card supports it (the liability shift)
        { payment_method_types: ["card"], payment_method_options: { card: { request_three_d_secure: "any" } } }
      : pay.method === "ideal"
        ? { payment_method_types: ["ideal"] }
        : { payment_method_types: ["customer_balance"], payment_method_options: { customer_balance: { funding_type: "bank_transfer", bank_transfer: { type: "eu_bank_transfer", eu_bank_transfer: { country: "NL" } } } } }),
    line_items: [{ quantity: 1, price_data: { currency: eur ? "eur" : "usd", unit_amount: eur ? pay.chargeCents : pay.cents, product_data: { name, description: "Deposit to your ad balance. VAT is invoiced monthly on use." } } }],
    payment_intent_data: { description: `Ad balance deposit (${ADS_SELLER.name}). VAT is invoiced monthly on use.`, metadata: { ads_topup: "1", company_id: company.id, user_id: o.userId } },
    // The claim too: a session whose row wasn't renamed is still found
    client_reference_id: claim,
    metadata: { ads_topup: "1", company_id: company.id, user_id: o.userId, ads_claim: claim, ads_method: pay.method },
    success_url: `${o.returnOrigin}/?ads_topup=done`,
    cancel_url: `${o.returnOrigin}/?ads_topup=cancelled`
  });
}

/** A Checkout finished: a bank transfer not paid yet waits (awaiting, still
 *  counted in the cap); paid, it is credited once. A card payment is read
 *  back first (no card details: Stripe sends it again): a prepaid card is
 *  refused (refunded whole, nothing credited), its fingerprint is kept (a ban
 *  follows it; live mode only, test cards are shared), and a banned person's
 *  card is refused and holds the account for a review. */
export async function creditTopUp(env: BalanceEnv, session: { id: string; amount_total?: number; payment_intent?: string; payment_status?: string; metadata?: Record<string, string> }, now = Date.now()): Promise<boolean> {
  const db = env.DB;
  // Its row by the session, or by the claim it was made under (a rename that was cut off)
  const claim = String(session.metadata?.ads_claim || "");
  if (/^pending:/.test(claim)) await db.prepare(`UPDATE OR IGNORE ad_topup SET id = ? WHERE id = ?`).bind(String(session.id), claim).run();
  if (session.payment_status !== "paid") {
    // A bank transfer: the instructions were shown, the money comes later (async_payment_succeeded)
    if (session.payment_status === "unpaid") await db.prepare(`UPDATE ad_topup SET status = 'awaiting', payment_intent = COALESCE(payment_intent, ?) WHERE id = ? AND status = 'open'`).bind(session.payment_intent ?? null, String(session.id)).run();
    return false;
  }
  const t = await db.prepare(`SELECT * FROM ad_topup WHERE id = ?`).bind(String(session.id)).first<TopUpRow>();
  // Paid but unknown here: Stripe sends it again (never lost)
  if (!t) throw new Error("a paid top-up without its row");
  const pi = session.payment_intent ?? null;
  // Refused before: its refund made sure of (a retry after a refund that failed)
  if (t.status === "refused") {
    if (pi) await refundRefused(env, t, pi, "a refused top-up");
    return false;
  }
  if ((t.method || "card") === "card" && pi && !(await db.prepare(`SELECT 1 AS x FROM ad_balance_ledger WHERE ref = ?`).bind(`topup:${session.id}`).first())) {
    const intent = await bvStripe(env, "GET", `/v1/payment_intents/${encodeURIComponent(pi)}`, { expand: ["latest_charge"] });
    const card = intent?.latest_charge?.payment_method_details?.card || null;
    // No card details (another way of paying through the card form): never credited unchecked, refused and refunded
    if (card) {
      await db.prepare(`UPDATE ad_topup SET card_fingerprint = ?, card_funding = ? WHERE id = ?`).bind(card.fingerprint ?? null, card.funding ?? null, t.id).run();
      if (intent?.livemode !== false) await recordKey(env, t.user_id, "card", card.fingerprint, now);
    }
    const banned = await bannedReason(db, t.user_id);
    if (!card || card.funding === "prepaid" || banned) {
      // Refused: marked first (never credited after this), then the whole payment back; a refund that fails throws, and Stripe's retry refunds again
      await db.prepare(`UPDATE ad_topup SET status = 'refused', payment_intent = ? WHERE id = ?`).bind(pi, t.id).run();
      if (banned) await placeHold(db, t.user_id, `a card of a person banned from ads (${banned})`, now);
      await refundRefused(env, t, pi, banned ? "banned card" : !card ? "no card details" : "prepaid card");
      return false;
    }
  }
  // Paid in full (Stripe marks a bank transfer paid only once it is all there; more goes to the customer's cash balance)
  const cents = t.amount_cents;
  const [ins] = await db.batch([
    db
      .prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'topup', ?, ?, ?, ?, ?)`)
      .bind(t.company_id, t.user_id, cents * CENT, `topup:${session.id}`, pi, `deposit (${t.method || "card"})`, nowIso(now)),
    db.prepare(`UPDATE ad_topup SET status = 'paid', payment_intent = ?, paid_at = COALESCE(paid_at, ?) WHERE id = ?`).bind(pi, nowIso(now), session.id)
  ]);
  return !!ins?.meta?.changes;
}

/** A refused top-up's whole payment back, once: nothing when a refund of it is already made or under way. */
async function refundRefused(env: BalanceEnv, t: TopUpRow, pi: string, why: string): Promise<void> {
  const list = await bvStripe(env, "GET", "/v1/refunds", { payment_intent: pi, limit: 10 });
  if ((list?.data || []).some((r: any) => r?.status !== "failed" && r?.status !== "canceled")) return;
  try {
    await bvStripe(env, "POST", "/v1/refunds", { payment_intent: pi, reason: /banned/.test(why) ? "fraudulent" : "requested_by_customer", metadata: { company_id: t.company_id, ads_reason: why } });
  } catch (e) {
    // Refunded meanwhile: done
    if (/already been refunded|already refunded/i.test(String((e as Error)?.message))) return;
    throw e;
  }
}

// ---------- Refunds ----------

export type RefundReason = "within14days" | "ended" | "stopped" | "error";

/**
 * Refund the unused balance to the top-ups it came from, newest first
 * (recentOnly: only top-ups paid within AD_BALANCE.refundDays). Each
 * refund is booked as a pending debit first (guarded by the balance), then
 * sent to Stripe with an idempotency key; refused, the debit goes.
 */
export async function refundTopUps(env: BalanceEnv, companyId: string, userId: string, o: { reason: RefundReason; recentOnly: boolean; maxMicros?: number }, now = Date.now()): Promise<{ refundedUsd: number; left: number }> {
  const db = env.DB;
  const p = await adProfile(db, companyId);
  if (p?.frozen_at) throw new Error("The ad balance is frozen: no refund.");
  const hit = await db.prepare(`SELECT 1 AS x FROM ad_sanction_hit WHERE user_id = ? AND status IN ('open', 'confirmed') LIMIT 1`).bind(userId).first();
  if (hit) throw new Error("A sanctions check is open or confirmed: no refund.");
  // Credit we gave (admin corrections) is never paid out to a card: only what came from top-ups
  const given = await db.prepare(`SELECT COALESCE(SUM(amount_micros), 0) AS n FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? AND kind = 'adjustment'`).bind(companyId, userId).first<{ n: number }>();
  const bal = await balanceOf(db, companyId, userId);
  let available = Math.min(bal - Math.min(Math.max(0, Number(given?.n) || 0), Math.max(0, bal)), o.maxMicros ?? Infinity);
  const { results } = await db
    .prepare(`SELECT * FROM ad_topup WHERE company_id = ? AND user_id = ? AND status = 'paid' AND (payment_intent IS NOT NULL OR method = 'wallet') ${o.recentOnly ? "AND paid_at > ?" : ""} ORDER BY paid_at DESC`)
    .bind(companyId, userId, ...(o.recentOnly ? [nowIso(now - AD_BALANCE.refundDays * DAY_MS)] : []))
    .all<TopUpRow & { payment_intent: string }>();
  // A bank transfer's refund goes to the customer's bank: Stripe asks them for it by email
  const email = (results ?? []).some((t) => t.method === "bank_transfer") ? (await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null }>())?.email : null;
  let refunded = 0;
  for (const t of results ?? []) {
    const cents = Math.floor(Math.min(available / CENT, t.amount_cents - t.refunded_cents));
    if (cents < 1) continue;
    // From usage credit: back to it, no payment to refund
    if (t.method === "wallet") {
      if (!(await returnToWallet(db, t, cents, o.reason, now))) break;
      refunded += cents;
      available -= cents * CENT;
      continue;
    }
    // In the payment's currency (euros for iDEAL and bank transfers, at the rate it was paid at)
    const charge = chargeOfUsd(t, cents);
    if (charge < 1) continue;
    const pending = `refund-pending:${crypto.randomUUID()}`;
    const held = await db
      .prepare(
        `INSERT INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at)
         SELECT ?1, ?2, 'refund', ?3, ?4, ?5, ?6, ?7 WHERE (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE company_id = ?1 AND user_id = ?2) >= ?8`
      )
      .bind(companyId, userId, -cents * CENT, pending, t.payment_intent, `refund (${o.reason})`, nowIso(now), cents * CENT)
      .run();
    if (!held.meta?.changes) break;
    try {
      const r = await bvStripe(
        env,
        "POST",
        "/v1/refunds",
        { payment_intent: t.payment_intent, amount: charge, reason: "requested_by_customer", ...(t.method === "bank_transfer" && email ? { instructions_email: email } : {}), metadata: { company_id: companyId, ads_reason: o.reason, ads_pending: pending } },
        `adrefund-${pending}`
      );
      const done = await db.prepare(`UPDATE OR IGNORE ad_balance_ledger SET ref = ?, stripe_id = ? WHERE ref = ?`).bind(`refund:${r.id}`, String(r.id), pending).run();
      // The webhook booked it first: one debit only
      if (!done.meta?.changes) await db.prepare(`DELETE FROM ad_balance_ledger WHERE ref = ?`).bind(pending).run();
      // Never past what Stripe's own total says (the webhook may have set it, this refund included)
      await db.prepare(`UPDATE ad_topup SET refunded_cents = MAX(refunded_cents, ?) WHERE id = ?`).bind(t.refunded_cents + cents, t.id).run();
      refunded += cents;
      available -= cents * CENT;
    } catch (e) {
      // Refused at Stripe: no refund, no debit. (A refund that may have gone
      // through, a timeout, is matched by the webhook or the sweep by its pending ref.)
      if (/^Stripe: /.test(String((e as Error)?.message))) await db.prepare(`DELETE FROM ad_balance_ledger WHERE ref = ?`).bind(pending).run();
      throw e;
    }
  }
  return { refundedUsd: refunded / 100, left: Math.max(0, await balanceOf(db, companyId, userId)) / MICROS };
}

/** Refunds Stripe made (ours or from its dashboard), from the verified
 *  webhook: each booked once by its id. The top-up's refunded total follows. */
export async function bookRefunds(env: BalanceEnv, charge: { id: string; payment_intent?: string }, now = Date.now()): Promise<number> {
  const t = charge.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(charge.payment_intent).first<TopUpRow>() : null;
  // A refused top-up (a prepaid card) was refunded whole and never credited: nothing to book
  if (!t || t.status === "refused") return 0;
  const list = await bvStripe(env, "GET", "/v1/refunds", { charge: charge.id, limit: 100 });
  let n = 0;
  let total = 0;
  for (const r of list?.data || []) {
    if (r?.status === "failed" || r?.status === "canceled") {
      await creditFailedRefund(env, t, r, now);
      continue;
    }
    total += Number(r.amount) || 0;
    // Our own refund whose pending debit wasn't renamed (cut off after Stripe took it): renamed now, never booked twice
    const pend = String(r?.metadata?.ads_pending || "");
    if (/^refund-pending:/.test(pend)) await env.DB.prepare(`UPDATE OR IGNORE ad_balance_ledger SET ref = ?, stripe_id = ? WHERE ref = ?`).bind(`refund:${r.id}`, String(r.id), pend).run();
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'refund', ?, ?, ?, 'refunded at Stripe', ?)`)
      .bind(t.company_id, t.user_id, -usdOfCharge(t, Number(r.amount) || 0) * CENT, `refund:${r.id}`, String(r.id), nowIso(now))
      .run();
    if (ins.meta?.changes) n++;
  }
  // Stripe's own total (failed refunds left out), in dollars (rounded up: never refunded twice)
  const totalUsd = inOther(t) ? Math.ceil((total * t.amount_cents) / Number(t.charge_cents)) : total;
  await env.DB.prepare(`UPDATE ad_topup SET refunded_cents = ? WHERE id = ?`).bind(Math.min(t.amount_cents, totalUsd), t.id).run();
  return n;
}

/** A refund that failed after Stripe took it (an expired card): the debit back, once. */
async function creditFailedRefund(env: BalanceEnv, t: { company_id: string; user_id: string }, r: any, now: number): Promise<void> {
  const topup = r.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(r.payment_intent).first<TopUpRow>() : null;
  // A refused top-up's refund, or a bank transfer's (Stripe keeps that money on the customer's cash balance,
  // where it would pay the next transfer): never back on the ad balance; a person refunds it by hand
  // (a canceled bank-transfer refund goes back to the payment, not the cash balance: back on the ad balance as usual)
  if (topup && (topup.status === "refused" || (topup.method === "bank_transfer" && r.status === "failed"))) {
    if (env.ADMIN_EMAILS && env.RESEND_API_KEY)
      await alertOwner(
        env as any,
        `ads_refund_failed:${r.id}`,
        "Ads: a refund failed",
        `<p>Refund ${String(r.id).replace(/[<>&"]/g, "")} of top-up ${topup.id.replace(/[<>&"]/g, "")} (${topup.method || "card"}, ${topup.status}) failed at the bank. It is not put back on the ad balance: refund the customer by hand (a bank transfer's money sits on their Stripe cash balance).</p>`,
        365 * 86400_000
      ).catch(() => {});
    return;
  }
  const booked = await env.DB.prepare(`SELECT amount_micros FROM ad_balance_ledger WHERE ref = ? OR ref = ?`).bind(`refund:${r.id}`, String(r?.metadata?.ads_pending || "-")).first<{ amount_micros: number }>();
  if (!booked) return;
  const back = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'refund_failed', ?, ?, ?, 'refund failed at the bank: back on the balance', ?)`)
    .bind(t.company_id, t.user_id, -Number(booked.amount_micros), `refund_failed:${r.id}`, String(r.id), nowIso(now))
    .run();
  // The top-up can be refunded again (to its card) for that amount
  const row = back.meta?.changes && r.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(r.payment_intent).first<TopUpRow>() : null;
  if (row) await env.DB.prepare(`UPDATE ad_topup SET refunded_cents = MAX(0, refunded_cents - ?) WHERE id = ?`).bind(usdOfCharge(row, Number(r.amount) || 0), row.id).run();
}

/** One refund's update (charge.refund.updated): failed, its debit goes back. */
export async function refundUpdated(env: BalanceEnv, r: { id: string; status?: string; payment_intent?: string; metadata?: Record<string, string> }, now = Date.now()): Promise<boolean> {
  if (r.status !== "failed" && r.status !== "canceled") return false;
  const t = r.payment_intent ? await env.DB.prepare(`SELECT company_id, user_id FROM ad_topup WHERE payment_intent = ?`).bind(r.payment_intent).first<{ company_id: string; user_id: string }>() : null;
  if (!t) return false;
  await creditFailedRefund(env, t, r, now);
  return true;
}

/** Pending refund debits older than an hour (a refund cut off before its
 *  answer): matched at Stripe by their pending ref, renamed if it was
 *  made, else dropped (nothing was refunded). */
export async function sweepPendingRefunds(env: BalanceEnv, now = Date.now()): Promise<void> {
  if (!balanceConfigured(env)) return;
  const { results } = await env.DB.prepare(`SELECT ref, stripe_id FROM ad_balance_ledger WHERE ref LIKE 'refund-pending:%' AND created_at < ? LIMIT 20`).bind(nowIso(now - 3600_000)).all<{ ref: string; stripe_id: string | null }>();
  for (const p of results ?? []) {
    if (!p.stripe_id) continue;
    const list = await bvStripe(env, "GET", "/v1/refunds", { payment_intent: p.stripe_id, limit: 100 }).catch(() => null);
    if (!list) continue;
    const r = (list.data || []).find((x: any) => x?.metadata?.ads_pending === p.ref);
    if (r && r.status !== "failed" && r.status !== "canceled") await env.DB.prepare(`UPDATE OR IGNORE ad_balance_ledger SET ref = ?, stripe_id = ? WHERE ref = ?`).bind(`refund:${r.id}`, String(r.id), p.ref).run();
    // Renamed, or never made: the pending row goes (when renamed above it no longer matches)
    await env.DB.prepare(`DELETE FROM ad_balance_ledger WHERE ref = ?`).bind(p.ref).run();
  }
}

/** A dispute on a top-up: debited at once (once), the service frozen; won, credited back. */
export async function bookDispute(env: BalanceEnv, d: { id: string; payment_intent?: string; amount?: number; status?: string }, closed: boolean, now = Date.now()): Promise<{ companyId: string; userId: string; isNew: boolean } | null> {
  const t = d.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(d.payment_intent).first<TopUpRow>() : null;
  if (!t) {
    // An ad top-up's dispute before the top-up was credited: Stripe sends it again. Another charge of the BV's: not ours here
    // (a lookup error throws too: Stripe sends it again)
    const pi = d.payment_intent ? await bvStripe(env, "GET", `/v1/payment_intents/${encodeURIComponent(d.payment_intent)}`) : null;
    if (pi?.metadata?.ads_topup === "1") throw new Error("dispute before its top-up");
    return null;
  }
  let isNew = false;
  if (!closed) {
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'dispute', ?, ?, ?, 'disputed at the bank', ?)`)
      // A refused top-up was never credited: nothing to take back (the dispute is still recorded)
      .bind(t.company_id, t.user_id, t.status === "refused" ? 0 : -Math.min(usdOfCharge(t, Number(d.amount) || 0), t.amount_cents) * CENT, `dispute:${d.id}`, d.id, nowIso(now))
      .run();
    // Frozen once, when it is new (a redelivery doesn't freeze again what a person unfroze)
    isNew = !!ins.meta?.changes;
    if (isNew) await setProfile(env.DB, t.company_id, { frozen_at: nowIso(now), frozen_reason: "dispute" }, now);
  } else if (d.status === "won" || d.status === "warning_closed") {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at)
       SELECT company_id, user_id, 'dispute_won', -amount_micros, 'dispute_won:' || ?1, ?1, 'dispute won', ?2 FROM ad_balance_ledger WHERE ref = 'dispute:' || ?1`
    )
      .bind(d.id, nowIso(now))
      .run();
  }
  return { companyId: t.company_id, userId: t.user_id, isNew };
}

/** The founder of a top-up's payment, and whether this event (a dispute, a fraud warning: its ref) was seen before. */
export async function eventOwner(db: D1Database, paymentIntent: string | undefined, ref: string): Promise<{ companyId: string; userId: string; seen: boolean } | null> {
  const t = paymentIntent ? await db.prepare(`SELECT company_id, user_id FROM ad_topup WHERE payment_intent = ?`).bind(paymentIntent).first<{ company_id: string; user_id: string }>() : null;
  if (!t) return null;
  const seen = !!(await db.prepare(`SELECT 1 AS x FROM ad_balance_ledger WHERE ref = ?`).bind(ref).first());
  return { companyId: t.company_id, userId: t.user_id, seen };
}

/** A Stripe early fraud warning on a top-up: recorded once (a zero ledger line) with the company's ad balance frozen.
 *  The founder and whether it is new, or null. A redelivery after a person unfroze it changes nothing. */
export async function bookFraudWarning(env: BalanceEnv, w: { id: string; payment_intent?: string }, now = Date.now()): Promise<{ companyId: string; userId: string; isNew: boolean } | null> {
  const t = await eventOwner(env.DB, w.payment_intent, `efw:${w.id}`);
  if (!t) return null;
  const ins = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'fraud_warning', 0, ?, ?, 'early fraud warning', ?)`)
    .bind(t.companyId, t.userId, `efw:${w.id}`, w.id, nowIso(now))
    .run();
  const isNew = !!ins.meta?.changes;
  if (isNew) await setProfile(env.DB, t.companyId, { frozen_at: nowIso(now), frozen_reason: "fraud warning" }, now);
  return { companyId: t.companyId, userId: t.userId, isNew };
}

/** Bank transfers not arrived after AD_BALANCE.awaitDays: their payment cancelled at Stripe (expired), so they no longer count in the cap. */
export async function expireAwaiting(env: BalanceEnv, now = Date.now()): Promise<number> {
  if (!balanceConfigured(env)) return 0;
  const { results } = await env.DB.prepare(`SELECT id, payment_intent FROM ad_topup WHERE status = 'awaiting' AND created_at < ? LIMIT 20`).bind(nowIso(now - AD_BALANCE.awaitDays * DAY_MS)).all<{ id: string; payment_intent: string | null }>();
  let n = 0;
  for (const t of results ?? []) {
    try {
      if (t.payment_intent) await bvStripe(env, "POST", `/v1/payment_intents/${encodeURIComponent(t.payment_intent)}/cancel`, {});
      await env.DB.prepare(`UPDATE ad_topup SET status = 'expired' WHERE id = ? AND status = 'awaiting'`).bind(t.id).run();
      n++;
    } catch (e) {
      // Cancelled before: expired now. Paid meanwhile: the webhook credits it (read again next time)
      if (/status of canceled/i.test(String((e as Error)?.message))) await env.DB.prepare(`UPDATE ad_topup SET status = 'expired' WHERE id = ? AND status = 'awaiting'`).bind(t.id).run();
      console.error("ads: awaiting top-up not cancelled", t.id, String((e as Error)?.message || e).slice(0, 200));
    }
  }
  return n;
}

// ---------- The service ends ----------

/** The ads service of a company ends (the founder, us, a transfer): no new campaigns; the rest is refunded once its campaigns closed (adsTick). */
export async function markEnded(db: D1Database, companyId: string, reason: string, now = Date.now()): Promise<void> {
  await setProfile(db, companyId, { ended_at: nowIso(now), ended_reason: reason.slice(0, 100) }, now);
}

/** Companies whose service ended with money left and no open campaign: refund it all (to each top-up). */
export async function refundEnded(env: BalanceEnv, now = Date.now()): Promise<number> {
  if (!balanceConfigured(env)) return 0;
  const { results } = await env.DB.prepare(
    `SELECT l.company_id, l.user_id, p.ended_reason FROM ad_balance_ledger l LEFT JOIN ad_profile p ON p.company_id = l.company_id
      WHERE p.frozen_at IS NULL
        AND (p.refund_tried_at IS NULL OR p.refund_tried_at < ?1)
        AND (p.ended_at IS NOT NULL OR COALESCE((SELECT c.user_id FROM "company" c WHERE c.id = l.company_id), '') != l.user_id)
        AND EXISTS (SELECT 1 FROM ad_topup t WHERE t.company_id = l.company_id AND t.user_id = l.user_id AND t.status = 'paid' AND t.amount_cents > t.refunded_cents)
        AND NOT EXISTS (SELECT 1 FROM ad_campaign c WHERE c.company_id = l.company_id AND c.user_id = l.user_id AND c.status IN ('launching', 'active', 'paused', 'stopped', 'approved') AND c.funding = 'balance')
      GROUP BY l.company_id, l.user_id HAVING SUM(l.amount_micros) >= ${CENT} ORDER BY MIN(l.id) LIMIT 50`
  )
    .bind(nowIso(now - 6 * 3600_000))
    .all<{ company_id: string; user_id: string; ended_reason: string | null }>();
  let n = 0;
  for (const r of results ?? []) {
    // Tried now: a refund Stripe refuses isn't tried again for 6 hours
    await setProfile(env.DB, r.company_id, { refund_tried_at: nowIso(now) }, now);
    try {
      const why = (r.ended_reason || "") as string;
      await refundTopUps(env, r.company_id, r.user_id, { reason: why === "stopped" || why === "error" ? (why as RefundReason) : "ended", recentOnly: false }, now);
      n++;
    } catch (e) {
      console.error("ads: ended balance not refunded", r.company_id, String((e as Error)?.message || e).slice(0, 200));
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
        footer: `Paid from your ad balance. ${ADS_SELLER.name}, ${ADS_SELLER.address}, KvK ${ADS_SELLER.kvk}${ADS_SELLER.vat ? `, VAT ${ADS_SELLER.vat}` : ""}.`,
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

export async function balanceView(env: BalanceEnv, companyId: string, userId: string, now = Date.now()) {
  const db = env.DB;
  const [bal, held, p, topups, ledger] = await Promise.all([
    balanceOf(db, companyId, userId),
    heldFor(db, userId),
    adProfile(db, companyId),
    db.prepare(`SELECT id, amount_cents, refunded_cents, paid_at FROM ad_topup WHERE company_id = ? AND user_id = ? AND status = 'paid' ORDER BY paid_at DESC LIMIT 10`).bind(companyId, userId).all<{ id: string; amount_cents: number; refunded_cents: number; paid_at: string }>(),
    db.prepare(`SELECT kind, amount_micros, note, created_at FROM ad_balance_ledger WHERE company_id = ? AND user_id = ? ORDER BY id DESC LIMIT 15`).bind(companyId, userId).all<{ kind: string; amount_micros: number; note: string | null; created_at: string }>()
  ]);
  const cutoff = nowIso(now - AD_BALANCE.refundDays * DAY_MS);
  const [st, cardUsed, waiting] = await Promise.all([
    founderStanding(env, userId, now),
    cardUsedCents(db, userId, now),
    db.prepare(`SELECT method, amount_cents, status, created_at FROM ad_topup WHERE company_id = ? AND user_id = ? AND status IN ('awaiting', 'refused') AND created_at > ? ORDER BY created_at DESC LIMIT 5`).bind(companyId, userId, nowIso(now - 30 * DAY_MS)).all<{ method: string | null; amount_cents: number; status: string; created_at: string }>()
  ]);
  return {
    set_up: balanceConfigured(env),
    seller: ADS_SELLER.name,
    paying: `iDEAL (method ideal) and bank transfers (bank_transfer, in euros, 1 to 2 working days) first: no limit of their own. Cards (card, no prepaid ones) and usage credit the founder paid for (wallet) together: at most €${st.cardCapEur} (about $${st.cardCapUsd}) per ${AD_CARD_WINDOW_DAYS} days for this account (used $${(cardUsed / 100).toFixed(2)}), rising with history.`,
    ...((waiting.results ?? []).length ? { topUpsWaiting: (waiting.results ?? []).map((t) => ({ at: t.created_at.slice(0, 10), usd: t.amount_cents / 100, method: t.method || "card", status: t.status === "refused" ? "refused (a prepaid card, or a card we can't take): paid back in full" : "waiting for the bank transfer" })) } : {}),
    balanceUsd: Math.round((bal / MICROS) * 100) / 100,
    heldForFounderUsd: Math.round((held / MICROS) * 100) / 100,
    capPerFounderUsd: AD_BALANCE.capPerFounderUsd,
    ...(p?.ended_at ? { ended: `${p.ended_at.slice(0, 10)}: the rest is refunded once the campaigns are closed` } : {}),
    ...(p?.frozen_at ? { frozen: "while a check runs: nothing runs or is refunded" } : {}),
    business: { registrationNumber: p?.registration_number || null, vatNumber: p?.vat_number || null },
    refundableNowUsd: Math.max(0, Math.min(bal / MICROS, (topups.results ?? []).filter((t) => t.paid_at > cutoff).reduce((s, t) => s + (t.amount_cents - t.refunded_cents) / 100, 0))),
    refundRule: `Refunds go to where the money came from (the payment, or usage credit): within ${AD_BALANCE.refundDays} days of a top-up (refund), when the ads service ends (end), or when we stop the service. No cash-out otherwise.`,
    ledger: (ledger.results ?? []).map((l) => ({ at: l.created_at.slice(0, 16).replace("T", " "), kind: l.kind, usd: Math.round((l.amount_micros / MICROS) * 100) / 100, ...(l.note ? { note: l.note } : {}) }))
  };
}
