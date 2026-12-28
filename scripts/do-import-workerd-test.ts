// The import's schema checks in workerd itself (Miniflare, from wrangler's
// node_modules; headless, no network): the wrapper's SQL helpers and move
// ops (app-runtime.ts MOVE_OPS_SOURCE) in a real SQLite-backed Durable
// Object. Honest tables, indexes over rows, views, triggers and
// AUTOINCREMENT go through MOVE_IMPORT_OP's phases (workerd counts their
// schema rows in rowsWritten, which must not refuse them); a CREATE that
// writes rows, makes more than itself or makes a table from a query is
// refused and rolled back (__createOne). Full-text tables (fts5): the kit
// in workerd, importObjects and the phases end to end, MATCH after; and the
// wrapper's own move export into another object and a restore point and
// back with them (the same hits); other virtual tables still refused.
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
// The most memory one read of rows or keys gave an operation at once (text
// outside Latin-1 has two bytes a character), and the rows it read (workerd
// here has no 128 MB limit to run into)
let most = 0, reads = 0;
const bytesOf = (v) => (typeof v === "string" ? v.length * (/[^\\x00-\\xff]/.test(v) ? 2 : 1) : v && typeof v === "object" ? (v.byteLength ?? Object.values(v).reduce((n, x) => n + bytesOf(x), 0)) : 8);
const wrap = (o, own) => new Proxy(o, { get: (t, p) => own[p] || (typeof t[p] === "function" ? t[p].bind(t) : t[p]) });
const watched = (ctx) => ({
  storage: wrap(ctx.storage, {
    sql: wrap(ctx.storage.sql, {
      exec: (...a) => {
        const c = ctx.storage.sql.exec(...a);
        return wrap(c, { toArray: () => { const rows = c.toArray(); most = Math.max(most, bytesOf(rows)); reads += c.rowsRead; return rows; } });
      }
    }),
    list: async (o) => { const m = await ctx.storage.list(o); most = Math.max(most, bytesOf([...m.values()])); return m; }
  })
});
export class D extends DurableObject {
  async fetch(request) {
    const { kind, args } = await request.json();
    const sql = this.ctx.storage.sql;
    if (kind === "opSeen") {
      most = reads = 0;
      const res = await __moveOp(watched(this.ctx), args.op, new Request("https://x/", { method: "POST", body: JSON.stringify(args.body) }));
      return new Response(res.body, { headers: { most: String(most), reads: String(reads) } });
    }
    if (kind === "keys") {
      for (const [k, bytes] of args) await this.ctx.storage.put(k, bytes < 100 ? "small " + k : new Uint8Array(bytes).fill(Number(k.slice(3))));
      return json({ ok: true });
    }
    if (kind === "digest") {
      // Everything in it, in order
      let d = new Uint8Array(32);
      const add = async (v) => {
        const b = typeof v === "string" || typeof v === "number" || v === null ? new TextEncoder().encode(typeof v + v) : new Uint8Array(v.buffer ?? v);
        const both = new Uint8Array(32 + b.length);
        both.set(d); both.set(b, 32);
        d = new Uint8Array(await crypto.subtle.digest("SHA-256", both));
      };
      for (const q of args) for (let i = 0; ; i++) {
        const row = sql.exec(q + " LIMIT 1 OFFSET " + i).toArray()[0];
        if (!row) break;
        for (const v of Object.values(row)) await add(v);
      }
      let keys = 0;
      for (const [k, v] of this.ctx.storage.kv.list()) { await add(k); await add(v); keys++; }
      return json({ digest: [...d].join(), keys });
    }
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
    // 100 x 3 bytes, one of 2 bytes, and 16 a row; the rowids 1 and 2, squared
    const counts = await call("wide", "op", { op: MOVE_COUNTS_OP, body: {} });
    assert.equal(counts.ok, true, JSON.stringify(counts));
    assert.deepEqual(counts.tables, { wide: { rows: 2, bytes: 334, ints: 0 }, small: { rows: 0, bytes: 0, ints: 0 } });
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

  await test("full-text tables end to end (the kit in workerd -> importObjects -> MOVE_IMPORT_OP in workerd): fts5 with its text and one with external content, indexed again; MATCH finds the same rows; a trigger keeps it going; imported again over itself; whole numbers of 2^53 and more the same here", async () => {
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
    if (request.method === "POST") return Response.json(sql.exec(await request.text()).toArray());
    sql.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, txt TEXT)");
    sql.exec("CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize = 'porter')");
    sql.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(txt, content = 'notes', content_rowid = 'id')");
    sql.exec("CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts (rowid, txt) VALUES (new.id, new.txt); END");
    for (let i = 1; i <= 1200; i++) sql.exec("INSERT INTO docs (rowid, title, body) VALUES (?, ?, ?)", i * 2, "title " + i, i % 7 === 0 ? "running foxes jump" : "plain words " + i);
    sql.exec("INSERT INTO notes (id, txt) VALUES (3, 'a note about turtles'), (8, 'another note')");
    return new Response("seeded");
  }
}
export default withFirmkitMove({ async fetch(request, env) { return env.ROOMS.get(env.ROOMS.idFromName(new URL(request.url).searchParams.get("o") || "search")).fetch(request); } });`;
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
        exact: true,
        objectMax: 1e9,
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
      // Whole numbers of 2^53 and more (kit 1.6), and own columns called rowid: the same here
      const there = async (q: string) => {
        const res = await old.dispatchFetch(`https://${host}/?o=large`, { method: "POST", body: q });
        const text = await res.text();
        assert.equal(res.status, 200, `${q}: ${text.slice(0, 300)}`);
        return JSON.parse(text);
      };
      const series = "WITH RECURSIVE c (i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM c WHERE i < 700)";
      for (const q of [
        "CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, author INTEGER, txt TEXT, any)",
        `INSERT INTO posts ${series} SELECT 1234567890123456789 + i, CASE i % 2 WHEN 0 THEN 9007199254740993 + i ELSE i END, 'post number ' || i, CASE i % 3 WHEN 0 THEN 1.5e300 WHEN 1 THEN '9007199254740993' ELSE -9223372036854775807 - 1 END FROM c`,
        "CREATE VIRTUAL TABLE posts_fts USING fts5(txt, content = 'posts', content_rowid = 'id')",
        "INSERT INTO posts_fts (posts_fts) VALUES ('rebuild')",
        "CREATE VIRTUAL TABLE tags USING fts5(tag, owner UNINDEXED)",
        `INSERT INTO tags (rowid, tag, owner) ${series} SELECT 4611686018427387905 + i, 'tag' || i, 9007199254740993 + i FROM c`,
        "CREATE TABLE named (rowid INTEGER, oid TEXT)",
        `INSERT INTO named (_rowid_, rowid, oid) ${series} SELECT 9007199254740993 + i, CASE i % 5 WHEN 0 THEN NULL ELSE 7 END, 'o' || i FROM c`,
        "CREATE TABLE all3 (rowid INTEGER, _rowid_ INTEGER, oid INTEGER)",
        `INSERT INTO all3 ${series} SELECT 1, NULL, 9007199254740993 + i FROM c`,
        "CREATE TABLE member (guild INTEGER, user INTEGER, PRIMARY KEY (guild, user)) WITHOUT ROWID",
        `INSERT INTO member ${series} SELECT 1152921504606846977 + i / 9, 1234567890123456789 + i FROM c`
      ]) await there(q);
      const exact = (at: string, o: Partial<DoImportPort> = {}) =>
        importObjects({ refs: [{ name: "large" }], onlyChanged: false, replace: true, port: { ...port, ...o }, newRun: () => at });
      const whole = await exact("large1a");
      assert.deepEqual(whole.failed, []);
      assert.equal(whole.imported[0].note, undefined);
      assert.ok(!whole.cursor);
      for (const q of [
        "SELECT CAST(id AS TEXT) AS a, CAST(author AS TEXT) AS b, txt AS c, typeof(any) AS d, CAST(any AS TEXT) AS e FROM posts ORDER BY id",
        "SELECT CAST(rowid AS TEXT) AS a, tag AS b, CAST(owner AS TEXT) AS c, typeof(owner) AS d FROM tags ORDER BY rowid",
        "SELECT CAST(rowid AS TEXT) AS a FROM posts_fts WHERE posts_fts MATCH 'number' ORDER BY rowid",
        "SELECT CAST(_rowid_ AS TEXT) AS a, rowid AS b, oid AS c FROM named ORDER BY _rowid_",
        "SELECT rowid AS a, _rowid_ AS b, CAST(oid AS TEXT) AS c FROM all3 ORDER BY oid",
        "SELECT CAST(guild AS TEXT) AS a, CAST(user AS TEXT) AS b FROM member ORDER BY guild, user",
        "SELECT name, CAST(seq AS TEXT) AS s FROM sqlite_sequence"
      ]) {
        const want = await there(q);
        assert.ok(want.length > 0, q);
        assert.deepEqual((await sql("large", q)).rows, want, q);
      }
      await sql("large", "INSERT INTO posts_fts (posts_fts, rank) VALUES ('integrity-check', 1)");
      const no = await exact("large2a", { exact: false });
      assert.match(no.failed[0]?.error, /the table "\w+" has whole numbers of 2\^53/);
      // The schema check here takes the full-text tables, not another virtual table or a tail
      const first = await port.remote({ name: "search", op: "export", cursor: null });
      assert.ok(!("error" in checkSchema(first.schema)));
      assert.match((checkSchema({ ...first.schema, tables: [{ name: "rt", sql: "CREATE VIRTUAL TABLE rt USING rtree(id, a, b)", cols: ["id"], rowid: true }] }) as any).error, /isn't one CREATE TABLE/);
      assert.match((checkSchema({ ...first.schema, tables: [{ name: "f", sql: "CREATE VIRTUAL TABLE f USING fts5(a); DROP TABLE x", cols: ["a"], rowid: true }] }) as any).error, /isn't one CREATE TABLE/);
    } finally {
      await old.dispose();
    }
  });

  // A move between companies and a restore point, on full-text tables: the
  // wrapper's own export (MOVE_EXPORT_OP) into another object's import
  // phases, and __backup / __restore, all in workerd
  const seedSearch = async (object: string) => {
    await sql(object, "CREATE TABLE notes (id INTEGER PRIMARY KEY, txt TEXT)");
    await sql(object, "CREATE VIRTUAL TABLE docs USING fts5(title, body, tokenize = 'porter')");
    await sql(object, "CREATE VIRTUAL TABLE notes_fts USING fts5(txt, content = 'notes', content_rowid = 'id')");
    await sql(object, "CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN INSERT INTO notes_fts (rowid, txt) VALUES (new.id, new.txt); END");
    await sql(object, "CREATE INDEX notes_txt ON notes (txt)");
    await sql(object, "WITH RECURSIVE c(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM c WHERE i < 1200) INSERT INTO docs (rowid, title, body) SELECT i * 2, 'title ' || i, CASE WHEN i % 7 = 0 THEN 'running foxes jump' ELSE 'plain words ' || i END FROM c");
    await sql(object, "INSERT INTO notes (id, txt) VALUES (3, 'a note about turtles'), (8, 'another note')");
  };
  const hits = async (object: string, q: string, t = "docs") => (await sql(object, `SELECT rowid AS r FROM ${t} WHERE ${t} MATCH '${q}' ORDER BY rowid`)).rows.map((x: any) => x.r);
  const searches = async (object: string) => ({ run: await hits(object, "run"), plain: (await hits(object, "plain")).length, turtles: await hits(object, "turtles", "notes_fts"), note: await hits(object, "note", "notes_fts") });
  const tableNames = async (object: string) => (await sql(object, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE '_openpolsia_%' ORDER BY name")).rows.map((x: any) => x.name);
  const exportOp = (object: string, body: unknown) => call(object, "op", { op: MOVE_EXPORT_OP, body });
  /** One object moved into another as the move tool does (app-move-steps.ts): small pages */
  const moveObject = async (from: string, to: string) => {
    const first = await exportOp(from, { cursor: null });
    if (!first.ok) return first;
    const s = first.schema;
    assert.deepEqual(await op(to, { phase: "begin" }), { ok: true, had: false });
    const t = await op(to, { phase: "tables", tables: s.tables.map((x: any) => ({ name: x.name, sql: x.sql, ...(x.config ? { config: x.config } : {}) })) });
    assert.equal(t.ok, true, JSON.stringify(t));
    let cursor = first.cursor;
    let pages = 0;
    while (cursor) {
      const page = await exportOp(from, { cursor, maxBytes: 10000 });
      assert.equal(page.ok, true, JSON.stringify(page).slice(0, 300));
      if (page.rows.length) {
        const r = await op(to, { phase: "rows", rows: page.rows });
        assert.equal(r.ok, true, JSON.stringify(r).slice(0, 300));
      }
      cursor = page.cursor;
      pages++;
    }
    const f = await op(to, { phase: "finish", others: s.others, seq: s.seq });
    assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
    return { ok: true, schema: s, pages, finish: f };
  };

  await test("a move copies full-text tables (fts5 with its text, and with external content): exported by their rows after the other tables, shadow tables left out, made again there; the same hits; counts equal; the trigger goes on", async () => {
    await seedSearch("fts-from");
    const before = await searches("fts-from");
    assert.equal(before.run.length, 171);
    const m = await moveObject("fts-from", "fts-to");
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.deepEqual(m.schema.tables.map((t: any) => t.name), ["notes", "docs", "notes_fts"], "no shadow tables; full-text tables last");
    assert.deepEqual(m.schema.others.map((o: any) => o.name), ["notes_txt", "notes_ai"]);
    assert.ok(m.pages > 3, `several pages: ${m.pages}`);
    assert.deepEqual(await searches("fts-to"), before, "the same hits after the move");
    assert.deepEqual((await sql("fts-to", "SELECT title FROM docs WHERE rowid = 2400")).rows, [{ title: "title 1200" }], "rowids kept");
    assert.deepEqual(await tableNames("fts-to"), await tableNames("fts-from"), "the same tables, shadow tables made by fts5 itself");
    const counts = async (o: string) => (await call(o, "op", { op: MOVE_COUNTS_OP, body: {} })).tables;
    assert.deepEqual(await counts("fts-to"), await counts("fts-from"));
    assert.deepEqual(Object.keys(await counts("fts-to")).sort(), ["docs", "notes", "notes_fts"]);
    await sql("fts-to", "INSERT INTO notes (id, txt) VALUES (20, 'a zebra')");
    assert.deepEqual(await hits("fts-to", "zebra", "notes_fts"), [20], "the trigger (made after the rows) indexes new notes");
    assert.equal((await sql("fts-to", "SELECT COUNT(*) AS n FROM notes_fts WHERE notes_fts MATCH 'note'")).rows[0].n, 2, "nothing indexed twice");
    // FTS5's own integrity check over the copy
    await sql("fts-to", "INSERT INTO docs (docs) VALUES ('integrity-check')");
    await sql("fts-to", "INSERT INTO notes_fts (notes_fts, rank) VALUES ('integrity-check', 1)");
  });

  await test("a restore point holds full-text tables: rows with their rowids, no shadow tables copied; a restore after the script dropped and changed them gives the same hits", async () => {
    await seedSearch("fts-bk");
    const before = await searches("fts-bk");
    const b = await call("fts-bk", "backup", { id: "p1", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 });
    assert.equal(b.ok, true, b.error);
    assert.equal(b.out.tables, 3, "notes, docs and notes_fts: no shadow table");
    const listed = JSON.parse((await sql("fts-bk", "SELECT objects FROM _openpolsia_backups WHERE id = 'p1'")).rows[0].objects);
    assert.deepEqual(listed.filter((o: any) => o.type === "table").map((o: any) => [o.name, Array.isArray(o.fts), o.cols.length]), [["notes", false, 2], ["docs", true, 0], ["notes_fts", true, 0]], "a full-text table's columns under fts, cols empty (an older runtime's restore fails on it)");
    // What a script might do: drop one full-text table, change the other, add a row
    await sql("fts-bk", "DROP TABLE docs");
    await sql("fts-bk", "DELETE FROM notes_fts WHERE rowid = 3");
    await sql("fts-bk", "INSERT INTO notes (id, txt) VALUES (9, 'a third note')");
    assert.deepEqual(await hits("fts-bk", "note", "notes_fts"), [8, 9]);
    const r = await call("fts-bk", "restore", { id: "p1" });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.out.rows, 2 + 1200 + 2);
    assert.deepEqual(await searches("fts-bk"), before, "the same hits after the restore");
    assert.deepEqual((await sql("fts-bk", "SELECT title FROM docs WHERE rowid = 14")).rows, [{ title: "title 7" }]);
    assert.ok((await tableNames("fts-bk")).includes("docs_data"), "fts5 made its shadow tables again");
    await sql("fts-bk", "INSERT INTO docs (docs) VALUES ('integrity-check')");
    await sql("fts-bk", "INSERT INTO notes_fts (notes_fts, rank) VALUES ('integrity-check', 1)");
    // Restored twice over the full-text tables of now
    const again = await call("fts-bk", "restore", { id: "p1" });
    assert.equal(again.ok, true, again.error);
    assert.deepEqual(await searches("fts-bk"), before);
  });

  await test("still refused, naming the module: another virtual table (fts5vocab) in a move and a restore point; a contentless full-text table (content = '') too; nothing changed", async () => {
    await sql("vt-no", "CREATE TABLE t (x)");
    await sql("vt-no", "CREATE VIRTUAL TABLE f USING fts5(a)");
    await sql("vt-no", "INSERT INTO f (a) VALUES ('hello')");
    await sql("vt-no", "CREATE VIRTUAL TABLE v USING fts5vocab(f, row)");
    const x = await exportOp("vt-no", { cursor: null });
    assert.equal(x.ok, false);
    assert.match(x.error, /^NO_MOVE: the virtual table "v" \(fts5vocab\) can't be copied: only full-text tables \(fts5\) can\.$/);
    const b = await call("vt-no", "backup", { id: "p1", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 });
    assert.equal(b.ok, false);
    assert.match(b.error, /^NO_BACKUP: the virtual table "v" \(fts5vocab\) can't be copied/);
    assert.deepEqual((await sql("vt-no", "SELECT name FROM sqlite_master WHERE name LIKE '_openpolsia_%'")).rows, [], "no restore point left (rolled back)");
    await sql("vt-no", "DROP TABLE v");
    // Contentless in every quoting fts5 takes: '', "", [] and backticks
    for (const empty of ["''", '""', "[]", "``"]) {
      await sql("vt-no", `CREATE VIRTUAL TABLE c USING fts5(a, content = ${empty})`);
      const c = await exportOp("vt-no", { cursor: null });
      assert.match(c.error, /^NO_MOVE: the full-text table "c" is contentless \(content = ''\)/, empty);
      const cb = await call("vt-no", "backup", { id: "p2", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 });
      assert.match(cb.error, /^NO_BACKUP: the full-text table "c" is contentless/, empty);
      await sql("vt-no", "DROP TABLE c");
    }
    // External content over a view, or with columnsize = 0 (which rows it indexes isn't kept)
    await sql("vt-no", "CREATE VIEW tv AS SELECT rowid AS id, x FROM t");
    await sql("vt-no", "CREATE VIRTUAL TABLE overview USING fts5(x, content = tv, content_rowid = id)");
    assert.match((await exportOp("vt-no", { cursor: null })).error, /^NO_MOVE: the full-text table "overview" indexes the view "tv" \(content = \.\.\.\): its rows can't be copied from a view/);
    assert.match((await call("vt-no", "backup", { id: "p3", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 })).error, /^NO_BACKUP: the full-text table "overview" indexes the view "tv"/);
    await sql("vt-no", "DROP TABLE overview");
    await sql("vt-no", "CREATE VIRTUAL TABLE nosize USING fts5(x, content = 't', columnsize = 0)");
    assert.match((await exportOp("vt-no", { cursor: null })).error, /^NO_MOVE: the full-text table "nosize" indexes the table "t" with columnsize = 0: which of its rows it indexes isn't stored/);
    await sql("vt-no", "DROP TABLE nosize");
    const ok = await exportOp("vt-no", { cursor: null });
    assert.equal(ok.ok, true, ok.error);
    assert.deepEqual(ok.schema.tables.map((t: any) => t.name), ["t", "f"]);
  });

  await test("an index of some rows only (external content, the app indexes published rows): a move and a restore point copy exactly the rows it indexes, drafts stay unsearchable; fts5's settings (rank, automerge, secure-delete) go along", async () => {
    const seed = async (o: string) => {
      await sql(o, "CREATE TABLE posts (id INTEGER PRIMARY KEY, body TEXT, published INTEGER)");
      await sql(o, "CREATE VIRTUAL TABLE posts_fts USING fts5(body, content = 'posts', content_rowid = 'id')");
      await sql(o, "CREATE TRIGGER posts_ai AFTER INSERT ON posts WHEN new.published = 1 BEGIN INSERT INTO posts_fts (rowid, body) VALUES (new.id, new.body); END");
      await sql(o, "WITH RECURSIVE c(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM c WHERE i < 700) INSERT INTO posts (id, body, published) SELECT i, CASE WHEN i % 2 = 0 THEN 'secret draft ' || i ELSE 'public post ' || i END, CASE WHEN i % 2 = 0 THEN 0 ELSE 1 END FROM c");
      await sql(o, "INSERT INTO posts_fts (posts_fts, rank) VALUES ('rank', 'bm25(10.0)')");
      await sql(o, "INSERT INTO posts_fts (posts_fts, rank) VALUES ('automerge', 8)");
      await sql(o, "INSERT INTO posts_fts (posts_fts, rank) VALUES ('secure-delete', 1)");
    };
    const state = async (o: string) => ({
      draft: await hits(o, "draft", "posts_fts"),
      public: (await hits(o, "public", "posts_fts")).length,
      config: (await sql(o, "SELECT k, v FROM posts_fts_config WHERE k != 'version' ORDER BY k")).rows,
      docsize: (await sql(o, "SELECT COUNT(*) AS n FROM posts_fts_docsize")).rows[0].n
    });
    await seed("sel-from");
    const before = await state("sel-from");
    assert.deepEqual([before.draft, before.public, before.docsize], [[], 350, 350]);
    assert.deepEqual(before.config, [{ k: "automerge", v: 8 }, { k: "rank", v: "bm25(10.0)" }, { k: "secure-delete", v: 1 }]);
    const m = await moveObject("sel-from", "sel-to");
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.deepEqual(m.schema.tables.find((t: any) => t.name === "posts_fts").config, [["automerge", 8], ["rank", "bm25(10.0)"], ["secure-delete", 1]].sort());
    assert.deepEqual(await state("sel-to"), before, "the same index after the move: no draft searchable, the same settings");
    await sql("sel-to", "INSERT INTO posts_fts (posts_fts) VALUES ('integrity-check')");
    // A restore point and back after a script indexed the drafts too
    const b = await call("sel-from", "backup", { id: "p1", keep: 2, now: Date.now(), maxAgeMs: 1e9, maxBytes: 8e6 });
    assert.equal(b.ok, true, b.error);
    await sql("sel-from", "INSERT INTO posts_fts (posts_fts) VALUES ('rebuild')");
    await sql("sel-from", "INSERT INTO posts_fts (posts_fts, rank) VALUES ('automerge', 2)");
    assert.equal((await hits("sel-from", "draft", "posts_fts")).length, 350);
    const r = await call("sel-from", "restore", { id: "p1" });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(await state("sel-from"), before, "the same index after the restore");
    await sql("sel-from", "INSERT INTO posts_fts (posts_fts) VALUES ('integrity-check')");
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

  // ---------- Large rows ----------

  const seen = async (object: string, which: string, body: unknown) => {
    const res = (await mf.dispatchFetch(`http://x/${object}`, { method: "POST", body: JSON.stringify({ kind: "opSeen", args: { op: which, body } }) })) as any;
    const text = await res.text();
    return { out: JSON.parse(text), text: text.length, most: Number(res.headers.get("most")), reads: Number(res.headers.get("reads")) };
  };
  /** Moved as the job does (app-move-job.ts): full pages, each asked twice
   *  (a step cut off asks again), and what each read loaded at once */
  const moveLarge = async (from: string, to: string) => {
    let most = 0;
    let text = 0;
    let pages = 0;
    let reads = 0;
    const ask = async (object: string, which: string, body: unknown) => {
      const r = await seen(object, which, body);
      assert.equal(r.out.ok, true, JSON.stringify(r.out).slice(0, 300));
      most = Math.max(most, r.most);
      return r;
    };
    const { schema, cursor: at } = (await ask(from, MOVE_EXPORT_OP, { cursor: null })).out;
    await ask(to, MOVE_IMPORT_OP, { phase: "begin" });
    await ask(to, MOVE_IMPORT_OP, { phase: "tables", tables: schema.tables.map((x: any) => ({ name: x.name, sql: x.sql, ...(x.config ? { config: x.config } : {}) })) });
    for (let cursor = at; cursor; pages++) {
      const page = await ask(from, MOVE_EXPORT_OP, { cursor, maxBytes: 2_000_000 });
      reads += page.reads;
      if (pages % 10 === 0) assert.deepEqual((await ask(from, MOVE_EXPORT_OP, { cursor, maxBytes: 2_000_000 })).out, page.out, "the same page again");
      const n = page.out.rows.reduce((k: number, p: any) => k + p.rows.length, 0) + page.out.kv.length;
      assert.ok(n > 0 || !page.out.cursor, "every page but the last goes on");
      if (page.out.rows.length) await ask(to, MOVE_IMPORT_OP, { phase: "rows", rows: page.out.rows });
      if (page.out.kv.length) await ask(to, MOVE_IMPORT_OP, { phase: "kv", kv: page.out.kv });
      text = Math.max(text, page.text);
      assert.notDeepEqual(page.out.cursor, cursor, "it goes on");
      cursor = page.out.cursor;
    }
    const f = (await ask(to, MOVE_IMPORT_OP, { phase: "finish", others: schema.others, seq: schema.seq })).out;
    const c = (await ask(from, MOVE_COUNTS_OP, {})).out;
    assert.deepEqual([f.tables, f.kv], [c.tables, c.kv]);
    return { most, text, pages, reads };
  };
  const MB = 1024 * 1024;

  await test("large rows: a move never has more than 32 MB of rows or keys in memory at once (blobs and text near 1 MB and at the 2 MB limit, with and without rowids, full text, keys), and the copy is the same", async () => {
    await sql("large", "CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB, chunks INTEGER)");
    await sql("large", "CREATE TABLE piece (key TEXT, n INTEGER, data BLOB, PRIMARY KEY (key, n)) WITHOUT ROWID");
    await sql("large", "CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT)");
    await sql("large", "CREATE VIRTUAL TABLE find USING fts5(body, content = 'log', content_rowid = 'id')");
    const upTo = (n: number) => `WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < ${n})`;
    await sql("large", `INSERT INTO kv SELECT 'k' || i, CASE WHEN i % 30 = 0 THEN randomblob(2000000) WHEN i % 7 = 0 THEN NULL ELSE randomblob(900000) END, 0 FROM (${upTo(90)} SELECT i FROM c)`);
    await sql("large", "DELETE FROM kv WHERE rowid IN (4, 5, 90)");
    await sql("large", `INSERT INTO piece SELECT 'p' || (i % 9), i, CASE WHEN i < 40 THEN randomblob(1990000) ELSE randomblob(20) END FROM (${upTo(1300)} SELECT i FROM c)`);
    await sql("large", `INSERT INTO log (body) SELECT 'line ' || i FROM (${upTo(1200)} SELECT i FROM c)`);
    await sql("large", "CREATE TABLE event (id INTEGER PRIMARY KEY, at REAL, body TEXT)");
    await sql("large", `INSERT INTO event SELECT i * 3, i / 7.0, '→ ' || i || ' ' || CASE WHEN i % 10 = 0 THEN hex(zeroblob(990000)) ELSE hex(randomblob(80000)) END FROM (${upTo(300)} SELECT i FROM c)`);
    await sql("large", "INSERT INTO find (rowid, body) SELECT id, body FROM log WHERE id % 2 = 0");
    // 100 columns without rowids: SQLite takes expressions at most 100 deep
    const wide = Array.from({ length: 99 }, (_, i) => `c${i}`);
    await sql("large", `CREATE TABLE wide (id INTEGER PRIMARY KEY, ${wide.join(", ")}) WITHOUT ROWID`);
    await sql("large", `INSERT INTO wide (id, c0, c98) SELECT i, randomblob(500000), 'last ' || i FROM (${upTo(40)} SELECT i FROM c)`);
    await call("large", "keys", Array.from({ length: 200 }, (_, i) => [`key${String(i).padStart(3, "0")}`, i < 40 ? 1_900_000 : 10]));
    // (a second move into the same object empties the first)
    for (const to of ["large-to", "large-to"]) {
      const m = await moveLarge("large", to);
      assert.ok(m.most <= 33 * MB, `${Math.round(m.most / MB)} MB loaded at once`);
      assert.ok(m.text <= 5.5 * MB, `a page of ${Math.round(m.text / MB)} MB`);
    }
    const all = ["SELECT rowid, * FROM kv ORDER BY rowid", "SELECT * FROM piece ORDER BY key, n", "SELECT * FROM log ORDER BY id", "SELECT * FROM event ORDER BY id", "SELECT rowid FROM find WHERE find MATCH 'line' ORDER BY rowid", "SELECT id, c0, c98 FROM wide ORDER BY id"];
    const d = await call("large", "digest", all);
    assert.equal(d.keys, 200);
    assert.deepEqual(await call("large-to", "digest", all), d);
  });

  await test("small rows: a page costs what it did, 500 rows a read, no rows read twice", async () => {
    await sql("little", "CREATE TABLE a (id INTEGER PRIMARY KEY, body TEXT)");
    await sql("little", "CREATE TABLE b (k TEXT PRIMARY KEY, body TEXT) WITHOUT ROWID");
    for (const [t, k] of [["a", "i"], ["b", "'k' || i"]]) await sql("little", `INSERT INTO ${t} WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 1000) SELECT ${k}, 'text ' || i FROM c`);
    const { cursor } = (await seen("little", MOVE_EXPORT_OP, { cursor: null })).out;
    const page = await seen("little", MOVE_EXPORT_OP, { cursor, maxBytes: 2_000_000 });
    assert.equal(page.out.cursor, null, "all in one page");
    // a: 1,000. b by OFFSET: 500, 1,000 and the empty read's 1,000. And the
    // last look for a row after a's (r44 read as many)
    assert.equal(page.reads, 3501);
  });

  const pad = async (o: string) => {
    await sql(o, "CREATE TABLE pad (b BLOB)");
    await sql(o, "INSERT INTO pad WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 20) SELECT randomblob(1000000) FROM c");
  };
  const same = async (from: string, to: string, all: string[]) => {
    const d = await call(from, "digest", all);
    assert.ok(d.digest, JSON.stringify(d));
    assert.deepEqual(await call(to, "digest", all), d);
  };

  await test("a full-text table in a large database: each read goes on where the last one ended (it doesn't walk from the first row)", async () => {
    await pad("search");
    await sql("search", "CREATE VIRTUAL TABLE f USING fts5(body)");
    const n = 4000;
    await sql("search", `INSERT INTO f WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < ${n}) SELECT 'word' || i || ' of a note' FROM c`);
    const m = await moveLarge("search", "search-to");
    // Once per row, a look past each read's end, the last read's: not n / 8 times n / 2
    assert.ok(m.reads < 6 * n, `${m.reads} rows read for ${n}`);
    await same("search", "search-to", ["SELECT rowid, body FROM f ORDER BY rowid", "SELECT rowid FROM f WHERE f MATCH 'word3999'"]);
  });

  for (const large of [false, true]) {
    const size = large ? "large" : "small";

    await test(`columns called rowid, _rowid_ and oid (a ${size} database): every row once, its real rowid kept where it has a name left`, async () => {
      const o = `names-${size}`;
      if (large) await pad(o);
      const rows = "WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 1300)";
      await sql(o, "CREATE TABLE one (RowId TEXT, body TEXT)");
      await sql(o, `INSERT INTO one ${rows} SELECT CASE WHEN i % 3 = 0 THEN NULL ELSE 'same' END, 'b' || i FROM c`);
      await sql(o, "DELETE FROM one WHERE _rowid_ % 7 = 0");
      await sql(o, "CREATE TABLE two (rowid INTEGER, _rowid_ INTEGER, body TEXT)");
      await sql(o, `INSERT INTO two ${rows} SELECT i % 4, 5, 'c' || i FROM c`);
      await sql(o, "DELETE FROM two WHERE oid % 5 = 0");
      await sql(o, "CREATE TABLE all3 (rowid INTEGER, _rowid_ TEXT, oid TEXT, body TEXT)");
      await sql(o, `INSERT INTO all3 ${rows} SELECT 1, NULL, 'x', 'd' || i FROM c`);
      await sql(o, "CREATE INDEX all3_body ON all3 (body DESC, oid, _rowid_, rowid)");
      await sql(o, "CREATE TABLE key (rowid INTEGER PRIMARY KEY, body TEXT)");
      await sql(o, `INSERT INTO key ${rows} SELECT i * 3, 'e' || i FROM c`);
      await moveLarge(o, `${o}-to`);
      await same(o, `${o}-to`, ["SELECT _rowid_ AS r, rowid AS x, body FROM one ORDER BY _rowid_", "SELECT oid AS r, rowid AS a, _rowid_ AS b, body FROM two ORDER BY oid", "SELECT * FROM all3 NOT INDEXED", "SELECT * FROM key ORDER BY rowid"]);
    });

    await test(`whole numbers over 2^53 (a ${size} database): the same after a move, in columns, keys, rowids, full text and sqlite_sequence`, async () => {
      const o = `ints-${size}`;
      if (large) await pad(o);
      const rows = "WITH RECURSIVE c (i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM c WHERE i < 1200)";
      await sql(o, "CREATE TABLE a (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER, any, r REAL, t TEXT)");
      // Odd ones around 2^53, a small one between, a real one as large, a text one
      await sql(o, `INSERT INTO a ${rows} SELECT 9007199254740000 + i, CASE i % 4 WHEN 0 THEN i WHEN 1 THEN -9007199254740001 - i ELSE 9007199254740993 + i END, CASE i % 3 WHEN 0 THEN 1.5e300 WHEN 1 THEN 1234567890123456789 + i ELSE 'x' END, 9007199254740992.0 * i, '9007199254740993' FROM c`);
      await sql(o, "INSERT INTO a (id, n, any) VALUES (-9223372036854775807, -9223372036854775807 - 1, 9223372036854775807), (9223372036854775806, 9223372036854775807, -9007199254740993)");
      await sql(o, "CREATE TABLE b (k INTEGER, j INTEGER, body TEXT, PRIMARY KEY (k, j)) WITHOUT ROWID");
      await sql(o, `INSERT INTO b ${rows} SELECT 1152921504606846977 + i / 2, i % 2, 'b' || i FROM c`);
      await sql(o, "CREATE INDEX b_all ON b (body, j, k)");
      await sql(o, "CREATE TABLE plain (body TEXT)");
      await sql(o, `INSERT INTO plain (rowid, body) ${rows} SELECT 4611686018427387905 + i, 'p' || i FROM c`);
      await sql(o, "CREATE VIRTUAL TABLE f USING fts5(body)");
      await sql(o, `INSERT INTO f (rowid, body) ${rows} SELECT 4611686018427387905 + i, 'word' || i FROM c`);
      await sql(o, "CREATE VIRTUAL TABLE e USING fts5(t, content = 'a', content_rowid = 'id')");
      await sql(o, "INSERT INTO e (rowid, t) SELECT id, t FROM a WHERE n % 2 = 1");
      const all = [
        "SELECT CAST(id AS TEXT), CAST(n AS TEXT), typeof(n), CAST(any AS TEXT), typeof(any), r, typeof(r), t, typeof(t) FROM a ORDER BY id",
        "SELECT CAST(k AS TEXT), j, body, typeof(k) FROM b ORDER BY k, j",
        "SELECT CAST(rowid AS TEXT), body FROM plain ORDER BY rowid",
        "SELECT CAST(rowid AS TEXT), body FROM f ORDER BY rowid",
        "SELECT CAST(rowid AS TEXT) FROM f WHERE f MATCH 'word1199'",
        "SELECT CAST(rowid AS TEXT) FROM e WHERE e MATCH '9007199254740993' ORDER BY rowid",
        "SELECT name, CAST(CAST(seq AS INTEGER) AS TEXT) FROM sqlite_sequence"
      ];
      await moveLarge(o, `${o}-to`);
      await same(o, `${o}-to`, all);
      // One rounded, as many bytes: the counts say so
      const counts = async (x: string) => (await call(x, "op", { op: MOVE_COUNTS_OP, body: {} })) as any;
      const before = await counts(`${o}-to`);
      assert.deepEqual(await counts(o), before);
      await sql(`${o}-to`, "UPDATE a SET n = n - 1 WHERE n = 9007199254740995");
      const after = await counts(`${o}-to`);
      assert.deepEqual([after.tables.a.rows, after.tables.a.bytes], [before.tables.a.rows, before.tables.a.bytes]);
      assert.notEqual(after.tables.a.ints, before.tables.a.ints);
    });
  }

  await test("a page that came in, asked again at another size after a step was cut off: only the rows that aren't there go in", async () => {
    await sql("cut", "CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT)");
    await sql("cut", "INSERT INTO t WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 300) SELECT i, hex(zeroblob(400)) FROM c");
    const ask = async (o: string, which: string, body: unknown) => (await call(o, "op", { op: which, body })) as any;
    const { schema, cursor } = await ask("cut", MOVE_EXPORT_OP, { cursor: null });
    await ask("cut-to", MOVE_IMPORT_OP, { phase: "begin" });
    await ask("cut-to", MOVE_IMPORT_OP, { phase: "tables", tables: schema.tables });
    const small = await ask("cut", MOVE_EXPORT_OP, { cursor, maxBytes: 20_000 });
    const full = await ask("cut", MOVE_EXPORT_OP, { cursor, maxBytes: 2_000_000 });
    assert.ok(small.rows[0].rows.length < full.rows[0].rows.length);
    assert.equal((await ask("cut-to", MOVE_IMPORT_OP, { phase: "rows", rows: small.rows })).ok, true);
    assert.match((await ask("cut-to", MOVE_IMPORT_OP, { phase: "rows", rows: full.rows })).error, /UNIQUE constraint/);
    assert.equal((await ask("cut-to", MOVE_IMPORT_OP, { phase: "rows", rows: full.rows, again: true })).ok, true);
    await same("cut", "cut-to", ["SELECT * FROM t ORDER BY id"]);
  });
  await test("a page of a full-text table sent again after a step was cut off: every row is indexed once (its integrity-check), and an index that has one twice doesn't pass the finish", async () => {
    const ask = async (o: string, which: string, body: unknown) => (await call(o, "op", { op: which, body })) as any;
    const rows = "WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 400)";
    await sql("fcut", "CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT)");
    // (Small, negative and over 2^53)
    await sql("fcut", `INSERT INTO t ${rows} SELECT CASE i % 3 WHEN 0 THEN i WHEN 1 THEN -i ELSE 9007199254740993 + i END, 'word' || i || ' ' || hex(zeroblob(100)) FROM c`);
    await sql("fcut", "CREATE VIRTUAL TABLE e USING fts5(b, content = 't', content_rowid = 'id')"); // external content
    await sql("fcut", "INSERT INTO e (rowid, b) SELECT id, b FROM t WHERE id % 5 <> 0"); // some rows of it
    await sql("fcut", "CREATE VIRTUAL TABLE own USING fts5(b)"); // its own text
    await sql("fcut", "INSERT INTO own (rowid, b) SELECT id, b FROM t");
    await sql("fcut", "CREATE VIRTUAL TABLE bare USING fts5(b, columnsize = 0)"); // its own text, no _docsize
    await sql("fcut", "INSERT INTO bare (rowid, b) SELECT id, b FROM t");
    const move = async (to: string, how: (page: any, larger: any) => Promise<unknown>) => {
      let { schema, cursor } = await ask("fcut", MOVE_EXPORT_OP, { cursor: null });
      await ask(to, MOVE_IMPORT_OP, { phase: "begin" });
      await ask(to, MOVE_IMPORT_OP, { phase: "tables", tables: schema.tables });
      while (cursor) {
        const page = await ask("fcut", MOVE_EXPORT_OP, { cursor, maxBytes: 20_000 });
        const larger = await ask("fcut", MOVE_EXPORT_OP, { cursor, maxBytes: 40_000 });
        cursor = (await how(page, larger) as any).cursor;
      }
      return ask(to, MOVE_IMPORT_OP, { phase: "finish", others: schema.others, seq: schema.seq });
    };
    const put = (to: string, page: any, again?: boolean) => ask(to, MOVE_IMPORT_OP, { phase: "rows", rows: page.rows, ...(again ? { again: true } : {}) });
    let only = 0;
    const fin = await move("fcut-to", async (page, larger) => {
      if (page.rows.length && page.rows.every((x: any) => x.table === "e")) only++;
      assert.equal((await put("fcut-to", page)).ok, true);
      // Without again it is refused, as any other table's page
      if (page.rows.length) assert.match((await put("fcut-to", page)).error, /constraint failed/);
      // The same, and one that goes further
      for (const x of [page, larger]) {
        const out = await put("fcut-to", x, true);
        assert.deepEqual([out.ok, out.again], [true, true], JSON.stringify(out));
      }
      return larger;
    });
    assert.ok(only > 0, "pages of its rows alone");
    const counts = await ask("fcut", MOVE_COUNTS_OP, {});
    assert.deepEqual(fin.tables, counts.tables);
    const check = async (o: string, t: string) => sql(o, `INSERT INTO ${t} (${t}) VALUES ('integrity-check')`);
    for (const t of ["e", "own", "bare"]) await check("fcut-to", t);
    await same("fcut", "fcut-to", ["e", "own", "bare"].flatMap((t) => [`SELECT CAST(rowid AS TEXT) FROM ${t} WHERE ${t} MATCH 'word7 OR word8 OR word399' ORDER BY rowid`, `SELECT CAST(rowid AS TEXT), bm25(${t}) FROM ${t} WHERE ${t} MATCH 'word8' ORDER BY rowid`]));
    // An index with rows in it twice, as an older runtime takes them
    await sql("fcut-to", "INSERT INTO e (rowid, b) SELECT id, b FROM t WHERE id = 3");
    const seen = await ask("fcut-to", MOVE_IMPORT_OP, { phase: "finish", others: [], seq: null });
    assert.equal(seen.tables.e.index, "broken", JSON.stringify(seen));
    assert.equal(seen.tables.own.index, undefined);
  });
  await test("an index over all rows of its table: its integrity-check against that table (rank 1) after pages sent again", async () => {
    const ask = async (o: string, which: string, body: unknown) => (await call(o, "op", { op: which, body })) as any;
    await sql("full", "CREATE TABLE t (id INTEGER PRIMARY KEY, b TEXT)");
    await sql("full", "INSERT INTO t WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < 400) SELECT i, 'word' || i || ' ' || hex(zeroblob(100)) FROM c");
    await sql("full", "CREATE VIRTUAL TABLE e USING fts5(b, content = 't', content_rowid = 'id')");
    await sql("full", "INSERT INTO e (rowid, b) SELECT id, b FROM t");
    let { schema, cursor } = await ask("full", MOVE_EXPORT_OP, { cursor: null });
    await ask("full-to", MOVE_IMPORT_OP, { phase: "begin" });
    await ask("full-to", MOVE_IMPORT_OP, { phase: "tables", tables: schema.tables });
    while (cursor) {
      const page = await ask("full", MOVE_EXPORT_OP, { cursor, maxBytes: 20_000 });
      for (const again of [false, true]) assert.equal((await ask("full-to", MOVE_IMPORT_OP, { phase: "rows", rows: page.rows, again })).ok, true);
      cursor = page.cursor;
    }
    assert.deepEqual((await ask("full-to", MOVE_IMPORT_OP, { phase: "finish", others: schema.others, seq: schema.seq })).tables, (await ask("full", MOVE_COUNTS_OP, {})).tables);
    const rank1 = "INSERT INTO e (e, rank) VALUES ('integrity-check', 1)";
    await sql("full-to", rank1);
    // (The check sees one indexed twice)
    await sql("full-to", "INSERT INTO e (rowid, b) SELECT id, b FROM t WHERE id = 3");
    // ("Error: database disk image is malformed", no JSON)
    await assert.rejects(sql("full-to", rank1), /Error: dat/);
  });
  await test("a store of large values is checked without reading them (one request has at most 5 s of CPU): counts, finish and a first export each take under half of one read of its values", async () => {
    // KV's tables, as a store of 1.1 GB had them that ran out of CPU in its
    // finish: MB in rows under 2 MB. (OP_BIG_MB=1100,2200 for the full sizes)
    for (const mb of (process.env.OP_BIG_MB || "400").split(",").map(Number)) {
      const o = `big${mb}`;
      await sql(o, "CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB, metadata TEXT, expiration INTEGER, chunks INTEGER)");
      // (Every key expires: that number is stored after the value, so it is asked of its index)
      await sql(o, "CREATE INDEX kv_expiration ON kv (expiration) WHERE expiration IS NOT NULL");
      await sql(o, "CREATE TABLE kv_chunk (key TEXT, n INTEGER, data BLOB, PRIMARY KEY (key, n))");
      const [rows, pieces] = [Math.round(mb * 0.84), Math.round(mb * 0.82)];
      const some = (from: number, to: number) => `WITH RECURSIVE c (i) AS (VALUES (${from}) UNION ALL SELECT i + 1 FROM c WHERE i < ${to})`;
      for (let i = 1; i <= rows; i += 50) await sql(o, `INSERT INTO kv ${some(i, Math.min(rows, i + 49))} SELECT 'k' || i, randomblob(335500), NULL, 1799999999 + i, 0 FROM c`);
      for (let i = 1; i <= pieces; i += 50) await sql(o, `INSERT INTO kv_chunk ${some(i, Math.min(pieces, i + 49))} SELECT 'k' || i, 0, randomblob(878500) FROM c`);
      const fastest = async (fn: () => Promise<any>) => {
        let ms = Infinity, out: any;
        for (let i = 0; i < 5; i++) {
          const at = performance.now();
          out = await fn();
          ms = Math.min(ms, performance.now() - at);
        }
        return { ms, out };
      };
      const read = await fastest(() => sql(o, "SELECT (SELECT SUM(length(CAST(key AS BLOB)) + length(CAST(value AS BLOB)) + length(CAST(expiration AS BLOB)) + length(CAST(chunks AS BLOB))) FROM kv) AS a, (SELECT SUM(length(CAST(key AS BLOB)) + length(CAST(n AS BLOB)) + length(CAST(data AS BLOB))) FROM kv_chunk) AS b"));
      const ops = {
        counts: await fastest(() => call(o, "op", { op: MOVE_COUNTS_OP, body: {} })),
        finish: await fastest(() => op(o, { phase: "finish", others: [], seq: [] })),
        export: await fastest(() => call(o, "op", { op: MOVE_EXPORT_OP, body: { cursor: null } }))
      };
      console.log(`     ${mb} MB: one read ${read.ms.toFixed(0)} ms, ${Object.entries(ops).map(([k, x]) => `${k} ${x.ms.toFixed(0)} ms`).join(", ")}`);
      // The same sizes as from reading them
      const { a, b } = read.out.rows[0];
      for (const k of ["counts", "finish"] as const) {
        const t = ops[k].out.tables;
        assert.deepEqual([t.kv.rows, t.kv.bytes, t.kv_chunk.rows, t.kv_chunk.bytes], [rows, a + 16 * rows, pieces, b + 16 * pieces], k);
      }
      for (const [k, x] of Object.entries(ops)) assert.ok(x.ms < read.ms / 2, `${k} of ${mb} MB: ${x.ms.toFixed(1)} ms, one read of its values ${read.ms.toFixed(1)} ms`);
    }
  });

  await test("the size of any value without reading it is what reading it gives: numbers, text with NUL and outside UTF-8, blobs, NULL, in every kind of column", async () => {
    const types = ["", "INTEGER", "REAL", "TEXT", "BLOB", "NUMERIC"];
    const values = ["NULL", "0", "-1", "9007199254740993", "-9223372036854775808", "1.0", "0.1", "1e300", "-1.5e-9", "9e999", "1.0e15", "12345678901234567890", "''", "'a'", "'é😀'", "'12'", "'1.50'", "'a' || char(0) || 'b'", "CAST(x'ff00fe' AS TEXT)", "x''", "x'0001ff'", "zeroblob(100000)", "hex(zeroblob(100000))", "CAST(randomblob(70000) AS TEXT)"];
    // Once more with an index on each: a partial one, a whole one, one of two columns
    const indexes = types.map((_, i) => `CREATE INDEX i${i} ON o (c${i}${i % 3 === 2 ? ", id" : ""})${i % 3 === 0 ? ` WHERE c${i} IS NOT NULL` : i === 4 ? " WHERE id > 3" : ""}`);
    for (const [t, wr, idx] of [["odd", false, []], ["odd_wr", true, []], ["odd_i", false, indexes], ["odd_wr_i", true, indexes]] as [string, boolean, string[]][]) {
      await sql(t, `CREATE TABLE o (id INT NOT NULL${types.map((x, i) => `, c${i} ${x}`).join("")}${wr ? ", PRIMARY KEY (id)) WITHOUT ROWID" : ")"}`);
      for (const x of idx) await sql(t, x);
      for (const [i, v] of values.entries()) await sql(t, `INSERT INTO o VALUES (${i}${types.map(() => ", " + v).join("")})`);
      const cols = ["id", ...types.map((_, i) => `c${i}`)];
      for (const c of cols) assert.deepEqual((await sql(t, `SELECT id, typeof(${c}) AS t FROM o WHERE octet_length(${c}) IS NOT length(CAST(${c} AS BLOB))`)).rows, [], `${t}.${c}`);
      // As r45 counts them: each value read
      const big = (c: string) => `CASE WHEN ${c} NOT BETWEEN -9007199254740991 AND 9007199254740991 AND typeof(${c}) = 'integer' THEN (${c} % 1000003) * (${c} % 1000003) % 1000003 ELSE 0 END`;
      const read = (await sql(t, `SELECT COUNT(*) AS rows, SUM(${cols.filter((c) => !["c2", "c3"].includes(c)).map(big).join(" + ")}) AS ints, SUM(16 + ${cols.map((c) => `COALESCE(length(CAST(${c} AS BLOB)), 0)`).join(" + ")}) AS bytes FROM o NOT INDEXED`)).rows[0];
      assert.ok(read.ints > 0);
      assert.deepEqual((await call(t, "op", { op: MOVE_COUNTS_OP, body: {} })).tables.o, read, t);
    }
  });
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
