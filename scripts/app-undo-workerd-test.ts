// The undo of app scripts by row (src/capabilities/hosting/app-undo.ts) in
// workerd itself: the wrapper as deployed in a Worker Loader sandbox, started
// as a facet with its own SQLite, as AppHost does. Each case compares every
// table (values with their types, rowids, the schema, sqlite_sequence) before
// the script and after its undo: by kind of table and statement, on random
// schemas and scripts, with changes by visitors in between (against the rule
// of app-undo.ts worked out apart, below), with a run that fails or is
// stopped, with the runtime before this one (r34), and on generated
// databases of 120 and 500 tables, with the time and rows written.
// OP_UNDO_RUNS=500: more random runs. OP_UNDO_SEED=7: one of them.
// Run: npm run check:app-undo (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { OP_HEADER, RESTORE_OP, SCRIPT_OP, WRAPPER_MODULE, wrapperSource } from "../src/capabilities/hosting/app-runtime";
import { FROZEN } from "../src/capabilities/hosting/runtimes/index";
import { BACKUP_LIMITS, splitSql, undoneText } from "../src/capabilities/hosting/app-scripts";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 40).join("\n  "));
  }
}

// The app: runs steps on its database (as its requests would, through the
// guarded exec), and reads all of it
const APP = `import { DurableObject } from "cloudflare:workers";
const q = (n) => '"' + n.replace(/"/g, '""') + '"';
const arg = (v) => (v && v.$b ? new Uint8Array(v.$b).buffer : v);
export class App extends DurableObject {
  async fetch(request) {
    const sql = this.ctx.storage.sql;
    const { steps, read, quick, count, next, kv } = await request.json();
    if (kv) await this.ctx.storage.put("a", 1);
    const out = { results: [] };
    if (next) globalThis.__next = next; // for STEPS, in the same sandbox
    // Rows as Cloudflare bills them, of every statement since the last count
    if (count) {
      const all = globalThis.__cursors || [];
      globalThis.__cursors = [];
      return Response.json({ read: all.reduce((n, c) => n + c.rowsRead, 0), written: all.reduce((n, c) => n + c.rowsWritten, 0) });
    }
    for (const s of steps || []) {
      const [text, ...b] = Array.isArray(s) ? s : [s];
      try { out.results.push({ rows: sql.exec(text, ...b.map(arg)).toArray().map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof ArrayBuffer ? "blob" : v]))) }); }
      catch (e) { out.results.push({ error: e.message }); }
    }
    out.size = sql.databaseSize;
    if (read) {
      const own = "name NOT LIKE '\\\\_openpolsia\\\\_%' ESCAPE '\\\\' AND tbl_name NOT LIKE '\\\\_openpolsia\\\\_%' ESCAPE '\\\\' AND name NOT LIKE '\\\\_cf\\\\_%' ESCAPE '\\\\' AND name NOT LIKE 'sqlite\\\\_%' ESCAPE '\\\\'";
      out.schema = sql.exec("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND " + own + " ORDER BY type, name").toArray().map((o) => o.type + " " + o.name + ": " + o.sql);
      out.own = sql.exec("SELECT name, type FROM sqlite_master WHERE name LIKE '\\\\_openpolsia\\\\_%' ESCAPE '\\\\' AND name != '_openpolsia_served' ORDER BY name").toArray().map((o) => o.type + " " + o.name);
      const hasSeq = sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").toArray().length;
      out.seq = hasSeq ? sql.exec("SELECT name, seq FROM sqlite_sequence ORDER BY name").toArray().map((s) => s.name + "=" + s.seq) : [];
      out.settings = [sql.exec("PRAGMA foreign_keys").one().foreign_keys, sql.exec("PRAGMA recursive_triggers").one().recursive_triggers];
      out.broken = sql.exec("PRAGMA foreign_key_check").toArray().length;
      out.tables = {};
      for (const t of sql.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND " + own + " ORDER BY name").toArray()) {
        if (/^CREATE VIRTUAL/i.test(t.sql)) continue;
        const info = sql.exec("PRAGMA table_xinfo(" + q(t.name) + ")").toArray();
        const wr = sql.exec("SELECT wr FROM pragma_table_list(?)", t.name).one().wr;
        const cols = info.map((c) => c.name);
        const rid = wr ? null : ["rowid", "_rowid_", "oid"].find((r) => !cols.some((c) => c.toLowerCase() === r));
        const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => cols.indexOf(c.name));
        const enc = (c) => "CASE typeof(" + c + ") WHEN 'text' THEN 't' || hex(" + c + ") WHEN 'blob' THEN 'b' || hex(" + c + ") WHEN 'null' THEN 'null' ELSE typeof(" + c + ") || quote(" + c + ") END";
        const rows = {};
        let n = 0, h = 5381;
        const cells = new Map(cols.map((c) => [c, []]));
        // (100 columns are the most a SELECT may have)
        const keys = rid ? sql.exec("SELECT CAST(" + rid + " AS TEXT) AS k FROM " + q(t.name) + " ORDER BY " + rid).toArray().map((r) => r.k) : null;
        const all = [...sql.exec("SELECT " + cols.map((c, i) => enc(q(c)) + " AS c" + i).join(", ") + " FROM " + q(t.name) + (rid ? " ORDER BY " + rid : " ORDER BY " + pk.map((i) => q(cols[i]) + " COLLATE BINARY").join(", "))).raw()];
        all.forEach((r, i) => {
          const key = keys ? keys[i] : pk.map((p) => r[p]).join(",");
          n++;
          if (quick) { const s = key + "|" + r.join("|"); for (let j = 0; j < s.length; j++) h = ((h * 33) ^ s.charCodeAt(j)) >>> 0; }
          else rows[key] = r;
        });
        const nn = (i) => info.some((c) => c.cid === i.cid && c.notnull);
        const keyed = !!rid && (info.some((c) => c.pk) || sql.exec("PRAGMA index_list(" + q(t.name) + ")").toArray().some((i) => i.unique && !i.partial && sql.exec("PRAGMA index_xinfo(" + q(i.name) + ")").toArray().filter((c) => c.key).every(nn)));
        out.tables[t.name] = quick ? { cols, n, h } : { cols, keyed, implicit: !!rid && !(pk.length === 1 && /^integer$/i.test(info[pk[0]].type)), rows };
      }
    }
    return Response.json(out);
  }
}
export default { fetch() { return new Response("app"); } };`;

// The platform's side: one facet per database, restarted from another
// sandbox for a JS script or another runtime (as AppHost does)
const HOST = `import { DurableObject } from "cloudflare:workers";
export class Host extends DurableObject {
  async fetch(request) {
    const { id, code, headers, body, abortAfter } = await request.json();
    if (this.id !== id) { if (this.id) this.ctx.facets.abort("obj", new Error("another sandbox")); this.id = id; }
    const facet = this.ctx.facets.get("obj", () => ({ class: this.env.LOADER.get(id, () => code).getDurableObjectClass("App") }));
    const t0 = Date.now();
    const call = facet.fetch(new Request("https://app/", { method: "POST", headers, body }));
    if (abortAfter) {
      await Promise.race([call.catch(() => {}), new Promise((r) => setTimeout(r, abortAfter))]);
      this.ctx.facets.abort("obj", new Error("stopped"));
      this.id = null;
      call.catch(() => {});
      return Response.json({ stopped: true });
    }
    // (A deferred foreign key broken at the commit resets the object)
    let res;
    try { res = await call; } catch (e) { this.ctx.facets.abort("obj", e); this.id = null; return Response.json({ ok: false, error: e.message, results: [] }); }
    const usage = res.headers.get("x-openpolsia-usage");
    return new Response(await res.text(), { headers: { ms: String(Date.now() - t0), usage: usage || "" } });
  }
}
export default { fetch(request, env) { return env.HOST.get(env.HOST.idFromName(new URL(request.url).pathname)).fetch(request); } };`;
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        manifest: { mainModule: "host.js", modules: { "host.js": { type: "esm", contents: HOST } } },
        env: { HOST: { type: "durable-object", worker: "w", exportName: "Host" }, LOADER: { type: "worker-loader" } },
        exports: { Host: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);

let nth = 0;
const MAXED = { rows: { maxRows: BACKUP_LIMITS.rows.maxRows, maxBytes: BACKUP_LIMITS.rows.maxBytes }, maxBytes: BACKUP_LIMITS.maxBytes };
type Read = { results: any[]; schema: string[]; own: string[]; seq: string[]; settings: number[]; broken: number; tables: Record<string, any> };
/** An app's database */
class Db {
  name = "db" + ++nth;
  runtime = "now";
  clock = Date.now();
  limits: any = MAXED;
  last = { ms: 0 };
  counting = false;
  async call(headers: Record<string, string>, body: unknown, js?: string, abortAfter?: number): Promise<any> {
    const options = { soft: 9e9, hard: 1e10, classes: ["App"], appClass: true, entry: "index.js", ...(js ? { scriptPath: "scripts/s.js" } : {}) };
    let wrapper = this.runtime === "now" ? wrapperSource(options) : FROZEN[this.runtime].wrapperSource(options);
    if (this.counting) {
      const exec = "return ((own && own.exec) || __orig.exec || sql.exec).call(sql, q, ...b);";
      assert.ok(wrapper.includes(exec));
      wrapper = wrapper.replace(exec, exec.replace("return ", "const cur = ").concat(" (globalThis.__cursors ||= []).push(cur); return cur;"));
    }
    const modules: Record<string, unknown> = { [WRAPPER_MODULE]: { js: wrapper }, "index.js": { js: APP }, ...(js ? { "scripts/s.js": { js } } : {}) };
    // (Databases share sandboxes, as objects of one app do)
    const id = `${this.runtime}:${this.counting}:${js || ""}`;
    const code = { compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules, env: {} };
    const res = await mf.dispatchFetch("http://w/" + this.name, { method: "POST", body: JSON.stringify({ id, code, headers, body: JSON.stringify(body), abortAfter }) });
    const text = await res.text();
    this.last = { ms: Number(res.headers.get("ms")) };
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`not JSON (${res.status}): ${text.slice(0, 600)}`);
    }
  }
  /** As visitors do it; throws on an error unless `soft` */
  async app(steps: unknown[], soft = false) {
    const out = await this.call({}, { steps });
    if (!soft) for (const [i, r] of out.results.entries()) if (r.error) throw new Error(`${JSON.stringify(steps[i]).slice(0, 300)}: ${r.error}`);
    return out.results.map((r: any) => r.rows ?? r);
  }
  read(quick = false): Promise<Read> {
    return this.call({}, { read: true, quick });
  }
  /** A production run: the statements of a SQL script, or a JS script */
  async run(script: string | { js: string }, o: { backup?: boolean; abortAfter?: number } = {}): Promise<any> {
    const backup = o.backup === false ? null : { id: "p" + ++nth, ...this.limits, dbLimit: 9e9, keep: BACKUP_LIMITS.keep, maxAgeMs: 7 * 86400_000, now: (this.clock += 1000) };
    const js = typeof script === "string" ? undefined : script.js;
    return this.call({ [OP_HEADER]: SCRIPT_OP }, { kind: js ? "js" : "sql", statements: js ? [] : splitSql(script as string), backup }, js, o.abortAfter);
  }
  restore(run: { backup: { id: string } }): Promise<any> {
    return this.call({ [OP_HEADER]: RESTORE_OP }, { backup: run.backup.id });
  }
}
async function db(...setup: unknown[]): Promise<Db> {
  const d = new Db();
  await d.app(setup);
  return d;
}
/** Its rows; by their rowid only when they have no key of their own */
const content = (x: Read) => Object.fromEntries(Object.entries(x.tables).map(([name, t]) => [name, { cols: t.cols, rows: t.keyed && t.implicit ? Object.values(t.rows).map(String).sort() : t.rows }]));
const same = (a: Read, b: Read, why = "") => {
  assert.deepEqual(b.schema, a.schema, why + " schema");
  assert.deepEqual(content(b), content(a), why + " rows");
  // AUTOINCREMENT doesn't go back
  const at = (x: Read) => new Map(x.seq.map((l) => l.split("=") as [string, string]));
  for (const [name, n] of at(a)) assert.ok(Number(at(b).get(name) ?? 0) >= Number(n) || !a.tables[name], why + " sqlite_sequence");
  assert.deepEqual(b.settings, [1, 0], why + " foreign keys on, recursive triggers off");
  // (Some may be broken before: INSERT OR FAIL doesn't check the rows it keeps)
  assert.equal(b.broken, a.broken, why + " foreign keys hold");
};
/** Refused for rule 1: says why, and changed nothing */
async function refused(d: Db, run: any, why: RegExp) {
  const was = await d.read();
  const undo = await d.restore(run);
  assert.match(String(undo.error), /^(Error: )?CANT_UNDO: /, JSON.stringify(undo));
  assert.match(undo.error, why);
  same(was, await d.read(), "refused");
}
/** Run, see that it did something and was recorded as `kind`, undo: all as before */
async function roundTrip(d: Db, script: string | { js: string }, kind: "rows" | "full" = "rows") {
  const before = await d.read();
  const run = await d.run(script);
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.backup.kind, kind, JSON.stringify(run.backup));
  const after = await d.read();
  assert.ok(!after.own.some((o) => o.startsWith("trigger _openpolsia_undo")), "no triggers left: " + after.own);
  assert.notDeepEqual([after.tables, after.schema], [before.tables, before.schema], "the script did something");
  const undo = await d.restore(run);
  assert.equal(undo.ok, true, JSON.stringify(undo));
  const now = await d.read();
  same(before, now, JSON.stringify(script).slice(0, 200));
  if (kind === "rows") assert.equal(undo.restored.left, 0, JSON.stringify(undo.restored));
  return { before, run, after, undo: undo.restored };
}

const PEOPLE = [
  "CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, plan TEXT DEFAULT 'free')",
  "INSERT INTO people (email, name) VALUES ('a@x.io', 'Ann'), ('b@x.io', 'Bob'), ('c@x.io', 'Cas')"
];

await test("UPDATE, INSERT and DELETE by a SQL script: undone by row; the rows changed are the script's own", async () => {
  const d = await db(...PEOPLE);
  const { run, undo } = await roundTrip(d, "UPDATE people SET plan = 'pro' WHERE id < 3; DELETE FROM people WHERE id = 3; INSERT INTO people (email) VALUES ('d@x.io'); UPDATE people SET name = name; SELECT COUNT(*) AS n FROM people");
  assert.equal(run.rowsChanged, 7);
  assert.deepEqual(run.rows, [{ n: 3 }]);
  assert.equal(run.backup.rows, 4, "rows that ended as they were aren't kept");
  assert.equal(undo.back, 4);
  // A table emptied, and its counter with it (which was past its last row)
  await d.app(["DELETE FROM people WHERE id = 3"]);
  await roundTrip(d, "DELETE FROM people; DELETE FROM sqlite_sequence WHERE name = 'people'; INSERT INTO people (email) VALUES ('new@x.io')");
  await roundTrip(d, "DELETE FROM people; DELETE FROM sqlite_sequence WHERE name = 'people'");
});

await test("the kinds of values and tables: big integers, reals, blobs, NUL in text, generated and odd column names, no primary key, WITHOUT ROWID, 96 columns", async () => {
  const wide = Array.from({ length: 96 }, (_, i) => "col_" + i);
  const d = await db(
    'CREATE TABLE "odd ""t" ("a b" TEXT, "select" ANY, [c]]x] BLOB)'.replace("[c]]x]", '"c]x"'),
    ['INSERT INTO "odd ""t" VALUES (?, 9007199254740993, ?), (?, 1.0, NULL), (?, 1, x\'00ff\')', "a\u0000b", { $b: [0, 255, 1] }, "same", "same"],
    'INSERT INTO "odd ""t" VALUES (\'same\', 1, x\'00ff\')',
    "CREATE TABLE gen (id INTEGER PRIMARY KEY, net REAL, gross GENERATED ALWAYS AS (net * 2) STORED, label TEXT AS ('p' || id) VIRTUAL, UNIQUE (gross))",
    "INSERT INTO gen (id, net) VALUES (1, 1.1), (2, 3), (-9223372036854775808, 0.7)",
    "CREATE TABLE kv (ns TEXT COLLATE NOCASE, k, v, PRIMARY KEY (ns, k)) WITHOUT ROWID",
    "INSERT INTO kv VALUES ('A', 1, 'x'), ('a', '1', 'y'), ('b', 1.5, 'z'), ('b', x'01', 'w')",
    "CREATE TABLE d (id INTEGER PRIMARY KEY DESC, v)",
    "INSERT INTO d VALUES (5, 'five'), (3, 'three')",
    "CREATE TABLE rowids (rowid TEXT, oid TEXT)",
    "INSERT INTO rowids VALUES ('r1', 'o1'), ('r2', 'o2')",
    `CREATE TABLE wide (${wide.join(", ")})`,
    `INSERT INTO wide VALUES (${wide.map((_, i) => i).join(", ")})`
  );
  await roundTrip(d, `UPDATE "odd ""t" SET "a b" = "a b" || '!', "c]x" = NULL; DELETE FROM "odd ""t" WHERE _rowid_ = 2; UPDATE "odd ""t" SET "select" = 9007199254740992 WHERE _rowid_ = 1`);
  await roundTrip(d, "UPDATE gen SET net = net + 1; DELETE FROM gen WHERE id < 0; INSERT INTO gen (id, net) VALUES (9223372036854775807, 50)");
  await roundTrip(d, "UPDATE kv SET ns = 'a' WHERE ns = 'b' AND typeof(k) = 'real'; UPDATE kv SET ns = lower(ns), v = v || '1'; DELETE FROM kv WHERE typeof(k) = 'blob'; INSERT INTO kv VALUES ('b', x'01', 'again')");
  await roundTrip(d, "UPDATE d SET id = id + 1; DELETE FROM d WHERE v = 'three'");
  await roundTrip(d, "DELETE FROM rowids WHERE rowid = 'r1'; UPDATE rowids SET oid = 'x'");
  await roundTrip(d, "UPDATE wide SET col_0 = 'x', col_95 = 'y'; INSERT INTO wide (col_95) VALUES (1)");
});

