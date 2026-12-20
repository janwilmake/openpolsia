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
import { LIFECYCLE, SHOWN_USE_SQL, SPEND_KINDS_SQL, WALLET_SPEND_SQL, monthBounds, pricingV3BillingOn } from "../../platform/pricing";
import { MONTH_LIMIT, SPENT, spendLimits, usdText } from "./agent-spend";
import { allowanceOf, expiringView } from "./wallet";
import { monthlyView } from "./monthly-topup";
import { expiringSoon, expiryCandidates, expiryRule, lotsOf } from "./credit-lots";
import { CARD_HOW, autoChargeOf } from "../../platform/pricing";
import { builderEarned, prevMonth, monthRange } from "./builder-share";
import { reserveDailyCap } from "../../platform/caps";
import { brandOf } from "../../platform/brand";
import { sendPlatformEmail } from "../email/mail";
import type { Env } from "../../platform/types";

const DAY = 86400_000;

export interface BillingState {
  limitCents: number;
  spentCents: number;
  /** spent / limit */
  ratio: number;
  /** A failed auto-recharge not paid yet: when */
  failedAt: string | null;
  /** ... and the grace's end */
  graceEndsAt: string | null;
  inGrace: boolean;
  /** Ads stop: a failed recharge, or the limit reached */
  adsStop: boolean;
  /** AI, outgoing calls and texts, bulk sending pause: after the grace, or past the limit + 10% */
  paused: boolean;
  why: string | null;
}

/** Where the account stands (v3 only: else nothing stops). */
export async function billingState(env: Pick<Env, "DB" | "PRICING_V3_BILLING_FROM">, userId: string, now = Date.now()): Promise<BillingState | null> {
  if (!pricingV3BillingOn(env, now)) return null;
  const b = monthBounds(now);
  const r = await env.DB.prepare(`SELECT ${MONTH_LIMIT("?1")} AS lim, ${SPENT("?1", "?2")} AS spent, (SELECT recharge_failed_at FROM wallet WHERE user_id = ?1) AS failed`)
    .bind(userId, b.month)
    .first<{ lim: number; spent: number; failed: string | null }>()
    .catch(() => null);
  if (!r) return null;
  const limitCents = Number(r.lim) || 0;
  const spentCents = Number(r.spent) || 0;
  const ratio = limitCents > 0 ? spentCents / limitCents : spentCents > 0 ? Infinity : 0;
  const failedAt = r.failed || null;
  const graceEnd = failedAt ? Date.parse(failedAt) + LIFECYCLE.graceDays * DAY : null;
  const inGrace = graceEnd !== null && now < graceEnd;
  const overLimit = ratio >= 1 + LIFECYCLE.overLimitBps / 10_000;
  const paused = (failedAt !== null && !inGrace) || overLimit;
  return {
    limitCents,
    spentCents,
    ratio,
    failedAt,
    graceEndsAt: graceEnd ? new Date(graceEnd).toISOString() : null,
    inGrace,
    adsStop: failedAt !== null || ratio >= 1,
    paused,
    why: paused
      ? failedAt !== null && !inGrace
        ? "the founder's card was declined and the 7 days of grace ended: pay on the billing page"
        : `the monthly spending limit (${usdText(limitCents)}) was passed by 10%: the founder raises it on the billing page`
      : null
  };
}

/** A refusal for what pauses (AI, outgoing calls and texts, bulk sending),
 *  or null when it may run. */
export async function pausedRefusal(env: Pick<Env, "DB" | "PRICING_V3_BILLING_FROM">, userId: string, origin?: string): Promise<string | null> {
  const s = await billingState(env, userId);
  if (!s?.paused) return null;
  return `Paused: ${s.why}${origin ? ` (${origin}/billing)` : ""}. The website, sign-ups, incoming email and calls and customers' payments keep running; nothing is deleted. It resumes by itself once paid or raised.`;
}

/** For whoami and the billing page: the state in a few fields. */
export function billingView(s: BillingState | null, billingUrl: string): Record<string, unknown> | null {
  if (!s) return null;
  return {
    monthlyLimitUsd: s.limitCents / 100,
    spentThisMonthUsd: Math.round(s.spentCents) / 100,
    ...(s.failedAt
      ? { rechargeFailed: { at: s.failedAt, graceEndsAt: s.graceEndsAt, pay: billingUrl, note: s.inGrace ? "The card was declined: everything runs until graceEndsAt, ads stopped. Give the founder the pay link now." : "The card was declined and the grace ended: AI, outgoing calls and texts and bulk sending are paused until the founder pays (pay link)." } }
      : {}),
    ...(s.ratio >= LIFECYCLE.warnAt && !s.paused ? { nearLimit: `${Math.round(s.ratio * 100)}% of the monthly limit used. To raise it the founder clicks on ${billingUrl} (or walletSettings limits monthlyLimit gives a confirm link).` } : {}),
    ...(s.paused ? { paused: s.why } : {})
  };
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
  return sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject, text: ["Hi,", "", ...lines, "", "OpenPolsia"].join("\n"), look: { links: [{ url: `${(env.BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing`, button: "Open billing" }] }, brand: brandOf(u.brand) }, key);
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
    const lines = s.inGrace
      ? [`Your card was declined, so your usage wallet couldn't be recharged. Please pay: ${pay} (a top-up or a new card).`, `Everything keeps running until ${s.graceEndsAt!.slice(0, 10)}; ads are stopped. After that, AI, outgoing calls and texts and bulk email pause until it is paid. Nothing is deleted.`]
      : [`Your card was declined and the 7 days of grace ended: AI, outgoing calls and texts and bulk email are paused. Your website, sign-ups, incoming email and calls and your customers' payments keep running; nothing is deleted.`, `Pay here and it all resumes: ${pay}`];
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
        `To raise the limit (your own click): ${pay}`
      ];
      if (await mail(env, u.user_id, "Monthly spending limit reached", lines, `billing-limit-${u.user_id}-${month}`)) sent++;
    } else if (s.ratio >= LIFECYCLE.warnAt && s.ratio < 1 && (await claim(db, u.user_id, "warn80", month, now))) {
      const lines = [`You used ${Math.round(s.ratio * 100)}% of your monthly spending limit (${usdText(s.spentCents)} of ${usdText(s.limitCents)}).`, `At the limit ads stop; at 10% over it, AI, outgoing calls and texts and bulk email pause. To raise it (your own click): ${pay}`];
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
          `SELECT COALESCE(c.name, l.company_id, 'Purchases') || CASE WHEN l.kind = 'ads_balance' THEN ', ads (less what came back)' ELSE '' END AS name, l.kind = 'ads_balance' AS ads, -SUM(l.amount_micros) AS micros FROM wallet_ledger l LEFT JOIN "company" c ON c.id = l.company_id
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
export async function accountView(env: Pick<Env, "DB" | "PRICING_V3_BILLING_FROM">, userId: string, billingUrl: string): Promise<Record<string, unknown>> {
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
      card: auto.card,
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
