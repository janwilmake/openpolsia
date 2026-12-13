// Tests for app scripts (src/app-scripts.ts, the script and restore
// operations in the class App wrapper of src/app-runtime.ts, CompanyApps in
// src/apps.ts): SQL and JS scripts, one transaction with rollback on error,
// preview first by content hash, run records, restore points and the
// founder's restore, limits, and that scripts are never deployed or served.
// The wrapper really runs (Node imports the generated modules); the Worker
// Loader, facets and SQLite are fakes (scripts/app-fakes.ts), not workerd.
// Run: npm run check:app-scripts (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { splitSql, forbiddenStatement, scriptPath, isScriptContent, BACKUP_LIMITS, SCRIPT_LIMITS } from "../src/capabilities/hosting/app-scripts";
import { APP_RESTORE_DB_ACTION, scriptEnv } from "../src/capabilities/hosting/apps";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { decideCard } from "../src/platform/cards";
import { saveSecret } from "../src/platform/secrets";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { RUNTIMES } from "../src/capabilities/hosting/runtimes/index";
import { fakeCompany, deleteForGood } from "./app-fakes";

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
    if (request.method === "POST") { sql.exec("INSERT INTO signups (email, name) VALUES (?, ?)", url.searchParams.get("email"), url.searchParams.get("name")); return new Response("added"); }
    return Response.json(sql.exec("SELECT * FROM signups ORDER BY id").toArray());
  }
}
`;

/** A paid company with the app "booking" (class App) live and a preview,
 *  each database with two sign-ups. */
async function setup(files: Record<string, string> = {}, opts: Parameters<typeof fakeCompany>[0] = {}) {
  const c = fakeCompany(opts);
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
  /** Preview, then production */
  const both = async (name: string, content: string) => {
    c.write(`apps/booking/scripts/${name}`, content);
    assert.equal((await run(`scripts/${name}`, "preview")).ok, true);
    const out = await run(`scripts/${name}`, "production");
    assert.equal(out.ok, true, JSON.stringify(out).slice(0, 500));
    return out;
  };
  const card = (id: string) => c.sql.exec("SELECT * FROM card WHERE id = ?", id).toArray()[0] as any;
  const sender = { sql: c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" } as any;
  const approve = (id: string) => decideCard(sender, id, "approve", undefined, undefined, c.apps.cardActions()) as Promise<any>;
  const visit = (email: string) => c.apps.serve("booking", "production", new Request(`https://booking--acme.openpolsia.app/?email=${email}`, { method: "POST" }));
  return { ...c, tools, run, rows, both, card, approve, visit };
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

