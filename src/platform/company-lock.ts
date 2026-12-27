// A company is never deleted while something moves in or out of it, and
// nothing moves in or out while it is deleted. Both take its lock: a delete
// alone (mcp/mcp-account.ts confirmDelete), moves side by side
// (mcp/mcp-move.ts runMoveTool). The switch of a phone or a domain checks
// it once more in its own statement (mayMoveSql). A lock is a row of
// daily_cap: day "lock:<company>" (its daily prune never reaches that),
// kind "<what> <token>" (whose it is), n when it was last renewed (ms).

/** One that fell silent (it renews every minute) no longer counts after this long */
export const LOCK_MS = 5 * 60_000;
const BEAT_MS = 60_000;
const ANY_DELETE = `kind LIKE 'delete %'`;

export type LockFor = "delete" | "move";
export interface CompanyLock {
  /** Whose: the row's kind */
  holder: string;
  /** Still held, and fresh again. false: another one took over */
  renew: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** The lock, or what has the company now. */
export async function lockCompany(db: D1Database, companyId: string, what: LockFor): Promise<CompanyLock | { busy: LockFor }> {
  const day = `lock:${companyId}`;
  const holder = `${what} ${crypto.randomUUID()}`;
  const now = Date.now();
  const [, got] = await db.batch([
    db.prepare(`DELETE FROM daily_cap WHERE day = ? AND n < ?`).bind(day, now - LOCK_MS),
    db
      .prepare(`INSERT INTO daily_cap (day, kind, n) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM daily_cap WHERE day = ?1${what === "move" ? ` AND ${ANY_DELETE}` : ""})`)
      .bind(day, holder, now)
  ]);
  if (!got?.meta?.changes) {
    const del = what === "move" || (await db.prepare(`SELECT 1 AS x FROM daily_cap WHERE day = ? AND ${ANY_DELETE}`).bind(day).first());
    return { busy: del ? "delete" : "move" };
  }
  const renew = async () => !!(await db.prepare(`UPDATE daily_cap SET n = ? WHERE day = ? AND kind = ?`).bind(Date.now(), day, holder).run()).meta?.changes;
  const beat = setInterval(() => void renew().catch(() => {}), BEAT_MS);
  return {
    holder,
    renew,
    release: async () => {
      clearInterval(beat);
      await db
        .prepare(`DELETE FROM daily_cap WHERE day = ? AND kind = ?`)
        .bind(day, holder)
        .run()
        .catch((e) => console.log("company lock not released", String(e).slice(0, 120)));
    }
  };
}

/** A lock that outlives one call (a background move, app-move-job.ts:
 *  its steps run seconds apart): renewed by its holder at each step, else
 *  taken anew. The holder, or null when the company is being deleted. */
export async function holdCompany(db: D1Database, companyId: string, holder?: string | null): Promise<string | null> {
  const day = `lock:${companyId}`;
  const now = Date.now();
  if (holder && (await db.prepare(`UPDATE daily_cap SET n = ? WHERE day = ? AND kind = ?`).bind(now, day, holder).run()).meta?.changes) return holder;
  const next = `move ${crypto.randomUUID()}`;
  const [, got] = await db.batch([
    db.prepare(`DELETE FROM daily_cap WHERE day = ? AND n < ?`).bind(day, now - LOCK_MS),
    db.prepare(`INSERT INTO daily_cap (day, kind, n) SELECT ?1, ?2, ?3 WHERE NOT EXISTS (SELECT 1 FROM daily_cap WHERE day = ?1 AND ${ANY_DELETE})`).bind(day, next, now)
  ]);
  return got?.meta?.changes ? next : null;
}

/** ... and let go. */
export async function releaseCompany(db: D1Database, companyId: string, holder: string): Promise<void> {
  await db
    .prepare(`DELETE FROM daily_cap WHERE day = ? AND kind = ?`)
    .bind(`lock:${companyId}`, holder)
    .run()
    .catch((e) => console.log("company lock not released", String(e).slice(0, 120)));
}

/** The companies that are being deleted now (ids). */
export async function beingDeleted(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare(`SELECT substr(day, 6) AS id FROM daily_cap WHERE day >= 'lock:' AND day < 'lock;' AND ${ANY_DELETE} AND n > ?`).bind(Date.now() - LOCK_MS).all<{ id: string }>();
  return new Set((results ?? []).map((r) => r.id));
}

/** SQL: something moves in or out of the company now (now: ms). It isn't
 *  handed over meanwhile (handover.ts): a move that is undone would put the
 *  founder's domains or Stripe account into someone else's company. */
export const movingSql = (company: string, now: string): string => `EXISTS (SELECT 1 FROM daily_cap WHERE day = 'lock:' || ${company} AND kind LIKE 'move %' AND n > ${now} - ${LOCK_MS})`;

/** SQL: what is in company `from` may go to `to` now: both exist with one
 *  owner (no handover came in between), and `to` isn't being deleted. The
 *  arguments are parameters (?1). back: what just moved returns to where it
 *  was; while that one is being deleted only for the delete that moved it
 *  (its lock's holder). */
export function mayMoveSql(from: string, to: string, back?: { holder?: string }): string {
  const own = back?.holder && /^[a-z0-9 -]+$/.test(back.holder) ? ` AND kind != '${back.holder}'` : "";
  return (
    (back ? `EXISTS (SELECT 1 FROM "company" WHERE id = ${to})` : `EXISTS (SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ${from} AND b.id = ${to})`) +
    ` AND NOT EXISTS (SELECT 1 FROM daily_cap WHERE day = 'lock:' || ${to} AND ${ANY_DELETE} AND n > ${Date.now() - LOCK_MS}${own})`
  );
}
