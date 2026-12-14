// The founder's money in one place (/billing, pages/billing.ts): every
// company they own, or one (?company=). What recurs, what they paid, what
// each company used from the wallet per month, the companies' own sales.
//
// - The payer is the company's owner (billing-cycle.ts): recurring items
//   only of companies the founder owns now; payments only the founder's
//   own (their wallet's ledger, their ad balance, their old plan's
//   invoices, domains they paid by card: not those paid before a handover
//   to them). A former company's wallet use shows as "Other".
// - Prices are the code's that charges them, never worked out here: a
//   domain's nextRenewalPriceCents (Cloudflare's + the margin it was bought
//   with), a number's phone_number.monthly_micros (Twilio's + PHONE_MARKUP_BPS,
//   fixed at purchase, charged monthly by phoneTick). The old Company plan's
//   price isn't stored with its discounts: "—".
// - All from D1, a few queries per view: no company DO. Wallet use is the
//   ledger's spend kinds (SPEND_KINDS_SQL, as the statement and the monthly
//   limit count it), by the month it was booked.
// - Money in: stripe_charge (live) per company; one company's view adds
//   paymentsSummary's sales, refunds, our fee and net. Payouts aren't
//   stored (Stripe only).
import { SPEND_KINDS_SQL } from "../../platform/pricing";
import { failedRenewalOpen, nextRenewalPriceCents, renewalChargeDay, transferringOut, type RegRow } from "../domains/domain-sales";
import { MICROS } from "./wallet";
import { UNIPILE_LABEL, UNIPILE_MONTH_MICROS, type UnipileNetwork } from "../social/unipile-price";
import { ZERO_DECIMAL } from "./money";

export interface FinCompany {
  /** Someone in the team pays for its use (payer.ts): their email */
  paidBy?: string;
  id: string;
  slug: string;
  name: string;
}

/** Something charged again and again. usdMicros null: not known ("—"). */
export interface Recurring {
  companyId: string | null;
  kind: "domain" | "phone" | "social" | "monthly" | "plan";
  what: string;
  usdMicros: number | null;
  per: "month" | "year";
  /** YYYY-MM-DD: the next charge */
  next: string | null;
  state: "on" | "paid" | "off" | "failed" | "paused";
  /** short: "ends 2027-01-05" */
  note?: string;
  /** in the total (fees that recur; not the top-up into the wallet) */
  counted: boolean;
  /** A domain's failed renewal the owner can still pay: Retry and Let it end */
  retry?: boolean;
}

/** A payment the founder made (or got back: negative), in the currency's smallest unit. */
export interface Payment {
  at: string;
  companyId: string | null;
  what: string;
  amount: number;
  currency: string;
}

/** Wallet use: one company, one kind, one month (positive micro-dollars). */
export interface WalletUse {
  month: string;
  companyId: string | null;
  kind: string;
  usdMicros: number;
}

/** A company's live sales (what customers paid, as paymentsSummary's gross), smallest unit. */
export interface Sale {
  companyId: string;
  currency: string;
  amount: number;
}

export interface Finances {
  companies: FinCompany[];
  /** The company the view is filtered to, or null (all) */
  company: FinCompany | null;
  recurring: Recurring[];
  payments: Payment[];
  uses: WalletUse[];
  /** This month's sales */
  sales: Sale[];
  alerts: { companyId: string | null; text: string }[];
  /** One company: its ad balance (USD micros), when it has one */
  adBalanceMicros?: number | null;
  /** Others' companies they pay for (payer.ts): named, and no more */
  paidFor?: FinCompany[];
}

export const USE_KINDS: Record<string, string> = { spend: "Apps and AI", phone: "Phone and WhatsApp", domain: "Domains", app_domain: "App users' domains" };
const PAYMENT_KINDS: Record<string, string> = {
  topup: "Wallet top-up",
  recharge: "Auto-recharge",
  monthly: "Monthly top-up",
  refund: "Refund",
  dispute: "Dispute",
  dispute_won: "Dispute won",
  refund_failed: "Refund failed"
};
const SUSPENDED: Record<string, string> = { cap: "daily cap reached", month: "monthly cap reached", wallet: "wallet empty", plan: "plan", admin: "stopped by support" };
/** A query that failed: logged, and its part of the page empty */
const failed = <T>(what: string, empty: T) => (e: unknown): T => {
  console.error("finances:", what, String((e as Error)?.message || e).slice(0, 160));
  return empty;
};

