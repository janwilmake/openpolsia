// The names of a company's repos (company_repo, migrations/0096) and of its
// apps (company_app, migrations/0106) in D1, so /dashboard lists every
// company's repos and apps in its one company read (overview.ts) without a
// company DO call. With each repo the app whose folder it mirrors, and with
// each app whether it is live, only has a preview, or is a live redirect
// (migrations/0107; company_app.live 2: openpolsia.json "redirect"), and
// the website's own row ("site", live -1: none deployed), so /dashboard
// lists the website only once it is deployed (no row: shown). The
// repos and apps stay in the DO (repos.ts, apps.ts); the DO writes both
// lists here after any request that may have changed them (company-do.ts:
// fetch, mcpCall, the alarm), only when they differ from the lists it
// wrote last. A DO that hasn't run since is filled in by the admin's
// backfill (admin.ts, POST /admin/api/repo-index/backfill). With them, its
// number of documents (company_documents, migrations/0150; doc-store.ts
// document_count), for /dashboard's files icon.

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
  return appRows(sql, "a.name <> 'site'") ?? [];
}

/** The website ("site") the same way: null when it has no live version or
 *  preview, or is turned off (its address says "Not live yet"; also
 *  without an app table: never deployed); undefined when it couldn't be
 *  read (nothing written: the dashboard shows it, never hides a live one). */
export function indexedSite(sql: any): IndexedApp | null | undefined {
  let any: unknown[];
  try {
    any = [...sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app'")];
  } catch {
    return undefined;
  }
  if (!any.length) return null;
  const rows = appRows(sql, "a.name = 'site'");
  return rows ? (rows[0] ?? null) : undefined;
}

/** The app rows past `filter` (null: not read) */
function appRows(sql: any, filter: string): IndexedApp[] | null {
  const where = `WHERE (a.production_version IS NOT NULL OR a.preview_version IS NOT NULL) AND a.disabled_at IS NULL AND ${filter} ORDER BY a.name`;
  let rows: { name: string; live: number; config?: string | null }[];
  try {
    rows = [...sql.exec(`SELECT a.name, a.production_version IS NOT NULL AS live, v.config FROM app a LEFT JOIN app_version v ON v.id = a.production_version ${where}`)];
  } catch {
    // Versions without settings (before app_version.config): no redirects
    try {
      rows = [...sql.exec(`SELECT a.name, a.production_version IS NOT NULL AS live FROM app a ${where}`)];
    } catch {
      return null;
    }
  }
  return rows.map((r) => ({ name: String(r.name), live: !!r.live, ...(r.live && storedConfig(r.config)?.redirect ? { redirect: true } : {}) }));
}

/** The documents in the DO (doc-store.ts document_count); undefined: not counted */
export function indexedDocuments(sql: any): number | undefined {
  try {
    const n = ([...sql.exec("SELECT n FROM document_count WHERE id = 1")][0] as { n?: number } | undefined)?.n;
    return n === undefined ? undefined : Number(n) || 0;
  } catch {
    return undefined;
  }
}

const mark = (a: IndexedApp) => (a.redirect ? "!" : a.live ? "" : "?");

/** What was written, to compare with next time (a list from before the
 *  apps, the repos' apps, the previews or the website were indexed never
 *  matches: written once more) */
export const repoIndexKey = (repos: IndexedRepo[], apps: IndexedApp[] = [], site?: IndexedApp | null, docs?: number) =>
  `${repos.map((r) => `${r.name}>${r.app || ""}`).join("\n")}\n\napps4:${apps.map((a) => `${a.name}${mark(a)}`).join("\n")}\n\nsite:${site === undefined ? "?" : site ? `site${mark(site)}` : "-"}\n\ndocs:${docs ?? "?"}`;

/** company_app.live: 1, 0 with only a preview, 2 a live redirect (no
 *  column of its own: migrations/0107); -1 only for the website, which
 *  always has a row once indexed: none deployed (overview.ts: no website
 *  entry; no row at all: not indexed yet, shown) */
export const SITE_NONE = -1;
const liveOf = (a: IndexedApp) => (a.redirect ? 2 : a.live ? 1 : 0);

/** The company's rows in company_repo and company_app become these (one
 *  batch: a transaction in D1); site: the website's row ("site"; null:
 *  none deployed; undefined: no row). */
export async function writeRepoIndex(db: D1Database, companyId: string, repos: IndexedRepo[], apps: IndexedApp[] = [], site?: IndexedApp | null, docs?: number): Promise<void> {
  const rows: [string, number][] = apps.filter((a) => a.name !== "site").map((a) => [a.name, liveOf(a)]);
  if (site !== undefined) rows.push(["site", site ? liveOf(site) : SITE_NONE]);
  await db.batch([
    db.prepare(`DELETE FROM company_repo WHERE company_id = ?`).bind(companyId),
    ...repos.map((r) => db.prepare(`INSERT OR IGNORE INTO company_repo (company_id, name, app) VALUES (?, ?, ?)`).bind(companyId, r.name, r.app)),
    db.prepare(`DELETE FROM company_app WHERE company_id = ?`).bind(companyId),
    ...rows.map(([name, live]) => db.prepare(`INSERT OR IGNORE INTO company_app (company_id, name, live) VALUES (?, ?, ?)`).bind(companyId, name, live))
  ]);
  // On its own: before migration 0150 the rest is still written
  if (docs !== undefined)
    await db.prepare(`INSERT OR REPLACE INTO company_documents (company_id, n) VALUES (?, ?)`).bind(companyId, docs).run().catch((e) => console.error("document count not written", String(e).slice(0, 120)));
}
