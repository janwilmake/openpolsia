// One-time move of a company's website into the main app "site" (see
// apps.ts). Until this change the company subdomain served website/*
// documents straight from the document table; now it serves the main app's
// live version, like every other app.
//
// migrateSite() copies what the subdomain served (every website/* document,
// images included, and the page that was served at "/") into documents under
// apps/site/, with the home page as apps/site/index.html, and creates the
// app with a live (production) version of exactly those files. No AI, no
// tasks, no cards, nothing outside this company's SQLite. It runs inside one
// storage transaction, so it either happens completely or not at all, and
// a second run (two requests at once, or the admin batch afterwards) sees
// the site_migration row and does nothing.
//
// It runs inline on the first request that needs the main app (a visitor of
// the website, the owner's dashboard, an AI run, a deploy of "site") and from
// the admin batch (POST /admin/api/migrate-sites). Admin reads never run it.
//
// Decisions:
// - The old website/* documents stayed (unused) and the AI can't write new
//   ones; cleanupOldWebsiteDocs() (end of this file) deletes them for good
//   once the migration is known to be done (POST /admin/api/cleanup-sites).
// - Forms with an email field are copied as they are (no sign-up worker is
//   generated: worker apps need the trial or subscription, and a generated
//   worker would take the website offline when a trial ends). The count is
//   recorded; the AI's prompt says how to connect them.
// - The old lead table isn't copied anywhere.
// - An app that is already called "site":
//   * live (has a production version) and the company has no website: it
//     stays and becomes the main app;
//   * otherwise it is renamed to "site-app" (or "site-app-2", ...) with its
//     versions, preview token and databases (facet key), and its documents
//     move from apps/site/ to the new folder. The website wins the name, so
//     visitors of the subdomain keep seeing the same site. The renamed app's
//     old address (site--<slug>) now redirects to the subdomain.
//   Stray apps/site/* documents without an app move the same way.

import { CompanyApps, MAIN_APP, MAIN_APP_FOLDER, validAppName } from "./apps";
import { signupFormCount } from "./app-runtime";
import { isImageTitle } from "./images";

export const SITE_MIGRATION_TABLE_SQL = `CREATE TABLE IF NOT EXISTS site_migration (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  status TEXT NOT NULL,
  migrated_at TEXT NOT NULL,
  home_title TEXT,
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  forms INTEGER NOT NULL DEFAULT 0,
  renamed_app TEXT,
  moved_docs INTEGER NOT NULL DEFAULT 0
)`;

/** The table, with the columns added later (the probe of ensureInit: read
 *  the cursor, so it doesn't block the ALTER TABLE). */
export function ensureSiteMigrationTable(sql: any) {
  sql.exec(SITE_MIGRATION_TABLE_SQL);
  const columns: [string, string][] = [
    // When the old website documents were deleted (cleanupOldWebsiteDocs)
    ["cleaned_at", "TEXT"],
    ["cleaned_docs", "INTEGER NOT NULL DEFAULT 0"]
  ];
  for (const [col, def] of columns) {
    try {
      sql.exec(`SELECT ${col} FROM site_migration LIMIT 1`).toArray();
    } catch {
      sql.exec(`ALTER TABLE site_migration ADD COLUMN ${col} ${def}`);
    }
  }
}

/** migrated: the website is the main app now; no_website: there was nothing
 *  to copy (the first deploy of "site" makes it); kept_app: an existing live
 *  app "site" became the main app; new: a company created after this change. */
export type MigrationStatus = "migrated" | "no_website" | "kept_app" | "new";

export interface MigrationRow {
  status: MigrationStatus;
  migrated_at: string;
  home_title: string | null;
  files: number;
  bytes: number;
  forms: number;
  renamed_app: string | null;
  moved_docs: number;
  /** Set once the old website documents are deleted */
  cleaned_at?: string | null;
  cleaned_docs?: number;
}

export function siteMigrationState(sql: any): MigrationRow | null {
  return ([...sql.exec("SELECT * FROM site_migration WHERE id = 1")][0] as MigrationRow | undefined) || null;
}

/** A company created after this change starts as migrated (its website is
 *  made as the app "site" from the start). */
