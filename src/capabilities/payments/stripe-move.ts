// A company's own Stripe accounts go along with an app to another company of
// the same owner (the move tool's withPayments, mcp-move.ts): for an app
// that is the only one using them, or the last one of a company being
// emptied; or with every app that uses them, together (kind "payments":
// app-move-job.ts groups, so the account never works for half of them).
// Nothing at Stripe changes but the account's openpolsia_company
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
// with the events that arrived meanwhile: those the copy there got are sent
// again to the app here (that copy goes, and what it did with them too).
// Each statement holds only where the account is, so undoing a switch that
// never happened, or twice, changes nothing. After the move: the account's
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
import { addRevenue, getAccount, hadFailedRefund, platformCall, type StripeMode } from "./stripe-connect";
import { isSharing } from "./stripe-sharing";
import { companyFeeBps, percentText } from "./fee";
import { moneyText } from "./money";
import { markFeeMonthDue } from "./fee-tiers";
import { shareWindow } from "./builder-share";
import { late } from "../../late";
import { mayMoveSql } from "../../platform/company-lock";

interface Side {
  id: string;
  slug: string;
}

export interface PaymentsMovePlan {
  from: Side;
  to: Side;
  /** The founder: both companies must still be theirs at the switch */
  owner: string;
  /** The apps that go along, each with its name there (their live payment rules too) */
  apps: { app: string; as: string }[];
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

/** Unused prepaid credit or unsettled orders of its apps' callers, in words */
async function openCredit(env: Env, companyId: string): Promise<string | null> {
  if (!env.APP_OPEN) return null;
  try {
    const l = await late();
    const left = (await l.openCreditLeft(env, companyId))?.text ?? (await l.openOrdersLeft(env, companyId));
    return left?.replace(/^Not deleted: /, "") ?? null;
  } catch (e) {
    return `their callers' prepaid credit couldn't be checked (${String((e as Error)?.message || e).slice(0, 120)}); try again in a minute.`;
  }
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

/** What withPayments would move, or why it can't. staying: the apps
 *  of the source that ask for "stripe" and stay; linksStaying: those that
 *  link to Stripe's payment pages and stay; uses: an app that goes asks for
 *  "stripe" or links to those pages. */
export async function planPaymentsMove(
  env: Env,
  o: { from: Side; to: Side; owner: string; apps: { app: string; as: string }[]; staying: string[]; linksStaying: string[]; uses: boolean }
): Promise<PaymentsMovePlan | { error: string }> {
  const db = env.DB;
  const { from, to } = o;
  const [srcTest, srcLive, dstTest, dstLive] = await Promise.all([getAccount(db, from.id, "test"), getAccount(db, from.id, "live"), getAccount(db, to.id, "test"), getAccount(db, to.id, "live")]);
  if (!srcTest && !srcLive) {
    const shared = await isSharing(db, from.id);
    return err(
      `${from.slug} has no Stripe account of its own, so there are no payments to move${shared ? " (its live payments are on the founder's own Stripe account, which serves every company only they are in)" : ""}: move it without withPayments.`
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
      return err(`${to.slug} sells through the founder's own Stripe account, and two Stripe accounts can't be merged. Move without withPayments (the app then uses ${to.slug}'s payments).`);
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
  // Prepaid credit callers hold with its apps (Open Access) is kept by
  // company: it would neither be spendable nor refundable there
  const credit = await openCredit(env, from.id);
  if (credit) return err(`${from.slug}'s payments can't move while its apps owe their callers: ${credit}`);
  const notes: string[] = [];
  // Who can use it from then on
  if (srcLive) {
    const n = Number((await db.prepare("SELECT COUNT(*) AS n FROM company_member WHERE company_id = ? AND role = 'admin'").bind(to.id).first<{ n: number }>())?.n) || 0;
    if (n) notes.push(`${to.slug} has ${n} admin${n === 1 ? "" : "s"} besides the founder: they work with this live account from the switch (its payments, customers and refunds, by ${to.slug}'s rules).`);
  }
  // Open disputes go along (the account is the same): said, not refused
  if (srcLive) {
    try {
      const open = await openDisputes(env, srcLive.account_id);
      if (open) notes.push(`${from.slug}'s live Stripe account has ${open}: it goes along, and answering it is ${to.slug}'s from the switch (stripeRead /v1/disputes there).`);
    } catch (e) {
      notes.push(`Stripe couldn't be asked for open disputes (${String((e as Error)?.message || e).slice(0, 120)}): any go along with the account.`);
    }
  }
  if (!o.uses) notes.push(`${o.apps.map((x) => x.app).join(", ")} doesn't ask for "stripe" nor link to Stripe's payment pages: the account goes along anyway.`);
  if (o.linksStaying.length) {
    notes.push(
      `${o.linksStaying.join(", ")} in ${from.slug} link${o.linksStaying.length === 1 ? "s" : ""} to payment pages on this account and stay${o.linksStaying.length === 1 ? "s" : ""}: the links keep selling, but the payments are ${to.slug}'s from the switch (move ${o.linksStaying.length === 1 ? "it" : "them"} too).`
    );
  }
  notes.push(`At Stripe the account keeps its business name and website, and payment links their after-payment addresses: change them if they name ${from.slug} (setupPayments branding, stripeWrite in ${to.slug}).`);
  return { from: { id: from.id, slug: from.slug }, to: { id: to.id, slug: to.slug }, owner: o.owner, apps: o.apps, accounts, staysTest: srcTest && dstTest ? srcTest.account_id : null, notes };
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
      `${p.to.slug} takes these payments from the switch on; ${p.from.slug} can't use ${many ? "those accounts" : "that account"} any more (its keys for ${many ? "them" : "it"} stop)${live ? `, and ${p.apps.map((x) => x.as).join(", ")}'s live payment rules go along` : ""}.`,
      ...p.notes
    ],
    detail: `with payments (${modesText(p)})`
  };
}

/** stuck: it may have switched and couldn't be put back (or read): the app
 *  there must stay until it is */
type Switched = { ok: true } | { ok: false; error: string; stuck?: true };
type Undone = { ok: true } | { ok: false; error: string; unknown?: true };
const msg = (e: unknown) => String((e as Error)?.message || e).slice(0, 200);
const ofAccount = "mode = ? AND json_extract(payload, '$.account') = ?";
const NOT_SHARED = "charge_id NOT IN (SELECT charge_id FROM stripe_shared_charge)";
/** SQL (binds both companies): no app got this event. The first by the index
 *  on event_id (automatic ones only); the rest among the two companies' own */
const NO_APP_GOT = `NOT EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.event_id = stripe_event.id AND d.manual = 0)
  AND NOT EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.company_id IN (?, ?) AND d.event_id = stripe_event.id)`;
/** Whether any of its accounts is at the target now. Throws when it can't be read. */
export async function paymentsThere(db: D1Database, p: PaymentsMovePlan): Promise<boolean> {
  for (const x of p.accounts) if ((await getAccount(db, p.to.id, x.mode))?.account_id === x.accountId) return true;
  return false;
}
/** Whether all of them are at that company. Throws when it can't be read. */
export async function paymentsAllAt(db: D1Database, p: PaymentsMovePlan, side: { id: string }): Promise<boolean> {
  for (const x of p.accounts) if ((await getAccount(db, side.id, x.mode))?.account_id !== x.accountId) return false;
  return true;
}
/** SQL: a delivery's app under its other name (from -> to), and its values */
function appNames(pairs: { was: string; now: string }[]): { sql: string; args: string[] } {
  const named = pairs.filter((x) => x.was !== x.now);
  return named.length ? { sql: `CASE app ${named.map(() => "WHEN ? THEN ?").join(" ")} ELSE app END`, args: named.flatMap((x) => [x.was, x.now]) } : { sql: "app", args: [] };
}

/** The account rows, the source's keys of those modes and the apps' live
 *  rules: to the target (go), and exactly back (back), with the events
 *  that came meanwhile. at: when it switches (a background move records it
 *  first, so a step cut off after it can put it back). go(true): what
 *  didn't switch is left to the caller to put back (the job: settle).
 *  back is accountBack, then eventsBack: apart for a caller that may still
 *  send the account there again (then no event is handled twice). */
export function paymentsSwitch(env: Env, p: PaymentsMovePlan, at = new Date().toISOString()): { go: (keep?: boolean) => Promise<Switched>; back: () => Promise<Undone>; accountBack: () => Promise<Undone>; eventsBack: () => Promise<Undone> } {
  const db = env.DB;
  /** Only while the account is there (each statement of a switch holds with the others, or none) */
  const holds = "EXISTS (SELECT 1 FROM stripe_account WHERE account_id = ? AND company_id = ?)";
  const liveId = p.accounts.find((x) => x.mode === "live")?.accountId;
  // (The tables by name: a variable there reads as a domain's owner to host-near-test.ts)
  const rules = (from: Side, to: Side, holder: Side, pairs: { was: string; now: string }[]) =>
    liveId
      ? pairs.flatMap((x) => [
          db.prepare(`UPDATE OR IGNORE stripe_app_rule SET company_id = ?, app = ? WHERE company_id = ? AND app = ? AND ${holds}`).bind(to.id, x.now, from.id, x.was, liveId, holder.id),
          db.prepare(`UPDATE OR IGNORE stripe_app_refusal SET company_id = ?, app = ? WHERE company_id = ? AND app = ? AND ${holds}`).bind(to.id, x.now, from.id, x.was, liveId, holder.id)
        ])
      : [];
  const there = p.apps.map((x) => ({ was: x.app, now: x.as }));
  const here = p.apps.map((x) => ({ was: x.as, now: x.app }));
  const forward = () => [
    ...p.accounts.flatMap((x) => [
      // Only while both companies are still the founder's (a handover
      // meanwhile: nothing switches), and the new one isn't being deleted
      db
        .prepare(
          `UPDATE stripe_account SET company_id = ?1, updated_at = ?2 WHERE account_id = ?3 AND company_id = ?4 AND mode = ?5
             AND (SELECT user_id FROM "company" WHERE id = ?1) = ?6 AND ${mayMoveSql("?4", "?1")}`
        )
        .bind(p.to.id, at, x.accountId, p.from.id, x.mode, p.owner),
      // The source can't act on it any more (its keys reach its own account only)
      db.prepare(`UPDATE stripe_key SET revoked_at = ? WHERE company_id = ? AND mode = ? AND revoked_at IS NULL AND ${holds}`).bind(at, p.from.id, x.mode, x.accountId, p.to.id),
      db.prepare(`UPDATE stripe_onboarding_reminder SET company_id = ? WHERE account_id = ? AND ${holds}`).bind(p.to.id, x.accountId, x.accountId, p.to.id)
    ]),
    ...rules(p.from, p.to, p.to, there)
  ];
  const backward = () => {
    const now = new Date().toISOString();
    return [
      // Each account first, only to the founder it was taken from (the old
      // company handed over meanwhile: it stays at the founder's); the rest
      // only once it is back
      ...p.accounts.map((x) =>
        db.prepare(`UPDATE stripe_account SET company_id = ?1, updated_at = ?2 WHERE account_id = ?3 AND company_id = ?4 AND mode = ?5 AND (SELECT user_id FROM "company" WHERE id = ?1) = ?6`).bind(p.from.id, now, x.accountId, p.to.id, x.mode, p.owner)
      ),
      ...rules(p.to, p.from, p.from, here),
      ...p.accounts.flatMap((x) => [
        db.prepare(`UPDATE stripe_key SET revoked_at = NULL WHERE company_id = ? AND mode = ? AND revoked_at = ? AND ${holds}`).bind(p.from.id, x.mode, at, x.accountId, p.from.id),
        db.prepare(`UPDATE stripe_onboarding_reminder SET company_id = ? WHERE account_id = ? AND ${holds}`).bind(p.from.id, x.accountId, x.accountId, p.from.id)
      ])
    ];
  };
  const eventsBackward = () => {
    const app = appNames(here);
    const now = new Date().toISOString();
    const events = `event_id IN (SELECT id FROM stripe_event WHERE company_id IN (?, ?) AND ${ofAccount})`;
    return [
      ...p.accounts.flatMap((x) => {
        const mine = [p.from.id, p.to.id, x.mode, x.accountId];
        const home = [x.accountId, p.from.id];
        return [
          // Its events that came meanwhile, and their deliveries: to the app
          // here, each once more (the copy there that got them goes). Those
          // for the target's own apps go: the account was never theirs
          db.prepare(`DELETE FROM stripe_delivery WHERE company_id = ? AND manual = 0 AND app NOT IN (SELECT value FROM json_each(?)) AND ${events} AND ${holds}`).bind(p.to.id, JSON.stringify(p.apps.map((a) => a.as)), ...mine, ...home),
          // (one the app here has under its own name already)
          ...here
            .filter((a) => a.was !== a.now)
            .map((a) =>
              db
                .prepare(`DELETE FROM stripe_delivery WHERE company_id = ? AND app = ? AND manual = 0 AND ${events} AND ${holds} AND EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.event_id = stripe_delivery.event_id AND d.env = stripe_delivery.env AND d.manual = 0 AND d.app = ?)`)
                .bind(p.to.id, a.was, ...mine, ...home, a.now)
            ),
          db
            .prepare(
              `UPDATE stripe_delivery SET company_id = ?, app = ${app.sql}, status = CASE WHEN manual = 0 THEN 'pending' ELSE status END, attempts = CASE WHEN manual = 0 THEN 0 ELSE attempts END,
                 next_at = CASE WHEN manual = 0 THEN ? ELSE next_at END, updated_at = ?
               WHERE company_id = ? AND ${events} AND ${holds}`
            )
            .bind(p.from.id, ...app.args, now, now, p.to.id, ...mine, ...home),
          // (one no app there got: the apps here are asked again, by the cron)
          db.prepare(`UPDATE stripe_event SET fanned_out = 0 WHERE company_id = ? AND ${ofAccount} AND ${holds} AND ${NO_APP_GOT}`).bind(p.to.id, x.mode, x.accountId, ...home, p.from.id, p.to.id),
          db.prepare(`UPDATE stripe_event SET company_id = ? WHERE company_id = ? AND ${ofAccount} AND ${holds}`).bind(p.from.id, p.to.id, x.mode, x.accountId, ...home),
          db.prepare(`UPDATE stripe_charge SET company_id = ? WHERE company_id = ? AND mode = ? AND updated_at >= ? AND ${NOT_SHARED} AND ${holds}`).bind(p.from.id, p.to.id, x.mode, at, ...home),
          db.prepare(`UPDATE stripe_dispute_lost SET company_id = ? WHERE company_id = ? AND mode = ? AND lost_at >= ? AND ${NOT_SHARED} AND ${holds}`).bind(p.from.id, p.to.id, x.mode, at, ...home)
        ];
      })
    ];
  };
  // By where the account is, never by an answer that may be lost.
  // unknown: it couldn't be read, so either company may have it
  const accountBack = async (): Promise<Undone> => {
    let failed = "";
    await db.batch(backward()).catch((e: unknown) => (failed = /UNIQUE/i.test(msg(e)) ? `${p.from.slug} got a Stripe account of its own meanwhile, and two can't be merged` : msg(e)));
    try {
      if (await paymentsThere(db, p)) return { ok: false, error: failed || "the Stripe account isn't back in the old company" };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: failed || msg(e), unknown: true };
    }
  };
  const eventsBack = async (): Promise<Undone> => {
    try {
      await db.batch(eventsBackward()).catch(async (e) => {
        // (its answer may be lost: by whether any of them is still there)
        for (const x of p.accounts) if (await db.prepare(`SELECT 1 AS x FROM stripe_event WHERE company_id = ? AND ${ofAccount} LIMIT 1`).bind(p.to.id, x.mode, x.accountId).first()) throw e;
      });
      await revenueAgain(env, p, p.from, at).catch((e) => console.error("stripe move: a refund meanwhile not counted", msg(e)));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `the Stripe events that came meanwhile: ${msg(e)}` };
    }
  };
  const back = async (): Promise<Undone> => {
    const r = await accountBack();
    return r.ok ? await eventsBack() : r;
  };
  return {
    go: async (keep) => {
      let failed = "";
      try {
        await db.batch(forward());
      } catch (e) {
        failed = msg(e);
      }
      if (await paymentsAllAt(db, p, p.to).catch(() => false)) return { ok: true };
      // Not switched, or not known: what did change goes back (nothing, when nothing did)
      const undone = keep ? { ok: true } : await back();
      const error = /UNIQUE|constraint/i.test(failed)
        ? // An account made in the target meanwhile: two can't be one company's (nothing changed)
          `${p.to.slug} got a Stripe account of its own during the move, and two can't be merged`
        : failed
          ? `its payments couldn't switch (${failed})`
          : `${p.from.slug}'s Stripe account, or whose the companies are, changed during the move`;
      return { ok: false, error, ...(undone.ok ? {} : { stuck: true as const }) };
    },
    back,
    accountBack,
    eventsBack
  };
}

