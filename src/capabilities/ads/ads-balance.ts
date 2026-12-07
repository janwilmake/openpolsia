// The ad balance (research/ads-legal.md "Payments law", "VAT and filings"):
// ad money is held by the BV (ADS_SELLER), on its own Stripe account
// (ADS_STRIPE_SECRET_KEY), per company and owner: never W's usage wallet,
// and never one wallet for both.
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
// - Refunds only (1) within AD_BALANCE.refundDays of a top-up, (2) when the
//   ads service ends, (3) when we stop it, (4) after our error; always to
//   the payment it came from; none while frozen (sanctions).
// No cash-out, no interest, no transfers between companies or owners.
import type { AdsEnv } from "./ad-network";
import { AD_BALANCE, ADS_SELLER } from "./ads-const";
import { getIdentity } from "../../platform/company-identity";

export type BalanceEnv = AdsEnv & {
  ADS_STRIPE_SECRET_KEY?: string;
  ADS_STRIPE_WEBHOOK_SECRET?: string;
  ADS_STRIPE_TAX?: string;
  BETTER_AUTH_URL?: string;
};

const MICROS = 1_000_000;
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

/** One call to the BV's Stripe account. A refusal throws with Stripe's message (never the key). */
export async function bvStripe(env: BalanceEnv, method: "GET" | "POST", path: string, params: Record<string, unknown> = {}, idempotencyKey?: string): Promise<any> {
  if (!env.ADS_STRIPE_SECRET_KEY) throw new Error("The ad balance isn't set up yet.");
  const form = stripeForm(params).toString();
  const res = await fetch(`https://api.stripe.com${path}${method === "GET" && form ? `?${form}` : ""}`, {
    method,
    headers: {
      authorization: `Bearer ${env.ADS_STRIPE_SECRET_KEY}`,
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

/** What we hold for a founder account: its balances and what its open campaigns still have reserved (micros). */
export async function heldFor(db: D1Database, userId: string): Promise<number> {
  const r = await db
    .prepare(
      `SELECT (SELECT COALESCE(SUM(amount_micros), 0) FROM ad_balance_ledger WHERE user_id = ?1)
            + (SELECT COALESCE(SUM(MAX(reserved_micros - charged_micros, 0)), 0) FROM ad_campaign WHERE user_id = ?1 AND funding = 'balance' AND status IN ('launching', 'active', 'paused', 'stopped', 'approved')) AS n`
    )
    .bind(userId)
    .first<{ n: number }>();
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
  const c = await bvStripe(
    env,
    "POST",
    "/v1/customers",
    {
      name: String(i?.organization || i?.name || company.name).slice(0, 200),
      ...(email ? { email } : {}),
      ...(i?.country ? { address: { country: i.country, line1: i.street, city: i.city, postal_code: i.postalCode, state: i.state } } : {}),
      metadata: { company_id: company.id }
    },
    `adcust-${company.id}`
  );
  if (!/^cus_/.test(String(c?.id))) throw new Error("Stripe: no customer came back");
  if (p?.vat_number) await bvStripe(env, "POST", `/v1/customers/${c.id}/tax_ids`, { type: "eu_vat", value: p.vat_number }).catch((e) => console.error("ads: tax id not added", String(e?.message || e).slice(0, 200)));
  await setProfile(env.DB, company.id, { stripe_customer: c.id });
  return c.id;
}

/** A Checkout link to add money to the company's ad balance (the owner's). */
export async function createTopUp(env: BalanceEnv, o: { companyId: string; userId: string; usd: number; returnOrigin: string }, now = Date.now()): Promise<{ ok: true; url: string; amountUsd: number } | { ok: false; error: string }> {
  if (!balanceConfigured(env)) return { ok: false, error: "The ad balance isn't set up yet." };
  const cents = Math.round(Number(o.usd) * 100);
  if (!Number.isFinite(cents) || cents < AD_BALANCE.topUpMinUsd * 100 || cents > AD_BALANCE.topUpMaxUsd * 100) return { ok: false, error: `amountUsd: ${AD_BALANCE.topUpMinUsd} to ${AD_BALANCE.topUpMaxUsd}.` };
  const company = await env.DB.prepare(`SELECT c.id, c.name, c.user_id, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(o.companyId).first<{ id: string; name: string; user_id: string; email: string | null }>();
  if (!company || company.user_id !== o.userId) return { ok: false, error: "Only the company's owner adds money to its ad balance." };
  const p = await adProfile(env.DB, o.companyId);
  if (p?.frozen_at) return { ok: false, error: "The ad balance is frozen while a check runs." };
  if (p?.ended_at) return { ok: false, error: "The ads service of this company has ended." };
  // The cap per founder account (held now, open top-ups, this one): the
  // top-up is claimed in the statement that checks it, so two at once can't both pass
  const claim = `pending:${crypto.randomUUID()}`;
  const held = await heldFor(env.DB, o.userId);
  const ins = await env.DB.prepare(
    `INSERT INTO ad_topup (id, company_id, user_id, amount_cents, currency, status, created_at)
     SELECT ?1, ?2, ?3, ?4, 'usd', 'open', ?5
      WHERE ?6 + (SELECT COALESCE(SUM(amount_cents), 0) FROM ad_topup WHERE user_id = ?3 AND status = 'open' AND created_at > ?7) * ${CENT} + ?4 * ${CENT} <= ?8`
  )
    .bind(claim, company.id, o.userId, cents, nowIso(now), held, nowIso(now - DAY_MS), AD_BALANCE.capPerFounderUsd * MICROS)
    .run();
  if (!ins.meta?.changes) return { ok: false, error: `At most $${AD_BALANCE.capPerFounderUsd} may be held for ads per founder account (now $${(held / MICROS).toFixed(2)}, open top-ups included).` };
  const drop = () => env.DB.prepare(`DELETE FROM ad_topup WHERE id = ?`).bind(claim).run();
  let s: any;
  try {
    s = await makeSession(env, company, cents, o);
  } catch (e) {
    await drop();
    throw e;
  }
  if (!/^cs_/.test(String(s?.id)) || !s?.url) {
    await drop();
    return { ok: false, error: "Stripe didn't give a payment page; try again." };
  }
  await env.DB.prepare(`UPDATE ad_topup SET id = ? WHERE id = ?`).bind(s.id, claim).run();
  return { ok: true, url: String(s.url), amountUsd: cents / 100 };
}

async function makeSession(env: BalanceEnv, company: { id: string; name: string; email: string | null }, cents: number, o: { userId: string; returnOrigin: string }): Promise<any> {
  const customer = await customerOf(env, company, company.email);
  return bvStripe(env, "POST", "/v1/checkout/sessions", {
    mode: "payment",
    customer,
    payment_method_types: ["card"],
    line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: cents, product_data: { name: `Ad balance deposit: ${company.name}`.slice(0, 200), description: "Deposit to your ad balance. VAT is invoiced monthly on use." } } }],
    payment_intent_data: { description: `Ad balance deposit (${ADS_SELLER.name}). VAT is invoiced monthly on use.`, metadata: { ads_topup: "1", company_id: company.id } },
    metadata: { ads_topup: "1", company_id: company.id, user_id: o.userId },
    success_url: `${o.returnOrigin}/?ads_topup=done`,
    cancel_url: `${o.returnOrigin}/?ads_topup=cancelled`
  });
}

/** A paid Checkout (the verified webhook): credited once. */
export async function creditTopUp(db: D1Database, session: { id: string; amount_total?: number; payment_intent?: string; payment_status?: string }, now = Date.now()): Promise<boolean> {
  if (session.payment_status !== "paid") return false;
  const t = await db.prepare(`SELECT * FROM ad_topup WHERE id = ?`).bind(String(session.id)).first<{ company_id: string; user_id: string; amount_cents: number }>();
  if (!t) return false;
  const cents = Math.min(t.amount_cents, Number(session.amount_total) || 0);
  if (cents <= 0) return false;
  const [ins] = await db.batch([
    db
      .prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'topup', ?, ?, ?, ?, ?)`)
      .bind(t.company_id, t.user_id, cents * CENT, `topup:${session.id}`, session.payment_intent ?? null, "deposit (Checkout)", nowIso(now)),
    db.prepare(`UPDATE ad_topup SET status = 'paid', payment_intent = ?, paid_at = COALESCE(paid_at, ?) WHERE id = ?`).bind(session.payment_intent ?? null, nowIso(now), session.id)
  ]);
  return !!ins?.meta?.changes;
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
  let available = Math.min(await balanceOf(db, companyId, userId), o.maxMicros ?? Infinity);
  const { results } = await db
    .prepare(`SELECT * FROM ad_topup WHERE company_id = ? AND user_id = ? AND status = 'paid' AND payment_intent IS NOT NULL ${o.recentOnly ? "AND paid_at > ?" : ""} ORDER BY paid_at DESC`)
    .bind(companyId, userId, ...(o.recentOnly ? [nowIso(now - AD_BALANCE.refundDays * DAY_MS)] : []))
    .all<{ id: string; amount_cents: number; refunded_cents: number; payment_intent: string }>();
  let refunded = 0;
  for (const t of results ?? []) {
    const cents = Math.floor(Math.min(available / CENT, t.amount_cents - t.refunded_cents));
    if (cents < 1) continue;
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
      const r = await bvStripe(env, "POST", "/v1/refunds", { payment_intent: t.payment_intent, amount: cents, reason: "requested_by_customer", metadata: { company_id: companyId, ads_reason: o.reason, ads_pending: pending } }, `adrefund-${pending}`);
      const done = await db.prepare(`UPDATE OR IGNORE ad_balance_ledger SET ref = ?, stripe_id = ? WHERE ref = ?`).bind(`refund:${r.id}`, String(r.id), pending).run();
      // The webhook booked it first: one debit only
      if (!done.meta?.changes) await db.prepare(`DELETE FROM ad_balance_ledger WHERE ref = ?`).bind(pending).run();
      await db.prepare(`UPDATE ad_topup SET refunded_cents = refunded_cents + ? WHERE id = ?`).bind(cents, t.id).run();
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
  const t = charge.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(charge.payment_intent).first<{ id: string; company_id: string; user_id: string }>() : null;
  if (!t) return 0;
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
      .bind(t.company_id, t.user_id, -(Number(r.amount) || 0) * CENT, `refund:${r.id}`, String(r.id), nowIso(now))
      .run();
    if (ins.meta?.changes) n++;
  }
  // Stripe's own total (failed refunds left out)
  await env.DB.prepare(`UPDATE ad_topup SET refunded_cents = ? WHERE id = ?`).bind(total, t.id).run();
  return n;
}

/** A refund that failed after Stripe took it (an expired card): the debit back, once. */
async function creditFailedRefund(env: BalanceEnv, t: { company_id: string; user_id: string }, r: any, now: number): Promise<void> {
  const booked = await env.DB.prepare(`SELECT amount_micros FROM ad_balance_ledger WHERE ref = ? OR ref = ?`).bind(`refund:${r.id}`, String(r?.metadata?.ads_pending || "-")).first<{ amount_micros: number }>();
  if (!booked) return;
  const back = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'refund_failed', ?, ?, ?, 'refund failed at the bank: back on the balance', ?)`)
    .bind(t.company_id, t.user_id, -Number(booked.amount_micros), `refund_failed:${r.id}`, String(r.id), nowIso(now))
    .run();
  // The top-up can be refunded again (to its card) for that amount
  if (back.meta?.changes && r.payment_intent) await env.DB.prepare(`UPDATE ad_topup SET refunded_cents = MAX(0, refunded_cents - ?) WHERE payment_intent = ?`).bind(Number(r.amount) || 0, r.payment_intent).run();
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
export async function bookDispute(env: BalanceEnv, d: { id: string; payment_intent?: string; amount?: number; status?: string }, closed: boolean, now = Date.now()): Promise<{ companyId: string } | null> {
  const t = d.payment_intent ? await env.DB.prepare(`SELECT * FROM ad_topup WHERE payment_intent = ?`).bind(d.payment_intent).first<{ id: string; company_id: string; user_id: string; amount_cents: number }>() : null;
  // Before its top-up was credited (events out of order): Stripe sends it again
  if (!t) throw new Error("dispute before its top-up");
  if (!closed) {
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'dispute', ?, ?, ?, 'disputed at the bank', ?)`)
      .bind(t.company_id, t.user_id, -Math.min(Number(d.amount) || 0, t.amount_cents) * CENT, `dispute:${d.id}`, d.id, nowIso(now))
      .run();
    // Frozen once, when it is new (a redelivery doesn't freeze again what a person unfroze)
    if (ins.meta?.changes) await setProfile(env.DB, t.company_id, { frozen_at: nowIso(now), frozen_reason: "dispute" }, now);
  } else if (d.status === "won" || d.status === "warning_closed") {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at)
       SELECT company_id, user_id, 'dispute_won', -amount_micros, 'dispute_won:' || ?1, ?1, 'dispute won', ?2 FROM ad_balance_ledger WHERE ref = 'dispute:' || ?1`
    )
      .bind(d.id, nowIso(now))
      .run();
  }
  return { companyId: t.company_id };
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

/** The invoice of one company and month (the BV's Stripe): for each
 *  campaign the network cost of that month or before that its charge
 *  covers (its period snapshot, never the overage) less what was invoiced,
 *  as a media line and a fee line; VAT by Stripe Tax when ADS_STRIPE_TAX is
 *  on; paid out of band (from the balance). Claimed once per company and
 *  month (ad_invoice), found again at Stripe by its key after a cut-off.
 *  The VAT the balance paid above what the invoice charges goes back. */
export async function invoiceCompany(env: BalanceEnv, companyId: string, period: string, now = Date.now()): Promise<{ invoice: string; mediaUsd: number; feeUsd: number } | null> {
  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO ad_invoice (company_id, period, status, created_at) VALUES (?, ?, 'pending', ?)`).bind(companyId, period, nowIso(now)).run();
  const state = await env.DB.prepare(`SELECT status, stripe_id FROM ad_invoice WHERE company_id = ? AND period = ?`).bind(companyId, period).first<{ status: string; stripe_id: string | null }>();
  if (!claim.meta?.changes && state?.status !== "pending") return null;
  const { results } = await env.DB.prepare(`SELECT id, network, name, period_spent_micros, invoiced_micros, fee_bps, vat_bps, user_id FROM ad_campaign WHERE company_id = ? AND funding = 'balance' AND period IS NOT NULL AND period <= ? AND period_spent_micros > invoiced_micros`)
    .bind(companyId, period)
    .all<{ id: string; network: string; name: string; period_spent_micros: number; invoiced_micros: number; fee_bps: number; vat_bps: number; user_id: string | null }>();
  const rows = (results ?? []).filter((r) => Math.floor((r.period_spent_micros - r.invoiced_micros) / CENT) >= 1);
  if (!rows.length) {
    await env.DB.prepare(`UPDATE ad_invoice SET status = 'nothing' WHERE company_id = ? AND period = ? AND status = 'pending'`).bind(companyId, period).run();
    return null;
  }
  const company = await env.DB.prepare(`SELECT c.id, c.name, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ id: string; name: string; email: string | null }>();
  if (!company) return null;
  const customer = await customerOf(env, company, company.email);
  const key = `adinv-${companyId}-${period}`;
  // Made before and cut off: the same invoice, found by its key
  const found = await bvStripe(env, "GET", "/v1/invoices/search", { query: `metadata['ads_key']:'${key}'` }).catch(() => null);
  let inv = found?.data?.[0] || null;
  if (!inv) {
    inv = await bvStripe(
      env,
      "POST",
      "/v1/invoices",
      {
        customer,
        collection_method: "send_invoice",
        days_until_due: 0,
        auto_advance: false,
        pending_invoice_items_behavior: "exclude",
        automatic_tax: { enabled: taxOn(env) ? "true" : "false" },
        description: `Advertising services, ${period}`,
        footer: `Paid from your ad balance. ${ADS_SELLER.name}, ${ADS_SELLER.address}, KvK ${ADS_SELLER.kvk}${ADS_SELLER.vat ? `, VAT ${ADS_SELLER.vat}` : ""}.`,
        metadata: { company_id: companyId, period, ads_key: key }
      },
      key
    );
  }
  let media = 0;
  let fee = 0;
  let vatReserved = 0;
  if (inv.status === "draft") {
    for (const r of rows) {
      const m = Math.floor((r.period_spent_micros - r.invoiced_micros) / CENT);
      const f = Math.round((m * r.fee_bps) / 10_000);
      media += m;
      fee += f;
      vatReserved += Math.round(((m + f) * (r.vat_bps || 0)) / 10_000);
      const base = { customer, invoice: inv.id, currency: "usd", tax_behavior: "exclusive", tax_code: AD_BALANCE.taxCode };
      await bvStripe(env, "POST", "/v1/invoiceitems", { ...base, amount: m, description: `Advertising services, ${period}: ${r.network} media, campaign "${r.name}"`.slice(0, 250) }, `${key}-m-${r.id}`);
      if (f > 0) await bvStripe(env, "POST", "/v1/invoiceitems", { ...base, amount: f, description: `Management fee ${r.fee_bps / 100}%, ${r.network}, campaign "${r.name}"`.slice(0, 250) }, `${key}-f-${r.id}`);
    }
    inv = await bvStripe(env, "POST", `/v1/invoices/${inv.id}/finalize`, {}, `${key}-fin`);
  } else {
    for (const r of rows) {
      const m = Math.floor((r.period_spent_micros - r.invoiced_micros) / CENT);
      const f = Math.round((m * r.fee_bps) / 10_000);
      media += m;
      fee += f;
      vatReserved += Math.round(((m + f) * (r.vat_bps || 0)) / 10_000);
    }
  }
  if (inv.status !== "paid") await bvStripe(env, "POST", `/v1/invoices/${inv.id}/pay`, { paid_out_of_band: "true" }, `${key}-pay`);
  for (const r of rows) await env.DB.prepare(`UPDATE ad_campaign SET invoiced_micros = ? WHERE id = ? AND invoiced_micros = ?`).bind(r.invoiced_micros + Math.floor((r.period_spent_micros - r.invoiced_micros) / CENT) * CENT, r.id, r.invoiced_micros).run();
  const tax = Number(inv?.tax) || 0;
  await env.DB.prepare(`UPDATE ad_invoice SET stripe_id = ?, media_micros = ?, fee_micros = ?, total_cents = ?, tax_cents = ?, status = 'paid' WHERE company_id = ? AND period = ?`)
    .bind(inv.id, media * CENT, fee * CENT, Number(inv?.total) || null, tax, companyId, period)
    .run();
  // The VAT reserved and charged above what Stripe Tax charged (a VAT number added later): back on the balance
  const back = vatReserved - tax;
  const payer = rows.find((r) => r.user_id)?.user_id;
  if (back > 0 && payer) {
    await env.DB.prepare(`INSERT OR IGNORE INTO ad_balance_ledger (company_id, user_id, kind, amount_micros, ref, stripe_id, note, created_at) VALUES (?, ?, 'vat_back', ?, ?, ?, ?, ?)`)
      .bind(companyId, payer, back * CENT, `vat_back:${inv.id}`, inv.id, `VAT reserved above the invoice's (${period})`, nowIso(now))
      .run();
  }
  return { invoice: String(inv.id), mediaUsd: media / 100, feeUsd: fee / 100 };
}