export function markNewCompany(sql: any) {
  sql.exec(
    "INSERT INTO site_migration (id, status, migrated_at) VALUES (1, 'new', ?) ON CONFLICT(id) DO NOTHING",
    new Date().toISOString()
  );
}

/** What <slug>.openpolsia.com served before: path -> content. The first row
 *  per title (lowest rowid) is the one the old title lookup returned. */
export function servedWebsiteFiles(sql: any): { files: Map<string, string>; homeTitle: string | null } {
  const files = new Map<string, string>();
  const rows = [...sql.exec("SELECT title, content FROM document WHERE substr(title, 1, 8) = 'website/' ORDER BY rowid ASC")] as {
    title: string;
    content: string;
  }[];
  for (const r of rows) {
    const path = r.title.slice("website/".length);
    if (!path || path.split("/").some((s) => !s || s === "." || s === "..") || path.startsWith("__openpolsia")) continue;
    if (!files.has(path)) files.set(path, r.content);
  }
  // "/" was website/index.html, or else the newest full HTML page (some were
  // saved under another title): the same query the old /website-home used
  const home =
    ([...sql.exec("SELECT title, content FROM document WHERE title = 'website/index.html' ORDER BY rowid ASC LIMIT 1")][0] as any) ||
    ([...sql.exec(
      `SELECT title, content FROM document
        WHERE lower(substr(ltrim(content), 1, 15)) = '<!doctype html>' OR lower(substr(ltrim(content), 1, 5)) = '<html'
        ORDER BY (title LIKE 'website/%') DESC, (lower(title) LIKE '%landing%') DESC, created_at DESC LIMIT 1`
    )][0] as any);
  if (home && !isImageTitle(home.title)) files.set("index.html", home.content);
  return { files, homeTitle: home ? String(home.title) : null };
}

