// A company's own Stripe accounts go along with an app to another company of
// the same owner (the move tool's withPayments, mcp-move.ts): for an app
// that is the only one using them, or the last one of a company being
// emptied. Nothing at Stripe changes but the account's openpolsia_company
// tag: no object is copied, nothing is charged or refunded; the connected
// account (test, live or both) belongs to the other company from the app's
// switch on. Products, prices, customers, subscriptions, payouts and open
// disputes stay in that account, so they go along as they are.
//
// At the switch, in one D1 batch (all or nothing): the account rows
// (stripe_account: Stripe's events for the account are routed by it, and
// keys reach the account through it; only while both companies are still
// the founder's), the source's keys of those modes revoked (so it can't act
// on the account any more), the onboarding reminder, and (live) the app's
// payment rules under its name there. Right after, the target makes the
// app's keys and signing secret (move-steps.ts stripeMoved), so Stripe's
// next event finds them. Undone exactly when the app's switch is undone,
// with the events that arrived meanwhile. After the move: the account's
// history (its events and their deliveries, its charges and lost disputes;
// not those made on the founder's own account) is listed under the new
// company; its checked fee months are checked again there; the source's
// company DO forgets its keys of those modes; Stripe's tag names the new
// company. Deliveries go by the account's company now (stripe-connect.ts
// createDeliveries), so an event stored just before the switch reaches the
// app where it is.
//
// Refused: the source has no account of its own; another app staying in
// the source asks for "stripe"; the target has its own live account or
// sells through the founder's own account (two Stripe accounts can't be
// merged); a live account in a client's name (it goes with a handover);
// the two companies have different fees; a builder's share runs on either
// company (builder-share.ts counts the fee per company) unless both have
// the same builder. A test account where the target has one stays behind
// (test objects are made again there). The owner check is the move's own.
import type { Env } from "../../platform/types";
import { getAccount, platformCall, type StripeMode } from "./stripe-connect";
import { isSharing } from "./stripe-sharing";
import { companyFeeBps, percentText } from "./fee";
import { moneyText } from "./money";
import { markFeeMonthDue } from "./fee-tiers";
import { shareWindow } from "./builder-share";

interface Side {
  id: string;
  slug: string;
}

export interface PaymentsMovePlan {
  from: Side;
  to: Side;
  /** The founder: both companies must still be theirs at the switch */
  owner: string;
  /** The app and its name there (its live payment rules go along) */
  app: string;
  as: string;
  /** The accounts that move */
  accounts: { mode: StripeMode; accountId: string }[];
  /** The source's test account, staying (the target has its own) */
  staysTest: string | null;
  /** What the founder should know (open disputes, links that stay, ...) */
  notes: string[];
}

const err = (error: string) => ({ error });

/** A dispute Stripe still waits on (an answer, or its review) */
const OPEN_DISPUTE = ["warning_needs_response", "warning_under_review", "needs_response", "under_review"];

/** The open disputes of a live account, in words ("an open dispute (€4.99)"),
 *  or null when none. Throws when Stripe can't be asked. */
export async function openDisputes(env: Env, account: string): Promise<string | null> {
  const list = await platformCall(env, "live", "GET", "/v1/disputes", { limit: 100 }, { account });
  const open = ((list?.data || []) as any[]).filter((d) => OPEN_DISPUTE.includes(d?.status));
  if (!open.length) return null;
  return `${open.length === 1 ? "an open dispute" : `${open.length} open disputes`} (${open.map((x) => moneyText(Number(x.amount) || 0, String(x.currency || "eur"))).join(", ")})`;
}

/** Why a builder's share stops the move, or null (builder-share.ts: 50% of
 *  the fee on a company's payments for 12 months from its handover). */