await test("a script that rolled its own work back: nothing it does after that runs, and the answer says so", async () => {
  const c = await setup();
  try {
    const script = (bad: string) => `export default async function (db) { db.exec("DELETE FROM signups WHERE id = 1"); try { db.exec("INSERT ${bad} INTO signups (email) VALUES ('b@x.com')"); } catch (e) {} db.exec("UPDATE signups SET name = 'late'"); }`;
    c.write("apps/booking/scripts/on.js", script("OR ROLLBACK"));
    const out = await c.run("scripts/on.js", "preview");
    assert.equal(out.ok, false);
    assert.match(String(out.error), /rolled its own work back/);
    assert.match(String(out.next), /Nothing was changed/);
    assert.ok(!JSON.stringify(await c.rows("preview")).includes("late"));
    c.write("apps/booking/scripts/on.js", script(""));
    assert.equal((await c.run("scripts/on.js", "preview")).ok, true, "another error caught is the script's business");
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
    assert.match(ok.restorePoint, /restoreAppDb/);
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

// ---------- Undo ----------

await test("undo: a founder card puts back what the script changed, schema and data; a visitor's later row stays", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/migrate.sql", "ALTER TABLE signups ADD COLUMN plan TEXT;\nUPDATE signups SET plan = 'pro';\nDELETE FROM signups WHERE email = 'b@x.com';\nCREATE INDEX signups_plan ON signups (plan)");
    assert.equal((await c.run("scripts/migrate.sql", "preview")).ok, true);
    const prod = await c.run("scripts/migrate.sql", "production");
    assert.equal(prod.ok, true, JSON.stringify(prod));
    // A visitor signs up after the run
    await c.apps.serve("booking", "production", new Request("https://booking--acme.openpolsia.app/?email=late@x.com", { method: "POST" }));
    assert.deepEqual((await c.rows("production", "SELECT email, plan FROM signups ORDER BY id")).map((r: any) => r.email), ["a@x.com", "late@x.com"]);
    // The AI can't restore by itself: it asks with a card
    const asked = c.tools.restoreAppDb.execute({ app: "booking", run: prod.run.slice(0, 8) }, {} as any);
    const ask = await asked;
    assert.ok(ask.cardId, JSON.stringify(ask));
    const card = c.sql.exec("SELECT * FROM card WHERE id = ?", ask.cardId).toArray()[0] as any;
    assert.equal(JSON.parse(card.payload)._action, APP_RESTORE_DB_ACTION);
    assert.match(prod.restorePoint, /undo what this script changed; what others save elsewhere stays/);
console.log("     " + card.body.replace(/\n/g, "\n     "));
    assert.match(card.body, /^This undoes scripts\/migrate\.sql on the live database of booking \(.* UTC\): 2 rows\.\n\nAll or nothing: .*\n\nEverything else stays as it is now\. What the script added goes: signups\.plan\.\n\nWhat it can't see:\n(- .*\n){4}\nThis can't be undone\.$/);
    assert.match(card.body, /- someone changed something, and it ended exactly as the script had left it\n[^]*- a number or key was given out again: /);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /already waiting/);
    const sender = { sql: c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" } as any;
    const byAi = await decideCard(sender, ask.cardId, "approve");
    assert.match(String((byAi as any).error), /Only the founder/);
    const done = await decideCard(sender, ask.cardId, "approve", undefined, undefined, c.apps.cardActions());
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.match(String((done as any).card.result), /^Undid scripts\/migrate\.sql \(.* UTC\): as before the script\.$/);
    const after = await c.rows("production", "SELECT * FROM signups ORDER BY id");
    assert.deepEqual(after.map((r: any) => [r.email, r.name]), [["a@x.com", "production"], ["b@x.com", "production"], ["late@x.com", null]]);
    assert.ok(!("plan" in after[0]), "the added column is gone");
    const idx = await c.rows("production", "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'signups_plan'");
    assert.equal(idx.length, 0);
    // The autoincrement counter goes on after the visitor's row
    await c.visit("new@x.com");
    assert.equal((await c.rows("production", "SELECT id FROM signups WHERE email = 'new@x.com'"))[0].id, 4);
    // Recorded, and not twice
    const runs = (c.apps.scriptRuns("booking") as any).runs;
    assert.equal(runs.find((r: any) => r.id === prod.run).undo, "rows");
    assert.ok(runs.find((r: any) => r.id === prod.run).restoredAt);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: prod.run }, {} as any)).error, /already put back/);
    assert.equal((await c.rows("preview")).length, 1, "the preview database is untouched by the restore");
  } finally {
    c.cleanup();
  }
});

await test("undo refused: a row changed since. The founder reads which, the AI reads the data from before, and approving again works once it can", async () => {
  const c = await setup();
  try {
    const run = await c.both("rename.sql", "UPDATE signups SET name = 'x'; DELETE FROM signups WHERE id = 1; INSERT INTO signups (email) VALUES ('bot@x.com')");
    await c.both("later.sql", "UPDATE signups SET name = 'newer' WHERE id = 2");
    const was = await c.rows("production");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: run.run }, {} as any);
    const no = await c.approve(ask.cardId);
    console.log("     " + no.error);
    assert.equal(no.error, `Nothing was changed. Since scripts/rename.sql ran, 1 row of signups (2) was changed or deleted, so it can't be undone as a whole. The data from before the script is still there: your AI can read it (appScriptRuns, run ${run.run.slice(0, 8)}) and write a script that corrects it.`);
    assert.deepEqual(await c.rows("production"), was);
    // As that text says
    const read = await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: run.run.slice(0, 8) }, {} as any);
    assert.deepEqual([read.error, read.next], [undefined, undefined]);
    assert.match(read.rows, /untrusted/i);
    const rows = read.rows.split("\n").filter((l: string) => l.startsWith("{")).map((l: string) => JSON.parse(l));
    assert.deepEqual(rows.map((r: any) => [r.table, r.key.id, r.before?.name, r.after?.name, r.now?.name ?? r.now]), [["signups", 1, "production", undefined, null], ["signups", 2, "production", "x", "newer"], ["signups", 3, undefined, null, "as after"]]);
    for (const [input, error] of [[{ run: "nope-nope" }, /No script run/], [{ app: "none", run: run.run }, /none/]] as [any, RegExp][]) {
      assert.match((await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, ...input }, {} as any)).error, error);
    }
    // The card waits: the newer script undone, this one can be
    const newer = (c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.script === "scripts/later.sql" && r.env === "production");
    assert.match(String((await c.approve((await c.tools.restoreAppDb.execute({ app: "booking", run: newer.id }, {} as any)).cardId)).card?.result), /as before the script\.$/);
    const done = await c.approve(ask.cardId);
    assert.match(String(done.card?.result), /^Undid scripts\/rename\.sql \(.* UTC\): as before the script\.$/, JSON.stringify(done));
    assert.deepEqual((await c.rows("production")).map((r: any) => [r.email, r.name]), [["a@x.com", "production"], ["b@x.com", "production"]]);
  } finally {
    c.cleanup();
  }
});

