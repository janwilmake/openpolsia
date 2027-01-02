// The billing lifecycle (pricing v3, Firmkit company files: research/pricing-v3.md "Running out"):
// one place that says where an account stands, and the notices.
//
// - The payer is the company's owner: a builder's companies all bill to
//   their one wallet (the wallet already works per user).
// - Monthly spending limit (wallet.month_limit_cents, default $100; the
//   founder raises it only by their own click: wallet-tools.ts,
//   /billing): spend = the wallet's spend this month plus what the agent
//   bought on the card (agent-spend.ts SPENT). At 80%: an email and a
//   note in whoami. At the limit: ads stop. At the limit + 10%: AI,
//   outgoing calls and texts and bulk sending pause.
// - A failed auto-recharge (wallet-stripe.ts rechargeFailed): auto-recharge
//   stays on, recharge_failed_at is set, an email at once. 7 days of grace:
//   everything runs, the wallet may go below zero up to last month's
//   spend, at most $50 (wallet.ts drawHold). Ads stop at once. A daily
//   email with the payment link. After the grace the same pauses as
//   above. Nothing is deleted; a payment clears it (settlePayment).
// - The website, sign-ups, inbound email and calls and the founder's
//   customers' Stripe payments never pause here.
// Only while pricing v3 is on: before it nothing here runs.
import { LIFECYCLE, SHOWN_USE_SQL, SPEND_KINDS_SQL, WALLET_SPEND_SQL, cardName, monthBounds, pricingV3BillingOn } from "../../platform/pricing";
import { MONTH_LIMIT, SPENT, spendLimits, usdText } from "./agent-spend";
import { allowanceOf, expiringView, walletNumbers } from "./wallet";
import { monthlyView } from "./monthly-topup";
import { walletCard } from "./main-card";
import { expiringSoon, expiryCandidates, expiryRule, lotsOf } from "./credit-lots";
import { CARD_HOW, autoChargeOf } from "../../platform/pricing";
import { builderEarned, prevMonth, monthRange } from "./builder-share";
import { reserveDailyCap } from "../../platform/caps";
import { brandOf } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import type { Env } from "../../platform/types";
import { late } from "../../late";
import { RECHARGE_KIND } from "./wallet-stripe";

const DAY = 86400_000;

// Where an account stands (billing-state.ts: apart, so what every server
// starts, which asks it, doesn't load the notices and statements)
export { billingState, billingView, pausedRefusal } from "./billing-state";
export type { BillingState } from "./billing-state";
import { billingState, billingView, type BillingState } from "./billing-state";
import type { MoneyLine } from "../../platform/pages/account-pages";

// ---------- For /billing (here, not in wallet.ts or wallet-stripe.ts: those are in what every server starts) ----------

/** What walletNumbers' reserved is made of: each company's open holds less
 *  what was booked of them (USD), largest first; the ones with less than
 *  half a cent left out. Companies others own that this user pays for
 *  (payer.ts) count too: their holds are this wallet's. */
export async function reservedByCompany(db: D1Database, userId: string): Promise<{ name: string; usd: number }[]> {
  const { results } = await db
    .prepare(
      `SELECT COALESCE(c.name, m.company_id) AS name, SUM(MAX(m.held_micros - m.booked_micros, 0)) AS micros
         FROM wallet_month m LEFT JOIN "company" c ON c.id = m.company_id
        WHERE m.user_id = ? AND m.closed = 0 GROUP BY m.company_id HAVING micros >= 5000 ORDER BY micros DESC, name`
    )
    .bind(userId)
    .all<{ name: string; micros: number }>();
  return (results ?? []).map((r) => ({ name: r.name, usd: r.micros / 1_000_000 }));
}

/** A declined auto-recharge as Stripe has it (declinedStripe.failedRecharge):
 *  cents in all (VAT included), of it the credit and the VAT. */
export interface FailedRecharge {
  cents: number;
  creditCents: number;
  taxCents: number;
  card: string | null;
  reason: string | null;
}

