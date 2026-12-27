// Who left a company or was removed (team_block, migration 0162; claude-org.ts
// writes it). A file of its own: members.ts reads it in every Durable Object,
// where claude-org.ts would load far too much (app-part-test).
import { sha256Hex } from "./encode";

/** Before the migration */
export const isMissing = (e: unknown) => /no such (table|column)/i.test(String((e as Error)?.message ?? e));

/** An address as the block knows it: without a +tag, so bob+2@ is bob@ */
export const personKey = (email: string): string => {
  const e = email.trim().toLowerCase();
  const at = e.lastIndexOf("@");
  const plus = e.indexOf("+");
  return plus > 0 && plus < at ? e.slice(0, plus) + e.slice(at) : e;
};
export const hashedKey = async (companyId: string, key: string) => "sha256:" + (await sha256Hex(`team-block:${companyId}:${key}`));
/** personKey in SQL, for "user" u (a handover's batch: handover.ts; the same
 *  as migration 0162's backfill) */
export const PERSON_SQL = `lower(CASE WHEN instr(u.email, '+') > 1 THEN substr(u.email, 1, instr(u.email, '+') - 1) || substr(u.email, instr(u.email, '@')) ELSE u.email END)`;

/** The two ways a person can be in team_block */
export async function blockKeys(companyId: string, email: string): Promise<[string, string]> {
  const key = personKey(email);
  return [key, await hashedKey(companyId, key)];
}
export async function isBlocked(db: D1Database, companyId: string, email: string): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 AS x FROM team_block WHERE company_id = ? AND person IN (?, ?)`).bind(companyId, ...(await blockKeys(companyId, email))).first());
}
