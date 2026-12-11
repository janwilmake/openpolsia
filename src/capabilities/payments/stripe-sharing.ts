// Whether a company sells through its owner's own Stripe account
// (stripe-owner.ts), for whoever adds people or hands companies over
// (members.ts). No imports: members.ts is loaded by almost everything.

/** Before migration 0114 there is none of this. */
const missing = (e: unknown) => /no such table: .*stripe_(owner|shared)_/i.test(String((e as Error)?.message ?? e));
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

/** Why nobody can join, and the company can't change hands, in words for
 *  its owner; null when it doesn't share. */
export async function sharingBlocker(db: D1Database, companyId: string): Promise<string | null> {
  if (!(await isSharing(db, companyId))) return null;
  return "This company takes payments through its owner's own Stripe account, which is only for companies nobody else is in. Switch its payment links off first (stripeStatus lists them), or give it its own account (setupPayments with own).";
}
