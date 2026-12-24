// The platform's D1 read-only while it is copied (db-read-only.ts,
// DB_READ_ONLY = "1"; scripts/d1-move-eu.sh), in Node with D1 on SQLite
// (every migration):
// - which SQL writes: each statement by its verb (an unknown one writes),
//   comments, strings and quoted names taken out in one pass from the left
//   (a "--" or "/*" in a string is no comment, a quote in a comment no string);
//   every statement of ours that starts with a write is one, none that
//   starts with SELECT is (the source's own SQL, also a column named
//   replace); comments, strings and quoted names don't count
// - env.DB: reads answer as before (prepare, bind, first, all, raw, a batch
//   of reads, exec of reads), every write rejects with the clear message
//   and reaches nothing (run, all, first, raw, a batch with one in, exec);
//   never a throw at prepare() (a `prepare(...).run().catch()` is caught);
//   withSession too
// - regionEnv: DB wrapped only while the switch is "1", with and without
//   FILES_EU, once, the same env for the same env; FILES still routed
// - the error is D1 trouble: a 503 with the message (a page, JSON)
// - the source: regionEnv puts it in env.DB; the "cloudflare:workers" env's
//   DB only through dbOf; the worker's fetch answers the message
//
// Run: node scripts/check.mjs db-read-only (also in company-region)
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { D1ReadOnlyError, D1_READ_ONLY_MESSAGE, dbOf, isReadOnlyDb, isReadOnlyError, isWriteSql, readOnlyDb, readOnlyOn } from "../src/platform/db-read-only";
import { regionEnv } from "../src/platform/region-files";
import { dbTroubleResponse, isDbTrouble } from "../src/platform/db-retry";

const ROOT = process.env.OP_ROOT || process.cwd();

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

// ---------- D1 on SQLite, every migration; what reached it ----------

