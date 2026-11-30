// Checks for deleting the old website documents (no Cloudflare needed):
// node scripts/check-site-cleanup.mjs
// - the title rule (isOldWebsiteTitle): website/*, old copies titled
//   "... (website/<path>)", never apps/* or anything else; and the rest of
//   the rule: created at or before the migration, copies only as HTML pages
// - when a company is skipped (migration not done, or the app "site" not
//   live in apps/site/ with all its files), and that a skip deletes nothing
// - the default is a dry run that lists titles and changes nothing; only
//   confirmDelete deletes (reporting id and title), records cleaned_at, and
//   a second run deletes nothing
// - which admin writes get through (admin-guard.ts): Origin, bearer, JSON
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
  cleanupSkipReason,
  isOldWebsiteDoc,
  looksLikeHtmlPage
} from "../src/site-migration";
import { adminWriteRefusal } from "../src/admin-guard";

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
  // Documents are older than the migration unless said otherwise
  const add = (title: string, content = "text", createdAt = BEFORE) =>
    sql.exec("INSERT INTO document (id, title, content, created_at) VALUES (?, ?, ?, ?)", `d${++n}`, title, content, createdAt);
  const titles = () => ([...sql.exec("SELECT title FROM document ORDER BY title")] as any[]).map((r) => String(r.title));
  return { db, sql, storage, apps, add, titles };
}

const HTML = "<!doctype html><html><body>Hi</body></html>";
const LANDING_COPY = "Landing Page — Craftcode Studio (website/index.html)";
const BEFORE = "2026-01-01T00:00:00.000Z";
const LATER = "2999-01-01T00:00:00.000Z";
const DELETE = { confirmDelete: true } as const;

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
  c.add("Draft (WEBSITE/index.html)", HTML);
  // A copy that is an HTML page after whitespace (and a byte-order mark)
  c.add("About copy (website/about.html)", "﻿ \n\t<!DOCTYPE HTML>\n<html></html>");
  c.add("Old home (website/index.html)", "  <HTML lang=en><body></body></HTML>");
  // A "(website/...)" title that isn't an HTML page stays
  c.add("Notes on the copy (website/index.html)", "We should rewrite <!doctype html> later");
  ok(cleanupOldWebsiteDocs(c.storage, DELETE).reason === "not_migrated", "before the migration: skipped (not_migrated)");
  ok(c.titles().length === 11, "a skip deletes nothing");

  const m = migrateSite(c.storage as any, c.apps);
  ok(m.status === "migrated" && m.files === 3, "the migration copied the website", m);
  ok(cleanupSkipReason(c.sql, siteMigrationState(c.sql)) === null, "nothing off after the migration");
  // Made after the migration (a founder's rename, a new copy): they stay
  c.add("website/renamed-later.md", "text", LATER);
  c.add("Later copy (website/index.html)", HTML, LATER);

  const before = c.titles();
  const gone = ["website/index.html", "website/about.html", "website/images/hero.jpg", LANDING_COPY, "About copy (website/about.html)", "Old home (website/index.html)"];
  const dry = cleanupOldWebsiteDocs(c.storage);
  ok(
    dry.outcome === "would_clean" && dry.documents === 6 && dry.migration === "migrated" && JSON.stringify([...dry.titles!].sort()) === JSON.stringify([...gone].sort()),
    "the default is a dry run: 6 documents would go, with their titles",
    dry
  );
  ok(JSON.stringify(c.titles()) === JSON.stringify(before) && !siteMigrationState(c.sql)!.cleaned_at, "dry run: nothing deleted, nothing recorded");
  ok(cleanupOldWebsiteDocs(c.storage, { confirmDelete: "yes" as any }).outcome === "would_clean", "only confirmDelete: true deletes");

  const logged: { id: string; title: string }[] = [];
  const run = cleanupOldWebsiteDocs(c.storage, { confirmDelete: true, onDelete: (d) => logged.push(d) });
  ok(run.outcome === "cleaned" && run.documents === 6 && !!run.cleaned_at, "cleaned: 6 documents", run);
  ok(logged.length === 6 && logged.every((d) => /^d\d+$/.test(d.id) && gone.includes(d.title) && Object.keys(d).length === 2), "each delete reported with id and title only", logged);
  const left = c.titles();
  ok(
    JSON.stringify(left) ===
      JSON.stringify([
        "Draft (WEBSITE/index.html)",
        "Later copy (website/index.html)",
        "Mission",
        "Notes on the copy (website/index.html)",
        "Website plan",
        "apps/booking/Notes (website/index.html)",
        "apps/site/about.html",
        "apps/site/images/hero.jpg",
        "apps/site/index.html",
        "website/renamed-later.md"
      ]),
    "only the old website documents are gone (apps/*, later, non-HTML copies and other titles stay)",
    left
  );
  const row = siteMigrationState(c.sql)!;
  ok(row.cleaned_at === run.cleaned_at && row.cleaned_docs === 6 && row.status === "migrated", "recorded in site_migration", row);

  c.add("website/late.html");
  const again = cleanupOldWebsiteDocs(c.storage, DELETE);
  ok(again.outcome === "already_cleaned" && again.documents === 6 && c.titles().includes("website/late.html"), "a second run does nothing", again);
  ok(cleanupOldWebsiteDocs(c.storage).outcome === "already_cleaned", "a dry run after it says already_cleaned");
}
{
  // At most 20 titles per company; the count is the total
  const c = company();
  c.add("website/index.html", HTML);
  for (let i = 0; i < 30; i++) c.add(`website/page-${i}.html`, HTML);
  migrateSite(c.storage as any, c.apps);
  const dry = cleanupOldWebsiteDocs(c.storage);
  ok(dry.documents === 31 && dry.titles!.length === 20, "dry run: 20 titles shown, 31 counted", { documents: dry.documents, titles: dry.titles?.length });
}

