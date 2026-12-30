// Tests for app scripts (src/app-scripts.ts, the script and restore
// operations in the class App wrapper of src/app-runtime.ts, CompanyApps in
// src/apps.ts): SQL and JS scripts, one transaction with rollback on error,
// preview first by content hash, run records, the undo by the object's
// point-in-time bookmark (a fake of Durable Object PITR, app-fakes.ts
// fakePitr: local workerd has none) and the founder's card, limits, and
// that scripts are never deployed or served.
// The wrapper really runs (Node imports the generated modules); the Worker
// Loader, facets and SQLite are fakes (scripts/app-fakes.ts), not workerd.
// Run: npm run check:app-scripts (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { splitSql, forbiddenStatement, scriptPath, isScriptContent, SCRIPT_LIMITS, UNDO_DAYS } from "../src/capabilities/hosting/app-scripts";
import { APP_RESTORE_DB_ACTION, APP_SCRIPT_NO_UNDO_ACTION, scriptEnv } from "../src/capabilities/hosting/apps";
import { createCard } from "../src/platform/cards";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { decideCard } from "../src/platform/cards";
import { saveSecret } from "../src/platform/secrets";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { fakeCompany, deleteForGood } from "./app-fakes";
import type { RuntimeRegistry } from "../src/capabilities/hosting/runtimes/index";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const APP = `import { DurableObject } from "cloudflare:workers";
export class App extends DurableObject {
  async fetch(request) {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS signups (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT)");
    const url = new URL(request.url);
    if (url.pathname === "/kv") { if (url.searchParams.has("set")) await this.ctx.storage.put("k", url.searchParams.get("set")); return new Response(String(await this.ctx.storage.get("k"))); }
    if (request.method === "POST") { sql.exec("INSERT INTO signups (email, name) VALUES (?, ?)", url.searchParams.get("email"), url.searchParams.get("name")); return new Response("added"); }
    return Response.json(sql.exec("SELECT * FROM signups ORDER BY id").toArray());
  }
}
`;

/** A paid company with the app "booking" (class App) live and a preview,
 *  each database with two sign-ups. */
async function setup(files: Record<string, string> = {}, runtimes?: RuntimeRegistry) {
  const c = fakeCompany({ runtimes });
  c.write("apps/booking/index.js", APP);
  for (const [p, content] of Object.entries(files)) c.write(`apps/booking/${p}`, content);
  const out = await c.apps.deploy({ name: "booking", goLive: true }, "acme");
  assert.ok(!out.error, String(out.error));
  for (const env of ["preview", "production"] as const) {
    for (const email of ["a@x.com", "b@x.com"]) {
      const r = await c.apps.serve("booking", env, new Request(`https://booking--acme.openpolsia.app/?email=${email}&name=${env}`, { method: "POST" }));
      assert.equal(r.response.status, 200, String(r.error));
    }
  }
  const tools = appTools(c.apps, () => "acme", undefined, () => "task: Clean the list") as any;
  const run = (script: string, env: "preview" | "production", extra: Record<string, unknown> = {}) =>
    tools.runAppScript.execute({ app: "booking", script, env, ...extra }, {} as any) as Promise<any>;
  const rows = async (env: "preview" | "production", q = "SELECT email, name FROM signups ORDER BY id") => {
    const out = await c.apps.queryDb({ name: "booking", env, sql: q });
    assert.ok(Array.isArray(out.rows), JSON.stringify(out));
    return out.rows as any[];
  };
  return { ...c, tools, run, rows };
}

// ---------- Pure parts ----------

await test("splitSql: statements at ';' outside quotes and comments; triggers to END", () => {
  const src = `-- clean up
UPDATE signups SET name = 'a;b' WHERE id = 1; /* a ; comment */
INSERT INTO "odd;name" VALUES ([x;y], 'it''s; fine');
CREATE TRIGGER t AFTER INSERT ON signups BEGIN UPDATE signups SET name = CASE WHEN new.id > 1 THEN 'x;' ELSE 'end' END; DELETE FROM log; END;
-- only a comment;
SELECT 1`;
  const s = splitSql(src);
  assert.equal(s.length, 4, JSON.stringify(s));
  assert.match(s[0], /^-- clean up\nUPDATE signups SET name = 'a;b' WHERE id = 1$/);
  assert.equal(s[1], `/* a ; comment */\nINSERT INTO "odd;name" VALUES ([x;y], 'it''s; fine')`);
  assert.match(s[2], /^CREATE TRIGGER t .*ELSE 'end' END; DELETE FROM log; END$/);
  assert.match(s[3], /SELECT 1$/);
  assert.equal(forbiddenStatement(["UPDATE x SET y = 1", "COMMIT"])?.startsWith("COMMIT isn't allowed"), true);
  assert.match(String(forbiddenStatement(["-- x\nBEGIN TRANSACTION"])), /BEGIN/);
  assert.equal(forbiddenStatement(["CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END"]), null);
});