await test("keys: changed, swapped, shifted, with REPLACE, upserts, OR IGNORE, and a row that refers to itself", async () => {
  const d = await db(
    ...PEOPLE,
    "CREATE TABLE tree (id INTEGER PRIMARY KEY, up REFERENCES tree (id) ON UPDATE CASCADE ON DELETE CASCADE, name TEXT UNIQUE ON CONFLICT REPLACE)",
    "INSERT INTO tree VALUES (1, 1, 'root'), (2, 1, 'a'), (3, 2, 'b'), (4, 3, 'c')"
  );
  await roundTrip(d, "UPDATE people SET id = id + 10");
  await roundTrip(d, "UPDATE people SET email = 't' WHERE id = 1; UPDATE people SET email = 'a@x.io' WHERE id = 2; UPDATE people SET email = 'b@x.io' WHERE id = 1");
  await roundTrip(d, "INSERT OR REPLACE INTO people (email, name) VALUES ('a@x.io', 'New'); REPLACE INTO people (id, email) VALUES (2, 'c@x.io')");
  await roundTrip(d, "UPDATE OR REPLACE people SET email = 'a@x.io' WHERE id = 3; UPDATE OR IGNORE people SET email = 'a@x.io', name = 'no'");
  await roundTrip(d, "INSERT INTO people (email, name) VALUES ('a@x.io', 'Up'), ('z@x.io', 'In') ON CONFLICT (email) DO UPDATE SET name = excluded.name; INSERT OR IGNORE INTO people (email) VALUES ('b@x.io')");
  await roundTrip(d, "UPDATE tree SET id = 50 WHERE id = 1");
  await roundTrip(d, "DELETE FROM tree WHERE id = 2");
  await roundTrip(d, "INSERT INTO tree VALUES (9, NULL, 'b')");
});

await test("OR REPLACE that puts the default in a key's NULL, WITHOUT ROWID: the row's new key is recorded, by row and for a full copy halfway", async () => {
  const d = await db("CREATE TABLE w (a INTEGER NOT NULL DEFAULT 1, b TEXT, v, PRIMARY KEY (a, b)) WITHOUT ROWID", "INSERT INTO w VALUES (2, 'x', 'two'), (3, 'y', 'three'), (1, 'y', 'in the way')", "CREATE TABLE z (a)");
  const script = "UPDATE OR REPLACE w SET a = NULL, v = 'changed'";
  await roundTrip(d, script);
  await roundTrip(d, script + "; DROP TABLE z", "full");
});

await test("foreign keys with cascades and SET NULL; the app's own triggers, also one that changes the row again", async () => {
  const d = await db(
    "CREATE TABLE org (id INTEGER PRIMARY KEY, name TEXT, n INTEGER DEFAULT 0)",
    "CREATE TABLE member (id INTEGER PRIMARY KEY, org REFERENCES org (id) ON DELETE CASCADE, boss REFERENCES member (id) ON DELETE SET NULL, name TEXT, at TEXT)",
    "CREATE TABLE log (what TEXT)",
    "INSERT INTO org (id, name) VALUES (1, 'x'), (2, 'y')",
    "INSERT INTO member VALUES (1, 1, NULL, 'a', ''), (2, 1, 1, 'b', ''), (3, 2, 1, 'c', '')"
  );
  await roundTrip(d, "DELETE FROM org WHERE id = 1");
  await d.app([
    "CREATE TRIGGER added AFTER INSERT ON member BEGIN UPDATE member SET at = 'now' WHERE id = new.id; UPDATE org SET n = n + 1 WHERE id = new.org; INSERT INTO log VALUES ('in ' || new.id); END",
    "CREATE TRIGGER changed AFTER UPDATE ON member WHEN new.at = old.at BEGIN UPDATE member SET at = 'changed' WHERE id = new.id; END",
    "CREATE TRIGGER gone BEFORE DELETE ON member BEGIN INSERT INTO log VALUES ('out ' || old.id); END",
    "CREATE VIEW staff AS SELECT id, name FROM member",
    "CREATE TRIGGER staff_in INSTEAD OF INSERT ON staff BEGIN INSERT INTO member (id, name) VALUES (new.id, new.name); END"
  ]);
  const r = await roundTrip(d, "INSERT INTO member (id, org, name) VALUES (10, 2, 'new'); UPDATE member SET name = 'z' WHERE id = 2; DELETE FROM org WHERE id = 1; INSERT INTO staff VALUES (11, 'by view')");
  assert.ok(r.after.tables.log.rows["2"], "the app's triggers ran");
  // REPLACE deletes rows without its triggers: a full copy instead
  const before = await d.read();
  const run = await d.run("INSERT OR REPLACE INTO member (id, name) VALUES (1, 'r')");
  assert.equal(run.backup.kind, "full");
  assert.equal((await d.restore(run)).ok, true);
  same(before, await d.read());
});

await test("the schema: a table, index, view or column added is undone by row; another change takes a full copy, also halfway, of the tables before the script", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE notes (body TEXT)", "INSERT INTO notes VALUES ('one'), ('two'), ('three')");
  const r = await roundTrip(
    d,
    "ALTER TABLE people ADD COLUMN score INTEGER DEFAULT 5; UPDATE people SET score = id; CREATE INDEX by_score ON people (score); CREATE TABLE extra (id INTEGER PRIMARY KEY, p REFERENCES people (id)); INSERT INTO extra SELECT id, id FROM people; CREATE VIEW v AS SELECT * FROM extra; DELETE FROM people WHERE id = 9; CREATE TABLE IF NOT EXISTS notes (x)"
  );
  assert.deepEqual([r.run.backup.made, r.run.backup.columns], [["extra"], ["people.score"]]);
  assert.deepEqual([r.undo.removed, r.undo.columns], [[{ name: "extra", rows: 3 }], ["people.score"]]);
  for (const ddl of ["ALTER TABLE people DROP COLUMN plan", "ALTER TABLE people RENAME TO folk", "ALTER TABLE people RENAME COLUMN name TO n", "DROP TABLE people", "CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END", "/* x */ DROP TABLE notes; CREATE TABLE notes (other)"]) {
    const x = await roundTrip(d, `UPDATE people SET id = id + 5, name = 'changed'; DELETE FROM people WHERE id = 6; INSERT INTO people (email) VALUES ('n@x.io'); CREATE TABLE more (a); ${ddl}; INSERT INTO more VALUES (1)`, "full");
    assert.equal(x.run.rowsChanged, 6, ddl);
    assert.deepEqual(x.after.own.filter((o) => o.includes(x.run.backup.id)).length, 2, "two copies, no log: " + x.after.own);
  }
});

await test("a JS script: awaits, errors it catches, a cursor left open, several statements in one exec, a schema change after them", async () => {
  const d = await db(...PEOPLE);
  const r = await roundTrip(d, {
    js: `export default async function (db) {
      const open = db.exec("SELECT * FROM people"); open.next();
      db.exec("UPDATE people SET plan = ? WHERE id = ?", "pro", 1);
      await new Promise((r) => setTimeout(r, 20));
      try { db.exec("INSERT INTO people (email) VALUES ('a@x.io')"); } catch (e) {}
      db.exec("INSERT INTO people (email) VALUES ('m@x.io'); UPDATE people SET name = 'several' WHERE id = 2");
      await null;
      globalThis.keep = open;
      return db.exec("DELETE FROM people WHERE id = 3 RETURNING email").one().email;
    }`
  });
  assert.equal(r.run.value, "c@x.io");
  assert.equal(r.run.rowsChanged, 4);
  await roundTrip(d, { js: `export default async (db) => { const open = db.exec("SELECT * FROM people"); open.next(); db.exec("UPDATE people SET plan = 'x'"); await null; db.exec("ALTER TABLE people DROP COLUMN plan"); globalThis.keep = open; }` }, "full");
  // What such a run could only empty is dropped before the next
  await d.run("UPDATE people SET name = 'q'");
  const own = (await d.read()).own;
  assert.equal(own.filter((o) => /^table .*_(0|log|after)$/.test(o)).length, 3, "a full copy and a log with its after: " + own);
});

await test("a run that fails or is stopped leaves nothing: no triggers, no log, the settings as they were", async () => {
  const d = await db(...PEOPLE);
  const before = await d.read();
  const bad = await d.run("UPDATE people SET name = 'x'; ALTER TABLE people ADD COLUMN z; INSERT INTO people (email) VALUES ('a@x.io')");
  assert.equal(bad.ok, false);
  assert.match(bad.error, /UNIQUE/);
  let now = await d.read();
  same(before, now);
  assert.deepEqual(now.own, []);
  const threw = await d.run({ js: `export default async (db) => { db.exec("DELETE FROM people"); await null; throw new Error("stop"); }` });
  assert.match(threw.error, /stop/);
  same(before, (now = await d.read()));
  assert.deepEqual(now.own, []);
  await d.run({ js: `export default async (db) => { db.exec("DELETE FROM people"); await new Promise((r) => setTimeout(r, 5000)); }` }, { abortAfter: 300 });
  same(before, (now = await d.read()));
  assert.deepEqual(now.own, []);
  // On preview (no restore point) nothing is recorded
  assert.equal((await d.run("UPDATE people SET name = 'x'", { backup: false })).backup, undefined);
  assert.deepEqual((await d.read()).own, []);
});

await test("a script can't touch the log or a restore point, also when it catches the error", async () => {
  const d = await db(...PEOPLE);
  const before = await d.read();
  for (const s of [
    { js: `export default async (db) => { db.exec("UPDATE people SET name = 'x'"); for (const t of db.exec("SELECT name FROM sqlite_master WHERE name LIKE '_openpolsia_backup_%' AND type = 'table'").toArray()) try { db.exec('DELETE FROM "' + t.name + '"'); } catch (e) {} }` },
    { js: `export default async (db) => { for (const t of db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger'").toArray()) try { db.exec('DROP TRIGGER "' + t.name + '"'); } catch (e) {} db.exec("UPDATE people SET name = 'x'"); }` }
  ]) {
    const out = await d.run(s);
    assert.match(String(out.error), /changed or removed restore points/);
    same(before, await d.read());
  }
});

await test("limits: too many rows or bytes take a full copy of a small database, and NO_BACKUP on a big one, with nothing run", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE n (i INTEGER PRIMARY KEY, v TEXT)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500) INSERT INTO n SELECT i, 'v' || i FROM c");
  d.limits = { rows: { maxRows: 100, maxBytes: 5000 }, maxBytes: 1e6 };
  const r = await roundTrip(d, "UPDATE people SET name = 'first'; UPDATE n SET v = 'x'; DELETE FROM n WHERE i > 400", "full");
  assert.equal(r.run.rowsChanged, 603);
  await roundTrip(d, "UPDATE people SET name = printf('%.*c', 9000, 'x')", "full");
  await roundTrip(d, { js: `export default async (db) => { for (let i = 1; i <= 150; i++) db.exec("UPDATE n SET v = 'y' WHERE i = ?", i); }` }, "full");
  d.limits = { ...d.limits, maxBytes: 1000 };
  const before = await d.read();
  const many = await d.run("UPDATE n SET v = 'x'");
  assert.match(many.error, /NO_BACKUP: it changes more than 100 rows, so its undo needs a full copy of the data: the data is about/);
  assert.match((await d.run({ js: `export default async (db) => { try { db.exec("UPDATE n SET v = 'x'"); } catch (e) {} db.exec("SELECT 1"); }` })).error, /NO_BACKUP/, "caught by the script, not forgotten");
  assert.match((await d.run({ js: `export default async (db) => { db.exec("SELECT 1; UPDATE n SET v = 'x'"); }` })).error, /NO_BACKUP: it changes more than 100 rows. Give each statement/);
  assert.match((await d.run("ALTER TABLE n DROP COLUMN v")).error, /NO_BACKUP: it changes the schema \(ALTER TABLE\)/);
  same(before, await d.read());
  assert.equal((await d.run("UPDATE n SET v = 'x' WHERE i = 5")).backup.kind, "rows", "a small one still runs");
});

await test("a table over 96 columns and full-text search: undone by row while the script leaves them alone", async () => {
  const cols = Array.from({ length: 99 }, (_, i) => "c" + i);
  const d = await db(...PEOPLE, `CREATE TABLE wide (${cols.join(", ")})`, "INSERT INTO wide (c98) VALUES (1)");
  await roundTrip(d, "UPDATE people SET name = 'x'");
  await roundTrip(d, "UPDATE people SET name = 'x'; UPDATE wide SET c98 = 2", "full");
  await d.app(["CREATE VIRTUAL TABLE docs_fts USING fts5 (body)", "INSERT INTO docs_fts VALUES ('hello')"]);
  await roundTrip(d, "UPDATE people SET name = 'x'");
  assert.match((await d.run("UPDATE people SET name = 'x'; INSERT INTO docs_fts VALUES ('more')")).error, /NO_BACKUP: it writes to a virtual table/);
  await d.app(["CREATE TRIGGER idx AFTER INSERT ON people BEGIN INSERT INTO docs_fts VALUES (new.name); END"]);
  assert.match((await d.run("UPDATE people SET name = 'x'")).error, /NO_BACKUP: its triggers write to a virtual table/);
});

await test("a script that adds a column past 96 takes a full copy", async () => {
  const d = await db(`CREATE TABLE wide (${Array.from({ length: 96 }, (_, i) => "c" + i).join(", ")})`, "INSERT INTO wide (c0) VALUES (1), (2)");
  await roundTrip(d, "UPDATE wide SET c1 = 'x'");
  const { run } = await roundTrip(d, "UPDATE wide SET c1 = 'x' WHERE c0 = 1; ALTER TABLE wide ADD COLUMN late", "full");
  assert.equal(run.backup.tables, 1);
});

await test("a key whose index has another collation than its column: the undo uses that index", async () => {
  const d = await db("CREATE TABLE u (email TEXT COLLATE NOCASE NOT NULL, plan)", "CREATE UNIQUE INDEX u_email ON u (email COLLATE BINARY)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 8000) INSERT INTO u SELECT 'user' || i || '@x.io', 'free' FROM c");
  const { undo } = await roundTrip(d, "UPDATE u SET plan = 'pro'");
  assert.equal(undo.back, 8000);
  console.log(`     8,000 rows undone in ${d.last.ms} ms with the read`);
  d.counting = true;
  const run = await d.run("UPDATE u SET plan = 'pro'");
  await d.call({}, { count: true });
  await d.restore(run);
  const cost = await d.call({}, { count: true });
  assert.ok(cost.read < 60 * 8000, JSON.stringify(cost));
});

// ---------- Changes after the script ----------

await test("after the script: what visitors saved stays; a column changed again keeps the newer value, the row's others go back", async () => {
  const d = await db(...PEOPLE, "INSERT INTO people (email) VALUES ('d@x.io'), ('e@x.io')");
  const run = await d.run("UPDATE people SET plan = 'pro', name = 'X'; DELETE FROM people WHERE id = 4; INSERT INTO people (email) VALUES ('bot1'), ('bot2')");
  await d.app([
    "INSERT INTO people (email, name) VALUES ('late@x.io', 'Late')",
    "UPDATE people SET email = 'ann@new.io' WHERE id = 1", // a column the script left alone
    "UPDATE people SET name = 'Bobby' WHERE id = 2", // one it changed
    "DELETE FROM people WHERE id = 3",
    "UPDATE people SET name = 'A real person' WHERE email = 'bot2'"
  ]);
  const undo = (await d.restore(run)).restored;
  const rows = await d.app(["SELECT id, email, name, plan FROM people ORDER BY id"]);
  assert.deepEqual(rows[0].map((r: any) => Object.values(r).join(" ")), [
    "1 ann@new.io Ann free",
    "2 b@x.io Bobby free",
    "4 d@x.io  free",
    "5 e@x.io  free",
    "6 bot1  free", // (rule 2)
    "7 bot2 A real person free",
    "8 late@x.io Late free"
  ].map((s) => s));
  assert.deepEqual([undo.back, undo.left, undo.kept, undo.partial], [3, 3, 1, true], JSON.stringify(undo));
  assert.deepEqual(undo.tables[0].ids, ["2", "3", "7"]);
  // Again (the platform lost the answer): nothing more changes
  const once = await d.read();
  assert.equal((await d.restore(run)).ok, true);
  same(once, await d.read());
});

