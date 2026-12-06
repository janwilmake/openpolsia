// The wallet's MCP tools (account tools: run in the worker, mcp-account.ts
// passes them here) and the confirm link for raises.
//
// - wallet: the balance, this month per company, auto-recharge, the recent
//   ledger.
// - topUpLink: a Stripe Checkout link for the founder (wallet-stripe.ts);
//   credit arrives with the webhook, never from here.
// - setWalletCap: a company's monthly wallet cap. Lowering (or the same)
//   is at once; raising is a confirm link the founder opens signed in.
// - autoRecharge: on or off, threshold, amount at once; raising the monthly
//   maximum of recharges is a confirm link.
// The link: /mcp/wallet/<token>, one use, WALLET_LINK_TTL_MS, only its
// SHA-256 stored (wallet_confirm_link, migration 0055), for the signed-in
// founder it was made for; the POST (same-origin only, worker.ts
// isCrossSiteWrite) needs the connection that made it still live and, for a
// cap, the company still theirs. As with live Stripe writes
// (stripe-approval-link.ts), a tool call can't tell the founder's own
// words from the model's, so what raises how much money can move waits for
// a click. Hidden from ChatGPT connections like billing (mcp-chatgpt.ts).
import { googleSignInRedirect, type Auth } from "../../platform/auth";
import { reserveDailyLimit } from "../../platform/caps";
import { b64url, sha256Hex } from "../../platform/encode";
import { liveGrant } from "../../mcp/mcp-oauth";
import { linkSite } from "../../platform/brand";
import { lastReconciledAt, raiseAllowed, USAGE_CAPS } from "../../platform/usage";
import { CONSENT_HEADERS, deleteMessagePageHTML, walletConfirmPageHTML } from "../../mcp/pages/mcp-consent";
import { WALLET, companyCap, money, setAutoRecharge, setCompanyCap, walletSettings, walletView } from "./wallet";
import { CREDIT_TERMS, notifyCompanies, walletStripe } from "./wallet-stripe";
import type { McpCallAnswer, McpToolDef } from "../../mcp/mcp-tools";
import type { Env } from "../../platform/types";

export const WALLET_LINK_PATH = "/mcp/wallet/";
export const WALLET_LINK_TTL_MS = 15 * 60_000;
const LINKS_PER_DAY = 50;
const TOP_UP_LINKS_PER_DAY = 30;
const TOKEN = /^opwl_[A-Za-z0-9_-]{43}$/;
const MINUTES = WALLET_LINK_TTL_MS / 60_000;
const hashOf = (token: string) => sha256Hex("wallet-link:" + token);