await test("script paths and which files are scripts", () => {
  assert.deepEqual(scriptPath("fix.sql", "apps/booking"), { path: "scripts/fix.sql", kind: "sql" });
  assert.deepEqual(scriptPath("apps/booking/scripts/go.js", "apps/booking"), { path: "scripts/go.js", kind: "js" });
  for (const bad of ["../x.sql", "scripts/a/b.sql", "scripts/x.txt", "scripts/..sql", "a/../b.js"]) assert.ok("error" in scriptPath(bad, "apps/booking"), bad);
  assert.equal(isScriptContent("scripts/x.sql", "anything"), true);
  assert.equal(isScriptContent("scripts/x.js", "export default async function (db) {}"), true);
  assert.equal(isScriptContent("scripts/main.js", "document.querySelector('form')"), false, "a browser script stays a file");
  // A bundler's form: export { run as default }, run a function
  assert.equal(isScriptContent("scripts/b.js", "async function run(db) {}\nexport { run as default };"), true);
  assert.equal(isScriptContent("scripts/c.js", "var run_default = async (db, env) => {};\nexport {\n  run_default as default\n};"), true);
  assert.equal(isScriptContent("scripts/d.js", "const widget = { mount() {} };\nexport { widget as default };"), false, "a browser module's default object stays a file");
  assert.equal(isScriptContent("js/x.sql", "x"), false);
});

// ---------- Deploy and serving ----------

await test("scripts are never deployed or served; browser scripts in scripts/ still are", async () => {
  const c = await setup({
    "scripts/fix.sql": "DELETE FROM signups",
    "scripts/go.js": "export default async function (db) { db.exec('DELETE FROM signups'); }",
    "scripts/main.js": "console.log('browser')",
    "page.html": "<p>x</p>"
  });
  try {
    const out = await c.apps.deploy({ name: "booking" }, "acme");
    assert.deepEqual(out.scripts, ["scripts/fix.sql", "scripts/go.js"]);
    const files = c.calls[0].code.modules;
    assert.ok(!("scripts/fix.sql" in files) && !("scripts/go.js" in files), Object.keys(files).join(","));
    assert.ok("scripts/main.js" in files);
    // A static app: the .sql file isn't there either
    c.write("apps/calc/index.html", "<h1>calc</h1>");
    c.write("apps/calc/scripts/seed.sql", "SELECT 1");
    c.write("apps/calc/scripts/app.js", "document.title = 'x'");
    await c.apps.deploy({ name: "calc" }, "acme");
    const res = await c.apps.serve("calc", "preview", new Request("https://calc--acme.openpolsia.app/scripts/seed.sql"));
    assert.equal(res.response.status, 404);
    const js = await c.apps.serve("calc", "preview", new Request("https://calc--acme.openpolsia.app/scripts/app.js"));
    assert.equal(js.response.status, 200);
    // Nothing ran on deploy
    assert.equal((await c.rows("preview")).length, 2);
  } finally {
    c.cleanup();
  }
});

// ---------- Running ----------

await test("SQL script on preview: rows changed, the last statement's rows, recorded with who and hash", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/rename.sql", "UPDATE signups SET name = 'Ann' WHERE email = 'a@x.com';\nINSERT INTO signups (email) VALUES ('c@x.com');\nSELECT email, name FROM signups ORDER BY id");
    const out = await c.run("scripts/rename.sql", "preview");
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.rowsChanged, 2);
    assert.equal(out.statements, 3);
    assert.equal(out.rowCount, 3);
    assert.match(out.rows, /^<<<UNTRUSTED INPUT id=\w+: rows of the last statement of scripts\/rename\.sql/);
    assert.match(out.rows, /"columns":\["email","name"\]/);
    assert.match(out.rows, /"Ann"/);
    assert.match(out.next, /production/);
    assert.deepEqual((await c.rows("preview")).map((r: any) => r.name), ["Ann", "preview", null]);
    assert.equal((await c.rows("production")).length, 2, "production untouched");
    const runs = c.apps.scriptRuns("booking") as any;
    assert.equal(runs.runs[0].status, "ok");
    assert.equal(runs.runs[0].by, "task: Clean the list");
    assert.equal(runs.runs[0].env, "preview");
    assert.equal(runs.runs[0].rowsChanged, 2);
    assert.equal(runs.runs[0].hash.length, 12);
    assert.equal(c.apps.list("acme")[0].scriptRuns[0].script, "scripts/rename.sql");
    c.apps.flushLogs();
    assert.ok(readAppLogs(c.sql as any, { app: "booking", env: "preview", search: "Script scripts/rename.sql ran" }).length === 1, "the run is in the app's logs");
  } finally {
    c.cleanup();
  }
});