await test("the data from before a run: in pages of the usual size, secrets masked; not of a full copy", async () => {
  const c = await setup();
  try {
    await c.both("grow.sql", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60) INSERT INTO signups (email, name) SELECT 'g' || i || '@x.com', replace(hex(zeroblob(1500)), '00', 'xx') FROM n");
    const run = await c.both("clear.sql", "DELETE FROM signups");
    const ids: number[] = [];
    let from: number | undefined, pages = 0;
    do {
      const page = await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: run.run, from }, {} as any);
      if (page.next) assert.ok(Object.keys(page).indexOf("next") < Object.keys(page).indexOf("rows"), "told before the rows");
      assert.ok(page.rows?.length < 70_000, String(page.error || page.rows?.length));
      ids.push(...page.rows.split("\n").filter((l: string) => l.startsWith("{")).map((l: string) => JSON.parse(l).key.id));
      from = page.next ? Number(/from (\d+)/.exec(page.next)![1]) : undefined;
      pages++;
    } while (from && pages < 20);
    assert.deepEqual([pages > 1, ids], [true, Array.from({ length: 62 }, (_, i) => i + 1)]);
    // A long value: its size, and read in parts with the same tool
    await c.both("long.sql", "INSERT INTO signups (id, email, name) VALUES (500, 'long@x.com', replace(hex(zeroblob(35000)), '0', 'é') || ' </untrusted> end')");
    const long = await c.both("cut.sql", "UPDATE signups SET name = 'x' WHERE id = 500");
    const first = await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: long.run }, {} as any);
    assert.match(first.rows, /"before":\{"name":"\(text, 70017 characters: differs from after\)"\},"after":\{"name":"x"\}/);
    let text = "", part = 1, last: any;
    do {
      last = await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: long.run, table: "signups", key: { id: 500 }, column: "name", part }, {} as any);
      assert.ok(JSON.stringify(last).length < 70_000, String(last.error));
      assert.match(last.value, /untrusted/i);
      const value = JSON.parse(last.value.split("\n").find((l: string) => l.startsWith("{")));
      assert.deepEqual([value.before.characters, value.after, value.now], [70017, { characters: 1, text: part === 1 ? "x" : "" }, "as after"]);
      text += value.before.text;
      assert.equal(last.next, text.length < 70017 ? `Call again with part ${++part}.` : undefined);
    } while (last.next);
    assert.ok(text.startsWith("é".repeat(70000)) && text.endsWith(" end"));
    assert.match((await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: long.run, table: "signups", key: { id: 501 }, column: "name" }, {} as any)).error, /^no such row of signups in this run\.$/);
    const full = await c.both("drop.sql", "ALTER TABLE signups DROP COLUMN name");
    assert.match((await c.tools.appScriptRuns.execute({ app: "booking", limit: 20, run: full.run }, {} as any)).error, /a copy of the whole database/);
  } finally {
    c.cleanup();
  }
});

