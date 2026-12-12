// How many files and bytes a company holds: one row (file_total, kept by
// triggers on file_object, migration 0120), never a sum over its files each
// time. A company without a row isn't counted yet (the triggers leave it
// alone): it is counted once, by one statement, from then on the triggers
// keep it. scripts/file-total-backfill.mjs counts all of them after the
// migration; reconcileFileUsage (files.ts) counts again now and then.

/** Counts one company (?1; ?2: now, ISO): one statement, so a write is
 *  either in it or comes after it and fires the triggers. */
export const COUNT_COMPANY_SQL = `INSERT INTO file_total (company_id, files, bytes, counted_at)
SELECT ?1, COUNT(*), COALESCE(SUM(size), 0), ?2 FROM file_object WHERE company_id = ?1
ON CONFLICT(company_id) DO UPDATE SET files = excluded.files, bytes = excluded.bytes, counted_at = excluded.counted_at
RETURNING files, bytes`;

/** Every company that has files: one index step per company, not one row
 *  per file as DISTINCT reads. */
export const FILE_COMPANIES_SQL = `WITH RECURSIVE c(company_id) AS (
  SELECT MIN(company_id) FROM file_object
  UNION ALL SELECT (SELECT MIN(company_id) FROM file_object WHERE company_id > c.company_id) FROM c WHERE c.company_id IS NOT NULL
) SELECT company_id FROM c WHERE company_id IS NOT NULL`;

/** The table isn't there yet (a migration still to run). */
export const noFileTotal = (e: unknown): boolean => /no such table: (main\.)?file_total/i.test(String(e));

/** Counts running in this isolate, and the ones that failed until when */
const counting = new Map<string, Promise<number>>();
const failed = new Map<string, number>();
const COUNT_WAIT_MS = 10_000;
const FAILED_KEEP_MS = 5_000;

/** The company's bytes. Throws when D1 fails. */
export async function companyFileBytes(db: D1Database, companyId: string): Promise<number> {
  try {
    const row = await db.prepare("SELECT bytes FROM file_total WHERE company_id = ?").bind(companyId).first<{ bytes: number }>();
    if (row) return Number(row.bytes) || 0;
  } catch (e) {
    if (!noFileTotal(e)) throw e;
    // Before the migration: the sum
    return shared(companyId, () => db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM file_object WHERE company_id = ?").bind(companyId).first<{ bytes: number }>());
  }
  return countCompany(db, companyId);
}

/** Count a company that has no row yet. */
export function countCompany(db: D1Database, companyId: string): Promise<number> {
  return shared(companyId, () => db.prepare(COUNT_COMPANY_SQL).bind(companyId, new Date().toISOString()).first<{ bytes: number }>());
}

/** One count per company at a time in an isolate; after a failure none for
 *  a few seconds. A caller never waits longer than COUNT_WAIT_MS (the
 *  request that started it may be gone). */
async function shared(companyId: string, read: () => Promise<{ bytes: number } | null>): Promise<number> {
  if (Date.now() < (failed.get(companyId) ?? 0)) throw new Error("The company's files couldn't be counted a moment ago.");
  let p = counting.get(companyId);
  if (!p) {
    const mine = read().then(
      (r) => {
        if (!r) throw new Error("The company's files weren't counted.");
        return Number(r.bytes) || 0;
      }
    );
    p = mine;
    counting.set(companyId, mine);
    const over = () => counting.get(companyId) === mine && counting.delete(companyId);
    mine.then(over, () => {
      over();
      if (failed.size > 1_000) failed.clear();
      failed.set(companyId, Date.now() + FAILED_KEEP_MS);
    });
  }
  const waited = p;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (counting.get(companyId) === waited) counting.delete(companyId);
      reject(new Error("The company's files weren't counted in time."));
    }, COUNT_WAIT_MS);
  });
  return Promise.race([waited, late]).finally(() => clearTimeout(timer));
}
/** Forget what failed (the tests). */
export const forgetCounts = () => (counting.clear(), failed.clear());

/** Count again and say how far off the kept total was, or null: it was
 *  right (or never counted). One batch: nothing is written in between. */
export async function recountCompany(db: D1Database, companyId: string, now = Date.now()): Promise<{ files: number; bytes: number } | null> {
  const [was, is] = await db.batch<{ files: number; bytes: number }>([
    db.prepare("SELECT files, bytes FROM file_total WHERE company_id = ?").bind(companyId),
    db.prepare(COUNT_COMPANY_SQL).bind(companyId, new Date(now).toISOString())
  ]);
  const a = was.results?.[0];
  const b = is.results?.[0];
  if (!a || !b) return null;
  const off = { files: Number(a.files) - Number(b.files), bytes: Number(a.bytes) - Number(b.bytes) };
  return off.files || off.bytes ? off : null;
}