await test("an error rolls the whole script back", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/bad.sql", "DELETE FROM signups WHERE email = 'a@x.com';\nINSERT INTO signups (email) VALUES ('b@x.com')");
    const out = await c.run("scripts/bad.sql", "preview");
    assert.equal(out.ok, false);
    assert.match(String(out.error), /UNIQUE/);
    assert.equal(out.rowsChanged, 0);
    assert.match(out.next, /rolled back/);
    assert.equal((await c.rows("preview")).length, 2, "the DELETE before the error was undone");
    assert.equal((c.apps.scriptRuns("booking") as any).runs[0].status, "failed");
  } finally {
    c.cleanup();
  }
});

await test("preview first, by content hash: editing after the preview run blocks production", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/fix.sql", "UPDATE signups SET name = 'fixed'");
    const early = await c.run("scripts/fix.sql", "production");
    assert.match(early.error, /preview first.*hasn't run on preview/s);
    assert.equal(early.preview_required, true);
    assert.equal((await c.run("scripts/fix.sql", "preview")).ok, true);
    c.write("apps/booking/scripts/fix.sql", "UPDATE signups SET name = 'fixed'; DELETE FROM signups");
    const edited = await c.run("scripts/fix.sql", "production");
    assert.match(edited.error, /changed after its last preview run/);
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"], "nothing ran on production");
    // Back to the content that ran on preview: allowed
    c.write("apps/booking/scripts/fix.sql", "UPDATE signups SET name = 'fixed'");
    const ok = await c.run("scripts/fix.sql", "production");
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.match(ok.undo, /^Possible until \d{4}-\d\d-\d\d \(run [\w-]+\): changeAppData undoScript/);
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["fixed", "fixed"]);
    // A failed preview run doesn't count
    c.write("apps/booking/scripts/broken.sql", "UPDATE nope SET x = 1");
    assert.equal((await c.run("scripts/broken.sql", "preview")).ok, false);
    assert.match((await c.run("scripts/broken.sql", "production")).error, /preview run didn't succeed/);
  } finally {
    c.cleanup();
  }
});

await test("production needs a preview database", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/fix.sql", "UPDATE signups SET name = 'x'");
    assert.equal((await c.run("scripts/fix.sql", "preview")).ok, true);
    // The preview becomes a version without a database
    c.write("apps/booking/index.js", "export default { fetch() { return new Response('plain'); } };");
    await c.apps.deploy({ name: "booking" }, "acme");
    assert.match((await c.run("scripts/fix.sql", "production")).error, /no preview database/);
    assert.match((await c.run("scripts/fix.sql", "preview")).error, /has no database/);
  } finally {
    c.cleanup();
  }
});

await test("JS script: db is the app's sql, env has its secrets, console output captured, error rolls back", async () => {
  const c = fakeCompany();
  try {
    await saveSecret(c.sql, "test-auth-secret", "c1", { name: "SALT", value: "pepper-secret-123" });
    c.write("apps/booking/index.js", APP);
    c.write("apps/booking/openpolsia.json", JSON.stringify({ secrets: ["SALT"] }));
    await c.apps.deploy({ name: "booking" }, "acme");
    await c.apps.serve("booking", "preview", new Request("https://booking--acme.openpolsia.app/?email=a@x.com", { method: "POST" }));
    c.write(
      "apps/booking/scripts/backfill.js",
      `export default async function (db, env) {
  const rows = db.exec("SELECT id, email FROM signups").toArray();
  for (const r of rows) db.exec("UPDATE signups SET name = ? WHERE id = ?", r.email.split("@")[0] + "-" + env.SALT.length, r.id);
  console.log("updated", rows.length, "with", env.SALT);
  return { updated: rows.length };
}`
    );
    const tools = appTools(c.apps, () => "acme") as any;
    const out = await tools.runAppScript.execute({ app: "booking", script: "backfill.js", env: "preview" }, {} as any);
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.rowsChanged, 1);
    assert.match(out.output, /^<<<UNTRUSTED INPUT id=\w+: console output of the script scripts\/backfill\.js \(preview\)/);
    assert.match(out.output, /updated 1 with \[secret SALT\]/);
    assert.ok(!JSON.stringify(out).includes("pepper-secret-123"), "the secret value is masked");
    assert.match(out.returned, /"updated":1/);
    // The script's sandbox was aborted when it finished: the next request
    // starts the normal sandbox
    assert.equal(c.facets.aborted[c.facets.aborted.length - 1], "booking:preview");
    assert.ok(!c.facets.running.has("booking:preview"));
    const db = await c.apps.queryDb({ name: "booking", env: "preview", sql: "SELECT name FROM signups" });
    assert.equal((db.rows as any[])[0].name, "a-17");
    const visit = await c.apps.serve("booking", "preview", new Request("https://booking--acme.openpolsia.app/"));
    assert.equal(visit.response.status, 200);
    // A throwing script changes nothing
    c.write("apps/booking/scripts/boom.js", `export default async function (db) { db.exec("DELETE FROM signups"); throw new Error("stop here"); }`);
    const boom = await tools.runAppScript.execute({ app: "booking", script: "boom.js", env: "preview" }, {} as any);
    assert.equal(boom.ok, false);
    assert.match(boom.error, /stop here/);
    assert.equal(((await c.apps.queryDb({ name: "booking", env: "preview", sql: "SELECT COUNT(*) AS n FROM signups" })).rows as any[])[0].n, 1);
    // A script without a default function, or with an npm import, is refused before running
    c.write("apps/booking/scripts/nofn.js", `export const x = 1;`);
    assert.match((await tools.runAppScript.execute({ app: "booking", script: "nofn.js", env: "preview" }, {} as any)).error, /export default async function/);
    c.write("apps/booking/scripts/npm.js", `import x from "lodash"; export default async function () {}`);
    assert.match((await tools.runAppScript.execute({ app: "booking", script: "npm.js", env: "preview" }, {} as any)).error, /imports "lodash"/);
  } finally {
    c.cleanup();
  }
});

