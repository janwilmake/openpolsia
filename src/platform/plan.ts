// The owner's plan under pricing v3 (pricing.ts): no slots. Every company
// is active, activateCompany has nothing to do (NO_SLOTS), and the gate is
// the owner's: a running subscription (old Company-plan subscribers, until
// it ends) or auto-charge ready (passesGate). An own domain needs neither.
import type { Env } from "./types";
import { autoChargeOf } from "./pricing";
import { companyCovered } from "../capabilities/payments/payer-of";

export interface Plan {
  /** An old Company-plan subscription still runs */
  subscribed: boolean;
  /** The owner's saved card with auto-recharge on (or a monthly top-up) */
  ready: boolean;
}

/** The answer when someone asks to activate a company. */
export const NO_SLOTS = "Every company is active: companies are free, there are no plan slots any more.";

export async function getPlan(env: Env, userId: string): Promise<Plan> {
  const b = await env.DB.prepare(`SELECT subscription_status FROM user_billing WHERE user_id = ?`).bind(userId).first<{ subscription_status: string }>();
  return { subscribed: b?.subscription_status === "active", ready: (await autoChargeOf(env.DB, userId)).ready };
}

/** The owner passes the gate for what costs money or risks shared
 *  reputation (worker apps, phone, ads, email on an own domain): a running
 *  subscription or auto-charge ready. */
export function passesGate(plan: Plan): boolean {
  return plan.subscribed || plan.ready;
}

/** The company passes it: its owner does, or someone in the team pays for it
 *  (payer-of.ts), for what the payer pays (apps' usage, email on an own
 *  domain). Phone and ads ask the owner's own (passesGate). */
export async function companyPassesGate(env: Env, companyId: string, ownerId: string): Promise<boolean> {
  return passesGate(await getPlan(env, ownerId)) || companyCovered(env, companyId);
}

/** Wake a company once it is active: crons paused for the plan get another look. */
export async function wakeCompany(env: Env, companyId: string): Promise<void> {
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId));
  await stub.fetch(new Request("https://do/wake", { method: "POST" })).catch((e) =>
    console.log("wake company failed", String(e).slice(0, 120))
  );
}

/**
 * The plan is active (a checkout, or a subscription updated to active or
 * trialing, e.g. paid again after past_due): wake every company of the
 * owner once. One of them may have paused work while the plan lapsed, such
 * as app crons (app-crons.ts), and nothing else tells it the plan is back.
 * /wake is idempotent: one D1 query and one /wake per company.
 */
export async function planActive(env: Env, userId: string): Promise<void> {
  const { results } = await env.DB.prepare(`SELECT id FROM "company" WHERE user_id = ?`).bind(userId).all<{ id: string }>();
  for (const c of results) await wakeCompany(env, c.id);
}
