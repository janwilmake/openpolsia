// The paywalls (one place, so every tool says the same).
//
// A tool that refuses or degrades for the gate adds paywall(feature) to its
// answer: { error, paywall: "payments" }. The MCP endpoint (mcp.ts) turns
// that marker into the hint the agent relays (expandPaywall: cardHint), for
// this founder and connection, and records the hit for the funnel
// (funnel_event, trial-funnel.ts). Pricing v3 (pricing.ts): no plan and no
// trial; what a free account without a card can't do waits for a saved
// card with a monthly top-up or auto-recharge (the abuse gate). Who sees what:
// - the owner: how to add the card (CARD_HOW) and an offer to ask once;
// - someone in the team who isn't the owner: ask the owner;
// - ChatGPT (mcp-chatgpt.ts): the why and the pricing page only, no link
//   to pay and no sales instruction (OpenAI's review rules);
// - an unclaimed agent trial (mcp-trial.ts): its claim link first.
// The text is the same on both brands (no brand name in it; links on the
// connection's own host).
import type { McpCallAnswer } from "../mcp/mcp-tools";
import { pricingUrl, type NoMoneyApp } from "../mcp/mcp-chatgpt";
import { CARD_HOW, CARD_WHY } from "./pricing";

export const TRIAL_DAYS = 3;
/** The plan's price in words when Stripe's can't be read: no amount, never a
 *  guess. The founder and the AI are told the price Stripe charges
 *  (stripe.ts planPriceText: $50 before the switch, $20 after). */
export const PLAN_PRICE = "the plan's monthly price per company (shown at checkout)";

/** Each paywall: one plain sentence the agent can say as it is. */
export const PAYWALL_WHY = {
  server_code: "Apps with code (index.js) need a saved card with a monthly top-up or auto-recharge.",
  database: "An app with its own database needs a saved card with a monthly top-up or auto-recharge.",
  payments: "Taking payments in an app needs a saved card with a monthly top-up or auto-recharge.",
  own_domain: "Your own domain needs a saved card with a monthly top-up or auto-recharge.",
  mail_domain: "Email on your own domain needs a saved card with a monthly top-up or auto-recharge.",
  more_apps: "More than three apps (the website is one) need a saved card with a monthly top-up or auto-recharge.",
  crons: "Scheduled jobs need a saved card with a monthly top-up or auto-recharge.",
  more_repos: "More than 2 Git repos need a saved card with a monthly top-up or auto-recharge.",
  storage: "More than 100 MB of files needs a saved card with a monthly top-up or auto-recharge."
} as const;
export type PaywallFeature = keyof typeof PAYWALL_WHY;
export const PAYWALL_FEATURES = Object.keys(PAYWALL_WHY) as PaywallFeature[];
export const isPaywallFeature = (v: unknown): v is PaywallFeature => typeof v === "string" && Object.prototype.hasOwnProperty.call(PAYWALL_WHY, v);

/** The marker a tool adds to its answer: mcp.ts expands it. */
export const PAYWALL_KEY = "paywall";
export const paywall = (feature: PaywallFeature) => ({ [PAYWALL_KEY]: feature }) as { paywall: PaywallFeature };
/** A refusal for the gate: the why, what still works (optional), and the marker. */
export const paywallError = (feature: PaywallFeature, instead = "") => ({ error: instead ? `${PAYWALL_WHY[feature]} ${instead}` : PAYWALL_WHY[feature], ...paywall(feature) });

/** Had the founder a subscription or a trial before (our side: a status
 *  other than none, a subscription id, or a trial or payment in the
 *  funnel)? Checkout also asks Stripe (mcp-account.ts checkoutFor). A read
 *  that fails counts as not used: Checkout's own check still holds. */
export async function trialUsedOf(db: D1Database, userId: string): Promise<boolean> {
  try {
    const b = await db
      .prepare(`SELECT 1 AS x FROM user_billing WHERE user_id = ? AND (COALESCE(subscription_status, 'none') NOT IN ('none', '') OR stripe_subscription_id IS NOT NULL)`)
      .bind(userId)
      .first();
    if (b) return true;
  } catch {}
  try {
    return !!(await db.prepare(`SELECT 1 AS x FROM funnel_event WHERE user_id = ? AND kind IN ('trial_started', 'paid') LIMIT 1`).bind(userId).first());
  } catch {
    return false;
  }
}

export interface PlanState {
  /** user_billing.subscription_status ('none' without a row) */
  status: string;
  /** Set while the subscription is trialing */
  trialEndsAt: string | null;
  /** This company is one the plan covers (company.active = 1) */
  covered: boolean;
  /** Had a subscription or a trial before: no second trial */
  trialUsed?: boolean;
}

/** When the founder's trial ends (user_billing.trial_ends_at, migration
 *  0063), or null: not trialing, or the column isn't there yet (a deploy
 *  before the migration reads as "no trial", never as an error). */
export async function trialEndsAtOf(db: D1Database, userId: string): Promise<string | null> {
  try {
    const r = await db
      .prepare(`SELECT trial_ends_at FROM user_billing WHERE user_id = ? AND subscription_status = 'active'`)
      .bind(userId)
      .first<{ trial_ends_at: string | null }>();
    return r?.trial_ends_at || null;
  } catch {
    return null;
  }
}