await test("limits: size, statements, transactions, one run at a time", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/big.sql", "SELECT 1;".repeat(Math.ceil((SCRIPT_LIMITS.maxBytes + 10) / 9)));
    assert.match((await c.run("scripts/big.sql", "preview")).error, /over 100 KB/);
    c.write("apps/booking/scripts/many.sql", "SELECT 1;".repeat(SCRIPT_LIMITS.maxStatements + 1));
    assert.match((await c.run("scripts/many.sql", "preview")).error, /at most 500/);
    c.write("apps/booking/scripts/tx.sql", "BEGIN; UPDATE signups SET name = 'x'; COMMIT;");
    assert.match((await c.run("scripts/tx.sql", "preview")).error, /one transaction/);
    assert.match((await c.run("scripts/missing.sql", "preview")).error, /There is no apps\/booking\/scripts\/missing\.sql/);
    c.write("apps/booking/scripts/slow.js", `export default async function (db) { await new Promise((r) => setTimeout(r, 50)); db.exec("UPDATE signups SET name = 'slow'"); }`);
    const [a, b] = await Promise.all([c.run("scripts/slow.js", "preview"), c.run("scripts/slow.js", "preview")]);
    const errors = [a, b].filter((x) => x.error);
    assert.equal(errors.length, 1, JSON.stringify([a, b]));
    assert.match(errors[0].error, /still running/);
  } finally {
    c.cleanup();
  }
});

// ---------- Undo (the object's point-in-time history) ----------

const MAIN_HOST = "c1:booking:production:App:main";
const sender = (c: { sql: any }) => ({ sql: c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" }) as any;
/** The founder approves a card (the only way an undo runs). */
const approve = (c: any, cardId: string) => decideCard(sender(c), cardId, "approve", undefined, undefined, c.apps.cardActions()) as Promise<any>;
/** A production run of a script (preview first). */
async function live(c: any, path: string, content: string) {
  c.write(`apps/booking/${path}`, content);
  assert.equal((await c.run(path, "preview")).ok, true);
  const out = await c.run(path, "production");
  assert.equal(out.ok, true, JSON.stringify(out).slice(0, 300));
  return out;
}
const runRow = (c: any, id: string) => c.sql.exec("SELECT * FROM app_script_run WHERE id = ?", id).toArray()[0] as any;
const kvValue = async (c: any) => (await (await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/kv"))).response.text());

await test("undo: the bookmark is taken before a production run and kept in the company DO; the founder's card puts the whole object back (schema, rows, key-value data, autoincrement)", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/kv?set=before", { method: "POST" }));
    const prod = await live(c, "scripts/migrate.sql", "ALTER TABLE signups ADD COLUMN plan TEXT;\nUPDATE signups SET plan = 'pro';\nDELETE FROM signups WHERE email = 'b@x.com';\nCREATE INDEX signups_plan ON signups (plan)");
    // One bookmark, of the live object, before the script (its snapshot has both sign-ups)
    const marks = c.hosts.pitr.calls.filter((x: any) => x.op === "bookmark");
    assert.deepEqual(marks.map((x: any) => x.id), [MAIN_HOST], "only production, only its object");
    const bm = marks[0].bookmark;
    assert.equal(c.hosts.pitr.marks.get(bm).facet.rows.get("signups").length, 2, "taken before the script ran");
    assert.equal(runRow(c, prod.run).bookmark, bm, "kept in the company DO's run");
    assert.equal(runRow(c, prod.run).backup_id, null, "no restore point copy");
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM sqlite_master WHERE substr(name, 1, 18) = '_openpolsia_backup'"))[0].n, 0, "nothing copied into the app's database");
    // A visitor signs up after the run, and the app's key-value data changes
    await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/?email=late@x.com", { method: "POST" }));
    await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/kv?set=after", { method: "POST" }));
    assert.equal(await kvValue(c), "after");
    // The AI can't undo by itself: it asks with a card
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run.slice(0, 8) }, {} as any);
    assert.ok(ask.cardId, JSON.stringify(ask));
    assert.match(String(ask.undoUntil), /^\d{4}-/);
    const card = c.sql.exec("SELECT * FROM card WHERE id = ?", ask.cardId).toArray()[0] as any;
    assert.equal(JSON.parse(card.payload)._action, APP_RESTORE_DB_ACTION);
    assert.match(card.body, /the live database of booking back to how it was right before scripts\/migrate\.sql ran .*all of its data\. Everything saved there after that is lost/);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /already waiting/);
    assert.match(String(((await decideCard(sender(c), ask.cardId, "approve")) as any).error), /Only the founder/);
    assert.ok(!c.hosts.pitr.calls.some((x: any) => x.op === "restore"), "nothing restored without the founder");
    const done = await approve(c, ask.cardId);
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.match(String(done.card.result), /^Put the live database back to before scripts\/migrate\.sql ran \(.* UTC\): all of its data\.$/);
    // The AppHost restored that bookmark and aborted after its answer
    const ops = c.hosts.pitr.calls.filter((x: any) => x.id === MAIN_HOST).map((x: any) => x.op + (x.bookmark ? ":" + x.bookmark : ""));
    assert.deepEqual(ops.slice(-2), [`restore:${bm}`, "abort"]);
    const after = await c.rows("production", "SELECT * FROM signups ORDER BY id");
    assert.deepEqual(after.map((r: any) => [r.email, r.name]), [["a@x.com", "production"], ["b@x.com", "production"]]);
    assert.ok(!("plan" in after[0]), "the added column is gone");
    assert.equal((await c.rows("production", "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'signups_plan'")).length, 0);
    assert.equal(await kvValue(c), "before", "the key-value data is back too");
    await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/?email=new@x.com", { method: "POST" }));
    assert.equal((await c.rows("production", "SELECT id FROM signups WHERE email = 'new@x.com'"))[0].id, 3, "the autoincrement counter is back");
    // Recorded with its redo bookmark, and not twice
    const row = runRow(c, prod.run);
    assert.ok(row.restored_at);
    assert.match(String(row.redo_bookmark), /^bm-/);
    assert.equal((c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.id === prod.run).undoUntil, null);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /already put back/);
    assert.equal((await c.rows("preview")).length, 1, "the preview database is untouched (as the script left it)");
  } finally {
    c.cleanup();
  }
});