export const declinedStripe = {
  /** The newest auto-recharge of the customer since `since` (ISO) that
   *  didn't go through, as Stripe has it, for /billing: what it asked (with
   *  VAT: its invoice's total; credit_cents and tax_cents of its metadata),
   *  the card and the bank's reason. Read only; null when there is none. */
  async failedRecharge(env: Env, customer: string, since: string): Promise<FailedRecharge | null> {
    const stripe = (await late()).getStripe(env);
    const gte = Math.floor(Date.parse(since) / 1000) - 3600;
    const list = await stripe.paymentIntents.list({ customer, created: { gte }, limit: 100, expand: ["data.payment_method"] });
    const pi = list.data.filter((p) => p.metadata?.op_kind === RECHARGE_KIND && p.status !== "succeeded" && p.status !== "processing").sort((a, b) => b.created - a.created)[0];
    if (!pi) return null;
    const credit = Number(pi.metadata?.credit_cents);
    const tax = Number(pi.metadata?.tax_cents);
    const err = pi.last_payment_error;
    return {
      cents: pi.amount,
      creditCents: Number.isInteger(credit) && credit > 0 ? credit : pi.amount,
      taxCents: Number.isInteger(tax) && tax > 0 ? tax : 0,
      card: cardName(pi.payment_method) ?? cardName(err?.payment_method),
      reason: String(err?.decline_code || err?.code || "") || null
    };
  },
};

// ---------- What a declined recharge means (the box on /billing, the dashboard, the daily email) ----------
// Here, not in billing-state.ts: that one is in what every server starts (app-part's budget).

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A time for the founder: "26 Dec 2026, 06:16 UTC" (date only: "26 Dec 2026"). */
export function whenText(iso: string, time = true): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return time ? `${day}, ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC` : day;
}

/** What a declined recharge means now, in the founder's words: the one
 *  text of the billing page's box, the dashboard's line and the daily
 *  email. In the grace the apps run on as far as the overdraft goes (none
 *  without last month's spend); past the monthly limit + 10% they pause
 *  in the grace too. */
export function declinedNow(s: Pick<BillingState, "graceEndsAt" | "inGrace" | "paused" | "limitCents"> & { overdraftUsd: number }): string {
  const end = s.graceEndsAt ? whenText(s.graceEndsAt) : `${LIFECYCLE.graceDays} days after it failed`;
  if (!s.inGrace)
    return `The ${LIFECYCLE.graceDays} days of grace ended${s.graceEndsAt ? ` on ${end}` : ""}: AI, outgoing calls and texts and bulk email are paused, and ads are stopped. Your website, sign-ups, incoming email and calls and your customers' payments keep running. Nothing is deleted; it all resumes once you pay.`;
  if (s.paused)
    return `Ads are stopped, and AI, outgoing calls and texts and bulk email are paused: your monthly spending limit (${usdText(s.limitCents)}) was passed by 10%. Raise it on the billing page, and pay before ${end}. Nothing is deleted.`;
  return s.overdraftUsd >= 0.01
    ? `Ads are stopped. Until ${end} your companies may go up to ${usdText(Math.round(s.overdraftUsd * 100))} below zero (last month's use, at most ${usdText(LIFECYCLE.overdraftMaxUsd * 100)}), so the rest keeps running; after that AI, outgoing calls and texts and bulk email pause until you pay. Nothing is deleted.`
    : `Ads are stopped. Your companies' apps stop once they've used what they reserved; from ${end} AI, outgoing calls and texts and bulk email pause too, until you pay. Nothing is deleted.`;
}

/** In the grace after a declined recharge: how far below zero the
 *  companies may go (pricing.ts OVERDRAFT_SQL, as wallet.ts drawHold: last
 *  month's spend, at most LIFECYCLE.overdraftMaxUsd), USD; 0 otherwise or
 *  when D1 can't say. */