const DAY = 86_400_000;
const dayOf = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : null);
const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);
const monthsBack = (ms: number, n: number) => {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1)).toISOString();
};

/** The companies the founder owns (the payer), most recently used first. */
export async function ownedCompanies(db: D1Database, userId: string): Promise<FinCompany[]> {
  const { results } = await db
    .prepare(`SELECT id, slug, name FROM "company" WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC, id LIMIT 200`)
    .bind(userId)
    .all<{ id: string; slug: string | null; name: string | null }>();
  return (results ?? []).map((c) => ({ id: c.id, slug: c.slug || c.id, name: c.name || c.slug || c.id }));
}

/** One of the founder's own companies by slug or id, or null (another's, or none). */
export const ownedCompany = (companies: FinCompany[], key: string | null): FinCompany | null => (key ? companies.find((c) => c.slug === key || c.id === key) ?? null : null);

/** Everything /billing shows of the founder's money; `company` filters to one of theirs. */
export async function financesOf(db: D1Database, userId: string, o: { companies?: FinCompany[]; company?: FinCompany | null; now?: number; payments?: number; months?: number; paidFor?: FinCompany[] } = {}): Promise<Finances> {
  const now = o.now ?? Date.now();
  const companies = o.companies ?? (await ownedCompanies(db, userId));
  const company = o.company ?? null;
  const only = company?.id ?? null;
  const [domains, phones, monthly, plan, payments, uses, sales, stripe, ads, social] = await Promise.all([
    ownedDomains(db, userId, only),
    ownedNumbers(db, userId, only),
    only ? null : db.prepare(`SELECT amount_cents, status, next_charge_at FROM monthly_topup WHERE user_id = ?`).bind(userId).first<{ amount_cents: number; status: string; next_charge_at: string | null }>().catch(failed("monthly", null)),
    only ? null : db.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`).bind(userId).first<{ subscription_status: string | null }>().catch(failed("plan", null)),
    paymentsOf(db, userId, { companyId: only, limit: o.payments ?? 20 }),
    walletUses(db, userId, { companyId: only, since: monthsBack(now, (o.months ?? 6) - 1) }),
    salesOf(db, userId, { companyId: only, since: monthsBack(now, 0) }),
    db
      .prepare(`SELECT s.company_id, s.disabled_reason FROM stripe_account s JOIN "company" c ON c.id = s.company_id WHERE c.user_id = ?1 AND s.mode = 'live' AND s.details_submitted = 1 AND s.disabled_reason IS NOT NULL AND (?2 IS NULL OR s.company_id = ?2)`)
      .bind(userId, only)
      .all<{ company_id: string; disabled_reason: string }>()
      .then((r) => r.results ?? [])
      .catch(failed("stripe", [] as { company_id: string; disabled_reason: string }[])),
    only
      ? db
          .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_micros), 0) AS micros FROM ad_balance_ledger WHERE company_id = ? AND user_id = ?`)
          .bind(only, userId)
          .first<{ n: number; micros: number }>()
          .catch(failed("ad balance", null))
      : null,
    ownedUnipileAccounts(db, userId, only)
  ]);
  const recurring: Recurring[] = [];
  const alerts: Finances["alerts"] = [];
  const today = new Date(now).toISOString().slice(0, 10);
  for (const r of domains) {
    const end = dayOf(r.expires_at);
    const paid = !!r.expires_at && r.renewal_paid_for === r.expires_at;
    // Failed, unless the owner let it end since ("Let it end": off, their choice)
    const broke = !!r.expires_at && r.renewal_failed_for === r.expires_at && !r.auto_renew_off_at;
    // Being transferred out (domain-sales.ts transferringOut): not renewed
    // here, so no next charge and not counted (a stalled request renews)
    const leaving = transferringOut(r, now);
    const on = r.auto_renew === 1 && !broke;
    const state: Recurring["state"] = paid ? "paid" : broke ? "failed" : on ? "on" : "off";
    const next = on && !paid && !leaving && r.expires_at ? renewalChargeDay(r.expires_at) : null;
    recurring.push({
      companyId: r.company_id,
      kind: "domain",
      what: r.domain,
      usdMicros: nextRenewalPriceCents(r, now) * 10_000,
      per: "year",
      next,
      state,
      ...(end && (state === "off" || state === "failed") ? { note: `ends ${end}` } : leaving ? { note: "transfer out requested" } : {}),
      counted: paid || (on && !leaving)
    });
    const soon = !!r.expires_at && Date.parse(r.expires_at) > now && Date.parse(r.expires_at) - now < 45 * DAY;
    // Failed, not paid since, before the end, not leaving: Retry and Let it end
    if (failedRenewalOpen({ ...r, state: "registered" }, now)) recurring[recurring.length - 1].retry = true;
    if (broke && end) alerts.push({ companyId: r.company_id, text: `${r.domain}: renewal failed, ends ${end}` });
    else if (next && next < today && end) alerts.push({ companyId: r.company_id, text: `${r.domain}: renewal not paid yet, ends ${end}` });
    else if (!paid && !on && soon) alerts.push({ companyId: r.company_id, text: `${r.domain} ends ${end}: auto-renew off` });
  }
  const paused = new Set<string>();
  for (const n of phones) {
    const stopped = n.status === "suspended";
    recurring.push({
      companyId: n.company_id,
      kind: "phone",
      what: n.number,
      usdMicros: Number(n.monthly_micros) || null,
      per: "month",
      next: dayOf(n.paid_until),
      state: stopped ? "paused" : "on",
      ...(stopped ? { note: SUSPENDED[n.suspend_reason || ""] || "paused" } : {}),
      counted: true
    });
    if (stopped && !paused.has(n.company_id)) {
      paused.add(n.company_id);
      alerts.push({ companyId: n.company_id, text: `Phone paused: ${SUSPENDED[n.suspend_reason || ""] || "paused"}` });
    }
  }
  // Accounts through Unipile (unipile.ts): a monthly fee each, prepaid
  for (const a of social) {
    const unpaid = a.status === "unpaid";
    recurring.push({
      companyId: a.company_id,
      kind: "social",
      what: `${UNIPILE_LABEL[a.network as UnipileNetwork] || a.network} through Unipile`,
      usdMicros: UNIPILE_MONTH_MICROS,
      per: "month",
      next: dayOf(a.paid_until),
      state: unpaid ? "failed" : "on",
      ...(unpaid ? { note: "unpaid: add credit" } : {}),
      counted: true
    });
  }
  if (monthly && ["trialing", "active", "paused", "past_due"].includes(monthly.status)) {
    recurring.push({
      companyId: null,
      kind: "monthly",
      what: "Monthly top-up",
      usdMicros: monthly.amount_cents * 10_000,
      per: "month",
      next: monthly.status === "paused" ? null : dayOf(monthly.next_charge_at),
      state: monthly.status === "paused" ? "paused" : monthly.status === "past_due" ? "failed" : "on",
      counted: false
    });
  }
  if (plan && ["active", "trialing", "past_due", "unpaid"].includes(String(plan.subscription_status))) {
    recurring.push({ companyId: null, kind: "plan", what: "Company plan (old)", usdMicros: null, per: "month", next: null, state: plan.subscription_status === "active" || plan.subscription_status === "trialing" ? "on" : "failed", counted: false });
  }
  for (const s of stripe) alerts.push({ companyId: s.company_id, text: "Stripe paused live payments" });
  return {
    companies,
    company,
    recurring,
    payments,
    uses,
    sales,
    alerts,
    ...(o.paidFor?.length && !only ? { paidFor: o.paidFor } : {}),
    ...(only ? { adBalanceMicros: ads && Number(ads.n) > 0 ? Number(ads.micros) || 0 : null } : {})
  };
}