await test("undo: the AppHost answers first and aborts after (the aborting call would get Cloudflare's 1101); meanwhile it takes no bookmark, script or write", async () => {
  const c = await setup();
  try {
    const prod = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
    const row = runRow(c, prod.run);
    assert.equal(row.undo_object, MAIN_HOST, "the bookmark's object id is kept with it");
    const host = c.hosts.ns.get(MAIN_HOST);
    assert.equal((await host.undo(row.bookmark, "t1", "another-object")).error, "gone", "another object's bookmark is refused");
    const r = await host.undo(row.bookmark, "t1", row.undo_object);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.redo, /^bm-/);
    assert.ok(!c.hosts.pitr.calls.some((x: any) => x.op === "abort"), "not aborted before the answer");
    assert.deepEqual(await host.undo("", "t1"), { restarting: true }, "the old instance says so");
    assert.equal((await host.undo(row.bookmark, "t2", row.undo_object)).error, "busy", "not twice");
    // A visitor's write in those 100 ms is refused (read-only), not lost
    const w = await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/?email=lost@x.com", { method: "POST" }));
    assert.notEqual(w.response.status, 200, "refused while it restarts");
    // A bookmark asked now is refused, and the object is aborted at once
    assert.equal((await host.bookmark()).error, "busy");
    assert.ok(c.hosts.pitr.calls.some((x: any) => x.op === "abort"), "aborted again");
    await new Promise((res) => setTimeout(res, 150));
    assert.deepEqual(await c.hosts.ns.get(MAIN_HOST).undo("", "t1"), { ok: true }, "the new instance: restored (its mark is gone)");
    assert.deepEqual((await c.rows("production")).map((x: any) => x.name), ["production", "production"]);
  } finally {
    c.cleanup();
  }
});

await test("undo: a slow schedule (200 ms, past the 100 ms abort) still answers before the abort; the founder's undo goes through once", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    const prod = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
    const row = runRow(c, prod.run);
    c.hosts.pitr.restoreDelayMs = 200;
    const host = c.hosts.ns.get(MAIN_HOST);
    const t0 = Date.now();
    const r = await host.undo(row.bookmark, "slow", row.undo_object);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(Date.now() - t0 >= 190, "it waited for the schedule");
    assert.ok(!c.hosts.pitr.calls.some((x: any) => x.op === "abort"), "the answer came before the abort");
    await new Promise((res) => setTimeout(res, 150));
    assert.ok(c.hosts.pitr.calls.some((x: any) => x.op === "abort"), "aborted after");
    assert.deepEqual(await c.hosts.ns.get(MAIN_HOST).undo("", "slow"), { ok: true });
    // Through the founder's card: one approval, done, the card closed
    c.write("apps/booking/scripts/b.sql", "UPDATE signups SET name = 'b'");
    const b = await live(c, "scripts/b.sql", "UPDATE signups SET name = 'b'");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: b.run }, {} as any);
    const done = await approve(c, ask.cardId);
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.equal(c.sql.exec("SELECT status FROM card WHERE id = ?", ask.cardId).toArray()[0].status, "approved");
    assert.equal(c.hosts.pitr.calls.filter((x: any) => x.op === "restore" && x.bookmark === runRow(c, b.run).bookmark).length, 1, "restored once");
  } finally {
    c.cleanup();
  }
});