export async function overdraftOf(env: Pick<Env, "DB">, userId: string, s: Pick<BillingState, "inGrace"> | null, now = Date.now()): Promise<number> {
  if (!s?.inGrace) return 0;
  const b = monthBounds(now);
  const r = await env.DB.prepare(`SELECT MIN(${WALLET_SPEND_SQL("?1", "?2", "?3")}, ${LIFECYCLE.overdraftMaxUsd * 1_000_000}) AS o`)
    .bind(userId, b.last, b.month)
    .first<{ o: number }>()
    .catch(() => null);
  return Math.max(0, Number(r?.o) || 0) / 1_000_000;
}

// ---------- The dashboard's line ----------

/** One line for /dashboard when the account's money needs the founder (or
 *  null): a declined auto-recharge not paid yet (what it means now, as
 *  /billing's box says it: declinedNow), else no credit left to spend
 *  without auto-recharge to add more. Never for an account that never had
 *  a balance or a hold. */
export async function moneyLine(env: Pick<Env, "DB" | "PRICING_V3_BILLING_FROM">, userId: string, now = Date.now()): Promise<MoneyLine | null> {
  const s = await billingState(env, userId, now);
  if (s?.failedAt) return { text: `Your card was declined. ${declinedNow({ ...s, overdraftUsd: await overdraftOf(env, userId, s, now) })}`, href: "/billing#pay", label: "Pay now" };
  const [n, auto] = await Promise.all([walletNumbers(env.DB, userId), autoChargeOf(env.DB, userId)]);
  if (Math.round(n.available / 10_000) > 0 || (n.reserved <= 0 && n.balance >= 0) || (auto.ready && auto.autoRecharge)) return null;
  return { text: "You have no credit left to spend: your companies' apps stop once they've used what they reserved.", href: "/billing#add-card", label: "Top up" };
}

// ---------- The notices (the daily cron) ----------

async function claim(db: D1Database, userId: string, kind: string, period: string, now: number): Promise<boolean> {
  const r = await db.prepare(`INSERT OR IGNORE INTO billing_notice (user_id, kind, period, sent_at) VALUES (?, ?, ?, ?)`).bind(userId, kind, period, new Date(now).toISOString()).run();
  return !!r.meta?.changes;
}

type NoticeEnv = Pick<Env, "DB" | "PRICING_V3_BILLING_FROM" | "RESEND_API_KEY" | "BETTER_AUTH_URL">;

async function mail(env: NoticeEnv, userId: string, subject: string, lines: string[], key: string): Promise<boolean> {
  const u = await env.DB.prepare(`SELECT email, brand FROM "user" WHERE id = ?`).bind(userId).first<{ email: string | null; brand: string | null }>();
  if (!u?.email || !env.RESEND_API_KEY || !(await reserveDailyCap(env.DB, "usage_email"))) return false;
  return sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject, text: ["Hi,", "", ...lines, "", "OpenPolsia"].join("\n"), look: { links: [{ url: `${(env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing`, button: "Open billing" }, { url: `${(env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing?limits=1`, button: "Change limit" }] }, brand: brandOf(u.brand) }, key);
}

/**
 * The daily notices (v3 only), each once per period (billing_notice):
 * - a declined card: daily while unpaid, with the payment link;
 * - 80% of the monthly limit, and the limit reached: once a month each;
 * - the monthly statement (cost per company, builder share earned, net):
 *   from the 2nd, for last month, to each account that spent or earned.
 */
