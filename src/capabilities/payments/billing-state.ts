// Where an account stands (pricing v3; the lifecycle: billing-cycle.ts,
// which re-exports this). Apart from billing-cycle.ts because apps.ts asks
// it on every server (a paused account's AI), while the notices and the
// statements load behind late().
import { LIFECYCLE, WALLET_SPEND_SQL, monthBounds, pricingV3BillingOn } from "../../platform/pricing";
import { MONTH_LIMIT, SPENT, usdText } from "./agent-spend";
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
  /** In the grace: how far below zero the companies may go (pricing.ts
   *  OVERDRAFT_SQL, as wallet.ts drawHold: last month's spend, at most
   *  LIFECYCLE.overdraftMaxUsd), USD; else 0. Asked only then. */
  overdraftUsd: number;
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
  const overdraft = inGrace
    ? await env.DB.prepare(`SELECT MIN(${WALLET_SPEND_SQL("?1", "?2", "?3")}, ${LIFECYCLE.overdraftMaxUsd * 1_000_000}) AS o`)
        .bind(userId, b.last, b.month)
        .first<{ o: number }>()
        .then((x) => Math.max(0, Number(x?.o) || 0) / 1_000_000, () => 0)
    : 0;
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
      : null,
    overdraftUsd: overdraft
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
