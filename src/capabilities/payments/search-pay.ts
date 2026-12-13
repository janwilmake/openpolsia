// Paying for a search at Exa (exa.ts): a founder's own usage, at cost + 10%
// (exaPrice), like everything else they use. First from the account's free
// allowance (wallet.ts takeAllowance: $2 a month, shared with their
// companies' apps), then from their usage wallet, within their monthly
// spending limit. It is the account's, of no company, so the caller pays
// and nobody else in a team does.
//
// The same for every account, whenever pricing v3's billing part starts
// (pricing.ts PRICING_V3_BILLING_FROM): this is a new service, not a change
// to a price. A plan's included usage is for its companies' apps and pays
// no searches.
//
// Paid before Exa is asked, each step one conditional statement, so calls
// at once never spend the same allowance or credit twice; given back when
// the call fails.
import { exaPrice, type ExaCall } from "../../platform/exa";
import { reserveDailyCap, reserveDailyLimit } from "../../platform/caps";
import { FREE_ALLOWANCE_USD, monthBounds } from "../../platform/pricing";
import { MONTH_LIMIT, SPENT, spendLimits, usdText } from "./agent-spend";
import { pausedRefusal } from "./billing-cycle";
import { AVAILABLE_SQL, chargeWallet, giveAllowance, money, takeAllowance, usdOf, walletNumbers } from "./wallet";
import { walletCheck } from "./wallet-stripe";
import type { Env } from "../../platform/types";

/** Calls a day for one founder, for everyone: against a loop (at most $1.54) */
export const SEARCHES_PER_DAY = 200;

/** A refusal in one plain sentence, before Exa is asked. pay: it is about
 *  paying, which a ChatGPT connection isn't told (mcp-chatgpt.ts) */
export class SearchRefused extends Error {
  constructor(message: string, readonly pay = false) {
    super(message);
  }
}

/** The call failed and its price couldn't be given back: it did cost them.
 *  We have it in the log, to put right by hand. */
export class SearchKept extends Error {}

/** Run one call at Exa that the founder pays. Throws SearchRefused when it
 *  isn't paid, the call's own error when it fails and cost nothing, and
 *  SearchKept when it fails and did. origin: for the billing page's link. */
export async function paidSearch<T>(env: Env, o: { userId: string; origin: string; background: (p: Promise<unknown>) => void }, what: ExaCall, call: () => Promise<T>): Promise<T> {
  const db = env.DB;
  const { userId } = o;
  const now = Date.now();
  const micros = exaPrice(what);
  if (!(await reserveDailyLimit(db, `web_search:${userId}`, SEARCHES_PER_DAY))) throw new SearchRefused(`Limit: ${SEARCHES_PER_DAY} web searches and pages a day. Try again tomorrow (UTC).`);
  const ref = `search:${crypto.randomUUID()}`;
  const free = await takeAllowance(db, userId, micros, now);
  if (!free) await takeCredit(env, o, micros, ref, now);
  // In the month it was taken from, also when the next one began meanwhile
  const giveBack = (): Promise<unknown> =>
    free ? giveAllowance(db, userId, micros, now, ref) : chargeWallet(db, { userId, companyId: null, kind: "search", micros: -micros, ref: `${ref}:back`, note: "web search: failed, given back", prepaid: false, now });
  try {
    if (!(await reserveDailyCap(db, "web_search"))) throw new SearchRefused("Web search is at its limit for today, for everyone. Try again tomorrow (UTC).");
    const out = await call();
    // Auto-recharge, the wallet-low email
    if (!free) o.background(walletCheck(env, userId).catch(() => {}));
    // What and how much, never the query
    console.log("web search", what, micros, free ? "allowance" : "wallet");
    return out;
  } catch (e) {
    try {
      await giveBack().catch(() => giveBack());
    } catch (back) {
      // Who and how much, never the query
      console.error("web search: not given back", userId, what, micros, free ? "allowance" : "wallet", ref, String((back as Error)?.message || back).slice(0, 80));
      throw new SearchKept("failed, and its price was kept");
    }
    throw e;
  }
}

/** The price from the wallet: only credit that is there and not held for
 *  apps, and within the monthly spending limit, checked as it is booked. */
async function takeCredit(env: Env, o: { userId: string; origin: string; background: (p: Promise<unknown>) => void }, micros: number, ref: string, now: number): Promise<void> {
  const db = env.DB;
  const paused = await pausedRefusal(env, o.userId, o.origin);
  if (paused) throw new SearchRefused(paused, true);
  const r = await db
    .prepare(
      `INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, note, created_at)
       SELECT ?1, 'search', -?2, ?3, 'web search', ?4
        WHERE ${AVAILABLE_SQL("?1")} >= ?2 AND ${SPENT("?1", "?5")} * 10000 + ?2 <= ${MONTH_LIMIT("?1")} * 10000
       RETURNING id`
    )
    .bind(o.userId, micros, ref, new Date(now).toISOString(), monthBounds(now).month)
    .first();
  if (r) return;
  const [{ available }, limits] = await Promise.all([walletNumbers(db, o.userId), spendLimits(db, o.userId, now)]);
  if (available >= micros) throw new SearchRefused(`The monthly spending limit (${usdText(limits.monthCents)}) is reached: the founder raises it on ${o.origin}/billing.`, true);
  // Auto-recharge may still fill it, for the next call
  o.background(walletCheck(env, o.userId).catch(() => {}));
  throw new SearchRefused(`The $${FREE_ALLOWANCE_USD} of free usage this month is used up and the wallet has ${money(Math.max(0, usdOf(available)))}: the founder adds credit or saves a card on ${o.origin}/billing (or topUpLink).`, true);
}
