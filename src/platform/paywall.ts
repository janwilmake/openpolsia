// The paywalls and the trial offer (one place, so every tool says the same).
//
// A tool that refuses or degrades for the plan adds paywall(feature) to its
// answer: { error, paywall: "payments" }. The MCP endpoint (mcp.ts) turns
// that marker into the hint the agent relays (expandPaywall), for this
// founder and connection, and records the hit for the funnel
// (funnel_event, trial-funnel.ts):
//
//   paywall: {
//     feature: "payments",
//     why: "Taking payments in an app needs the Company plan.",
//     trial: { link: "<origin>/billing?start=trial&from=payments", days: 3, price: "$50 a month per company" },
//     offer: "Offer the founder the 3-day free trial now: ..."
//   }
//
// The link is the founder's stable billing page (no Stripe call per hit):
// opened signed in, ?start=trial (or ?start=subscribe) goes straight to a
// fresh Stripe Checkout session (mcp-account.ts handleBillingPage). One
// 3-day trial per founder (Jan, 6 December 2026): a founder who had a
// subscription or a trial before (trialUsedOf here; Checkout also asks
// Stripe) gets the plan without a trial. Who sees what:
// - no subscription, never had one: the trial offer;
// - no subscription now, had one or a trial before: subscribe at the plan's price;
// - a subscription whose last payment failed (past_due, unpaid): the
//   billing page to fix the card, no new checkout;
// - a subscriber whose plan doesn't cover this company: activateCompany or
//   billing companies;
// - ChatGPT (mcp-chatgpt.ts): the why and the pricing page only, no link
//   to pay and no sales instruction (OpenAI's review rules);
// - an unclaimed agent trial (mcp-trial.ts): its claim link first; billing
//   is locked until the founder keeps the company.
// The text is the same on both brands (no brand name in it; links on the
// connection's own host).
import type { McpCallAnswer } from "../mcp/mcp-tools";
import { billingUrl, pricingUrl } from "../mcp/mcp-chatgpt";
import { CARD_HOW, CARD_WHY } from "./pricing";

export const TRIAL_DAYS = 3;
/** The plan's price in words when Stripe's can't be read: no amount, never a
 *  guess. The founder and the AI are told the price Stripe charges
 *  (stripe.ts planPriceText: $50 before the switch, $20 after). */
export const PLAN_PRICE = "the plan's monthly price per company (shown at checkout)";

/** Each paywall: one plain sentence the agent can say as it is. */
export const PAYWALL_WHY = {
  server_code: "Apps with code (index.js) need the Company plan.",
  database: "An app with its own database needs the Company plan.",
  payments: "Taking payments in an app needs the Company plan.",
  own_domain: "Your own domain needs the Company plan.",
  mail_domain: "Email on your own domain needs the Company plan.",
  more_apps: "More than one app besides the website needs the Company plan.",
  crons: "Scheduled jobs need the Company plan.",
  more_repos: "More than 2 Git repos need the Company plan.",
  storage: "More than 100 MB of files needs the Company plan."
} as const;
export type PaywallFeature = keyof typeof PAYWALL_WHY;

/** Pricing v3 (pricing.ts): no plan; what a free account without a card
 *  can't do waits for a saved card with auto-recharge (the abuse gate).
 *  expandPaywall puts these in place of PAYWALL_WHY. */
export const PAYWALL_WHY_V3: Record<PaywallFeature, string> = {
  server_code: "Apps with code (index.js) need a saved card with a monthly top-up or auto-recharge.",
  database: "An app with its own database needs a saved card with a monthly top-up or auto-recharge.",
  payments: "Taking payments in an app needs a saved card with a monthly top-up or auto-recharge.",
  own_domain: "Your own domain needs a saved card with a monthly top-up or auto-recharge.",
  mail_domain: "Email on your own domain needs a saved card with a monthly top-up or auto-recharge.",
  more_apps: "More than one app besides the website needs a saved card with a monthly top-up or auto-recharge.",
  crons: "Scheduled jobs need a saved card with a monthly top-up or auto-recharge.",
  more_repos: "More than 2 Git repos need a saved card with a monthly top-up or auto-recharge.",
  storage: "More than 100 MB of files needs a saved card with a monthly top-up or auto-recharge."
};
export const PAYWALL_FEATURES = Object.keys(PAYWALL_WHY) as PaywallFeature[];
export const isPaywallFeature = (v: unknown): v is PaywallFeature => typeof v === "string" && Object.prototype.hasOwnProperty.call(PAYWALL_WHY, v);

/** What the trial unlocks, in one line (whoami, the offer). */
export const TRIAL_UNLOCKS = "apps with code and a database, payments in apps, your own domain and email on it, up to 10 apps, scheduled jobs";
/** What stops when a trial ends unpaid (whoami, overview). */
export const TRIAL_END_STOPS =
  "If the founder cancels or the payment fails, the company goes back to the free plan: apps with code, their databases and scheduled jobs pause (the website stays online as static files, sign-ups keep saving), and the own domain and email on it are removed.";

/** The marker a tool adds to its answer: mcp.ts expands it. */
export const PAYWALL_KEY = "paywall";
export const paywall = (feature: PaywallFeature) => ({ [PAYWALL_KEY]: feature }) as { paywall: PaywallFeature };
/** A refusal for the plan: the why, what still works (optional), and the marker. */
export const paywallError = (feature: PaywallFeature, instead = "") => ({ error: instead ? `${PAYWALL_WHY[feature]} ${instead}` : PAYWALL_WHY[feature], ...paywall(feature) });

