// The SQL side of scripts/d1-move-eu.sh (d1-move-eu.mjs), with Miniflare's
// D1 (the same export, PRAGMA miniflare_d1_export, and the same 100 KB
// statement limit as D1):
// - splitting SQL: ; in strings, quoted names and comments, a trigger's
//   BEGIN ... END with CASE ... END in it
// - the export made ready: BEGIN TRANSACTION / COMMIT and _cf_ tables out,
//   sqlite_sequence apart, triggers last, a row over 100 KB as the row and
//   UPDATEs in pieces that find the row by its primary key (a marker in the
//   value without one; also in a WITHOUT ROWID table, two big values in one
//   row, quotes cut nowhere); a virtual table and a big BLOB stop it
// - two exports compared statement for statement without _cf_ tables, a
//   difference named by table and position, never its data
// - the round trip: every migration and rows in most tables (awkward text,
//   unicode, NULL, BLOBs, 150 KB values, an AUTOINCREMENT table whose top
//   row was deleted, the triggers' tables) exported, prepared, imported into
//   an empty D1 the way wrangler does; the counts compare equal and the new
//   database's export is byte for byte the old one's; one row less is a
//   difference
// - the shell script: never deletes, prints no link, asks the switch, waits
//   for the bookmark to stay, checks it again (B1 = B2) or exports the old
//   database twice, exports the new one again; --target only
//   openpolsia-db-eu*, --rehearsal never into openpolsia-db-eu
//
// Run: node scripts/check.mjs d1-move-eu
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Miniflare } from "miniflare";
// @ts-ignore: a plain .mjs of the scripts
import { MAX_STATEMENT_BYTES, compare, countQueries, prepareImport, primaryKeyOf, sameExport, splitBigInsert, splitSql } from "./d1-move-eu.mjs";
import { spawnSync } from "node:child_process";

const ROOT = process.env.OP_ROOT || process.cwd();
let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

await test("splitting SQL: ; in strings, names and comments; a trigger's BEGIN ... END (CASE ... END in it) is one statement", () => {
  const sql = `INSERT INTO "a" ("x") VALUES('one; two'' three');
-- a comment; with a semicolon
INSERT INTO "a;b" ("x") VALUES(/* ; */ 'y');
CREATE TRIGGER t AFTER INSERT ON a BEGIN
  UPDATE b SET n = CASE WHEN NEW.x = 'a;' THEN 1 ELSE 2 END;
  INSERT INTO c VALUES (1);
END;
CREATE TABLE z (begin_at TEXT, "end" TEXT);
SELECT 1`;
  const s = splitSql(sql);
  assert.equal(s.length, 5, JSON.stringify(s, null, 1));
  assert.equal(s[0], `INSERT INTO "a" ("x") VALUES('one; two'' three')`);
  assert.match(s[2], /^CREATE TRIGGER t[\s\S]*INSERT INTO c VALUES \(1\);\nEND$/);
  assert.equal(s[3], `CREATE TABLE z (begin_at TEXT, "end" TEXT)`);
});

await test("the export made ready: BEGIN/COMMIT and _cf_ out, sqlite_sequence apart, triggers last, PRAGMA kept first", () => {
  const sql = [
    "PRAGMA defer_foreign_keys=TRUE;",
    "BEGIN TRANSACTION;",
    'CREATE TABLE "_cf_KV" (key TEXT PRIMARY KEY, value BLOB);',
    `INSERT INTO "_cf_KV" VALUES('k', X'00');`,
    "CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT);",
    "CREATE TRIGGER t BEFORE INSERT ON a BEGIN SELECT RAISE(ABORT, 'no'); END;",
    `INSERT INTO "a" ("id","x") VALUES(1,'BEGIN TRANSACTION in the data');`,
    "DELETE FROM sqlite_sequence;",
    `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('a',5);`,
    "CREATE INDEX a_x ON a (x);",
    "COMMIT;"
  ].join("\n");
  const { importSql, sequenceSql, notes } = prepareImport(sql);
  const s = splitSql(importSql);
  assert.deepEqual(s, [
    "PRAGMA defer_foreign_keys=TRUE",
    "CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)",
    `INSERT INTO "a" ("id","x") VALUES(1,'BEGIN TRANSACTION in the data')`,
    "CREATE INDEX a_x ON a (x)",
    "CREATE TRIGGER t BEFORE INSERT ON a BEGIN SELECT RAISE(ABORT, 'no'); END"
  ]);
  assert.deepEqual(splitSql(sequenceSql), ["DELETE FROM sqlite_sequence", `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('a',5)`]);
  assert.equal(notes.dropped.length, 4);
  assert.equal(notes.beginTransactionInData, 1);
  assert.throws(() => prepareImport("CREATE VIRTUAL TABLE f USING fts5(x);"), /virtual table/);
  assert.throws(() => prepareImport(`INSERT INTO "a" ("id","b") VALUES(1,X'${"00".repeat(60_000)}');`), /BLOB of .* too big/);
});

