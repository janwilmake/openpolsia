// Active and inactive companies. A subscriber's plan covers
// subscribed_company_count companies: those are active (company.active = 1).
// The others are inactive: their website and apps stay online, but their
// app crons pause and the paid-only tools refuse. The founder chooses which
// companies are active (activateCompany over MCP, mcp-account.ts); swapping
// one for another is possible once a day. Users without a subscription
// keep the free plan and the flag is ignored.
//
// Filling a slot is always one conditional statement ("... AND fewer
// active companies than the plan covers"), checked through meta.changes, so
// two requests at once can never make more companies active than paid for.
//
// Pricing v3 (pricing.ts, PRICING_V3_FROM): no slots. Every company is
// active (isInactive is false), activateCompany has nothing to do, and the
// gate is the owner's: a running subscription or auto-charge ready
// (passesGate); an own domain needs neither (canOwnDomain).
import type { Env } from "./types";
import { autoChargeOf, pricingV3On } from "./pricing";

/** How often a founder can swap which company is active. */
export const SWITCH_INTERVAL_MS = 24 * 3600 * 1000;

export interface Plan {
  subscribed: boolean;
  /** Companies the plan covers */
  count: number;
  lastSwitchAt: string | null;
  /** Pricing v3 is on: companies are free, no slots */
  free?: boolean;
  /** Pricing v3: the owner's saved card with auto-recharge on */
  ready?: boolean;
}

/** The answer when someone asks to activate a company under pricing v3. */
export const NO_SLOTS = "Every company is active: companies are free, there are no plan slots any more.";

/** SQL: the number of active companies of user ?1 */
const ACTIVE_COUNT_SQL = `(SELECT COUNT(*) FROM "company" WHERE user_id = ?1 AND active = 1)`;
/** SQL: the number of companies user ?1's plan covers */
const PLAN_COUNT_SQL = `(SELECT COALESCE(subscribed_company_count, 0) FROM user_billing WHERE user_id = ?1)`;
/** SQL: the value of company.active for a new company of user ?1 */
export const NEW_COMPANY_ACTIVE_SQL = `(SELECT CASE WHEN b.subscription_status = 'active'
  THEN CASE WHEN ${ACTIVE_COUNT_SQL} < COALESCE(b.subscribed_company_count, 0) THEN 1 ELSE 0 END
  END FROM (SELECT 1) LEFT JOIN user_billing b ON b.user_id = ?1)`;

/** SQL: the value of company.active for a new company of user ?1, under
 *  the pricing in force: pricing v3, 1 (no slots: every company is active). */
export const newCompanyActiveSql = (env: { PRICING_V3_FROM?: string }): string => (pricingV3On(env) ? "1" : NEW_COMPANY_ACTIVE_SQL);

/** SQL: company `c` (its alias) is active, not paused for the plan.
 *  Pricing v3: every company (company.active is an old slot flag then:
 *  isInactive is false). Before: active = 1, or NULL (no plan). */
export const companyActiveSql = (env: { PRICING_V3_FROM?: string }, c = "c"): string => (pricingV3On(env) ? "1 = 1" : `(${c}.active IS NULL OR ${c}.active = 1)`);

export async function getPlan(env: Env, userId: string): Promise<Plan> {
  const b = await env.DB.prepare(
    `SELECT subscription_status, subscribed_company_count, last_company_switch_at FROM user_billing WHERE user_id = ?`
  )
    .bind(userId)
    .first<{ subscription_status: string; subscribed_company_count: number | null; last_company_switch_at: string | null }>();
  const free = pricingV3On(env);
  return {
    subscribed: b?.subscription_status === "active",
    count: b?.subscribed_company_count ?? 0,
    lastSwitchAt: b?.last_company_switch_at ?? null,
    ...(free ? { free, ready: (await autoChargeOf(env.DB, userId)).ready } : {})
  };
}

/** The owner passes the gate for what costs money or risks shared
 *  reputation (worker apps, phone, ads, email on an own domain): v3, a
 *  running subscription or auto-charge ready; before, the plan covering
 *  this company. */
export function passesGate(plan: Plan, company: { active?: number | null }): boolean {
  if (plan.free) return plan.subscribed || !!plan.ready;
  return plan.subscribed && !isInactive(plan, company);
}

/** An own domain on the website: v3, every company; before, the plan covering it. */
export function canOwnDomain(plan: Plan, company: { active?: number | null }): boolean {
  return plan.free ? true : plan.subscribed && !isInactive(plan, company);
}