/** Recurring totals: fees a month, fees a year (micro-dollars). */
export function recurringTotals(items: Recurring[]): { monthMicros: number; yearMicros: number; unknown: number } {
  let monthMicros = 0;
  let yearMicros = 0;
  let unknown = 0;
  for (const r of items) {
    if (!r.counted) continue;
    if (r.usdMicros === null) unknown++;
    else if (r.per === "month") monthMicros += r.usdMicros;
    else yearMicros += r.usdMicros;
  }
  return { monthMicros, yearMicros, unknown };
}

type DomainRow = Pick<RegRow, "domain" | "company_id" | "expires_at" | "auto_renew" | "renewal_cost_cents" | "margin_bps" | "renewal_paid_for" | "renewal_failed_for" | "transfer_state" | "transfer_requested_at" | "auto_renew_off_at">;

/** The live domains of the founder's companies (not the sandbox's). */
async function ownedDomains(db: D1Database, userId: string, companyId: string | null): Promise<DomainRow[]> {
  const { results } = await db
    .prepare(
      `SELECT r.domain, r.company_id, r.expires_at, r.auto_renew, r.renewal_cost_cents, r.margin_bps, r.renewal_paid_for, r.renewal_failed_for, r.transfer_state, r.transfer_requested_at, r.auto_renew_off_at
         FROM domain_registration r JOIN "company" c ON c.id = r.company_id
        WHERE c.user_id = ?1 AND r.state = 'registered' AND r.sandbox = 0 AND (?2 IS NULL OR r.company_id = ?2)
        ORDER BY r.expires_at, r.domain LIMIT 500`
    )
    .bind(userId, companyId)
    .all<DomainRow>()
    .catch(failed("domains", { results: [] as DomainRow[] }));
  return results ?? [];
}