/** The founder's plan and whether it covers this company. */
export async function planState(db: D1Database, userId: string, companyId: string | null): Promise<PlanState> {
  const r = await db
    .prepare(
      `SELECT b.subscription_status AS status, c.active AS active
         FROM (SELECT 1) LEFT JOIN user_billing b ON b.user_id = ?1 LEFT JOIN "company" c ON c.id = ?2 AND c.user_id = ?1`
    )
    .bind(userId, companyId)
    .first<{ status: string | null; active: number | null }>();
  const status = r?.status || "none";
  return { status, trialEndsAt: status === "active" ? await trialEndsAtOf(db, userId) : null, covered: r?.active === 1, trialUsed: await trialUsedOf(db, userId) };
}

/** The hint for a refusal: the card gate, for this founder and connection. */
export function cardHint(feature: PaywallFeature, o: { origin: string; noMoney?: NoMoneyApp | null; claimUrl?: string; notOwner?: boolean }): Record<string, unknown> {
  const why = PAYWALL_WHY[feature];
  if (o.claimUrl) {
    return { feature, why, claim: { link: o.claimUrl, note: "An agent trial: the founder keeps the company first with this link (sign in with Google, one click). Give them the link now." } };
  }
  if (o.notOwner) return { feature, why, askOwner: "The company's owner pays for it: tell the founder to ask the owner (members lists who) to add a card with auto-recharge." };
  if (o.noMoney === "Muse") return { feature, why: `This needs something the founder sets up on our website first: ${o.origin}.` };
  if (o.noMoney) return { feature, why, pricing: pricingUrl(o.origin) };
  return {
    feature,
    why,
    card: {
      how: CARD_HOW,
      note: CARD_WHY
    },
    offer: "Ask the founder once, in two lines: what they want done and their budget a month, then propose the monthly top-up that fits (wallet monthlyTopUp \"propose\"; $50 when they have no view). If they say no, go on with what works without a card (the static website and its sign-up form)."
  };
}

/** The feature of an answer's paywall marker, or null. */
export function paywallOf(out: unknown): PaywallFeature | null {
  const v = out && typeof out === "object" && !Array.isArray(out) ? (out as Record<string, unknown>)[PAYWALL_KEY] : null;
  return isPaywallFeature(v) ? v : null;
}

/** A tool call's answer with its paywall marker expanded into the hint
 *  (mcp.ts), and the feature for the funnel; answers without one come
 *  back as they are. */
export async function expandPaywall(
  answer: McpCallAnswer,
  /** notOwner: the caller is in the team but isn't the owner (members.ts):
   *  no offer for them, only who to ask */
  o: { origin: string; noMoney?: NoMoneyApp | null; claimUrl?: string; notOwner?: boolean }
): Promise<{ answer: McpCallAnswer; feature: PaywallFeature | null }> {
  if ("unknownTool" in answer) return { answer, feature: null };
  const first = answer.content[0];
  if (!first || first.type !== "text" || !/"paywall":\s*"/.test(first.text)) return { answer, feature: null };
  let out: unknown;
  try {
    out = JSON.parse(first.text);
  } catch {
    return { answer, feature: null };
  }
  const feature = paywallOf(out);
  if (!feature) return { answer, feature: null };
  const rec = { ...(out as Record<string, unknown>), [PAYWALL_KEY]: cardHint(feature, o) };
  return { answer: { ...answer, content: [{ type: "text", text: JSON.stringify(rec, null, 1) }, ...answer.content.slice(1)] }, feature };
}

// ---------- The funnel's events ----------

export type FunnelKind = "site_live" | "paywall" | "checkout" | "trial_started" | "paid" | "cancelled" | "start_ai" | "start_install";

/** One funnel step for a founder (funnel_event: first and last time, and
 *  how often). backfill: only an earlier first time counts, not a hit.
 *  Never throws: the funnel must not break what it measures. */
export async function recordFunnel(
  db: D1Database,
  userId: string,
  kind: FunnelKind,
  o: { feature?: string; companyId?: string | null; at?: string; backfill?: boolean } = {}
): Promise<void> {
  if (!userId) return;
  const at = o.at || new Date().toISOString();
  try {
    await db
      .prepare(
        `INSERT INTO funnel_event (user_id, kind, feature, company_id, first_at, last_at, hits) VALUES (?1, ?2, ?3, ?4, ?5, ?5, 1)
         ON CONFLICT(user_id, kind, feature) DO UPDATE SET
           first_at = MIN(first_at, excluded.first_at),
           last_at = MAX(last_at, excluded.last_at),
           hits = hits + ?6,
           company_id = COALESCE(company_id, excluded.company_id)`
      )
      .bind(userId, kind, String(o.feature || "").slice(0, 40), o.companyId || null, at, o.backfill ? 0 : 1)
      .run();
  } catch (e) {
    console.error("funnel event not recorded", kind, String(e).slice(0, 160));
  }
}

// ---------- Trial status (whoami, overview) ----------

/** "trial ends in 31 hours" (at least 1), or null when not trialing. */
export function trialEndsIn(trialEndsAt: string | null, now = Date.now()): string | null {
  if (!trialEndsAt) return null;
  const ms = Date.parse(trialEndsAt) - now;
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "trial ends now";
  const hours = Math.max(1, Math.round(ms / 3_600_000));
  return `trial ends in ${hours} hour${hours === 1 ? "" : "s"}`;
}