await test("a row over 100 KB: the row with markers in its biggest values, UPDATEs in pieces under the limit; quotes never cut", () => {
  const big = "it's ".repeat(30_000); // 150 KB, a quote every 5
  const stmt = `INSERT INTO "t" ("id","a","b","c") VALUES('k1','${big.replace(/'/g, "''")}',NULL,'${"é".repeat(60_000)}')`;
  const parts = splitBigInsert(stmt, "tag");
  for (const p of parts) assert.ok(Buffer.byteLength(p) <= MAX_STATEMENT_BYTES, `${Buffer.byteLength(p)} bytes`);
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, b TEXT, c TEXT) WITHOUT ROWID`);
  for (const p of parts) db.exec(p);
  assert.deepEqual({ ...(db.prepare("SELECT * FROM t").get() as any) }, { id: "k1", a: big, b: null, c: "é".repeat(60_000) });
  assert.equal(parts.filter((p) => p.startsWith("INSERT")).length, 1);
  assert.ok(parts.some((p) => /SET "c" =/.test(p)) && parts.some((p) => /SET "a" =/.test(p)), "both big values moved");
  assert.ok(parts.slice(1).every((p) => /WHERE substr\("[ac]", 1, \d+\) = 'd1-move-eu:tag:\d:'$/.test(p)), "without a key: by the marker");
});

await test("a row over 100 KB with a primary key: the UPDATEs find it by its key (no scan, no marker), also a key of two columns", () => {
  const big = "it's ".repeat(30_000);
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, b TEXT) WITHOUT ROWID; CREATE TABLE u (x TEXT, y INTEGER, a TEXT, PRIMARY KEY (x, y))`);
  const one = splitBigInsert(`INSERT INTO "t" ("id","a","b") VALUES('k''1','${big.replace(/'/g, "''")}','small')`, "tag", ["id"]);
  const two = splitBigInsert(`INSERT INTO "u" ("x","y","a") VALUES('k',2,'${big.replace(/'/g, "''")}')`, "tag", ["x", "y"]);
  for (const p of [...one, ...two]) assert.ok(Buffer.byteLength(p) <= MAX_STATEMENT_BYTES);
  assert.match(one[0], /VALUES\('k''1','','small'\)$/);
  assert.ok(one.slice(1).every((p) => p.endsWith(`WHERE "id" = 'k''1'`)), one.slice(1).map((p) => p.slice(-40)).join("\n"));
  assert.ok(two.slice(1).every((p) => p.endsWith(`WHERE "x" = 'k' AND "y" = 2`)));
  assert.ok(![...one, ...two].some((p) => p.includes("d1-move-eu:")), "no marker");
  for (const p of [...one, ...two]) db.exec(p);
  assert.deepEqual({ ...(db.prepare("SELECT * FROM t").get() as any) }, { id: "k'1", a: big, b: "small" });
  assert.deepEqual({ ...(db.prepare("SELECT * FROM u").get() as any) }, { x: "k", y: 2, a: big });
  // a NULL in the key: the marker
  assert.ok(splitBigInsert(`INSERT INTO "u" ("x","y","a") VALUES(NULL,2,'${big}')`.replace(/it's/g, "its"), "tag", ["x", "y"]).slice(1).every((p) => p.includes("d1-move-eu:tag:")));
  // the key of a CREATE TABLE
  assert.deepEqual(primaryKeyOf(`CREATE TABLE "user" ("id" text not null primary key, "name" text)`), ["id"]);
  assert.deepEqual(primaryKeyOf(`CREATE TABLE x (a TEXT, b TEXT DEFAULT (lower('x,y')), PRIMARY KEY (a, b)) WITHOUT ROWID`), ["a", "b"]);
  assert.deepEqual(primaryKeyOf(`CREATE TABLE d1_migrations(\n id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE)`), ["id"]);
  assert.equal(primaryKeyOf(`CREATE TABLE y (a TEXT, b TEXT, UNIQUE (a))`), null);
});

await test("two exports, statement for statement without _cf_ tables: the same, or where they part (a table and a position, never the data)", () => {
  const a = `PRAGMA defer_foreign_keys=TRUE;\nCREATE TABLE "_cf_KV" (k TEXT);\nINSERT INTO "_cf_KV" VALUES('one');\nCREATE TABLE t (x TEXT);\nINSERT INTO "t" ("x") VALUES('secret 1');\nINSERT INTO "sqlite_sequence" ("name","seq") VALUES('t',5);`;
  const b = a.replace(`VALUES('one')`, `VALUES('two')`);
  assert.equal(sameExport(a, b), null, "_cf_ left out");
  const c = a.replace("secret 1", "secret 2");
  const diff = sameExport(a, c);
  assert.match(diff, /statement 3 of 4 \/ 4: INSERT INTO "t"/);
  assert.ok(!diff.includes("secret"), "no data in the message");
  assert.match(sameExport(a, a.replace(/\nINSERT INTO "t"[^\n]*/, "")), /INSERT INTO "t" against INSERT INTO "sqlite_sequence"/);
  assert.match(sameExport(a, a.replace(/\nINSERT INTO "sqlite_sequence"[^\n]*/, "")), /against nothing/);
  assert.equal(sameExport(a, a.replace(/\nINSERT INTO "sqlite_sequence"[^\n]*/, ""), { sequence: false }), null, "--no-sequence");
});

await test("counting: one statement a table (D1 allows few terms in a compound SELECT), 50 a command, no sqlite_ or _cf_ table; compare finds a missing table, index and row", () => {
  const q = countQueries(["b", "a", "sqlite_sequence", "_cf_KV", ...Array.from({ length: 60 }, (_, i) => `t${i}`)]);
  assert.equal(q.length, 2);
  assert.ok(!/UNION/.test(q.join("")));
  assert.equal(q[0].split("; ").length, 50);
  assert.ok(!/sqlite_|_cf_/.test(q.join("")));
  const old = { schema: [{ type: "table", name: "a" }, { type: "index", name: "a_x" }], counts: { a: 2 } };
  assert.deepEqual(compare(old, old), []);
  assert.deepEqual(compare(old, { schema: [{ type: "table", name: "a" }], counts: { a: 1 } }), ["missing in the new database: index a_x", "a: 2 rows in the old database, 1 in the new"]);
});

// ---------- The round trip in Miniflare's D1 ----------

const MIGRATIONS = readdirSync(join(ROOT, "migrations"))
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(join(ROOT, "migrations", f), "utf8"));

