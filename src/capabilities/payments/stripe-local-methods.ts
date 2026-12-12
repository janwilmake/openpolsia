// Europe's local payment methods (iDEAL, Bancontact and the like) on a
// company's connected account. Checkout shows a method when two things are
// true: the platform's default payment method configuration for connected
// accounts has it on (Stripe's dashboard only: no API), and the account has
// the method's capability. Stripe says it requests the capability itself
// for a method that is on by default, when that asks nothing new of the
// account (docs.stripe.com/connect/payment-methods); it doesn't say it
// looks again once an account is verified. So here: for an account in
// Europe that takes cards, what isn't requested yet is requested, when
// Stripe says the account changed or it next makes a payment, at most once
// a day.
//
// Live only once LOCAL_METHODS_LIVE is "on": the owner sets it after a paid
// iDEAL payment in test mode shows our fee (application_fee_amount). Stripe
// may still turn a method on by itself in live: missingFees (fee-missing.ts)
// tells the owner about payments without our fee.
//
// Cards always go first: never at the account's creation (a refused
// capability would refuse the account, and could add questions to the
// founder's onboarding), never one that asks the account for anything cards
// don't, now or later (asked before, and again in Stripe's answer: then it
// is taken back), and a failure is only logged. What we requested once is
// never requested again: switched off by hand, it stays off.
//
// Only methods paid at once. Not SEPA Direct Debit (fails days later, and
// can be taken back for 8 weeks), so a subscription shows no iDEAL or
// Bancontact. Wallets and pay-later are Stripe's to request.
import { capDay, reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { platformCall, StripeApiError, type StripeMode } from "./stripe-connect";
import { dueInWords } from "./stripe-onboarding-reminder";

export const LOCAL_METHODS = ["ideal_payments", "bancontact_payments", "eps_payments", "p24_payments", "blik_payments"];
const EUROPE = new Set("AT BE BG CH CY CZ DE DK EE ES FI FR GB GI GR HR HU IE IT LI LT LU LV MT NL NO PL PT RO SE SI SK".split(" "));

/** Accounts read in this isolate, and on which day */
const readOn = new Map<string, string>();
export const forgetLocalMethodReads = () => readOn.clear();

/** What a capability asks of the account: now, and at any time; null when
 *  Stripe doesn't say. */
function asks(cap: any): { now: string[]; all: string[] } | null {
  const r = cap?.requirements;
  if (!r) return null;
  const f = cap.future_requirements;
  const now: string[] = [...(r.currently_due || []), ...(r.past_due || [])];
  return { now, all: [...now, ...(r.eventually_due || []), ...(f?.currently_due || []), ...(f?.past_due || []), ...(f?.eventually_due || [])] };
}
type Asks = NonNullable<ReturnType<typeof asks>>;
/** What it needs that cards don't: at all, or sooner than cards do. */
const beyond = (its: Asks, cards: Asks) => [...new Set([...its.now.filter((r) => !cards.now.includes(r)), ...its.all.filter((r) => !cards.all.includes(r))])];

/** Whether local methods are requested in this mode */
export const localMethodsOn = (env: Pick<Env, "LOCAL_METHODS_LIVE">, mode: StripeMode) => mode === "test" || String(env.LOCAL_METHODS_LIVE || "").trim() === "on";

/** Request the local methods this account can have for nothing. `acct`: the
 *  account as an event just gave it (else it is read). Never throws; the
 *  capabilities requested now. */
export async function requestLocalMethods(env: Env, mode: StripeMode, accountId: string, acct?: any): Promise<string[]> {
  const done: string[] = [];
  if (!localMethodsOn(env, mode)) return done;
  try {
    if (!acct) {
      if (readOn.get(accountId) === capDay()) return done;
      readOn.set(accountId, capDay());
      acct = await platformCall(env, mode, "GET", `/v1/accounts/${accountId}`);
    }
    if (!acct?.charges_enabled || !EUROPE.has(acct.country)) return done;
    const { results: rows } = await env.DB.prepare("SELECT method, state, due FROM stripe_local_method WHERE account_id = ?").bind(accountId).all<{ method: string; state: string; due: string | null }>();
    const save = (method: string, state: "requested" | "take_back" | "taken_back" | "needs" | "refused", due: string[] = []) =>
      env.DB.prepare(
        "INSERT INTO stripe_local_method (account_id, method, state, due, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(account_id, method) DO UPDATE SET state = excluded.state, due = excluded.due, at = excluded.at"
      )
        .bind(accountId, method, state, JSON.stringify(due), new Date().toISOString())
        .run();
    const missing: string[] = [];
    for (const m of LOCAL_METHODS) {
      const state = rows.find((r) => r.method === m)?.state;
      if (state === "take_back") continue;
      if (!acct.capabilities?.[m]) {
        if (state !== "requested" && state !== "taken_back") missing.push(m);
      } else if (state && state !== "requested") await save(m, "requested"); // on after all: by Stripe, or by hand
    }
    const takeBack = rows.filter((r) => r.state === "take_back");
    if (!(missing.length || takeBack.length) || !(await reserveDailyLimit(env.DB, `local_methods:${accountId}`, 1))) return done;
    const at = (cap: string) => `/v1/accounts/${accountId}/capabilities/${cap}`;
    const back = async (m: string, due: string[]) => {
      await save(m, "take_back", due); // until Stripe did it: tried again another day
      await platformCall(env, mode, "POST", at(m), { requested: false });
      await save(m, "taken_back", due);
    };
    const failed = (m: string, e: unknown) => console.error(`stripe ${m} not requested, or not taken back (${mode})`, accountId, String((e as Error)?.message || e).slice(0, 200));
    for (const r of takeBack) await back(r.method, JSON.parse(r.due || "[]")).catch((e) => failed(r.method, e));
    const cards = asks(await platformCall(env, mode, "GET", at("card_payments")));
    if (!cards) return done;
    for (const m of missing) {
      try {
        const cap = await platformCall(env, mode, "GET", at(m));
        const its = asks(cap);
        if (cap?.requested !== false || !its) continue;
        const extra = beyond(its, cards);
        if (extra.length) {
          await save(m, "needs", extra);
          continue;
        }
        const now = asks(await platformCall(env, mode, "POST", at(m), { requested: true }));
        const added = now ? beyond(now, cards) : [];
        if (added.length) {
          await back(m, added).catch((e) => failed(m, e));
          continue;
        }
        await save(m, "requested");
        done.push(m);
      } catch (e) {
        if (e instanceof StripeApiError && e.status === 400) await save(m, "refused");
        failed(m, e);
      }
    }
  } catch (e) {
    console.error(`stripe local methods not requested (${mode})`, accountId, String((e as Error)?.message || e).slice(0, 200));
  }
  return done;
}

const NAMES: Record<string, string> = { ideal_payments: "iDEAL", bancontact_payments: "Bancontact", eps_payments: "EPS", p24_payments: "Przelewy24", blik_payments: "BLIK" };

/** For stripeStatus: why methods aren't on, one short line per reason. */
export async function localMethodsNote(db: D1Database, accountId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT method, state, due FROM stripe_local_method WHERE account_id = ? AND state != 'requested' ORDER BY method")
    .bind(accountId)
    .all<{ method: string; state: string; due: string | null }>()
    .catch(() => ({ results: [] as { method: string; state: string; due: string | null }[] }));
  const why = new Map<string, string[]>();
  for (const r of results) {
    const words = (dueInWords(JSON.parse(r.due || "[]")) || "Stripe refused it.") + (r.state === "take_back" ? " We asked for it and couldn't take that back yet: tried again each day." : "");
    why.set(words, [...(why.get(words) || []), NAMES[r.method] || r.method]);
  }
  return [...why].map(([words, names]) => `${names.join(", ")} not on (cards are): ${words}`);
}