async function builderBlock(db: D1Database, from: Side, to: Side, now = Date.now()): Promise<string | null> {
  const rows = ((await db.prepare("SELECT company_id, builder_user_id, handed_over_at FROM company_builder WHERE company_id IN (?, ?)").bind(from.id, to.id).all<{ company_id: string; builder_user_id: string; handed_over_at: string }>().catch(() => null))?.results ?? []) as {
    company_id: string;
    builder_user_id: string;
    handed_over_at: string;
  }[];
  const a = rows.find((r) => r.company_id === from.id);
  const b = rows.find((r) => r.company_id === to.id);
  if (a && b && a.builder_user_id === b.builder_user_id) return null;
  for (const [r, side] of [[a, from], [b, to]] as const) {
    const w = r ? shareWindow(r.handed_over_at) : null;
    if (w && now < w[1]) {
      return `${side.slug} was built by someone else and handed over: they get a share of the fee on its payments until ${new Date(w[1]).toISOString().slice(0, 10)}, and moving the payments would change what they get. Write to support to move them.`;
    }
  }
  return null;
}

/** What withPayments would move, or why it can't. staying: the other apps
 *  of the source that ask for "stripe" (they stay); linksStaying: other
 *  apps of the source that link to Stripe's payment pages; uses: the app
 *  asks for "stripe" or links to those pages. */
export async function planPaymentsMove(
  env: Env,
  o: { from: Side; to: Side; owner: string; app: string; as: string; staying: string[]; linksStaying: string[]; uses: boolean }
): Promise<PaymentsMovePlan | { error: string }> {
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
    const built = await builderBlock(db, from, to);
    if (built) return err(built);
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
  const notes: string[] = [];
  // Open disputes go along (the account is the same): said, not refused
  if (srcLive) {
    try {
      const open = await openDisputes(env, srcLive.account_id);
      if (open) notes.push(`${from.slug}'s live Stripe account has ${open}: it goes along, and answering it is ${to.slug}'s from the switch (stripeRead /v1/disputes there).`);
    } catch (e) {
      notes.push(`Stripe couldn't be asked for open disputes (${String((e as Error)?.message || e).slice(0, 120)}): any go along with the account.`);
    }
  }
  if (!o.uses) notes.push(`${o.app} doesn't ask for "stripe" nor link to Stripe's payment pages: the account goes along anyway.`);
  if (o.linksStaying.length) {
    notes.push(
      `${o.linksStaying.join(", ")} in ${from.slug} link${o.linksStaying.length === 1 ? "s" : ""} to payment pages on this account and stay${o.linksStaying.length === 1 ? "s" : ""}: the links keep selling, but the payments are ${to.slug}'s from the switch (move ${o.linksStaying.length === 1 ? "it" : "them"} too).`
    );
  }
  notes.push(`At Stripe the account keeps its business name and website, and payment links their after-payment addresses: change them if they name ${from.slug} (setupPayments branding, stripeWrite in ${to.slug}).`);
  return { from: { id: from.id, slug: from.slug }, to: { id: to.id, slug: to.slug }, owner: o.owner, app: o.app, as: o.as, accounts, staysTest: srcTest && dstTest ? srcTest.account_id : null, notes };
}

const modesText = (p: PaymentsMovePlan) => p.accounts.map((x) => `${x.mode} ${x.accountId}`).join(", ");

/** The dry run's words: what moves, what stays, what is different after. */
export function paymentsMoveText(p: PaymentsMovePlan): { moves: string; stays: string[]; after: string[]; detail: string } {
  const live = p.accounts.some((x) => x.mode === "live");
  const many = p.accounts.length > 1;
  return {
    moves: `its payments: ${p.from.slug}'s Stripe account${many ? "s" : ""} (${modesText(p)}) as ${many ? "they are" : "it is"}: products, prices, customers, subscriptions and payouts stay in ${many ? "them" : "it"} (nothing is copied, charged or refunded); its events and revenue go along, and Stripe's events for ${many ? "them" : "it"} reach ${p.to.slug} from the switch`,
    stays: p.staysTest ? [`${p.from.slug}'s test Stripe account (${p.staysTest}): ${p.to.slug} has its own, so the app's preview uses that one (make its test products there again)`] : [],
    after: [
      `${p.to.slug} takes these payments from the switch on; ${p.from.slug} can't use ${many ? "those accounts" : "that account"} any more (its keys for ${many ? "them" : "it"} stop)${live ? `, and ${p.as}'s live payment rules go along` : ""}.`,
      ...p.notes
    ],
    detail: `with payments (${modesText(p)})`
  };
}