export async function billingNotices(env: NoticeEnv, now = Date.now(), limit = 300): Promise<{ sent: number }> {
  if (!pricingV3BillingOn(env, now)) return { sent: 0 };
  const db = env.DB;
  const origin = (env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "");
  const pay = `${origin}/billing`;
  const day = new Date(now).toISOString().slice(0, 10);
  const month = day.slice(0, 7);
  let sent = 0;
  // Declined cards, daily
  const failed = (await db.prepare(`SELECT user_id FROM wallet WHERE recharge_failed_at IS NOT NULL LIMIT ?`).bind(limit).all<{ user_id: string }>().catch(() => null))?.results ?? [];
  for (const f of failed) {
    const s = await billingState(env, f.user_id, now);
    if (!s?.failedAt || !(await claim(db, f.user_id, "failed", day, now))) continue;
    // The first day's email went with the failure itself (wallet-stripe.ts)
    if (day === s.failedAt.slice(0, 10)) continue;
    // (what it means now: the words of /billing's box and the dashboard's line, declinedNow)
    const means = declinedNow({ ...s, overdraftUsd: await overdraftOf(env, f.user_id, s, now) });
    const lines = s.inGrace
      ? [`Your card was declined, so your usage wallet couldn't be recharged. Press Pay now on your billing page (with this card again or another one, which then becomes your main card), or change the card there: ${pay}`, means]
      : [`Your card was declined. ${means}`, `Press Pay now on your billing page, or change the card there: ${pay}`];
    if (await mail(env, f.user_id, "Please pay: your card was declined", lines, `billing-failed-${f.user_id}-${day}`)) sent++;
  }
  // 80% and the limit, for accounts that spent this month
  const b = monthBounds(now);
  const spenders =
    (
      await db
        .prepare(`SELECT DISTINCT user_id FROM wallet_ledger WHERE kind IN ${SPEND_KINDS_SQL} AND created_at >= ? UNION SELECT DISTINCT user_id FROM agent_purchase WHERE created_at >= ? LIMIT ?`)
        .bind(b.month, b.month, limit)
        .all<{ user_id: string }>()
        .catch(() => null)
    )?.results ?? [];
  for (const u of spenders) {
    const s = await billingState(env, u.user_id, now);
    if (!s) continue;
    if (s.ratio >= 1 && (await claim(db, u.user_id, "limit", month, now))) {
      const lines = [
        `You reached your monthly spending limit of ${usdText(s.limitCents)}. Ads are stopped; other usage may go 10% over, then AI, outgoing calls and texts and bulk email pause until next month.`,
        `To raise the limit (your own click): ${pay}?limits=1`
      ];
      if (await mail(env, u.user_id, "Monthly spending limit reached", lines, `billing-limit-${u.user_id}-${month}`)) sent++;
    } else if (s.ratio >= LIFECYCLE.warnAt && s.ratio < 1 && (await claim(db, u.user_id, "warn80", month, now))) {
      const lines = [`You used ${Math.round(s.ratio * 100)}% of your monthly spending limit (${usdText(s.spentCents)} of ${usdText(s.limitCents)}).`, `At the limit ads stop; at 10% over it, AI, outgoing calls and texts and bulk email pause. To raise it (your own click): ${pay}?limits=1`];
      if (await mail(env, u.user_id, "80% of your monthly spending limit", lines, `billing-warn-${u.user_id}-${month}`)) sent++;
    }
  }
  // The statement for last month, from the 2nd
  if (new Date(now).getUTCDate() >= 2) sent += await statements(env, prevMonth(now), now, pay, limit);
  sent += await expiryNotices(env, now, pay, limit);
  return { sent };
}

/** Credit that expires within 30 days (credit-lots.ts), at least a dollar:
 *  one email with all of it, then none for 25 days (the next one names
 *  what expires after these 30 days). */
