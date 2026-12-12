// Who pays for a company: the one answer (payerOf, PAYER_SQL). Normally its
// owner (company.user_id). With TEAM_PAYER on (wrangler.json), a person in
// the team who accepted to pay (payer.ts), for as long as all of this holds,
// checked in SQL on every read, so none of it needs a clean-up to take
// effect:
// - their acceptance (company_payer) is open;
// - the company still has the owner it had then;
// - they are still in the team with the very right they accepted on
//   (company_member.billing_right: a new id each time it is given), given
//   by that owner.
// Anything else: the owner.
//
// What goes through it: the apps' usage (wallet.ts: holds, bookings, the
// limit, the free allowance; billing-cycle.ts's pause for it), and the card
// gate of what that usage needs (COVERED_SQL: worker apps, email on an own
// domain). What stays the owner's own, always (company.user_id): domains and
// their renewals, phone, ads, what the AI buys (agent-spend.ts), live
// payments.
//
// Off, or before migration 0122: nothing here is read (payersReady).
export interface PayerEnv {
  DB: D1Database;
  TEAM_PAYER?: string;
}

/** Days on the owner's wallet after a payer ended */
export const PAYER_GRACE_DAYS = 7;

export const payersOn = (env: { TEAM_PAYER?: string } | null | undefined): boolean => env?.TEAM_PAYER === "true";

// Whether migration 0122 is there: known for good once it is
let migrated = false;
let askAgain = 0;
/** On, and migration 0122 applied. */
export async function payersReady(env: { DB?: D1Database; TEAM_PAYER?: string }, now = Date.now()): Promise<boolean> {
  return payersOn(env) && (await payerTables(env.DB, now));
}
/** Migration 0122 applied (also asked while off: what is left of an
 *  arrangement is settled, then nothing is). A D1 failure throws. */
export async function payerTables(db: D1Database | undefined, now = Date.now()): Promise<boolean> {
  if (migrated) return true;
  if (!db || now < askAgain) return false;
  try {
    await db.prepare(`SELECT (SELECT COUNT(base_micros) FROM (SELECT base_micros FROM wallet_month LIMIT 1)) + (SELECT COUNT(*) FROM (SELECT 1 FROM company_payer LIMIT 1)) + (SELECT COUNT(*) FROM (SELECT 1 FROM company_payer_grace LIMIT 1)) + (SELECT COUNT(*) FROM (SELECT billing_right FROM company_member LIMIT 1)) AS n`).first();
    return (migrated = true);
  } catch (e) {
    if (!/no such (table|column)/i.test(String((e as Error)?.message ?? e))) throw e;
    askAgain = now + 60_000;
    return false;
  }
}
/** Tests: ask again. */
export function forgetPayerTables(): void {
  migrated = false;
  askAgain = 0;
}

/** SQL: the arrangement that counts now for company row ?c (columns of p,
 *  the acceptance). */
const VALID = (c: string) =>
  `FROM company_payer p JOIN company_member pm ON pm.company_id = p.company_id AND pm.user_id = p.user_id
    WHERE p.company_id = ${c}.id AND p.ended_at IS NULL AND p.owner_id = ${c}.user_id AND p.user_id != ${c}.user_id
      AND pm.billing_right = p.right_id AND pm.billing_by = ${c}.user_id`;

/** SQL: one column of the arrangement that counts, or NULL (the owner pays) */
export const ARRANGEMENT_SQL = (column: string, c = "c") => `(SELECT p.${column} ${VALID(c)} LIMIT 1)`;

/** SQL: the user id of who pays for company row ?c. on: payersReady. */
export const PAYER_SQL = (on: boolean, c = "c") => (on ? `COALESCE(${ARRANGEMENT_SQL("user_id", c)}, ${c}.user_id)` : `${c}.user_id`);

/** SQL: company row ?c passes the card gate without its owner's card:
 *  someone else pays, or its 7 days after that still run. */
export const COVERED_SQL = (on: boolean, c = "c") =>
  on
    ? `(EXISTS (SELECT 1 ${VALID(c)}) OR EXISTS (SELECT 1 FROM company_payer_grace pg WHERE pg.company_id = ${c}.id AND pg.owner_id = ${c}.user_id AND pg.ends_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`
    : "0";

export interface Payer {
  /** Who pays */
  userId: string;
  ownerId: string;
  /** The acceptance that counts; null: the owner pays */
  arrangement: string | null;
  /** Their monthly limit for this company (the owner's: wallet_company) */
  limitCents: number | null;
  acceptedAt: string | null;
  /** The days after a payer ended (paused: they are over) */
  grace: { endsAt: string; paused: boolean } | null;
}

/** Who pays for the company now, or null (no such company). */
export async function payerOf(env: { DB: D1Database; TEAM_PAYER?: string }, companyId: string, now = Date.now()): Promise<Payer | null> {
  const on = await payersReady(env);
  const r = await env.DB.prepare(
    on
      ? `SELECT c.user_id AS owner, ${ARRANGEMENT_SQL("id")} AS id, ${ARRANGEMENT_SQL("user_id")} AS payer, ${ARRANGEMENT_SQL("limit_cents")} AS cents, ${ARRANGEMENT_SQL("accepted_at")} AS at,
           (SELECT g.ends_at FROM company_payer_grace g WHERE g.company_id = c.id AND g.owner_id = c.user_id) AS ends FROM "company" c WHERE c.id = ?`
      : `SELECT c.user_id AS owner, NULL AS id, NULL AS payer, NULL AS cents, NULL AS at, NULL AS ends FROM "company" c WHERE c.id = ?`
  )
    .bind(companyId)
    .first<{ owner: string; id: string | null; payer: string | null; cents: number | null; at: string | null; ends: string | null }>();
  if (!r) return null;
  return {
    userId: r.payer ?? r.owner,
    ownerId: r.owner,
    arrangement: r.id,
    limitCents: r.id ? Number(r.cents) : null,
    acceptedAt: r.at,
    grace: !r.id && r.ends ? { endsAt: r.ends, paused: Date.parse(r.ends) <= now } : null
  };
}

/** Whether the company passes the card gate without its owner's card. */
export async function companyCovered(env: { DB: D1Database; TEAM_PAYER?: string }, companyId: string): Promise<boolean> {
  if (!(await payersReady(env))) return false;
  return (await env.DB.prepare(`SELECT ${COVERED_SQL(true)} AS ok FROM "company" c WHERE c.id = ?`).bind(companyId).first<{ ok: number }>())?.ok === 1;
}
