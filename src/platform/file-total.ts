// How many bytes of files a company holds: one row (file_total, kept by
// triggers on file_object, migration 0120), never a sum over its files.
// Before that migration ran: the sum, as it was.

/** The table isn't there yet (a migration still to run). */
export const noFileTotal = (e: unknown): boolean => /no such table: (main\.)?file_total/i.test(String(e));

/** Throws when D1 fails. */
export async function companyFileBytes(db: D1Database, companyId: string): Promise<number> {
  const one = async (sql: string) => Number((await db.prepare(sql).bind(companyId).first<{ bytes: number }>())?.bytes) || 0;
  try {
    return await one("SELECT bytes FROM file_total WHERE company_id = ?");
  } catch (e) {
    if (!noFileTotal(e)) throw e;
    return one("SELECT COALESCE(SUM(size), 0) AS bytes FROM file_object WHERE company_id = ?");
  }
}
