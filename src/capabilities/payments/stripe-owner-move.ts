// The move off the founder's own Stripe account (stripe-owner.ts), run by
// the 15-minute cron (worker.ts): old links that should be off, and a
// company whose own account Stripe verified. Apart from stripe-owner.ts so
// that it loads only with the crons, not on every server (check:app-part).
import { reserveDailyCap } from "../../platform/caps";
import type { Env } from "../../platform/types";
import { sendPlatformEmail } from "../email/mail";
import { getAccount, platformCall, StripeApiError } from "./stripe-connect";
import { REF, endIdleSharing, euros, findLink, salesAtStripe, sharedLinks, sharedRead, switchOff, tagIn, type SharedLinkRow } from "./stripe-owner";
import { soldFor } from "./stripe-sharing";

const formOf = (s: string): Record<string, string> => Object.fromEntries(new URLSearchParams(s));

/** The 15-minute cron: old links that should be off and aren't (Stripe
 *  didn't answer; one whose making was cut off; a deleted company's). */
export async function settleSharedLinks(env: Env, now = Date.now()): Promise<void> {
  const rows = await sharedRead(
    async () =>
      (
        await env.DB.prepare(
          `SELECT l.*, 0 AS sold FROM stripe_shared_link l
           WHERE (l.state = 'closing' AND l.link_id IS NOT NULL) OR (l.state IN ('making', 'closing') AND l.created_at < ?) OR (l.state != 'off' AND NOT EXISTS (SELECT 1 FROM "company" c WHERE c.id = l.company_id)) LIMIT 25`
        )
          .bind(new Date(now - 10 * 60_000).toISOString())
          .all<SharedLinkRow>()
      ).results || [],
    [] as SharedLinkRow[]
  );
  for (const l of rows) await switchOff(env, l, now);
}

/** The company's own account is verified: its keys reach it already
 *  (sharedRoute). Its old links are made again there and the old ones off,
 *  sharing ends, and the founder hears what stays on their account. What
 *  Stripe doesn't answer is tried again; what it refuses stays on as it
 *  was, and the founder hears once. */