type Switched = { ok: true } | { ok: false; error: string };
const msg = (e: unknown) => String((e as Error)?.message || e).slice(0, 200);
const ofAccount = "mode = ? AND json_extract(payload, '$.account') = ?";

/** The account rows, the source's keys of those modes and the app's live
 *  rules: to the target (go), and exactly back (back), with the events
 *  that came meanwhile. */
export function paymentsSwitch(env: Env, p: PaymentsMovePlan): { go: () => Promise<Switched>; back: () => Promise<Switched> } {
  const db = env.DB;
  let at = "";
  const live = p.accounts.some((x) => x.mode === "live");
  // (The tables by name: a variable there reads as a domain's owner to host-near-test.ts)
  const rules = (from: Side, to: Side, fromApp: string, toApp: string) =>
    live
      ? [
          db.prepare("UPDATE OR IGNORE stripe_app_rule SET company_id = ?, app = ? WHERE company_id = ? AND app = ?").bind(to.id, toApp, from.id, fromApp),
          db.prepare("UPDATE OR IGNORE stripe_app_refusal SET company_id = ?, app = ? WHERE company_id = ? AND app = ?").bind(to.id, toApp, from.id, fromApp)
        ]
      : [];
  const forward = () => [
    ...p.accounts.flatMap((x) => [
      // Only while both companies are still the founder's (a handover meanwhile: nothing switches)
      db
        .prepare(
          `UPDATE stripe_account SET company_id = ?1, updated_at = ?2 WHERE account_id = ?3 AND company_id = ?4 AND mode = ?5
             AND (SELECT user_id FROM "company" WHERE id = ?1) = ?6 AND (SELECT user_id FROM "company" WHERE id = ?4) = ?6`
        )
        .bind(p.to.id, at, x.accountId, p.from.id, x.mode, p.owner),
      // The source can't act on it any more (its keys reach its own account only)
      db.prepare("UPDATE stripe_key SET revoked_at = ? WHERE company_id = ? AND mode = ? AND revoked_at IS NULL").bind(at, p.from.id, x.mode),
      db.prepare("UPDATE stripe_onboarding_reminder SET company_id = ? WHERE account_id = ?").bind(p.to.id, x.accountId)
    ]),
    ...rules(p.from, p.to, p.app, p.as)
  ];
  const backward = () => [
    ...p.accounts.flatMap((x) => [
      db.prepare("UPDATE stripe_account SET company_id = ?, updated_at = ? WHERE account_id = ? AND company_id = ? AND mode = ?").bind(p.from.id, new Date().toISOString(), x.accountId, p.to.id, x.mode),
      db.prepare("UPDATE stripe_key SET revoked_at = NULL WHERE company_id = ? AND mode = ? AND revoked_at = ?").bind(p.from.id, x.mode, at),
      db.prepare("UPDATE stripe_onboarding_reminder SET company_id = ? WHERE account_id = ?").bind(p.from.id, x.accountId),
      // Its events that came meanwhile, and their deliveries (to the app there, now back here)
      db.prepare(`UPDATE stripe_event SET company_id = ? WHERE company_id = ? AND ${ofAccount} AND received_at >= ?`).bind(p.from.id, p.to.id, x.mode, x.accountId, at),
      db
        .prepare(
          `UPDATE stripe_delivery SET company_id = ?, app = CASE WHEN app = ? THEN ? ELSE app END
           WHERE company_id = ? AND event_id IN (SELECT id FROM stripe_event WHERE company_id = ? AND ${ofAccount} AND received_at >= ?)`
        )
        .bind(p.from.id, p.as, p.app, p.to.id, p.from.id, x.mode, x.accountId, at)
    ]),
    ...rules(p.to, p.from, p.as, p.app)
  ];
  const landed = async (side: Side) => {
    for (const x of p.accounts) if ((await getAccount(db, side.id, x.mode))?.account_id !== x.accountId) return false;
    return true;
  };
  const back = async (): Promise<Switched> => {
    try {
      await db.batch(backward());
      return (await landed(p.from)) ? { ok: true } : { ok: false, error: "the Stripe account isn't back in the old company" };
    } catch (e) {
      return { ok: false, error: msg(e) };
    }
  };
  return {
    go: async () => {
      at = new Date().toISOString();
      try {
        await db.batch(forward());
      } catch (e) {
        // An account made in the target meanwhile: two can't be one company's (nothing changed)
        if (/UNIQUE|constraint/i.test(msg(e))) return { ok: false, error: `${p.to.slug} got a Stripe account of its own during the move, and two can't be merged` };
        return { ok: false, error: `its payments couldn't switch (${msg(e)})` };
      }
      if (await landed(p.to)) return { ok: true };
      // Changed meanwhile (the account, or whose the companies are): what did change goes back
      await back();
      return { ok: false, error: `${p.from.slug}'s Stripe account, or whose the companies are, changed during the move` };
    },
    back
  };
}

