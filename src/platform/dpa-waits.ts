// What waits for the owner's yes in a company that had "Only use providers
// with a data processing agreement" on before 30 December 2026 (migration
// 0223, company.dpa_waits_at): its email through Resend, whose agreement is
// part of its terms, and its apps' sign-in with Google and Microsoft. Until
// then both were off with that switch, so they don't start by themselves.
// Only while the switch is on. Turned off and on again it still waits, until
// the owner's yes; in a company that turns it on for the first time later
// nothing waits. The yes is the owner's, one click in the switch's card
// (dpa-waits-yes.ts).
// Forwarding has its own yes (customer-data.ts forwardWaits).
// Never decided on a failed read. Before the migration: waits.
import { retryRead } from "./db-retry";
import { STRICTER_PRIVACY, SWITCH_CACHE_MS, SwitchUnreadable, requireDpaStrict } from "./subprocessors";

const cache = new Map<string, { waits: boolean; until: number }>();
export const forgetDpaWaits = (companyId?: string) => (companyId ? cache.delete(companyId) : cache.clear());
const missing = (e: unknown) => /no such (column|table)/i.test(String((e as Error)?.message ?? e));

/** Do its email and its apps' Google and Microsoft sign-in wait? Throws SwitchUnreadable. */
export async function dpaWaits(db: D1Database, companyId: string, now = Date.now()): Promise<boolean> {
  if (!companyId) return false;
  const c = cache.get(companyId);
  if (c && c.until > now) return c.waits;
  const read = (col: string) => retryRead(() => db.prepare(`SELECT customer_data_at IS NOT NULL AND ${col} IS NOT NULL AS w FROM "company" WHERE id = ?`).bind(companyId).first<{ w: number }>(), `dpa_waits:${companyId}`);
  let waits: boolean;
  try {
    waits = !!(await read("dpa_waits_at").catch((e) => (missing(e) ? read("customer_data_at") : Promise.reject(e))))?.w;
  } catch (e) {
    // (before migration 0154 there is no switch)
    if (!missing(e)) throw new SwitchUnreadable();
    waits = false;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(companyId, { waits, until: now + SWITCH_CACHE_MS });
  return waits;
}

export const RESEND_WAITS = `Email through Resend waits for the owner's yes, on the company's page, under ${STRICTER_PRIVACY}.`;
/** Before its email goes to Resend: null when it may, else what to answer.
 *  Strict: a state that can't be read throws, for work that is tried again. */
export const requireResendStrict = async (db: D1Database, companyId: string): Promise<string | null> => (await requireDpaStrict(db, companyId, "resend")) || ((await dpaWaits(db, companyId)) ? RESEND_WAITS : null);
export const requireResend = (db: D1Database, companyId: string): Promise<string | null> =>
  requireResendStrict(db, companyId).catch((e) => {
    if (e instanceof SwitchUnreadable) return e.message;
    throw e;
  });
