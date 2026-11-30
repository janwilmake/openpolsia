// Checks for deleting the old website documents (no Cloudflare needed):
// node scripts/check-site-cleanup.mjs
// - the title rule (isOldWebsiteTitle): website/*, old copies titled
//   "... (website/<path>)", never apps/* or anything else
// - when a company is skipped (migration not done, or the app "site" not
//   live in apps/site/ with all its files), and that a skip deletes nothing
// - the dry run counts and changes nothing; the real run deletes, records
//   cleaned_at, and a second run deletes nothing
// Runs the real migration (site-migration.ts) and cleanup with Node's SQLite
// standing in for the Durable Object's.
import { DatabaseSync } from "node:sqlite";
import { CompanyApps, ensureAppTables } from "../src/apps";
import {
  ensureSiteMigrationTable,
  SITE_MIGRATION_TABLE_SQL,
  migrateSite,
  markNewCompany,
  siteMigrationState,
  isOldWebsiteTitle,
  cleanupOldWebsiteDocs,
  cleanupSkipReason
} from "../src/site-migration";

let failures = 0;
function ok(cond: unknown, msg: string, detail?: unknown) {
  console.log((cond ? "  ok   " : "  FAIL ") + msg);
  if (!cond) {
    failures++;
    if (detail !== undefined) console.log("       " + String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 600));
  }
}

/** The Durable Object's sql.exec on Node's SQLite (several statements only
 *  without arguments, like the schema setup). */
function shim(db: DatabaseSync) {
  return {
    exec(q: string, ...args: any[]) {
      const select = /^\s*(SELECT|WITH)/i.test(q);
      if (!select && !args.length) {
        db.exec(q);
        return Object.assign([], { toArray: () => [] });
      }
      const st = db.prepare(q);
      const rows = select ? (st.all(...args) as any[]) : (st.run(...args), []);
      return Object.assign(
        rows.map((r) => ({ ...r })),
        { toArray: () => rows }
      );
    }
  };
}

