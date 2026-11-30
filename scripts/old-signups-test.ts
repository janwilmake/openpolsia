// Checks for the one-time export of the old website sign-ups
// (src/old-signups.ts), with Node's built-in SQLite standing in for the
// Durable Object's: CSV escaping, newest first, one document (parts only
// when it doesn't fit), the tables dropped in the same transaction and
// never before the document is written, a dry run by default, idempotence,
// and the routes (admin batch body, owner proxy block, admin write guard).
// Run: npm run check:old-signups (scripts/check-old-signups.mjs bundles this).
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  OLD_SIGNUPS_TITLE,
  csvField,
  signupCsvParts,
  partTitles,
  exportOldSignups,
  parseExportRequest,
  type Storage
} from "../src/old-signups";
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
      const select = /^\s*(SELECT|WITH|PRAGMA)/i.test(q);
      if (!select && !args.length) {
        db.exec(q);
        return Object.assign([], { toArray: () => [] });
      }
      const st = db.prepare(q);
      const rows = select ? (st.all(...args) as any[]).map((r) => ({ ...r })) : (st.run(...args), []);
      return Object.assign(rows, { toArray: () => rows });
    }
  };
}

/** An old company: the document tables (with the DO's revision triggers)
 *  and, unless left out, the old lead and signup_ip tables. */
function company(opts: { lead?: boolean; signupIp?: boolean; documents?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const sql = shim(db);
  if (opts.documents !== false) {
    db.exec(`CREATE TABLE document (id TEXT PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE document_rev (id TEXT PRIMARY KEY, rev INTEGER NOT NULL DEFAULT 0);
      CREATE TRIGGER document_rev_insert AFTER INSERT ON document BEGIN
        INSERT OR REPLACE INTO document_rev (id, rev) VALUES (NEW.id, COALESCE((SELECT rev FROM document_rev WHERE id = NEW.id), 0) + 1);
      END;
      CREATE TABLE document_source (id TEXT PRIMARY KEY, host TEXT NOT NULL, saved_at TEXT NOT NULL);
      CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT NOT NULL);`);
  }
  // The schema of the removed form (git log -S "CREATE TABLE IF NOT EXISTS lead")
  if (opts.lead !== false) db.exec("CREATE TABLE lead (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT, message TEXT, page TEXT, created_at TEXT NOT NULL)");
  if (opts.signupIp !== false) db.exec("CREATE TABLE signup_ip (day TEXT NOT NULL, hash TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, hash))");
  const storage: Storage = {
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
  const lead = (email: string, created_at: string, name: string | null = null, message: string | null = null, page: string | null = "/") =>
    db.prepare("INSERT INTO lead (id, email, name, message, page, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), email, name, message, page, created_at);
  const tables = () => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as any[]).map((r) => r.name);
  const docs = () => db.prepare("SELECT id, title, content FROM document ORDER BY title").all() as any[];
  return { db, sql, storage, lead, tables, docs };
}

/** RFC 4180 reader (for checking what was written) */
function parseCsv(text: string): string[][] {
  text = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let f = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (f += '"'), i++;
      else if (ch === '"') q = false;
      else f += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") row.push(f), (f = "");
    else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(f), rows.push(row), (row = []), (f = ""), i++;
    } else f += ch;
  }
  if (f || row.length) row.push(f), rows.push(row);
  return rows;
}

// ---------- CSV ----------
console.log("csv");
ok(csvField("a@b.co") === "a@b.co" && csvField(null) === "" && csvField(undefined) === "" && csvField(3) === "3", "plain values as they are, empty for NULL");
ok(csvField('say "hi", ok') === '"say ""hi"", ok"', "quotes doubled, quoted when there is a comma or a quote");
ok(csvField("line 1\nline 2") === '"line 1\nline 2"' && csvField("a\r\nb") === '"a\r\nb"', "line breaks are quoted");
ok(csvField("=HYPERLINK(1)") === "'=HYPERLINK(1)" && csvField("+1") === "'+1" && csvField("-x") === "'-x" && csvField("@sum") === "'@sum", "formulas don't run in a spreadsheet");
ok(csvField("=a,b") === `"'=a,b"`, "both");
ok(csvField("Zoë 日本") === "Zoë 日本", "unicode as is");