function freeAppName(sql: any): string {
  for (let i = 1; i < 100; i++) {
    const name = i === 1 ? "site-app" : `site-app-${i}`;
    if (!validAppName(name)) continue;
    const used =
      [...sql.exec("SELECT 1 FROM app WHERE name = ?", name)][0] ||
      [...sql.exec("SELECT 1 FROM document WHERE substr(title, 1, ?) = ? LIMIT 1", `apps/${name}/`.length, `apps/${name}/`)][0];
    if (!used) return name;
  }
  return `site-app-${Date.now().toString(36)}`;
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * Move the website into the main app, once. Synchronous (one transaction):
 * safe to call from any request; returns the recorded state.
 */
export function migrateSite(storage: DurableObjectStorage, apps: CompanyApps): MigrationRow {
  const sql = storage.sql;
  const done = siteMigrationState(sql);
  if (done) return done;
  return storage.transactionSync(() => {
    const again = siteMigrationState(sql);
    if (again) return again;
    const now = new Date().toISOString();
    const { files, homeTitle } = servedWebsiteFiles(sql);
    const existing = [...sql.exec("SELECT name, production_version FROM app WHERE name = ?", MAIN_APP)][0] as
      | { name: string; production_version: string | null }
      | undefined;
    const prefix = MAIN_APP_FOLDER + "/";
    const record = (row: Omit<MigrationRow, "migrated_at">): MigrationRow => {
      sql.exec(
        "INSERT INTO site_migration (id, status, migrated_at, home_title, files, bytes, forms, renamed_app, moved_docs) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
        row.status,
        now,
        row.home_title,
        row.files,
        row.bytes,
        row.forms,
        row.renamed_app,
        row.moved_docs
      );
      return { ...row, migrated_at: now };
    };

    if (existing && existing.production_version && files.size === 0) {
      return record({ status: "kept_app", home_title: null, files: 0, bytes: 0, forms: 0, renamed_app: null, moved_docs: 0 });
    }

    // Free the name and the folder for the website
    let renamed: string | null = null;
    let moved = 0;
    const stray = ([...sql.exec("SELECT COUNT(*) AS n FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix)][0] as any).n as number;
    if (existing || stray > 0) {
      renamed = freeAppName(sql);
      if (existing) apps.renameApp(MAIN_APP, renamed);
      if (stray > 0) {
        sql.exec(
          "UPDATE document SET title = ? || substr(title, ?) WHERE substr(title, 1, ?) = ?",
          `apps/${renamed}/`,
          prefix.length + 1,
          prefix.length,
          prefix
        );
        moved = stray;
      }
      // A Git repo of that folder follows it
      sql.exec("UPDATE repo SET folder = ? WHERE folder = ?", `apps/${renamed}`, MAIN_APP_FOLDER);
    }

    if (files.size === 0) {
      return record({ status: "no_website", home_title: null, files: 0, bytes: 0, forms: 0, renamed_app: renamed, moved_docs: moved });
    }

    const list = [...files.entries()].map(([path, content]) => ({ path, content }));
    let bytes = 0;
    let forms = 0;
    for (const f of list) {
      bytes += utf8Bytes(f.content);
      if (/\.html?$/i.test(f.path)) forms += signupFormCount(f.content);
      sql.exec(
        "INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        prefix + f.path,
        f.content,
        now
      );
    }
    // The renamed app keeps the databases called "site"
    apps.createLiveApp(MAIN_APP, MAIN_APP_FOLDER, list, { facetKey: existing ? "_site" : undefined });
    return record({ status: "migrated", home_title: homeTitle, files: list.length, bytes, forms, renamed_app: renamed, moved_docs: moved });
  });
}

// ---------- Deleting the old website documents (once) ----------
//
// After the migration the website/* documents are an unused copy, and old AI
// runs left copies of the landing page with titles like
// "Landing Page — Acme (website/index.html)". Both go, permanently, only when
// the migration is known to be done:
// - status migrated: the app "site" exists in apps/site/ with a live version,
//   and every file of that version is a document under apps/site/ (so the
//   website stays complete without the old copy);
// - status no_website: there was nothing to copy.
// Anything else (not migrated yet, kept_app, new, a site that isn't live or
// lost files) is skipped with a reason, and looked at again on the next run.
// Only documents that existed at the migration (created_at <= migrated_at)
// go: a website/* title made later (a founder's rename) stays. A
// "(website/...)" copy only goes when it is an HTML page. Documents under
// apps/ are never touched. The result is recorded in site_migration
// (cleaned_at), so a second run deletes nothing.
//
// Runbook: everything is a dry run unless the delete is confirmed (POST
// /admin/api/cleanup-sites with the body {"confirm":"delete"}); the id and
// title of each deleted document are logged. To undo it for a company,
// restore that company's Durable Object with point-in-time recovery (kept
// for 30 days) to a moment just before its site_migration.cleaned_at.

/** A title ending in "(website/<path>)": an old AI copy of a website page. */
export const LEGACY_WEBSITE_COPY_RE = /\(website\/[^()]*\)\s*$/;

/** The title rule: website/<anything>, or an old copy titled
 *  "... (website/<path>)". Never apps/*. */
export function isOldWebsiteTitle(title: string): boolean {
  if (title.startsWith("apps/")) return false;
  return title.startsWith("website/") || LEGACY_WEBSITE_COPY_RE.test(title);
}

/** Content that is a full HTML page (after leading whitespace). */
export function looksLikeHtmlPage(content: string): boolean {
  return /^(?:<!doctype html|<html)/i.test(content.replace(/^[\s﻿]+/, ""));
}

/** The whole rule for one document: the title rule, created at or before the
 *  migration, and for a "(website/...)" copy, an HTML page. */
export function isOldWebsiteDoc(d: { title: string; created_at: string; content: string }, migratedAt: string): boolean {
  if (!isOldWebsiteTitle(d.title)) return false;
  if (!(String(d.created_at) <= migratedAt)) return false;
  return d.title.startsWith("website/") || looksLikeHtmlPage(d.content);
}

export type CleanupOutcome = "cleaned" | "would_clean" | "already_cleaned" | "skipped";

/** Titles listed per company in a result */
export const CLEANUP_TITLES_SHOWN = 20;

export interface CleanupResult {
  outcome: CleanupOutcome;
  /** Why it was skipped (outcome skipped) */
  reason?: string;
  /** The company's migration status (null: not migrated yet) */
  migration: MigrationStatus | null;
  /** Documents deleted (in a dry run: that would be deleted) */
  documents: number;
  /** The first CLEANUP_TITLES_SHOWN of their titles */
  titles?: string[];
  cleaned_at?: string | null;
}

/** Why this company's old website documents must stay for now, or null. */
export function cleanupSkipReason(sql: any, row: MigrationRow | null): string | null {
  if (!row) return "not_migrated";
  if (row.status === "no_website") return null;
  if (row.status !== "migrated") return "status_" + row.status;
  const app = [...sql.exec("SELECT folder, production_version FROM app WHERE name = ?", MAIN_APP)][0] as
    | { folder: string; production_version: string | null }
    | undefined;
  if (!app) return "no_site_app";
  if (app.folder !== MAIN_APP_FOLDER) return "site_folder_moved";
  if (!app.production_version) return "site_not_live";
  const version = [...sql.exec("SELECT id, source_version FROM app_version WHERE id = ? AND app = ? AND env = 'production'", app.production_version, MAIN_APP)][0] as
    | { id: string; source_version: string | null }
    | undefined;
  if (!version) return "site_version_missing";
  // A live version keeps its files under the preview it was promoted from
  const filesOf = version.source_version || version.id;
  const n = (q: string, ...args: unknown[]) => Number(([...sql.exec(q, ...args)][0] as any)?.n || 0);
  if (!n("SELECT COUNT(*) AS n FROM app_file WHERE version_id = ?", filesOf)) return "site_version_empty";
  const missing = n(
    "SELECT COUNT(*) AS n FROM app_file f WHERE f.version_id = ? AND NOT EXISTS (SELECT 1 FROM document d WHERE d.title = ? || f.path)",
    filesOf,
    MAIN_APP_FOLDER + "/"
  );
  return missing ? "site_files_missing" : null;
}

/** The documents the cleanup deletes (id and title), oldest first. */
export function oldWebsiteDocs(sql: any, migratedAt: string): { id: string; title: string }[] {
  // SQL only narrows it down (LIKE ignores case); isOldWebsiteDoc decides.
  // The start of the content is enough to recognise an HTML page.
  const rows = [...sql.exec(
    `SELECT id, title, created_at, substr(ltrim(content, char(32, 9, 10, 13, 12, 65279)), 1, 20) AS head FROM document
      WHERE (substr(title, 1, 8) = 'website/' OR title LIKE '%(website/%') AND created_at <= ?
      ORDER BY created_at ASC, rowid ASC`,
    migratedAt
  )] as { id: string; title: string; created_at: string; head: string }[];
  return rows
    .filter((r) => isOldWebsiteDoc({ title: String(r.title), created_at: String(r.created_at), content: String(r.head ?? "") }, migratedAt))
    .map((r) => ({ id: r.id, title: String(r.title) }));
}

/**
 * Delete the old website documents, once (see above). Synchronous, in one
 * transaction. A dry run (the default) only lists what would be deleted;
 * confirmDelete deletes, calling onDelete for each document first.
 */
export function cleanupOldWebsiteDocs(
  storage: { sql: any; transactionSync<T>(fn: () => T): T },
  opts: { confirmDelete?: boolean; onDelete?: (d: { id: string; title: string }) => void } = {}
): CleanupResult {
  const sql = storage.sql;
  return storage.transactionSync((): CleanupResult => {
    const row = siteMigrationState(sql);
    const migration = row ? row.status : null;
    if (row?.cleaned_at) return { outcome: "already_cleaned", migration, documents: Number(row.cleaned_docs || 0), cleaned_at: row.cleaned_at };
    const reason = cleanupSkipReason(sql, row);
    if (reason || !row) return { outcome: "skipped", reason: reason || "not_migrated", migration, documents: 0 };
    const docs = oldWebsiteDocs(sql, row.migrated_at);
    const titles = docs.slice(0, CLEANUP_TITLES_SHOWN).map((d) => d.title);
    if (opts.confirmDelete !== true) return { outcome: "would_clean", migration, documents: docs.length, titles };
    for (const d of docs) {
      opts.onDelete?.(d);
      sql.exec("DELETE FROM document WHERE id = ?", d.id);
    }
    const now = new Date().toISOString();
    sql.exec("UPDATE site_migration SET cleaned_at = ?, cleaned_docs = ? WHERE id = 1", now, docs.length);
    return { outcome: "cleaned", migration, documents: docs.length, titles, cleaned_at: now };
  });
}