/** When the next swap is possible (ISO), or null when it is possible now. */
export function nextSwitchAt(plan: Plan, now = Date.now()): string | null {
  if (!plan.lastSwitchAt) return null;
  const at = Date.parse(plan.lastSwitchAt) + SWITCH_INTERVAL_MS;
  return at > now ? new Date(at).toISOString() : null;
}

/** A subscriber's company that their plan doesn't cover right now. */
export function isInactive(plan: Plan, company: { active?: number | null }): boolean {
  return !plan.free && plan.subscribed && company.active !== 1;
}

/** Wake a company once it is active: crons paused for the plan get another look. */
export async function wakeCompany(env: Env, companyId: string): Promise<void> {
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId));
  await stub.fetch(new Request("https://do/wake", { method: "POST" })).catch((e) =>
    console.log("wake company failed", String(e).slice(0, 120))
  );
}

/** One statement: make the company active only while the plan has a free slot. */
function fillSlot(env: Env, userId: string, companyId: string, now: string): D1PreparedStatement {
  return env.DB.prepare(
    `UPDATE "company" SET active = 1, activated_at = ?3 WHERE id = ?2 AND user_id = ?1 AND (active IS NULL OR active != 1)
     AND ${ACTIVE_COUNT_SQL} < ${PLAN_COUNT_SQL}`
  ).bind(userId, companyId, now);
}

/**
 * Match the active companies to the plan's company count (after a checkout
 * or a quantity change, from the Stripe webhook).
 * - More active than covered: the most recently activated ones become
 *   inactive, and that counts as the day's swap (so a smaller plan and a
 *   bigger one again can't be used to swap more often).
 * - Free slots: inactive companies become active, first the one the founder
 *   added a slot for (user_billing.preferred_activate_id, cleared once slots
 *   were filled), then the oldest. The founder bought those slots, so
 *   filling them is what they expect.
 * Returns the companies it made active (and woke).
 */
export async function syncActiveCompanies(env: Env, userId: string, count: number): Promise<string[]> {
  // Pricing v3: no slots, nothing to pause or fill
  if (pricingV3On(env)) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, active, activated_at, created_at FROM "company" WHERE user_id = ? ORDER BY created_at ASC, id ASC`
  )
    .bind(userId)
    .all<{ id: string; active: number | null; activated_at: string | null; created_at: string }>();
  const now = new Date().toISOString();
  const active = results.filter((c) => c.active === 1);
  if (active.length > count) {
    const newestFirst = [...active].sort((a, b) =>
      (b.activated_at || b.created_at).localeCompare(a.activated_at || a.created_at)
    );
    const off = newestFirst.slice(0, active.length - Math.max(0, count)).map((c) => c.id);
    await env.DB.batch([
      ...off.map((id) => env.DB.prepare(`UPDATE "company" SET active = 0 WHERE id = ? AND user_id = ?`).bind(id, userId)),
      env.DB.prepare(`UPDATE user_billing SET last_company_switch_at = ? WHERE user_id = ?`).bind(now, userId),
    ]);
    return [];
  }
  if (active.length === count) return [];
  const pref = await env.DB.prepare(`SELECT preferred_activate_id FROM user_billing WHERE user_id = ?`)
    .bind(userId)
    .first<{ preferred_activate_id: string | null }>();
  const preferId = pref?.preferred_activate_id || null;
  const inactive = results.filter((c) => c.active !== 1);
  inactive.sort((a, b) => (a.id === preferId ? -1 : b.id === preferId ? 1 : 0));
  if (!inactive.length) return [];
  // Each fill re-checks the free slots, so the batch never overfills
  const out = await env.DB.batch(inactive.map((c) => fillSlot(env, userId, c.id, now)));
  if (preferId) {
    await env.DB.prepare(`UPDATE user_billing SET preferred_activate_id = NULL WHERE user_id = ? AND preferred_activate_id = ?`)
      .bind(userId, preferId)
      .run();
  }
  const woke: string[] = [];
  for (let i = 0; i < inactive.length; i++) {
    if (!out[i]?.meta.changes) continue;
    await wakeCompany(env, inactive[i].id);
    woke.push(inactive[i].id);
  }
  return woke;
}

/**
 * The plan is active (a checkout, or a subscription updated to active or
 * trialing, e.g. paid again after past_due): match the active companies to
 * it (syncActiveCompanies wakes the ones it activates), then wake every
 * other active company once. One of those may have paused work while the
 * plan lapsed, such as app crons (app-crons.ts), and kept its active flag,
 * so nothing else tells it the plan is back. /wake is idempotent: one D1
 * query and at most one /wake per active company (pricing v3: every
 * company is active, whatever its old flag says).
 */
export async function planActive(env: Env, userId: string, count: number): Promise<void> {
  const woke = new Set(await syncActiveCompanies(env, userId, count));
  const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ? ${pricingV3On(env) ? "" : "AND active = 1"}`)
    .bind(userId)
    .all<{ id: string }>();
  for (const c of results) if (!woke.has(c.id)) await wakeCompany(env, c.id);
}

