// Pricing v3 (pricing.ts) has no plans and no slots: every company is active,
// activateCompany has nothing to do (NO_SLOTS), and what costs money or risks
// shared reputation asks the owner's gate, auto-charge ready (passesGate).
// An own domain needs none.
import type { Env } from "./types";
import { AUTO_CHARGE_READY_SQL, autoChargeOf } from "./pricing";
import { COVERED_SQL, companyCovered, payersReady } from "../capabilities/payments/payer-of";

export interface Plan {
  /** The owner's saved card with auto-recharge on (or a monthly top-up) */
  ready: boolean;
}

/** The answer when someone asks to activate a company. */
export const NO_SLOTS = "Every company is active: companies are free, there are no plan slots any more.";

export async function getPlan(env: Env, userId: string): Promise<Plan> {
  return { ready: (await autoChargeOf(env.DB, userId)).ready };
}

/** The owner passes the gate for what costs money or risks shared
 *  reputation (worker apps, phone, ads, email on an own domain):
 *  auto-charge ready. */
export function passesGate(plan: Plan): boolean {
  return plan.ready;
}

/** The company passes it: its owner does, or someone in the team pays for it
 *  (payer-of.ts), for what the payer pays (apps' usage, email on an own
 *  domain). Phone and ads ask the owner's own (passesGate). */
export async function companyPassesGate(env: Env, companyId: string, ownerId: string): Promise<boolean> {
  return passesGate(await getPlan(env, ownerId)) || companyCovered(env, companyId);
}

/** SQL: company row c has the paid limits (its apps with code run, its
 *  files' limits): the owner's auto-charge is ready, someone in the team
 *  pays (on: payersReady), or its apps could run when pricing v3 started
 *  (v3_grandfather, migration 0094). */
export const COMPANY_PAID_SQL = (on: boolean) =>
  `(${AUTO_CHARGE_READY_SQL("c.user_id")} OR ${COVERED_SQL(on)} OR EXISTS (SELECT 1 FROM v3_grandfather g WHERE g.company_id = c.id))`;

/** The same for one company outside its own object (the files' limits);
 *  free when D1 can't say. */
export async function companyTier(env: { DB: D1Database; TEAM_PAYER?: string }, companyId: string): Promise<"paid" | "free"> {
  try {
    const r = await env.DB.prepare(`SELECT ${COMPANY_PAID_SQL(await payersReady(env))} AS ok FROM "company" c WHERE c.id = ?`).bind(companyId).first<{ ok: number }>();
    return r?.ok === 1 ? "paid" : "free";
  } catch (e) {
    console.error("company tier not read", String(e).slice(0, 160));
    return "free";
  }
}
