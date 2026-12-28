// /pay/<company>: who pays for a company, by the people it concerns only
// (payer.ts). Signed in; a POST only from this site itself (worker.ts
// isCrossSiteWrite) and by the person whose money it is:
// - someone in the team with the right: card (Stripe's page, the wallet's
//   own top-up with the card saved and auto-recharge on), accept, limit,
//   stop. Their own account, always: no user is ever named in a form.
// - the owner (the Team card of the company's page): give and take the
//   right, own (the owner pays again).
// Nothing here opens for an AI connection or a link without the session.
import type { Auth } from "../../platform/auth";
import { brandOfHost } from "../../platform/brand";
import { reserveDailyLimit } from "../../platform/caps";
import { companyPath } from "../../platform/company-path";
import { recordAudit } from "../../platform/audit";
import { signInRedirect } from "../../platform/sign-in";
import { memberSteps } from "../../platform/start-flow";
import { ownerGate } from "../../platform/pricing";
import type { Env } from "../../platform/types";
import { BILLING_PAGE_HEADERS, billingMessageHTML } from "./pages/billing";
import { payerPageHTML } from "./pages/payer";
import { FREE_SHARED, PAYER_PATH, acceptPayer, canPay, endPayer, giveRight, limitCents, ownerPays, priceWords, setPayerLimit, takeRight } from "./payer";
import { MANDATE_FIELD, mandateAsk } from "./agent-mandate";
import { PAYER_GRACE_DAYS, payerOf, payersReady } from "./payer-of";
import { WALLET, money, setAutoRecharge, usdOf, walletNumbers, walletSettings } from "./wallet";
import { topUpPage } from "./main-card";
import { walletStripe } from "./wallet-stripe";

const page = (title: string, line: string, status: number) => new Response(billingMessageHTML(title, line), { status, headers: BILLING_PAGE_HEADERS });
const go = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });

const DONE: Record<string, string> = { on: "From now on you pay for it.", limit: "Limit saved." };
const PROBLEMS: Record<string, string> = {
  card: "Your card can't be charged: add one first.",
  limit: `A limit from $1 to $${WALLET.capMax}.`,
  right: "Its owner took this back or changed it just now. Nothing was charged.",
  taken: "Someone else accepted just before you. Nothing was charged."
};

/** What the company's apps cost in a month (USD), or null. */
async function costOf(db: D1Database, companyId: string, month: string): Promise<number | null> {
  const r = await db
    .prepare(`SELECT MAX(CASE WHEN metric = 'counted_usd' THEN amount END) AS counted, MAX(CASE WHEN metric = 'cost_usd' THEN amount END) AS cost FROM company_usage WHERE company_id = ? AND month = ? AND app = ''`)
    .bind(companyId, month)
    .first<{ counted: number | null; cost: number | null }>()
    .catch(() => null);
  const n = r?.counted ?? r?.cost;
  return n === null || n === undefined ? null : Number(n);
}

/** What this user's own wallet paid for the company's apps, per month. */
async function paidPerMonth(db: D1Database, userId: string, companyId: string): Promise<{ month: string; usd: number }[]> {
  const { results } = await db
    .prepare(`SELECT COALESCE(substr(day, 1, 7), substr(created_at, 1, 7)) AS month, -SUM(amount_micros) AS micros FROM wallet_ledger WHERE user_id = ? AND company_id = ? AND kind = 'spend' GROUP BY month ORDER BY month DESC LIMIT 12`)
    .bind(userId, companyId)
    .all<{ month: string; micros: number }>();
  return (results ?? []).map((r) => ({ month: r.month, usd: usdOf(Number(r.micros)) }));
}