/** A company's storage: the tables the migration and the cleanup use. */
function company() {
  const db = new DatabaseSync(":memory:");
  const sql = shim(db);
  db.exec("CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL)");
  db.exec("CREATE TABLE repo (name TEXT PRIMARY KEY, folder TEXT)");
  ensureAppTables(sql);
  ensureSiteMigrationTable(sql);
  const storage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const out = fn();
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  };
  const apps = new CompanyApps({ sql, state: {} as any, env: {} as any, companyId: async () => "c1", isPaid: async () => false });
  let n = 0;
  const add = (title: string, content = "text") =>
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${++n}`, title, content, new Date().toISOString());
  const titles = () => ([...sql.exec("SELECT title FROM document ORDER BY title")] as any[]).map((r) => String(r.title));
  return { db, sql, storage, apps, add, titles };
}

const HTML = "<!doctype html><html><body>Hi</body></html>";
const LANDING_COPY = "Landing Page — Craftcode Studio (website/index.html)";

// ---------- The title rule ----------
console.log("titles");
for (const t of [
  "website/index.html",
  "website/about.html",
  "website/images/hero.jpg",
  "website/",
  LANDING_COPY,
  "Landing Page (website/index.html)  ",
  "About page copy (website/about/team.html)",
  "(website/x)"
]) {
  ok(isOldWebsiteTitle(t), `deleted: ${JSON.stringify(t)}`);
}
for (const t of [
  "apps/site/index.html",
  "apps/site/website/index.html",
  "apps/booking/Landing (website/index.html)",
  "Mission",
  "Website plan",
  "website",
  "websites/index.html",
  "Website/index.html",
  "my website/index.html",
  "Landing (website/index.html) draft",
  "Landing (website/a) (b)",
  "Landing (website/a(b))",
  "Landing (Website/index.html)",
  "Landing (site/index.html)",
  "notes/website/index.html"
]) {
  ok(!isOldWebsiteTitle(t), `kept: ${JSON.stringify(t)}`);
}

// ---------- The table ----------
console.log("table");
{
  const db = new DatabaseSync(":memory:");
  const sql = shim(db);
  sql.exec(SITE_MIGRATION_TABLE_SQL);
  sql.exec("INSERT INTO site_migration (id, status, migrated_at) VALUES (1, 'migrated', 'x')");
  ensureSiteMigrationTable(sql);
  ensureSiteMigrationTable(sql);
  const row = siteMigrationState(sql)!;
  ok(row.status === "migrated" && row.cleaned_at === null && row.cleaned_docs === 0, "an existing table gets cleaned_at and cleaned_docs (twice is fine)", row);
}

// ---------- A migrated company ----------
console.log("migrated company");
{
  const c = company();
  c.add("website/index.html", HTML);
  c.add("website/about.html", HTML);
  c.add("website/images/hero.jpg", "AAAA");
  c.add(LANDING_COPY, HTML);
  c.add("Mission");
  c.add("Website plan");
  c.add("apps/booking/Notes (website/index.html)");
  // SQL LIKE ignores case; the rule doesn't
  c.add("Draft (WEBSITE/index.html)");
  ok(cleanupOldWebsiteDocs(c.storage).reason === "not_migrated", "before the migration: skipped (not_migrated)");
  ok(c.titles().length === 8, "a skip deletes nothing");

  const m = migrateSite(c.storage as any, c.apps);
  ok(m.status === "migrated" && m.files === 3, "the migration copied the website", m);
  ok(cleanupSkipReason(c.sql, siteMigrationState(c.sql)) === null, "nothing off after the migration");

  const before = c.titles();
  const dry = cleanupOldWebsiteDocs(c.storage, { dry: true });
  ok(dry.outcome === "would_clean" && dry.documents === 4 && dry.migration === "migrated", "dry run: 4 documents would go", dry);
  ok(JSON.stringify(c.titles()) === JSON.stringify(before) && !siteMigrationState(c.sql)!.cleaned_at, "dry run: nothing deleted, nothing recorded");

  const run = cleanupOldWebsiteDocs(c.storage);
  ok(run.outcome === "cleaned" && run.documents === 4 && !!run.cleaned_at, "cleaned: 4 documents", run);
  const left = c.titles();
  ok(
    JSON.stringify(left) ===
      JSON.stringify(["Draft (WEBSITE/index.html)", "Mission", "Website plan", "apps/booking/Notes (website/index.html)", "apps/site/about.html", "apps/site/images/hero.jpg", "apps/site/index.html"]),
    "only the old website documents are gone (apps/* and other titles stay)",
    left
  );
  const row = siteMigrationState(c.sql)!;
  ok(row.cleaned_at === run.cleaned_at && row.cleaned_docs === 4 && row.status === "migrated", "recorded in site_migration", row);

  c.add("website/late.html");
  const again = cleanupOldWebsiteDocs(c.storage);
  ok(again.outcome === "already_cleaned" && again.documents === 4 && c.titles().includes("website/late.html"), "a second run does nothing", again);
  ok(cleanupOldWebsiteDocs(c.storage, { dry: true }).outcome === "already_cleaned", "a dry run after it says already_cleaned");
}

// ---------- A company that had no website ----------
console.log("no website");
{
  const c = company();
  c.add("Mission");
  const m = migrateSite(c.storage as any, c.apps);
  ok(m.status === "no_website", "the migration found nothing to copy", m);
  c.add("Old copy (website/index.html)");
  const run = cleanupOldWebsiteDocs(c.storage);
  ok(run.outcome === "cleaned" && run.documents === 1 && JSON.stringify(c.titles()) === '["Mission"]', "no app needed: the old copy goes", run);
}
{
  const c = company();
  migrateSite(c.storage as any, c.apps);
  const run = cleanupOldWebsiteDocs(c.storage);
  ok(run.outcome === "cleaned" && run.documents === 0 && !!siteMigrationState(c.sql)!.cleaned_at, "nothing to delete: still recorded as done", run);
}

// ---------- Skips ----------
console.log("skips");
/** A migrated company, then `breakIt`; the cleanup must skip it with `reason`
 *  and delete nothing. */
function skips(reason: string, breakIt: (c: ReturnType<typeof company>) => void) {
  const c = company();
  c.add("website/index.html", HTML);
  c.add("website/about.html", HTML);
  c.add(LANDING_COPY, HTML);
  migrateSite(c.storage as any, c.apps);
  breakIt(c);
  const before = c.titles();
  const dry = cleanupOldWebsiteDocs(c.storage, { dry: true });
  const run = cleanupOldWebsiteDocs(c.storage);
  ok(
    dry.outcome === "skipped" && run.outcome === "skipped" && run.reason === reason && run.documents === 0 &&
      JSON.stringify(c.titles()) === JSON.stringify(before) && before.includes("website/index.html") && !siteMigrationState(c.sql)?.cleaned_at,
    `skipped (${reason}), nothing deleted`,
    { dry, run }
  );
}
const prod = (c: ReturnType<typeof company>) => String(([...c.sql.exec("SELECT production_version FROM app WHERE name = 'site'")][0] as any).production_version);
skips("status_kept_app", (c) => c.sql.exec("UPDATE site_migration SET status = 'kept_app'"));
skips("status_new", (c) => c.sql.exec("UPDATE site_migration SET status = 'new'"));
skips("no_site_app", (c) => c.sql.exec("DELETE FROM app WHERE name = 'site'"));
skips("site_folder_moved", (c) => c.sql.exec("UPDATE app SET folder = 'apps/other' WHERE name = 'site'"));
skips("site_not_live", (c) => c.sql.exec("UPDATE app SET production_version = NULL WHERE name = 'site'"));
skips("site_version_missing", (c) => c.sql.exec("DELETE FROM app_version WHERE id = ?", prod(c)));
// A live version's files are those of the preview it came from
skips("site_version_empty", (c) =>
  c.sql.exec("DELETE FROM app_file WHERE version_id = (SELECT COALESCE(source_version, id) FROM app_version WHERE id = ?)", prod(c))
);
skips("site_files_missing", (c) => c.sql.exec("DELETE FROM document WHERE title = 'apps/site/about.html'"));
{
  const c = company();
  c.add("website/index.html", HTML);
  markNewCompany(c.sql);
  ok(cleanupOldWebsiteDocs(c.storage).reason === "status_new" && c.titles().length === 1, "a new company is skipped");
}

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
