// Active and inactive companies. A subscriber's plan covers
// subscribed_company_count companies: those are active (company.active = 1).
// The others are inactive: their website and apps stay online, but the AI
// doesn't work on them (no tasks, routines or setup run, see the alarm in
// company-do.ts) and the chat is off. The founder chooses which companies
// are active (POST /api/companies/:id/activate); swapping one for another
// is possible once a day. Users without a subscription keep the free plan:
// every company is usable with credits and the flag is ignored.
import type { Env } from "./types";

/** How often a founder can swap which company is active. */
export const SWITCH_INTERVAL_MS = 24 * 3600 * 1000;

export interface Plan {
  subscribed: boolean;
  /** Companies the plan covers */
  count: number;
  lastSwitchAt: string | null;
}

export async function getPlan(env: Env, userId: string): Promise<Plan> {
  const b = await env.DB.prepare(
    `SELECT subscription_status, subscribed_company_count, last_company_switch_at FROM user_billing WHERE user_id = ?`
  )
    .bind(userId)
    .first<{ subscription_status: string; subscribed_company_count: number | null; last_company_switch_at: string | null }>();
  return {
    subscribed: b?.subscription_status === "active",
    count: b?.subscribed_company_count ?? 0,
    lastSwitchAt: b?.last_company_switch_at ?? null,
  };
}

/** When the next swap is possible (ISO), or null when it is possible now. */
export function nextSwitchAt(plan: Plan, now = Date.now()): string | null {
  if (!plan.lastSwitchAt) return null;
  const at = Date.parse(plan.lastSwitchAt) + SWITCH_INTERVAL_MS;
  return at > now ? new Date(at).toISOString() : null;
}

/** A subscriber's company that their plan doesn't cover right now. */
export function isInactive(plan: Plan, company: { active?: number | null }): boolean {
  return plan.subscribed && company.active !== 1;
}

export async function isCompanyInactive(env: Env, userId: string, companyId: string): Promise<boolean> {
  const plan = await getPlan(env, userId);
  if (!plan.subscribed) return false;
  const c = await env.DB.prepare(`SELECT active FROM "company" WHERE id = ? AND user_id = ?`)
    .bind(companyId, userId)
    .first<{ active: number | null }>();
  return !!c && c.active !== 1;
}

/** Start whatever waits in a company (setup, tasks, routines) once it is active. */
export async function wakeCompany(env: Env, companyId: string): Promise<void> {
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId));
  await stub.fetch(new Request("https://do/wake", { method: "POST" })).catch((e) =>
    console.log("wake company failed", String(e).slice(0, 120))
  );
}

/**
 * Match the active companies to the plan's company count (after a checkout
 * or a quantity change). More active than covered: the newest active ones
 * become inactive. Free slots: inactive companies become active, `preferId`
 * first (the company the founder upgraded from), then the oldest. The
 * founder bought those slots, so filling them is what they expect.
 */
export async function syncActiveCompanies(env: Env, userId: string, count: number, preferId?: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT id, active FROM "company" WHERE user_id = ? ORDER BY created_at ASC, id ASC`
  )
    .bind(userId)
    .all<{ id: string; active: number | null }>();
  const active = results.filter((c) => c.active === 1);
  if (active.length > count) {
    const off = active.slice(Math.max(0, count)).map((c) => c.id);
    await env.DB.batch(off.map((id) => env.DB.prepare(`UPDATE "company" SET active = 0 WHERE id = ?`).bind(id)));
    return;
  }
  const inactive = results.filter((c) => c.active !== 1);
  inactive.sort((a, b) => (a.id === preferId ? -1 : b.id === preferId ? 1 : 0));
  const on = inactive.slice(0, count - active.length).map((c) => c.id);
  if (!on.length) return;
  await env.DB.batch(on.map((id) => env.DB.prepare(`UPDATE "company" SET active = 1 WHERE id = ?`).bind(id)));
  for (const id of on) await wakeCompany(env, id);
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
  if (!plan.subscribed) return { ok: false, status: 400, error: "On the free plan all your companies are usable already." };
  const { results } = await env.DB.prepare(`SELECT id, active FROM "company" WHERE user_id = ?`)
    .bind(userId)
    .all<{ id: string; active: number | null }>();
  const target = results.find((c) => c.id === companyId);
  if (!target) return { ok: false, status: 404, error: "Not found" };
  if (target.active === 1) return { ok: true, swapped: false };
  const activeCount = results.filter((c) => c.active === 1).length;

  if (activeCount < plan.count) {
    await env.DB.prepare(`UPDATE "company" SET active = 1 WHERE id = ? AND user_id = ?`).bind(companyId, userId).run();
    await wakeCompany(env, companyId);
    return { ok: true, swapped: false };
  }

  if (!replaceCompanyId) {
    return { ok: false, status: 400, needsReplace: true, error: "Your plan's companies are all active. Pick one to pause." };
  }
  const replace = results.find((c) => c.id === replaceCompanyId);
  if (!replace || replace.active !== 1 || replace.id === companyId) {
    return { ok: false, status: 400, error: "Pick one of your active companies to pause." };
  }
  // Claim the daily swap first, so two swaps at once can't both pass
  const now = new Date();
  const claimed = await env.DB.prepare(
    `UPDATE user_billing SET last_company_switch_at = ? WHERE user_id = ? AND (last_company_switch_at IS NULL OR last_company_switch_at <= ?)`
  )
    .bind(now.toISOString(), userId, new Date(now.getTime() - SWITCH_INTERVAL_MS).toISOString())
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
  await env.DB.batch([
    env.DB.prepare(`UPDATE "company" SET active = 0 WHERE id = ? AND user_id = ?`).bind(replaceCompanyId, userId),
    env.DB.prepare(`UPDATE "company" SET active = 1 WHERE id = ? AND user_id = ?`).bind(companyId, userId),
  ]);
  await wakeCompany(env, companyId);
  return { ok: true, swapped: true, pausedCompanyId: replaceCompanyId };
}