export async function expiryNotices(env: NoticeEnv, now: number, pay: string, limit = 300): Promise<number> {
  const rule = expiryRule(env, now);
  const d = new Date(now);
  // Lots counted from before this expire within 30 days (or did)
  const cutoff = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - rule.validMonths, d.getUTCDate() + 31)).toISOString();
  if (rule.floor && rule.floor >= cutoff) return 0;
  const recent = new Date(now - 25 * 86400_000).toISOString();
  const ids = await expiryCandidates(env.DB, rule, cutoff, {
    minMicros: 1_000_000,
    limit,
    extra: `AND user_id NOT IN (SELECT user_id FROM billing_notice WHERE kind = 'expiry' AND sent_at > '${recent}')`
  }).catch(() => [] as string[]);
  let sent = 0;
  for (const u of ids.map((user_id) => ({ user_id }))) {
    const soon = expiringSoon(await lotsOf(env.DB, u.user_id, rule), now);
    if (soon.micros < 1_000_000 || !soon.first) continue;
    const period = new Date(now).toISOString().slice(0, 10);
    if (!(await claim(env.DB, u.user_id, "expiry", period, now))) continue;
    const usd = `$${(Math.floor(soon.micros / 10_000) / 100).toFixed(2)}`;
    const lines = [
      `${usd} of your usage credit expires on ${soon.first.slice(0, 10)}: credit is valid ${rule.validMonths} months, and the oldest is used first.`,
      `Your apps, phone and AI use it until then. Your wallet and monthly top-up: ${pay}`
    ];
    if (await mail(env, u.user_id, `${usd} of your credit expires on ${soon.first.slice(0, 10)}`, lines, `billing-expiry-${u.user_id}-${period}`)) sent++;
    // Not sent (the day's email limit): again tomorrow
    else await env.DB.prepare(`DELETE FROM billing_notice WHERE user_id = ? AND kind = 'expiry' AND period = ?`).bind(u.user_id, period).run();
  }
  return sent;
}

/** Last month's statement per account: cost per company, builder share, net. */
export async function statementOf(db: D1Database, userId: string, month: string): Promise<{ companies: { name: string; usd: number }[]; costUsd: number; earnedUsd: number; netUsd: number }> {
  const [ms, me] = monthRange(month);
  const from = new Date(ms).toISOString();
  const to = new Date(me).toISOString();
  const rows =
    (
      await db
        .prepare(
          `SELECT COALESCE(c.name, CASE WHEN l.company_id LIKE 'user:%' THEN 'Your own social accounts' ELSE l.company_id END, 'Purchases') || CASE WHEN l.kind = 'ads_balance' THEN ', ads (less what came back)' ELSE '' END AS name, l.kind = 'ads_balance' AS ads, -SUM(l.amount_micros) AS micros FROM wallet_ledger l LEFT JOIN "company" c ON c.id = l.company_id
            WHERE l.user_id = ? AND l.kind IN ${SHOWN_USE_SQL} AND l.created_at >= ? AND l.created_at < ? GROUP BY l.company_id, ads ORDER BY micros DESC`
        )
        .bind(userId, from, to)
        .all<{ name: string; ads: number; micros: number }>()
        .catch(() => null)
    )?.results ?? [];
  const card = await db
    .prepare(`SELECT COALESCE(SUM(cents), 0) AS c FROM agent_purchase WHERE user_id = ? AND status = 'charged' AND paid_with = 'card' AND created_at >= ? AND created_at < ?`)
    .bind(userId, from, to)
    .first<{ c: number }>()
    .catch(() => null);
  const companies = rows.map((r) => ({ name: r.name, usd: Math.round(Number(r.micros) / 10_000) / 100, ads: !!r.ads })).filter((r) => r.usd > 0 || (r.ads && r.usd < 0)).map(({ name, usd }) => ({ name, usd }));
  if (card?.c) companies.push({ name: "Bought by your AI on your card", usd: Number(card.c) / 100 });
  const costUsd = Math.round(companies.reduce((a, c) => a + c.usd, 0) * 100) / 100;
  const earnedUsd = Math.round((await builderEarned(db, userId, month)).reduce((a, e) => a + e.micros, 0) / 10_000) / 100;
  return { companies, costUsd, earnedUsd, netUsd: Math.round((costUsd - earnedUsd) * 100) / 100 };
}