/** After the move: the account's history under the new company too (the
 *  dashboard's revenue, stripeEvents, the deliveries still due; payments
 *  on the founder's own account stay), events since the move began that
 *  no app got sent again (by the cron, to the account's company), its
 *  checked fee months checked again there, and the source free to set up
 *  a new account later. Idempotent: called again, it moves what is left. */
export async function movePaymentsHistory(env: Env, p: PaymentsMovePlan, since: string): Promise<void> {
  const db = env.DB;
  const f = p.from.id;
  const t = p.to.id;
  const notShared = "charge_id NOT IN (SELECT charge_id FROM stripe_shared_charge)";
  await db.batch(
    p.accounts.flatMap((x) => [
      db.prepare(`UPDATE stripe_event SET company_id = ? WHERE company_id = ? AND ${ofAccount}`).bind(t, f, x.mode, x.accountId),
      db
        .prepare(`UPDATE stripe_event SET fanned_out = 0 WHERE company_id = ? AND ${ofAccount} AND received_at >= ? AND NOT EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.event_id = stripe_event.id)`)
        .bind(t, x.mode, x.accountId, since),
      db
        .prepare(
          `UPDATE stripe_delivery SET company_id = ?, app = CASE WHEN app = ? THEN ? ELSE app END
           WHERE company_id = ? AND event_id IN (SELECT id FROM stripe_event WHERE company_id = ? AND ${ofAccount})`
        )
        .bind(t, p.app, p.as, f, t, x.mode, x.accountId),
      db.prepare(`UPDATE stripe_charge SET company_id = ? WHERE company_id = ? AND mode = ? AND ${notShared}`).bind(t, f, x.mode),
      db.prepare(`UPDATE stripe_dispute_lost SET company_id = ? WHERE company_id = ? AND mode = ? AND ${notShared}`).bind(t, f, x.mode),
      db.prepare(`UPDATE stripe_fee_return_problem SET company_id = ? WHERE company_id = ? AND mode = ? AND ${notShared}`).bind(t, f, x.mode),
      db.prepare("DELETE FROM stripe_account_attempt WHERE company_id = ? AND mode = ?").bind(f, x.mode)
    ])
  );
  // The monthly fee check: the months checked for the source, again for the
  // target (it reads the account's payments from Stripe; what went back
  // already counts, so nothing is refunded twice)
  for (const x of p.accounts) {
    const months = ((await db.prepare("SELECT DISTINCT month FROM stripe_fee_month WHERE company_id = ? AND mode = ?").bind(f, x.mode).all<{ month: string }>()).results ?? []) as { month: string }[];
    for (const m of months) await markFeeMonthDue(db, t, x.mode, m.month);
  }
}

/** Stripe's tag on each moved account names the new company, so the source
 *  never finds it as its own again (stripe-connect.ts findAccountAtStripe).
 *  Returns the accounts it couldn't tag. */
export async function retagAccounts(env: Env, p: PaymentsMovePlan): Promise<string[]> {
  const failed: string[] = [];
  for (const x of p.accounts) {
    await platformCall(env, x.mode, "POST", `/v1/accounts/${x.accountId}`, { metadata: { openpolsia_company: p.to.id } }).catch((e) => {
      console.error("stripe move: account not tagged", x.accountId, msg(e));
      failed.push(x.accountId);
    });
  }
  return failed;
}