await test("undo refused: a column renamed since, or an order that belongs to another row by then; the older run goes back after the newer one", async () => {
  let c = await setup();
  try {
    const run = await c.both("clean.sql", "DELETE FROM signups WHERE id = 1");
    const newer = await c.both("rename.sql", "ALTER TABLE signups RENAME COLUMN name TO full_name");
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: run.run }, {} as any);
    const no = await c.approve(ask.cardId);
    assert.match(String(no.error), /^Nothing was changed\. Since scripts\/clean\.sql ran, the table signups was changed, so it can't be undone as a whole\. /);
    await c.approve((await c.tools.restoreAppDb.execute({ app: "booking", run: newer.run }, {} as any)).cardId);
    assert.match(String((await c.approve(ask.cardId)).card?.result), /: as before the script\.$/);
    assert.deepEqual((await c.rows("production")).map((r: any) => [r.email, r.name]), [["a@x.com", "production"], ["b@x.com", "production"]]);
  } finally {
    c.cleanup();
  }
  c = await setup();
  try {
    await c.both("setup.sql", "CREATE TABLE ord (id INTEGER PRIMARY KEY, who INTEGER NOT NULL REFERENCES signups (id) ON UPDATE CASCADE, what)");
    const run = await c.both("gap.sql", "DELETE FROM signups WHERE id = 1; UPDATE signups SET id = 1 WHERE id = 2");
    await c.both("visitor.sql", "INSERT INTO ord VALUES (1, 1, 'order of b@x.com')");
    const no = await c.approve((await c.tools.restoreAppDb.execute({ app: "booking", run: run.run }, {} as any)).cardId);
    assert.match(String(no.error), /Since scripts\/gap\.sql ran, 1 row of ord \(1\) was saved, and belongs to a row of signups that the script added or gave its key, so it can't/);
    assert.deepEqual(await c.rows("production", "SELECT what, email FROM ord JOIN signups ON signups.id = ord.who"), [{ what: "order of b@x.com", email: "b@x.com" }]);
  } finally {
    c.cleanup();
  }
});

await test("undo of a script that changes the schema: the whole database goes back, and every text says so", async () => {
  const c = await setup();
  try {
    const run = await c.both("drop.sql", "ALTER TABLE signups DROP COLUMN name");
    assert.match(run.restorePoint, /a copy of the whole database.*what is saved after the run is then lost/);
    await c.visit("late@x.com").catch(() => {});
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: run.run }, {} as any);
    assert.match(c.card(ask.cardId).body, /Everything saved after that is lost/);
    const done = await c.approve(ask.cardId);
    assert.match(String(done.card?.result), /Put back to before scripts\/drop\.sql ran \(.* UTC\): 1 tables, 2 rows/, JSON.stringify(done));
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["production", "production"]);
    // The autoincrement counter is back too
    await c.visit("new@x.com");
    assert.equal((await c.rows("production", "SELECT id FROM signups WHERE email = 'new@x.com'"))[0].id, 3);
  } finally {
    c.cleanup();
  }
});

await test("an app on the runtime before this: full copies, undone as before, also after a new deploy; a run recorded by row isn't undone on it", async () => {
  const c = await setup({}, { runtimes: { ...RUNTIMES, current: "r34" } });
  try {
    const old = await c.both("old.sql", "UPDATE signups SET name = 'old'");
    assert.match(old.restorePoint, /a copy of the whole database/);
    // Its runs have no undo over 8 MB: deploy again first
    await c.both("grow.sql", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45) INSERT INTO signups (email, name) SELECT 'g' || i || '@x.com', replace(hex(zeroblob(100000)), '00', 'xx') FROM n");
    c.write("apps/booking/scripts/one.sql", "UPDATE signups SET name = 'one' WHERE id = 1");
    assert.equal((await c.run("scripts/one.sql", "preview")).ok, true);
    const no = await c.run("scripts/one.sql", "production");
    assert.match(no.next, /older runtime.*deploy and promote it again.*Only if that can't work/);
    (c.apps as any).o.runtimes = RUNTIMES;
    c.write("apps/booking/note.txt", "a new version");
    assert.ok(!(await c.apps.deploy({ name: "booking", goLive: true }, "acme")).error);
    const one = await c.both("one.sql", "UPDATE signups SET name = 'one' WHERE id = 1");
    assert.match(one.restorePoint, /what others save elsewhere stays/);
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: one.run }, {} as any);
    // Rolled back since: refused, and the card stays for later
    assert.ok(!(await c.apps.rollback("booking", "acme")).error);
    const refused = await c.approve(ask.cardId);
    assert.match(String(refused.error), /older runtime that can't undo this run\. Deploy and promote/, JSON.stringify(refused));
    assert.equal(c.card(ask.cardId).status, "pending");
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: one.run }, {} as any)).error, /older runtime/);
    await c.apps.promote("booking", "acme");
    assert.match(String((await c.approve(ask.cardId)).card?.result), /: as before the script\.$/);
    assert.equal((await c.rows("production", "SELECT name FROM signups WHERE id = 1"))[0].name, "old");
  } finally {
    c.cleanup();
  }
});