await test("undo: the AppHost's alarm after the restart is the earlier of the bookmark's and the one of just before; a freeze that came back goes", async () => {
  const cases: [number | null, number | null, number | null][] = [
    [1_000_000, 2_000_000, 1_000_000],
    [3_000_000, 2_000_000, 2_000_000],
    [null, 2_000_000, 2_000_000],
    [1_000_000, null, 1_000_000],
    [null, null, null]
  ];
  for (const [atBookmark, beforeUndo, want] of cases) {
    const c = await setup();
    c.apps.undoPollMs = 5;
    try {
      const st = c.hosts.storages.get(MAIN_HOST);
      await (atBookmark === null ? st.deleteAlarm() : st.setAlarm(atBookmark));
      const prod = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
      await (beforeUndo === null ? st.deleteAlarm() : st.setAlarm(beforeUndo));
      const mark = c.hosts.pitr.marks.get(runRow(c, prod.run).bookmark);
      assert.equal(mark.host.alarm, atBookmark);
      // Say a freeze was on at the bookmark
      mark.host.rows.set("host_freeze", [{ __rowid: 1, id: 1, until: Date.now() + 600_000 }]);
      const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any);
      const done = await approve(c, ask.cardId);
      assert.ok(!("error" in done), JSON.stringify(done));
      assert.equal(await st.getAlarm(), want, `bookmark ${atBookmark}, before ${beforeUndo}`);
      assert.equal(st.sql.exec("SELECT COUNT(*) AS n FROM host_freeze WHERE until > 0").toArray()[0].n, 0, "no freeze (there was none just before)");
      assert.equal(st.sql.exec("SELECT COUNT(*) AS n FROM host_identity").toArray()[0].n, 1, "the same identity");
      assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"]);
      const w = await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/?email=z@x.com", { method: "POST" }));
      assert.equal(w.response.status, 200, "writes work at once (not read-only from the rewound freeze)");
    } finally {
      c.cleanup();
    }
  }
});

await test("undo of a run: later runs on the same object went back with it (shown as undone, refused); another object's runs don't", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    const a = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
    await new Promise((r) => setTimeout(r, 5));
    const b = await live(c, "scripts/b.sql", "UPDATE signups SET name = 'b'");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: a.run }, {} as any);
    assert.match(c.sql.exec("SELECT body FROM card WHERE id = ?", ask.cardId).toArray()[0].body, /later script runs/);
    assert.ok(!("error" in (await approve(c, ask.cardId))));
    const runs = (c.apps.scriptRuns("booking") as any).runs;
    const later = runs.find((r: any) => r.id === b.run);
    assert.ok(later.restoredAt, "b went back too");
    assert.equal(later.undoUntil, null);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: b.run }, {} as any)).error, /already put back to before that run/);
  } finally {
    c.cleanup();
  }
});

await test("undo: refused while the object is frozen for a move (the card stays), and while the app moves", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    const prod = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any);
    const a = (c.apps as any).app("booking");
    const host = c.hosts.ns.get(MAIN_HOST);
    assert.equal((await host.freeze(a.created_at, 60_000)).ok, true);
    const frozen = await approve(c, ask.cardId);
    assert.match(String(frozen.error), /Nothing was changed: The app is being moved to another company right now: try again once the move is done/);
    assert.equal(c.sql.exec("SELECT status FROM card WHERE id = ?", ask.cardId).toArray()[0].status, "pending", "the founder can approve it again later");
    assert.ok(!c.hosts.pitr.calls.some((x: any) => x.op === "restore"));
    await host.unfreeze();
    // The company DO's own move of the app
    const moving = c.apps.moveOut.isMoving;
    (c.apps.moveOut as any).isMoving = () => true;
    assert.match(String((await approve(c, ask.cardId)).error), /moving to another company right now, and an undo can't run during a move/);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /already waiting|undo can't run during a move/);
    (c.apps.moveOut as any).isMoving = moving;
    const done = await approve(c, ask.cardId);
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"]);
  } finally {
    c.cleanup();
  }
});