export const WALLET_TOOLS: McpToolDef[] = [
  {
    name: "wallet",
    description:
      "The founder's usage wallet: prepaid credit (USD, one for all their companies) that pays what apps use above the $" + USAGE_CAPS.paid + " a month each paid company includes. Balance, this month per company (included used, wallet used, wallet cap), auto-recharge, recent ledger.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    name: "topUpLink",
    description: `A Stripe Checkout link for the founder to add credit to the wallet. amount: USD, ${WALLET.topUpMin} to ${WALLET.topUpMax}. saveCard: true keeps the card for autoRecharge. Only a link: the founder pays on Stripe's page, the credit arrives when Stripe confirms it.`,
    inputSchema: {
      type: "object",
      properties: { amount: { type: "number", minimum: WALLET.topUpMin, maximum: WALLET.topUpMax, description: "USD" }, saveCard: { type: "boolean" } },
      required: ["amount"],
      additionalProperties: false
    }
  },
  {
    name: "setWalletCap",
    description: `The most the wallet pays for one company's apps in a month (USD, 0 to ${WALLET.capMax}; default ${WALLET.capDefault}). Lowering is at once; raising gives a confirm link for the founder.`,
    inputSchema: {
      type: "object",
      properties: { company: { type: "string", description: "Slug or id" }, amount: { type: "number", minimum: 0, maximum: WALLET.capMax, description: "USD a month" } },
      required: ["company", "amount"],
      additionalProperties: false
    }
  },
  {
    name: "autoRecharge",
    description: `Auto-recharge with the card a top-up saved (topUpLink saveCard): when the available credit falls below \`below\` (default $${WALLET.autoBelow}), charge \`amount\` (default $${WALLET.autoAmount}), at most \`monthMax\` a month (default $${WALLET.autoMonthMax}, up to $${WALLET.autoMonthMaxLimit}). Off by default. Raising monthMax gives a confirm link for the founder.`,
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
  "Wallet spending is paused for now: the daily check of app usage against Cloudflare's own numbers isn't running, so apps stop at their included amount. Credit added now stays in the wallet.";

/** A wallet tool, or null when name isn't one. */
export async function runWalletTool(env: Env, c: WalletCaller, name: string, a: Record<string, any>): Promise<McpCallAnswer | null> {
  if (!WALLET_TOOL_NAMES.includes(name)) return null;
  const db = env.DB;
  switch (name) {
    case "wallet": {
      const view = await walletView(db, c.userId, { allowed: await spendingOn(env) });
      return answer({ ...view, ...(view.balanceUsd <= 0 ? { next: "topUpLink gives the founder a link to add credit." } : {}) });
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
      const url = await walletStripe.topUpSession(env, { customer, cents, userId: c.userId, saveCard: a.saveCard === true, returnUrl: c.origin + "/dashboard", brand });
      return answer({
        url,
        amountUsd: cents / 100,
        ...(a.saveCard === true ? { saveCard: true } : {}),
        note: `Give the founder this link: Stripe's own checkout page. Nothing is charged until they pay there; the credit arrives when Stripe confirms the payment. ${CREDIT_TERMS(brand)}`,
        ...((await spendingOn(env)) ? {} : { spending: PAUSED })
      });
    }

    case "setWalletCap": {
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
      await setAutoRecharge(db, c.userId, { on: a.on, belowCents: below, amountCents: amount, monthMaxCents: raise ? undefined : monthMax });
      const link = raise ? await makeLink(db, c, { kind: "recharge_max", companyId: null, cents: monthMax! }) : null;
      if (link && "error" in link) return fail(link.error);
      const after = await walletSettings(db, c.userId);
      return answer({
        on: after.autoOn,
        belowUsd: after.belowCents / 100,
        amountUsd: after.amountCents / 100,
        monthMaxUsd: maxAfter / 100,
        card: after.card,
        ...(after.autoOn && !after.paymentMethod ? { needsCard: "No saved card yet: a top-up with saveCard: true (topUpLink) saves one; auto-recharge starts after it." } : {}),
        ...(link ? { url: link.url, expiresInMinutes: MINUTES, note: `Give the founder this link to raise the monthly maximum to ${money(monthMax! / 100)} (signed in, ${MINUTES} minutes, once). Until then it stays ${money(maxAfter / 100)}.` } : {})
      });
    }
  }
  return null;
}

// ---------- The confirm link ----------

async function makeLink(
  db: D1Database,
  c: WalletCaller,
  o: { kind: "cap" | "recharge_max"; companyId: string | null; cents: number }
): Promise<{ url: string } | { error: string }> {
  if (!c.grantId) return { error: "No confirm link from here." };
  if (!(await reserveDailyLimit(db, `wallet_links:${c.grantId}`, LINKS_PER_DAY))) return { error: `This connection made ${LINKS_PER_DAY} confirm links today, the most a day (UTC).` };
  const token = "opwl_" + b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await db
    .prepare(`INSERT INTO wallet_confirm_link (token_hash, grant_id, user_id, kind, company_id, cents, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), c.grantId, c.userId, o.kind, o.companyId, o.cents, new Date(now).toISOString(), now + WALLET_LINK_TTL_MS)
    .run();
  return { url: c.origin + WALLET_LINK_PATH + token };
}

/** The daily cron: links a day past their end go. */
export async function pruneWalletLinks(db: D1Database): Promise<void> {
  await db.prepare(`DELETE FROM wallet_confirm_link WHERE expires_at < ?`).bind(Date.now() - 86400_000).run();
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
    return (await googleSignInRedirect(auth, request, url.pathname)) || pageOf("Can't sign in", "Sign-in isn't available right now.", 503);
  }
  const userId = session.user.id;
  const hash = await hashOf(token);
  const now = Date.now();
  const why = async () => {
    const row = await env.DB.prepare(`SELECT user_id, used_at FROM wallet_confirm_link WHERE token_hash = ?`).bind(hash).first<{ user_id: string; used_at: number | null }>();
    if (!row || row.user_id !== userId) return pageOf("Unknown link", "This confirm link doesn't exist, or it is for another account.", 404);
    if (row.used_at) return pageOf("Link used", "This confirm link was used already: each works once.", 410);
    return pageOf("Link expired", `Confirm links work ${MINUTES} minutes. Ask your agent for a new one.`, 410);
  };
  const link = await env.DB.prepare(
    `SELECT grant_id, kind, company_id, cents FROM wallet_confirm_link WHERE token_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at > ?`
  )
    .bind(hash, userId, now)
    .first<{ grant_id: string; kind: string; company_id: string | null; cents: number }>();
  if (!link) return why();
  const grant = await liveGrant(env.DB, link.grant_id);
  if (!grant || grant.user_id !== userId) return pageOf("Connection revoked", "The agent that made this link was disconnected, so the link no longer works.", 410);
  let company: { id: string; name: string } | null = null;
  if (link.kind === "cap") {
    company = await env.DB.prepare(`SELECT id, name FROM "company" WHERE id = ? AND user_id = ?`).bind(link.company_id, userId).first<{ id: string; name: string }>();
    if (!company) return pageOf("Not yours", "This company was deleted, or it isn't yours.", 404);
  } else if (link.kind !== "recharge_max") return pageOf("Unknown link", "This confirm link doesn't exist.", 404);
  const amount = money(link.cents / 100);
  const view = company
    ? {
        title: `Let your wallet pay up to ${amount} a month for ${company.name}?`,
        lines: [
          `Your agent asked to raise the wallet cap of ${company.name} to ${amount} a month.`,
          "Above the amount the plan includes, its apps' use is paid from your prepaid wallet, up to this cap each month. You can lower it any time."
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
  const used = await env.DB.prepare(`UPDATE wallet_confirm_link SET used_at = ?1 WHERE token_hash = ?2 AND user_id = ?3 AND used_at IS NULL AND expires_at > ?1 RETURNING kind`)
    .bind(now, hash, userId)
    .first<{ kind: string }>();
  if (!used) return why();
  if (decision === "reject") return pageOf("Nothing changed", "Your agent sees nothing changed.");
  if (company) {
    await setCompanyCap(env.DB, userId, company.id, link.cents);
    await notifyCompanies(env, userId, company.id);
    return pageOf("Raised", `The wallet now pays up to ${amount} a month for ${company.name}.`);
  }
  await setAutoRecharge(env.DB, userId, { monthMaxCents: link.cents });
  return pageOf("Allowed", `Auto-recharge may now charge up to ${amount} a month.`);
}