/** The founder's companies' numbers not released. */
async function ownedNumbers(db: D1Database, userId: string, companyId: string | null) {
  type Row = { company_id: string; number: string; monthly_micros: number; paid_until: string; status: string | null; suspend_reason: string | null };
  const { results } = await db
    .prepare(
      `SELECT n.company_id, n.number, n.monthly_micros, n.paid_until, a.status, a.suspend_reason
         FROM phone_number n JOIN "company" c ON c.id = n.company_id LEFT JOIN phone_account a ON a.company_id = n.company_id
        WHERE c.user_id = ?1 AND n.released_at IS NULL AND (?2 IS NULL OR n.company_id = ?2)
        ORDER BY n.paid_until, n.number LIMIT 500`
    )
    .bind(userId, companyId)
    .all<Row>()
    .catch(failed("numbers", { results: [] as Row[] }));
  return results ?? [];
}

async function ownedUnipileAccounts(db: D1Database, userId: string, companyId: string | null) {
  type Row = { company_id: string; network: string; paid_until: string | null; status: string };
  const { results } = await db
    .prepare(
      `SELECT u.company_id, u.network, u.paid_until, u.status FROM unipile_account u JOIN "company" c ON c.id = u.company_id
        WHERE c.user_id = ?1 AND u.status IN ('connected', 'reconnect', 'unpaid') AND (?2 IS NULL OR u.company_id = ?2) ORDER BY u.paid_until LIMIT 200`
    )
    .bind(userId, companyId)
    .all<Row>()
    // Before migration 0145: none
    .catch(() => ({ results: [] as Row[] }));
  return results ?? [];
}

/** A domain charge whose money moved: settled, being settled, or refunded
 *  since (its refund is a row of its own). A refund shows only with its
 *  charge (a purchase refused before it counted: neither). */
const CHARGED = `('succeeded', 'claimed', 'refunded', 'refund_failed')`;

/**
 * What the founder paid, newest first: into the wallet (top-ups, auto-
 * recharges, the monthly top-up; refunds and disputes of them), domains by
 * card (the wallet's renewals are wallet use), the ad balance, the old
 * plan's invoices. One company: its domains and ad balance only (the
 * wallet and the plan are the account's).
 */
