// The account's main card, read and changed on /billing (company-card.ts has a
// company's own), and what follows from its cards: the webhook that settles
// a card given on Stripe's page, a top-up's page, the monthly top-up put on
// it or paused when its card is gone. Rare, so in the second part (late.ts).
import type { Env } from "../../platform/types";
import { shownCard } from "../../platform/pricing";
import { companyCardRow, saveOwnCard } from "./company-card";
import { companyStripe } from "./company-stripe";
import { live, monthlyOf, monthlyStripe, syncMonthly, type MonthlyEnv, type MonthlyRow } from "./monthly-topup";
import { AVAILABLE_SQL } from "./wallet";
import { CARD_KIND, emailOwner, notifyCompanies, rechargeNow, walletStripe, type TopUpAsk, type WalletEnv } from "./wallet-stripe";

/** The account's main card: the wallet's, with its Stripe customer. A name
 *  we don't have is read from Stripe, then kept. Null: none saved. */
export async function walletCard(env: Pick<Env, "DB" | "STRIPE_SECRET_KEY">, userId: string): Promise<{ customer: string; paymentMethod: string; label: string | null } | null> {
  const w = await env.DB.prepare(
    `SELECT w.payment_method_id AS pm, w.card_label AS label, b.stripe_customer_id AS customer FROM wallet w JOIN user_billing b ON b.user_id = w.user_id WHERE w.user_id = ? AND w.payment_method_id IS NOT NULL AND b.stripe_customer_id IS NOT NULL`
  )
    .bind(userId)
    .first<{ pm: string; label: string | null; customer: string }>();
  if (!w) return null;
  let label = shownCard(w.label);
  if (!label && env.STRIPE_SECRET_KEY) {
    label = await walletStripe.cardLabel(env, w.pm).catch((e) => (console.error("wallet: card not read", String((e as Error)?.message || e).slice(0, 160)), null));
    if (label) await env.DB.prepare(`UPDATE wallet SET card_label = ? WHERE user_id = ? AND payment_method_id = ?`).bind(label, userId, w.pm).run();
  }
  return { customer: w.customer, paymentMethod: w.pm, label };
}

/** The main card changed, for the wallet, auto-recharge and the monthly
 *  top-up at once. Agents buying covered the old card: the payer allows it
 *  again (agent-mandate.ts covers). Only an account that has one: the first
 *  comes with a first payment. The old one was declined: the new one is
 *  charged at once, if the wallet still needs it. That fails too, or nothing
 *  was tried while the wallet is short: the days of grace go on, not anew. */
export async function setMainCard(env: WalletEnv, userId: string, card: { id: string; label: string | null }): Promise<boolean> {
  const failed = (await env.DB.prepare(`SELECT recharge_failed_at AS at FROM wallet WHERE user_id = ?`).bind(userId).first<{ at: string | null }>())?.at;
  const r = await env.DB.prepare(`UPDATE wallet SET payment_method_id = ?, card_label = ?, recharge_failed_at = NULL, updated_at = ? WHERE user_id = ? AND payment_method_id IS NOT NULL`).bind(card.id, card.label, new Date().toISOString(), userId).run();
  if (!r.meta?.changes) return false;
  if (failed) {
    const did = await rechargeNow(env, userId).catch((e) => (console.error("main card: recharge not tried", String((e as Error)?.message || e).slice(0, 160)), "skipped" as const));
    // (skipped with a try in flight: Stripe didn't answer, the next one goes by itself)
    if (did === "failed" || did === "skipped")
      await env.DB.prepare(`UPDATE wallet SET recharge_failed_at = ?1 WHERE user_id = ?2 AND payment_method_id = ?3 AND (recharge_failed_at IS NOT NULL OR (recharge_inflight IS NULL AND ${AVAILABLE_SQL("?2")} < 0))`).bind(failed, userId, card.id).run();
  }
  await monthlyOnCard(env, userId, card.id);
  await notifyCompanies(env, userId).catch(() => undefined);
  return true;
}