function d1() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const reached: string[] = [];
  const conv = (v: unknown) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v);
  const rows = (q: string, args: any[]) => (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
  const stmt = (q: string, args: any[] = []): any => ({
    q,
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => (reached.push(q), rows(q, args)[0] ? (col ? rows(q, args)[0][col] : rows(q, args)[0]) : null),
    all: async () => (reached.push(q), { results: rows(q, args), success: true, meta: {} }),
    raw: async () => (reached.push(q), rows(q, args).map((r) => Object.values(r))),
    run: async () => {
      reached.push(q);
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    }
  });
  const DB = {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      if (list.some((s) => !("q" in s))) throw new Error("D1_TYPE_ERROR: not a statement of this database");
      return Promise.all(list.map((s) => (/^\s*SELECT/i.test(s.q) ? s.all() : s.run())));
    },
    exec: async (q: string) => (reached.push(q), db.exec(q), { count: 1, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
    withSession: () => ({ prepare: (q: string) => stmt(q), batch: (l: any[]) => DB.batch(l), getBookmark: () => "b1" })
  };
  return { db, DB: DB as unknown as D1Database, reached };
}

const refusal = (e: unknown) => {
  assert.ok(e instanceof D1ReadOnlyError, String(e));
  assert.equal((e as Error).message, `D1 DB read-only: ${D1_READ_ONLY_MESSAGE}`);
  return true;
};

// ---------- Which SQL writes ----------

await test("writes: INSERT, UPDATE, DELETE, REPLACE, the schema, PRAGMA x = y, after WITH or a comment, in any case, a verb not known; reads: SELECT, VALUES, EXPLAIN, replace(), names and strings that say a write", () => {
  for (const q of [
    "INSERT INTO a VALUES (1)",
    "insert or replace into a (x) values (?)",
    "REPLACE INTO a (x) VALUES (1)",
    "  UPDATE a SET x = 1",
    "DELETE FROM a WHERE x = 1",
    "WITH old AS (SELECT id FROM a) DELETE FROM b WHERE id IN (SELECT id FROM old)",
    "-- a comment\nUPDATE a SET x = 1",
    "/* why */ INSERT INTO a VALUES (1)",
    "CREATE TABLE x (a)",
    "CREATE INDEX i ON a (x)",
    "DROP TABLE x",
    "ALTER TABLE a ADD COLUMN y",
    "PRAGMA foreign_keys = ON",
    "VACUUM",
    "SELECT 1; DELETE FROM a",
    "INSERT INTO a SELECT * FROM b",
    "UPDATE a SET x = replace(x, 'a', 'b')",
    "WITH t AS (SELECT 1) REPLACE INTO a SELECT * FROM t",
    "WITH x AS (SELECT '--' AS a) INSERT INTO t SELECT a FROM x",
    "WITH x AS (SELECT '/*' AS a) UPDATE t SET b = (SELECT a FROM x)",
    "SELECT '--'; DELETE FROM a",
    "SELECT \"--\" FROM a; DELETE FROM a",
    "SELECT [/*] FROM a; DELETE FROM a",
    "/* it's */ DELETE FROM a",
    "-- it's\nDELETE FROM a",
    "SAVEPOINT s",
    "something we don't know"
  ])
    assert.equal(isWriteSql(q), true, q);
  for (const q of [
    "SELECT * FROM a",
    "select replace(name, 'x', 'y') AS n FROM a",
    "SELECT REPLACE (name, 'x', 'y') FROM a",
    "SELECT created_at, updated_at, deleted_at, is_deleted FROM a",
    "SELECT 'DELETE FROM a' AS text",
    "SELECT \"update\" FROM a",
    "SELECT `delete` FROM a",
    "SELECT [insert] FROM a",
    "-- UPDATE a SET x = 1\nSELECT 1",
    "SELECT 1 /* INSERT */",
    "WITH t AS (SELECT 1 AS x) SELECT x FROM t",
    "SELECT * FROM pragma_table_info('a')",
    "PRAGMA table_info(a)",
    "SELECT json_extract(company, '$.region') FROM company_trash",
    "SELECT 'it''s; DROP TABLE a' AS x",
    "SELECT folder, replace, expires_at FROM mcp_upload WHERE token_hash = ?",
    "(SELECT 1) UNION SELECT 2",
    "VALUES (1)",
    "EXPLAIN QUERY PLAN SELECT 1",
    "SELECT 1;",
    "SELECT '--' AS a, '/*' AS b FROM t WHERE c = '*/ DELETE FROM t'",
    "/* ' */ SELECT 1",
    "-- '\nSELECT 'x; DELETE FROM a'"
  ])
    assert.equal(isWriteSql(q), false, q);
});

const walk = (dir: string): string[] =>
  readdirSync(join(ROOT, dir)).flatMap((f) => {
    const p = join(dir, f);
    return statSync(join(ROOT, p)).isDirectory() ? walk(p) : /\.ts$/.test(f) ? [p] : [];
  });
const SRC = walk("src").filter((f) => !f.includes("/runtimes/") && !f.includes("/vendor/"));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

await test("the source's own SQL: every prepare() that starts with a write is one, none that starts with SELECT or WITH ... SELECT is", () => {
  const wrong: string[] = [];
  let reads = 0;
  let writes = 0;
  for (const f of SRC) {
    const s = read(f);
    // prepare("..."), prepare(`...`) (what is in ${} counts as one value)
    for (const m of s.matchAll(/\.prepare\(\s*(?:"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.|\$\{(?:[^{}]|\{[^{}]*\})*\})*)`)/g)) {
      const q = (m[1] ?? m[2] ?? "").replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "?").replace(/\\n/g, "\n").replace(/\\"/g, '"');
      const head = q.replace(/^\s*(--[^\n]*\n\s*)*/, "").trim();
      const verb = /^(\w+)/.exec(head)?.[1]?.toUpperCase() || "";
      const at = `${f}:${s.slice(0, m.index).split("\n").length}: ${head.replace(/\s+/g, " ").slice(0, 120)}`;
      if (["INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER"].includes(verb)) {
        writes++;
        if (!isWriteSql(q)) wrong.push("a write taken for a read: " + at);
      } else if (verb === "SELECT" || (verb === "WITH" && !/\b(INSERT|UPDATE|DELETE)\b/i.test(head))) {
        reads++;
        if (isWriteSql(q)) wrong.push("a read taken for a write: " + at);
      }
    }
  }
  assert.deepEqual(wrong, []);
  assert.ok(reads > 300 && writes > 300, `the scan finds the source's SQL (${reads} reads, ${writes} writes)`);
  console.log(`     (${reads} reads, ${writes} writes)`);
});

// ---------- env.DB while the switch is on ----------

await test("reads answer as before: first, all, raw, a batch of reads, exec of a read, withSession", async () => {
  const w = d1();
  w.db.exec(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ('u1', 'Ann', 'ann@example.com', 1, '2026-01-01', '2026-01-01')`);
  const db = readOnlyDb(w.DB);
  assert.equal(isReadOnlyDb(db), true);
  assert.equal(readOnlyDb(db), db, "never wrapped twice");
  assert.deepEqual(await db.prepare(`SELECT name FROM "user" WHERE id = ?`).bind("u1").first(), { name: "Ann" });
  assert.equal(await db.prepare(`SELECT name FROM "user" WHERE id = ?`).bind("u1").first("name"), "Ann");
  assert.equal((await db.prepare(`SELECT count(*) AS n FROM "user"`).all()).results.length, 1);
  assert.deepEqual(await db.prepare(`SELECT id FROM "user"`).raw(), [["u1"]]);
  const [a, b] = await db.batch([db.prepare(`SELECT id FROM "user"`), db.prepare("SELECT 2 AS two")]);
  assert.deepEqual([a.results, b.results], [[{ id: "u1" }], [{ two: 2 }]]);
  await db.exec("SELECT 1");
  const s = db.withSession("first-primary");
  assert.deepEqual(await s.prepare("SELECT 3 AS three").first(), { three: 3 });
  assert.equal(s.getBookmark(), "b1");
});

await test("every write rejects with the clear message and reaches nothing: run, all, first, raw, bound or not, a batch with one write in, exec, a session's", async () => {
  const w = d1();
  const db = readOnlyDb(w.DB);
  const insert = `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES (?, 'B', 'b@example.com', 1, 'x', 'x')`;
  await assert.rejects(db.prepare(insert).bind("u2").run(), refusal);
  await assert.rejects(db.prepare(insert).bind("u2").all(), refusal);
  await assert.rejects(db.prepare(insert + " RETURNING id").bind("u2").first(), refusal);
  await assert.rejects(db.prepare(insert).bind("u2").bind("u3").raw(), refusal);
  await assert.rejects(db.prepare(`UPDATE "user" SET name = 'x'`).run(), refusal);
  await assert.rejects(db.batch([db.prepare(`SELECT 1`), db.prepare(`DELETE FROM "user"`)]), refusal);
  await assert.rejects(db.exec(`SELECT 1; DELETE FROM "user"`), refusal);
  await assert.rejects(db.withSession().prepare(`DELETE FROM "user"`).run(), refusal);
  await assert.rejects(db.withSession().batch([db.prepare(`DELETE FROM "user"`)]), refusal);
  assert.deepEqual(w.reached, [], "nothing reached D1, not even the batch's read");
  assert.equal((w.db.prepare(`SELECT count(*) AS n FROM "user"`).get() as any).n, 0);
});

await test("never a throw at prepare(): a write's .catch() catches it, as when D1 fails; the caller goes on", async () => {
  const db = readOnlyDb(d1().DB);
  let caught = "";
  // (a sync caller: prepare(...).run().catch(...) must not throw here)
  const fire = () => void db.prepare("INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, 1)").bind("d", "k").run().catch((e) => (caught = String(e.message)));
  assert.doesNotThrow(fire);
  await new Promise((r) => setTimeout(r, 0));
  assert.match(caught, /being moved to the EU for a few minutes: try again shortly\./);
});

// ---------- regionEnv and the switch ----------

await test("regionEnv: DB read-only only while DB_READ_ONLY is \"1\" (with and without FILES_EU), once, the same env for the same env; FILES still routed", async () => {
  const w = d1();
  const files = { put: async () => null } as unknown as R2Bucket;
  const filesEu = { put: async () => null } as unknown as R2Bucket;
  for (const v of [undefined, "", "0", "true", "on"]) {
    const raw = { DB: w.DB, FILES: files, DB_READ_ONLY: v };
    assert.equal(regionEnv(raw).DB, w.DB, `off with ${JSON.stringify(v)}`);
    assert.equal(readOnlyOn(raw), false);
  }
  const raw = { DB: w.DB, FILES: files, DB_READ_ONLY: "1" };
  const env = regionEnv(raw);
  assert.equal(isReadOnlyDb(env.DB), true, "on without FILES_EU");
  assert.equal(env.FILES, files, "FILES as it is without FILES_EU");
  assert.equal(regionEnv(raw), env, "memoized");
  assert.equal(regionEnv(env), env, "never twice");
  assert.equal(raw.DB, w.DB, "the env it came as is not changed");
  const both = regionEnv({ DB: w.DB, FILES: files, FILES_EU: filesEu, DB_READ_ONLY: " 1 " });
  assert.equal(isReadOnlyDb(both.DB), true, "on with FILES_EU");
  assert.notEqual(both.FILES, files, "and FILES routed");
  assert.equal(isReadOnlyDb(regionEnv({ DB: w.DB, FILES: files, FILES_EU: filesEu }).DB), false, "off with FILES_EU");
  await assert.rejects(env.DB.prepare("DELETE FROM daily_cap").run(), refusal);
  assert.equal(dbOf(raw) && isReadOnlyDb(dbOf(raw)), true, "dbOf: the same switch for the env of cloudflare:workers");
  assert.equal(dbOf({ DB: w.DB }), w.DB);
  assert.equal(dbOf({}), undefined);
});

await test("the refusal is D1 trouble: a 503 with the message (a page for a browser, JSON for the APIs, Retry-After), also after RPC (the message only)", async () => {
  const e = new D1ReadOnlyError();
  assert.equal(isDbTrouble(e), true);
  assert.equal(isReadOnlyError(e), true);
  assert.equal(isReadOnlyError(new Error(e.message)), true, "a Durable Object's RPC keeps the message, not the class");
  assert.equal(isReadOnlyError(new Error("D1 DB is overloaded")), false);
  const page = dbTroubleResponse(new Request("https://openpolsia.com/login", { headers: { accept: "text/html" } }), D1_READ_ONLY_MESSAGE, D1_READ_ONLY_MESSAGE);
  assert.equal(page.status, 503);
  assert.equal(page.headers.get("retry-after"), "5");
  assert.match(await page.text(), /being moved to the EU for a few minutes: try again shortly\./);
  const api = dbTroubleResponse(new Request("https://openpolsia.com/api/auth/sign-in/email", { method: "POST" }), D1_READ_ONLY_MESSAGE, D1_READ_ONLY_MESSAGE);
  assert.deepEqual(await api.json(), { error: D1_READ_ONLY_MESSAGE });
  assert.deepEqual(await dbTroubleResponse(new Request("https://openpolsia.com/api/x")).json(), { error: "Temporarily unavailable. Please try again in a moment." }, "other trouble as before");
});

// ---------- The source ----------

await test("the source: regionEnv puts the switch in env.DB; the env of cloudflare:workers reaches DB only through dbOf; the worker's fetch answers its message", () => {
  const region = read("src/platform/region-files.ts");
  assert.match(region, /readOnlyOn\(e\)/);
  assert.match(region, /\.DB = readOnlyDb\(e\.DB\)/);
  const bad: string[] = [];
  for (const f of SRC) {
    const s = read(f);
    const m = /import \{[^}]*\benv as (\w+)[^}]*\} from "cloudflare:workers"/.exec(s) || /import \{[^}]*\b(env)\b[^}]*\} from "cloudflare:workers"/.exec(s);
    if (!m) continue;
    s.split("\n").forEach((l, i) => {
      if (new RegExp(`\\b${m[1]}\\b`).test(l) && /\bDB\b/.test(l) && !/\bdbOf\(/.test(l)) bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(bad, [], "the env of cloudflare:workers isn't wrapped by regionEnv: its DB through dbOf");
  assert.match(read("src/entry.ts"), /isReadOnlyError\(e\) \? dbTroubleResponse\(request, D1_READ_ONLY_MESSAGE, D1_READ_ONLY_MESSAGE\)/);
  // A Worker secret or var, not a binding of wrangler.json: off unless put
  const w = JSON.parse(read("wrangler.json"));
  assert.equal(w.vars?.DB_READ_ONLY, undefined);
  assert.equal(w.env?.prod?.vars?.DB_READ_ONLY, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