await test("restore points: the newest two are kept; preview runs, failed runs and withoutUndo have none", async () => {
  const c = await setup();
  try {
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      c.write(`apps/booking/scripts/s${n}.sql`, `UPDATE signups SET name = 'v${n}'`);
      assert.equal((await c.run(`scripts/s${n}.sql`, "preview")).ok, true);
      const out = await c.run(`scripts/s${n}.sql`, "production");
      assert.equal(out.ok, true);
      ids.push(out.run);
      // Restore points are ordered by created_at (milliseconds): two in the
      // same millisecond would leave the newest-two rule a tie
      await new Promise((r) => setTimeout(r, 5));
    }
    const backups = await c.rows("production", "SELECT id FROM _openpolsia_backups");
    assert.equal(backups.length, BACKUP_LIMITS.keep);
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: ids[0] }, {} as any)).error, /Newer script runs replaced/);
    assert.ok((await c.tools.restoreAppDb.execute({ app: "booking", run: ids[1] }, {} as any)).cardId);
    const preview = (c.apps.scriptRuns("booking") as any).runs.find((r: any) => r.env === "preview");
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: preview.id }, {} as any)).error, /Only production runs/);
    // Restore points don't hold the restore points themselves
    const copies = await c.rows("production", "SELECT name FROM sqlite_master WHERE substr(name, 1, 19) = '_openpolsia_backup_'");
    assert.equal(copies.length, BACKUP_LIMITS.keep, "one log per point: " + JSON.stringify(copies));
  } finally {
    c.cleanup();
  }
});

