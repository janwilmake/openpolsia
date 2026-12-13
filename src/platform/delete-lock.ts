// One delete of a company at a time (mcp/mcp-account.ts confirmDelete), and
// nothing moves into a company while it is deleted: a move's switch
// (domain-manage.ts, phone-move.ts) checks it in its own statement. The
// lock is a row of daily_cap (n: when, ms), under a "day" its daily prune
// never reaches.

/** A delete that fell silent (it renews every minute) is taken over after this long */
export const LOCK_MS = 5 * 60_000;
const BEAT_MS = 60_000;

export interface DeleteLock {
  /** Still ours, and fresh again. false: another click took it over */
  renew: () => Promise<boolean>;
  release: () => Promise<void>;
}

/** null: another click runs. */
export async function deleteLock(db: D1Database, companyId: string): Promise<DeleteLock | null> {
  const kind = `company_delete:${companyId}`;
  let held = Date.now();
  const got = await db
    .prepare(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock', ?1, ?2) ON CONFLICT (day, kind) DO UPDATE SET n = excluded.n WHERE daily_cap.n < ?3 RETURNING n`)
    .bind(kind, held, held - LOCK_MS)
    .first();
  if (!got) return null;
  // By its own value: a lock taken over meanwhile is never touched. One
  // renewal after the other, so each knows the last one's
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = last.then(fn);
    last = p.catch(() => {});
    return p;
  };
  const renew = () =>
    inTurn(async () => {
      const n = Math.max(Date.now(), held + 1);
      const r = await db.prepare(`UPDATE daily_cap SET n = ? WHERE day = 'lock' AND kind = ? AND n = ?`).bind(n, kind, held).run();
      if (!r.meta?.changes) return false;
      held = n;
      return true;
    });
  const beat = setInterval(() => void renew().catch(() => {}), BEAT_MS);
  return {
    renew,
    release: () => {
      clearInterval(beat);
      return inTurn(async () => void (await db.prepare(`DELETE FROM daily_cap WHERE day = 'lock' AND kind = ? AND n = ?`).bind(kind, held).run()));
    }
  };
}

/** SQL: what is in company `from` may go to `to` now. Both exist with one
 *  owner (no handover came in between), and `to` isn't being deleted. The
 *  arguments are parameters (?1). back: what just moved returns to where it
 *  was, also while that company's own delete runs. */
export function mayMoveSql(from: string, to: string, back = false): string {
  if (back) return `EXISTS (SELECT 1 FROM "company" WHERE id = ${to})`;
  return (
    `EXISTS (SELECT 1 FROM "company" a JOIN "company" b ON b.user_id = a.user_id WHERE a.id = ${from} AND b.id = ${to})` +
    ` AND NOT EXISTS (SELECT 1 FROM daily_cap WHERE day = 'lock' AND kind = 'company_delete:' || ${to} AND n > ${Date.now() - LOCK_MS})`
  );
}
