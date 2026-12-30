// The wallet's MCP tools (account tools: run in the worker, mcp-account.ts
// passes them here) and the confirm link for raises.
//
// - wallet: the balance, this month per company, auto-recharge, the recent
//   ledger.
// - topUpLink: a Stripe Checkout link for the founder (wallet-stripe.ts);
//   credit arrives with the webhook, never from here.
// - setWalletCap: a company's monthly wallet cap, and the auto-charge
//   limits (agent-spend.ts). Lowering (or the same) is at once; raising is
//   a confirm link the founder opens signed in.
// - autoRecharge: on or off, threshold, amount at once; raising the monthly
//   maximum of recharges is a confirm link.
// The link: /mcp/wallet/<token>, one use, WALLET_LINK_TTL_MS, only its
// SHA-256 stored (one_time kind wallet-link, platform/one-time.ts), for the signed-in
// founder it was made for; the POST (same-origin only, worker.ts
// isCrossSiteWrite) needs the connection that made it still live and, for a
// cap, the company still theirs. As with live Stripe writes
// (stripe-approval-link.ts), a tool call can't tell the founder's own
// words from the model's, so what raises how much money can move waits for
// a click. Hidden from ChatGPT connections like billing (mcp-chatgpt.ts).
import { PAYER_PATH, paidByOthers, paysFor } from "./payer";
import { type Auth } from "../../platform/auth";
import { signInRedirect } from "../../platform/sign-in";
import { reserveDailyLimit } from "../../platform/caps";
import { findToken, issueToken, oneTimeHash, peekToken, takeToken } from "../../platform/one-time";
import { liveGrant } from "../../mcp/mcp-oauth";
import { linkSite } from "../../platform/brand";
import { companyDo } from "../../platform/company-region";
import { COMPUTER_USD_PER_MINUTE, lastReconciledAt, raiseAllowed } from "../../platform/usage";
import { CONSENT_HEADERS, deleteMessagePageHTML, walletConfirmPageHTML } from "../../mcp/pages/mcp-consent";
import { WALLET, companyCap, expiringView, money, setAutoRecharge, setCompanyCap, walletSettings, walletView } from "./wallet";
import { closedFor, unconfirmedFor } from "../../platform/ai-access";
import { CREDIT_TERMS, notifyCompanies, walletStripe } from "./wallet-stripe";
import { topUpGivesMain, topUpPage } from "./main-card";
import { AGENT_SPEND, setSpendLimit, spendLimits } from "./agent-spend";
import { changeMonthly, linkHasTrial, monthlyOf, monthlyView } from "./monthly-topup";
import { MONTHLY } from "../../platform/pricing";
import { expiryRule } from "./credit-lots";
import type { McpCallAnswer, McpToolDef } from "../../mcp/mcp-tools";
import type { Env } from "../../platform/types";

export const WALLET_LINK_PATH = "/mcp/wallet/";
export const WALLET_LINK_TTL_MS = 15 * 60_000;
const LINKS_PER_DAY = 50;
const TOP_UP_LINKS_PER_DAY = 30;
const TOKEN = /^opwl_[A-Za-z0-9_-]{43}$/;
const MINUTES = WALLET_LINK_TTL_MS / 60_000;
export const walletLinkHash = (token: string) => oneTimeHash("wallet-link", token);
const hashOf = walletLinkHash;
/** What a confirm link raises (one_time payload) */
export type WalletLink = { what: "cap" | "recharge_max" | "purchase_limit" | "month_limit" | "auto_on" | "computer_limit"; cents: number };