/** A charge's event counted again: as its webhook. A refund
 *  of it failed: by what Stripe says now, never the event's own amount (not
 *  counted when Stripe doesn't say) */
async function revenueOf(env: Env, companyId: string, mode: StripeMode, account: string, event: any): Promise<void> {
  let o = event?.data?.object;
  if (o?.object === "charge" && typeof o.id === "string" && (await hadFailedRefund(env.DB, companyId, mode, o.id))) {
    const ch = await platformCall(env, mode, "GET", `/v1/charges/${o.id}`, undefined, { account });
    if (ch?.id !== o.id || !Number.isInteger(ch.amount_refunded)) throw new Error("Stripe didn't say what was refunded");
    o = { ...o, amount_refunded: ch.amount_refunded };
  }
  await addRevenue(env.DB, companyId, mode, { ...event, data: { ...event?.data, object: o } });
}

/** A refund or lost dispute that came while its payment's row was the other
 *  company's (addRevenue only takes its own company's): once more, for the
 *  company that has both now. As the webhook does it, also for a refund
 *  that failed since. since: from when its events count. Only payments whose
 *  row is behind (a step's calls are limited), and only what the dashboard
 *  counts: an error never holds a move up. */
async function revenueAgain(env: Env, p: PaymentsMovePlan, side: Side, since: string): Promise<void> {
  const of = (field: string) => `COALESCE(json_extract(e.payload, '$.data.object.${field}'), 0)`;
  for (const x of p.accounts) {
    const { results } = await env.DB
      .prepare(
        `SELECT e.id, e.payload FROM stripe_event e
         JOIN stripe_charge c ON c.charge_id = COALESCE(json_extract(e.payload, '$.data.object.charge'), json_extract(e.payload, '$.data.object.id')) AND c.company_id = e.company_id
         WHERE e.company_id = ? AND e.mode = ? AND json_extract(e.payload, '$.account') = ? AND e.received_at >= ?
           AND ((e.type IN ('charge.captured', 'charge.refunded') AND (c.refunded < ${of("amount_refunded")} OR c.captured < ${of("amount_captured")}))
             OR (e.type = 'charge.dispute.closed' AND json_extract(e.payload, '$.data.object.status') = 'lost' AND c.disputed_lost < ${of("amount")}))
         ORDER BY e.received_at DESC LIMIT 101`
      )
      .bind(side.id, x.mode, x.accountId, since)
      .all<{ id: string; payload: string }>();
    if ((results ?? []).length > 100) console.error("stripe move: more than 100 payments to count again, the oldest are left out", side.id, x.mode);
    for (const e of (results ?? []).slice(0, 100)) await revenueOf(env, side.id, x.mode, x.accountId, JSON.parse(e.payload)).catch((err) => console.error("stripe move: a payment not counted again", e.id, msg(err)));
  }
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
  const app = appNames(p.apps.map((x) => ({ was: x.app, now: x.as })));
  await db.batch(
    p.accounts.flatMap((x) => [
      db.prepare(`UPDATE stripe_event SET company_id = ? WHERE company_id = ? AND ${ofAccount}`).bind(t, f, x.mode, x.accountId),
      db
        .prepare(`UPDATE stripe_event SET fanned_out = 0 WHERE company_id = ? AND ${ofAccount} AND received_at >= ? AND ${NO_APP_GOT}`)
        .bind(t, x.mode, x.accountId, since, f, t),
      // Renamed: two rows can't be one event's for one app. The old
      // company's own app of that name (gone, or without payments) loses its
      // row; the moved app's two become one, delivered when either was
      ...p.apps
        .filter((a) => a.app !== a.as)
        .flatMap((a) => {
          const events = `manual = 0 AND event_id IN (SELECT id FROM stripe_event WHERE company_id = ? AND ${ofAccount})`;
          const twin = "EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.event_id = stripe_delivery.event_id AND d.env = stripe_delivery.env AND d.manual = 0 AND d.company_id = ? AND d.app = ?";
          const of = [t, x.mode, x.accountId];
          return [
            db.prepare(`DELETE FROM stripe_delivery WHERE company_id = ? AND app = ? AND ${events} AND ${twin})`).bind(f, a.as, ...of, f, a.app),
            db.prepare(`UPDATE stripe_delivery SET status = 'delivered', next_at = NULL WHERE company_id = ? AND app = ? AND ${events} AND ${twin} AND d.status = 'delivered')`).bind(t, a.as, ...of, f, a.app),
            db.prepare(`DELETE FROM stripe_delivery WHERE company_id = ? AND app = ? AND ${events} AND ${twin})`).bind(f, a.app, ...of, t, a.as)
          ];
        }),
      db
        .prepare(
          `UPDATE stripe_delivery SET company_id = ?, app = ${app.sql}
           WHERE company_id = ? AND event_id IN (SELECT id FROM stripe_event WHERE company_id = ? AND ${ofAccount})`
        )
        .bind(t, ...app.args, f, t, x.mode, x.accountId),
      db.prepare(`UPDATE stripe_charge SET company_id = ? WHERE company_id = ? AND mode = ? AND ${NOT_SHARED}`).bind(t, f, x.mode),
      db.prepare(`UPDATE stripe_dispute_lost SET company_id = ? WHERE company_id = ? AND mode = ? AND ${NOT_SHARED}`).bind(t, f, x.mode),
      db.prepare(`UPDATE stripe_fee_return_problem SET company_id = ? WHERE company_id = ? AND mode = ? AND ${NOT_SHARED}`).bind(t, f, x.mode),
      db.prepare("DELETE FROM stripe_account_attempt WHERE company_id = ? AND mode = ?").bind(f, x.mode)
    ])
  );
  await revenueAgain(env, p, p.to, since).catch((e) => console.error("stripe move: payments not counted again", msg(e)));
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
