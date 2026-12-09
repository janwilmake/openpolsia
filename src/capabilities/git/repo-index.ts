// The names of a company's repos (company_repo, migrations/0096) and of its
// apps (company_app, migrations/0106) in D1, so /dashboard lists every
// company's repos and apps in its one company read (overview.ts) without a
// company DO call. With each repo the app whose folder it mirrors, and with
// each app whether it is live, only has a preview, or is a live redirect
// (migrations/0107; company_app.live 2: openpolsia.json "redirect"). The
// repos and apps stay in the DO (repos.ts, apps.ts); the DO writes both
// lists here after any request that may have changed them (company-do.ts:
// fetch, mcpCall, the alarm), only when they differ from the lists it
// wrote last. A DO that hasn't run since is filled in by the admin's
// backfill (admin.ts, POST /admin/api/repo-index/backfill).

import { storedConfig } from "../hosting/app-config";

/** A repo and the app whose folder it mirrors (any app, the website too;
 *  null: none, or all files) */
export type IndexedRepo = { name: string; app: string | null };
/** An app with a live version (live) or only a preview (not live);
 *  redirect: its live version only sends every request elsewhere
 *  (openpolsia.json "redirect") */
export type IndexedApp = { name: string; live: boolean; redirect?: boolean };

/** The repos in the DO, A to Z, each with its app ([] without a repo table). */
export function indexedRepos(sql: any): IndexedRepo[] {
  let repos: { name: string; folder: string }[];
  try {
    repos = ([...sql.exec("SELECT name, folder FROM repo ORDER BY name")] as { name: string; folder: string }[]).map((r) => ({ name: String(r.name), folder: String(r.folder || "") }));
  } catch {
    return [];
  }
  const byFolder = new Map<string, string>();
  try {
    for (const a of [...sql.exec("SELECT name, folder FROM app ORDER BY name")] as { name: string; folder: string }[]) {
      const f = String(a.folder || "");
      if (f && !byFolder.has(f)) byFolder.set(f, String(a.name));
    }
  } catch {
    // no app table: no repo belongs to an app
  }
  return repos.map((r) => ({ name: r.name, app: (r.folder && byFolder.get(r.folder)) || null }));
}

/** The apps with a live version or a preview, not turned off, other than
 *  the website ("site"), A to Z ([] without an app table). */
export function indexedApps(sql: any): IndexedApp[] {
  const where = "WHERE (a.production_version IS NOT NULL OR a.preview_version IS NOT NULL) AND a.disabled_at IS NULL AND a.name <> 'site' ORDER BY a.name";
  let rows: { name: string; live: number; config?: string | null }[];
  try {
    rows = [...sql.exec(`SELECT a.name, a.production_version IS NOT NULL AS live, v.config FROM app a LEFT JOIN app_version v ON v.id = a.production_version ${where}`)];
  } catch {
    // Versions without settings (before app_version.config): no redirects
    try {
      rows = [...sql.exec(`SELECT a.name, a.production_version IS NOT NULL AS live FROM app a ${where}`)];
    } catch {
      return [];
    }
  }
  return rows.map((r) => ({ name: String(r.name), live: !!r.live, ...(r.live && storedConfig(r.config)?.redirect ? { redirect: true } : {}) }));
}

/** What was written, to compare with next time (a list from before the
 *  apps, the repos' apps or the previews were indexed never matches:
 *  written once more) */
export const repoIndexKey = (repos: IndexedRepo[], apps: IndexedApp[] = []) =>
  `${repos.map((r) => `${r.name}>${r.app || ""}`).join("\n")}\n\napps3:${apps.map((a) => `${a.name}${a.redirect ? "!" : a.live ? "" : "?"}`).join("\n")}`;

/** The company's rows in company_repo and company_app become these (one
 *  batch: a transaction in D1). */
export async function writeRepoIndex(db: D1Database, companyId: string, repos: IndexedRepo[], apps: IndexedApp[] = []): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM company_repo WHERE company_id = ?`).bind(companyId),
    ...repos.map((r) => db.prepare(`INSERT OR IGNORE INTO company_repo (company_id, name, app) VALUES (?, ?, ?)`).bind(companyId, r.name, r.app)),
    db.prepare(`DELETE FROM company_app WHERE company_id = ?`).bind(companyId),
    // live: 1, 0 with only a preview, 2 a live redirect (no column of its own: migrations/0107)
    ...apps.map((a) => db.prepare(`INSERT OR IGNORE INTO company_app (company_id, name, live) VALUES (?, ?, ?)`).bind(companyId, a.name, a.redirect ? 2 : a.live ? 1 : 0))
  ]);
}