// ---------- Export ----------
console.log("export");
{
  const c = company();
  c.lead("old@example.com", "2026-10-01T10:00:00.000Z", "Old", null, "/");
  c.lead("new@example.com", "2026-11-28T10:00:00.000Z", 'Ann "A", Jr', "Hi,\nplease =1+1", "/pricing?ref=x_post");
  c.lead("mid@example.com", "2026-11-01T10:00:00.000Z", null, "@cmd", null);
  c.db.prepare("INSERT INTO signup_ip VALUES ('2026-11-28', 'h1', 2)").run();
  c.db.prepare("INSERT INTO task VALUES ('t1', 'keep me')").run();

  const dry = exportOldSignups(c.storage);
  ok(dry.outcome === "dry" && dry.rows === 3 && dry.documents.length === 1 && dry.documents[0] === OLD_SIGNUPS_TITLE, "the default is a dry run: the count and the document it would write", dry);
  ok(c.tables().includes("lead") && c.tables().includes("signup_ip") && c.docs().length === 0, "a dry run changes nothing");
  ok(exportOldSignups(c.storage, { confirm: "export" as any }).outcome === "dry", "confirm must be exactly true");

  const out = exportOldSignups(c.storage, { confirm: true, now: "2026-12-01T09:00:00.000Z" });
  ok(out.outcome === "exported" && out.rows === 3 && out.documents.length === 1 && out.tables.join() === "lead,signup_ip", "exported", out);
  const docs = c.docs();
  ok(docs.length === 1 && docs[0].title === "Sign-ups before 30 Nov 2026.csv", "one document with the agreed title", docs.map((d) => d.title));
  ok(docs[0].content.startsWith("﻿email,") && !docs[0].content.slice(1).includes("﻿"), "a UTF-8 BOM first (for Excel), once");
  const rows = parseCsv(docs[0].content);
  ok(JSON.stringify(rows[0]) === JSON.stringify(["email", "name", "message", "page", "created_at"]), "a header row", rows[0]);
  ok(rows.slice(1).map((r) => r[0]).join() === "new@example.com,mid@example.com,old@example.com", "newest first", rows.map((r) => r[0]));
  ok(rows[1][1] === 'Ann "A", Jr' && rows[1][2] === "Hi,\nplease =1+1" && rows[1][3] === "/pricing?ref=x_post", "escaping survives a round trip", rows[1]);
  ok(rows[2][1] === "" && rows[2][2] === "'@cmd" && rows[2][3] === "", "NULL is empty; a formula-like value is defused", rows[2]);
  ok(rows.length === 4 && docs[0].content.endsWith("\r\n"), "every row ends with CRLF, nothing else in the file");
  ok(!c.tables().includes("lead") && !c.tables().includes("signup_ip"), "lead and signup_ip are dropped");
  ok(c.tables().includes("task") && (c.db.prepare("SELECT COUNT(*) AS n FROM task").get() as any).n === 1, "nothing else touched");
  ok((c.db.prepare("SELECT host FROM document_source WHERE id = ?").get(docs[0].id) as any)?.host === "the website's old sign-up form", "the AI reads it as untrusted (document_source)");
  ok((c.db.prepare("SELECT rev FROM document_rev WHERE id = ?").get(docs[0].id) as any)?.rev === 1, "a normal document (the revision trigger ran)");
  const again = exportOldSignups(c.storage, { confirm: true });
  ok(again.outcome === "nothing" && c.docs().length === 1, "a second run does nothing", again);
}
{
  const c = company();
  const out = exportOldSignups(c.storage, { confirm: true });
  ok(out.outcome === "dropped" && out.rows === 0 && out.documents.length === 0 && c.docs().length === 0, "no rows: no document", out);
  ok(!c.tables().includes("lead") && !c.tables().includes("signup_ip"), "... and the tables are dropped");
}
{
  const c = company({ lead: false });
  const out = exportOldSignups(c.storage, { confirm: true });
  ok(out.outcome === "dropped" && out.tables.join() === "signup_ip" && !c.tables().includes("signup_ip"), "only signup_ip: dropped", out);
}
{
  const c = company({ lead: false, signupIp: false });
  ok(exportOldSignups(c.storage, { confirm: true }).outcome === "nothing", "neither table (a new company): nothing");
}
{
  // Never drop before the document is written
  const c = company({ documents: false });
  c.lead("a@example.com", "2026-11-01T00:00:00.000Z");
  const out = exportOldSignups(c.storage, { confirm: true });
  ok(out.outcome === "refused" && /document/.test(out.reason || "") && c.tables().includes("lead") && (c.db.prepare("SELECT COUNT(*) AS n FROM lead").get() as any).n === 1, "no document table: refused, nothing is dropped", out);
}
{
  // ... nor unmarked: without document_source the AI couldn't tell it's untrusted
  const c = company();
  c.db.exec("DROP TABLE document_source");
  c.lead("a@example.com", "2026-11-01T00:00:00.000Z");
  const out = exportOldSignups(c.storage, { confirm: true });
  ok(out.outcome === "refused" && out.reason === "no document_source table" && c.docs().length === 0 && c.tables().includes("lead"), "no document_source table: refused, nothing written or dropped", out);
  // The DO's route runs DOC_REV_SQL (src/bash-routes.ts) first, which makes it
  c.db.exec("CREATE TABLE IF NOT EXISTS document_source (id TEXT PRIMARY KEY, host TEXT NOT NULL, saved_at TEXT NOT NULL)");
  ok(exportOldSignups(c.storage, { confirm: true }).outcome === "exported" && c.docs().length === 1, "... and with it the export goes through");
}
{
  // A failing insert rolls back everything, including the first part
  const c = company();
  for (let i = 0; i < 30; i++) c.lead(`p${i}@example.com`, `2026-11-${String(1 + (i % 28)).padStart(2, "0")}T00:00:${String(i).padStart(2, "0")}.000Z`, "n" + i, "m".repeat(50));
  c.db.exec("CREATE TRIGGER no_second BEFORE INSERT ON document WHEN (SELECT COUNT(*) FROM document) >= 1 BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
  let threw = false;
  try {
    exportOldSignups(c.storage, { confirm: true, maxBytes: 800 });
  } catch {
    threw = true;
  }
  ok(threw && c.docs().length === 0 && c.tables().includes("lead") && c.tables().includes("signup_ip"), "one transaction: a failure halfway leaves no document and both tables");
}

// ---------- Parts ----------
console.log("parts");
{
  const c = company();
  for (let i = 0; i < 40; i++) c.lead(`p${i}@example.com`, `2026-11-01T00:00:${String(i).padStart(2, "0")}.000Z`, "n" + i, "m".repeat(50));
  const out = exportOldSignups(c.storage, { confirm: true, maxBytes: 1000 });
  const docs = c.docs();
  ok(out.outcome === "exported" && docs.length > 1 && docs.length === out.documents.length, "too large for one document: numbered parts", out.documents);
  ok(out.documents[0] === `Sign-ups before 30 Nov 2026 (part 1 of ${docs.length}).csv`, "part titles", out.documents);
  ok(docs.every((d) => new TextEncoder().encode(d.content).length <= 1000), "every part fits");
  const byPart = out.documents.map((t) => parseCsv(docs.find((d) => d.title === t)!.content));
  ok(byPart.every((rows) => rows[0][0] === "email"), "every part has the header");
  const emails = byPart.flatMap((rows) => rows.slice(1).map((r) => r[0]));
  ok(emails.length === 40 && new Set(emails).size === 40 && emails[0] === "p39@example.com" && emails[39] === "p0@example.com", "all rows once, newest first across the parts", emails.slice(0, 3));
}
ok(partTitles(1).join() === OLD_SIGNUPS_TITLE && partTitles(3)[2] === "Sign-ups before 30 Nov 2026 (part 3 of 3).csv", "partTitles");
ok(signupCsvParts(["email"], []).join() === "\uFEFFemail\r\n", "no rows: just the BOM and the header");

// ---------- The routes ----------
console.log("routes");
const U = new URL("https://openpolsia.com/admin/api/export-old-signups");
ok(parseExportRequest("", U).dry && parseExportRequest("{}", U).dry, "no body: a dry run");
ok(!parseExportRequest('{"confirm":"export"}', U).dry, '{"confirm":"export"}: the real run');
ok(parseExportRequest('{"confirm":"delete"}', U).dry && parseExportRequest('{"confirm":"export","dry":false}', U).dry, "any other confirm, or any dry field: dry");
ok(parseExportRequest('{"confirm":"export"}', new URL(U.href + "?dry=0")).dry, "a dry parameter: dry");
ok(parseExportRequest('["confirm","export"]', U).dry && parseExportRequest("not json", U).dry, "not a JSON object: dry");
ok(parseExportRequest('{"limit":500,"after":"c9"}', U).limit === 50 && parseExportRequest('{"limit":500,"after":"c9"}', U).after === "c9" && parseExportRequest("{}", U).limit === 20, "limit 1-50 (default 20), after");
const ENV = { BETTER_AUTH_URL: "https://openpolsia.com" };
const write = (headers: Record<string, string>) => adminWriteRefusal(new Request(U, { method: "POST", headers }), U, ENV);
ok(write({ origin: "https://openpolsia.com", "content-type": "application/json" }) === null, "admin page (own origin, JSON): allowed");
ok(write({ authorization: "Bearer opa_abcDEF123_-", "content-type": "application/json" }) === null, "opadmin.sh (bearer, JSON): allowed");
ok(write({ origin: "https://acme.openpolsia.com", "content-type": "application/json" })?.status === 403, "a company site: 403");
ok(write({ origin: "https://openpolsia.com", "content-type": "text/plain" })?.status === 415, "a form post: 415");
// The worker's owner proxy (/api/company/:id/...) refuses the DO route
const root = process.cwd();
const worker = readFileSync(join(root, "src/worker.ts"), "utf8");
const block = worker.slice(worker.indexOf("// Internal DO routes that owners can't call directly"), worker.indexOf("// Verify ownership"));
ok(block.includes('doPath.startsWith("/old-signups-export")'), "owners can't call the DO route");
const adminSrc = readFileSync(join(root, "src/admin.ts"), "utf8");
ok(/path === "\/admin\/api\/export-old-signups" && method === "POST"\) \{\s*await audit\(/.test(adminSrc), "the admin route is audited");
const doSrc = readFileSync(join(root, "src/company-do.ts"), "utf8");
const route = doSrc.slice(doSrc.indexOf('url.pathname === "/old-signups-export"'), doSrc.indexOf("await this.ensureInit("));
ok(route.length > 0 && /sql\.exec\(DOC_REV_SQL\)[\s\S]*exportOldSignups\(/.test(route), "the DO route makes document_source (DOC_REV_SQL) before the export, before ensureInit");

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
