// Global limit on AI task runs across all companies.
//
// Every company is its own Durable Object, so nothing stops a thousand of them
// from calling the AI at the same moment (and hitting the provider's rate
// limits). Before a task run, a company takes a lease ("slot") in D1; when all
// slots are taken it waits and tries again a little later. Leases expire after
// LEASE_MS as a safety net in case a run dies without releasing its slot.
// Interactive chat is not gated.

export const MAX_CONCURRENT_AI_TASKS = 8;
const LEASE_MS = 10 * 60 * 1000;

/** Delay before a company tries again when no slot is free: 20–60 s, random
 *  so waiting companies don't all come back at the same moment. */
export const slotRetryDelayMs = () => 20_000 + Math.floor(Math.random() * 40_000);

/** Waits before retrying a task the AI provider turned away (rate limit or
 *  overload): 1 min, 4 min, 15 min. After that the task fails. */
export const RATE_LIMIT_BACKOFF_MS = [60_000, 4 * 60_000, 15 * 60_000];

/** Tries to take a slot. Returns its id, or null when all slots are taken.
 *  If D1 itself fails, the run goes ahead without a slot ("" id) rather than
 *  stopping all tasks. */
export async function acquireAiSlot(db: D1Database, companyId: string): Promise<string | null> {
  const id = crypto.randomUUID();
  const now = new Date();
  const nowIso = now.toISOString();
  try {
    const [, insert] = await db.batch([
      db.prepare(`DELETE FROM ai_slot WHERE expires_at <= ?`).bind(nowIso),
      db
        .prepare(
          `INSERT INTO ai_slot (id, company_id, acquired_at, expires_at)
           SELECT ?1, ?2, ?3, ?4
            WHERE (SELECT COUNT(*) FROM ai_slot WHERE expires_at > ?3) < ?5`
        )
        .bind(id, companyId, nowIso, new Date(now.getTime() + LEASE_MS).toISOString(), MAX_CONCURRENT_AI_TASKS)
    ]);
    return insert.meta.changes ? id : null;
  } catch (e) {
    console.error("acquireAiSlot failed", String(e).slice(0, 200));
    return "";
  }
}

export async function releaseAiSlot(db: D1Database, id: string): Promise<void> {
  if (!id) return;
  try {
    await db.prepare(`DELETE FROM ai_slot WHERE id = ?`).bind(id).run();
  } catch (e) {
    console.error("releaseAiSlot failed", String(e).slice(0, 200));
  }
}

/** True when the AI provider turned the request away because of load: HTTP
 *  429 (rate limit) or 529 (overloaded). The AI SDK wraps the last error in a
 *  RetryError after its own retries, so look inside that too. */
export function isRateLimitError(e: unknown, depth = 0): boolean {
  if (!e || depth > 3) return false;
  const err = e as any;
  if (err.statusCode === 429 || err.statusCode === 529) return true;
  const text = `${err.message ?? ""} ${typeof err.responseBody === "string" ? err.responseBody.slice(0, 500) : ""}`;
  if (/rate[_ ]?limit|overloaded|\b429\b|\b529\b/i.test(text)) return true;
  if (err.lastError && isRateLimitError(err.lastError, depth + 1)) return true;
  if (Array.isArray(err.errors) && err.errors.some((x: unknown) => isRateLimitError(x, depth + 1))) return true;
  return !!err.cause && err.cause !== e && isRateLimitError(err.cause, depth + 1);
}