export async function paymentsOf(db: D1Database, userId: string, o: { companyId?: string | null; limit?: number } = {}): Promise<Payment[]> {
  const only = o.companyId ?? null;
  const limit = Math.max(1, Math.min(5000, o.limit ?? 20));
  const none = { results: [] as any[] };
  const [wallet, domains, ads, plan] = await Promise.all([
    only
      ? none
      : db
          .prepare(`SELECT created_at, kind, amount_micros FROM wallet_ledger WHERE user_id = ? AND kind IN ('topup', 'recharge', 'monthly', 'refund', 'dispute', 'dispute_won') ORDER BY id DESC LIMIT ?`)
          .bind(userId, limit)
          .all<{ created_at: string; kind: string; amount_micros: number }>()
          .catch(failed("wallet payments", none)),
    db
      .prepare(
        `SELECT p.created_at, p.kind, p.amount_cents, r.domain, r.company_id, r.years FROM domain_payment p JOIN domain_registration r ON r.id = p.registration_id
          WHERE COALESCE(p.user_id, CASE WHEN r.handed_over_at IS NOT NULL AND p.created_at < r.handed_over_at THEN r.handed_over_from ELSE r.user_id END) = ?1
            AND r.sandbox = 0 AND (p.payment_intent_id IS NULL OR p.payment_intent_id NOT LIKE 'wallet:%') AND (?2 IS NULL OR r.company_id = ?2)
            AND (
              (p.kind != 'refund' AND p.state IN ${CHARGED})
              OR (p.kind = 'refund' AND p.state = 'succeeded' AND EXISTS (SELECT 1 FROM domain_payment c WHERE c.payment_intent_id = p.payment_intent_id AND c.kind != 'refund' AND c.state IN ${CHARGED}))
            )
          ORDER BY p.created_at DESC LIMIT ?3`
      )
      .bind(userId, only, limit)
      .all<{ created_at: string; kind: string; amount_cents: number; domain: string; company_id: string; years: number }>()
      .catch(failed("domain payments", none)),
    db
      .prepare(
        `SELECT created_at, kind, amount_micros, company_id FROM ad_balance_ledger WHERE user_id = ?1 AND kind IN ('topup', 'refund', 'refund_failed', 'dispute', 'dispute_won') AND amount_micros != 0 AND (?2 IS NULL OR company_id = ?2)
          ORDER BY id DESC LIMIT ?3`
      )
      .bind(userId, only, limit)
      .all<{ created_at: string; kind: string; amount_micros: number; company_id: string }>()
      .catch(failed("ad payments", none)),
    only
      ? none
      : db
          .prepare(`SELECT created_at, kind, amount_usd FROM revenue_event WHERE user_id = ? AND amount_usd > 0 ORDER BY created_at DESC LIMIT ?`)
          .bind(userId, limit)
          .all<{ created_at: string; kind: string; amount_usd: number }>()
          .catch(failed("plan payments", none))
  ]);
  const out: Payment[] = [];
  for (const w of wallet.results ?? []) out.push({ at: w.created_at, companyId: null, what: PAYMENT_KINDS[w.kind] || w.kind, amount: Math.round(Number(w.amount_micros) / 10_000), currency: "usd" });
  for (const d of domains.results ?? []) {
    const what = d.kind === "purchase" ? `${d.domain} (${d.years} year${d.years === 1 ? "" : "s"})` : d.kind === "renewal" ? `${d.domain} renewal` : `${d.domain} refund`;
    out.push({ at: d.created_at, companyId: d.company_id, what, amount: (d.kind === "refund" ? -1 : 1) * Number(d.amount_cents), currency: "usd" });
  }
  for (const a of ads.results ?? []) out.push({ at: a.created_at, companyId: a.company_id, what: a.kind === "topup" ? "Ad balance top-up" : `Ad balance ${(PAYMENT_KINDS[a.kind] || a.kind).toLowerCase()}`, amount: Math.round(Number(a.amount_micros) / 10_000), currency: "usd" });
  for (const p of plan.results ?? []) out.push({ at: p.created_at, companyId: null, what: p.kind === "subscription" ? "Company plan" : "Credits", amount: Math.round(Number(p.amount_usd) * 100), currency: "usd" });
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, limit);
}