async function statements(env: NoticeEnv, month: string, now: number, pay: string, limit: number): Promise<number> {
  const db = env.DB;
  const [ms, me] = monthRange(month);
  const users =
    (
      await db
        .prepare(
          `SELECT DISTINCT user_id FROM wallet_ledger WHERE kind IN ${SHOWN_USE_SQL} AND created_at >= ?1 AND created_at < ?2
           UNION SELECT DISTINCT builder_user_id FROM builder_share WHERE month = ?3 AND share_micros > 0
           LIMIT ?4`
        )
        .bind(new Date(ms).toISOString(), new Date(me).toISOString(), month, limit)
        .all<{ user_id: string }>()
        .catch(() => null)
    )?.results ?? [];
  let sent = 0;
  for (const u of users) {
    if (!(await claim(db, u.user_id, "statement", month, now))) continue;
    const s = await statementOf(db, u.user_id, month);
    if (!s.companies.length && !s.earnedUsd) continue;
    const money = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
    const lines = [
      `Your statement for ${month}:`,
      "",
      ...s.companies.map((c) => `- ${c.name}: ${money(c.usd)}`),
      `Total: ${money(s.costUsd)}`,
      ...(s.earnedUsd ? [`Builder share earned (credited to your wallet): ${money(s.earnedUsd)}`, `Net: ${money(s.netUsd)}`] : []),
      "",
      `Details and limits: ${pay}`
    ];
    if (await mail(env, u.user_id, `Your statement for ${month}`, lines, `billing-statement-${u.user_id}-${month}`)) sent++;
  }
  return sent;
}

/** The wallet's spend this month (cents), for the billing page. */
export async function walletSpendCents(db: D1Database, userId: string, now = Date.now()): Promise<number> {
  const b = monthBounds(now);
  const r = await db.prepare(`SELECT ${WALLET_SPEND_SQL("?1", "?2", "?3")} AS m`).bind(userId, b.month, b.next).first<{ m: number }>().catch(() => null);
  return Math.round((Number(r?.m) || 0) / 10_000);
}

/** whoami's account lines under pricing v3: auto-charge (card,
 *  auto-recharge, both limits, this month's spend), the free allowance,
 *  and the lifecycle's notes. For the owner only. */
export async function accountView(env: Pick<Env, "DB" | "STRIPE_SECRET_KEY" | "PRICING_V3_BILLING_FROM">, userId: string, billingUrl: string): Promise<Record<string, unknown>> {
  const origin = billingUrl.replace(/\/billing.*$/, "");
  const [auto, limits, allowance, state, monthly, expiring] = await Promise.all([
    autoChargeOf(env.DB, userId),
    spendLimits(env.DB, userId),
    allowanceOf(env.DB, userId),
    billingState(env, userId),
    monthlyView(env.DB, userId, origin).catch(() => null),
    expiringView(env.DB, userId, env).catch(() => null)
  ]);
  return {
    autoCharge: {
      ready: auto.ready,
      // (named from Stripe when we don't have its name yet)
      card: auto.card && ((await walletCard(env, userId))?.label || auto.card),
      autoRecharge: auto.autoRecharge,
      purchaseLimitUsd: limits.purchaseCents / 100,
      monthlyLimitUsd: limits.monthCents / 100,
      spentThisMonthUsd: limits.spentCents / 100,
      ...(auto.ready
        ? { note: "You may buy a domain (buyDomain) or a phone number (buyPhoneNumber) on the founder's card without a link, within these limits; each purchase emails a receipt. Raising a limit is only the founder's click (walletSettings limits gives a confirm link)." }
        : { next: `Not ready: ask the founder once, early (before the first paid thing: an app past the free limits, a phone number, ads, buying a domain, email above the free daily limit). ${CARD_HOW}` })
    },
    allowance: { monthlyUsd: allowance.usd, usedUsd: allowance.usedUsd, leftUsd: allowance.leftUsd, note: "Free each month for the whole account; then usage is paid from the wallet at cost + 10%." },
    ...(monthly ? { monthlyTopUp: monthly } : {}),
    ...(expiring ? { creditExpiring: { usd: expiring.usd, firstOn: expiring.firstOn } } : {}),
    ...(billingView(state, billingUrl) ? { billing: billingView(state, billingUrl) } : {}),
    planSettings: billingUrl
  };
}
