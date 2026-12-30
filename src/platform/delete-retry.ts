// Deletes that must still happen (migration 0157): an app's database
// object whose wipe failed in the company's object (apps.ts, after
// SWEEP_TRIES; the object is gone with the company, so the list is kept
// here), and a Git repo Artifacts didn't delete when its company was
// deleted (repos.ts deleteAllRepos). runDeleteRetries (the 15-minute cron,
// worker.ts) tries each again, 15 minutes after a failure and doubling, at
// most a day, until it is gone; after ALERT_AFTER failures the admins get
// one email with the list. Nothing is ever dropped. /dpa §7: "within 37
// days; failures are retried until done".
import { hostStub } from "../capabilities/hosting/app-host";
import { repoStore } from "../capabilities/git/repo-store";
import { alertOwner } from "./owner-alert";
import { escapeHtml, type Env } from "./types";

export type DeleteRetryKind = "app-object" | "repo";
/** region: the company's (HostRef.region): the row outlives the company's, so it says it */
export interface AppObjectRef { key: string; env: string; cls: string; name: string; incarnation: string; region?: "eu" }

export const ALERT_AFTER = 5;
const PER_RUN = 50;
const backoffMs = (tries: number) => Math.min(15 * 60_000 * 2 ** Math.max(0, tries - 1), 24 * 3600_000);
const missing = (e: unknown) => /no such table: (main\.)?delete_retry/i.test(String((e as Error)?.message ?? e));

/** Keep a failed delete for the cron. Never throws (logged, as before 0157). */
export async function queueDeleteRetry(db: D1Database | undefined, companyId: string, kind: DeleteRetryKind, ref: string | AppObjectRef, error: unknown, now = Date.now()): Promise<void> {
  const r = typeof ref === "string" ? ref : JSON.stringify({ key: ref.key, env: ref.env, cls: ref.cls, name: ref.name, incarnation: ref.incarnation, ...(ref.region === "eu" ? { region: "eu" } : {}) });
  const err = String((error as Error)?.message ?? error).slice(0, 300);
  console.error(JSON.stringify({ delete_retry_queued: kind, company: companyId, error: err }));
  if (!db) return;
  try {
    await db
      .prepare(`INSERT OR IGNORE INTO delete_retry (company_id, kind, ref, tries, next_at, last_error, created_at) VALUES (?, ?, ?, 0, ?, ?, ?)`)
      .bind(companyId, kind, r, new Date(now + backoffMs(1)).toISOString(), err, new Date(now).toISOString())
      .run();
  } catch (e) {
    if (!missing(e)) console.error("delete retry not queued", kind, companyId, String(e).slice(0, 200));
  }
}

type RetryEnv = Pick<Env, "DB" | "APP_HOST" | "ARTIFACTS" | "ARTIFACTS_EU" | "ADMIN_EMAILS" | "RESEND_API_KEY">;

/** One delete: done (true) or throws. */
async function deleteOne(env: RetryEnv, row: { company_id: string; kind: string; ref: string }): Promise<void> {
  if (row.kind === "app-object") {
    const o = JSON.parse(row.ref) as AppObjectRef;
    // false: the object belongs to a newer app of that name, or is empty already: nothing of the old one left
    await hostStub(env, { companyId: row.company_id, key: o.key, env: o.env as any, ...(o.region === "eu" ? { region: "eu" as const } : {}) }, o.cls, o.name).destroy(o.incarnation);
    return;
  }
  if (row.kind === "repo") {
    // Only a deleted company's: a company that is there deletes its own
    // storage, under the repo's lock (repos.ts dropStorage), and its new
    // repo of the same name has this same name
    const there = await env.DB.prepare(`SELECT 1 FROM "company" WHERE id = ?1 UNION ALL SELECT 1 FROM company_trash WHERE company_id = ?1`).bind(row.company_id).first();
    if (there) throw new Error("its company is still there: not deleted");
    // (its name says in which namespace: repo-store.ts)
    const store = repoStore(env);
    if (!store) throw new Error("no ARTIFACTS binding");
    try {
      await store.delete(row.ref);
    } catch (e) {
      if ((e as any)?.code !== "NOT_FOUND" && !/not.?found/i.test(String((e as Error)?.message ?? e))) throw e;
    }
    return;
  }
  throw new Error(`unknown kind ${row.kind}`);
}

/** The cron: what is due, tried again. */
export async function runDeleteRetries(env: RetryEnv, now = Date.now()): Promise<{ done: number; failed: number; alerted: number }> {
  let rows: { id: number; company_id: string; kind: string; ref: string; tries: number; alerted_at: string | null; last_error: string | null }[];
  try {
    rows = ((await env.DB.prepare(`SELECT id, company_id, kind, ref, tries, alerted_at, last_error FROM delete_retry WHERE next_at <= ? ORDER BY next_at LIMIT ?`).bind(new Date(now).toISOString(), PER_RUN).all()).results ?? []) as any;
  } catch (e) {
    if (missing(e)) return { done: 0, failed: 0, alerted: 0 };
    throw e;
  }
  let done = 0;
  let failed = 0;
  const alert: typeof rows = [];
  for (const row of rows) {
    try {
      await deleteOne(env, row);
      await env.DB.prepare(`DELETE FROM delete_retry WHERE id = ?`).bind(row.id).run();
      done++;
    } catch (e) {
      failed++;
      const tries = row.tries + 1;
      const err = String((e as Error)?.message ?? e).slice(0, 300);
      await env.DB.prepare(`UPDATE delete_retry SET tries = ?, next_at = ?, last_error = ? WHERE id = ?`).bind(tries, new Date(now + backoffMs(tries)).toISOString(), err, row.id).run();
      if (tries >= ALERT_AFTER && !row.alerted_at) alert.push({ ...row, tries, last_error: err });
    }
  }
  if (alert.length) {
    await alertOwner(
      env,
      null,
      `${alert.length} delete${alert.length === 1 ? "" : "s"} of deleted data keep failing`,
      `<p>Retried every day until done (delete-retry.ts); /dpa promises deleted data gone within 37 days.</p><ul>${alert
        .map((r) => `<li>${escapeHtml(r.kind)} of company ${escapeHtml(r.company_id)}: ${r.tries} tries, ${escapeHtml(r.last_error || "")}</li>`)
        .join("")}</ul>`
    );
    for (const r of alert) await env.DB.prepare(`UPDATE delete_retry SET alerted_at = ? WHERE id = ?`).bind(new Date(now).toISOString(), r.id).run().catch(() => {});
  }
  return { done, failed, alerted: alert.length };
}
