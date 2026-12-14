// A company's own Stripe accounts go along with an app to another company of
// the same owner (the move tool's withPayments, mcp-move.ts): for an app
// that is the only one using them, or the last one of a company being
// emptied. Nothing at Stripe changes: no object is copied, nothing is
// charged or refunded; the connected account (test, live or both) belongs
// to the other company from the app's switch on. Products, prices,
// customers, subscriptions and payouts stay in that account, so they go
// along as they are.
//
// At the switch, in one D1 batch (all or nothing): the account rows
// (stripe_account: Stripe's events for the account are routed by it, and
// keys reach the account through it), the source's keys of those modes
// revoked (so it can't act on the account any more), the onboarding
// reminder, and (live) the app's payment rules under its name there. Undone
// exactly when the app's switch is undone. After the move: the account's
// history (its events and their deliveries, charges, the fee months and
// lost disputes) is listed under the new company too, and the source's
// company DO forgets its keys of those modes (move-steps.ts stripeMoved).
//
// Refused: the source has no account of its own; another app staying in
// the source asks for "stripe"; the target has its own live account or
// sells through the founder's own account (two Stripe accounts can't be
// merged); a live account in a client's name (it goes with a handover); the
// two companies have different fees; an open dispute or a payout on its way
// at Stripe. A test account where the target has one already stays behind
// (test objects are made again there). The owner check is the move's own.
import type { Env } from "../../platform/types";
import { getAccount, platformCall, type StripeMode } from "./stripe-connect";
import { isSharing } from "./stripe-sharing";
import { companyFeeBps, percentText } from "./fee";
import { moneyText } from "./money";

interface Side {
  id: string;
  slug: string;
}

export interface PaymentsMovePlan {
  from: Side;
  to: Side;
  /** The app and its name there (its live payment rules go along) */
  app: string;
  as: string;
  /** The accounts that move */
  accounts: { mode: StripeMode; accountId: string }[];
  /** The source's test account, staying (the target has its own) */
  staysTest: string | null;
}

const err = (error: string) => ({ error });

/** A dispute Stripe still waits on (an answer, or its review) */
const OPEN_DISPUTE = ["warning_needs_response", "warning_under_review", "needs_response", "under_review"];

/** What is under way on an account at Stripe: open disputes, payouts not
 *  arrived yet. In words; empty when nothing. Throws when Stripe can't be
 *  asked. */
export async function paymentsInFlight(env: Env, mode: StripeMode, account: string): Promise<string[]> {
  const [disputes, pending, transit] = await Promise.all([
    platformCall(env, mode, "GET", "/v1/disputes", { limit: 100 }, { account }),
    platformCall(env, mode, "GET", "/v1/payouts", { status: "pending", limit: 10 }, { account }),
    platformCall(env, mode, "GET", "/v1/payouts", { status: "in_transit", limit: 10 }, { account })
  ]);
  const open = ((disputes?.data || []) as any[]).filter((d) => OPEN_DISPUTE.includes(d?.status));
  const payouts = [...((pending?.data || []) as any[]), ...((transit?.data || []) as any[])];
  const sum = (list: any[]) => list.map((x) => moneyText(Number(x.amount) || 0, String(x.currency || "eur"))).join(", ");
  return [
    ...(open.length ? [`${open.length === 1 ? "an open dispute" : `${open.length} open disputes`} (${sum(open)})`] : []),
    ...(payouts.length ? [`${payouts.length === 1 ? "a payout" : `${payouts.length} payouts`} on the way to the bank (${sum(payouts)})`] : [])
  ];
}

/** What withPayments would move, or why it can't. staying: the other apps
 *  of the source that ask for "stripe" (they stay). */
