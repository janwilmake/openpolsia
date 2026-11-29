// Global limit on AI task runs across all companies.
//
// Every company is its own Durable Object, so nothing stops a thousand of them
// from calling the AI at the same moment (and hitting the provider's rate
// limits). Before a task run, a company takes a lease ("slot") in D1; when all
// slots are taken it waits and tries again a little later. Leases expire after
// LEASE_MS as a safety net in case a run dies without releasing its slot.
// Interactive chat is not gated.

import { APICallError, RetryError } from "ai";

export const MAX_CONCURRENT_AI_TASKS = 8;
const LEASE_MS = 10 * 60 * 1000;

/** Delay before a company tries again when no slot is free: 20–60 s, random
 *  so waiting companies don't all come back at the same moment. */
export const slotRetryDelayMs = () => 20_000 + Math.floor(Math.random() * 40_000);

/** Waits before retrying a task the AI provider turned away (rate limit or
 *  overload): 1 min, 4 min, 15 min. After that the task fails. */
export const RATE_LIMIT_BACKOFF_MS = [60_000, 4 * 60_000, 15 * 60_000];

/** Tries to take a slot. Returns its id, or null when all slots are taken.
 *  If D1 itself fails, the run goes ahead anyway rather than stopping all
 *  tasks (the id is still returned, so release deletes the row if one was
 *  written after all). */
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
    return id;
  }
}

export async function releaseAiSlot(db: D1Database, id: string): Promise<void> {
  try {
    await db.prepare(`DELETE FROM ai_slot WHERE id = ?`).bind(id).run();
  } catch (e) {
    console.error("releaseAiSlot failed", String(e).slice(0, 200));
  }
}

/** True only for an AI SDK API error where the provider turned the request
 *  away because of load: HTTP 429 (rate limit) or 529 / overloaded_error. The
 *  SDK wraps the last error in a RetryError after its own retries. Other
 *  errors (D1, tools, our own code) never count, whatever their message. */
export function isRateLimitError(e: unknown): boolean {
  const busy = (x: unknown) => {
    if (!APICallError.isInstance(x)) return false;
    const type = (x.data as any)?.error?.type;
    return x.statusCode === 429 || x.statusCode === 529 || type === "overloaded_error" || type === "rate_limit_error";
  };
  if (RetryError.isInstance(e)) return busy(e.lastError);
  return busy(e);
}