/** A card given on /billing's Stripe page (the webhook; read back from
 *  Stripe): the company's own, or the main one. Once. */
export async function settleCard(env: Env, setupIntent: string): Promise<void> {
  const s = await companyStripe.setup(env, setupIntent);
  const { user_id: userId, company_id: companyId, op_kind, done } = s.metadata;
  if (s.status !== "succeeded" || !s.card || !s.customer || op_kind !== CARD_KIND || !userId || done) return;
  // Two pages open: the newer one's card stays, whichever event comes last
  if (await companyStripe.newerSetup(env, s)) return;
  if (companyId) {
    if ((await companyCardRow(env.DB, companyId, userId))?.stripe_customer_id !== s.customer) return console.error("card given for a company that changed hands", companyId);
    await saveOwnCard(env.DB, { companyId, userId, customer: s.customer, paymentMethod: s.card.id, label: s.card.label });
  } else {
    if (!(await env.DB.prepare(`SELECT 1 AS x FROM user_billing WHERE user_id = ? AND stripe_customer_id = ?`).bind(userId, s.customer).first())) return;
    await setMainCard(env, userId, s.card);
  }
  await companyStripe.setupDone(env, s).catch((e) => console.error("card given, not marked at Stripe", String((e as Error)?.message || e).slice(0, 160)));
}

/** Whether a top-up's card becomes the main one: there is none, or it was declined */
export async function topUpGivesMain(db: D1Database, userId: string): Promise<{ none: boolean; declined: boolean }> {
  const w = await db.prepare(`SELECT payment_method_id AS pm, recharge_failed_at AS failed FROM wallet WHERE user_id = ?`).bind(userId).first<{ pm: string | null; failed: string | null }>();
  return { none: !w?.pm, declined: !!w?.pm && !!w.failed };
}

/** A top-up's page. Its card becomes the main one only for an account
 *  without one, or whose main card was declined (said on Stripe's page):
 *  else it pays this once (Change card on /billing). */
export async function topUpPage(env: WalletEnv, o: TopUpAsk): Promise<string> {
  const main = await topUpGivesMain(env.DB, o.userId);
  const saveCard = main.declined || (o.saveCard && main.none);
  return walletStripe.topUpSession(env, { ...o, saveCard, mandate: saveCard ? o.mandate : null });
}

/** The main card changed (setMainCard): the monthly
 *  top-up is charged to it too. Not done: /billing keeps showing its card. */
export async function monthlyOnCard(env: MonthlyEnv, userId: string, paymentMethod: string, now = Date.now()): Promise<void> {
  const had = await monthlyOf(env.DB, userId);
  if (!had?.subscription_id || !live(had.status)) return;
  try {
    await monthlyStripe.update(env, had.subscription_id, { default_payment_method: paymentMethod });
    await syncMonthly(env, had.subscription_id, now);
  } catch (e) {
    console.error("monthly top-up: card not changed", had.subscription_id, String((e as Error)?.message || e).slice(0, 200));
  }
}

/** Its card was deleted at Stripe and it is paused (monthly-topup.ts syncMonthly): told */
export async function monthlyCardGone(env: MonthlyEnv, userId: string, subscriptionId: string, had: Pick<MonthlyRow, "card_label" | "payment_method_id">): Promise<void> {
  await emailOwner(
    env,
    userId,
    "Your monthly top-up is paused: its card is gone",
    [
      `The card of your monthly top-up${had.card_label ? ` (${shownCard(had.card_label) ?? "saved card"})` : ""} was removed at Stripe, so we paused the top-up. No other card is charged for it.`,
      `Resume it on your billing page, on your main card: ${((env as Env).BETTER_AUTH_URL || "https://openpolsia.com").replace(/\/$/, "")}/billing`
    ],
    `monthly-card-gone-${subscriptionId}-${had.payment_method_id}`
  );
}
