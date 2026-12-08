// The names of a company's repos in D1 (company_repo, migrations/0097), so
// /dashboard lists every company's repos in its one company read
// (overview.ts) without a company DO call. The repos stay in the DO
// (repos.ts); the DO writes its whole list here after any request that may
// have changed it (company-do.ts: fetch, mcpCall, the alarm), only when it
// differs from the list it wrote last. A DO that hasn't run since is filled
// in by the admin's backfill (admin.ts, POST /admin/api/repo-index/backfill).

/** The repo names in the DO, A to Z ([] without a repo table). */
export function repoNames(sql: any): string[] {
  try {
    return ([...sql.exec("SELECT name FROM repo ORDER BY name")] as { name: string }[]).map((r) => String(r.name));
  } catch {
    return [];
  }
}

/** What was written, to compare with next time. */
export const repoIndexKey = (names: string[]) => names.join("\n");

/** The company's rows in company_repo become these names (one batch: a
 *  transaction in D1). */
export async function writeRepoIndex(db: D1Database, companyId: string, names: string[]): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM company_repo WHERE company_id = ?`).bind(companyId),
    ...names.map((n) => db.prepare(`INSERT OR IGNORE INTO company_repo (company_id, name) VALUES (?, ?)`).bind(companyId, n))
  ]);
}