export async function planPaymentsMove(env: Env, o: { from: Side; to: Side; app: string; as: string; staying: string[] }): Promise<PaymentsMovePlan | { error: string }> {
  const db = env.DB;
  const { from, to } = o;
  const [srcTest, srcLive, dstTest, dstLive] = await Promise.all([getAccount(db, from.id, "test"), getAccount(db, from.id, "live"), getAccount(db, to.id, "test"), getAccount(db, to.id, "live")]);
  if (!srcTest && !srcLive) {
    const shared = await isSharing(db, from.id);
    return err(
      `${from.slug} has no Stripe account of its own, so there are no payments to move${shared ? " (its payment links are on the founder's own Stripe account, which serves every company only they are in)" : ""}: move it without withPayments.`
    );
  }
  if (o.staying.length) {
    const n = o.staying.length;
    return err(
      `${o.staying.join(", ")} in ${from.slug} use${n === 1 ? "s" : ""} its Stripe account too and stay${n === 1 ? "s" : ""} there, so its payments can't go along. Payments go with the last app that uses them: move ${n === 1 ? "that one" : "those"} first (${n === 1 ? "its" : "their"} payments stop until this one moves), or move this one without withPayments (it then uses ${to.slug}'s).`
    );
  }
  if (srcLive) {
    if (dstLive) {
      return err(
        `${to.slug} has its own live Stripe account already (${dstLive.account_id}), and two Stripe accounts can't be merged: ${from.slug}'s customers, subscriptions and payouts would stay behind. Move to a company without one, or without withPayments (the app then uses ${to.slug}'s).`
      );
    }
    if (await isSharing(db, to.id)) {
      return err(`${to.slug} sells through the founder's own Stripe account, and two Stripe accounts can't be merged. Switch its payment links off first (stripeStatus there), or move without withPayments.`);
    }
    if (srcLive.created_for_email || srcLive.onboarding_for_email || srcLive.onboarded_by_email) {
      return err(`${from.slug}'s live Stripe account is in a client's name (setupPayments for): it goes with that company's handover, not to another company of the founder.`);
    }
    const [a, b] = await Promise.all([companyFeeBps(db, from.id), companyFeeBps(db, to.id)]);
    if (a !== b) return err(`${from.slug} and ${to.slug} have different fees on payments (${percentText(a)} and ${percentText(b)}), and Stripe takes the fee per account: write to support to move it.`);
  }
  const accounts = [
    ...(srcTest && !dstTest ? [{ mode: "test" as const, accountId: srcTest.account_id }] : []),
    ...(srcLive ? [{ mode: "live" as const, accountId: srcLive.account_id }] : [])
  ];
  if (!accounts.length) {
    return err(
      `${from.slug} has only a test Stripe account, and ${to.slug} has its own: test accounts can't be merged either. Move without withPayments (the app then uses ${to.slug}'s test account: make its test products there again).`
    );
  }
  for (const x of accounts) {
    let busy: string[];
    try {
      busy = await paymentsInFlight(env, x.mode, x.accountId);
    } catch (e) {
      return err(`${from.slug}'s ${x.mode} Stripe account couldn't be checked for open disputes and payouts (${String((e as Error)?.message || e).slice(0, 120)}). Nothing moved: try again in a minute.`);
    }
    if (busy.length) {
      return err(`${from.slug}'s ${x.mode} Stripe account has ${busy.join(" and ")}. Nothing moved: move it with its payments once that is settled (a payout usually arrives within a few days).`);
    }
  }
  return { from: { id: from.id, slug: from.slug }, to: { id: to.id, slug: to.slug }, app: o.app, as: o.as, accounts, staysTest: srcTest && dstTest ? srcTest.account_id : null };
}

const modesText = (p: PaymentsMovePlan) => p.accounts.map((x) => `${x.mode} ${x.accountId}`).join(", ");

/** The dry run's words: what moves, what stays, what is different after. */
export function paymentsMoveText(p: PaymentsMovePlan): { moves: string; stays: string[]; after: string; detail: string } {
  const live = p.accounts.some((x) => x.mode === "live");
  return {
    moves: `its payments: ${p.from.slug}'s Stripe account${p.accounts.length > 1 ? "s" : ""} (${modesText(p)}) as ${p.accounts.length > 1 ? "they are" : "it is"}: products, prices, customers, subscriptions and payouts stay in ${p.accounts.length > 1 ? "them" : "it"} (nothing is copied, charged or refunded); its events and revenue go along, and Stripe's events for ${p.accounts.length > 1 ? "them" : "it"} reach ${p.to.slug} from the switch`,
    stays: p.staysTest ? [`${p.from.slug}'s test Stripe account (${p.staysTest}): ${p.to.slug} has its own, so the app's preview uses that one (make its test products there again)`] : [],
    after: `${p.to.slug} takes these payments from the switch on; ${p.from.slug} can't use ${p.accounts.length > 1 ? "those accounts" : "that account"} any more (its keys for ${p.accounts.length > 1 ? "them" : "it"} stop)${live ? `, and ${p.as}'s live payment rules go along` : ""}.`,
    detail: `with payments (${modesText(p)})`
  };
}

type Switched = { ok: true } | { ok: false; error: string };

/** The account rows, the source's keys of those modes and the app's live
 *  rules: to the target (go), and exactly back (back). */