async function giveOwnAccount(env: Env, companyId: string, now: number): Promise<void> {
  const db = env.DB;
  const own = await getAccount(db, companyId, "live");
  if (!own?.charges_enabled || own.created_for_email || own.onboarding_for_email || own.onboarded_by_email) return;
  for (const l of await sharedLinks(db, companyId)) {
    if (l.state !== "on") continue;
    if (!l.moved_to) {
      // Switched off at Stripe since (by the company's own key): not made again
      const at = l.link_id ? await platformCall(env, "live", "GET", `/v1/payment_links/${l.link_id}`, undefined, { account: l.account_id }) : null;
      // Counted at Stripe too: an event may be missing, a SEPA payment still clearing
      const left = at && at.active === false ? 0 : l.max_sales - Math.max(Math.ceil(l.sold / l.amount), l.link_id ? await salesAtStripe(env, l.account_id, l.link_id) : 0);
      if (left > 0) try {
        const made = await platformCall(env, "live", "POST", "/v1/payment_links", { ...formOf(l.params), "restrictions[completed_sessions][limit]": String(left) }, { account: own.account_id, idempotencyKey: `openpolsia-move-${l.ref}-${own.account_id}-${left}` });
        l.moved_to = String(made.id);
        l.moved_url = String(made.url);
        await db.prepare(`UPDATE stripe_shared_link SET moved_to = ?, moved_url = ?, move_error = NULL WHERE ref = ?`).bind(l.moved_to, l.moved_url, l.ref).run();
      } catch (e) {
        if (!(e instanceof StripeApiError) || e.status >= 500 || e.status === 409 || e.status === 429) throw e;
        if (l.move_error) continue;
        const why = String(e.message).slice(0, 200);
        await db.prepare(`UPDATE stripe_shared_link SET move_error = ? WHERE ref = ?`).bind(why, l.ref).run();
        await tellAboutMove(env, companyId, `stripe-not-moved-${l.ref}`, "a payment link couldn't move", [`The payment link for ${l.name} couldn't be made on the company's own Stripe account: ${why}`, "", `It still works on your own account, so nobody can join yet. Ask your agent to switch it off (stripeWrite live: POST /v1/payment_links/${l.link_id} with active false), and to make it again if you need it.`]);
        continue;
      }
    }
    await switchOff(env, l, now);
  }
  // An old link still on: not yet
  const links = await sharedLinks(db, companyId);
  if (links.some((l) => l.state !== "off")) return;
  // What of it keeps running on the founder's account, read before sharing
  // ends (once ended, the cron doesn't come back): a failed read still
  // sends the email, saying so. Sharing ends only once the founder was
  // told (a failed send: the next run tries again, with the same key)
  const founders = (await sharedRead(() => db.prepare(`SELECT account_id FROM stripe_shared_company WHERE company_id = ?`).bind(companyId).first<{ account_id: string }>(), null))?.account_id;
  const running = founders
    ? await stillRunning(env, companyId, founders).catch((e) => (console.error("stripe what still runs not read", companyId, String((e as Error)?.message || e).slice(0, 160)), null))
    : { links: [], subscriptions: 0, invoices: 0 };
  const moved = links.filter((l) => l.moved_url);
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const runs = running && (running.links.length || running.subscriptions || running.invoices);
  const told = await tellAboutMove(env, companyId, `stripe-own-${companyId}-${own.account_id}`, "it has its own Stripe account now", [
    "New payments, products, prices, payment links and subscriptions that its agent and apps make go to its own account from now on. Refunds and changes of what it sold before still happen on your own account.",
    ...(moved.length ? ["", "Its old payment links are made again there, at the same prices, and the old ones are off. Ask your agent to put the new ones where the old ones were:"] : []),
    ...moved.flatMap((l) => ["", `${l.name} (${euros(l.amount)})`, `old: ${l.url}`, `new: ${l.moved_url}`]),
    "",
    "What was sold before stays on your own Stripe account, with its refunds and disputes, and so do its customers and coupons: Stripe doesn't move them between accounts.",
    ...(!running
      ? ["", `What of it still runs on your own account (payment links, subscriptions, open invoices) couldn't be read just now. Ask the agent of any of your companies still on your own Stripe account to list what has metadata openpolsia_company ${companyId} (stripeRead live), or Stripe support.`]
      : runs
        ? [
            "",
            `Still running on your own account for it: ${[
              running.links.length ? plural(running.links.length, "payment link", "payment links") : "",
              running.subscriptions ? plural(running.subscriptions, "subscription", "subscriptions") : "",
              running.invoices ? plural(running.invoices, "open invoice", "open invoices") : ""
            ]
              .filter(Boolean)
              .join(", ")}. Sales on them still reach the company's apps, but are paid to your own account.`,
            ...running.links.slice(0, 20).map((l) => `- ${l.url} (${l.id})`),
            ...(running.links.length > 20 ? [`- and ${running.links.length - 20} more`] : []),
            "",
            `To move a payment link: ask the company's agent to make a new one (it goes to its own account) and put it on the website, then switch the old one off (stripeWrite live: POST /v1/payment_links/<id> with active false): through the company's agent before anyone else joins it, after that through the agent of any of your companies still on your own Stripe account, or Stripe support. A subscription: sell it again on its own account, then cancel the old one the same way.`
          ]
        : []),
    "",
    MANAGE_OLD
  ]);
  if (told) await endIdleSharing(db, companyId, now);
}

/** How what stays on the founder's account is changed: their Stripe
 *  dashboard (Express) only shows it */
const MANAGE_OLD =
  "The company's agent reaches what stays on your account by its id (switch off a link, cancel a subscription, refund a payment) while nobody else is in the company. After that, ask the agent of any of your companies that still uses your own Stripe account (stripeWrite live), or Stripe support: your Stripe dashboard shows them but can't change them.";