/** Remember which company gets the next free slot (see syncActiveCompanies). */
export async function setPreferredActivation(env: Env, userId: string, companyId: string | null): Promise<void> {
  await env.DB.prepare(
    `UPDATE user_billing SET preferred_activate_id = (SELECT id FROM "company" WHERE id = ? AND user_id = ? AND (active IS NULL OR active != 1)) WHERE user_id = ?`
  )
    .bind(companyId, userId, userId)
    .run();
}

export type ActivateResult =
  | { ok: true; swapped: boolean; pausedCompanyId?: string }
  | { ok: false; status: number; error: string; nextSwitchAt?: string; needsReplace?: boolean };

/**
 * Make a subscriber's company active. With a free slot it just becomes
 * active. Otherwise `replaceCompanyId` (one of their active companies)
 * becomes inactive in its place, at most once a day.
 */
export async function activateCompany(env: Env, userId: string, companyId: string, replaceCompanyId?: string): Promise<ActivateResult> {
  const plan = await getPlan(env, userId);
  if (plan.free) return { ok: false, status: 400, error: NO_SLOTS };
  if (!plan.subscribed) return { ok: false, status: 400, error: "On the free plan all your companies are usable already." };
  const target = await env.DB.prepare(`SELECT id, active FROM "company" WHERE id = ? AND user_id = ?`)
    .bind(companyId, userId)
    .first<{ id: string; active: number | null }>();
  if (!target) return { ok: false, status: 404, error: "Not found" };
  if (target.active === 1) return { ok: true, swapped: false };

  const now = new Date();
  const nowIso = now.toISOString();
  // A free slot: one conditional statement, so it can't overfill
  const filled = await fillSlot(env, userId, companyId, nowIso).run();
  if (filled.meta.changes) {
    await wakeCompany(env, companyId);
    return { ok: true, swapped: false };
  }

  if (!replaceCompanyId) {
    return { ok: false, status: 400, needsReplace: true, error: "Your plan's companies are all active. Pick one to pause." };
  }
  const replace = await env.DB.prepare(`SELECT id, active FROM "company" WHERE id = ? AND user_id = ?`)
    .bind(replaceCompanyId, userId)
    .first<{ id: string; active: number | null }>();
  if (!replace || replace.active !== 1 || replace.id === companyId) {
    return { ok: false, status: 400, error: "Pick one of your active companies to pause." };
  }
  // Claim the daily swap first, so two swaps at once can't both pass
  const claimed = await env.DB.prepare(
    `UPDATE user_billing SET last_company_switch_at = ? WHERE user_id = ? AND (last_company_switch_at IS NULL OR last_company_switch_at <= ?)`
  )
    .bind(nowIso, userId, new Date(now.getTime() - SWITCH_INTERVAL_MS).toISOString())
    .run();
  if (!claimed.meta.changes) {
    const next = nextSwitchAt(await getPlan(env, userId));
    return {
      ok: false,
      status: 429,
      error: "You can switch your active company once a day.",
      ...(next ? { nextSwitchAt: next } : {}),
    };
  }
  // Pause only if it is still active; activate only into the slot that freed
  const [off, on] = await env.DB.batch([
    env.DB.prepare(`UPDATE "company" SET active = 0 WHERE id = ? AND user_id = ? AND active = 1`).bind(replaceCompanyId, userId),
    fillSlot(env, userId, companyId, nowIso),
  ]);
  if (!on.meta.changes) {
    // Something changed in between: undo, and give the day's swap back
    await env.DB.batch([
      ...(off.meta.changes ? [fillSlot(env, userId, replaceCompanyId, nowIso)] : []),
      env.DB.prepare(`UPDATE user_billing SET last_company_switch_at = ? WHERE user_id = ? AND last_company_switch_at = ?`).bind(
        plan.lastSwitchAt,
        userId,
        nowIso
      ),
    ]);
    return { ok: false, status: 409, error: "Your companies changed in the meantime. Please reload and try again." };
  }
  await wakeCompany(env, companyId);
  return { ok: true, swapped: true, pausedCompanyId: replaceCompanyId };
}