export const WALLET_TOOLS: McpToolDef[] = [
  {
    name: "wallet",
    description:
      `The founder's usage wallet.\n` +
      `[status] See how much credit the founder has left and what it paid for: the balance (USD, one wallet for all their companies, for usage above the free allowance), this month per company, auto-recharge, the monthly top-up, credit expiring soon, recent ledger.\n` +
      `[monthlyTopUp] step "propose" (amount): a link the founder confirms to start it (or raise or resume it). "lower" (amount), "pause", "stop": at once.`,
    inputSchema: {
      type: "object",
      properties: {
        monthlyTopUp: { type: "string", enum: ["propose", "lower", "pause", "stop"] },
        amount: { type: "number", minimum: MONTHLY.min, maximum: MONTHLY.max, description: "USD a month (propose, lower)" }
      },
      additionalProperties: false
    }
  },
  {
    name: "topUpLink",
    description: `A Stripe Checkout link for the founder to add credit (USD ${WALLET.topUpMin} to ${WALLET.topUpMax}); it arrives once they paid. saveCard: true keeps the card for walletSettings autoRecharge.`,
    inputSchema: {
      type: "object",
      properties: { amount: { type: "number", minimum: WALLET.topUpMin, maximum: WALLET.topUpMax, description: "USD" }, saveCard: { type: "boolean" } },
      required: ["amount"],
      additionalProperties: false
    }
  },
  {
    name: "setWalletCap",
    // Getters: AGENT_SPEND is read on use (an import cycle through mail.ts
    // leaves it undefined while this module loads)
    get description() { return `Lowering is at once; raising only gives the founder a confirm link: you never raise a limit. company + amount: most for that company's apps a month (USD 0 to ${WALLET.capMax}, default ${WALLET.capDefault}); purchaseLimit: one purchase you make (domain, phone number; default ${AGENT_SPEND.purchaseCents / 100}); monthlyLimit: the whole account a month (default ${AGENT_SPEND.monthCents / 100}).`; },
    get inputSchema() {
      return {
        type: "object",
        properties: {
          company: { type: "string", description: "Slug or id (with amount)" },
          amount: { type: "number", minimum: 0, maximum: WALLET.capMax, description: "USD a month for this company's apps" },
          purchaseLimit: { type: "number", minimum: 0, maximum: AGENT_SPEND.maxCents / 100, description: "USD per purchase" },
          monthlyLimit: { type: "number", minimum: 0, maximum: AGENT_SPEND.maxCents / 100, description: "USD a month" }
        },
        additionalProperties: false
      };
    }
  } as McpToolDef,
  {
    name: "autoRecharge",
    description: `Charge the card a top-up saved when credit falls below \`below\` (default $${WALLET.autoBelow}): \`amount\` (default $${WALLET.autoAmount}), at most \`monthMax\` a month (default $${WALLET.autoMonthMax}, max $${WALLET.autoMonthMaxLimit}). Raising monthMax needs the founder's confirm link.`,
    inputSchema: {
      type: "object",
      properties: {
        on: { type: "boolean" },
        below: { type: "number", minimum: 0, maximum: WALLET.topUpMax, description: "USD" },
        amount: { type: "number", minimum: WALLET.topUpMin, maximum: WALLET.topUpMax, description: "USD" },
        monthMax: { type: "number", minimum: WALLET.topUpMin, maximum: WALLET.autoMonthMaxLimit, description: "USD a month" }
      },
      required: ["on"],
      additionalProperties: false
    }
  }
];
export const WALLET_TOOL_NAMES = WALLET_TOOLS.map((t) => t.name);

/** Who calls (mcp-account.ts McpState, in short). */
export interface WalletCaller {
  userId: string;
  grantId: string;
  origin: string;
  /** The user's company named by slug or id (owner checked), or null */
  findCompany(ref: unknown): Promise<{ id: string; slug: string; name: string } | null>;
  /** A note in a company's chat about what the agent did */
  note(companyId: string, what: string): Promise<void>;
}

const answer = (v: unknown, isError = false): McpCallAnswer => ({ content: [{ type: "text", text: JSON.stringify(v, null, 1) }], isError });
const fail = (error: string) => answer({ error }, true);
/** Whole cents from USD, or null when it isn't a number in [min, max]. */
const centsIn = (v: unknown, min: number, max: number): number | null => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? Math.round(v * 100) : null);

/** Wallet spending on now (usage.ts raiseAllowed, for a paid company). */
async function spendingOn(env: Env): Promise<boolean> {
  return raiseAllowed(env, "paid", (await lastReconciledAt(env.DB)) || 0);
}
const PAUSED =
  "Wallet spending is paused for now: OpenPolsia's daily check of app usage is behind, a fault on our side (its team was told), so apps stop at their included amount. Credit added now stays in the wallet.";

