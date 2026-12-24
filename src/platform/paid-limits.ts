// Daily count limits that only guard against free-account abuse, or whose
// use is billed as usage or can be undone, are lifted for paid accounts and
// their companies (Jan, 8 Dec 2026): new companies, secret
// links, uploaded bytes, file reads and writes, CPU time per request
// (an app's limits.cpu_ms, app-serve.ts APP_CPU_MAX_MS). Limits on something shared
// are ten times higher instead (paidCeiling): repo commits and clone links
// (the platform-wide DAILY_CAPS), domain connects, subdomain assigns and
// DNS changes (Cloudflare's API, custom hostnames), the company's own email
// (sendMail and replies: 200 a day, mail.ts), and MCP's own load: tool
// calls and starts a day per connection, useAppAsFounder a day per company
// (their per-minute limits count per Cloudflare location and fail open, so
// the day is what bounds them; 24 Dec). MCP's per-minute burst
// limits are ten times higher too. Free accounts keep the limits as they
// are; their refusals say that paying lifts or raises them (payLifts; never
// to ChatGPT).
// Never lifted, for anyone: other email, phone and SMS, ads, live Stripe,
// domain purchases, the platform-wide DAILY_CAPS, and the totals per company (apps, secrets). Repos per
// company: 2 below the card gate, no limit past it (repos.ts repoLimit).
//
// Paid: a wallet payment (top-up, auto-recharge, monthly top-up) not
// refunded and not disputed (a disputed one counts again once the dispute is
// won). A company is paid when its owner is, or who pays for it now
// (payer-of.ts). Kept a minute per isolate.
import { billingUrl } from "./billing-urls";
import { ARRANGEMENT_SQL } from "../capabilities/payments/payer-of";
import { companyTier } from "./plan";

/** A lifted limit (an integer D1 binds; never reached) */
export const LIFTED = Number.MAX_SAFE_INTEGER;
/** Paid accounts' burst limits (per minute), times this */
export const PAID_BURST = 10;
export const PAID_TTL_MS = 60_000;

/** Answers kept per isolate (the oldest go) */
const MAX_KEPT = 10_000;
const cache = new Map<string, { paid: boolean; until: number }>();

/** The daily limit for a paid account (lifted) or a free one (as it is). */
export const dailyLimit = (limit: number, paid: boolean): number => (paid ? LIFTED : limit);
/** A per-minute limit: ten times higher when paid. */
export const burstLimit = (limit: number, paid: boolean): number => (paid ? limit * PAID_BURST : limit);

/** The per-minute burst limits of MCP (tool calls and starts per grant)
 *  and of useAppAsFounder (per company), on Cloudflare's rate limiting
 *  bindings, not D1 rows (they were 83% of daily_cap's rows): one binding
 *  per limit, free and paid (burstLimit), each 60 seconds (wrangler.json
 *  ratelimits, both envs; scripts/mcp-test.ts checks they match). A binding
 *  counts per Cloudflare location, which is enough for a burst guard; the
 *  daily limits stay exact in D1. The key says what is counted (mcp:,
 *  start: and app: with the grant or company id). */
export const MINUTE_RATES = { 30: ["MINUTE_RATE_30", "MINUTE_RATE_300"], 60: ["MINUTE_RATE_60", "MINUTE_RATE_600"] } as const;
export type MinuteLimit = keyof typeof MINUTE_RATES;
export type MinuteRateEnv = Partial<Record<(typeof MINUTE_RATES)[MinuteLimit][number], { limit(o: { key: string }): Promise<{ success: boolean }> }>>;
/** Whether this call fits the minute (free: `limit`; paid: burstLimit's).
 *  Fails open, as MEET_RATE and APP_RATE do: without the binding (tests,
 *  local dev) or when it errs, the call goes on (the daily limit in D1
 *  still counts it). */
export async function withinMinute(env: MinuteRateEnv | undefined, limit: MinuteLimit, paid: boolean, key: string): Promise<boolean> {
  const name = MINUTE_RATES[limit][paid ? 1 : 0];
  const rate = env?.[name];
  if (!rate) return warnOpen(name, "missing"), true;
  try {
    return (await rate.limit({ key })).success !== false;
  } catch (e) {
    warnOpen(name, String(e).slice(0, 120));
    return true;
  }
}
/** Once per binding and isolate: a per-minute limit that let calls through
 *  unchecked (missing or failing) */
const warnedOpen = new Set<string>();
function warnOpen(name: string, why: string) {
  if (warnedOpen.has(name)) return;
  warnedOpen.add(name);
  console.warn(`rate limit ${name} open: ${why}`);
}
/** Paid accounts' ceiling for a daily limit on something shared (the
 *  platform-wide DAILY_CAPS, Cloudflare's API, custom hostnames): this
 *  times the free limit, never lifted */
export const PAID_CEILING = 10;
export const paidCeiling = (limit: number, paid: boolean): number => (paid ? limit * PAID_CEILING : limit);

/** The one line a free account's refusal ends with (`raises`: a limit
 *  with a paid ceiling, or how many times higher it gets); the billing page's link when the caller's site is
 *  known. None for ChatGPT, which sees no plan, upgrade or pay text
 *  (mcp-chatgpt.ts). */