await test("a deleted row that can't come back: refused, with which and why", async () => {
  const start = () => db(
    ...PEOPLE,
    "CREATE TABLE product (id INTEGER PRIMARY KEY, name TEXT)",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, product REFERENCES product (id) ON DELETE CASCADE, n INTEGER)",
    "INSERT INTO product VALUES (1, 'cup'), (2, 'hat')",
    "INSERT INTO orders VALUES (1, 1, 1), (2, 2, 1)"
  );
  // A UNIQUE value taken
  let d = await start();
  let run = await d.run("DELETE FROM people WHERE id = 1; UPDATE people SET name = 'C' WHERE id = 3");
  await d.app(["INSERT INTO people (email) VALUES ('a@x.io')"]);
  await refused(d, run, /CANT_UNDO: people: 1 row \(1\) can't come back, their key or another unique value is taken(\n|$)/);
  // Its parent gone
  d = await start();
  run = await d.run("DELETE FROM orders WHERE id = 1");
  await d.app(["DELETE FROM product WHERE id = 1"]);
  await refused(d, run, /orders: 1 row \(1\) can't come back, a row they refer to is gone/);
  // The new key referred to since, and a row changed under its new key
  d = await start();
  await d.app(["DELETE FROM orders WHERE id = 1"]);
  run = await d.run("UPDATE product SET id = 9 WHERE id = 1");
  await d.app(["INSERT INTO orders VALUES (3, 9, 1)"]);
  await refused(d, run, /orders: 1 row \(3\) refers to a row of product that goes or gets its old key back/);
  await d.app(["DELETE FROM orders WHERE id = 3", "UPDATE product SET name = 'mug' WHERE id = 9"]);
  await refused(d, run, /product: 1 row \(9\) can't come back, changed or deleted since under their new key/);
});

await test("a changed row that stays, or newer rows that refer to what the script made: those stay, with all the script added in the first case", async () => {
  const d = await db(
    ...PEOPLE,
    "CREATE TABLE product (id INTEGER PRIMARY KEY, name TEXT)",
    "CREATE TABLE orders (id INTEGER PRIMARY KEY, product REFERENCES product (id), n INTEGER)",
    "INSERT INTO product VALUES (1, 'cup'), (2, 'hat')",
    "INSERT INTO orders VALUES (1, 1, 1), (2, 2, 1)"
  );
  const made = "INSERT INTO product VALUES (3, 'bot'), (4, 'bot'); CREATE TABLE tag (id INTEGER PRIMARY KEY); INSERT INTO tag VALUES (1); CREATE TABLE unused (a)";
  const later = ["CREATE TABLE tagged (tag REFERENCES tag (id))", "INSERT INTO tagged VALUES (1)"];
  let run = await d.run("UPDATE people SET name = 'C' WHERE id = 3; " + made);
  await d.app(later);
  await refused(d, run, /CANT_UNDO: tag: something newer uses it(\n|$)/);
  await d.app(["DROP TABLE tagged"]);
  let undo = (await d.restore(run)).restored;
  let rows = await d.app(["SELECT id FROM product ORDER BY id", "SELECT name FROM people WHERE id = 3"]);
  assert.deepEqual([rows[0].map((r: any) => r.id), rows[1][0].name], [[1, 2], "Cas"]);
  assert.deepEqual([undo.back, undo.left, undo.partial, undo.stayed, undo.removed.map((r: any) => r.name)], [3, 0, false, [], ["tag", "unused"]], JSON.stringify(undo));
  assert.equal((await d.read()).broken, 0);
  // A value taken, a parent gone: the changed rows stay, so nothing added goes
    run = await d.run(made + "; UPDATE people SET email = 'bob@moved.io' WHERE id = 2; UPDATE people SET name = 'C' WHERE id = 3; UPDATE orders SET product = 1 WHERE id = 2");
  assert.equal(run.ok, true, JSON.stringify(run));
  await d.app(["INSERT INTO people (email) VALUES ('b@x.io')", "DELETE FROM product WHERE id = 2"]);
  undo = (await d.restore(run)).restored;
  rows = await d.app(["SELECT email FROM people ORDER BY id", "SELECT id FROM product ORDER BY id", "SELECT id, product FROM orders ORDER BY id", "SELECT name FROM people WHERE id = 3"]);
  assert.deepEqual(rows.map((l: any) => l.map((r: any) => Object.values(r).join(">"))), [["a@x.io", "bob@moved.io", "c@x.io", "b@x.io"], ["1", "3", "4"], ["1>1", "2>1"], ["Cas"]]);
  assert.deepEqual([undo.back, undo.left, undo.kept, undo.partial, undo.stayed, undo.removed], [1, 2, 2, true, ["tag", "unused"], []], JSON.stringify(undo));
});

/** The same table, made again with these columns in place of `name` */
const AGAIN = (name: string) => [`CREATE TABLE fresh (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, ${name} TEXT, plan TEXT DEFAULT 'free')`, "INSERT INTO fresh SELECT * FROM people", "DROP TABLE people", "ALTER TABLE fresh RENAME TO people"];
const TRIGGER = "CREATE TRIGGER fu AFTER UPDATE ON people BEGIN UPDATE other SET n = n + 1; END";

await test("shape: a table the script changed has other columns since, was made again, renamed or dropped, or has a new trigger: refused, with the difference", async () => {
  const setup = [...PEOPLE, "CREATE TABLE other (n)", "INSERT INTO other VALUES (1)"];
  for (const script of ["DELETE FROM people WHERE id = 1", "UPDATE people SET name = NULL", "ALTER TABLE people ADD COLUMN score", "INSERT INTO people (email) VALUES ('bot')"]) {
    const more = script.includes("score") ? ["INSERT INTO people (email) VALUES ('late')"] : [];
    for (const [later, why] of [
      [["ALTER TABLE people RENAME COLUMN name TO full_name"], /people has other columns since: name is gone, full_name is new/],
      [["ALTER TABLE people ADD COLUMN tel", "UPDATE people SET tel = name", "ALTER TABLE people DROP COLUMN name"], /people has other columns since: name is gone, tel is new/],
      [["ALTER TABLE people ADD COLUMN seen INTEGER NOT NULL DEFAULT 7"], /people has other columns since: seen is new/],
      [["ALTER TABLE people RENAME COLUMN name TO x", "ALTER TABLE people RENAME COLUMN plan TO name", "ALTER TABLE people RENAME COLUMN x TO plan"], /people has other columns since: plan is another kind of column, name is another kind of column/],
      ...(more.length ? [] : [[["ALTER TABLE people DROP COLUMN plan", "ALTER TABLE people ADD COLUMN plan INTEGER"], /people has other columns since: plan is another kind of column/]]),
      ...(more.length ? [] : [[AGAIN("full_name"), /people was made again since/], [AGAIN("name"), /people was made again since/]]),
      [["DROP TABLE people"], /people is gone/],
      [["ALTER TABLE people RENAME TO folk"], /people is called folk now/],
      [["ALTER TABLE people RENAME TO folk", PEOPLE[0]], /people is called folk now/],
      [[TRIGGER], /people has a trigger added or changed since: fu/]
    ] as [string[], RegExp][]) {
      const d = await db(...setup);
      const run = await d.run(script);
      assert.equal(run.backup.kind, "rows");
      await d.app([...more, ...later]);
      await refused(d, run, why);
    }
  }
  // By a newer script: undone first, the older one goes back whole
  let d = await db(...setup);
  const was = await d.read();
  let run = await d.run("UPDATE people SET name = NULL; DELETE FROM people WHERE id = 1");
  const two = await d.run("ALTER TABLE people ADD COLUMN tel; UPDATE people SET tel = name; ALTER TABLE people DROP COLUMN name");
  await refused(d, run, /people has other columns since: name is gone, tel is new/);
  assert.equal((await d.restore(two)).ok, true);
  assert.equal((await d.restore(run)).ok, true);
  same(was, await d.read());
  // A trigger that was there, changed; columns of the same kind that changed names; its UNIQUE index gone
  d = await db(...setup, TRIGGER, "CREATE TABLE apart (n)", "CREATE TABLE u (a TEXT NOT NULL, b TEXT, c TEXT)", "CREATE UNIQUE INDEX ua ON u (a)", "INSERT INTO u VALUES ('1', 'b', 'c')");
  run = await d.run("UPDATE people SET name = 'x'; UPDATE u SET b = 'x'");
  await d.app(["DROP TRIGGER fu", TRIGGER.replace("+ 1", "+ 2")]);
  await refused(d, run, /people has a trigger added or changed since: fu(\n|$)/);
  await d.app(["DROP TRIGGER fu", TRIGGER, "ALTER TABLE u RENAME COLUMN b TO x", "ALTER TABLE u RENAME COLUMN c TO b", "ALTER TABLE u RENAME COLUMN x TO c"]);
  await refused(d, run, /CANT_UNDO: u has other columns since: another order/);
  await d.app(["ALTER TABLE u RENAME COLUMN b TO x", "ALTER TABLE u RENAME COLUMN c TO b", "ALTER TABLE u RENAME COLUMN x TO c", "DROP INDEX ua"]);
  await refused(d, run, /CANT_UNDO: u lost its unique key a/);
  // All as it was again, and tables the script left alone in any shape: fine
  await d.app(["CREATE UNIQUE INDEX ua ON u (a)", "ALTER TABLE people ADD COLUMN z", "ALTER TABLE people DROP COLUMN z", "ALTER TABLE apart ADD COLUMN m", "CREATE TRIGGER ot AFTER UPDATE ON apart BEGIN DELETE FROM u; END"]);
  const undo = await d.restore(run);
  assert.deepEqual([undo.restored?.back, undo.restored?.left], [5, 0], JSON.stringify(undo));
  // A table it made: changed, renamed or made again since; dropped since is fine
  for (const [later, why] of [[["ALTER TABLE m ADD COLUMN x"], /m has other columns since: x is new/], [["ALTER TABLE m RENAME TO mine"], /m is called mine now/], [["DROP TABLE m", "CREATE TABLE m (a)"], /m was made again since/], [["DROP TABLE m"], null]] as [string[], RegExp | null][]) {
    d = await db(...setup);
    run = await d.run("CREATE TABLE m (a); INSERT INTO m VALUES (1); UPDATE people SET name = 'x'");
    await d.app(later);
    if (why) await refused(d, run, why);
    else assert.deepEqual((({ back, left, removed }) => [back, left, removed])((await d.restore(run)).restored), [3, 0, []]);
  }
  // Something newer uses a column it added
  d = await db(...setup);
  run = await d.run("ALTER TABLE people ADD COLUMN score; UPDATE people SET score = 1");
  await d.app(["CREATE VIEW best AS SELECT score FROM people"]);
  await refused(d, run, /people: something newer uses its column score/);
});

await test("identity: a row saved since that refers, by a declared foreign key, to a key the script gave to another row: refused, with which", async () => {
  const CASCADE = "REFERENCES cust (id) ON UPDATE CASCADE ON DELETE CASCADE";
  const owners = async (d: Db) => (await d.app(["SELECT ord.id || ' ' || what || ' of ' || coalesce(name, '?') AS o FROM ord LEFT JOIN cust ON cust.id = ord.cust ORDER BY ord.id"]))[0].map((r: any) => r.o);
  const RELOAD = { js: `export default async (db) => { const all = db.exec("SELECT name FROM cust ORDER BY name DESC").toArray(); db.exec("DELETE FROM cust"); let i = 1; for (const x of all) db.exec("INSERT INTO cust VALUES (?, ?)", i++, x.name); }` };
  for (const [key, ref, script, later, which] of [
    // Ann deleted and the gap closed; Bob, now 1, orders; or his old order is paid
    ["INTEGER PRIMARY KEY", CASCADE, "DELETE FROM cust WHERE id = 1; UPDATE cust SET id = 1 WHERE id = 2; UPDATE cust SET id = 2 WHERE id = 3", "INSERT INTO ord VALUES (2, 1, 'cup')", "2"],
    ["INTEGER PRIMARY KEY", CASCADE, "DELETE FROM cust WHERE id = 1; UPDATE cust SET id = 1 WHERE id = 2; UPDATE cust SET id = 2 WHERE id = 3", "UPDATE ord SET what = 'hat, paid' WHERE id = 1", "1"],
    // Loaded again with new numbers
    ["INTEGER PRIMARY KEY", CASCADE, RELOAD, "INSERT INTO ord VALUES (2, 1, 'for Cas'), (3, 3, 'for Ann')", "2, 3"],
    // The last one deleted, and the script's own new one gets its number
    ["INTEGER PRIMARY KEY", CASCADE, "DELETE FROM cust WHERE id = 3; INSERT INTO cust VALUES (3, 'Dora')", "INSERT INTO ord VALUES (2, 3, 'by Dora')", "2"],
    // A new one it added; one it gave a number nobody had
    ["INTEGER PRIMARY KEY", CASCADE, "INSERT INTO cust VALUES (9, 'Dora')", "INSERT INTO ord VALUES (2, 9, 'by Dora')", "2"],
    ["INTEGER PRIMARY KEY", CASCADE, "UPDATE cust SET id = id + 100", "INSERT INTO ord VALUES (2, 101, 'by Ann')", "2"],
    // Two text keys swapped
    ["TEXT PRIMARY KEY", CASCADE, "UPDATE cust SET id = 't' WHERE id = '1'; UPDATE cust SET id = '1' WHERE id = '2'; UPDATE cust SET id = '2' WHERE id = 't'", "INSERT INTO ord VALUES (2, '1', 'for Bob')", "2"],
    // REPLACE: the rows it left alone count as they were
    ["INTEGER PRIMARY KEY", "REFERENCES cust (id)", "INSERT OR REPLACE INTO cust VALUES (2, 'Bea')", "INSERT INTO ord VALUES (2, 2, 'by Bea')", "2"],
    ["INTEGER PRIMARY KEY", "REFERENCES cust (id)", "INSERT OR REPLACE INTO cust VALUES (2, 'Bea')", "UPDATE ord SET what = 'hat, paid' WHERE id = 1", "1"]
  ] as [string, string, string | { js: string }, string, string][]) {
    for (const auto of key.startsWith("TEXT") ? [""] : ["", " AUTOINCREMENT"]) {
      for (const type of ["", " INTEGER", " TEXT"]) {
        const setup = [`CREATE TABLE cust (id ${key}${auto}, name)`, `CREATE TABLE ord (id INTEGER PRIMARY KEY${auto}, cust${type} ${ref}, what)`, "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob'), (3, 'Cas')", "INSERT INTO ord VALUES (1, 2, 'hat')"];
        const d = await db(...setup);
        await roundTrip(d, script);
        const run = await d.run(script);
        await d.app([later]);
        await refused(d, run, new RegExp(`ord: \\d rows? \\(${which}\\) refers? to a row of cust that goes or gets its old key back(\\n|$)`));
      }
    }
  }
  // A child's value of another type, by a visitor: 2.0 and '2' are 2
  for (const v of ["2.0", "'2'"]) {
    const d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY, name)", "CREATE TABLE ord (id INTEGER PRIMARY KEY, cust REFERENCES cust (id), what)", "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob')");
    const run = await d.run("UPDATE cust SET id = 3 WHERE id = 1; UPDATE cust SET id = 1 WHERE id = 2; UPDATE cust SET id = 2 WHERE id = 3");
    await d.app([`INSERT INTO ord VALUES (1, ${v}, 'cup')`]);
    await refused(d, run, /ord: 1 row \(1\) refers to a row of cust/);
  }
  // Not by the primary key; by two columns, in a table made since
  let d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name)", "CREATE TABLE ord (id INTEGER PRIMARY KEY, email REFERENCES cust (email), what)", "INSERT INTO cust VALUES (1, 'a@x.io', 'Ann'), (2, 'b@x.io', 'Bob')");
  let run = await d.run("UPDATE cust SET email = 't' WHERE id = 1; UPDATE cust SET email = 'a@x.io' WHERE id = 2; UPDATE cust SET email = 'b@x.io' WHERE id = 1");
  await d.app(["INSERT INTO ord VALUES (1, 'a@x.io', 'by Bob')"]);
  await refused(d, run, /ord: 1 row \(1\) refers to a row of cust/);
  d = await db("CREATE TABLE seat (hall, nr, who, PRIMARY KEY (hall, nr)) WITHOUT ROWID", "INSERT INTO seat VALUES ('a', 1, 'Ann'), ('a', 2, 'Bob')");
  run = await d.run("UPDATE seat SET nr = 0 WHERE nr = 1; UPDATE seat SET nr = 1 WHERE nr = 2");
  await d.app(["CREATE TABLE ticket (code TEXT PRIMARY KEY, h, n, FOREIGN KEY (h, n) REFERENCES seat)", "INSERT INTO ticket VALUES ('for Bob', 'a', 1)"]);
  await refused(d, run, /ticket: 1 row \("for Bob"\) refers to a row of seat/);
  // Rows the script added that stay (rule 2) count too: theirs was the new Bob
  d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY, name)", `CREATE TABLE ord (id INTEGER PRIMARY KEY, cust ${CASCADE}, what)`, "CREATE TABLE note (id TEXT PRIMARY KEY, text)", "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob')", "INSERT INTO note VALUES ('n', 'old')");
  run = await d.run("DELETE FROM cust WHERE id = 1; UPDATE cust SET id = 1 WHERE id = 2; INSERT INTO ord VALUES (1, 1, 'gift for Bob'); UPDATE note SET text = 'new'");
  await d.app(["UPDATE note SET text = 'newer'"]);
  await refused(d, run, /ord: 1 row \(1\) refers to a row of cust/);
  // Ordinary changes: a parent whose other columns the script changed
  d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY, name)", `CREATE TABLE ord (id INTEGER PRIMARY KEY, cust ${CASCADE}, what)`, "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob'), (3, 'Cas')", "INSERT INTO ord VALUES (1, 2, 'hat')");
  run = await d.run("UPDATE cust SET name = upper(name); DELETE FROM cust WHERE id = 1; INSERT INTO cust VALUES (9, 'bot')");
  await d.app(["INSERT INTO ord VALUES (2, 3, 'cup')", "UPDATE ord SET what = 'hat, paid' WHERE id = 1"]);
  const undo = (await d.restore(run)).restored;
  assert.deepEqual([await owners(d), undo.back, undo.left], [["1 hat, paid of Bob", "2 cup of Cas"], 4, 0]);
  // (What an object keeps besides its tables is in one SQL can't look at)
  d = await db(...PEOPLE);
  await d.call({}, { kv: true });
  await roundTrip(d, "DELETE FROM people WHERE id = 1");
});