/** A wallet tool, or null when name isn't one. */
export async function runWalletTool(env: Env, c: WalletCaller, name: string, a: Record<string, any>): Promise<McpCallAnswer | null> {
  if (!WALLET_TOOL_NAMES.includes(name)) return null;
  const db = env.DB;
  switch (name) {
    case "wallet": {
      if (a.monthlyTopUp !== undefined) return monthlyTool(env, c, a);
      const [paidBy, others, closed, waits] = await Promise.all([paidByOthers(env, c.userId), paysFor(env, c.userId), closedFor(db, { id: c.grantId, user_id: c.userId }), unconfirmedFor(db, { id: c.grantId, user_id: c.userId })]);
      const [view, monthly, expiring] = await Promise.all([
        walletView(db, c.userId, { allowed: await spendingOn(env), paidBy }),
        monthlyView(db, c.userId, c.origin).catch(() => null),
        expiringView(db, c.userId, env)
      ]);
      const paid = others.filter((o) => !closed.ids.has(o.id));
      return answer({
        ...view,
        // Without the names of those closed to this connection (ai-access.ts); their money stays in the totals. Of one without this connection's tick (customer-data.ts) only the name
        companies: view.companies.filter((x) => !closed.slugs.has(x.company)).map((x) => (waits.slugs.has(x.company) ? { company: x.company } : x)),
        ledger: view.ledger.map(({ company, ...l }) => (company && ![closed, waits].some((s) => s.slugs.has(company) || s.ids.has(company)) ? { ...l, company } : l)),
        ...(paid.length ? { paysFor: paid.map((o) => waits.ids.has(o.id) ? { company: o.slug, name: o.name } : ({ company: o.slug, name: o.name, limitUsd: o.limitCents / 100, page: `${c.origin}${PAYER_PATH}${o.id}` })) } : {}),
        ...(monthly ? { monthlyTopUp: monthly } : {}),
        ...(expiring ? { expiringSoon: { usd: expiring.usd, firstOn: expiring.firstOn, note: `Credit is valid ${expiring.validMonths} months; the oldest is used first.` } } : {}),
        ...(view.balanceUsd <= 0 ? { next: "walletSettings topUp gives the founder a link to add credit." } : {})
      });
    }

    case "topUpLink": {
      const cents = centsIn(a.amount, WALLET.topUpMin, WALLET.topUpMax);
      if (cents === null) return fail(`amount: USD, from ${WALLET.topUpMin} to ${WALLET.topUpMax}.`);
      if (a.saveCard !== undefined && typeof a.saveCard !== "boolean") return fail("saveCard: true or false.");
      if (!env.STRIPE_SECRET_KEY) return fail("Top-ups aren't available right now.");
      const user = await db.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(c.userId).first<{ email: string | null }>();
      if (!user?.email) return fail("The founder's account couldn't be read. Try again in a minute.");
      if (!(await reserveDailyLimit(db, `wallet_topup_link:${c.grantId}`, TOP_UP_LINKS_PER_DAY))) return fail(`Limit: ${TOP_UP_LINKS_PER_DAY} top-up links a day. Try again tomorrow (UTC).`);
      const brand = linkSite(c.origin).brand;
      const customer = await walletStripe.customer(env, c.userId, user.email);
      const saved = await walletSettings(db, c.userId);
      const hadCard = saved.paymentMethod ? saved.card || "the saved card" : null;
      const { declined } = await topUpGivesMain(db, c.userId);
      const url = await topUpPage(env, { customer, cents, userId: c.userId, saveCard: a.saveCard === true, returnUrl: c.origin + "/dashboard", brand });
      return answer({
        url,
        amountUsd: cents / 100,
        ...(declined ? { saveCard: true, mainCard: `${hadCard} was declined: the card they pay with here becomes the main card. Say so.` } : a.saveCard === true ? (hadCard ? { saveCard: false, mainCard: `Stays ${hadCard}: a card paid with here pays only this top-up. The founder changes the main card on ${c.origin}/billing.` } : { saveCard: true }) : {}),
        note: `Give the founder this link: Stripe's own checkout page. Nothing is charged until they pay there; the credit arrives when Stripe confirms the payment. ${CREDIT_TERMS(brand)}`,
        ...((await spendingOn(env)) ? {} : { spending: PAUSED })
      });
    }

    case "setWalletCap": {
      // The auto-charge limits (pricing v3, agent-spend.ts): lower at once, higher by the founder's link
      const limitsAsked = a.purchaseLimit !== undefined || a.monthlyLimit !== undefined;
      if (limitsAsked || (a.company === undefined && a.amount === undefined)) {
        if (!limitsAsked) return fail("Name what to change: company and amount, purchaseLimit, or monthlyLimit.");
        const out: Record<string, unknown> = {};
        const now = await spendLimits(db, c.userId);
        for (const [arg, kind, have] of [
          ["purchaseLimit", "purchase", now.purchaseCents],
          ["monthlyLimit", "month", now.monthCents]
        ] as const) {
          if (a[arg] === undefined) continue;
          const cents = centsIn(a[arg], 0, AGENT_SPEND.maxCents / 100);
          if (cents === null) return fail(`${arg}: USD, from 0 to ${AGENT_SPEND.maxCents / 100}.`);
          if (cents === have) out[arg] = { usd: cents / 100, note: "Unchanged." };
          else if (cents < have) {
            await setSpendLimit(db, c.userId, kind, cents);
            out[arg] = { usd: cents / 100, note: "Lower at once." };
          } else {
            const link = await makeLink(db, c, { kind: kind === "purchase" ? "purchase_limit" : "month_limit", companyId: null, cents });
            if ("error" in link) return fail(link.error);
            out[arg] = { usd: have / 100, asked: cents / 100, url: link.url, expiresInMinutes: MINUTES, note: `Give the founder this link: raising waits for their click (signed in, ${MINUTES} minutes, once). Nothing changes until then.` };
          }
        }
        if (a.company === undefined && a.amount === undefined) return answer(out);
        const capOut = await runWalletTool(env, c, name, { company: a.company, amount: a.amount });
        if (!capOut || "unknownTool" in capOut || capOut.isError) return capOut;
        return answer({ ...out, ...JSON.parse((capOut as any).content[0].text) });
      }
      const company = await c.findCompany(a.company);
      if (!company) return fail(`No company of the founder's is ${JSON.stringify(String(a.company ?? "")).slice(0, 80)}. listCompanies shows their slugs.`);
      const cents = centsIn(a.amount, 0, WALLET.capMax);
      if (cents === null) return fail(`amount: USD a month, from 0 to ${WALLET.capMax}.`);
      const now = Math.round((await companyCap(db, company.id)) * 100);
      if (cents <= now) {
        await setCompanyCap(db, c.userId, company.id, cents);
        await notifyCompanies(env, c.userId, company.id);
        await c.note(company.id, `set the company's monthly wallet cap to ${money(cents / 100)}`);
        return answer({ company: company.slug, walletCapUsd: cents / 100, note: cents < now ? "Lower at once: the wallet pays at most this for this company's apps this month." : "Unchanged." });
      }
      const link = await makeLink(db, c, { kind: "cap", companyId: company.id, cents });
      if ("error" in link) return fail(link.error);
      return answer({
        company: company.slug,
        walletCapUsd: now / 100,
        asked: cents / 100,
        url: link.url,
        expiresInMinutes: MINUTES,
        note: `Give the founder this link: raising the cap waits for their click (signed in, ${MINUTES} minutes, once). Nothing changes until then.`
      });
    }

    case "autoRecharge": {
      if (typeof a.on !== "boolean") return fail("on: true or false.");
      const below = a.below === undefined ? undefined : centsIn(a.below, 0, WALLET.topUpMax);
      const amount = a.amount === undefined ? undefined : centsIn(a.amount, WALLET.topUpMin, WALLET.topUpMax);
      const monthMax = a.monthMax === undefined ? undefined : centsIn(a.monthMax, WALLET.topUpMin, WALLET.autoMonthMaxLimit);
      if (below === null) return fail(`below: USD, from 0 to ${WALLET.topUpMax}.`);
      if (amount === null) return fail(`amount: USD, from ${WALLET.topUpMin} to ${WALLET.topUpMax}.`);
      if (monthMax === null) return fail(`monthMax: USD a month, from ${WALLET.topUpMin} to ${WALLET.autoMonthMaxLimit}.`);
      const s = await walletSettings(db, c.userId);
      const raise = monthMax !== undefined && monthMax > s.monthMaxCents;
      const maxAfter = raise ? s.monthMaxCents : (monthMax ?? s.monthMaxCents);
      // Within the maximum that holds now (a raise only counts once confirmed)
      if ((amount ?? s.amountCents) > maxAfter) {
        return fail(raise ? `amount can't be more than the monthly maximum that holds now (${money(maxAfter / 100)}): raise monthMax first (the founder confirms by a link), then set amount.` : "amount can't be more than monthMax.");
      }
      // Auto-recharge on makes the account auto-charge ready (pricing.ts:
      // the agent may then buy on the card): turning it on is the founder's
      // click, as raising a limit is
      const turnOn = a.on === true && !s.autoOn;
      await setAutoRecharge(db, c.userId, { on: turnOn ? undefined : a.on, belowCents: below, amountCents: amount, monthMaxCents: raise ? undefined : monthMax });
      const link = raise ? await makeLink(db, c, { kind: "recharge_max", companyId: null, cents: monthMax! }) : null;
      if (link && "error" in link) return fail(link.error);
      const onLink = turnOn ? await makeLink(db, c, { kind: "auto_on", companyId: null, cents: amount ?? s.amountCents }) : null;
      if (onLink && "error" in onLink) return fail(onLink.error);
      const after = await walletSettings(db, c.userId);
      return answer({
        on: after.autoOn,
        belowUsd: after.belowCents / 100,
        amountUsd: after.amountCents / 100,
        monthMaxUsd: maxAfter / 100,
        card: after.card,
        ...(after.autoOn && !after.paymentMethod ? { needsCard: "No saved card yet: a top-up with saveCard: true (walletSettings topUp) saves one; auto-recharge starts after it." } : {}),
        ...(link ? { url: link.url, expiresInMinutes: MINUTES, note: `Give the founder this link to raise the monthly maximum to ${money(monthMax! / 100)} (signed in, ${MINUTES} minutes, once). Until then it stays ${money(maxAfter / 100)}.` } : {}),
        ...(onLink
          ? {
              turnOn: {
                url: onLink.url,
                expiresInMinutes: MINUTES,
                note: `Still off: turning auto-recharge on waits for the founder's click (signed in, ${MINUTES} minutes, once). Give them this link; with it on, you may buy domains and phone numbers on their card within their limits.`
              }
            }
          : {})
      });
    }
  }
  return null;
}