export const payLifts = (origin?: string | null, chatgpt = false, raises: boolean | number = false): string => {
  if (chatgpt) return "";
  const does = raises ? `raises this limit ${raises === true ? PAID_CEILING : raises}×` : "lifts this limit";
  return origin ? ` Paying ${does} (a wallet top-up, walletSettings topUp, or the billing page: ${billingUrl(origin)}).` : ` Paying (a wallet top-up) ${does}.`;
};
/** Any payLifts line, for a refusal made where the client isn't known:
 *  withoutPayLines takes them out of a ChatGPT connection's answer (mcp.ts) */
const PAY_LINE = / Paying (?:\(a wallet top-up\) )?(?:lifts this limit|raises this limit \d+(?:\.\d+)?×)(?: \(a wallet top-up, walletSettings topUp, or the billing page: [^)\s"\\]*\))?\./g;
export function withoutPayLines<T>(answer: T): T {
  const text = JSON.stringify(answer);
  return text.includes(" Paying ") ? (JSON.parse(text.replace(PAY_LINE, "")) as T) : answer;
}

const PAID_WALLET = `SELECT 1 FROM wallet_ledger p WHERE p.user_id = ?1 AND p.kind IN ('topup', 'recharge', 'monthly') AND p.amount_micros > 0
  AND NOT EXISTS (SELECT 1 FROM wallet_ledger r WHERE r.stripe_id = p.stripe_id AND r.kind = 'refund')
  AND NOT EXISTS (SELECT 1 FROM wallet_ledger d WHERE d.stripe_id = p.stripe_id AND d.kind = 'dispute'
    AND NOT EXISTS (SELECT 1 FROM wallet_ledger w WHERE w.ref = 'dispute_won:' || substr(d.ref, 9)))
  LIMIT 1`;

/** An answer kept PAID_TTL_MS in this isolate. When D1 fails the last answer
 *  still holds, so a hiccup doesn't put a paying company under the free
 *  limits for a minute; without one it throws. */
async function kept(key: string, read: () => Promise<boolean>): Promise<boolean> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.paid;
  let paid: boolean;
  try {
    paid = await read();
  } catch (e) {
    if (!hit) throw e;
    console.error("paid check failed, the last answer used", String(e).slice(0, 200));
    return hit.paid;
  }
  cache.delete(key);
  cache.set(key, { paid, until: Date.now() + PAID_TTL_MS });
  while (cache.size > MAX_KEPT) cache.delete(cache.keys().next().value!);
  return paid;
}

/** The first row of a read; null when its tables aren't there. Any other
 *  failure is thrown (kept above). */
async function firstRow<T>(db: D1Database, sql: string, ...args: unknown[]): Promise<T | null> {
  try {
    return await db.prepare(sql).bind(...args).first<T>();
  } catch (e) {
    if (/no such (table|column)/i.test(String(e))) return null;
    throw e;
  }
}

/** who: the user, or as SQL the one that ?1 leads to. */
const readPaid = async (db: D1Database, id: string, who = "?1"): Promise<boolean> => !!(await firstRow(db, PAID_WALLET.replaceAll("?1", who), id));

const accountPaid = (db: D1Database, userId: string): Promise<boolean> => kept("u:" + userId, () => readPaid(db, userId));

/** Not known and D1 fails: not paid (and not kept) */
const orNotPaid = (p: Promise<boolean>): Promise<boolean> =>
  p.catch((e) => {
    console.error("paid check failed", String(e).slice(0, 200));
    return false;
  });

/** Whether the account has paid (see the top of this file). */
export async function isPaidAccount(db: D1Database, userId: string | null | undefined): Promise<boolean> {
  return userId ? orNotPaid(accountPaid(db, userId)) : false;
}

const companyPaid = (db: D1Database, companyId: string): Promise<boolean> =>
  kept("c:" + companyId, async () => {
    // Its owner, and at the same time who in the team pays for it
    // (payer.ts; before migration 0122: nobody)
    const [owner, c] = await Promise.all([
      readPaid(db, companyId, `(SELECT user_id FROM "company" WHERE id = ?1)`),
      firstRow<{ payer: string | null }>(db, `SELECT ${ARRANGEMENT_SQL("user_id")} AS payer FROM "company" c WHERE c.id = ?`, companyId)
    ]);
    return owner || (!!c?.payer && (await accountPaid(db, c.payer)));
  });

/** The daily byte cap of the file uploads (MCP_UPLOAD_BYTES_PER_DAY) lifts
 *  for a company that is billed: a card ready to charge (the files' tier
 *  "paid", COMPANY_PAID_SQL) or a first payment. Only those caps: the rest
 *  of dailyLimit keeps isPaidCompany. */
export async function uploadsLifted(env: { DB: D1Database; TEAM_PAYER?: string }, companyId: string, tierPaid?: boolean): Promise<boolean> {
  if (tierPaid || (await isPaidCompany(env.DB, companyId))) return true;
  return tierPaid === undefined && (await companyTier(env, companyId)) === "paid";
}

/** Whether the company's owner, or who pays for it, has paid. */
export async function isPaidCompany(db: D1Database, companyId: string | null | undefined): Promise<boolean> {
  return companyId ? orNotPaid(companyPaid(db, companyId)) : false;
}

/** The same, or null when D1 couldn't say: for a limit that must not change
 *  because of that (apps.ts knowPays). */
export async function knownPaidCompany(db: D1Database, companyId: string): Promise<boolean | null> {
  return companyPaid(db, companyId).catch((e) => {
    console.error("paid check failed", String(e).slice(0, 200));
    return null;
  });
}

/** Tests: forget what this isolate kept. */
export function forgetPaidAccounts(): void {
  cache.clear();
}
