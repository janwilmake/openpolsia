// Orders in other companies' apps (useApp, app-open-gate.ts) are described in
// the terms from this version on. The one place its date is set: the version
// itself (terms-versions.ts), who turned "Confirm in the chat" on under it
// (confirm-switch.ts), and whether anything can be ordered at all.
import type { Env } from "./types";

export const ORDER_TERMS = { id: "2027-02-01-d", effectiveAt: "2026-12-27T12:00:00Z" };

/** Orders are open: /terms serves that version, and it was published (POST
 *  /admin/api/terms), so an acceptance records it. Not read: closed. */
export async function ordersOpen(env: Pick<Env, "DB">, now = Date.now()): Promise<boolean> {
  if (now < Date.parse(ORDER_TERMS.effectiveAt)) return false;
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM terms_version WHERE id = ? AND effective_at <= ?`).bind(ORDER_TERMS.id, new Date(now).toISOString()).first().catch(() => null));
}