/** wallet monthlyTopUp (monthly-topup.ts): propose gives the link
 *  (/billing?monthly=N): straight to Stripe's checkout to start it (the
 *  trial), or the billing page with the amount filled in for a live one
 *  (raising or resuming is their click there); lower, pause and stop run
 *  at once. */
async function monthlyTool(env: Env, c: WalletCaller, a: Record<string, any>): Promise<McpCallAnswer> {
  const op = a.monthlyTopUp;
  if (!["propose", "lower", "pause", "stop"].includes(op)) return fail('monthlyTopUp: "propose", "lower", "pause" or "stop".');
  const cents = a.amount === undefined ? null : centsIn(a.amount, MONTHLY.min, MONTHLY.max);
  if ((op === "propose" || op === "lower") && cents === null) return fail(`amount: USD a month, from ${MONTHLY.min} to ${MONTHLY.max}.`);
  if (op === "propose") {
    const had = await monthlyOf(env.DB, c.userId);
    const live = !!had && ["trialing", "active", "paused", "past_due"].includes(had.status);
    // Lower than now: at once (no click needed)
    if (live && had!.status !== "paused" && cents! < had!.amount_cents) return monthlyTool(env, c, { monthlyTopUp: "lower", amount: a.amount });
    // Whole dollars (the link and the billing page take those)
    const usd = Math.max(MONTHLY.min, Math.min(MONTHLY.max, Math.round(cents! / 100)));
    const url = `${c.origin}/billing?monthly=${usd}`;
    const trial = !live && (await linkHasTrial(env.DB, c.userId));
    return answer({
      url,
      amountUsd: usd,
      note: live
        ? `Give the founder this link: their billing page with ${money(usd)} a month filled in; their click there changes it from the next charge.`
        : `Give the founder this link: straight to Stripe's checkout for ${money(usd)} a month (signed in); nothing starts until they confirm there. ${trial ? `First charge after ${MONTHLY.trialDays} days, or when the $${MONTHLY.bonusUsd} bonus (on their first card) is used up.` : "First charge at checkout."} Credit stays valid ${expiryRule(env).validMonths} months; they can lower, pause or stop it any time.`
    });
  }
  const out = await changeMonthly(env, c.userId, op === "lower" ? { lower: cents! } : op);
  if (!out.ok) return fail(out.error);
  const after = await monthlyView(env.DB, c.userId, c.origin);
  return answer({ monthlyTopUp: after, note: out.text });
}