await test("more ordinary and odd cases: what is refused, what goes back", async () => {
  const rows = async (d: Db, q: string) => (await d.app([q]))[0].map((r: any) => Object.values(r).join(" "));
  for (const [setup, script, later, read, end] of [
    // A doubled row removed, with a unique index for later
    [["CREATE TABLE s (email TEXT NOT NULL, since)", "INSERT INTO s VALUES ('a', 1), ('a', 2), ('b', 3)"], "DELETE FROM s WHERE rowid NOT IN (SELECT MIN(rowid) FROM s GROUP BY email); CREATE UNIQUE INDEX su ON s (email)", ["INSERT INTO s VALUES ('c', 4)"], "SELECT rowid, * FROM s", ["1 a 1", "2 a 2", "3 b 3", "4 c 4"]],
    // Ids past 2^53
    [["CREATE TABLE a (id INTEGER PRIMARY KEY, v)", "CREATE TABLE b (id INTEGER PRIMARY KEY, a REFERENCES a (id) ON DELETE CASCADE)", "INSERT INTO a VALUES (9007199254740993, 'x'), (9007199254740992, 'y')", "INSERT INTO b VALUES (1, 9007199254740993)"], "DELETE FROM a WHERE id = 9007199254740993; UPDATE a SET v = 'q'", ["UPDATE a SET v = 'mine'"], "SELECT CAST(a.id AS TEXT), v, b.id FROM a LEFT JOIN b ON b.a = a.id ORDER BY a.id", ["9007199254740992 mine ", "9007199254740993 x 1"]],
    // NULLs in a unique key
    [["CREATE TABLE u (a, b, v, UNIQUE (a, b))", "INSERT INTO u VALUES (NULL, 1, 'p'), (NULL, 1, 'q'), (1, 1, 'r')"], "UPDATE u SET v = v || '!'; DELETE FROM u WHERE v = 'q!'", ["INSERT INTO u VALUES (NULL, 1, 'new')", "UPDATE u SET v = 'mine' WHERE a = 1"], "SELECT rowid, * FROM u", ["1  1 p", "2  1 q", "3 1 1 mine", "4  1 new"]],
    // A unique index on an expression, of some rows
    [["CREATE TABLE e (id INTEGER PRIMARY KEY, email, off DEFAULT 0)", "CREATE UNIQUE INDEX ee ON e (lower(email)) WHERE off = 0", "INSERT INTO e (email) VALUES ('Ann'), ('Bob')"], "UPDATE e SET off = 1 WHERE id = 1; DELETE FROM e WHERE id = 2; INSERT INTO e (email) VALUES ('script')", ["INSERT INTO e (id, email) VALUES (9, 'ANN')"], "", /e: 1 row \(2\) can't come back, their key or another/],
    // REPLACE is a deletion and an addition
    [["CREATE TABLE s (k TEXT PRIMARY KEY, v)", "INSERT INTO s VALUES ('a', 1), ('b', 2)"], "INSERT OR REPLACE INTO s VALUES ('a', 10), ('c', 30); UPDATE s SET v = 20 WHERE k = 'b'", ["UPDATE s SET v = 11 WHERE k = 'a'"], "", /s: 1 row \(a\) can't come back, their key or another/],
    // A trigger since that keeps a count, or a search index
    [["CREATE TABLE org (id INTEGER PRIMARY KEY, n DEFAULT 0)", "CREATE TABLE m (id INTEGER PRIMARY KEY, org)", "INSERT INTO org VALUES (1, 0)"], "INSERT INTO m VALUES (2, 1), (3, 1)", ["UPDATE org SET n = 2", "CREATE TRIGGER md AFTER DELETE ON M BEGIN UPDATE org SET n = n - 1 WHERE id = old.org; END"], "", /CANT_UNDO: m has a trigger added or changed since: md/],
    [PEOPLE, "UPDATE people SET name = 'zzz'", ["CREATE VIRTUAL TABLE f USING fts5 (name)", "INSERT INTO f (rowid, name) SELECT id, name FROM people", "CREATE TRIGGER fu AFTER UPDATE ON people BEGIN UPDATE f SET name = new.name WHERE rowid = new.id; END"], "", /CANT_UNDO: people has a trigger added or changed since: fu/],
    // Each step of the undo frees the next one's value, 130 long
    [["CREATE TABLE n (id INTEGER PRIMARY KEY AUTOINCREMENT, s UNIQUE)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 130) INSERT INTO n SELECT i, i FROM c"], "UPDATE n SET s = -s; UPDATE n SET s = 1 - s", ["UPDATE n SET s = 1000 WHERE id = 130", "INSERT INTO n (s) VALUES (1)"], "", /over more than 100 steps/],
    // A key of 1.2 MB
    [["CREATE TABLE w (k BLOB PRIMARY KEY, v) WITHOUT ROWID", "INSERT INTO w VALUES (zeroblob(1200000), 1)"], "UPDATE w SET v = 2", [], "SELECT length(k), v FROM w", ["1200000 1"]]
  ] as [string[], string, string[], string, string[] | RegExp][]) {
    const d = await db(...setup);
    const run = await d.run(script);
    assert.equal(run.backup?.kind, "rows", script);
    if (later.length) await d.app(later);
    const was = await d.read();
    const undo = await d.restore(run);
    if (end instanceof RegExp) {
      assert.match(String(undo.error), end);
      same(was, await d.read(), script);
    } else assert.deepEqual([undo.error, await rows(d, read)], [undefined, end], script);
  }
});

await test("an undo refused twice, then with room made for the row; one stopped halfway; and visitors writing meanwhile", async () => {
  const setup = [
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, email UNIQUE, v)", "CREATE TABLE kid (id INTEGER PRIMARY KEY AUTOINCREMENT, t REFERENCES t (id) ON DELETE CASCADE, v)",
    "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 9000) INSERT INTO t SELECT i, 'e' || i, 'v' FROM c", "INSERT INTO kid SELECT id, id, 'k' FROM t WHERE id <= 3000"
  ];
  let d = await db(...setup);
  let run = await d.run("UPDATE t SET v = 'x' WHERE id < 4000; DELETE FROM t WHERE id IN (5, 6000)");
  await d.app(["INSERT INTO t (email) VALUES ('e6000')"]);
  // (Ours too: the restore points and their tables)
  const ours = async () => JSON.stringify(await d.app(["SELECT type, name, sql FROM sqlite_master ORDER BY name", "SELECT * FROM _openpolsia_backups"]));
  const was = await ours();
  for (let i = 0; i < 2; i++) await refused(d, run, /t: 1 row \(6000\) can't come back/);
  assert.equal(await ours(), was);
  await d.app(["DELETE FROM t WHERE email = 'e6000'"]);
  assert.deepEqual((({ back, left }) => [back, left])((await d.restore(run)).restored), [4001, 0]);
  for (const ms of [1, 15, 40, 90]) {
    d = await db(...setup);
    const before = JSON.stringify((await d.read(true)).tables);
    run = await d.run("UPDATE t SET v = 'x' || id; DELETE FROM kid WHERE id < 2000");
    const after = JSON.stringify((await d.read(true)).tables);
    await d.call({ [OP_HEADER]: RESTORE_OP }, { backup: run.backup.id }, undefined, ms);
    const now = await d.read(true);
    assert.ok([before, after].includes(JSON.stringify(now.tables)), `stopped after ${ms} ms: all or nothing`);
    assert.deepEqual([now.settings, now.broken], [[1, 0], 0]);
    assert.equal((await d.restore(run)).ok, true);
    assert.equal(JSON.stringify((await d.read(true)).tables), before);
  }
  d = await db(...setup);
  run = await d.run("UPDATE t SET v = 'x' || id; DELETE FROM kid WHERE id < 2000");
  const undo = d.restore(run);
  const all = await Promise.all(Array.from({ length: 30 }, (_, j) => d.app([`INSERT INTO t (email, v) VALUES ('n${j}', 'n')`, `DELETE FROM t WHERE id = ${7000 + j}`, "INSERT INTO kid (t) VALUES (9999999)"], true)));
  assert.equal((await undo).ok, true);
  assert.ok(all.every((x: any) => /FOREIGN KEY/.test(x[2].error)), "foreign keys hold for visitors");
  assert.deepEqual(Object.values((await d.app(["SELECT SUM(v = 'n') AS n, SUM(id BETWEEN 7000 AND 7029) AS g FROM t"]))[0][0]), [30, 0]);
});

await test("a table or view the script made, and something newer uses it: refused, whatever the order; without that, gone", async () => {
  for (const [later, why] of [
    ["CREATE TABLE c (id INTEGER PRIMARY KEY, b REFERENCES b (id))", /b: something newer uses it/],
    ["CREATE VIEW w AS SELECT id FROM a", /a: something newer uses it/],
    ["CREATE VIEW w AS SELECT * FROM v", /v: something newer uses it/]
  ] as [string, RegExp][]) {
    // (Their names in what was there already say nothing)
    const d = await db(...PEOPLE, "CREATE VIEW old AS SELECT email AS a, name AS b, plan AS v FROM people", "CREATE TRIGGER t AFTER DELETE ON people WHEN old.name = 'a' BEGIN SELECT 1 AS b; END");
    const before = await d.read();
    const run = await d.run("CREATE TABLE a (id INTEGER PRIMARY KEY); CREATE TABLE b (id INTEGER PRIMARY KEY, a REFERENCES a (id)); CREATE VIEW v AS SELECT id FROM b; UPDATE people SET name = 'x'");
    await d.app([later]);
    await refused(d, run, why);
    await d.app([later.startsWith("CREATE VIEW") ? "DROP VIEW w" : "DROP TABLE c"]);
    assert.equal((await d.restore(run)).ok, true);
    same(before, await d.read());
  }
});

await test("what is refused or stays is named: keys with spaces, of two columns, long ones, rows without a key", async () => {
  for (const [table, row, names] of [
    ["k TEXT PRIMARY KEY, v", "'Ann Smith', 1", '"Ann Smith"'], ["a, b, v, PRIMARY KEY (a, b)", "'a', 1, 1", "a / 1"], ["a, b, v, PRIMARY KEY (a, b)) WITHOUT ROWID --", "'a b', 1, 1", '"a b" / 1'],
    ["k TEXT PRIMARY KEY, v", "'" + "x".repeat(90) + "', 1", `"${"x".repeat(40)}..."`], ["k TEXT PRIMARY KEY, v", "'<b>\"hi\"`', 1", '"?b??hi??"'], ["k UNIQUE, v", "'u', 1", "u"]
  ]) {
    const d = await db(`CREATE TABLE s (${table}${table.includes("WITHOUT") ? "\n" : ")"}`, `INSERT INTO s VALUES (${row})`);
    const run = await d.run("DELETE FROM s");
    await d.app([`INSERT INTO s VALUES (${row})`]);
    const undo = await d.restore(run);
    assert.ok(undo.error.includes(`s: 1 row (${names}) can't come back, their key or another unique value is taken`), undo.error);
  }
  const d = await db("CREATE TABLE s (v, w)", "INSERT INTO s VALUES (1, 1), (2, 2)");
  const run = await d.run("UPDATE s SET v = 0");
  await d.app(["UPDATE s SET w = 5 WHERE rowid = 2"]);
  assert.match(undoneText("s.sql", "2026-12-12T10:00", (await d.restore(run)).restored), /1 row put back\. 1 row stays as now, or went back only partly, because of what was saved since \(s: 1 \(row 2\)\)/);
});

await test("two runs: each undone on its own, in either order, also one recorded by row and one a full copy; the newest two are kept", async () => {
  const d = await db(...PEOPLE);
  const zero = await d.read();
  const one = await d.run("UPDATE people SET plan = 'one'");
  const mid = await d.read();
  const two = await d.run("UPDATE people SET name = 'two'");
  assert.equal((await d.restore(one)).restored.back, 3);
  assert.equal((await d.restore(two)).restored.back, 3);
  same(zero, await d.read());
  const a = await d.run("UPDATE people SET plan = 'one'");
  const b = await d.run("UPDATE people SET name = 'two'; ALTER TABLE people DROP COLUMN plan");
  assert.equal(b.backup.kind, "full");
  await d.restore(b);
  same(mid, await d.read());
  await d.restore(a);
  same(zero, await d.read());
  assert.match((await d.restore(one)).error, /NO_RESTORE_POINT/);
  assert.equal((await d.app(["SELECT COUNT(*) AS n FROM _openpolsia_backups"]))[0][0].n, BACKUP_LIMITS.keep);
});

// ---------- Tables made again since ----------

/** o1 is gone, so a table made again has other rowids: o2's is o3's old one */
const ORDERS = (key: string) => [
  `CREATE TABLE orders (id TEXT${key}, status TEXT, email TEXT, note TEXT)`,
  "INSERT INTO orders VALUES ('o1', 'new', 'a1', 'n'), ('o2', 'new', 'a2', 'n'), ('o3', 'paid', 'a3', 'n'), ('o4', 'packed', 'a4', 'n'), ('o5', 'lost', 'a5', 'n')",
  "DELETE FROM orders WHERE id = 'o1'"
];
const REBUILD = (key: string) => [`CREATE TABLE fresh (id TEXT${key}, status TEXT, email TEXT, note TEXT, seen INTEGER DEFAULT 0)`, "INSERT INTO fresh (id, status, email, note) SELECT id, status, email, note FROM orders ORDER BY id DESC", "DROP TABLE orders", "ALTER TABLE fresh RENAME TO orders"];
const orders = async (d: Db) => (await d.app(["SELECT id || ' ' || coalesce(status, '-') || ' ' || email AS o FROM orders ORDER BY id"]))[0].map((r: any) => r.o);
const WERE = ["o2 new a2", "o3 paid a3", "o4 packed a4", "o5 lost a5"];
const SHIPPED = "UPDATE orders SET status = 'shipped'";

for (const key of [" PRIMARY KEY", " NOT NULL UNIQUE"]) {
  await test(`a table made again since, with its own key (${key.trim()}): by a full copy put back: each row gets its own value back; by a deploy or r34: refused`, async () => {
    // (a) A newer run with a full copy, undone first
    let d = await db(...ORDERS(key));
    let one = await d.run(SHIPPED);
    let two = await d.run("ALTER TABLE orders DROP COLUMN note");
    assert.deepEqual([one.backup.kind, two.backup.kind], ["rows", "full"]);
    assert.equal((await d.restore(two)).ok, true);
    let undo = (await d.restore(one)).restored;
    assert.deepEqual(await orders(d), WERE);
    assert.deepEqual([undo.back, undo.left], [4, 0]);
    // After r34's full copy (which doesn't know the mark), or a deploy that
    // makes the table again: refused
    for (const how of ["r34", "deploy"]) {
      d = await db(...ORDERS(key));
      one = await d.run(SHIPPED);
      d.runtime = how === "r34" ? "r34" : "now";
      if (how === "r34") assert.equal((await d.restore(await d.run("ALTER TABLE orders DROP COLUMN note"))).ok, true);
      else await d.app(REBUILD(key));
      d.runtime = "now";
      await refused(d, one, /CANT_UNDO: orders was made again since(\n|$)/);
    }
  });
}

await test("a key changed or gone since: a row that isn't found is left and counted, never another one changed", async () => {
  // Renamed by the script itself, then by a visitor
  let d = await db(...ORDERS(" PRIMARY KEY"));
  let run = await d.run("UPDATE orders SET id = 'x' || id, status = 'shipped'");
  await d.app(["UPDATE orders SET id = 'mine' WHERE id = 'xo3'", "INSERT INTO orders VALUES ('o3', 'fresh', 'z', 'n')"]);
  await refused(d, run, /orders: 1 row \(xo3\) can't come back, changed or deleted since under their new key/);
  let undo: any;
  // Two keys swapped by visitors: the key says which row it is
  d = await db(...ORDERS(" PRIMARY KEY"));
  run = await d.run(SHIPPED);
  await d.app(["UPDATE orders SET id = 't' WHERE id = 'o2'", "UPDATE orders SET id = 'o2' WHERE id = 'o3'", "UPDATE orders SET id = 'o3' WHERE id = 't'"]);
  await d.restore(run);
  assert.deepEqual(await orders(d), ["o2 new a3", "o3 paid a2", "o4 packed a4", "o5 lost a5"]);
  // A NULL in the key: found by its rowid
  d = await db(...ORDERS(" PRIMARY KEY"), "INSERT INTO orders VALUES (NULL, 'null1', 'e1', 'n'), (NULL, 'null2', 'e2', 'n')");
  run = await d.run(SHIPPED);
  undo = (await d.restore(run)).restored;
  const nulls = (await d.app(["SELECT status FROM orders WHERE id IS NULL ORDER BY email"]))[0].map((r: any) => r.status);
  assert.deepEqual([nulls, undo.back, undo.left], [["null1", "null2"], 6, 0]);
  assert.deepEqual((await orders(d)).filter(Boolean), WERE);
});

await test("a table without a key: undone after a newer full copy; made again by a deploy or an older runtime, the undo is refused with nothing changed", async () => {
  let d = await db(...ORDERS(""));
  let one = await d.run(SHIPPED);
  const marks = async () => (await d.read()).own.filter((o) => o.startsWith("trigger"));
  assert.equal((await marks()).length, 1);
  let two = await d.run("ALTER TABLE orders DROP COLUMN note; UPDATE orders SET status = 'two'");
  await d.app(["UPDATE orders SET status = 'visitor'"]);
  assert.equal((await d.restore(two)).ok, true);
  assert.equal((await marks()).length, 1);
  let undo = (await d.restore(one)).restored;
  assert.deepEqual([await orders(d), undo.back, undo.left], [WERE, 4, 0]);
  // Undone in the other order: what the newer run left goes first
  // A script that makes the table again itself: a full copy, and its undo brings the old table back
  d = await db(...ORDERS(""));
  one = await d.run(SHIPPED);
  two = await d.run(REBUILD("").join("; "));
  assert.equal(two.backup.kind, "full");
  let before = await d.read();
  assert.match((await d.restore(one)).error, /CANT_UNDO: orders was made again since/);
  same(before, await d.read());
  await d.restore(two);
  assert.equal((await d.restore(one)).restored.back, 4);
  assert.deepEqual(await orders(d), WERE);
  // By a deploy; and by r34, whose full copy gives new rowids
  for (const how of ["deploy", "r34"]) {
    d = await db(...ORDERS(""), "CREATE TABLE other (id INTEGER PRIMARY KEY, v)", "INSERT INTO other VALUES (1, 'was')");
    one = await d.run(SHIPPED + "; UPDATE other SET v = 'x'");
    if (how === "deploy") await d.app(REBUILD(""));
    else {
      d.runtime = "r34";
      two = await d.run("ALTER TABLE orders DROP COLUMN note");
      assert.equal((await d.restore(two)).ok, true);
      d.runtime = "now";
    }
    before = await d.read();
    assert.match((await d.restore(one)).error, /CANT_UNDO: orders was made again since/);
    same(before, await d.read(), how);
  }
  // Made again in place: rows that aren't wholly as the script left them stay
  d = await db(...ORDERS(""));
  one = await d.run(SHIPPED);
  await d.app(["CREATE TABLE tmp AS SELECT * FROM orders", "DELETE FROM orders", "INSERT INTO orders SELECT * FROM tmp", "DROP TABLE tmp"]);
  undo = (await d.restore(one)).restored;
  assert.deepEqual([await orders(d), undo.back, undo.left], [WERE.map((o) => o.replace(/ \w+ /, " shipped ")), 0, 4]);
  // The mark goes with its point
  const mark = (await marks()).find((o) => o.includes(one.backup.id));
  assert.ok(mark);
  for (let i = 0; i < 2; i++) await d.run("CREATE TABLE IF NOT EXISTS z (a INTEGER PRIMARY KEY); INSERT INTO z DEFAULT VALUES");
  assert.ok(!(await marks()).includes(mark));
});

await test("an id given again since: the new row stays as it is", async () => {
  const d = await db("CREATE TABLE post (id INTEGER PRIMARY KEY, title TEXT, state TEXT)", "INSERT INTO post VALUES (1, 'one', 'draft'), (2, 'two', 'draft'), (3, 'three', 'draft')");
  let run = await d.run("UPDATE post SET state = 'live'");
  await d.app(["DELETE FROM post WHERE id = 3", "INSERT INTO post (title, state) VALUES ('new', 'live')", "UPDATE post SET title = 'one!' WHERE id = 1"]);
  const undo = (await d.restore(run)).restored;
  assert.deepEqual((await d.app(["SELECT id || title || state AS p FROM post"]))[0].map((r: any) => r.p), ["1one!live", "2twodraft", "3newlive"]);
  assert.deepEqual([undo.back, undo.left, undo.tables[0].ids], [1, 2, ["1", "3"]]);
  // Deleted by the script, its id used again
  run = await d.run("DELETE FROM post WHERE id = 3");
  await d.app(["INSERT INTO post (title) VALUES ('newer')"]);
  await refused(d, run, /post: 1 row \(3\) can't come back, their key or another unique value is taken/);
});

await test("text that names our tables is only text; a table of ours named in any way is refused", async () => {
  const d = await db(...PEOPLE);
  await roundTrip(d, "UPDATE people SET name = '_openpolsia_backups'; UPDATE people SET plan = 'see _openpolsia_x' WHERE name IN ('a', '_openpolsia_backups'); INSERT INTO people (email, name) VALUES ('_openpolsia_1', 'it''s _openpolsia_ -- text')");
  await d.run("UPDATE people SET name = 'x'");
  const before = await d.read();
  for (const name of ["_openpolsia_backups", "'_openpolsia_backups'", '"_openpolsia_backups"', "`_OpenPolsia_backups`", "[_openpolsia_backups]", "main.'_openpolsia_backups'", "/* x */ '_openpolsia_backups'", "-- '\n'_openpolsia_backups'"]) {
    for (const s of [`DELETE FROM ${name}`, `UPDATE ${name} SET seq = '[]'`, `INSERT OR IGNORE INTO ${name} SELECT * FROM ${name}`]) {
      const out = await d.run({ js: `export default async (db) => { db.exec(${JSON.stringify(s)}); }` });
      assert.match(String(out.error), /changed or removed restore points/, s);
    }
  }
  same(before, await d.read());
});

// ---------- The runtime before ----------

await test("r34: its full copies are restored by this runtime; it runs and cleans up next to a log, and refuses to restore one", async () => {
  const d = await db(...PEOPLE);
  const zero = await d.read();
  d.runtime = "r34";
  const old = await d.run("UPDATE people SET name = 'old'; ALTER TABLE people DROP COLUMN plan");
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.equal(old.backup.kind, undefined);
  d.runtime = "now";
  const undone = await d.restore(old);
  assert.equal(undone.restored.rows, 3);
  same(zero, await d.read());
  const run = await d.run("UPDATE people SET name = 'new'");
  const after = await d.read();
  d.runtime = "r34";
  assert.match((await d.restore(run)).error, /NO_RESTORE_POINT/);
  same(after, await d.read(), "r34 changed nothing");
  // Back on this runtime it still works, after a run of r34 in between
  const again = await d.run("UPDATE people SET plan = 'r34'");
  assert.equal(again.ok, true, JSON.stringify(again));
  d.runtime = "now";
  assert.equal((await d.restore(run)).restored.back, 3);
  d.runtime = "r34";
  for (let i = 0; i < 2; i++) assert.equal((await d.run("UPDATE people SET plan = 'more'")).ok, true);
  const of = async (kind: string) => (await d.read()).own.filter((o) => o.startsWith(kind) && o.includes(run.backup.id));
  assert.deepEqual(await of("table"), [], "r34 dropped the log with its point");
  // It doesn't know the mark: this runtime's next run takes it away
  d.runtime = "now";
  await d.run("UPDATE people SET plan = 'last'");
  assert.deepEqual(await of("trigger"), []);
});

// ---------- Random ----------

/** A small seeded generator (mulberry32) */
function random(seed: number) {
  let a = seed * 2654435761;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { int, pick: <T>(l: readonly T[]): T => l[int(l.length)], chance: (p: number) => next() < p };
}
type Rnd = ReturnType<typeof random>;
interface Table {
  name: string; cols: string[]; key: string[]; auto: boolean;
  /** The columns of its own key (null: none), and whether SQLite gives its ids again */
  uk: string[] | null; again: boolean;
  /** Its definition, to make it again */
  defs: string
}
/** A random schema: every kind of table, indexes, foreign keys, maybe triggers */
function schema(r: Rnd, o: { plain?: boolean; tag?: boolean } = {}): { sql: string[]; tables: Table[] } {
  const sql: string[] = [];
  const tables: Table[] = [];
  const n = 2 + r.int(4);
  for (let i = 0; i < n; i++) {
    const name = r.chance(0.2) ? `t ${i}` : `t${i}`;
    const kind = r.int(8);
    const cols = Array.from({ length: 2 + r.int(4) }, (_, j) => "c" + j);
    const types = cols.map(() => r.pick(["TEXT", "INTEGER", "REAL", "BLOB", "", "NUMERIC", "TEXT COLLATE NOCASE"]));
    const defs = cols.map((c, j) => {
      let d = `${c} ${types[j]}`;
      if (!o.plain && r.chance(0.2)) d += " UNIQUE" + (r.chance(0.3) ? " ON CONFLICT " + r.pick(["REPLACE", "IGNORE"]) : "");
      else if (!o.plain && tables.length && r.chance(0.35)) {
        const p = r.chance(0.2) ? { name, auto: kind < 3 } : r.pick(tables);
        if (p.auto) d = `${c} INTEGER REFERENCES "${p.name}" (id) ON DELETE ${r.pick(["CASCADE", "SET NULL", "NO ACTION", "SET DEFAULT"])} ON UPDATE ${r.pick(["CASCADE", "SET NULL", "NO ACTION"])}${r.chance(0.3) ? " DEFERRABLE INITIALLY DEFERRED" : ""}`;
      } else if (!o.plain && r.chance(0.1)) d += " NOT NULL DEFAULT 1";
      return d;
    });
    if (!o.plain && r.chance(0.25)) defs.push(`g GENERATED ALWAYS AS (coalesce(c0, '') || 'g') ${r.pick(["STORED", "VIRTUAL"])}`);
    if (kind < 2) defs.unshift("id INTEGER PRIMARY KEY AUTOINCREMENT");
    else if (kind === 2) defs.unshift("id INTEGER PRIMARY KEY");
    // (A row's own for life, as no statement names it)
    if (o.tag) defs.push("tag DEFAULT (lower(hex(randomblob(6))))");
    const without = kind === 4;
    if (kind === 6 && !/NOT NULL/.test(defs[0])) defs[0] += " NOT NULL";
    const whole = `(${defs.join(", ")}${["", "", "", "", ", PRIMARY KEY (c0, c1)", ", PRIMARY KEY (c0)", ", UNIQUE (c0)", ", PRIMARY KEY (c0, c1)"][kind]})${without ? " WITHOUT ROWID" : ""}`;
    sql.push(`CREATE TABLE "${name}" ${whole}`);
    let uk = kind < 3 ? ["id"] : kind === 3 ? null : kind === 5 || kind === 6 ? ["c0"] : ["c0", "c1"];
    if (!o.plain && r.chance(0.3)) {
      const unique = r.chance(0.5), on = r.pick(["c1", "lower(c0)", "c0, c1"]), where = r.chance(0.3);
      sql.push(`CREATE ${unique ? "UNIQUE " : ""}INDEX "ix${i}" ON "${name}" (${on})${where ? " WHERE c1 IS NOT NULL" : ""}`);
      if (!uk && unique && !where && on !== "lower(c0)" && on.split(", ").every((c) => /NOT NULL/.test(defs[cols.indexOf(c)]))) uk = on.split(", ");
    }
    tables.push({ name, cols, key: kind < 3 ? ["id"] : without ? ["c0", "c1"] : ["rowid"], auto: kind < 3, uk, again: !uk || kind === 2 || (kind === 5 && /^c0 INTEGER/.test(defs[0])), defs: whole });
  }
  if (!o.plain && r.chance(0.35)) {
    for (let i = 0; i < 1 + r.int(3); i++) {
      const a = r.pick(tables), b = r.pick(tables);
      // (Nothing random in SQL: the same script runs twice below)
      sql.push(`CREATE TRIGGER "tr${i}" ${r.pick(["BEFORE", "AFTER"])} ${r.pick(["INSERT", "UPDATE", "DELETE"])} ON "${a.name}" BEGIN ${r.pick([`UPDATE "${b.name}" SET c1 = 'trig' WHERE c0 = 2`, `INSERT OR IGNORE INTO "${b.name}" (c0, c1) VALUES ('tr', (SELECT COUNT(*) FROM "${b.name}") % 9)`, `DELETE FROM "${b.name}" WHERE c0 = 3`])}; END`);
    }
  }
  return { sql, tables };
}
const value = (r: Rnd) => r.pick(["NULL", "1", "2", "3", "1.0", "2.5", "'a'", "'A'", "'b'", "'1'", "x'00'", "x'61'", "9007199254740993", "'x' || char(0) || 'y'", "-1", String(r.int(20)), `'v${r.int(9)}'`]);
const where = (r: Rnd, t: Table) => r.pick([`${t.key[0]} = ${1 + r.int(8)}`, `${t.key[0]} > ${r.int(9)}`, `c0 = ${value(r)}`, `c1 IS NOT ${value(r)}`, "1", `c0 IS NULL`]);
function change(r: Rnd, t: Table): string {
  const T = `"${t.name}"`, or = r.pick(["", "", "", " OR REPLACE", " OR IGNORE", " OR FAIL"]);
  const cols = t.auto && r.chance(0.4) ? ["id", ...t.cols] : t.cols;
  const row = () => `(${cols.map((c) => (c === "id" ? String(1 + r.int(12)) : value(r))).join(", ")})`;
  switch (r.int(8)) {
    case 0: case 1: return `INSERT${or} INTO ${T} (${cols.join(", ")}) VALUES ${Array.from({ length: 1 + r.int(3) }, row).join(", ")}${!or && r.chance(0.3) ? ` ON CONFLICT DO ${r.pick(["NOTHING", `UPDATE SET c1 = ${value(r)}`])}` : ""}`;
    case 2: case 3: case 4: return `UPDATE${or} ${T} SET ${r.pick(t.cols)} = ${value(r)}${r.chance(0.3) ? `, c1 = ${r.pick(["c0", value(r)])}` : ""} WHERE ${where(r, t)}`;
    case 5: return `UPDATE${or} ${T} SET ${t.key[0]} = ${t.key[0]} + ${1 + r.int(5)} WHERE ${where(r, t)}`;
    default: return `DELETE FROM ${T} WHERE ${where(r, t)}`;
  }
}
/** A JS script that runs the statements given before it: an error is the
 *  statement's, not the script's */
const STEPS = `export default async (db) => { let bad = 0; for (const s of globalThis.__next) { try { db.exec(s); } catch (e) { if (String(e.message).includes("NO_BACKUP")) throw e; bad++; } if (s.length % 7 === 0) await null; } return bad; }`;
async function runEach(d: Db, statements: string[], o: { backup?: boolean } = {}) {
  await d.call({}, { next: statements }, STEPS);
  return d.run({ js: STEPS }, o);
}
const RUNS = Number(process.env.OP_UNDO_RUNS) || 120;
const seeds = (n: number) => (process.env.OP_UNDO_SEED ? [Number(process.env.OP_UNDO_SEED)] : Array.from({ length: n }, (_, i) => i + 1));

await test(`random scripts on random schemas: every table as before after the undo (${RUNS})`, async () => {
  const kinds: Record<string, number> = {};
  for (const seed of seeds(RUNS)) {
    const r = random(seed);
    const s = schema(r);
    const d = new Db();
    await d.app(s.sql, true);
    // (In small requests: a foreign key left broken undoes the whole one)
    for (let i = 0; i < 6; i++) await d.app(Array.from({ length: 5 }, () => change(r, r.pick(s.tables))), true);
    const before = await d.read();
    const statements = Array.from({ length: 1 + r.int(12) }, () => change(r, r.pick(s.tables)));
    const t = r.pick(s.tables);
    if (r.chance(0.2)) statements.splice(r.int(statements.length), 0, r.pick([`CREATE TABLE made (id INTEGER PRIMARY KEY AUTOINCREMENT, t REFERENCES "${t.name}")`, `ALTER TABLE "${t.name}" ADD COLUMN late TEXT DEFAULT 'd'`, `CREATE INDEX made_ix ON "${t.name}" (c0)`, `CREATE VIEW made_v AS SELECT * FROM "${t.name}"`]));
    if (r.chance(0.15)) statements.splice(r.int(statements.length), 0, r.pick([`DROP TABLE "${t.name}"`, `ALTER TABLE "${t.name}" RENAME TO renamed`, `ALTER TABLE "${t.name}" RENAME COLUMN c0 TO cc`, `ALTER TABLE "${t.name}" DROP COLUMN c1`]));
    const tell = () => `OP_UNDO_SEED=${seed}\n${s.sql.join(";\n")};\n-- script\n${statements.join(";\n")}\n`;
    const run = await runEach(d, statements);
    // (A foreign key left broken at the end fails the commit: the script's own error)
    if (!run.ok) {
      same(before, await d.read(), tell() + run.error);
      // Stopped by the script's own fault, also without its undo: a deferred
      // foreign key it broke (SQLite misses some of those at the commit)
      const bare = await runEach(d, statements, { backup: false });
      assert.ok(!bare.ok || (await d.read()).broken > before.broken, tell() + run.error);
      kinds.failed = (kinds.failed || 0) + 1;
      continue;
    }
    kinds[run.backup.kind] = (kinds[run.backup.kind] || 0) + 1;
    const undo = await d.restore(run);
    // (Only when a row pointed to no parent before)
    if (before.broken && (undo.error || undo.restored.left)) continue;
    assert.ok(undo.ok && !undo.restored.left, tell() + JSON.stringify(undo));
    const now = await d.read();
    same(before, now, tell() + JSON.stringify(undo));
  }
  console.log("     " + JSON.stringify(kinds));
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(kinds.rows > RUNS / 2 && kinds.full > 5, JSON.stringify(kinds));
});

type Rows = Record<string, string[]>;
/** Rows by the tag each has for life */
function byTag(rows: string[][], tag: (x: string[]) => string) {
  const out = new Map<string, string[][]>();
  for (const x of rows) out.set(tag(x), [...(out.get(tag(x)) || []), x]);
  return out;
}
type Tagged = ReturnType<typeof byTag>;
/** When the founder's text doesn't say that something stayed, each row the
 *  script changed or deleted is byte for byte what it was (a column it left
 *  alone: or what a visitor made of it) */
const SAID = /stays? as now|stays too/;
function whole(undo: any, B: Tagged, A: Tagged, N: Tagged, R: Tagged, tell: (why: string) => string) {
  if (SAID.test(undoneText("s", "2026-12-12T10:00", undo.restored))) return false;
  for (const [tag, was] of B) {
    // (Without the columns the script added)
    const [a, n, r] = [A, N, R].map((x) => (x.get(tag) || []).map((l) => l.slice(0, was[0].length)));
    // (Two with a tag: a copy, as of a row a visitor gave another key)
    if (was.length > 1 || a.length > 1 || n.length > 1 || String(a) === String(was)) continue;
    const ok = r.some((x) => String(x) === String(was[0]) || (a.length && n.length && was[0].every((v, i) => x[i] === v || (a[0][i] === v && x[i] === n[0][i]))));
    assert.ok(ok, tell(`${tag}: ${was} is ${r} after the undo, and the text doesn't say so`));
  }
  return true;
}
/** What rules 1 and 2 at the top of app-undo.ts give for a table, worked out
 *  apart: whether a row can't come back, whether a changed one stays, and
 *  its rows when the added ones go, and when they stay */
function ruled(t: Table, cols: string[], B: Rows, A: Rows, N: Rows) {
  const eq = (x: string[], y: string[]) => x.join("|") === y.join("|");
  const key = (x: string[]) => {
    const k = t.uk?.map((c) => x[cols.indexOf(c)]);
    return !k || k.includes("null") ? null : k.join("|");
  };
  const tag = cols.indexOf("tag");
  const now = Object.entries(N).map(([id, row]) => ({ id, was: row, row: row as string[] | null, added: false }));
  const find = (id: string, a: string[]) => (key(a) !== null ? now.find((n) => key(n.was) === key(a)) : now.find((n) => n.id === id && eq(n.was, a)));
  const back: string[][] = [];
  let refused = false, partial = false;
  const gone = new Set(Object.keys(B));
  for (const [id, a] of Object.entries(A)) {
    if (B[id] && eq(B[id], a)) { gone.delete(id); continue; }
    const from = Object.keys(B).find((x) => B[x][tag] === a[tag]);
    const n = find(id, a), whole = !!n && eq(n.was, a);
    const b = from === undefined ? null : B[from];
    if (b && from === id && (t.uk || []).every((c) => b[cols.indexOf(c)] === a[cols.indexOf(c)])) {
      // Changed
      gone.delete(id);
      if (!n || !(whole || !t.again)) { partial = true; continue; }
      if (n.was.some((x, i) => b[i] !== a[i] && x !== a[i])) partial = true;
      n.row = n.was.map((x, i) => (x === a[i] ? b[i] : x));
    } else if (b) {
      // Another key
      if (whole) n!.row = null;
      else refused = true;
    } else if (whole) n!.added = true;
  }
  for (const id of gone) back.push(B[id]);
  const rows = (stay: boolean) => [...now.flatMap((n) => (n.row && (stay || !n.added) ? [n.row] : [])), ...back];
  // (1 and 1.0 are one key to SQLite)
  const clash = (stay: boolean) => {
    const keys = rows(stay).map(key).filter((k) => k !== null).map((k) => k.replace(/\b(?:integer|real)([^|]+)/g, (_, n) => `n${Number(n)}`));
    return new Set(keys).size < keys.length;
  };
  return { refused, partial, must: back.length > 0 || refused, rows: (stay: boolean) => rows(stay).map((x) => x.join("|")).sort(), clash };
}
await test(`random scripts, then random changes by visitors and deploys that change a table: each row as the rules say, or the undo refused (${RUNS})`, async () => {
  let rows = 0, kept = 0, refused = 0, no = 0, full = 0;
  for (const seed of seeds(RUNS)) {
    const r = random(seed + 100_000);
    const plain = seed % 2 === 0;
    const s = schema(r, { plain, tag: true });
    const d = new Db();
    await d.app(s.sql, true);
    // (In small requests: a foreign key left broken undoes the whole one)
    for (let i = 0; i < 6; i++) await d.app(Array.from({ length: 5 }, () => change(r, r.pick(s.tables))), true);
    const B = await d.read();
    const statements = Array.from({ length: 1 + r.int(8) }, () => change(r, r.pick(s.tables)));
    const run = await runEach(d, statements);
    if (!run.ok || run.backup.kind !== "rows") continue;
    const A = await d.read();
    const later = Array.from({ length: 1 + r.int(8) }, () => change(r, r.pick(s.tables)));
    // Another shape (with foreign keys, a DROP TABLE would run their actions)
    const shaped = r.chance(0.4) ? r.pick(s.tables) : null;
    if (shaped) {
      const T = `"${shaped.name}"`, cols = [...(shaped.auto ? ["id"] : []), ...shaped.cols, "tag"].join(", ");
      later.push(r.pick([
        `ALTER TABLE ${T} ADD COLUMN seen DEFAULT 5`, `ALTER TABLE ${T} RENAME COLUMN c1 TO cc`, `ALTER TABLE ${T} DROP COLUMN c1`, `CREATE TRIGGER late AFTER DELETE ON ${T} BEGIN SELECT 1; END`,
        ...(plain ? [`ALTER TABLE ${T} RENAME TO renamed`, `CREATE TABLE fresh ${shaped.defs}; INSERT INTO fresh (${cols}) SELECT ${cols} FROM ${T} ORDER BY ${r.pick(["c1", "c0 DESC", "random()"])}; DROP TABLE ${T}; ALTER TABLE fresh RENAME TO ${T}`] : [])
      ]));
    }
    await d.app(later, true);
    const N = await d.read();
    const tell = () => `OP_UNDO_SEED=${seed}\n${s.sql.join(";\n")};\n-- script\n${statements.join(";\n")};\n-- later\n${later.join(";\n")}\n`;
    const undo = await d.restore(run);
    const R = await d.read();
    const changedIn = (name: string) => JSON.stringify(A.tables[name].rows) !== JSON.stringify(B.tables[name].rows);
    const other = shaped && (later.at(-1)!.startsWith("CREATE TABLE") || String(N.schema) !== String(A.schema));
    if (other && changedIn(shaped.name)) {
      assert.match(String(undo.error), /CANT_UNDO: .*(has other columns since|has a trigger added|was made again|is called renamed now)/, tell());
      same(N, R, tell());
      refused++;
      continue;
    }
    const tables = s.tables.filter((t) => !other || t !== shaped);
    const cut = (x: Read, t: Table): Rows => Object.fromEntries(Object.entries(x.tables[t.name].rows as Rows).map(([k, v]) => [k, colsOf(t).map((c) => v[x.tables[t.name].cols.indexOf(c)])]));
    const colsOf = (t: Table): string[] => B.tables[t.name].cols.filter((c: string) => c !== "g");
    const wants = tables.map((t) => ruled(t, colsOf(t), cut(B, t), cut(A, t), cut(N, t)));
    const partial = wants.some((w) => w.partial);
    if (undo.error) {
      // Rule 1 (or a constraint, or two rows that want one key)
      assert.match(undo.error, /CANT_UNDO/, tell());
      same(N, R, tell());
      assert.ok(wants.some((w) => w.refused || w.clash(partial) || (!plain && w.must)) || (!plain && /refers? to a row of|rows refer to rows of|has other columns|has a trigger/.test(undo.error)), tell() + undo.error);
      no++;
      continue;
    }
    assert.ok(!wants.some((w) => w.refused), tell() + "a row given another key was touched since: " + JSON.stringify(undo));
    if (partial) assert.equal(undo.restored.partial, true, tell() + JSON.stringify(undo));
    if (!B.broken && !A.broken && !N.broken) assert.equal(R.broken, 0, tell() + JSON.stringify([undo, N.tables, R.tables]));
    assert.deepEqual([R.settings, R.schema], [[1, 0], N.schema], tell() + JSON.stringify([R.settings, R.schema, undo.restored]));
    for (const [i, t] of tables.entries()) {
      const tags = (x: Read) => byTag(Object.values(cut(x, t)), (v) => v[colsOf(t).indexOf("tag")]);
      if (whole(undo, tags(B), tags(A), tags(N), tags(R), (why) => `${tell()}${t.name}: ${why} ${JSON.stringify(undo)}`)) full++;
      const want = wants[i].rows(undo.restored.partial);
      const got = Object.values(cut(R, t)).map((v) => v.join("|")).sort();
      rows += got.length;
      if (JSON.stringify(got) === JSON.stringify(want)) continue;
      const why = () => `${tell()}${t.name}: ${JSON.stringify({ got, want, undo: undo.restored, B: cut(B, t), A: cut(A, t), N: cut(N, t) }, null, 1)}`;
      assert.ok(!plain || wants[i].clash(undo.restored.partial), why());
      assert.ok(undo.restored.left > 0, why());
      const may = new Set([...want, ...Object.values(cut(N, t)).map((v) => v.join("|"))]);
      for (const x of got) if (!may.has(x)) assert.fail(`${why()}\n${x}: neither the rule's nor a row as it was`);
      kept++;
    }
  }
  console.log(`     ${rows} rows compared; ${refused} undos refused for a table's shape, ${no} for rows; ${full} tables wholly back; in ${kept} more rows stayed as they were`);
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(refused > RUNS / 20 && no > 0 && full > RUNS / 5);
});

// ---------- Whose values ----------

await test("rows deleted and added again: a value never lands in another row, and a row whose key changed is never lost", async () => {
  const rows = async (d: Db, q: string) => (await d.app([q]))[0].map((r: any) => Object.values(r).join(" "));
  // SQLite gives bob's rowid to cas
  for (const key of ["TEXT PRIMARY KEY", "TEXT NOT NULL UNIQUE"]) {
    let d = await db(`CREATE TABLE s (email ${key}, phone, plan)`, "INSERT INTO s VALUES ('ann', '111', 'free'), ('bob', '222', 'pro')");
    let run = await d.run("DELETE FROM s WHERE email = 'bob'; INSERT INTO s VALUES ('cas', '333', 'free')");
    await d.app(["UPDATE s SET phone = '999' WHERE email = 'cas'"]);
    let undo = (await d.restore(run)).restored;
    assert.deepEqual(await rows(d, "SELECT * FROM s ORDER BY email"), ["ann 111 free", "bob 222 pro", "cas 999 free"]);
    assert.deepEqual([undo.back, undo.left, undo.tables[0].ids], [1, 1, ["cas"]]);
    // The whole table loaded again in another order: one sale since, and nothing goes back
    d = await db(`CREATE TABLE products (id ${key}, name, stock)`, "INSERT INTO products VALUES ('a', 'Apple', 10), ('b', 'Bread', 20), ('c', 'Cheese', 30)");
    run = await d.run("DELETE FROM products; INSERT INTO products VALUES ('c', 'Cheese', 30), ('b', 'Bread', 25), ('a', 'Apple', 10)");
    await d.app(["UPDATE products SET stock = stock - 1 WHERE id = 'c'"]);
    await refused(d, run, /products: 1 row \(c\) can't come back, their key or another unique value is taken/);
    await d.app(["UPDATE products SET stock = stock + 1 WHERE id = 'c'"]);
    undo = (await d.restore(run)).restored;
    assert.deepEqual(await rows(d, "SELECT * FROM products ORDER BY id"), ["a Apple 10", "b Bread 20", "c Cheese 30"]);
    assert.equal(undo.left, 0);
  }
  for (const [key, end] of [["INTEGER PRIMARY KEY", ""], ["INTEGER PRIMARY KEY AUTOINCREMENT", ""], ["INTEGER PRIMARY KEY", " WITHOUT ROWID"], ["INTEGER NOT NULL UNIQUE", ""]]) {
    const start = () => db(`CREATE TABLE c (code ${key}, name, amount)${end}`, "INSERT INTO c VALUES (7, 'Ann', 500), (8, 'Eve', 1)");
    const all = (d: Db) => rows(d, "SELECT * FROM c ORDER BY code");
    for (const script of ["UPDATE c SET code = 107 WHERE code = 7", "INSERT INTO c SELECT 107, name, amount FROM c WHERE code = 7; DELETE FROM c WHERE code = 7"]) {
      // The old key is in use: the row stays under its new one
      let d = await start();
      let run = await d.run(script);
      await d.app(["INSERT INTO c VALUES (7, 'Bob', 3)"]);
      await refused(d, run, /c: 1 row \(7\) can't come back, their key or another unique value is taken/);
      d = await start();
      run = await d.run(script);
      const undo = (await d.restore(run)).restored;
      assert.deepEqual([await all(d), undo.left], [["7 Ann 500", "8 Eve 1"], 0]);
    }
    // Its key changed by the script and again since, or another value
    for (const change of ["code = 207", "amount = 600"]) {
      const d = await start();
      const run = await d.run("UPDATE c SET code = 107 WHERE code = 7; INSERT INTO c VALUES (7, 'Carl', 2)");
      await d.app([`UPDATE c SET ${change} WHERE code = 107`]);
      await refused(d, run, /c: 1 row \(107\) can't come back, changed or deleted since under their new key/);
    }
    // Under the same key, but another row
    const d = await start();
    const run = await d.run("DELETE FROM c WHERE code = 7; INSERT INTO c VALUES (7, 'Carl', 2)");
    await d.app(["UPDATE c SET amount = 3 WHERE code = 7"]);
    await refused(d, run, /c: 1 row \(7\) can't come back, their key/);
  }
});

await test("6,000 rows deleted and loaded again in another order, or given new keys: quick, and undone", async () => {
  const fill = "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 6000) INSERT INTO p SELECT ";
  const lines: string[] = [];
  for (const [key, end, id, shift] of [["INTEGER PRIMARY KEY", "", "i", "id + 10000"], ["TEXT PRIMARY KEY", "", "'p' || i", "'x' || id"], ["TEXT PRIMARY KEY", " WITHOUT ROWID", "'p' || i", "'x' || id"], ["TEXT", "", "'p' || i", "'x' || id"]]) {
    const d = await db(`CREATE TABLE p (id ${key}, name, price)${end}`, "CREATE TABLE hold (id, name, price)", `${fill}${id}, 'name ' || i, i FROM c`, `INSERT INTO hold SELECT id, name, price + (id LIKE '%7') FROM p`);
    const all = async () => (await d.app(["SELECT group_concat(id || name || price) AS s FROM (SELECT * FROM p ORDER BY id)"]))[0][0].s;
    const before = await all();
    for (const script of ["DELETE FROM p; INSERT INTO p SELECT * FROM hold ORDER BY name DESC", `UPDATE p SET id = ${shift}`]) {
      const run = await d.run(script);
      const ms = d.last.ms;
      assert.deepEqual([run.ok, run.backup.kind], [true, "rows"], JSON.stringify(run));
      const undo = await d.restore(run);
      lines.push(`${key}${end}, ${script.slice(0, 6)}: ${run.backup.rows} rows, ${ms} ms, undone in ${d.last.ms} ms`);
      assert.deepEqual([undo.restored?.left, (await all()) === before], [0, true], JSON.stringify(undo));
    }
  }
  console.log("     " + lines.join("\n     "));
});

/** Each row has a tag for life, and each value names the tag of the row it
 *  was written for. Keys are few, so they are freed and used again. */
const KINDS = [
  { def: "k INTEGER PRIMARY KEY", num: true }, { def: "k INTEGER PRIMARY KEY AUTOINCREMENT", num: true }, { def: "k TEXT PRIMARY KEY" }, { def: "k TEXT NOT NULL UNIQUE" }, { def: "k TEXT" },
  { def: "k TEXT PRIMARY KEY", end: " WITHOUT ROWID" }, { def: "k INTEGER PRIMARY KEY", end: " WITHOUT ROWID" }, { def: "k TEXT COLLATE NOCASE NOT NULL UNIQUE" }, { def: "k INTEGER NOT NULL UNIQUE" },
  { def: "k TEXT, j DEFAULT 1", end2: ", PRIMARY KEY (k, j)", end: " WITHOUT ROWID" }, { def: "k TEXT NOT NULL", end2: "", index: true }, { def: "k INTEGER PRIMARY KEY, u UNIQUE", num: true, second: true }
] as { def: string; num?: boolean; end?: string; end2?: string; index?: boolean; second?: boolean }[];
await test(`random deletes, inserts, reloads, new keys and REPLACE, by the script and by visitors: no value in another row, no row lost (${RUNS * 2})`, async () => {
  let left = 0, full = 0, untouched = 0, no = 0;
  for (const seed of seeds(RUNS * 2)) {
    const r = random(seed + 500_000);
    const kind = KINDS[seed % KINDS.length];
    const number = /INTEGER/.test(kind.def);
    const key = () => (number ? String(1 + r.int(9)) : `'${r.pick(["a", "b", "c", "d", "e", "A", "B"])}'`);
    let tags = 0, values = 0;
    const tag = (who: string) => who + ++tags;
    const insert = (who: string) => {
      const t = tag(who), free = kind.num && r.chance(0.4);
      return `INSERT${r.pick(["", "", " OR REPLACE", " OR IGNORE"])} INTO t (${free ? "" : "k, "}${kind.second ? "u, " : ""}tag, v, w) VALUES (${free ? "" : (/TEXT PRIMARY KEY$/.test(kind.def) && !kind.end && r.chance(0.2) ? "NULL" : key()) + ", "}${kind.second ? 1 + r.int(9) + ", " : ""}'${t}', '${t}:${++values}', '${t}:${++values}')`;
    };
    const some = () => r.pick([`k = ${key()}`, `k = ${key()}`, `k > ${key()}`, `k IN (${key()}, ${key()})`, "1"]);
    const reload = (cols: string, by: string) => [`INSERT INTO hold SELECT k, ${kind.second ? "u" : "NULL"}, tag, v, w FROM t`, "DELETE FROM t", `INSERT OR IGNORE INTO t (${cols}) SELECT ${cols} FROM hold ORDER BY ${by}`, "DELETE FROM hold"];
    const cols = `k, ${kind.second ? "u, " : ""}tag, v, w`;
    const step = (who: string): string[] => {
      switch (r.int(12)) {
        case 0: case 1: case 2: return [insert(who)];
        case 3: return [`DELETE FROM t WHERE ${some()}`, insert(who)];
        case 4: return [`DELETE FROM t WHERE ${some()}`];
        case 5: case 6: case 7: return [`UPDATE t SET ${r.pick(["v", "w"])} = tag || ':${++values}' WHERE ${some()}`];
        case 8: return [`UPDATE${r.pick(["", " OR REPLACE", " OR IGNORE"])} t SET k = ${number ? r.pick(["k + 100", "k + 1", "k - 1", key()]) : r.pick(["k || 'x'", key()])} WHERE ${some()}`];
        case 9: return number ? ["UPDATE t SET k = -k WHERE k IN (1, 2)", "UPDATE t SET k = 3 + k WHERE k < 0"] : ["UPDATE t SET k = 't' WHERE k = 'a'", "UPDATE t SET k = 'a' WHERE k = 'b'", "UPDATE t SET k = 'b' WHERE k = 't'"];
        case 10: return reload(kind.num && r.chance(0.3) ? cols.slice(3) : cols, r.pick(["k DESC", "v", "tag DESC"]));
        default: return kind.second ? [`UPDATE OR IGNORE t SET u = ${1 + r.int(9)} WHERE ${some()}`] : [`INSERT OR IGNORE INTO t (${cols}) SELECT ${number ? "k + 10" : "k || 'y'"}, tag, v, w FROM t WHERE ${some()}`, `DELETE FROM t WHERE k ${number ? "< 10" : "NOT LIKE '%y'"}`];
      }
    };
    const setup = [`CREATE TABLE t (${kind.def}, tag, v, w${kind.end2 || ""})${kind.end || ""}`, ...(kind.index ? ["CREATE UNIQUE INDEX t_k ON t (k)"] : []), "CREATE TABLE hold (k, u, tag, v, w)", ...Array.from({ length: 2 + r.int(6) }, () => insert("b")), ...(r.chance(0.3) ? step("b") : [])];
    const d = new Db();
    for (const s of setup) await d.app([s], true);
    type Row = { tag: string; v: string; w: string; key: string; all: string };
    const read = async (): Promise<Row[]> => (await d.app([`SELECT tag, v, w, coalesce(k, 'null')${kind.second ? " || ' ' || coalesce(u, 'null')" : ""} AS key FROM t ORDER BY tag, v, w, key`]))[0].map((x: any) => ({ ...x, all: Object.values(x).join("|") }));
    const B = await read();
    const script = Array.from({ length: 1 + r.int(4) }, () => step("s")).flat();
    const run = await runEach(d, script);
    const A = await read();
    const later = r.chance(0.2) ? [] : Array.from({ length: 1 + r.int(4) }, () => step("n")).flat();
    for (const s of later) await d.app([s], true);
    const N = await read();
    const undo = run.ok ? await d.restore(run) : run;
    const R = await read();
    const tell = (why: string) => `${why}\nOP_UNDO_SEED=${seed}\n${setup.join(";\n")};\n-- script\n${script.join(";\n")};\n-- later\n${later.join(";\n")}\n${JSON.stringify({ B: B.map((x) => x.all), A: A.map((x) => x.all), N: N.map((x) => x.all), R: R.map((x) => x.all), undo }, null, 1)}`;
    assert.equal(run.ok, true, tell("the script"));
    if (run.backup.kind !== "rows") { full++; continue; }
    if (undo.error) {
      assert.ok(later.length && /CANT_UNDO/.test(undo.error) && JSON.stringify(R) === JSON.stringify(N), tell("refused"));
      no++;
      continue;
    }
    if (!later.length) {
      untouched++;
      assert.deepEqual([R, undo.restored.left], [B, 0], tell("nothing since: all as before"));
    }
    const has = (l: Row[], f: (x: Row) => boolean) => l.some(f);
    for (const x of R) for (const v of [x.v, x.w]) assert.ok(v.startsWith(x.tag + ":"), tell(`${x.all}: ${v} is another row's`));
    for (const x of N) {
      const was = A.filter((a) => a.tag === x.tag);
      if (x.tag[0] === "n") assert.ok(has(R, (y) => y.all === x.all), tell(`${x.all}: a visitor's own row changed`));
      else if (has(B, (b) => b.tag === x.tag)) assert.ok(has(R, (y) => y.tag === x.tag), tell(`${x.all}: lost`));
      for (const c of ["v", "w"] as const) if (was.length && !has(was, (a) => a[c] === x[c])) assert.ok(has(R, (y) => y.tag === x.tag && y[c] === x[c]), tell(`${x.all}: what a visitor saved is gone`));
    }
    for (const b of B) if (!has(R, (y) => y.tag === b.tag)) assert.ok(has(A, (a) => a.tag === b.tag), tell(`${b.all}: not back, and not told`));
    const own = (l: Row[]) => byTag(l.map((x) => [x.tag, x.key, x.v, x.w]), (x) => x[0]);
    whole(undo, own(B), own(A), own(N), own(R), tell);
    left += undo.restored.left;
  }
  console.log(`     ${untouched} with nothing since, ${full} full copies, ${no} refused, ${left} rows left as they were`);
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(left > RUNS / 8 && no > RUNS / 8 && full < RUNS / 4);
});

// ---------- Across tables ----------

await test("what a script moved to another table or column is never lost, and nobody gets another one's rows", async () => {
  const rows = async (d: Db, q: string) => (await d.app([q]))[0].map((r: any) => Object.values(r).join(" "));
  // Old orders to an archive; a new order takes the number
  for (const arch of ["INSERT INTO arch SELECT * FROM orders", "CREATE TABLE arch2 AS SELECT * FROM orders"]) {
    const d = await db("CREATE TABLE orders (id INTEGER PRIMARY KEY, what)", "CREATE TABLE arch (id INTEGER, what)", "INSERT INTO orders VALUES (1, 'cup'), (2, 'hat')");
    const run = await d.run(arch + "; DELETE FROM orders");
    await d.app(["INSERT INTO orders (what) VALUES ('new')"]);
    await refused(d, run, /orders: 1 row \(1\) can't come back, their key or another unique value is taken/);
    await d.app(["DELETE FROM orders"]);
    assert.equal((await d.restore(run)).restored.left, 0);
    assert.deepEqual(await rows(d, "SELECT * FROM orders"), ["1 cup", "2 hat"]);
  }
  // The same person signs up again
  let d = await db("CREATE TABLE subs (email UNIQUE, since)", "CREATE TABLE old_subs (email, since)", "INSERT INTO subs VALUES ('a@x.io', 2020), ('b@x.io', 2021)");
  let run = await d.run("INSERT INTO old_subs SELECT * FROM subs; DELETE FROM subs");
  await d.app(["INSERT INTO subs VALUES ('a@x.io', 2026)"]);
  await refused(d, run, /subs: 1 row \(a@x\.io\) can't come back, their key or another unique value is taken/);
  // A value copied to another table, a new table or a new column, and emptied
  for (const [key, copy, where] of [
    ["INTEGER PRIMARY KEY", "INSERT INTO addr SELECT id, address FROM cust", "addr WHERE cust = 1"], ["INTEGER PRIMARY KEY", "CREATE TABLE addr2 AS SELECT id AS cust, address FROM cust", "addr2 WHERE cust = 1"], ["INTEGER PRIMARY KEY", "ALTER TABLE cust ADD COLUMN addr; UPDATE cust SET addr = address", "cust WHERE id = 1"],
    ["TEXT PRIMARY KEY", "INSERT INTO addr SELECT id, address FROM cust", "addr WHERE cust = '1'"]
  ]) {
    for (const since of ["seen = 1", "address = 'New 1'"]) {
      d = await db(`CREATE TABLE cust (id ${key}, address, seen DEFAULT 0)`, "CREATE TABLE addr (cust, address)", "INSERT INTO cust (id, address) VALUES (1, 'Dam 1'), (2, 'Dam 2')");
      run = await d.run(copy + "; UPDATE cust SET address = NULL");
      await d.app([`UPDATE cust SET ${since} WHERE id = 1`]);
      const undo = (await d.restore(run)).restored;
      const stays = /INTEGER/.test(key) || since !== "seen = 1";
      assert.deepEqual(await rows(d, "SELECT coalesce(address, '-') AS a FROM cust ORDER BY id"), [since !== "seen = 1" ? "New 1" : stays ? "-" : "Dam 1", "Dam 2"], copy + since);
      assert.equal(undo.partial, stays, JSON.stringify(undo));
      if (stays) assert.equal((await d.app([`SELECT ${where.startsWith("cust") ? "addr" : "address"} AS a FROM ${where}`]))[0][0].a, "Dam 1", copy);
      else assert.deepEqual(await rows(d, "SELECT * FROM addr"), []);
      if (/CREATE/.test(copy)) assert.deepEqual([undo.stayed, undo.removed], [["addr2"], []]);
      if (/ALTER/.test(copy)) assert.deepEqual([undo.stayed, undo.columns], [["cust.addr"], []]);
    }
  }
  // The newest customer deleted, or given another number; the next one who
  // signs up gets the old one
  for (const [ref, script] of [
    ["REFERENCES cust (id) ON DELETE CASCADE", "DELETE FROM cust WHERE id = 2"], ["REFERENCES cust (id) ON DELETE SET NULL", "DELETE FROM cust WHERE id = 2"], ["REFERENCES cust (id) ON UPDATE CASCADE", "UPDATE cust SET id = 102 WHERE id = 2"],
    ["", "DELETE FROM cust WHERE id = 2"], ["", "UPDATE ord SET cust = NULL WHERE cust = 2; DELETE FROM cust WHERE id = 2"], ["", "UPDATE cust SET id = 102 WHERE id = 2; UPDATE ord SET cust = 102 WHERE cust = 2"]
  ]) {
    d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY, name)", `CREATE TABLE ord (id INTEGER PRIMARY KEY, cust INTEGER ${ref}, what)`, "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob')", "INSERT INTO ord VALUES (1, 1, 'cup'), (2, 2, 'hat')");
    run = await d.run(script);
    await d.app([script.includes("102") ? "INSERT INTO cust VALUES (2, 'Cas')" : "INSERT INTO cust (name) VALUES ('Cas')"]);
    await refused(d, run, /cust: 1 row \(2\) can't come back, their key or another unique value is taken/);
  }
  // A number the script used isn't given out again
  d = await db("CREATE TABLE cust (id INTEGER PRIMARY KEY AUTOINCREMENT, name)", "CREATE TABLE ord (cust, what)", "INSERT INTO cust (name) VALUES ('Ann')");
  run = await d.run("INSERT INTO cust (name) VALUES ('bot')");
  await d.app(["INSERT INTO ord VALUES (2, 'hat')"]);
  await d.restore(run);
  await d.app(["INSERT INTO cust (name) VALUES ('Cas')"]);
  assert.deepEqual(await rows(d, "SELECT id, name FROM cust ORDER BY id"), ["1 Ann", "3 Cas"]);
});

/** Parents and children with a tag for life. Each value names the tag it was
 *  written for, also where a script copies or moves it, and each child the
 *  tag of its parent. */
await test(`random scripts that copy and move rows and values across tables: each value is still somewhere, and none under another row or parent (${RUNS * 2})`, async () => {
  let full = 0, no = 0, partial = 0, done = 0, four = 0;
  for (const seed of seeds(RUNS * 2)) {
    const r = random(seed + 900_000);
    const number = r.chance(0.7);
    const key = r.pick(number ? ["INTEGER PRIMARY KEY", "INTEGER PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT", "INTEGER NOT NULL UNIQUE"] : ["TEXT PRIMARY KEY", "TEXT NOT NULL UNIQUE", "TEXT COLLATE NOCASE NOT NULL UNIQUE"]);
    const without = /PRIMARY KEY$/.test(key) && r.chance(0.2) ? " WITHOUT ROWID" : "";
    const fk = r.pick(["", "", "REFERENCES p (k) ON DELETE CASCADE ON UPDATE CASCADE", "REFERENCES p (k) ON DELETE SET NULL ON UPDATE CASCADE", "REFERENCES p (k) ON DELETE SET NULL ON UPDATE SET NULL"]);
    const k = () => (number ? String(1 + r.int(7)) : `'${r.pick(["a", "b", "c", "d", "e", "A"])}'`);
    let tags = 0, values = 0;
    const val = (tag: string) => `${tag} || ':${++values}'`;
    const which = (c = "k") => r.pick([`${c} = ${k()}`, `${c} = ${k()}`, `${c} > ${k()}`, "1"]);
    const parent = (who: string) => { const t = `'${who}${++tags}'`; return `INSERT${r.pick(["", " OR IGNORE"])} INTO p (k, email, tag, v, w) VALUES (${k()}, '${r.pick(["x", "y", "z", "q", "s"])}@x.io', ${t}, ${val(t)}, ${val(t)})`; };
    const child = (who: string) => { const t = `'${who}${++tags}'`; return `INSERT INTO c (p, ptag, tag, v) SELECT k, tag, ${t}, ${val(t)} FROM p WHERE ${which()} ORDER BY k LIMIT 1`; };
    const common = (who: string): string[] => r.pick([
      () => [parent(who)], () => [parent(who)], () => [child(who)], () => [child(who)],
      () => [`UPDATE p SET ${r.pick(["v", "w"])} = ${val("tag")} WHERE ${which()}`], () => [`UPDATE p SET seen = ${++values} WHERE ${which()}`], () => [`UPDATE c SET v = ${val("tag")} WHERE ${which("p")}`],
      () => [`DELETE FROM p WHERE ${which()}`], () => [`DELETE FROM c WHERE ${which("p")}`]
    ])();
    let made = 0;
    const both = (set: (c: string) => string[]) => [...set("k").map((q) => `UPDATE OR IGNORE p SET ${q}`), ...(fk ? [] : set("p").map((q) => `UPDATE c SET ${q}`))];
    const keys = (): string[] => {
      if (!number) return both((c) => [`${c} = 't' WHERE ${c} = 'a'`, `${c} = 'a' WHERE ${c} = 'b'`, `${c} = 'b' WHERE ${c} = 't'`]);
      const a = 1 + r.int(6), t = `'s${++tags}'`;
      return r.pick([
        () => both((c) => [`${c} = ${c} + 100`]),
        () => both((c) => [`${c} = -${c}`, `${c} = 1 - ${c}`]),
        () => both((c) => [`${c} = -1 WHERE ${c} = ${a}`, `${c} = ${a} WHERE ${c} = ${a + 1}`, `${c} = ${a + 1} WHERE ${c} = -1`]),
        // One deleted and the gap closed; the last one's number given again
        () => [`DELETE FROM p WHERE k = ${a}`, ...both((c) => Array.from({ length: 7 - a }, (_, i) => `${c} = ${c} - 1 WHERE ${c} = ${a + i + 1}`))],
        () => [`INSERT OR REPLACE INTO p (k, email, tag, v, w) VALUES ((SELECT MAX(k) FROM p), 'new@x.io', ${t}, ${val(t)}, ${val(t)})`],
        () => ["DELETE FROM p WHERE k = (SELECT MAX(k) FROM p)", `INSERT INTO p (k, email, tag, v, w) VALUES ((SELECT coalesce(MAX(k), 0) + 1 FROM p), 'new@x.io', ${t}, ${val(t)}, ${val(t)})`]
      ])();
    };
    const script = (): string[] => {
      const w = which(), n = ++made;
      return r.pick([
        () => common("s"), () => common("s"),
        // Copied and deleted: to the archive, or one made for it
        () => [`INSERT INTO arch (k, tag, v, w) SELECT k, tag, v, w FROM p WHERE ${w}`, `DELETE FROM p WHERE ${w}`],
        () => [`CREATE TABLE made${n} AS SELECT k, tag, v, w FROM p WHERE ${w}`, `DELETE FROM p WHERE ${w}`],
        () => [`INSERT INTO arch (k, tag, v, w) SELECT p, tag, v, NULL FROM c WHERE ${w.replace("k", "p")}`, `DELETE FROM c WHERE ${w.replace("k", "p")}`],
        // A value moved to another table, a new table or a new column
        () => [`INSERT INTO arch (k, tag, v) SELECT k, tag, v FROM p WHERE ${w}`, `UPDATE p SET v = NULL WHERE ${w}`],
        () => [`CREATE TABLE made${n} AS SELECT k, tag, w AS v, NULL AS w FROM p`, "UPDATE p SET w = NULL"],
        () => [`ALTER TABLE p ADD COLUMN more${n}`, `UPDATE p SET more${n} = v, v = NULL WHERE ${w}`],
        // Other keys, and the children with them
        keys, keys, keys,
        // Loaded again
        () => [`INSERT INTO arch (k, email, seen, tag, v, w) SELECT k, email, seen, tag, v, w FROM p`, ...(fk ? [] : ["DELETE FROM p", "INSERT OR IGNORE INTO p (k, email, seen, tag, v, w) SELECT k, email, seen, tag, v, w FROM arch WHERE email IS NOT NULL ORDER BY tag DESC"]), "DELETE FROM arch WHERE email IS NOT NULL"]
      ])();
    };
    const setup = [`CREATE TABLE p (k ${key}, email TEXT${r.chance(0.5) ? " UNIQUE" : ""}, seen, tag, v, w)${without}`, `CREATE TABLE c (id INTEGER PRIMARY KEY${r.chance(0.3) ? " AUTOINCREMENT" : ""}, p ${number ? "INTEGER" : "TEXT"} ${fk}, ptag, tag, v)`, "CREATE TABLE arch (k, email, seen, tag, v, w)", ...Array.from({ length: 4 + r.int(5) }, () => parent("b")), ...Array.from({ length: 2 + r.int(4) }, () => child("b"))];
    const d = new Db();
    for (const s of setup) await d.app([s], true);
    type Cell = { in: string; tag: string; value: string };
    const read = async () => {
      const all = await d.read();
      const cells: Cell[] = [], keys = new Map<string, string>(), children: { key: string; ptag: string; tag: string }[] = [];
      for (const [name, t] of Object.entries(all.tables)) {
        const rows = (await d.app([`SELECT * FROM "${name}"`]))[0] as Record<string, any>[];
        for (const x of rows) {
          for (const [c, v] of Object.entries(x)) if (typeof v === "string" && /^[bsn]\d+:\d+$/.test(v)) cells.push({ in: `${name}.${c}`, tag: String(x.tag), value: v });
          if (name === "p") keys.set(String(x.k), String(x.tag));
          if (name === "c" && x.p !== null) children.push({ key: String(x.p), ptag: String(x.ptag), tag: String(x.tag) });
        }
        void t;
      }
      const wrong = children.filter((x) => keys.has(x.key) && keys.get(x.key) !== x.ptag);
      return { all, keys, children, cells, values: new Set(cells.map((x) => x.value)), wrong };
    };
    const B = await read();
    const steps = Array.from({ length: 1 + r.int(3) }, script).flat();
    const run = await runEach(d, steps);
    const A = await read();
    const later = r.chance(0.1) ? [] : Array.from({ length: 2 + r.int(5) }, () => common("n")).flat();
    const shaped = r.chance(0.12) ? r.pick(["p", "c"]) : "";
    if (shaped) later.push(r.pick([`ALTER TABLE ${shaped} RENAME COLUMN v TO vv`, `ALTER TABLE ${shaped} ADD COLUMN seen2 DEFAULT 5`, `ALTER TABLE ${shaped} ADD COLUMN vv; UPDATE ${shaped} SET vv = v; ALTER TABLE ${shaped} DROP COLUMN v`, `CREATE TRIGGER late AFTER DELETE ON ${shaped} BEGIN SELECT 1; END`]));
    for (const s of later) await d.app([s], true);
    const N = await read();
    const undo = run.ok ? await d.restore(run) : run;
    const R = await read();
    const tell = (why: string) => `${why}\nOP_UNDO_SEED=${seed}\n${setup.join(";\n")};\n-- script\n${steps.join(";\n")};\n-- later\n${later.join(";\n")}\n${JSON.stringify({ B: content(B.all), A: content(A.all), N: content(N.all), R: content(R.all), undo })}`;
    assert.equal(run.ok, true, tell("the script"));
    if (run.backup.kind !== "rows") { full++; continue; }
    const rowsOf = (x: typeof B, t: string) => Object.entries(x.all.tables[t].rows as Rows).map(([id, v]) => [t === "c" ? id : "", ...v]);
    if (shaped && String(content(B.all)[shaped].rows) !== "" && JSON.stringify(rowsOf(A, shaped)) !== JSON.stringify(rowsOf(B, shaped))) {
      assert.match(String(undo.error), new RegExp(`CANT_UNDO: (.*; )?${shaped} has (other columns|a trigger)`), tell("another shape"));
    }
    // Rule 4, worked out apart: whose key it was, and which children aren't as
    // the script left them
    const low = (k: string) => k.toLowerCase();
    // (a and A count as one key, as in the undo; A that became a changed)
    const at = (x: typeof B) => { const m = new Map<string, string>(); for (const [k, t] of [...x.keys].sort()) m.set(low(k), (m.get(low(k)) || "") + k + ":" + t + " "); return m; };
    const [was, is] = [at(B), at(A)];
    const left = new Set(rowsOf(A, "c").map(String));
    const tagAt = A.all.tables.c.cols.indexOf("tag") + 1;
    const since = new Set(rowsOf(N, "c").filter((x) => !left.has(String(x))).map((x) => x[tagAt]));
    const enc = (t: string) => "t" + Buffer.from(t).toString("hex").toUpperCase();
    const mixed = fk ? N.children.filter((x) => was.get(low(x.key)) !== is.get(low(x.key)) && since.has(enc(x.tag))) : [];
    if (mixed.length) assert.match(String(undo.error), /CANT_UNDO/, tell(`${mixed[0].tag}: refers to a key that was another row's`));
    if (undo.error) {
      assert.ok(later.length && /CANT_UNDO/.test(undo.error), tell("refused"));
      if (/CANT_UNDO: c: [^;]* refers? to a row of p[^;]*(\n|$)/.test(undo.error)) {
        // (Or a row the script added, with rule 2)
        assert.ok(mixed.length || N.children.some((x) => x.tag.startsWith("s")), tell("refused for rule 4 without need"));
        four++;
      }
      same(N.all, R.all, tell("refused"));
      no++;
      continue;
    }
    for (const t of ["p", "c"]) {
      const own = (x: typeof B) => byTag(rowsOf(x, t), (v) => v[x.all.tables[t].cols.indexOf("tag") + 1]);
      if (t !== shaped) whole(undo, own(B), own(A), own(N), own(R), tell);
    }
    if (!later.length) same(B.all, R.all, tell("nothing since: all as before"));
    for (const x of R.cells) assert.ok(x.value.startsWith(x.tag + ":"), tell(`${x.value} is in ${x.in} of ${x.tag}`));
    // (Not seen: a parent the script left alone, replaced by visitors; and,
    // with no foreign key declared, a child saved since)
    for (const x of R.wrong) assert.ok(N.wrong.some((y) => y.tag === x.tag) || (was.get(low(x.key)) === is.get(low(x.key)) && /^[^ ]*:([^ ]*) $/.exec(is.get(low(x.key)) || "")?.[1] === x.ptag) || (!fk && since.has(enc(x.tag))), tell(`${x.tag}: under another parent`));
    for (const v of N.values) if (B.values.has(v) || !A.values.has(v)) assert.ok(R.values.has(v), tell(`${v}: lost`));
    for (const v of B.values) if (!A.values.has(v) && !R.values.has(v)) assert.ok(undo.restored.left > 0, tell(`${v}: not back, and not told`));
    if (undo.restored.partial) {
      partial++;
      for (const v of N.values) assert.ok(R.values.has(v) || N.cells.some((x) => x.value === v && R.cells.some((y) => y.tag === x.tag && y.in === x.in)), tell(`${v}: removed by a partial undo`));
    } else done++;
  }
  console.log(`     ${done} undone, ${partial} in part, ${no} refused (${four} for rule 4 alone), ${full} full copies`);
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(done > RUNS / 5 && partial > RUNS / 12 && no > RUNS / 8 && four > RUNS / 30);
});

// ---------- Generated databases: what it costs ----------

for (const [many, total, extra] of [[120, 70_000, 300], [500, 100_000, 250]]) await test(`${many} tables, ${total} rows and then twice as many, over 50 MB: a one-row script has its undo, at the cost of the change`, async () => {
  const d = new Db();
  const tables = Array.from({ length: many }, (_, i) => "app_" + i);
  await d.app(tables.flatMap((t, i) => [
    `CREATE TABLE ${t} (id INTEGER PRIMARY KEY AUTOINCREMENT, ref INTEGER${i ? ` REFERENCES app_${i - 1} (id) ON DELETE SET NULL` : ""}, email TEXT, status TEXT, amount REAL, body TEXT, at TEXT)`,
    `CREATE INDEX ${t}_ref ON ${t} (ref)`,
    `CREATE INDEX ${t}_email ON ${t} (email)`
  ]));
  // (As a script on preview: the app's own writes have a limit a second)
  const fill = async (rows: number, bytes: number) => {
    const out = await d.run(tables.map((t, i) => `WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${Math.floor(rows / many) + (i < rows % many ? 1 : 0)}) INSERT INTO ${t} (ref, email, status, amount, body, at) SELECT NULL, 'user' || i || '@example.com', 'open', i * 1.5, printf('%.*c', ${bytes}, 'x'), '2026-12-12T00:00:00Z' FROM c`).join("; "), { backup: false });
    assert.equal(out.ok, true, JSON.stringify(out));
  };
  await fill(total, 85);
  d.counting = true;
  const count = () => d.call({}, { count: true });
  const lines: string[] = [];
  const measure = async (label: string, script: (v: number) => string | { js: string }) => {
    const plain = await d.run(script(++nth), { backup: false });
    assert.equal(plain.ok, true, JSON.stringify(plain));
    const without = d.last.ms;
    const base = await d.read(true);
    await count();
    const run = await d.run(script(++nth));
    const ms = d.last.ms;
    assert.equal(run.ok, true, JSON.stringify(run));
    const cost = run.backup.kind === "rows" && typeof script(0) === "string" ? await count() : null;
    assert.notDeepEqual((await d.read(true)).tables, base.tables);
    await count();
    const undo = await d.restore(run);
    const undoMs = d.last.ms;
    assert.deepEqual([undo.ok, undo.restored.back, undo.restored.left], [true, run.backup.rows, 0], JSON.stringify(undo));
    const undoCost = await count();
    const now = await d.read(true);
    assert.deepEqual([now.tables, now.seq, now.schema], [base.tables, base.seq, base.schema], label);
    lines.push(`${label}: ${without} ms without its undo, ${ms} ms with; undone in ${undoMs} ms${cost ? `. Rows written ${cost.written} (read ${cost.read}), by the undo ${undoCost.written} (read ${undoCost.read})` : ""}`);
    return { run, ms, undoMs, cost };
  };
  const size = async () => Math.round((await d.call({}, {})).size / 1048576) + " MB";
  const oneRow = (v: number) => `UPDATE app_50 SET status = 's${v}' WHERE id = 7`;
  const one = await measure(`${await size()}, one row`, oneRow);
  if (many > 120) {
    await fill(total, extra);
    const big = await measure(`${await size()}, one row`, oneRow);
    assert.ok(one.cost.written < 5 * many && big.cost.written < 5 * many, "four triggers a table and the rows changed, not the database");
    return console.log("     " + lines.join("\n     "));
  }
  await measure(`${await size()}, 2,000 rows`, (v) => [1, 2, 3, 4].map((t) => `UPDATE app_${t} SET status = 's${v}' WHERE id <= 500`).join("; "));
  await measure(`${await size()}, 2,000 updates of one row each, in JS`, (v) => ({ js: `export default async (db) => { for (let i = 0; i < 2000; i++) db.exec("UPDATE app_" + (i % 100) + " SET status = ? WHERE id = ?", "s${v}", 1 + (i % 500)); }` }));
  await measure(`${await size()}, 19,000 rows`, (v) => Array.from({ length: 38 }, (_, t) => `UPDATE app_${t} SET status = 's${v}' WHERE id <= 500`).join("; "));
  // A full copy of it, as it would be with a higher limit
  const before = await d.read(true);
  d.limits = { ...MAXED, rows: undefined, maxBytes: 1e9 };
  await count();
  const copy = await d.run(oneRow(0));
  assert.equal(copy.backup.kind, "full");
  const copyMs = d.last.ms;
  lines.push(`${await size()}, one row with a full copy: ${copyMs} ms, rows written ${(await count()).written}`);
  await d.restore(copy);
  assert.deepEqual((await d.read(true)).tables, before.tables);
  d.limits = MAXED;
  const all = await d.run("UPDATE app_1 SET status = 'y'; " + tables.map((t) => `UPDATE ${t} SET status = 'z'`).join("; "));
  assert.match(all.error, /NO_BACKUP: it changes more than 20000 rows/);
  await fill(total, extra);
  const big = await measure(`${await size()}, one row`, oneRow);
  assert.ok(one.cost.written < 5 * many && big.cost.written < 5 * many, "four triggers a table and the rows changed, not the database");
  assert.equal((await d.run("ALTER TABLE app_9 ADD COLUMN extra TEXT; UPDATE app_9 SET extra = 'e' WHERE id < 9")).backup.kind, "rows");
  console.log("     " + lines.join("\n     "));
});

await mf.dispose();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
