// Daily count limits that only guard against free-account abuse, or whose
// use is billed as usage or can be undone, are lifted for paid accounts and
// their companies (Jan, 8 Dec 2026): new companies, MCP calls a day, secret
// links, domain connects, subdomain assigns, DNS changes, uploaded bytes,
// file reads and writes, repo commits and clone links. MCP's per-minute
// burst limits are ten times higher for them. Free accounts keep the limits
// as they are; their refusals say that paying lifts them (payLifts).
// Never lifted, for anyone: deletes (3 apps a day per connection; a
// one-time unlock link lifts them for 30 minutes, delete-unlock.ts), email,
// phone and SMS, ads, live Stripe, domain purchases, the platform-wide
// DAILY_CAPS, and the totals per company (apps, repos, secrets).
//
// Paid: an active subscription past its trial with a paid plan invoice, or
// a wallet payment (top-up, auto-recharge, monthly top-up) not refunded
// and not disputed (a disputed one counts again once the dispute is won). Plan invoices'
// refunds aren't recorded here, so a plan invoice counts only while its
// subscription is active. A company is paid when its owner is. Kept a
// minute per isolate.
import { billingUrl } from "../mcp/mcp-chatgpt";

/** A lifted limit (an integer D1 binds; never reached) */
export const LIFTED = Number.MAX_SAFE_INTEGER;
/** Paid accounts' burst limits (per minute), times this */
export const PAID_BURST = 10;
const TTL_MS = 60_000;

const cache = new Map<string, { paid: boolean; until: number }>();

/** The daily limit for a paid account (lifted) or a free one (as it is). */
export const dailyLimit = (limit: number, paid: boolean): number => (paid ? LIFTED : limit);
/** A per-minute limit: ten times higher when paid. */
export const burstLimit = (limit: number, paid: boolean): number => (paid ? limit * PAID_BURST : limit);

/** The one line a free account's refusal ends with; the billing page's
 *  link when the caller's site is known. */
export const payLifts = (origin?: string | null): string =>
  origin ? ` Paying lifts this limit (a wallet top-up, topUpLink, or the billing page: ${billingUrl(origin)}).` : " Paying (a wallet top-up or the plan) lifts this limit.";

const PAID_SUBSCRIPTION = `SELECT 1 FROM user_billing b WHERE b.user_id = ?1 AND b.subscription_status = 'active'
  AND (b.trial_ends_at IS NULL OR b.trial_ends_at <= ?2)
  AND EXISTS (SELECT 1 FROM revenue_event r WHERE r.user_id = ?1 AND r.kind = 'subscription' AND r.amount_usd > 0)`;
const PAID_WALLET = `SELECT 1 FROM wallet_ledger p WHERE p.user_id = ?1 AND p.kind IN ('topup', 'recharge', 'monthly') AND p.amount_micros > 0
  AND NOT EXISTS (SELECT 1 FROM wallet_ledger r WHERE r.stripe_id = p.stripe_id AND r.kind = 'refund')
  AND NOT EXISTS (SELECT 1 FROM wallet_ledger d WHERE d.stripe_id = p.stripe_id AND d.kind = 'dispute'
    AND NOT EXISTS (SELECT 1 FROM wallet_ledger w WHERE w.ref = 'dispute_won:' || substr(d.ref, 9)))
  LIMIT 1`;

/** An answer kept TTL_MS in this isolate */
async function kept(key: string, read: () => Promise<boolean>): Promise<boolean> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.paid;
  const paid = await read();
  cache.set(key, { paid, until: Date.now() + TTL_MS });
  return paid;
}

/** One of the two ways to be paid; false when its tables aren't there. */
async function holds(db: D1Database, sql: string, ...args: unknown[]): Promise<boolean> {
  try {
    return !!(await db.prepare(sql).bind(...args).first());
  } catch {
    return false;
  }
}

/** Whether the account has paid (see the top of this file). */
export async function isPaidAccount(db: D1Database, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  return kept("u:" + userId, async () => (await holds(db, PAID_SUBSCRIPTION, userId, new Date().toISOString())) || (await holds(db, PAID_WALLET, userId)));
}

/** Whether the company's owner has paid. */
export async function isPaidCompany(db: D1Database, companyId: string | null | undefined): Promise<boolean> {
  if (!companyId) return false;
  return kept("c:" + companyId, async () => {
    let owner: string | null = null;
    try {
      owner = (await db.prepare(`SELECT user_id FROM "company" WHERE id = ?`).bind(companyId).first<{ user_id: string }>())?.user_id ?? null;
    } catch {}
    return isPaidAccount(db, owner);
  });
}

/** Tests: forget what this isolate kept. */
export function forgetPaidAccounts(): void {
  cache.clear();
}