// ---------- The confirm link ----------

export async function makeLink(
  db: D1Database,
  c: Pick<WalletCaller, "userId" | "grantId" | "origin">,
  o: { kind: WalletLink["what"]; companyId: string | null; cents: number }
): Promise<{ url: string } | { error: string }> {
  if (!c.grantId) return { error: "No confirm link from here." };
  if (!(await reserveDailyLimit(db, `wallet_links:${c.grantId}`, LINKS_PER_DAY))) return { error: `This connection made ${LINKS_PER_DAY} confirm links today, the most a day (UTC).` };
  const payload: WalletLink = { what: o.kind, cents: o.cents };
  const token = await issueToken(db, "wallet-link", { user: c.userId, grant: c.grantId, company: o.companyId, payload }, WALLET_LINK_TTL_MS, "opwl_");
  return { url: c.origin + WALLET_LINK_PATH + token };
}

const pageOf = (title: string, message: string, status = 200) => new Response(deleteMessagePageHTML(title, message), { status, headers: CONSENT_HEADERS });

/** GET /mcp/wallet/<token>: the confirm page for the signed-in founder it
 *  was made for. POST decision=confirm|reject: the click (one use). */
export async function handleWalletLink(request: Request, env: Env, url: URL, auth: Auth): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return pageOf("Not here", "Open the link in your browser.", 405);
  const token = url.pathname.slice(WALLET_LINK_PATH.length);
  if (!TOKEN.test(token)) return pageOf("Unknown link", "This confirm link doesn't exist. Ask your agent for a new one.", 404);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    if (request.method === "POST") return pageOf("Signed out", "Sign in, then open the link again.", 401);
    return signInRedirect(request, url.pathname);
  }
  return walletPage(request, env, url, await hashOf(token), session.user.id);
}