export async function handlePayerPage(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (!["GET", "HEAD", "POST"].includes(request.method)) return page("Not here", "Open this page in your browser.", 405);
  let companyId = "";
  try {
    companyId = decodeURIComponent(url.pathname.slice(PAYER_PATH.length));
  } catch {}
  if (!/^[\w-]{1,100}$/.test(companyId) || !(await payersReady(env))) return page("Not found", "There is nothing here.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return request.method === "POST" ? page("Signed out", "Sign in, then open the page again. Nothing was changed.", 401) : signInRedirect(request, url.pathname);
  const db = env.DB;
  const user = { id: session.user.id, email: String(session.user.email || "") };
  const here = PAYER_PATH + encodeURIComponent(companyId);
  const c = await db
    .prepare(
      `SELECT c.name, c.slug, c.user_id AS owner, o.email AS owner_email, m.user_id AS member, CASE WHEN m.billing_by = c.user_id THEN m.billing_right END AS right_id
         FROM "company" c LEFT JOIN "user" o ON o.id = c.user_id LEFT JOIN company_member m ON m.company_id = c.id AND m.user_id = ?2 WHERE c.id = ?1`
    )
    .bind(companyId, user.id)
    .first<{ name: string; slug: string; owner: string; owner_email: string | null; member: string | null; right_id: string | null }>();
  // Not in the team: the same as a company that doesn't exist
  if (!c || (c.owner !== user.id && !c.member)) return page("Not found", `There is nothing here for ${user.email}. Invited with another address? Sign in with that one.`, 404);
  const f = request.method === "POST" ? await request.formData().catch(() => null) : null;
  const op = String(f?.get("op") || "");

  if (c.owner === user.id) {
    const dashboard = companyPath(c);
    if (request.method === "POST") {
      const who = String(f?.get("user") || "");
      const o = { companyId, ownerId: user.id, userId: who };
      const audit = (action: string) => recordAudit(db, { companyId, kind: "user", actorId: user.id, label: user.email, via: "page", signedIn: "website", action });
      if (op === "give") {
        const r = await giveRight(env, o);
        if (r === "busy") return page("Not now", "Too many of these emails today. Try again tomorrow.", 429);
        if (r === "given") await audit("payer.right");
      } else if (op === "take") {
        if (await takeRight(env, { ...o, signedIn: "website" })) await audit("payer.right.back");
      } else if (op === "own") {
        await ownerPays(env, { companyId, ownerId: user.id });
        // (no card yet: that is the next step)
        if (!(await ownerGate(db, user.id))) return go("/billing");
      }
      else return page("Not here", "Unknown action. Nothing was changed.", 400);
    }
    return go(`${dashboard}#team`);
  }

  if (!c.right_id) return page(`You can't pay for ${c.name}`, `Its owner${c.owner_email ? `, ${c.owner_email},` : ""} can let you, on the company's page or through their AI.${request.method === "POST" ? " Nothing was charged." : ""}`, 403);
  const pays = await payerOf(env, companyId);
  const mine = !!pays?.arrangement && pays.userId === user.id;
  const back = (q: string) => go(`${here}?${q}`);

  if (request.method === "POST") {
    if (op === "stop") {
      if (mine) await endPayer(env, companyId, "stopped", { userId: user.id, rowId: pays!.arrangement!, signedIn: "website" });
      return page(`You don't pay for ${c.name}`, "What it used until now is yours, nothing after.", 200);
    }
    if (op === "limit") {
      const cents = limitCents(f?.get("limit"));
      if (cents === null) return back("problem=limit");
      return back((await setPayerLimit(env, { companyId, userId: user.id, limitCents: cents })) ? "done=limit" : "problem=right");
    }
    if (op === "accept") {
      if (mine) return go(here);
      const cents = limitCents(f?.get("limit"));
      if (cents === null) return back("problem=limit");
      const out = await acceptPayer(env, { companyId, user, rightId: String(f?.get("right") || ""), limitCents: cents });
      return back(out === "ok" ? "done=on" : `problem=${out}`);
    }
    if (op === "auto") {
      await setAutoRecharge(db, user.id, { on: true });
      return back((await canPay(db, user.id)) ? "card=on" : "problem=card");
    }
    if (op === "card") {
      // The wallet's own top-up (as on /billing): the card saved, auto-recharge on
      const cents = Math.round(Number(String(f?.get("amount") ?? "").trim()) * 100);
      if (!Number.isFinite(cents) || cents < WALLET.topUpMin * 100 || cents > WALLET.topUpMax * 100) return page("Your card", `An amount from $${WALLET.topUpMin} to $${WALLET.topUpMax}.`, 400);
      if (!env.STRIPE_SECRET_KEY) return page("Your card", "Payments aren't available right now. Try again later.", 503);
      if (!(await reserveDailyLimit(db, `billing_topup:${user.id}`, 10))) return page("Your card", "Limit: 10 payment pages a day. Try again tomorrow (UTC).", 429);
      const w = await walletSettings(db, user.id);
      await setAutoRecharge(db, user.id, w.autoOn ? { on: true } : { on: true, belowCents: WALLET.autoBelow * 100, amountCents: WALLET.autoAmount * 100 });
      try {
        const customer = await walletStripe.customer(env, user.id, user.email);
        const brand = brandOfHost(url.hostname);
        return go(await topUpPage(env, { customer, cents, userId: user.id, saveCard: true, returnUrl: url.origin + here, brand, mandate: mandateAsk(brand, "payer", f?.get(MANDATE_FIELD) === "1") }));
      } catch (e) {
        console.error("payer: card page failed", String((e as Error)?.message || e).slice(0, 200));
        return page("Your card", "Stripe isn't available right now. Try again in a minute.", 502);
      }
    }
    return page("Not here", "Unknown action. Nothing was charged.", 400);
  }

  if (pays?.arrangement && !mine) return page(`Someone pays for ${c.name}`, "Someone else in the team pays for it already.", 200);
  const d = new Date();
  const monthAt = (back: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)).toISOString().slice(0, 7);
  const [last, now, ready, w, months, declined, { available }] = await Promise.all([
    costOf(db, companyId, monthAt(1)),
    costOf(db, companyId, monthAt(0)),
    canPay(db, user.id),
    walletSettings(db, user.id),
    mine ? paidPerMonth(db, user.id, companyId) : [],
    db.prepare(`SELECT 1 AS x FROM wallet WHERE user_id = ? AND recharge_failed_at IS NOT NULL`).bind(user.id).first(),
    walletNumbers(db, user.id)
  ]);
  const html = payerPageHTML(
    {
      email: user.email,
      companyId,
      name: c.name,
      paying: mine,
      rightId: c.right_id,
      lastMonthUsd: last,
      thisMonthUsd: now,
      price: priceWords(env),
      freeShared: FREE_SHARED,
      limitUsd: mine ? pays!.limitCents! / 100 : WALLET.capDefault,
      limitMax: WALLET.capMax,
      card: ready ? w.card || "saved card" : null,
      saved: !ready && !declined && available >= 0 && w.paymentMethod ? w.card || "saved card" : null,
      waiting: !ready && url.searchParams.get("wallet") === "topped-up",
      months,
      joined: url.searchParams.get("joined") === "1",
      steps: await memberSteps(env, user.id, companyId).catch(() => null),
      done: DONE[url.searchParams.get("done") || ""],
      problem: available < 0 && !mine ? `Your wallet is ${money(-usdOf(available))} below zero: add more than that first.` : PROBLEMS[url.searchParams.get("problem") || ""],
      graceDays: PAYER_GRACE_DAYS
    },
    brandOfHost(url.hostname)
  );
  return new Response(html, { headers: BILLING_PAGE_HEADERS });
}
