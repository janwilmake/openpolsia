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

// ---------- What was sold there follows a move ----------
// stripe_shared_company.moved_to, written by stripe-move.ts alone: what
// company_id sold on that account is moved_to's since. Followed at every
// read, over several moves; the tags at Stripe and stripe_shared_charge
// keep the company that sold.

/** SQL: whose what `sold` (SQL) sold on `account` (SQL) is now: that
 *  company, or where it moved; NULL past 50 moves (or a loop: never a
 *  company on the way). Binds sold, then account. */
export const nowOf = (sold: string, account: string) =>
  `(WITH RECURSIVE f(id, n) AS (SELECT ${sold}, 0 UNION ALL SELECT s.moved_to, f.n + 1 FROM f JOIN stripe_shared_company s ON s.company_id = f.id WHERE s.moved_to IS NOT NULL AND s.account_id = ${account} AND f.n < 50) SELECT id FROM f WHERE NOT EXISTS (SELECT 1 FROM f WHERE n = 50) ORDER BY n DESC LIMIT 1)`;

export const soldNowBy = async (db: D1Database, account: string, sold: string): Promise<string | null> =>
  (await db.prepare(`SELECT ${nowOf("?1", "?2")} AS id`).bind(sold, account).first<{ id: string | null }>())?.id ?? null;

/** The companies whose sales on that account are this one's now: itself and
 *  those that moved to it; none when its own moved on. */
export async function soldFor(db: D1Database, account: string, companyId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare(
      `WITH RECURSIVE b(id, n) AS (SELECT ?1, 0 WHERE NOT EXISTS (SELECT 1 FROM stripe_shared_company WHERE company_id = ?1 AND account_id = ?2 AND moved_to IS NOT NULL)
         UNION ALL SELECT s.company_id, b.n + 1 FROM b JOIN stripe_shared_company s ON s.moved_to = b.id WHERE s.account_id = ?2 AND b.n < 50) SELECT id FROM b WHERE n < 50`
    )
    .bind(companyId, account)
    .all<{ id: string }>();
  return new Set((results || []).map((r) => r.id));
}

/** Where a company's sales on its founder's account went, or null. */
export const salesMovedTo = async (db: D1Database, companyId: string): Promise<string | null> =>
  (await sharedRead(() => db.prepare(`SELECT moved_to FROM stripe_shared_company WHERE company_id = ?`).bind(companyId).first<{ moved_to: string | null }>(), null))?.moved_to ?? null;

/** A Stripe answer or event as an app of this company reads it: what it has
 *  from before a move carries this company's id, as what it makes now does
 *  (an app that keeps to its own by the tag, like the customer portal). */
export function withTagOf(json: string, companyId: string, sold: ReadonlySet<string>): string {
  return json.replace(/("openpolsia_company"\s*:\s*")([A-Za-z0-9_-]{2,100})"/g, (all, key, id) => (id !== companyId && sold.has(id) ? `${key}${companyId}"` : all));
}
/** Whether it names another company at all (else nothing to look up) */
export const otherTagIn = (json: string, companyId: string): boolean => [...json.matchAll(/"openpolsia_company"\s*:\s*"([^"]*)"/g)].some((m) => m[1] !== companyId);