/** Daily: in the first days of a month, last month's invoice for every company with spend to invoice up to then. */
export async function invoiceMonth(env: BalanceEnv, now = Date.now()): Promise<number> {
  if (!balanceConfigured(env)) return 0;
  const d = new Date(now);
  if (d.getUTCDate() > 10) return 0;
  const prev = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const { results } = await env.DB.prepare(`SELECT DISTINCT company_id FROM ad_campaign WHERE funding = 'balance' AND period IS NOT NULL AND period <= ? AND period_spent_micros - invoiced_micros >= ${CENT} LIMIT 200`).bind(prev).all<{ company_id: string }>();
  let n = 0;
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
  return {
    set_up: balanceConfigured(env),
    seller: ADS_SELLER.name,
    balanceUsd: Math.round((bal / MICROS) * 100) / 100,
    heldForFounderUsd: Math.round((held / MICROS) * 100) / 100,
    capPerFounderUsd: AD_BALANCE.capPerFounderUsd,
    ...(p?.ended_at ? { ended: `${p.ended_at.slice(0, 10)}: the rest is refunded once the campaigns are closed` } : {}),
    ...(p?.frozen_at ? { frozen: "while a check runs: nothing runs or is refunded" } : {}),
    business: { registrationNumber: p?.registration_number || null, vatNumber: p?.vat_number || null },
    refundableNowUsd: Math.max(0, Math.min(bal / MICROS, (topups.results ?? []).filter((t) => t.paid_at > cutoff).reduce((s, t) => s + (t.amount_cents - t.refunded_cents) / 100, 0))),
    refundRule: `Refunds go to the payment they came from: within ${AD_BALANCE.refundDays} days of a top-up (refund), when the ads service ends (end), or when we stop the service. No cash-out otherwise.`,
    ledger: (ledger.results ?? []).map((l) => ({ at: l.created_at.slice(0, 16).replace("T", " "), kind: l.kind, usd: Math.round((l.amount_micros / MICROS) * 100) / 100, ...(l.note ? { note: l.note } : {}) }))
  };
}
