// A per-account override of the daily limits a bulk move runs into (the
// owner moving their own workers in), set only by a platform admin:
// POST /admin/api/limits/<user id or email> {factor} (admin.ts),
// scripts/opadmin.sh limits. The factor multiplies, or "unlimited" lifts,
// these limits for that account and the companies it owns:
// - new companies a day (mcp-account.ts)
// - MCP calls a minute and a day, and initialize a minute (mcp.ts)
// - deletes a day per connection (trash.ts DELETE_LIMITS)
// - secret links a day (mcp-secret.ts, routine-triggers.ts)
// - domain connects, subdomain assigns and DNS changes a day per company
//   (domains.ts, domain-wildcard.ts, mcp-domains.ts, domain-sales-routes.ts)
// - uploaded bytes a day per company (mcp-upload.ts)
// - file reads and writes a day per company (files.ts)
// - repo commits and clone links a day per company (repos.ts)
// Limits that protect shared reputation or money are never raised here:
// email, phone and SMS, ads, live Stripe writes and refunds, domain
// purchases, Cloudflare zone slots, and the platform-wide DAILY_CAPS.
// No row: today's limits. Kept a minute per isolate.

/** The most a factor may be; beyond it, "unlimited" */
export const MAX_FACTOR = 1000;
/** A lifted limit (an integer D1 binds; never reached) */
const UNLIMITED = Number.MAX_SAFE_INTEGER;
const TTL_MS = 60_000;

const CREATE = `CREATE TABLE IF NOT EXISTS account_limit (user_id TEXT PRIMARY KEY NOT NULL, factor REAL, set_by TEXT NOT NULL, set_at TEXT NOT NULL)`;

const cache = new Map<string, { factor: number; until: number }>();

/** A limit times the factor (Infinity: lifted). */
export function scaledLimit(limit: number, factor = 1): number {
  if (!(factor > 1)) return limit;
  return factor === Infinity ? UNLIMITED : Math.min(UNLIMITED, Math.floor(limit * factor));
}

async function cached(key: string, read: () => Promise<{ factor: number | null } | null>): Promise<number> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.factor;
  let factor = 1;
  try {
    const row = await read();
    if (row) factor = row.factor === null ? Infinity : Number(row.factor) > 1 ? Number(row.factor) : 1;
  } catch {
    // No table yet (migration 0101 not run) or D1 failed: today's limits
  }
  cache.set(key, { factor, until: Date.now() + TTL_MS });
  return factor;
}

/** The account's factor: 1 (today's limits), more, or Infinity. */
export function accountLimitFactor(db: D1Database, userId: string | null | undefined): Promise<number> {
  if (!userId) return Promise.resolve(1);
  return cached("u:" + userId, () => db.prepare(`SELECT factor FROM account_limit WHERE user_id = ?`).bind(userId).first());
}

/** The factor of the account that owns the company. */
export function companyLimitFactor(db: D1Database, companyId: string | null | undefined): Promise<number> {
  if (!companyId) return Promise.resolve(1);
  return cached("c:" + companyId, () =>
    db.prepare(`SELECT l.factor FROM "company" c JOIN account_limit l ON l.user_id = c.user_id WHERE c.id = ?`).bind(companyId).first()
  );
}

/** The admin's input: a number from 1 to MAX_FACTOR (1: back to today's
 *  limits), or "unlimited". */
export function parseLimitFactor(v: unknown): number | { error: string } {
  if (v === "unlimited") return Infinity;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n === "number" && Number.isFinite(n) && n >= 1 && n <= MAX_FACTOR) return n;
  return { error: `factor: a number from 1 (today's limits) to ${MAX_FACTOR}, or "unlimited"` };
}

/** Set (factor > 1 or Infinity) or remove (1) the override. */
export async function setAccountLimitFactor(db: D1Database, userId: string, factor: number, actor: string): Promise<void> {
  await db.prepare(CREATE).run();
  if (factor === 1) await db.prepare(`DELETE FROM account_limit WHERE user_id = ?`).bind(userId).run();
  else
    await db
      .prepare(`INSERT INTO account_limit (user_id, factor, set_by, set_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id) DO UPDATE SET factor = ?2, set_by = ?3, set_at = ?4`)
      .bind(userId, factor === Infinity ? null : factor, actor, new Date().toISOString())
      .run();
  cache.clear();
}

/** The factor as JSON shows it */
export const factorText = (f: number): number | "unlimited" => (f === Infinity ? "unlimited" : f);

/** Tests: forget what this isolate kept. */
export function forgetLimitFactors(): void {
  cache.clear();
}