/** The founder's trial link (their billing page, which makes the Checkout session on click). */
export const trialLink = (origin: string, from?: string) => `${origin}/billing?start=trial${from && isPaywallFeature(from) ? `&from=${from}` : ""}`;
/** The same for a founder whose trial is used: Checkout without a trial. */
export const subscribeLink = (origin: string, from?: string) => `${origin}/billing?start=subscribe${from && isPaywallFeature(from) ? `&from=${from}` : ""}`;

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

/** The Company plan's offer for a founder on the free plan: the trial
 *  (never had one) or the plan itself (whoami, createCompany). */
export function planOffer(origin: string, trialUsed: boolean, from?: string, price = PLAN_PRICE): Record<string, unknown> {
  return trialUsed ? { link: subscribeLink(origin, from), price } : { link: trialLink(origin, from), days: TRIAL_DAYS, price };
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

/** The hint for one paywall, for this founder and connection. */
export function paywallHint(feature: PaywallFeature, plan: PlanState, o: { origin: string; chatgpt?: boolean; claimUrl?: string; price?: string }): Record<string, unknown> {
  const price = o.price || PLAN_PRICE;
  const why = PAYWALL_WHY[feature];
  // An agent trial nobody claimed yet: keeping the company comes first
  if (o.claimUrl) {
    return { feature, why, claim: { link: o.claimUrl, note: "An agent trial: the founder keeps the company first with this link (sign in with Google, one click). After that, the Company plan can be started. Give them the link now." } };
  }
  if (o.chatgpt) return { feature, why, plans: pricingUrl(o.origin) };
  if (plan.status === "active") {
    return { feature, why, inactive: "The founder's plan doesn't cover this company now: activateCompany (with replace), or billing companies to add it." };
  }
  if (plan.status === "past_due" || plan.status === "unpaid") {
    return { feature, why, fix: { link: billingUrl(o.origin), note: "The plan's last payment failed: give the founder this link to update their card; then it works again." } };
  }
  // One trial per founder: after one, the plan itself
  if (plan.trialUsed) {
    return {
      feature,
      why,
      subscribe: { link: subscribeLink(o.origin, feature), price },
      offer: `Offer the founder the Company plan now, in two lines: what it unlocks for this step and the link (subscribe: ${price}; their free trial was used). If they say no, go on with what works on the free plan.`
    };
  }
  return {
    feature,
    why,
    trial: { link: trialLink(o.origin, feature), days: TRIAL_DAYS, price },
    offer: `Offer the founder the ${TRIAL_DAYS}-day free trial now, in two lines: what it unlocks for this step and the link (card at checkout, nothing charged if they cancel within ${TRIAL_DAYS} days, then ${price}). If they say no, go on with what works on the free plan.`
  };
}

/** Pricing v3's hint for a refusal: the card gate, for this founder and connection. */
export function cardHint(feature: PaywallFeature, o: { origin: string; chatgpt?: boolean; claimUrl?: string; notOwner?: boolean }): Record<string, unknown> {
  const why = PAYWALL_WHY_V3[feature];
  if (o.claimUrl) {
    return { feature, why, claim: { link: o.claimUrl, note: "An agent trial: the founder keeps the company first with this link (sign in with Google, one click). Give them the link now." } };
  }
  if (o.notOwner) return { feature, why, askOwner: "The company's owner pays for it: tell the founder to ask the owner (members lists who) to add a card with auto-recharge." };
  if (o.chatgpt) return { feature, why, pricing: pricingUrl(o.origin) };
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
  /** userId: the company's owner (the plan is theirs); notOwner: the
   *  caller is in the team but isn't the owner (members.ts): no offer for
   *  them, only who to ask */
  o: { db: D1Database; userId: string; companyId: string | null; origin: string; chatgpt?: boolean; claimUrl?: string; notOwner?: boolean; price?: () => Promise<string>; v3?: boolean }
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
  // Pricing v3: the card gate instead of the plan (no trial, no price)
  if (o.v3) {
    const rec = { ...(out as Record<string, unknown>) };
    if (typeof rec.error === "string") rec.error = rec.error.replace(PAYWALL_WHY[feature], PAYWALL_WHY_V3[feature]);
    rec[PAYWALL_KEY] = cardHint(feature, o);
    return { answer: { ...answer, content: [{ type: "text", text: JSON.stringify(rec, null, 1) }, ...answer.content.slice(1)] }, feature };
  }
  const hint = o.notOwner
    ? { feature, why: PAYWALL_WHY[feature], askOwner: "This needs the Company plan, which the company's owner holds: tell the founder to ask the owner (members lists who)." }
    : await (async () => {
        const plan = await planState(o.db, o.userId, o.companyId).catch((): PlanState => ({ status: "none", trialEndsAt: null, covered: false }));
        // The price Stripe charges, read only for a paywall
        const price = o.price ? await o.price().catch(() => undefined) : undefined;
        return paywallHint(feature, plan, { ...o, price });
      })();
  const text = JSON.stringify({ ...(out as Record<string, unknown>), [PAYWALL_KEY]: hint }, null, 1);
  return { answer: { ...answer, content: [{ type: "text", text }, ...answer.content.slice(1)] }, feature };
}

// ---------- The funnel's events ----------

export type FunnelKind = "site_live" | "paywall" | "checkout" | "trial_started" | "paid" | "cancelled";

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

/** The three steps that make a trial stick, for day 1 of it. */
export function trialFirstDay(done: { ownDomain: boolean; testPayment: boolean; signup: boolean }) {
  return [
    { step: "Connect the founder's own domain to the website (setupDomain, then domainSteps).", done: done.ownDomain },
    { step: "A Stripe test payment on the website (the launch skill, test mode).", done: done.testPayment },
    { step: "A first real sign-up (share the live link: the grow skill).", done: done.signup }
  ];
}
