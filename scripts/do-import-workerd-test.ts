// The import's schema checks in workerd itself (Miniflare, from wrangler's
// node_modules; headless, no network): the wrapper's SQL helpers and move
// ops (app-runtime.ts MOVE_OPS_SOURCE) in a real SQLite-backed Durable
// Object. Honest tables, indexes over rows, views, triggers and
// AUTOINCREMENT go through MOVE_IMPORT_OP's phases (workerd counts their
// schema rows in rowsWritten, which must not refuse them); a CREATE that
// writes rows, makes more than itself or makes a table from a query is
// refused and rolled back (__createOne). Full-text tables (fts5): the kit
// in workerd, importObjects and the phases end to end, MATCH after.
// Run: npm run check:do-import-workerd (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { MOVE_OPS_SOURCE, MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP, OP_HEADER, SCRIPT_OP, IMPORT_MARK_TABLE, WRAPPER_MODULE, RUNTIME_MODULE, USAGE_HEADER, OBJECT_MODE_HEADER, wrapperSource, runtimeModuleSource } from "../src/capabilities/hosting/app-runtime";
import { APP_COMPAT_DATE } from "../src/capabilities/hosting/app-serve";
import { importObjects, checkSchema, type DoImportPort, type ObjectState } from "../src/capabilities/hosting/do-import";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const script = `import { DurableObject } from "cloudflare:workers";
function json(data, status) { return new Response(JSON.stringify(data), { status: status || 200, headers: { "content-type": "application/json" } }); }
${MOVE_OPS_SOURCE}
export class D extends DurableObject {
  async fetch(request) {
    const { kind, args } = await request.json();
    const sql = this.ctx.storage.sql;
    if (kind === "op") return __moveOp(this.ctx, args.op, new Request("https://x/", { method: "POST", body: JSON.stringify(args.body) }));
    if (kind === "createOne") {
      try {
        this.ctx.storage.transactionSync(() => __createOne(sql, args[0], args[1], args[2]));
        return json({ ok: true });
      } catch (e) {
        return json({ ok: false, error: String(e && e.message) });
      }
    }
    if (kind === "backup" || kind === "restore") {
      try {
        return json({ ok: true, out: this.ctx.storage.transactionSync(() => (kind === "backup" ? __backup(sql, args) : __restore(sql, args.id))) });
      } catch (e) {
        return json({ ok: false, error: String(e && e.message) });
      }
    }
    const c = sql.exec(args.q);
    const rows = c.toArray();
    return json({ rows, rowsWritten: c.rowsWritten });
  }
}
export default { async fetch(request, env) { return env.D.get(env.D.idFromName(new URL(request.url).pathname.slice(1))).fetch(request); } };`;

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2025-04-01",
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: script } } },
        env: { D: { type: "durable-object", worker: "w", exportName: "D" } },
        exports: { D: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
const call = async (object: string, kind: string, args: unknown) => (await (await mf.dispatchFetch(`http://x/${object}`, { method: "POST", body: JSON.stringify({ kind, args }) })).json()) as any;
const op = (object: string, body: unknown) => call(object, "op", { op: MOVE_IMPORT_OP, body });
const sql = (object: string, q: string) => call(object, "sql", { q });

try {
  await test("workerd counts schema rows in rowsWritten, total_changes() stays (why __createOne reads only total_changes)", async () => {
    const t = await sql("measure", "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)");
    assert.ok(t.rowsWritten > 0, `CREATE TABLE: ${t.rowsWritten}`);
    assert.equal((await sql("measure", "SELECT total_changes() AS n")).rows[0].n, 0);
  });

  await test("a table with 100 columns (the most a Durable Object allows): its size, a restore point and back, a move's export", async () => {
    const cols = Array.from({ length: 100 }, (_, i) => `c${i}`);
    await sql("wide", `CREATE TABLE wide (${cols.join(", ")})`);
    await sql("wide", "CREATE TABLE small (a, b)");
    await sql("wide", `INSERT INTO wide VALUES (${cols.map(() => "'abc'").join(", ")}), (${cols.map((_, i) => (i === 99 ? "'é'" : "NULL")).join(", ")})`);
    // 100 x 3 bytes, one of 2 bytes, and 16 a row
    const counts = await call("wide", "op", { op: MOVE_COUNTS_OP, body: {} });
    assert.equal(counts.ok, true, JSON.stringify(counts));
    assert.deepEqual(counts.tables, { wide: { rows: 2, bytes: 334 }, small: { rows: 0, bytes: 0 } });
    const b = await call("wide", "backup", { id: "p1", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 });
    assert.equal(b.ok, true, b.error);
    assert.equal(b.out.bytes, 334);
    await sql("wide", "DELETE FROM wide");
    const r = await call("wide", "restore", { id: "p1" });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual((await sql("wide", "SELECT c0, c99 FROM wide ORDER BY rowid")).rows, [{ c0: "abc", c99: "abc" }, { c0: null, c99: "é" }]);
    const x = await call("wide", "op", { op: MOVE_EXPORT_OP, body: {} });
    assert.equal(x.ok, true, JSON.stringify(x).slice(0, 300));
    assert.equal(x.schema.tables.find((t: any) => t.name === "wide").bytes, 334);
  });

  await test("an honest import goes through every phase: AUTOINCREMENT, UNIQUE, WITHOUT ROWID with a foreign key, 1000 rows, an index over them, a view, triggers with CASE, sqlite_sequence", async () => {
    assert.deepEqual(await op("honest", { phase: "begin", guard: true, run: "r1" }), { ok: true, had: false });
    const tables = [
      { name: "msgs", sql: "CREATE TABLE msgs (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL, email TEXT UNIQUE)" },
      { name: "reads", sql: "CREATE TABLE reads (user TEXT, msg INTEGER REFERENCES msgs (id), PRIMARY KEY (user, msg)) WITHOUT ROWID" },
      { name: "log", sql: "CREATE TABLE log (n INTEGER, at TEXT DEFAULT (datetime('now')))" }
    ];
    const t = await op("honest", { phase: "tables", tables });
    assert.equal(t.ok, true, JSON.stringify(t));
    const rows = Array.from({ length: 1000 }, (_, i) => [i + 1, `hello ${i + 1}`, `u${i + 1}@example.com`]);
    const r = await op("honest", { phase: "rows", rows: [{ table: "msgs", cols: ["body", "email"], rowid: true, rows }, { table: "reads", cols: ["user", "msg"], rowid: false, rows: [["ann", 1]] }] });
    // written: the database's own count. msgs: its row, its UNIQUE index and
    // sqlite_sequence; reads (WITHOUT ROWID): one
    assert.deepEqual(r, { ok: true, rows: 1001, written: 3001 });
    const f = await op("honest", {
      phase: "finish",
      others: [
        { type: "index", name: "msgs_body", sql: "CREATE INDEX msgs_body ON msgs (body)" },
        { type: "index", name: "msgs_lower", sql: "CREATE INDEX msgs_lower ON msgs (lower(body))" },
        { type: "view", name: "recent", sql: "CREATE VIEW recent AS SELECT * FROM msgs ORDER BY id DESC LIMIT 10" },
        { type: "trigger", name: "msgs_log", sql: "CREATE TRIGGER msgs_log AFTER INSERT ON msgs WHEN CASE WHEN new.id > 0 THEN 1 END BEGIN INSERT INTO log (n) VALUES (CASE WHEN new.id > 1 THEN new.id ELSE 0 END); END" }
      ],
      seq: [{ name: "msgs", seq: 1000 }]
    });
    assert.equal(f.ok, true, JSON.stringify(f));
    assert.equal(f.tables.msgs.rows, 1000);
    // The app's usage: two indexes of 1 + 1000 rows, the view 2, the trigger 1, sqlite_sequence 2
    assert.equal(f.written, 2007);
    const next = await sql("honest", "INSERT INTO msgs (body) VALUES ('new') RETURNING id");
    assert.equal(next.rows[0].id, 1001, "AUTOINCREMENT goes on");
    assert.equal((await sql("honest", "SELECT COUNT(*) AS n FROM log")).rows[0].n, 1, "the trigger fires for new rows only");
  });

  await test("what a failed phase wrote before it failed is told too: rolled back, but Cloudflare counts those rows", async () => {
    await op("half", { phase: "begin", guard: true, run: "r1" });
    const t = await op("half", { phase: "tables", tables: [{ name: "t", sql: "CREATE TABLE t (id TEXT PRIMARY KEY, v TEXT)" }] });
    assert.ok(t.written > 0, JSON.stringify(t));
    const rows = [...Array.from({ length: 100 }, (_, i) => [`k${i}`, "x"]), ["k1", "again"]];
    const r = await op("half", { phase: "rows", rows: [{ table: "t", cols: ["id", "v"], rowid: false, rows }] });
    assert.match(r.error, /UNIQUE/);
    assert.deepEqual([r.ok, r.written], [false, 200]);
    assert.equal((await sql("half", "SELECT COUNT(*) AS n FROM t")).rows[0].n, 0);
    assert.deepEqual(await op("half", { phase: "kv", kv: [["a", 1], ["b", 2]] }), { ok: true, keys: 2, written: 2 });
  });

  await test("refused and rolled back: a table from a query, a CREATE with an INSERT or UPDATE after it, two tables at once, another name, a trigger or index with a tail", async () => {
    await sql("bad", "CREATE TABLE t1 (x)");
    await sql("bad", "INSERT INTO t1 VALUES (1)");
    const cases: [string[], RegExp][] = [
      [["CREATE TABLE big AS SELECT 1 AS b", "table", "big"], /made with rows/],
      [["CREATE TABLE big AS WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<100) SELECT randomblob(100) AS b FROM c", "table", "big"], /made with rows/],
      [["CREATE TABLE a (x); INSERT INTO a VALUES (1)", "table", "a"], /writes rows/],
      [["CREATE TABLE b (x); CREATE TABLE c (x)", "table", "b"], /isn't one CREATE TABLE statement that makes just itself/],
      [["CREATE TABLE d (x)", "table", "e"], /isn't one CREATE TABLE statement that makes just itself/],
      [["CREATE TRIGGER tg AFTER INSERT ON t1 BEGIN SELECT 1; END; INSERT INTO t1 VALUES (2)", "trigger", "tg"], /writes rows/],
      [["CREATE INDEX i1 ON t1 (x); UPDATE t1 SET x = 2", "index", "i1"], /writes rows/],
      // No row changes, but another object goes
      [["CREATE TABLE a1 (x); DROP TABLE t1", "table", "a1"], /removes or renames another schema object/],
      [["CREATE TABLE a2 (x); ALTER TABLE t1 RENAME TO t1_old", "table", "a2"], /removes or renames another schema object/],
      [["CREATE VIEW v1 AS SELECT 1; DROP TABLE t1", "view", "v1"], /removes or renames another schema object/]
    ];
    for (const [args, why] of cases) {
      const r = await call("bad", "createOne", args);
      assert.equal(r.ok, false, args[0]);
      assert.match(r.error, why, args[0]);
    }
    const names = (await sql("bad", "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")).rows.map((r: any) => r.name);
    assert.deepEqual(names, ["t1"], "every refused statement rolled back");
    assert.deepEqual((await sql("bad", "SELECT x FROM t1")).rows, [{ x: 1 }]);
    // The honest ones of the same kinds pass
    for (const args of [["CREATE TABLE ok1 (x INTEGER, y GENERATED ALWAYS AS (x * 2))", "table", "ok1"], ["CREATE INDEX ok2 ON t1 (x)", "index", "ok2"], ["CREATE VIEW ok3 AS SELECT x FROM t1", "view", "ok3"], ["CREATE TRIGGER ok4 AFTER INSERT ON t1 BEGIN SELECT 1; END", "trigger", "ok4"]]) {
      const r = await call("bad", "createOne", args);
      assert.equal(r.ok, true, `${args[0]}: ${r.error}`);
    }
  });
  await test("full-text tables (fts5): made with their shadow tables and fts5's own first rows; other virtual tables, a second statement and another name refused and rolled back", async () => {
    await sql("vt", "CREATE TABLE t1 (x)");
    const bad: [string[], RegExp][] = [
      [["CREATE VIRTUAL TABLE rt USING rtree(id, x0, x1)", "table", "rt"], /only full-text tables \(fts5\)/],
      [["CREATE VIRTUAL TABLE f1 USING fts5(a); INSERT INTO t1 VALUES (1)", "table", "f1"], /writes rows/],
      [["CREATE VIRTUAL TABLE f2 USING fts5(a); CREATE TABLE t2 (y)", "table", "f2"], /makes just itself/],
      [["CREATE VIRTUAL TABLE f3 USING fts5(a)", "table", "f4"], /writes rows|makes just itself/]
    ];
    for (const [args, why] of bad) {
      const r = await call("vt", "createOne", args);
      assert.equal(r.ok, false, args[0]);
      assert.match(r.error, why, args[0]);
    }
    assert.deepEqual((await sql("vt", "SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).rows, [{ name: "t1" }]);
    assert.equal((await sql("vt", "SELECT COUNT(*) AS n FROM t1")).rows[0].n, 0);
    const ok = await call("vt", "createOne", ["CREATE VIRTUAL TABLE \"my docs\" USING fts5(a, b, tokenize = 'porter')", "table", "my docs"]);
    assert.equal(ok.ok, true, ok.error);
  });

  await test("full-text tables end to end (kit 1.5 in workerd -> importObjects -> MOVE_IMPORT_OP in workerd): fts5 with its text and one with external content, indexed again; MATCH finds the same rows; a trigger keeps it going; imported again over itself", async () => {
    const KIT = readFileSync(join(process.env.OP_ROOT || ".", "packages/firmkit-move/index.js"), "utf8");
    const host = "old.example.workers.dev";
    const token = `fkm1.${Math.floor(Date.now() / 1000) + 3600}.c1.${host}.${"ab".repeat(32)}`;
    const oldWorker = `import { DurableObject } from "cloudflare:workers";
import { withFirmkitMove, firmkitObject } from "firmkit-move";
export class Room extends DurableObject {
  async fetch(request) {
    const moved = await firmkitObject(this.ctx, this.env, request);
    if (moved) return moved;
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, txt TEXT)");
    sql.exec("CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize = 'porter')");
    sql.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(txt, content = 'notes', content_rowid = 'id')");
    sql.exec("CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts (rowid, txt) VALUES (new.id, new.txt); END");
    for (let i = 1; i <= 1200; i++) sql.exec("INSERT INTO docs (rowid, title, body) VALUES (?, ?, ?)", i * 2, "title " + i, i % 7 === 0 ? "running foxes jump" : "plain words " + i);
    sql.exec("INSERT INTO notes (id, txt) VALUES (3, 'a note about turtles'), (8, 'another note')");
    return new Response("seeded");
  }
}
export default withFirmkitMove({ async fetch(request, env) { return env.ROOMS.get(env.ROOMS.idFromName("search")).fetch(request); } });`;
    const old = new Miniflare({
      workers: [
        {
          config: {
            name: "old",
            compatibilityDate: "2025-04-01",
            manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: oldWorker }, "firmkit-move": { type: "esm", contents: KIT } } },
            env: { ROOMS: { type: "durable-object", worker: "old", exportName: "Room" }, FIRMKIT_EXPORT_TOKEN: { type: "text", value: token } },
            exports: { Room: { type: "durable-object", storage: "sqlite" } }
          }
        }
      ]
    } as any);
    try {
      assert.equal(await (await old.dispatchFetch(`https://${host}/seed`)).text(), "seeded");
      const states = new Map<string, ObjectState>();
      let told = 0;
      let wrote = 0;
      const port: DoImportPort = {
        objectMax: 1e9,
        fullText: true,
        remote: async (body) => (await old.dispatchFetch(`https://${host}/__firmkit/export`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ binding: "ROOMS", ...body }) })).json(),
        local: async (target, body) => {
          const answer = await op(target, body);
          told += Number(answer.written) || 0;
          return answer.ok ? { answer, bytes: 1 } : { error: String(answer.error) };
        },
        done: async () => null,
        room: () => null,
        state: (ref) => ({ state: states.get(JSON.stringify(ref)) || null, lastDigest: null, lastTarget: null }),
        save: (ref, st) => void states.set(JSON.stringify(ref), st),
        wrote: (n) => void (wrote += n)
      };
      const run = async (replace: boolean) => {
        let cursor: string | undefined;
        for (let i = 0; i < 50; i++) {
          const r = await importObjects({ refs: [{ name: "search" }], cursor, onlyChanged: false, replace, port, newRun: () => "run" + i + "abc" });
          assert.deepEqual(r.failed, [], JSON.stringify(r.failed));
          if (!r.cursor) return r;
          cursor = r.cursor;
        }
        throw new Error("no end");
      };
      const r = await run(false);
      assert.equal(r.imported.length, 1, JSON.stringify(r));
      assert.equal(r.imported[0].rows, 1200 + 2 + 2);
      assert.ok(wrote === told && wrote >= 1204, `every phase's count, once: ${wrote}, ${told}`);
      const match = async (q: string, t = "docs") => (await sql("search", `SELECT rowid AS r FROM ${t} WHERE ${t} MATCH '${q}' ORDER BY rowid`)).rows.map((x: any) => x.r);
      const runs = await match("run");
      assert.equal(runs.length, 171, "the porter tokenizer: running matches run");
      assert.deepEqual(runs.slice(0, 2), [14, 28]);
      assert.deepEqual(await match("turtles", "notes_fts"), [3]);
      assert.equal((await sql("search", "SELECT COUNT(*) AS n FROM docs")).rows[0].n, 1200);
      assert.deepEqual((await sql("search", "SELECT title FROM docs WHERE rowid = 2400")).rows, [{ title: "title 1200" }]);
      // The trigger (made after the rows) indexes new notes
      await sql("search", "INSERT INTO notes (id, txt) VALUES (20, 'a zebra')");
      assert.deepEqual(await match("zebra", "notes_fts"), [20]);
      // Imported again over itself: the full-text tables dropped with their shadow tables, made again
      const again = await run(true);
      assert.equal(again.imported.length, 1, JSON.stringify(again));
      assert.deepEqual(await match("zebra", "notes_fts"), []);
      assert.equal((await match("run")).length, 171);
      const names = (await sql("search", "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'docs%' ORDER BY name")).rows.map((x: any) => x.name);
      assert.deepEqual(names, ["docs", "docs_config", "docs_content", "docs_data", "docs_docsize", "docs_idx"]);
      // The schema check here takes the full-text tables, not another virtual table or a tail
      const first = await port.remote({ name: "search", op: "export", cursor: null });
      assert.ok(!("error" in checkSchema(first.schema)));
      assert.match((checkSchema({ ...first.schema, tables: [{ name: "rt", sql: "CREATE VIRTUAL TABLE rt USING rtree(id, a, b)", cols: ["id"], rowid: true }] }) as any).error, /isn't one CREATE TABLE/);
      assert.match((checkSchema({ ...first.schema, tables: [{ name: "f", sql: "CREATE VIRTUAL TABLE f USING fts5(a); DROP TABLE x", cols: ["a"], rowid: true }] }) as any).error, /isn't one CREATE TABLE/);
      // An app on a runtime before IMPORT_FTS_RUNTIME: refused by name, nothing emptied
      states.clear();
      const older = await importObjects({ refs: [{ name: "search" }], onlyChanged: false, replace: true, port: { ...port, fullText: false }, newRun: () => "older12345" });
      assert.match(older.failed[0]?.error || "", /full-text table \("docs"\).*deploy the app again/);
      assert.equal((await match("run")).length, 171);
    } finally {
      await old.dispose();
    }
  });

  // The whole wrapper (app-runtime.ts wrapperSource) around an app class
  // whose constructor stores rows and, in a blockConcurrencyWhile after an
  // await, a key: workerd's own constructor and input gate
  const user = `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS settings (k PRIMARY KEY, v)");
    ctx.storage.sql.exec("INSERT OR IGNORE INTO settings VALUES ('theme', 'light')");
    ctx.blockConcurrencyWhile(async () => {
      if (!(await ctx.storage.get("bootedAt"))) await ctx.storage.put("bootedAt", 1);
    });
  }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.searchParams.get("abort")) this.ctx.abort("restart");
    if (u.searchParams.get("put")) await this.ctx.storage.put("own", 1);
    if (u.searchParams.get("kvput")) this.ctx.storage.kv.put("k", u.searchParams.get("kvput"));
    if (u.searchParams.get("kvdel")) this.ctx.storage.kv.delete("k");
    const sql = this.ctx.storage.sql;
    const has = sql.exec("SELECT 1 FROM sqlite_master WHERE name = '${IMPORT_MARK_TABLE}'").toArray().length > 0;
    const mark = has ? sql.exec("SELECT dirty FROM ${IMPORT_MARK_TABLE}").toArray()[0] : null;
    return Response.json({ dirty: mark ? mark.dirty : null, bootedAt: (await this.ctx.storage.get("bootedAt")) || null, k: this.ctx.storage.kv.get("k") ?? null });
  }
}
export default { fetch() { return new Response("app"); } };`;
  const front = `import { Room } from "./${WRAPPER_MODULE}";
export { Room };
export default { async fetch(request, env) { const o = new URL(request.url).searchParams.get("o"); return env.R.get(env.R.idFromName(o)).fetch(request); } };`;
  const app = new Miniflare({
    workers: [
      {
        config: {
          name: "app",
          compatibilityDate: APP_COMPAT_DATE,
          manifest: {
            mainModule: "front.js",
            modules: {
              "front.js": { type: "esm", contents: front },
              [WRAPPER_MODULE]: { type: "esm", contents: wrapperSource({ soft: 1e9, hard: 2e9, classes: ["Room"], appClass: false }) },
              [RUNTIME_MODULE]: { type: "esm", contents: runtimeModuleSource({}) },
              "index.js": { type: "esm", contents: user }
            }
          },
          env: { R: { type: "durable-object", worker: "app", exportName: "Room" } },
          exports: { Room: { type: "durable-object", storage: "sqlite" } }
        }
      }
    ]
  } as any);
  const get = async (o: string, q = "") => {
    const r = await app.dispatchFetch(`http://x/?o=${o}${q}`);
    const text = await r.text();
    try {
      return JSON.parse(text);
    } catch {
      return { status: r.status, text: text.slice(0, 300) };
    }
  };
  const begin = async (o: string, body: Record<string, unknown>) =>
    (await (await app.dispatchFetch(`http://x/?o=${o}`, { method: "POST", headers: { [OP_HEADER]: MOVE_IMPORT_OP }, body: JSON.stringify({ phase: "begin", guard: true, run: "r1", ...body }) })).json()) as any;
  try {
    await test("workerd, the wrapper (A): the import's own first request starts the object; with fresh its constructor's rows and key go unasked, without it they are data that wasn't imported", async () => {
      assert.match((await begin("plain", {})).error, /has data that wasn't imported/);
      assert.deepEqual(await begin("fresh", { fresh: true }), { ok: true, had: false });
      // Served first (its seed is the app's then): fresh is refused by the instance
      await get("served");
      assert.match((await begin("served", { fresh: true })).error, /has data that wasn't imported/);
      // A new instance (nothing in memory): the object's own served mark refuses fresh
      await get("served2");
      await get("served2", "&abort=1");
      assert.match((await begin("served2", { fresh: true })).error, /has data that wasn't imported/);
    });

    await test("workerd, the wrapper (B): writes in the constructor, also in its blockConcurrencyWhile after an await, don't mark an imported object written; a request's write does", async () => {
      assert.equal((await begin("b", { fresh: true })).ok, true);
      // A new instance: the constructor seeds again (the import emptied it)
      await get("b", "&abort=1");
      const after = await get("b");
      assert.equal(after.bootedAt, 1, JSON.stringify(after));
      assert.equal(after.dirty, 0, "the constructor's setup isn't the app's write");
      assert.equal((await get("b", "&put=1")).dirty, 1, "a request's put is");
    });

    await test("workerd, the wrapper (B2): ctx.storage.kv's put and delete mark an imported object written, count as rows written, and pass the write guard", async () => {
      assert.equal((await begin("kv", { fresh: true })).ok, true);
      await get("kv", "&abort=1");
      assert.equal((await get("kv")).dirty, 0);
      const res = await app.dispatchFetch("http://x/?o=kv&kvput=a");
      const body = (await res.json()) as any;
      assert.deepEqual([body.dirty, body.k], [1, "a"], "kv.put is a write");
      assert.ok(Number(String(res.headers.get(USAGE_HEADER) || "").split(",")[1]) >= 1, "counted: " + res.headers.get(USAGE_HEADER));
      assert.equal((await get("kv2", "&kvput=a")).k, "a");
      // Read-only (the guard): both refused, nothing changed
      const ro = { headers: { [OBJECT_MODE_HEADER]: "ro" } };
      assert.equal((await app.dispatchFetch("http://x/?o=kv2&kvput=b", ro)).status, 500);
      assert.equal((await app.dispatchFetch("http://x/?o=kv2&kvdel=1", ro)).status, 500);
      assert.equal((await get("kv2")).k, "a");
      assert.equal((await get("kv2", "&kvdel=1")).k, null, "kv.delete works");
    });
  } finally {
    await app.dispose();
  }

  // A class written before `extends DurableObject` (constructor(state, env),
  // no base class), through the whole wrapper: requests, an import, the
  // AppHost's RPC (a method through env.OBJECTS, its alarm), a hibernated
  // WebSocket and an app script's env
  const oldUser = `export class Old {
  constructor(state, env) { this.state = state; this.e = env; }
  async fetch(request) {
    const u = new URL(request.url);
    if (u.searchParams.get("ws")) {
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (u.searchParams.get("put")) await this.state.storage.put("own", 1);
    const sql = this.state.storage.sql;
    const has = sql.exec("SELECT 1 FROM sqlite_master WHERE name = '${IMPORT_MARK_TABLE}'").toArray().length > 0;
    const mark = has ? sql.exec("SELECT dirty FROM ${IMPORT_MARK_TABLE}").toArray()[0] : null;
    return Response.json({ dirty: mark ? mark.dirty : null, alarmed: (await this.state.storage.get("alarmed")) || null });
  }
  async hello(x) { return "hi " + x + " " + (await this.state.storage.get("own") || 0); }
  async alarm() { await this.state.storage.put("alarmed", 1); }
  async webSocketMessage(ws, m) { ws.send("echo " + m); }
}
export default { fetch() { return new Response("app"); } };`;
  const oldFront = `import { Old } from "./${WRAPPER_MODULE}";
export { Old };
export default { async fetch(request, env) {
  const u = new URL(request.url);
  const stub = env.R.get(env.R.idFromName(u.searchParams.get("o")));
  try {
    if (u.searchParams.get("rpc")) return Response.json(await stub.__openpolsiaCall("hello", ["x"], u.searchParams.get("o"), "", {}));
    if (u.searchParams.get("alarm")) return Response.json(await stub.__openpolsiaAlarm({ retryCount: 0, isRetry: false }, u.searchParams.get("o"), "", {}));
  } catch (e) { return Response.json({ thrown: String((e && e.message) || e) }); }
  return stub.fetch(request);
} };`;
  const old = new Miniflare({
    workers: [
      {
        config: {
          name: "old",
          compatibilityDate: APP_COMPAT_DATE,
          manifest: {
            mainModule: "front.js",
            modules: {
              "front.js": { type: "esm", contents: oldFront },
              [WRAPPER_MODULE]: { type: "esm", contents: wrapperSource({ soft: 1e9, hard: 2e9, classes: ["Old"], appClass: false, scriptPath: "script.js" }) },
              [RUNTIME_MODULE]: { type: "esm", contents: runtimeModuleSource({}) },
              "index.js": { type: "esm", contents: oldUser },
              "script.js": { type: "esm", contents: "export default async function (db, env) { return typeof env; }" }
            }
          },
          env: { R: { type: "durable-object", worker: "old", exportName: "Old" } },
          exports: { Old: { type: "durable-object", storage: "sqlite" } }
        }
      }
    ]
  } as any);
  const oget = async (o: string, q = "", init?: RequestInit) => {
    const r = await old.dispatchFetch(`http://x/?o=${o}${q}`, init as any);
    const text = await r.text();
    try {
      return JSON.parse(text);
    } catch {
      return { status: r.status, text: text.slice(0, 300) };
    }
  };
  try {
    await test("workerd, the wrapper (C): a class without extends DurableObject takes requests and an import; a request's write marks it", async () => {
      assert.deepEqual(await oget("c"), { dirty: null, alarmed: null });
      const b = await oget("c2", "", { method: "POST", headers: { [OP_HEADER]: MOVE_IMPORT_OP }, body: JSON.stringify({ phase: "begin", guard: true, run: "r1", fresh: true }) });
      assert.deepEqual(b, { ok: true, had: false });
      assert.equal((await oget("c2")).dirty, 0);
      assert.equal((await oget("c2", "&put=1")).dirty, 1);
    });

    await test("workerd, the wrapper (D): a class without extends DurableObject gets the AppHost's RPC: a method through env.OBJECTS and its alarm()", async () => {
      const call = await oget("d", "&rpc=1");
      assert.equal(call.value, "hi x 0", JSON.stringify(call));
      const alarm = await oget("d", "&alarm=1");
      assert.equal(alarm.ok, true, JSON.stringify(alarm));
      assert.equal((await oget("d")).alarmed, 1);
    });

    await test("workerd, the wrapper (E): a class without extends DurableObject: a hibernated WebSocket's message, an app script's env", async () => {
      const r = await old.dispatchFetch("http://x/?o=e&ws=1", { headers: { upgrade: "websocket" } });
      const ws = r.webSocket!;
      assert.ok(ws, `status ${r.status}`);
      ws.accept();
      const got = new Promise<string>((res) => ws.addEventListener("message", (e: any) => res(String(e.data))));
      ws.send("hey");
      assert.equal(await got, "echo hey");
      ws.close();
      const s = await oget("e", "", { method: "POST", headers: { [OP_HEADER]: SCRIPT_OP }, body: JSON.stringify({ kind: "js" }) });
      assert.equal(s.ok, true, JSON.stringify(s));
      assert.equal(s.value, "object");
    });
  } finally {
    await old.dispose();
  }
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
