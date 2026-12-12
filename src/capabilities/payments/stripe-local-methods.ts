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
// Cards always go first: never at the account's creation (a refused
// capability would refuse the account, and could add questions to the
// founder's onboarding), never one that asks the account for anything cards
// don't, and a failure is only logged.
//
// Only methods paid at once. Not SEPA Direct Debit (fails days later, and
// can be taken back for 8 weeks), so a subscription shows no iDEAL or
// Bancontact. Wallets and pay-later are Stripe's to request.
import { capDay, reserveDailyLimit } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { platformCall, type StripeMode } from "./stripe-connect";

export const LOCAL_METHODS = ["ideal_payments", "bancontact_payments", "eps_payments", "p24_payments", "blik_payments"];
const EUROPE = new Set("AT BE BG CH CY CZ DE DK EE ES FI FR GB GI GR HR HU IE IT LI LT LU LV MT NL NO PL PT RO SE SI SK".split(" "));

/** Accounts read in this isolate, and on which day */
const readOn = new Map<string, string>();
export const forgetLocalMethodReads = () => readOn.clear();

/** Everything a capability asks of the account, now or later; null when
 *  Stripe doesn't say. */
function asks(cap: any): string[] | null {
  if (!cap?.requirements) return null;
  return [cap.requirements, cap.future_requirements].flatMap((r) => [...(r?.currently_due || []), ...(r?.past_due || []), ...(r?.eventually_due || [])]);
}

/** Request the local methods this account can have for nothing. `acct`: the
 *  account as an event just gave it (else it is read). Never throws; the
 *  capabilities requested now. */
export async function requestLocalMethods(env: Env, mode: StripeMode, accountId: string, acct?: any): Promise<string[]> {
  const done: string[] = [];
  try {
    if (!acct) {
      if (readOn.get(accountId) === capDay()) return done;
      readOn.set(accountId, capDay());
      acct = await platformCall(env, mode, "GET", `/v1/accounts/${accountId}`);
    }
    if (!acct?.charges_enabled || !EUROPE.has(acct.country)) return done;
    const missing = LOCAL_METHODS.filter((m) => !acct.capabilities?.[m]);
    if (!missing.length || !(await reserveDailyLimit(env.DB, `local_methods:${accountId}`, 1))) return done;
    const at = (cap: string) => `/v1/accounts/${accountId}/capabilities/${cap}`;
    const cards = asks(await platformCall(env, mode, "GET", at("card_payments")));
    if (!cards) return done;
    for (const m of missing) {
      try {
        const cap = await platformCall(env, mode, "GET", at(m));
        const its = asks(cap);
        if (cap?.requested !== false || !its) continue;
        const extra = its.filter((r) => !cards.includes(r));
        if (extra.length) {
          console.log(`stripe ${m} not requested (${mode})`, accountId, `it also needs ${extra.join(", ").slice(0, 200)}`);
          continue;
        }
        await platformCall(env, mode, "POST", at(m), { requested: true });
        done.push(m);
      } catch (e) {
        console.log(`stripe ${m} not requested (${mode})`, accountId, String((e as Error)?.message || e).slice(0, 200));
      }
    }
  } catch (e) {
    console.log(`stripe local methods not requested (${mode})`, accountId, String((e as Error)?.message || e).slice(0, 200));
  }
  return done;
}