await test(`undo for ${UNDO_DAYS} days (Cloudflare's history): the run list says until when; older is refused, saying why`, async () => {
  const c = await setup();
  try {
    const prod = await live(c, "scripts/a.sql", "UPDATE signups SET name = 'a'");
    const view = (c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.id === prod.run);
    assert.equal(Date.parse(view.undoUntil) - Date.parse(view.startedAt), UNDO_DAYS * 86400_000);
    assert.equal(c.apps.list("acme")[0].scriptRuns.find((r: any) => r.id === prod.run).undoUntil, view.undoUntil, "the app card too");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any);
    c.sql.exec("UPDATE app_script_run SET started_at = ? WHERE id = ?", new Date(Date.now() - (UNDO_DAYS + 1) * 86400_000).toISOString(), prod.run);
    assert.equal((c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.id === prod.run).undoUntil, null);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /older than 29 days: Cloudflare keeps an object's history 30 days \(undo stops a day before\)/);
    // A card from before: refused and closed
    const late = await approve(c, ask.cardId);
    assert.match(String(late.error), /older than 29 days/);
    assert.equal(c.sql.exec("SELECT status FROM card WHERE id = ?", ask.cardId).toArray()[0].status, "rejected");
    assert.ok(!c.hosts.pitr.calls.some((x: any) => x.op === "restore"));
    // Preview runs, failed runs and runs from before (a restore point, no bookmark) have no undo
    const preview = (c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.env === "preview");
    assert.equal(preview.undoUntil, null);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: preview.id }, {} as any)).error, /Only production runs/);
    c.sql.exec("INSERT INTO app_script_run (id, app, env, path, hash, started_at, finished_at, ok, backup_id) VALUES ('run-old-000001', 'booking', 'production', 'scripts/x.sql', 'h', ?, ?, 1, 'b1')", new Date().toISOString(), new Date().toISOString());
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: "run-old-000001" }, {} as any)).error, /made before undo by the object's history/);
  } finally {
    c.cleanup();
  }
});

await test("any size: a big database runs with its undo, without a card; withoutUndo changes nothing; an old card to run without undo closes", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    // 45 rows of 200 KB each: about 9 MB (before: over the 8 MB of a restore point)
    await live(c, "scripts/grow.sql", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45) INSERT INTO signups (email, name) SELECT 'g' || i || '@x.com', replace(hex(zeroblob(100000)), '00', 'xx') FROM n");
    const trim = await live(c, "scripts/trim.sql", "DELETE FROM signups WHERE email LIKE 'g%'");
    assert.equal(trim.rowsChanged, 45);
    assert.match(trim.undo, /^Possible until/);
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM signups"))[0].n, 2);
    c.write("apps/booking/scripts/one.sql", "UPDATE signups SET name = 'one'");
    assert.equal((await c.run("scripts/one.sql", "preview")).ok, true);
    const forced = await c.run("scripts/one.sql", "production", { withoutUndo: true });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    assert.ok(!forced.waitingForFounder && !forced.cardId);
    assert.match(forced.undo, /^Possible until/, "withoutUndo is ignored: it has its undo too");
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM card").toArray()[0].n, 0, "no card");
    // The undo of the trim brings the 9 MB back
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: trim.run }, {} as any);
    assert.ok(!("error" in (await approve(c, ask.cardId))));
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM signups"))[0].n, 47);
    // A card from before to run without a restore point: approving only closes it
    const old = createCard(c.sql as any, "acme", { kind: "decision", title: "Run x without a restore point?", body: "b", payload: { app: "booking", script: "scripts/x.sql", _proof: "p", _action: APP_SCRIPT_NO_UNDO_ACTION } }, "operator", { allowAction: true }) as any;
    const closed = await approve(c, old.card.id);
    assert.match(String(closed.error), /Not needed anymore/);
    assert.equal(c.sql.exec("SELECT status FROM card WHERE id = ?", old.card.id).toArray()[0].status, "rejected");
  } finally {
    c.cleanup();
  }
});

await test("undo: no bookmark, nothing runs; an object that started again without the restore says nothing changed", async () => {
  const c = await setup();
  c.apps.undoPollMs = 5;
  try {
    c.write("apps/booking/scripts/a.sql", "UPDATE signups SET name = 'a'");
    assert.equal((await c.run("scripts/a.sql", "preview")).ok, true);
    const st = c.hosts.storages.get(MAIN_HOST);
    const real = st.getCurrentBookmark;
    st.getCurrentBookmark = async () => {
      throw new Error("history not available");
    };
    const refused = await c.run("scripts/a.sql", "production");
    assert.match(refused.error, /^Nothing ran: the undo point of booking's live database couldn't be taken \(history not available\)/);
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"]);
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_script_run WHERE env = 'production'").toArray()[0].n, 0, "no run recorded");
    st.getCurrentBookmark = real;
    const prod = await c.run("scripts/a.sql", "production");
    assert.equal(prod.ok, true, "the database is free again");
    // The object comes back without having gone back
    c.hosts.pitr.broken = true;
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any);
    const failed = await approve(c, ask.cardId);
    assert.match(String(failed.error), /started again without going back: nothing was changed so far \(Cloudflare may still put it back at a later restart\)/);
    assert.equal(runRow(c, prod.run).restored_at, null, "not marked as undone");
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["a", "a"]);
    c.hosts.pitr.broken = false;
    assert.ok(!("error" in (await approve(c, ask.cardId))), "approved again: it works");
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"]);
  } finally {
    c.cleanup();
  }
});