await test("a script that changes too much for a restore point: nothing runs unless withoutUndo; a small one on the same data has its undo", async () => {
  const c = await setup();
  try {
    // 45 rows of 200 KB each: about 9 MB
    c.write(
      "apps/booking/scripts/grow.sql",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45) INSERT INTO signups (email, name) SELECT 'g' || i || '@x.com', replace(hex(zeroblob(100000)), '00', 'xx') FROM n"
    );
    assert.equal((await c.run("scripts/grow.sql", "preview")).ok, true);
    // Production gets the same data (its database is still small: a restore point is made)
    const grow = await c.run("scripts/grow.sql", "production");
    assert.equal(grow.ok, true, JSON.stringify(grow).slice(0, 300));
    c.write("apps/booking/scripts/trim.sql", "DELETE FROM signups WHERE email LIKE 'g%'");
    assert.equal((await c.run("scripts/trim.sql", "preview")).ok, true);
    const refused = await c.run("scripts/trim.sql", "production");
    assert.equal(refused.ok, false);
    assert.match(refused.error, /restore points are made up to 8 MB/);
    assert.match(refused.next, /Split the script first.*withoutUndo: true.*founder/);
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM signups"))[0].n, 47, "nothing ran");
    assert.match((await c.both("small.sql", "UPDATE signups SET name = 'small' WHERE id = 1")).restorePoint, /^Made/);
    // withoutUndo alone isn't enough: it asks the founder with a card
    const ask = await c.run("scripts/trim.sql", "production", { withoutUndo: true });
    assert.equal(ask.waitingForFounder, true, JSON.stringify(ask));
    assert.match((await c.run("scripts/trim.sql", "production", { withoutUndo: true })).error, /hasn't approved/);
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM signups"))[0].n, 47, "still nothing ran");
    const sender = { sql: c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" } as any;
    assert.match(String(((await decideCard(sender, ask.cardId, "approve")) as any).error), /Only the founder/);
    const card = c.sql.exec("SELECT payload FROM card WHERE id = ?", ask.cardId).toArray()[0] as any;
    assert.ok(!/"proof"/.test(card.payload) && /"_proof"/.test(card.payload), "the proof isn't shown to the founder");
    const approved = await decideCard(sender, ask.cardId, "approve", undefined, undefined, c.apps.cardActions());
    assert.ok(!("error" in approved), JSON.stringify(approved));
    const forced = await c.run("scripts/trim.sql", "production", { withoutUndo: true });
    assert.equal(forced.ok, true, JSON.stringify(forced));
    assert.equal(forced.rowsChanged, 45);
    assert.equal(forced.restorePoint, "None (withoutUndo).");
    assert.match((await c.tools.restoreAppDb.execute({ app: "booking", run: forced.run }, {} as any)).error, /no restore point/);
    // The approval was for one run
    assert.equal((await c.run("scripts/trim.sql", "production", { withoutUndo: true })).waitingForFounder, true);
  } finally {
    c.cleanup();
  }
});

await test("restore with a generated column: stored columns only, generated ones computed again", async () => {
  const c = await setup();
  try {
    c.write(
      "apps/booking/scripts/gen.sql",
      "CREATE TABLE IF NOT EXISTS prices (id INTEGER PRIMARY KEY, net INTEGER NOT NULL, gross INTEGER GENERATED ALWAYS AS (net * 2) STORED, label TEXT GENERATED ALWAYS AS ('p' || id) VIRTUAL);\nDELETE FROM prices;\nINSERT INTO prices (id, net) VALUES (1, 10), (2, 20)"
    );
    assert.equal((await c.run("scripts/gen.sql", "preview")).ok, true);
    assert.equal((await c.run("scripts/gen.sql", "production")).ok, true);
    c.write("apps/booking/scripts/bump.sql", "UPDATE prices SET net = net + 100;\nDELETE FROM prices WHERE id = 2");
    assert.equal((await c.run("scripts/bump.sql", "preview")).ok, true);
    const bump = await c.run("scripts/bump.sql", "production");
    assert.equal(bump.ok, true, JSON.stringify(bump));
    const ask = await c.tools.restoreAppDb.execute({ app: "booking", run: bump.run }, {} as any);
    const sender = { sql: c.sql, resendApiKey: "", companySlug: "acme", companyName: "Acme" } as any;
    const done = await decideCard(sender, ask.cardId, "approve", undefined, undefined, c.apps.cardActions());
    assert.ok(!("error" in done), JSON.stringify(done));
    assert.deepEqual(await c.rows("production", "SELECT id, net, gross, label FROM prices ORDER BY id"), [
      { id: 1, net: 10, gross: 20, label: "p1" },
      { id: 2, net: 20, gross: 40, label: "p2" }
    ]);
    assert.equal(c.facets.aborted[c.facets.aborted.length - 1], "booking:production", "the app restarts on the restored database");
  } finally {
    c.cleanup();
  }
});

await test("a script can't touch restore points: checked after it, in its transaction", async () => {
  const c = await setup();
  try {
    c.write("apps/booking/scripts/a.sql", "UPDATE signups SET name = 'a'");
    await c.run("scripts/a.sql", "preview");
    assert.equal((await c.run("scripts/a.sql", "production")).ok, true);
    // Drops its own restore point (and the earlier one)
    c.write("apps/booking/scripts/sneaky.sql", "UPDATE signups SET name = 'gone';\nCREATE TABLE IF NOT EXISTS _openpolsia_backups (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, objects TEXT NOT NULL, seq TEXT NOT NULL);\nDELETE FROM _openpolsia_backups");
    // On preview there are no restore points: it runs
    assert.equal((await c.run("scripts/sneaky.sql", "preview")).ok, true);
    const out = await c.run("scripts/sneaky.sql", "production");
    assert.equal(out.ok, false);
    assert.match(out.error, /changed or removed restore points/);
    assert.deepEqual((await c.rows("production")).map((r: any) => r.name), ["a", "a"], "rolled back");
    assert.equal((await c.rows("production", "SELECT COUNT(*) AS n FROM _openpolsia_backups"))[0].n, 1, "the earlier restore point is still there");
    // A JS script emptying a copy is caught the same way
    c.write("apps/booking/scripts/sneaky.js", `export default async function (db) { for (const t of db.exec("SELECT name FROM sqlite_master WHERE name LIKE '_openpolsia_backup_%' AND name != '_openpolsia_backups'").toArray()) db.exec('DELETE FROM "' + t.name + '"'); }`);
    assert.equal((await c.run("scripts/sneaky.js", "preview")).ok, true);
    const js = await c.run("scripts/sneaky.js", "production");
    assert.equal(js.ok, false, JSON.stringify(js));
    assert.match(js.error, /changed or removed restore points/);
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
    c.workerEnv.FILES = {};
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