/** Wallet use per month, company and kind since `since` (ISO), newest month first. */
export async function walletUses(db: D1Database, userId: string, o: { companyId?: string | null; since: string }): Promise<WalletUse[]> {
  const { results } = await db
    .prepare(
      `SELECT substr(created_at, 1, 7) AS month, company_id, kind, -SUM(amount_micros) AS micros FROM wallet_ledger
        WHERE user_id = ?1 AND kind IN ${SPEND_KINDS_SQL} AND created_at >= ?2 AND (?3 IS NULL OR company_id = ?3)
        GROUP BY month, company_id, kind ORDER BY month DESC, micros DESC`
    )
    .bind(userId, o.since, o.companyId ?? null)
    .all<{ month: string; company_id: string | null; kind: string; micros: number }>()
    .catch(failed("wallet use", { results: [] as { month: string; company_id: string | null; kind: string; micros: number }[] }));
  return (results ?? []).filter((r) => Number(r.micros) > 0).map((r) => ({ month: r.month, companyId: r.company_id, kind: r.kind, usdMicros: Number(r.micros) }));
}

/** The founder's companies' live sales since `since` (ISO), per company and currency. */
export async function salesOf(db: D1Database, userId: string, o: { companyId?: string | null; since: string }): Promise<Sale[]> {
  const { results } = await db
    .prepare(
      `SELECT s.company_id, s.currency, SUM(s.captured) AS amount FROM stripe_charge s JOIN "company" c ON c.id = s.company_id
        WHERE c.user_id = ?1 AND s.mode = 'live' AND s.captured > 0 AND s.created_at >= ?2 AND (?3 IS NULL OR s.company_id = ?3)
        GROUP BY s.company_id, s.currency ORDER BY amount DESC`
    )
    .bind(userId, o.since, o.companyId ?? null)
    .all<{ company_id: string; currency: string; amount: number }>()
    .catch(failed("sales", { results: [] as { company_id: string; currency: string; amount: number }[] }));
  return (results ?? []).filter((r) => Number(r.amount) > 0).map((r) => ({ companyId: r.company_id, currency: r.currency, amount: Number(r.amount) }));
}

/** This month's wallet use per company (micro-dollars), from `uses`. */
export function usedThisMonth(uses: WalletUse[], now = Date.now()): Map<string | null, number> {
  const m = monthOf(now);
  const out = new Map<string | null, number>();
  for (const u of uses) if (u.month === m) out.set(u.companyId, (out.get(u.companyId) || 0) + u.usdMicros);
  return out;
}

const csvCell = (v: string) => {
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const decimals = (amount: number, currency: string) => (ZERO_DECIMAL.includes(currency.toLowerCase()) ? String(amount) : (amount / 100).toFixed(2));

/** The history as CSV for the accountant: payments, then wallet use per month. */
export function financesCsv(f: { companies: FinCompany[]; payments: Payment[]; uses: WalletUse[]; paidFor?: FinCompany[] }): string {
  const name = (id: string | null) => (id === null ? "" : [...f.companies, ...(f.paidFor ?? [])].find((c) => c.id === id)?.name ?? "Other");
  const rows = [["date", "company", "type", "item", "amount", "currency"]];
  for (const p of f.payments) rows.push([p.at.slice(0, 10), name(p.companyId), "payment", p.what, decimals(p.amount, p.currency), p.currency.toUpperCase()]);
  for (const u of f.uses) rows.push([u.month, u.companyId === null ? "Other" : name(u.companyId), "wallet use", USE_KINDS[u.kind] || u.kind, (u.usdMicros / MICROS).toFixed(4), "USD"]);
  return rows.map((r, i) => r.map((c, j) => (i > 0 && j === 4 ? c : csvCell(c))).join(",")).join("\r\n") + "\r\n";
}
