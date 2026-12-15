// How many files and bytes a company holds, for what reads many companies
// at once from D1 (/dashboard's Files count: overview.ts, the repo list:
// repos-host.ts): one row per company in file_total (migration 0120). Its
// company DO writes it from its own file index (file-index.ts) whenever the
// count changes, as repo-index.ts writes company_documents. The quota and
// the billing (MB-day) read the DO itself, not this row.
// (Until the follow-up of the file index's move, D1's triggers on its own
// file_object kept this row; that table and its triggers are gone.)

/** One company's row (?1 the company, ?2 files, ?3 bytes, ?4 counted_at:
 *  the DO's last full count, else now). */
export const FILE_TOTAL_SQL = `INSERT INTO file_total (company_id, files, bytes, counted_at) VALUES (?1, ?2, ?3, ?4)
ON CONFLICT(company_id) DO UPDATE SET files = excluded.files, bytes = excluded.bytes, counted_at = excluded.counted_at`;

export function writeFileTotal(db: D1Database, companyId: string, t: { files: number; bytes: number; countedAt?: string | null }): Promise<unknown> {
  return db
    .prepare(FILE_TOTAL_SQL)
    .bind(companyId, t.files, t.bytes, t.countedAt || new Date().toISOString())
    .run();
}
