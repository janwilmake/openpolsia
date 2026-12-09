// The names of a company's repos (company_repo, migrations/0096) and of its
// live apps (company_app, migrations/0106) in D1, so /dashboard lists every
// company's repos and apps in its one company read (overview.ts) without a
// company DO call. The repos and apps stay in the DO (repos.ts, apps.ts);
// the DO writes both lists here after any request that may have changed
// them (company-do.ts: fetch, mcpCall, the alarm), only when they differ
// from the lists it wrote last. A DO that hasn't run since is filled in by
// the admin's backfill (admin.ts, POST /admin/api/repo-index/backfill).

/** The repo names in the DO, A to Z ([] without a repo table). */
export function repoNames(sql: any): string[] {
  try {
    return ([...sql.exec("SELECT name FROM repo ORDER BY name")] as { name: string }[]).map((r) => String(r.name));
  } catch {
    return [];
  }
}

/** The apps with a live version, not turned off, other than the website
 *  ("site"), A to Z ([] without an app table). */
export function liveAppNames(sql: any): string[] {
  try {
    return ([...sql.exec("SELECT name FROM app WHERE production_version IS NOT NULL AND disabled_at IS NULL AND name <> 'site' ORDER BY name")] as { name: string }[]).map((r) => String(r.name));
  } catch {
    return [];
  }
}

/** What was written, to compare with next time (a list from before the
 *  apps were indexed never matches: written once more) */
export const repoIndexKey = (names: string[], apps: string[] = []) => `${names.join("\n")}\n\napps:${apps.join("\n")}`;

/** The company's rows in company_repo and company_app become these names
 *  (one batch: a transaction in D1). */
export async function writeRepoIndex(db: D1Database, companyId: string, names: string[], apps: string[] = []): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM company_repo WHERE company_id = ?`).bind(companyId),
    ...names.map((n) => db.prepare(`INSERT OR IGNORE INTO company_repo (company_id, name) VALUES (?, ?)`).bind(companyId, n)),
    db.prepare(`DELETE FROM company_app WHERE company_id = ?`).bind(companyId),
    ...apps.map((n) => db.prepare(`INSERT OR IGNORE INTO company_app (company_id, name) VALUES (?, ?)`).bind(companyId, n))
  ]);
}