// ---------- A company that had no website ----------
console.log("no website");
{
  const c = company();
  c.add("Mission");
  const m = migrateSite(c.storage as any, c.apps);
  ok(m.status === "no_website", "the migration found nothing to copy", m);
  // An old copy dated before the migration (added afterwards here, or the
  // migration would have taken it as the home page): no app is needed
  c.add("Old copy (website/index.html)", HTML);
  const run = cleanupOldWebsiteDocs(c.storage, DELETE);
  ok(run.outcome === "cleaned" && run.documents === 1 && JSON.stringify(c.titles()) === '["Mission"]', "no app needed: the old copy goes", run);
}
{
  const c = company();
  migrateSite(c.storage as any, c.apps);
  const run = cleanupOldWebsiteDocs(c.storage, DELETE);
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
  const dry = cleanupOldWebsiteDocs(c.storage);
  const run = cleanupOldWebsiteDocs(c.storage, DELETE);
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
  ok(cleanupOldWebsiteDocs(c.storage, DELETE).reason === "status_new" && c.titles().length === 1, "a new company is skipped");
}

// ---------- The rest of the document rule ----------
console.log("document rule");
const at = "2026-06-01T00:00:00.000Z";
const doc = (title: string, content: string, created_at = BEFORE) => isOldWebsiteDoc({ title, content, created_at }, at);
ok(doc("website/hero.jpg", "AAAA"), "website/*: any content");
ok(doc("website/x.html", HTML, at), "created at the migration itself counts");
ok(!doc("website/x.html", HTML, "2026-06-01T00:00:00.001Z"), "created after the migration: kept");
ok(doc(LANDING_COPY, "\n  <!doctype html>"), "copy: HTML after whitespace");
ok(doc(LANDING_COPY, "<HTML>"), "copy: <html in capitals");
ok(!doc(LANDING_COPY, "# Landing page\n<!doctype html>"), "copy: Markdown that mentions HTML is kept");
ok(!doc(LANDING_COPY, ""), "copy: empty is kept");
ok(!doc("apps/site/index.html", HTML), "apps/*: never");
ok(looksLikeHtmlPage("<!doctype html>") && looksLikeHtmlPage("<html lang=en>") && !looksLikeHtmlPage("<!doctype xml>") && !looksLikeHtmlPage("text <html>"), "looksLikeHtmlPage");

// ---------- Admin writes (admin-guard.ts) ----------
console.log("admin writes");
const ENV = { BETTER_AUTH_URL: "https://openpolsia.com" };
const req = (method: string, path: string, headers: Record<string, string> = {}, host = "https://openpolsia.com") => {
  const url = new URL(host + path);
  return adminWriteRefusal(new Request(url, { method, headers }), url, ENV);
};
const JSON_CT = { "content-type": "application/json" };
const BEARER = { authorization: "Bearer opa_abcDEF123_-" };
const OWN = { origin: "https://openpolsia.com" };
ok(req("GET", "/admin/api/companies") === null, "GET: no check");
ok(req("POST", "/admin/api/cleanup-sites", { ...OWN, ...JSON_CT }) === null, "the admin page (own origin, JSON): allowed");
ok(req("POST", "/admin/api/cleanup-sites", { ...BEARER, ...JSON_CT }) === null, "opadmin.sh (bearer, no Origin, JSON): allowed");
ok(req("POST", "/admin/api/cleanup-sites", { origin: "https://acme.openpolsia.com", ...JSON_CT, ...BEARER })?.status === 403, "a company site (same site): 403, even with a bearer header");
ok(req("POST", "/admin/api/cleanup-sites", { origin: "null", ...JSON_CT })?.status === 403, "Origin null: 403");
ok(req("POST", "/admin/api/cleanup-sites", { origin: "https://evil.example", ...JSON_CT })?.status === 403, "another site: 403");
ok(req("POST", "/admin/api/cleanup-sites", JSON_CT)?.status === 403, "no Origin and no bearer token: 403");
ok(req("POST", "/admin/api/cleanup-sites", { authorization: "Bearer xyz", ...JSON_CT })?.status === 403, "a bearer that isn't an admin token: 403");
ok(req("DELETE", "/admin/api/x", JSON_CT)?.status === 403 && req("PUT", "/admin/api/x", JSON_CT)?.status === 403 && req("PATCH", "/admin/api/x", JSON_CT)?.status === 403, "PUT, PATCH and DELETE too");
ok(req("POST", "/admin/api/cleanup-sites", { ...OWN, "content-type": "text/plain" })?.status === 415, "a text/plain body (a form): 415");
ok(req("POST", "/admin/api/cleanup-sites", { ...BEARER })?.status === 415, "no Content-Type: 415");
ok(req("POST", "/admin/api/cleanup-sites", { ...OWN, "content-type": "application/json; charset=utf-8" }) === null, "JSON with a charset: allowed");
ok(req("POST", "/admin/api/device/start", {}) === null, "device login start (opadmin.sh login: no Origin, no body): allowed");
ok(req("POST", "/admin/api/device/token", JSON_CT) === null, "device login token (no token yet, JSON): allowed");
ok(req("POST", "/admin/api/device/token", {})?.status === 415, "device login token without JSON: 415");
ok(req("POST", "/admin/api/device/start", { origin: "https://acme.openpolsia.com" })?.status === 403, "device login from a company site: 403");
ok(
  req("POST", "/admin/passkey/auth/verify", { origin: "http://localhost:8787", ...JSON_CT }, "http://localhost:8787") === null &&
    req("POST", "/admin/passkey/auth/verify", { origin: "http://localhost:8787", ...JSON_CT })?.status === 403,
  "local dev origin only on the local server"
);

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