/** Rows in as many tables as their keys and checks take (tried in
 *  node:sqlite first), with awkward values */
function seed(): string[] {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  db.exec("PRAGMA foreign_keys = ON");
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as any[]).map((r) => r.name as string);
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const awkward = [q(`it's; a "test" -- not a comment /* nor this */`), q("multi\nline\r\ntext;\n"), q("Jürgen ✓ 日本 😀"), q("END; COMMIT; BEGIN"), `printf('%.*c', 150000, 'x') || 'it''s the end'`];
  const out: string[] = [];
  let bigs = 0;
  let left = tables;
  for (let pass = 0; pass < 6 && left.length; pass++) {
    const next: string[] = [];
    for (const t of left) {
      const cols = db.prepare(`PRAGMA table_info("${t}")`).all() as any[];
      let ok = 0;
      for (let i = 1; i <= 3; i++)
        for (const fancy of [true, false]) {
          const vals = cols.map((c, k) => {
            const type = String(c.type).toUpperCase();
            if (/INT/.test(type)) return String(i);
            if (/REAL|FLOA|DOUB/.test(type)) return String(i + 0.5);
            if (/BLOB/.test(type)) return `X'00FF${i}0'`;
            if (c.pk || /(^|_)id$/.test(c.name)) return q("v" + i);
            if (fancy && i === 1 && !c.notnull) return "NULL";
            if (!fancy) return q("v" + i);
            const v = awkward[(k + i) % awkward.length];
            // 150 KB values in the first 12 tables that take them (enough to cover the split, fast)
            return v.startsWith("printf") && bigs >= 12 ? q("big later") : v;
          });
          const sql = `INSERT INTO "${t}" (${cols.map((c) => `"${c.name}"`).join(", ")}) VALUES (${vals.join(", ")})`;
          try {
            db.exec(sql);
            if (sql.includes("printf(")) bigs++;
            out.push(sql);
            ok++;
            break;
          } catch {}
        }
      if (!ok) next.push(t);
    }
    if (next.length === left.length) break;
    left = next;
  }
  // AUTOINCREMENT: the top row deleted, so sqlite_sequence is above max(id)
  out.push(`DELETE FROM "admin_audit" WHERE id = (SELECT max(id) FROM "admin_audit")`);
  assert.ok(out.filter((s) => s.startsWith("INSERT")).length > 500, "rows in most tables");
  assert.ok(bigs >= 12, "big values");
  return out;
}

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: "export default { fetch() { return new Response('') } }" } } },
        env: { OLD: { type: "d1", id: "old" }, NEW: { type: "d1", id: "new" } }
      }
    }
  ]
} as any);
try {
  const oldDb: D1Database = await mf.getD1Database("OLD");
  const newDb: D1Database = await mf.getD1Database("NEW");
  for (const m of MIGRATIONS) {
    const s = splitSql(m).filter((x: string) => !/^\s*(--[^\n]*\n\s*)*$/.test(x));
    if (s.length) await oldDb.batch(s.map((x: string) => oldDb.prepare(x)));
  }
  const rows = seed();
  for (let i = 0; i < rows.length; i += 50) await oldDb.batch(rows.slice(i, i + 50).map((x) => oldDb.prepare(x)));
  const exportOf = async (db: D1Database) => ((await db.prepare("PRAGMA miniflare_d1_export(?,?,?);").bind(0, 0).raw()) as any[])[0].join("\n");
  const SCHEMA = "SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name";
  const summary = async (db: D1Database) => {
    const schema = (await db.prepare(SCHEMA).all()).results as any[];
    const counts: Record<string, number> = {};
    for (const cmd of countQueries(schema.filter((r) => r.type === "table").map((r) => r.name)))
      for (const r of await db.batch(splitSql(cmd).map((x: string) => db.prepare(x)))) for (const row of r.results as any[]) counts[row.t] = Number(row.n);
    return { schema: schema.map((r) => ({ type: r.type, name: r.name })), counts };
  };

  const exported = await exportOf(oldDb);
  const { importSql, sequenceSql, notes } = prepareImport(exported);

  await test("the export as it is doesn't import (a statement over D1's 100 KB): the reason for the split", async () => {
    assert.ok(Math.max(...splitSql(exported).map((s: string) => Buffer.byteLength(s))) > 100_000);
    assert.ok(notes.split.length >= 12, `${notes.split.length} rows split`);
    assert.equal(notes.triggers, 3, "the three triggers moved last");
    assert.ok(notes.longest <= MAX_STATEMENT_BYTES);
    const byKey = notes.split.filter((x: any) => x.byKey).length;
    assert.ok(byKey >= notes.split.length - 2, `${byKey} of ${notes.split.length} split rows by their primary key`);
  });

  await test("imported the way wrangler does (one batch: a transaction), the AUTOINCREMENT counters after: the same tables, indexes, triggers and rows", async () => {
    await newDb.batch(splitSql(importSql).map((x: string) => newDb.prepare(x)));
    await newDb.batch(splitSql(sequenceSql).map((x: string) => newDb.prepare(x)));
    const a = await summary(oldDb);
    const b = await summary(newDb);
    assert.deepEqual(compare(a, b), []);
    assert.ok(Object.values(a.counts).reduce((s, n) => s + n, 0) > 500);
  });

  await test("the new database's export is byte for byte the old one's (every value, the 150 KB ones too, and sqlite_sequence)", async () => {
    const again = await exportOf(newDb);
    assert.equal(again.length, exported.length);
    assert.ok(again === exported, "the same export");
    assert.equal(sameExport(exported, again), null);
  });

  await test("one row less in the new database is a difference", async () => {
    await newDb.prepare("DELETE FROM admin_audit WHERE id = (SELECT min(id) FROM admin_audit)").run();
    const diff = compare(await summary(oldDb), await summary(newDb));
    assert.equal(diff.length, 1, diff.join("; "));
  });
} finally {
  await mf.dispose();
}