export function paymentsSwitch(env: Env, p: PaymentsMovePlan): { go: () => Promise<Switched>; back: () => Promise<Switched> } {
  const db = env.DB;
  let at = "";
  const live = p.accounts.some((x) => x.mode === "live");
  const statements = (from: Side, to: Side, fromApp: string, toApp: string, forward: boolean) => [
    ...p.accounts.flatMap((x) => [
      db.prepare("UPDATE stripe_account SET company_id = ?, updated_at = ? WHERE account_id = ? AND company_id = ? AND mode = ?").bind(to.id, new Date().toISOString(), x.accountId, from.id, x.mode),
      // The source can't act on it any more (its keys reach its own account only)
      forward
        ? db.prepare("UPDATE stripe_key SET revoked_at = ? WHERE company_id = ? AND mode = ? AND revoked_at IS NULL").bind(at, p.from.id, x.mode)
        : db.prepare("UPDATE stripe_key SET revoked_at = NULL WHERE company_id = ? AND mode = ? AND revoked_at = ?").bind(p.from.id, x.mode, at),
      db.prepare("UPDATE stripe_onboarding_reminder SET company_id = ? WHERE account_id = ?").bind(to.id, x.accountId)
    ]),
    ...(live
      ? ["stripe_app_rule", "stripe_app_refusal"].map((t) => db.prepare(`UPDATE OR IGNORE ${t} SET company_id = ?, app = ? WHERE company_id = ? AND app = ?`).bind(to.id, toApp, from.id, fromApp))
      : [])
  ];
  const landed = async (side: Side) => {
    for (const x of p.accounts) if ((await getAccount(db, side.id, x.mode))?.account_id !== x.accountId) return false;
    return true;
  };
  const fail = (e: unknown): Switched => ({ ok: false, error: String((e as Error)?.message || e).slice(0, 200) });
  const back = async (): Promise<Switched> => {
    try {
      await db.batch(statements(p.to, p.from, p.as, p.app, false));
      return (await landed(p.from)) ? { ok: true } : { ok: false, error: "the Stripe account isn't back in the old company" };
    } catch (e) {
      return fail(e);
    }
  };
  return {
    go: async () => {
      at = new Date().toISOString();
      try {
        await db.batch(statements(p.from, p.to, p.app, p.as, true));
      } catch (e) {
        // A live account made in the target meanwhile (two can't be one company's): nothing changed
        return { ok: false, error: `its payments couldn't switch (${String((e as Error)?.message || e).slice(0, 200)})` };
      }
      if (await landed(p.to)) return { ok: true };
      // Changed in the source meanwhile: what did change goes back
      await back();
      return { ok: false, error: `${p.from.slug}'s Stripe account changed during the move` };
    },
    back
  };
}

/** After the move: the account's history under the new company too (the
 *  dashboard's revenue, stripeEvents, the deliveries still due, the fee
 *  months and lost disputes). Idempotent: called again, it moves what is
 *  left. */
export async function movePaymentsHistory(env: Env, p: PaymentsMovePlan): Promise<void> {
  const db = env.DB;
  const f = p.from.id;
  const t = p.to.id;
  await db.batch(
    p.accounts.flatMap((x) => [
      db.prepare("UPDATE stripe_event SET company_id = ? WHERE company_id = ? AND mode = ? AND json_extract(payload, '$.account') = ?").bind(t, f, x.mode, x.accountId),
      db
        .prepare(
          `UPDATE stripe_delivery SET company_id = ?, app = CASE WHEN app = ? THEN ? ELSE app END
           WHERE company_id = ? AND event_id IN (SELECT id FROM stripe_event WHERE company_id = ? AND mode = ? AND json_extract(payload, '$.account') = ?)`
        )
        .bind(t, p.app, p.as, f, t, x.mode, x.accountId),
      db.prepare("UPDATE stripe_charge SET company_id = ? WHERE company_id = ? AND mode = ?").bind(t, f, x.mode),
      db.prepare("UPDATE OR IGNORE stripe_fee_month SET company_id = ? WHERE company_id = ? AND mode = ?").bind(t, f, x.mode),
      db.prepare("UPDATE OR IGNORE stripe_fee_rebate SET company_id = ? WHERE company_id = ? AND mode = ?").bind(t, f, x.mode),
      db.prepare("UPDATE stripe_dispute_lost SET company_id = ? WHERE company_id = ? AND mode = ?").bind(t, f, x.mode),
      db.prepare("UPDATE stripe_fee_return_problem SET company_id = ? WHERE company_id = ? AND mode = ?").bind(t, f, x.mode)
    ])
  );
}