await test("a script past the time limit is stopped: facet aborted, rolled back, the database free again", async () => {
  const c = await setup();
  try {
    c.apps.scriptTimeoutMs = 100;
    c.write("apps/booking/scripts/slow.js", `export default async function (db) { db.exec("UPDATE signups SET name = 'slow'"); await new Promise((r) => setTimeout(r, 300)); db.exec("UPDATE signups SET name = 'slower'"); }`);
    const out = await c.run("scripts/slow.js", "preview");
    assert.equal(out.status, "stopped", JSON.stringify(out));
    assert.match(out.error, /stopped and its transaction rolled back/);
    assert.equal(c.facets.aborted[c.facets.aborted.length - 1], "booking:preview");
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual((await c.rows("preview")).map((r: any) => r.name), ["preview", "preview"], "nothing it did stayed");
    const run = (c.apps.scriptRuns("booking") as any).runs[0];
    assert.equal(run.status, "failed");
    c.apps.scriptTimeoutMs = 30_000;
    c.write("apps/booking/scripts/quick.sql", "UPDATE signups SET name = 'quick'");
    assert.equal((await c.run("scripts/quick.sql", "preview")).ok, true, "the database is free for the next run");
  } finally {
    c.cleanup();
  }
});

await test("the preview proof: kind, path, content, the app version for JS, at most 7 days", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/one.sql", "UPDATE signups SET name = 'one'");
    assert.equal((await c.run("scripts/one.sql", "preview")).ok, true);
    // The same content under another name isn't proven
    c.write("apps/booking/scripts/two.sql", "UPDATE signups SET name = 'one'");
    assert.match((await c.run("scripts/two.sql", "production")).error, /hasn't run on preview yet/);
    // An old proof expires
    c.sql.exec("UPDATE app_script_run SET started_at = ? WHERE path = 'scripts/one.sql'", new Date(Date.now() - 8 * 86400_000).toISOString());
    assert.match((await c.run("scripts/one.sql", "production")).error, /older than 7 days/);
    // JS: the proof is for the app version too; a newer preview doesn't prove the live one
    c.write("apps/booking/scripts/js.js", `export default async function (db) { db.exec("UPDATE signups SET name = 'js'"); }`);
    c.write("apps/booking/extra.txt", "a new file: a new preview version");
    await c.apps.deploy({ name: "booking" }, "acme");
    assert.equal((await c.run("scripts/js.js", "preview")).ok, true);
    assert.match((await c.run("scripts/js.js", "production")).error, /another version of the app than live/);
    await c.apps.promote("booking", "acme");
    assert.equal((await c.run("scripts/js.js", "preview")).ok, true);
    assert.equal((await c.run("scripts/js.js", "production")).ok, true);
  } finally {
    c.cleanup();
  }
});

await test("a script's sandbox gets only the secrets, no bindings", () => {
  assert.deepEqual(scriptEnv({ KEY: "v", FILES: { put() {} }, N: 1 }), { KEY: "v" });
  assert.deepEqual(scriptEnv({ KEY: "v", FILES: "a secret named FILES" }, ["FILES"]), { KEY: "v" });
});

await test("env.FILES (R2) reaches the app but never a script", async () => {
  const c = fakeCompany();
  try {
    // (a bucket: the deploy lists the folder's images in it, doc-files.ts)
    c.workerEnv.FILES = { list: async () => ({ objects: [], truncated: false }) };
    c.state.exports.AppFiles = () => ({ put() {} });
    c.write("apps/booking/index.js", APP.replace("const url = new URL(request.url);", "const url = new URL(request.url); if (url.pathname === '/files') return new Response(typeof this.env.FILES);"));
    await c.apps.deploy({ name: "booking" }, "acme");
    const app = await c.apps.serve("booking", "preview", new Request("https://booking--acme.openpolsia.app/files"));
    assert.equal(await app.response.text(), "object", "the app has its files binding");
    c.write("apps/booking/scripts/probe.js", `export default async function (db, env) { return Object.keys(env).join(",") + "|" + typeof env.FILES; }`);
    const out = await appTools(c.apps, () => "acme").runAppScript.execute({ app: "booking", script: "probe.js", env: "preview" }, {} as any) as any;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.match(out.returned, /\|undefined/);
  } finally {
    c.cleanup();
  }
});

await test("deleting an app for good (its purge from the trash) deletes its runs", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/x.sql", "UPDATE signups SET name = 'x'");
    await c.run("scripts/x.sql", "preview");
    await deleteForGood(c, "booking");
    assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM app_script_run").toArray()[0].n, 0);
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