await test("the shell script: never deletes, hides wrangler's links, asks the switch first, refuses a database that isn't empty, compares every table", () => {
  const sh = readFileSync(join(ROOT, "scripts/d1-move-eu.sh"), "utf8");
  const code = sh
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.ok(!/\brm\b|DELETE|DROP|wrangler d1 delete|secret (put|delete)/i.test(code.replace(/echo "[^"]*"/g, "")), "nothing deleted, no switch flipped by the script");
  assert.match(code, /sed -E 's#https\?:\/\/\[\^\[:space:\]\]\+#<link hidden>#g'/);
  const at = (s: string) => {
    const i = code.indexOf(s);
    assert.ok(i >= 0, s);
    return i;
  };
  // the move's order: the switch, 2 minutes, the bookmark still 60 s (B1), empty, export, import, compare, re-export, B2
  const order = ['"readOnly":true', "sleep 120", "-lt 60 ]", 'B1="$last"', "is not empty", 'export_to "$OLD_DB" "$WORK/export.sql"', '--file "$WORK/import.sql"', 'compare "$OUT/old.json" "$OUT/new.json"', 'export_to "$NEW_DB" "$OUT/export-of-new.sql"', "same-export \"$WORK/export.sql\" \"$OUT/export-of-new.sql\"", 'B2="$(bookmark "$OLD_DB"'];
  order.reduce((prev, s) => {
    const i = at(s);
    assert.ok(i > prev, `${s} after the step before`);
    return i;
  }, -1);
  assert.match(code, /something wrote to the old database: don't ship #902/);
  assert.match(code, /export_to "\$OLD_DB" "\$WORK\/export-old-again.sql"/, "no bookmark: a second export");
  assert.match(code, /d1 time-travel info "\$db" --env prod --json/);
  assert.match(code, /--remote --env prod/);
  assert.match(code, /set -euo pipefail/);
  assert.match(code, /OLD_DB="openpolsia-db"\n/, "the source fixed");
  for (const step of ["1. switch", "2. export", "3. prepare", "4. import", "5. compare", "6. re-export", "7. the old database"]) assert.ok(code.includes(`took "${step}`), `a timing for ${step}`);
});

await test("the shell script's targets: only openpolsia-db-eu*, a rehearsal never into openpolsia-db-eu (refused before anything runs)", () => {
  const run = (...args: string[]) => spawnSync("bash", [join(ROOT, "scripts/d1-move-eu.sh"), "/nonexistent/d1-move-eu-test", ...args], { encoding: "utf8", env: { ...process.env, PATH: process.env.PATH } });
  for (const [args, re] of [
    [["--target", "openpolsia-db"], /must start with openpolsia-db-eu/],
    [["--target", "other-db-eu"], /must start with openpolsia-db-eu/],
    [["--rehearsal"], /never openpolsia-db-eu/],
    [["--rehearsal", "--target", "openpolsia-db-eu"], /never openpolsia-db-eu/]
  ] as [string[], RegExp][]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(" ") + ": " + r.stderr);
    assert.match(r.stderr, re);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