/** The page and its click for a link's hash, for the founder: signed in, or
 *  by their yes in the chat (mcp/confirm-in-chat.ts, the only other caller). */
export async function walletPage(request: Request, env: Env, url: URL, hash: string, userId: string): Promise<Response> {
  const now = Date.now();
  const why = async () => {
    const row = await findToken(env.DB, "wallet-link", hash);
    if (!row || row.user_id !== userId) return pageOf("Unknown link", "This confirm link doesn't exist, or it is for another account.", 404);
    if (row.used_at) return pageOf("Link used", "This confirm link was used already: each works once.", 410);
    return pageOf("Link expired", `Confirm links work ${MINUTES} minutes. Ask your agent for a new one.`, 410);
  };
  const row = await peekToken<WalletLink>(env.DB, "wallet-link", hash, { user: userId }, now);
  if (!row) return why();
  const link = { kind: row.payload.what as string, cents: row.payload.cents, company_id: row.company_id };
  const grant = await liveGrant(env.DB, row.grant_id ?? "");
  if (!grant || grant.user_id !== userId) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  let company: { id: string; name: string } | null = null;
  if (link.kind === "cap" || link.kind === "computer_limit") {
    company = await env.DB.prepare(`SELECT id, name FROM "company" WHERE id = ? AND user_id = ?`).bind(link.company_id, userId).first<{ id: string; name: string }>();
    if (!company) return pageOf("Not yours", "This company was deleted, or it isn't yours.", 404);
  } else if (link.kind !== "recharge_max" && link.kind !== "purchase_limit" && link.kind !== "month_limit" && link.kind !== "auto_on") return pageOf("Unknown link", "This confirm link doesn't exist.", 404);
  const amount = money(link.cents / 100);
  const limitView =
    link.kind === "purchase_limit"
      ? {
          title: `Let your AI buy for up to ${amount} at a time?`,
          lines: [`Your agent asked to raise the most one purchase it makes on its own (a domain, a phone number) may cost to ${amount}.`, "Above it, you confirm each purchase yourself. Every purchase sends you a receipt. You can lower it any time."],
          confirm: `Allow ${amount} per purchase`
        }
      : link.kind === "month_limit"
        ? {
            title: `Let your AI buy for up to ${amount} a month?`,
            lines: [`Your agent asked to raise your monthly spending limit to ${amount}: everything your account spends in a month (usage from the wallet and what your agent buys on your card), and the most auto-recharge charges in a month.`, "Every purchase sends you a receipt. You can lower it any time."],
            confirm: `Allow ${amount} a month`
          }
        : link.kind === "auto_on"
          ? {
              title: "Turn on auto-recharge?",
              lines: [
                `When your wallet runs low, your saved card is charged ${amount} at a time, within your monthly spending limit.`,
                "With it on, your AI may also buy domains and phone numbers on your card within your limits, with a receipt for each. You can turn it off any time on your billing page."
              ],
              confirm: "Turn on"
            }
          : null;
  const payer = link.kind === "computer_limit" ? (await paidByOthers(env, userId)).get(company!.id) : undefined;
  const view = limitView
    ? limitView
    : link.kind === "computer_limit"
    ? {
        title: `Let ${company!.name}'s computer cost up to ${amount} a month?`,
        lines: [
          `Your agent asked to raise the most the cloud computer of ${company!.name} may cost in a month to ${amount} ($${COMPUTER_USD_PER_MINUTE.toFixed(2)} for each minute it is on).`,
          `It is paid from ${payer ? `the wallet of ${payer}, who pays for this company,` : "your prepaid wallet"} within the other limits. You can lower it any time.`
        ],
        confirm: `Raise to ${amount}`
      }
    : company
    ? {
        title: `Let your wallet pay up to ${amount} a month for ${company.name}?`,
        lines: [
          `Your agent asked to raise the wallet cap of ${company.name} to ${amount} a month.`,
          "Above the included amount, its apps' use is paid from your prepaid wallet, up to this cap each month. You can lower it any time."
        ],
        confirm: `Raise to ${amount}`
      }
    : {
        title: `Allow auto-recharge up to ${amount} a month?`,
        lines: [
          `Your agent asked to raise the most auto-recharge may charge your saved card in a month to ${amount}.`,
          "Auto-recharge only charges when your wallet runs low, one charge at a time. A failed charge turns it off."
        ],
        confirm: `Allow ${amount} a month`
      };
  if (request.method === "GET") return new Response(walletConfirmPageHTML(view, url.pathname), { headers: CONSENT_HEADERS });

  const body = await request.text().catch(() => "");
  const decision = body.length <= 2000 ? new URLSearchParams(body).get("decision") : null;
  if (decision !== "confirm" && decision !== "reject") return pageOf("Nothing done", "Click Confirm or Keep it on the page.", 400);
  if (!(await takeToken(env.DB, "wallet-link", hash, { user: userId }, now))) return why();
  if (decision === "reject") return pageOf("Nothing changed", "Your agent sees nothing changed.");
  if (link.kind === "purchase_limit" || link.kind === "month_limit") {
    await setSpendLimit(env.DB, userId, link.kind === "purchase_limit" ? "purchase" : "month", link.cents, Date.now(), true);
    return pageOf("Allowed", link.kind === "purchase_limit" ? `Your AI may now buy for up to ${amount} at a time.` : `Your monthly spending limit is now ${amount}.`);
  }
  if (link.kind === "auto_on") {
    await setAutoRecharge(env.DB, userId, { on: true });
    return pageOf("Turned on", "Auto-recharge is on.");
  }
  if (company && link.kind === "computer_limit") {
    await (companyDo(env, company.id) as unknown as { computerDoor(op: "limit", a: { usd: number }): Promise<unknown> }).computerDoor("limit", { usd: link.cents / 100 });
    return pageOf("Raised", `The computer of ${company.name} may now cost up to ${amount} a month.`);
  }
  if (company) {
    await setCompanyCap(env.DB, userId, company.id, link.cents);
    await notifyCompanies(env, userId, company.id);
    return pageOf("Raised", `The wallet now pays up to ${amount} a month for ${company.name}.`);
  }
  await setAutoRecharge(env.DB, userId, { monthMaxCents: link.cents });
  return pageOf("Allowed", `Auto-recharge may now charge up to ${amount} a month.`);
}
