// Whether a company sells through its owner's own Stripe account
// (stripe-owner.ts), for whoever adds people or hands companies over
// (members.ts). No imports: members.ts is loaded by almost everything.

/** Before migration 0115 there is none of this. */
const missing = (e: unknown) => /no such table: .*stripe_(owner|shared|held)_/i.test(String((e as Error)?.message ?? e));
export async function sharedRead<T>(q: () => Promise<T>, none: T): Promise<T> {
  try {
    return await q();
  } catch (e) {
    if (missing(e)) return none;
    throw e;
  }
}
/** A join or a handover the triggers refused. */
export const refusedBySharing = (e: unknown) => /stripe_shared: /.test(String((e as Error)?.message ?? e));

/** The company sells through its owner's account now. */
export const isSharing = async (db: D1Database, companyId: string): Promise<boolean> =>
  !!(await sharedRead(() => db.prepare(`SELECT 1 AS x FROM stripe_shared_company WHERE company_id = ? AND ended_at IS NULL`).bind(companyId).first(), null));

/** What the founder reads wherever an invite waits for the company's own
 *  account (manageTeam, the dashboard, the emails). */
export const SHARED_WARNING =
  "Payments here run on your own Stripe account. Before someone joins, this company needs its own Stripe account (setupPayments with own). What was sold stays on your account, and running subscriptions keep charging there: Stripe doesn't move customers or subscriptions between accounts.";

/** Why nobody can join, and the company can't change hands, in words for
 *  its owner; null when it doesn't share. */
export async function sharingBlocker(db: D1Database, companyId: string): Promise<string | null> {
  if (!(await isSharing(db, companyId))) return null;
  return SHARED_WARNING;
}