/** The company's objects on the founder's account (by its tag, or that of
 *  one whose sales moved to it; for an invoice its subscription's), all
 *  pages */
async function taggedOn(env: Env, account: string, companyId: string, path: string, params: Record<string, unknown> = {}): Promise<any[]> {
  const sold = await soldFor(env.DB, account, companyId);
  const out: any[] = [];
  let after: string | undefined;
  for (let i = 0; i < 20; i++) {
    const list = await platformCall(env, "live", "GET", path, { limit: 100, ...params, ...(after ? { starting_after: after } : {}) }, { account });
    const data: any[] = Array.isArray(list?.data) ? list.data : [];
    out.push(...data.filter((x) => sold.has(tagIn(x?.metadata) ?? tagIn((x?.parent?.subscription_details ?? x?.subscription_details)?.metadata) ?? "")));
    if (!list?.has_more || !data.length) return out;
    after = data[data.length - 1].id;
  }
  throw new Error("too many to look through");
}

/** What keeps running there after the move: active payment links (the old
 *  kind's are the move's own), live subscriptions, open invoices */
async function stillRunning(env: Env, companyId: string, account: string): Promise<{ links: { id: string; url: string }[]; subscriptions: number; invoices: number }> {
  const links = (await taggedOn(env, account, companyId, "/v1/payment_links", { active: true })).filter((l) => l.active && !l.metadata?.[REF]);
  const subs = await taggedOn(env, account, companyId, "/v1/subscriptions", { status: "all" });
  return {
    links: links.map((l) => ({ id: String(l.id), url: String(l.url) })),
    subscriptions: subs.filter((x) => ["active", "trialing", "past_due", "unpaid"].includes(x.status)).length,
    invoices: (await taggedOn(env, account, companyId, "/v1/invoices", { status: "open" })).length
  };
}

/** The 15-minute cron: companies whose own account is ready, in a new
 *  order each run (one that keeps failing never blocks the others). */
export async function giveOwnAccounts(env: Env, now = Date.now()): Promise<void> {
  const rows = await sharedRead(
    async () =>
      (
        await env.DB.prepare(
          `SELECT s.company_id FROM stripe_shared_company s JOIN stripe_account a ON a.company_id = s.company_id AND a.mode = 'live' AND a.charges_enabled = 1 JOIN "company" c ON c.id = s.company_id WHERE s.ended_at IS NULL ORDER BY RANDOM() LIMIT 25`
        ).all<{ company_id: string }>()
      ).results || [],
    [] as { company_id: string }[]
  );
  for (const r of rows) await giveOwnAccount(env, r.company_id, now).catch((e) => console.error("stripe own account not taken over yet", r.company_id, String((e as Error)?.message || e).slice(0, 160)));
}

/** true: sent (the key makes Resend send it once in 24 hours), or nobody to
 *  send it to; false: not now (the daily cap, the database, Resend) */
async function tellAboutMove(env: Env, companyId: string, key: string, subject: string, lines: string[], links: { url: string; words: string }[] = []): Promise<boolean> {
  try {
    const u = await env.DB.prepare(`SELECT u.email, c.name FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).bind(companyId).first<{ email: string | null; name: string }>();
    if (!u?.email || !env.RESEND_API_KEY) return true;
    if (!(await reserveDailyCap(env.DB, "payment_email"))) return false;
    const sent = await sendPlatformEmail(env.RESEND_API_KEY, { to: u.email, subject: `${u.name}: ${subject}`, text: [...lines, "", "OpenPolsia"].join("\n"), ...(links.length ? { look: { links } } : {}) }, key);
    if (!sent) console.log("stripe move email not sent", companyId, subject);
    return sent;
  } catch (e) {
    console.log("stripe move email failed", String(e).slice(0, 160));
    return false;
  }
}
