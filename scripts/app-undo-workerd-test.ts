// The undo of app scripts by row (src/capabilities/hosting/app-undo.ts) in
// workerd itself: the wrapper as deployed in a Worker Loader sandbox, started
// as a facet with its own SQLite, as AppHost does. With nothing since: every
// table is as before (values with their types, rowids, the schema, counters),
// by kind of table and statement and on random ones. With visitors since: as
// if the script never ran, or refused with nothing changed. And a run that
// fails or is stopped, the runtime before this one (r34), and what it costs
// on generated databases of 120 and 500 tables.
// OP_UNDO_RUNS=500: more random runs (from OP_UNDO_FROM). OP_UNDO_SEED=7: one.
// Run: npm run check:app-undo (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { Miniflare } from "miniflare";
import { OP_HEADER, RESTORE_OP, SCRIPT_OP, WRAPPER_MODULE, wrapperSource } from "../src/capabilities/hosting/app-runtime";
import { FROZEN } from "../src/capabilities/hosting/runtimes/index";
import { BACKUP_LIMITS, cantRecord, splitSql } from "../src/capabilities/hosting/app-scripts";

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
      try { out.broken = sql.exec("PRAGMA foreign_key_check").toArray().length; } catch (e) { out.broken = e.message; }
      out.tables = {};
      for (const t of sql.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND " + own + " ORDER BY name").toArray()) {
        if (/^CREATE VIRTUAL/i.test(t.sql)) continue;
        const info = sql.exec("PRAGMA table_xinfo(" + q(t.name) + ")").toArray();
        const wr = sql.exec("SELECT wr FROM pragma_table_list(?)", t.name).one().wr;
        const cols = info.map((c) => c.name);
        const rid = wr ? null : ["rowid", "_rowid_", "oid"].find((r) => !cols.some((c) => c.toLowerCase() === r));
        let pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => cols.indexOf(c.name));
        // (No key, and columns took the names of the rowid: by all its values)
        if (!rid && !pk.length) pk = cols.map((_, i) => i);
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
const server = () => new Miniflare({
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
let mf = server();

let nth = 0;
const MAXED = { rows: { maxRows: BACKUP_LIMITS.rows.maxRows, maxBytes: BACKUP_LIMITS.rows.maxBytes }, maxBytes: BACKUP_LIMITS.maxBytes };
type Read = { results: any[]; schema: string[]; own: string[]; seq: string[]; settings: number[]; broken: number | string; tables: Record<string, any> };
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
    if (backup && js && cantRecord(js)) Object.assign(backup, { rows: null, why: cantRecord(js) });
    return this.call({ [OP_HEADER]: SCRIPT_OP }, { kind: js ? "js" : "sql", statements: js ? [] : splitSql(script as string), backup }, js, o.abortAfter);
  }
  restore(run: { backup: { id: string } }): Promise<any> {
    return this.call({ [OP_HEADER]: RESTORE_OP }, { backup: run.backup.id });
  }
  /** Its rows before, after and now (appScriptRuns) */
  changes(run: { backup: { id: string } }, from = 0, maxBytes = 16000): Promise<any> {
    return this.call({ [OP_HEADER]: RESTORE_OP }, { backup: run.backup.id, read: { from, maxBytes } });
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
/** Refused: says why, and changed nothing */
async function refused(d: Db, run: any, why: RegExp, name = "") {
  const was = await d.read();
  const undo = await d.restore(run);
  assert.match(String(undo.error), /^(Error: )?CANT_UNDO: /, name + JSON.stringify(undo));
  assert.match(undo.error, why, `${name}\n${undo.error}`);
  same(was, await d.read(), "refused " + name);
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
  return { before, run, after, undo: undo.restored };
}

const PEOPLE = [
  "CREATE TABLE people (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, plan TEXT DEFAULT 'free')",
  "INSERT INTO people (email, name) VALUES ('a@x.io', 'Ann'), ('b@x.io', 'Bob'), ('c@x.io', 'Cas')"
];

await test("UPDATE, INSERT and DELETE by a SQL script: undone by row; the rows changed are the script's own", async () => {
  const d = await db(...PEOPLE);
  const { run } = await roundTrip(d, "UPDATE people SET plan = 'pro' WHERE id < 3; DELETE FROM people WHERE id = 3; INSERT INTO people (email) VALUES ('d@x.io'); UPDATE people SET name = name; SELECT COUNT(*) AS n FROM people");
  assert.equal(run.rowsChanged, 7);
  assert.deepEqual(run.rows, [{ n: 3 }]);
  assert.equal(run.backup.rows, 4, "rows that ended as they were aren't kept");
  // A table emptied, and its counter with it (which was past its last row)
  await d.app(["DELETE FROM people WHERE id = 3"]);
  await roundTrip(d, "DELETE FROM people; INSERT INTO people (email) VALUES ('new@x.io')");
  await roundTrip(d, "DELETE FROM people; DELETE FROM sqlite_sequence WHERE name = 'people'; INSERT INTO people (email) VALUES ('new@x.io')", "full");
});

await test("the kinds of values and tables: big integers, reals, blobs, NUL in text, generated and odd column names, no primary key, 94 columns; WITHOUT ROWID takes a full copy", async () => {
  const wide = Array.from({ length: 94 }, (_, i) => "col_" + i);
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
  await roundTrip(d, "UPDATE gen SET net = net + 1 WHERE id = 2; DELETE FROM gen WHERE id < 0; INSERT INTO gen (id, net) VALUES (9223372036854775807, 50)");
  await roundTrip(d, "UPDATE kv SET ns = 'a' WHERE ns = 'b' AND typeof(k) = 'real'; UPDATE kv SET ns = lower(ns), v = v || '1'; DELETE FROM kv WHERE typeof(k) = 'blob'; INSERT INTO kv VALUES ('b', x'01', 'again')", "full");
  await roundTrip(d, "UPDATE d SET id = id + 1 WHERE id = 5; DELETE FROM d WHERE v = 'three'");
  await roundTrip(d, "DELETE FROM rowids WHERE rowid = 'r1'; UPDATE rowids SET oid = 'x'");
  await roundTrip(d, "UPDATE wide SET col_0 = 'x', col_93 = 'y'; INSERT INTO wide (col_93) VALUES (1)");
});

await test("keys: changed, swapped, shifted one by one, an upsert, and a row that refers to itself; several in one statement take a full copy", async () => {
  const d = await db(
    ...PEOPLE,
    "CREATE TABLE tree (id INTEGER PRIMARY KEY, up REFERENCES tree (id) ON UPDATE CASCADE ON DELETE CASCADE, name TEXT UNIQUE)",
    "INSERT INTO tree VALUES (1, 1, 'root'), (2, 1, 'a'), (3, 2, 'b'), (4, 3, 'c')"
  );
  await roundTrip(d, "UPDATE people SET id = id + 10", "full");
  await roundTrip(d, "UPDATE people SET id = 4 WHERE id = 3; UPDATE people SET id = id + 1 WHERE id = 2; UPDATE people SET id = id + 1 WHERE id = 1");
  await roundTrip(d, "UPDATE people SET email = 't' WHERE id = 1; UPDATE people SET email = 'a@x.io' WHERE id = 2; UPDATE people SET email = 'b@x.io' WHERE id = 1");
  await roundTrip(d, "UPDATE OR IGNORE people SET email = 'a@x.io', name = 'no' WHERE id = 2; UPDATE people SET name = replace(name, 'n', 'm')", "full");
  await roundTrip(d, "INSERT INTO people (email, name) VALUES ('a@x.io', 'Up'), ('z@x.io', 'In') ON CONFLICT (email) DO UPDATE SET name = excluded.name", "full");
  await roundTrip(d, "INSERT INTO people (email, name) VALUES ('a@x.io', 'Up') ON CONFLICT (email) DO UPDATE SET name = excluded.name || people.name, plan = 'up'; INSERT INTO people (email) VALUES ('b@x.io') ON CONFLICT DO NOTHING; INSERT INTO people (email) VALUES ('z@x.io') ON CONFLICT (email) DO UPDATE SET plan = 'no'");
  await roundTrip(d, "UPDATE tree SET id = 50 WHERE id = 1");
  await roundTrip(d, "DELETE FROM tree WHERE id = 2");
  await roundTrip(d, "INSERT INTO tree VALUES (9, NULL, 'z')");
});

await test("REPLACE takes a full copy, also halfway: in a statement, in the schema, of a key's NULL by its default", async () => {
  const d = await db("CREATE TABLE w (a INTEGER NOT NULL DEFAULT 1, b TEXT, v, PRIMARY KEY (a, b)) WITHOUT ROWID", "INSERT INTO w VALUES (2, 'x', 'two'), (3, 'y', 'three'), (1, 'y', 'in the way')", "CREATE TABLE z (a)");
  const script = "UPDATE OR REPLACE w SET a = NULL, v = 'changed'";
  await roundTrip(d, script, "full");
  await roundTrip(d, "UPDATE w SET a = a + 10 WHERE b = 'y'; " + script, "full");
  const p = await db(...PEOPLE);
  await roundTrip(p, "INSERT OR REPLACE INTO people (email, name) VALUES ('a@x.io', 'New'); REPLACE INTO people (id, email) VALUES (2, 'c@x.io')", "full");
  await roundTrip(p, "UPDATE people SET name = 'x'; UPDATE OR REPLACE people SET email = 'a@x.io' WHERE id = 3", "full");
  await p.app(["CREATE TABLE tree (id INTEGER PRIMARY KEY, up REFERENCES tree (id) ON DELETE CASCADE, name TEXT UNIQUE ON CONFLICT REPLACE)", "INSERT INTO tree VALUES (1, 1, 'root'), (2, 1, 'a')"]);
  await roundTrip(p, "INSERT INTO tree VALUES (9, NULL, 'root')", "full");
});

await test("foreign keys with cascades and SET NULL; a table with the app's own triggers takes a full copy, also one a cascade reaches", async () => {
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
  const r = await roundTrip(d, "INSERT INTO member (id, org, name) VALUES (10, 2, 'new'); UPDATE member SET name = 'z' WHERE id = 2; DELETE FROM org WHERE id = 1; INSERT INTO staff VALUES (11, 'by view')", "full");
  assert.ok(r.after.tables.log.rows["2"], "the app's triggers ran");
  for (const s of ["DELETE FROM org WHERE id = 1", "INSERT INTO staff VALUES (11, 'by view')", "INSERT OR REPLACE INTO member (id, name) VALUES (1, 'r')"]) await roundTrip(d, s, "full");
  // Next to them, what doesn't reach them is recorded
  await roundTrip(d, "UPDATE org SET name = 'z'; INSERT INTO org (id, name) VALUES (9, 'new'); INSERT INTO log VALUES ('by hand')");
});

await test("a change of the schema takes a full copy, also halfway, of the tables before the script", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE notes (body TEXT)", "INSERT INTO notes VALUES ('one'), ('two'), ('three')");
  for (const ddl of ["CREATE TABLE extra (id INTEGER PRIMARY KEY, p REFERENCES people (id))", "CREATE INDEX by_name ON people (name)", "CREATE VIEW v AS SELECT * FROM people", "ALTER TABLE people ADD COLUMN score INTEGER DEFAULT 5", "CREATE TABLE IF NOT EXISTS notes (x)", "ALTER TABLE people DROP COLUMN plan", "ALTER TABLE people RENAME TO folk", "ALTER TABLE people RENAME COLUMN name TO n", "DROP TABLE people", "CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END", "/* x */ DROP TABLE notes; CREATE TABLE notes (other)"]) {
    const x = await roundTrip(d, `UPDATE people SET name = 'changed'; DELETE FROM people WHERE id = 1; INSERT INTO people (email) VALUES ('n@x.io'); ${ddl}; CREATE TABLE more (a); INSERT INTO more VALUES (1)`, "full");
    assert.equal(x.run.rowsChanged, 6, ddl);
    assert.deepEqual(x.after.own.filter((o) => o.includes(x.run.backup.id)).length, 2, "two copies, no log: " + x.after.own);
  }
});

await test("a JS script: awaits, a cursor left open; a full copy for an error it catches, several statements in one exec, a schema change after them", async () => {
  const d = await db(...PEOPLE);
  for (const [more, kind] of [
    ["db.exec(\"INSERT INTO people (email, name) VALUES (?, ?)\", 'm@x.io', 'a; b'); db.exec(\"UPDATE people SET name = 'one' WHERE id = 2\");", "rows"],
    ["try { db.exec(\"INSERT INTO people (email) VALUES ('a@x.io')\"); } catch (e) {} db.exec(\"UPDATE people SET name = 'x' WHERE id < 3\");", "full"],
    ["db.exec(\"INSERT INTO people (email) VALUES ('m@x.io'); UPDATE people SET name = 'several' WHERE id = 2\");", "full"]
  ] as const) {
    const js = `export default async function (db) {
      const open = db.exec("SELECT * FROM people"); open.next();
      db.exec("UPDATE people SET plan = ? WHERE id = ?", "pro", 1);
      await new Promise((r) => setTimeout(r, 20));
      ${more}
      await null;
      globalThis.keep = open;
      const { email } = db.exec("SELECT email FROM people WHERE id = 3").one();
      db.exec("DELETE FROM people WHERE id = 3");
      return email;
    }`;
    const r = await roundTrip(d, { js }, kind);
    assert.equal(r.run.value, "c@x.io");
    assert.equal(r.run.rowsChanged, 4);
  }
  await roundTrip(d, { js: `export default async (db) => { const open = db.exec("SELECT * FROM people"); open.next(); db.exec("UPDATE people SET plan = 'x'"); await null; db.exec("ALTER TABLE people DROP COLUMN plan"); globalThis.keep = open; }` }, "full");
  // What such a run could only empty is dropped before the next
  await d.run("UPDATE people SET name = 'q'");
  const own = (await d.read()).own;
  assert.equal(own.filter((o) => /^table .*_(0|log)$/.test(o)).length, 2, "a full copy and a log: " + own);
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
    { js: `export default async (db) => { db.exec("UPDATE people SET name = 'x'"); try { db.exec("DELETE FROM _openpolsia_backups"); } catch (e) {} }` }
  ]) {
    const out = await d.run(s);
    assert.match(String(out.error), /changed or removed restore points/);
    same(before, await d.read());
  }
  const seen = await d.run({ js: `export default async (db) => { db.exec("UPDATE people SET name = 'x'"); return db.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' OR name LIKE '%log'").toArray().length; }` });
  assert.deepEqual([seen.value, seen.backup.kind], ["0", "full"], "none of our triggers");
});

await test("limits: too many rows or bytes take a full copy of a small database, and NO_BACKUP on a big one, with nothing run", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE n (i INTEGER PRIMARY KEY, v TEXT)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500) INSERT INTO n SELECT i, 'v' || i FROM c");
  d.limits = { rows: { maxRows: 100, maxBytes: 5000 }, maxBytes: 1e6 };
  const r = await roundTrip(d, "UPDATE people SET name = 'first'; UPDATE n SET v = 'x'; DELETE FROM n WHERE i > 400", "full");
  assert.equal(r.run.rowsChanged, 603);
  await roundTrip(d, `UPDATE people SET name = '${"x".repeat(9000)}'`, "full");
  await roundTrip(d, { js: `export default async (db) => { for (let i = 1; i <= 150; i++) db.exec("UPDATE n SET v = 'y' WHERE i = ?", i); }` }, "full");
  d.limits = { ...d.limits, maxBytes: 1000 };
  const before = await d.read();
  const many = await d.run("UPDATE n SET v = 'x'");
  assert.match(many.error, /NO_BACKUP: it changes more than 100 rows, so its undo needs a full copy of the data: the data is about/);
  assert.match((await d.run({ js: `export default async (db) => { try { db.exec("UPDATE n SET v = 'x'"); } catch (e) {} db.exec("SELECT 1"); }` })).error, /NO_BACKUP/, "caught by the script, not forgotten");
  assert.match((await d.run({ js: `export default async (db) => { db.exec("SELECT 1; UPDATE n SET v = 'x'"); }` })).error, /NO_BACKUP: a db.exec has several statements, so its undo needs a full copy of the data/);
  assert.match((await d.run("INSERT INTO n VALUES (1, 'a'), (2, 'b') ON CONFLICT (i) DO UPDATE SET v = excluded.v")).error, /NO_BACKUP: ON CONFLICT is recorded for one row per statement, so its undo needs a full copy/);
  assert.match((await d.run("ALTER TABLE n DROP COLUMN v")).error, /NO_BACKUP: it can't record "ALTER TABLE n \.\.\.", so its undo needs/);
  same(before, await d.read());
  assert.equal((await d.run("UPDATE n SET v = 'x' WHERE i = 5")).backup.kind, "rows", "a small one still runs");
});

await test("a table over 94 columns and full-text search: undone by row while the script leaves them alone", async () => {
  const cols = Array.from({ length: 99 }, (_, i) => "c" + i);
  const d = await db(...PEOPLE, `CREATE TABLE wide (${cols.join(", ")})`, "INSERT INTO wide (c98) VALUES (1)");
  await roundTrip(d, "UPDATE people SET name = 'x'");
  await roundTrip(d, "UPDATE people SET name = 'x'; UPDATE wide SET c98 = 2", "full");
  await d.app(["CREATE VIRTUAL TABLE docs_fts USING fts5 (body)", "INSERT INTO docs_fts VALUES ('hello')"]);
  await roundTrip(d, "UPDATE people SET name = 'x'");
  assert.match((await d.run("UPDATE people SET name = 'x'; INSERT INTO docs_fts VALUES ('more')")).error, /NO_BACKUP: the table docs_fts is for full-text search, so its undo needs a full copy of the data: this database has a virtual table/);
  await d.app(["CREATE TRIGGER idx AFTER INSERT ON people BEGIN INSERT INTO docs_fts VALUES (new.name); END"]);
  assert.match((await d.run("UPDATE people SET name = 'x'")).error, /NO_BACKUP: the table people has a trigger, so its undo needs a full copy/);
});

await test("a key whose index has another collation than its column: the undo uses that index", async () => {
  const d = await db("CREATE TABLE u (email TEXT COLLATE NOCASE NOT NULL, plan)", "CREATE UNIQUE INDEX u_email ON u (email COLLATE BINARY)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 8000) INSERT INTO u SELECT 'user' || i || '@x.io', 'free' FROM c");
  await roundTrip(d, "UPDATE u SET plan = 'pro'");
  console.log(`     8,000 rows undone in ${d.last.ms} ms with the read`);
  d.counting = true;
  const run = await d.run("UPDATE u SET plan = 'pro'");
  await d.call({}, { count: true });
  await d.restore(run);
  const cost = await d.call({}, { count: true });
  assert.ok(cost.read < 60 * 8000, JSON.stringify(cost));
});

// ---------- The rule: all or nothing ----------

/** The script, then visitors, then the undo; next to a database where the
 *  script never ran. Undone: both are the same. Refused: nothing changed. */
async function against(setup: unknown[], script: string | { js: string }, later: unknown[], want: RegExp | "undone", why = "") {
  const name = `${why} ${JSON.stringify(script).slice(0, 200)} then ${JSON.stringify(later).slice(0, 300)}`;
  const d = new Db(), never = new Db();
  for (const x of [d, never]) for (const step of setup) await x.app(Array.isArray(step) && step[0] === "fk off" ? ["PRAGMA foreign_keys = OFF"] : [step]);
  const run = await d.run(script);
  assert.equal(run.backup?.kind, "rows", name + JSON.stringify(run));
  // (Some writes are only possible as the script ran: those are refused)
  for (const x of want === "undone" ? [d, never] : [d]) if (later.length) await x.app(later);
  if (want !== "undone") {
    await refused(d, run, want, name);
    return { d, run };
  }
  const undo = await d.restore(run);
  assert.deepEqual([undo.ok, undo.restored], [true, { kind: "rows" }], name + JSON.stringify(undo));
  const [a, b] = [await never.read(), await d.read()];
  assert.deepEqual(b.schema, a.schema, name);
  assert.deepEqual(content(b), content(a), name);
  return { d, run };
}
const SUBS = ["CREATE TABLE subs (email TEXT PRIMARY KEY, tag)", "INSERT INTO subs VALUES ('a@x', 'old'), ('b@x', 'old')"];
const ORDERS = ["CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT, paid_at TEXT)", "INSERT INTO orders VALUES ('o1', 'open', NULL), ('o2', 'open', NULL), ('o3', 'done', 'sun')"];

await test("each row the script added or changed is as it left it, or the undo is refused", async () => {
  // Other rows, and new ones, never matter
  for (const other of [[], ["INSERT INTO orders VALUES ('o4', 'open', 'x')", "UPDATE orders SET paid_at = 'now' WHERE id = 'o3'"], ["DELETE FROM orders WHERE id = 'o3'"]]) {
    await against(ORDERS, "UPDATE orders SET status = 'paid' WHERE status = 'open'", other, "undone");
  }
  for (const [setup, script, later, want] of [
    // The webhook saves the same status, and when
    [ORDERS, "UPDATE orders SET status = 'paid' WHERE id < 'o3'", ["UPDATE orders SET status = 'paid', paid_at = 'mon' WHERE id = 'o2'"], /1 row of orders \(o2\) was changed or deleted/],
    [ORDERS, "UPDATE orders SET status = 'paid' WHERE id < 'o3'", ["UPDATE orders SET paid_at = 'mon' WHERE id = 'o2'"], /1 row of orders \(o2\) was changed or deleted/],
    [ORDERS, "UPDATE orders SET status = 'paid' WHERE id < 'o3'", ["DELETE FROM orders WHERE id = 'o1'", "UPDATE orders SET id = 'o9' WHERE id = 'o2'"], /2 rows of orders \(o1, o2\) were changed or deleted/],
    // Loaded again; then the visitor unsubscribes, or gets another key
    [SUBS, "DELETE FROM subs WHERE email = 'a@x'; INSERT INTO subs VALUES ('a@x', 'new')", ["DELETE FROM subs WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "DELETE FROM subs WHERE email = 'a@x'; INSERT INTO subs VALUES ('a@x', 'new')", ["UPDATE subs SET email = 'a2@x' WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "DELETE FROM subs WHERE email = 'a@x'; INSERT INTO subs VALUES ('a@x', 'new')", ["UPDATE subs SET tag = 'mine' WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "DELETE FROM subs; INSERT INTO subs VALUES ('a@x', 'new'), ('b@x', 'new')", ["DELETE FROM subs WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "DELETE FROM subs; INSERT INTO subs VALUES ('b@x', 'old'), ('a@x', 'old')", ["DELETE FROM subs WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "INSERT INTO subs VALUES ('a@x', 'new') ON CONFLICT (email) DO UPDATE SET tag = 'new'", ["DELETE FROM subs WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [SUBS, "UPDATE subs SET tag = 'new' WHERE email = 'a@x'", ["DELETE FROM subs WHERE email = 'a@x'"], /1 row of subs \(a@x\) was/],
    [["CREATE TABLE u (id INTEGER PRIMARY KEY, tag)", "INSERT INTO u VALUES (1, 'x'), (2, 'x')"], "DELETE FROM u; INSERT INTO u VALUES (1, 'x'), (2, 'y')", ["DELETE FROM u WHERE id = 2"], /1 row of u \(2\) was/],
    // (A row that ended as it was is no change)
    [["CREATE TABLE u (id INTEGER PRIMARY KEY, tag)", "INSERT INTO u VALUES (1, 'x'), (2, 'x')"], "DELETE FROM u; INSERT INTO u VALUES (1, 'x'), (2, 'y')", ["DELETE FROM u WHERE id = 1"], "undone"],
    // Added by the script, used since
    [["CREATE TABLE item (id TEXT PRIMARY KEY, stock)", "CREATE TABLE o (id TEXT PRIMARY KEY, item, note)", "INSERT INTO item VALUES ('i', 10)"], "INSERT INTO o VALUES ('o1', 'i', ''); UPDATE item SET stock = stock - 1", ["UPDATE o SET note = 'ring the bell'"], /1 row of o \(o1\) was/],
    [SUBS, "INSERT INTO subs VALUES ('c@x', 'pro')", ["UPDATE subs SET email = 'd@x' WHERE email = 'c@x'"], /1 row of subs \(c@x\) was/],
    [SUBS, "INSERT INTO subs VALUES ('c@x', 'pro')", ["DELETE FROM subs WHERE email = 'c@x'"], /1 row of subs \(c@x\) was/],
    [["CREATE TABLE p (id TEXT PRIMARY KEY, price, cur)", "INSERT INTO p VALUES ('a', 10, 'EUR')"], "UPDATE p SET price = 11, cur = 'USD'", ["UPDATE p SET price = 20"], /1 row of p \(a\) was/],
    [["CREATE TABLE c (id INTEGER PRIMARY KEY AUTOINCREMENT, name, bal)", "INSERT INTO c VALUES (1, 'A', 10), (2, 'A2', 5)"], "UPDATE c SET bal = 15 WHERE id = 1; DELETE FROM c WHERE id = 2", ["UPDATE c SET bal = bal - 5 WHERE id = 1"], /1 row of c \(1\) was/],
    // Another type is another value, however it is written; the same again is the same
    [["CREATE TABLE v (id INTEGER PRIMARY KEY, n)", "INSERT INTO v VALUES (1, 0)"], "UPDATE v SET n = 1", ["UPDATE v SET n = 1.0"], /1 row of v \(1\) was/],
    [["CREATE TABLE v (id INTEGER PRIMARY KEY, n)", "INSERT INTO v VALUES (1, 'a')"], "UPDATE v SET n = 'b'", ["UPDATE v SET n = 'B' || char(0)"], /1 row of v \(1\) was/],
    [["CREATE TABLE v (id TEXT PRIMARY KEY, n)", "INSERT INTO v VALUES ('a', 1)", "INSERT INTO v VALUES ('b', 1)"], "UPDATE v SET n = 2 WHERE id = 'a'", ["UPDATE v SET n = 2 WHERE id = 'a'"].slice(1), "undone"]
  ] as [unknown[], string, unknown[], RegExp | "undone"][]) await against(setup, script, later, want);
  // Many: five are named
  await against(["CREATE TABLE n (id INTEGER PRIMARY KEY, v)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 20) INSERT INTO n SELECT i, i FROM c"], "UPDATE n SET v = 0", ["UPDATE n SET v = 1 WHERE id > 8"], /12 rows of n \(9, 10, 11, 12, 13 and 7 more\) were changed or deleted/);
});

await test("what runs without an undo runs with one: several statements in one db.exec over the limit, a level of triggers too many, a foreign key without its index", async () => {
  const js = (body: string) => ({ js: `export default async (db) => { ${body} }` });
  const N = ["CREATE TABLE n (id INTEGER PRIMARY KEY, v)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 500) INSERT INTO n SELECT i, i FROM c"];
  const chain = (depth: number) => [...Array.from({ length: depth + 1 }, (_, i) => `CREATE TABLE a${i} (x)`), ...Array.from({ length: depth }, (_, i) => `CREATE TRIGGER r${i} AFTER INSERT ON a${i} BEGIN INSERT INTO a${i + 1} VALUES (new.x); END`)];
  const tree = ["CREATE TABLE a0 (id INTEGER PRIMARY KEY)", ...Array.from({ length: 10 }, (_, i) => `CREATE TABLE a${i + 1} (id INTEGER PRIMARY KEY, p REFERENCES a${i} (id) ON DELETE CASCADE)`), ...Array.from({ length: 11 }, (_, i) => `INSERT INTO a${i} VALUES (1${i ? ", 1" : ""})`)];
  const open = "const open = db.exec('SELECT * FROM n'); open.next();";
  for (const [setup, script, kind] of [
    [N, js("db.exec(\"UPDATE n SET v = 'x'; DELETE FROM n WHERE id = 1\")"), "full"],
    [N, js("db.exec(\"UPDATE n SET v = 'first' WHERE id < 50\"); db.exec(\"CREATE TABLE made (a); INSERT INTO made VALUES (1); UPDATE n SET v = v || '!'; DELETE FROM n WHERE id = ?\", 1); db.exec('DELETE FROM n WHERE id = 3')"), "full"],
    [N, js(open + "db.exec(\"DELETE FROM n WHERE id = 2; UPDATE n SET v = 'x'\"); return [...open].length"), "full"],
    [N, js("db.exec(\"/*/ a; b */ UPDATE n SET v = 'x; y' WHERE id = 1; DELETE FROM n WHERE id = 2 -- ;\")"), "full"],
    [N, js("return db.exec(\"DELETE FROM n WHERE id = 2; UPDATE n SET v = 'x' WHERE id < 5 RETURNING id\").toArray()"), "full"],
    // Its own error: what came before it in the same db.exec stays, as without an undo
    [N, js("try { db.exec(\"DELETE FROM n WHERE id = 2; INSERT INTO n VALUES (3, 'twice')\") } catch (e) { return e.message }"), "full"],
    [chain(10), "INSERT INTO a0 VALUES (1)", "full"], [chain(10), js("db.exec('INSERT INTO a3 VALUES (1); INSERT INTO a0 VALUES (2)')"), "full"],
    [tree, "DELETE FROM a0", "full"],
    [["CREATE TABLE p (id INTEGER PRIMARY KEY, code)", "CREATE TABLE c (id INTEGER PRIMARY KEY, p REFERENCES p (code))"], "INSERT INTO p VALUES (1, 'a')", "full"]
  ] as [string[], string | { js: string }, "rows" | "full"][]) {
    const d = await db(...setup), bare = await db(...setup), name = JSON.stringify(script);
    d.limits = { rows: { maxRows: 100, maxBytes: 1e6 }, maxBytes: 1e6 };
    const without = await bare.run(script, { backup: false });
    assert.equal(without.ok, true, name + without.error);
    const { run, after } = await roundTrip(d, script, kind);
    same(await bare.read(), after, name);
    assert.deepEqual([run.value, run.rowsChanged], [without.value, without.rowsChanged], name);
  }
  for (const script of ["INSERT INTO a0 VALUES (1)", js("db.exec('INSERT INTO a5 VALUES (1); INSERT INTO a0 VALUES (1)')")]) {
    const d = await db(...chain(11)), was = await d.read();
    assert.match((await d.run(script)).error, /^Error: triggers nested too deep/, "the script's own");
    same(was, await d.read());
  }
});

/** The same JS script on r34, which records nothing, and here: the same
 *  answer, errors, counters and database; and its undo puts all back */
async function asBefore(setup: string[], statements: unknown[][], maxRows = 20_000) {
  const runs: any[] = [], reads: Read[] = [], name = JSON.stringify(statements);
  // (The counters of before its first write are our copy's, also on r34)
  const js = `export default async (db) => { const out = []; db.exec("INSERT INTO began VALUES (1)"); for (const [q, ...b] of ${name}) { try { const c = db.exec(q, ...b); out.push([c.columnNames, [...c.raw()]]); } catch (e) { out.push(e.message); } ${/last_insert|changes/.test(name) ? "" : `out.push(db.exec("SELECT changes() AS c, last_insert_rowid() AS l").one());`} } return out; }`;
  for (const runtime of ["r34", "now"]) {
    const d = await db("CREATE TABLE began (x)", ...setup), before = await d.read();
    d.runtime = runtime;
    d.limits = { ...MAXED, rows: { ...MAXED.rows, maxRows } };
    const run = await d.run({ js });
    runs.push({ kind: run.backup?.kind, is: [run.ok, run.error?.replace(/reference = \w+/, ""), run.value, run.rowsChanged] });
    reads.push(await d.read());
    if (runtime === "r34" || !run.ok) continue;
    const undo = await d.restore(run);
    assert.ok(undo.ok, name + undo.error);
    same(before, await d.read(), name);
  }
  assert.deepEqual(runs[1].is, runs[0].is, name);
  for (const k of ["schema", "tables", "seq", "broken"] as const) assert.deepEqual(reads[1][k], reads[0][k], name);
  return runs[1].kind;
}
await test("the text of a db.exec reaches SQLite as it is: several statements, comments, parameters, over the limit, an error halfway; all as on r34", async () => {
  const N = ["CREATE TABLE n (id INTEGER PRIMARY KEY, v)", "CREATE TABLE o (id INTEGER PRIMARY KEY, v)", "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 60) INSERT INTO n SELECT i, i FROM c"];
  const small = "UPDATE n SET v = v || '!' WHERE id < 5", all = "UPDATE n SET v = v || '?'", ins = "INSERT INTO o VALUES (1, 'x')", ends = ["", ";", " ; \n\t", " -- c", " -- c\n", "; -- c", "; -- it's; ", " /* open", "; /* open", " /* c; */", " /* a /* b */", "\n--; " + ins, ";;"];
  for (const maxRows of [20, 20_000]) {
    for (const end of ends) {
      for (const q of [`${small}; ${all}`, `${small}; ${ins}; ${small}`]) assert.equal(await asBefore(N, [[q + end], [small]], maxRows), "full", q + end);
      await asBefore(N, [[small + end], [`${ins}; UPDATE n SET v = v || ?${end}`, "a;b"], [`/* ; */ ${all}${end}`]], maxRows);
    }
    for (const q of [`${small}; INSERT INTO n VALUES (3, 'twice'); ${all}`, `${small}; ${all}; UPDAT n`, `${small}; ${ins}; UPDATE n SET v = 'a`, `${all} RETURNING id; ${ins}`, `${small}; UPDATE OR FAIL n SET id = 30 WHERE id IN (30, 40)`, `INSERT INTO o VALUES (1, 'a;b -- c'); INSERT INTO o VALUES (2, 'it''s; /* '); ${all}`, `${small}; CREATE TRIGGER t AFTER INSERT ON o BEGIN UPDATE n SET v = 'q;' WHERE id < 3; END; ${ins}`, `CREATE TABLE "a;b" ([c -- d]); INSERT INTO "a;b" VALUES (1); ${all}`, `${small}; PRAGMA table_info(n)`, ";;", "-- c", ""]) assert.notEqual(await asBefore(N, [[small], [q], [small]], maxRows), "rows", q);
  }
  assert.equal(await asBefore(N, [[small + ";\n"], ["INSERT INTO o VALUES (?, ?) -- c", 1, "a; b"], [`/* c */ ${all} /* open`]]), "rows");
});

await test("the list: what is recorded, and what next to it takes the full copy; all as on r34", async () => {
  const setup = [
    "CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, n, u UNIQUE, g AS (a || n))", "INSERT INTO t (id, a, n, u) VALUES (1, 'Ann ', 1, 'p'), (2, ' bob', 2.5, 'q'), (3, NULL, '3', 'r'), (4, x'61', -4, NULL)", "CREATE INDEX t_n ON t (n DESC)",
    'CREATE TABLE odd ("select" TEXT, "where" TEXT, [order] TEXT, `a``b` TEXT, "Été" TEXT, replace TEXT, "from" TEXT)', "INSERT INTO odd VALUES ('s', 'w', 'o', 'b', 'e', 'r', 'f'), ('S', 'W', 'O', 'B', 'E', 'R', 'F')",
    "CREATE TABLE lower (x)", "INSERT INTO lower VALUES (1), (2)", "CREATE VIEW v AS SELECT * FROM t",
    "CREATE TABLE up (id INTEGER PRIMARY KEY, t REFERENCES t (id) ON DELETE CASCADE ON UPDATE CASCADE)", "INSERT INTO up VALUES (1, 1), (2, 1), (3, 2)"
  ];
  const recorded: unknown[][] = [
    ["INSERT INTO t (a, n) VALUES ('x', 1 + 2 * 3), (lower('ABC') || 'd', -5 % 3), (?, coalesce(NULL, ?))", "p; -- q", 7], ["INSERT INTO up VALUES (9, NULL)"], ["insert into T(A,N)values('x',.5e1)"], ["INSERT/**/INTO\n\"t\"([a], `n`)VALUES(x'00', 0x1F)"],
    ["UPDATE t SET a = trim(a), n = n + 1"], ["UPDATE t SET a = upper(ltrim(rtrim(a))) || '!' WHERE n > 0 AND a IS NOT NULL OR n BETWEEN -9 AND 0"], ["UPDATE t SET a = CASE WHEN n > 1 THEN substr(a, 1, 2) ELSE ifnull(a, 'none') END, n = CAST(n AS INTEGER)"],
    ["UPDATE t SET n = round(abs(n), 1), a = replace(a, 'n', ';') WHERE a LIKE '%n%' ESCAPE '\\' OR a GLOB '*b' OR id IN (3, 4)"], ["UPDATE t SET n = length(a) & 3 | 8 << 1, a = nullif(a, g) WHERE t.n != 4 AND NOT \"t\".\"id\" = 9 AND rowid < 3"],
    ["UPDATE t SET a = 'it''s; \"fine\" -- ' /* ; */ WHERE id = ?1 AND ?1 = 2 -- ; end", 2], ["UPDATE t SET u = 'new' WHERE id = 1"], ["UPDATE t SET id = 50 WHERE id = 1"], ["UPDATE t SET u = u, n = 0"], ["UPDATE t SET n = 1 WHERE 0"],
    ["DELETE FROM t WHERE id > 1 AND n IS NOT 2.5;"], ["DELETE FROM t WHERE id = 1"], ["DELETE FROM lower"], ["UPDATE lower SET x = lower(x) || lower(lower.x)"],
    ["INSERT INTO t (id, a) VALUES (2, 'up') ON CONFLICT (id) DO UPDATE SET a = excluded.a || t.a, n = n + 1 WHERE excluded.id < 9"], ["INSERT INTO t (id, u) VALUES (9, 'p') ON CONFLICT DO NOTHING"], ["INSERT INTO t (id, u) VALUES (9, 'p') ON CONFLICT (u) DO UPDATE SET id = excluded.id"],
    ['UPDATE odd SET "select" = "where", "where" = [order], [order] = `a``b`, `a``b` = "Été", "Été" = replace, replace = replace("from", \'f\', \'g\') WHERE "from" = \'f\''],
    ["SELECT a, (SELECT MAX(n) FROM t) FROM t ORDER BY id"], ["SELECT changes() AS c, last_insert_rowid() AS l"], ["SELECT name, type FROM pragma_table_info('t')"], ["PRAGMA table_info(t)"], ["VALUES (1), (2)"], ["SELECT ';' AS x;"]
  ];
  for (const q of recorded) assert.equal(await asBefore(setup, [["INSERT INTO lower VALUES (3)"], q]), "rows", String(q[0]));
  assert.equal(await asBefore(setup, recorded.filter((q) => !/INSERT INTO t \(id, u\) VALUES \(9, 'p'\) ON CONFLICT \(u\)/.test(String(q[0])))), "rows", "one after the other");
  const copied: unknown[][] = [
    // Its own functions, names and shapes, however they are written
    ["INSERT INTO up (t) VALUES (last_insert_rowid())"], ["INSERT INTO up (id) VALUES (changes())"], ['UPDATE t SET n = "last_insert_rowid"()'], ["UPDATE t SET n = changes ( )"], ["UPDATE t SET n = random() * 0"], ["UPDATE t SET a = hex(a)"], ["UPDATE t SET a = \"lower\"(a)"], ["UPDATE t SET a = max(a, 'b')"], ["UPDATE t SET a = CAST(a AS BIGTEXT)"], ["UPDATE t SET a = a COLLATE NOCASE"], ["UPDATE t SET a = a -> '$'"], ["UPDATE t SET a = datetime('now') IS NULL"],
    // (Text in double quotes that is no column; a column that isn't there)
    ['UPDATE t SET a = "nope"'], ["UPDATE t SET a = nope"], ["UPDATE t SET a = v.a"], ["UPDATE t SET a = excluded.a"], ["INSERT INTO t (a) VALUES (\"a\")"], ["UPDATE odd SET replace = from"],
    // Another table, or another row
    ["UPDATE t SET n = (SELECT MAX(n) FROM t)"], ["UPDATE t SET n = 1 WHERE id IN (SELECT t FROM up)"], ["UPDATE t SET n = 1 WHERE id IN up"], ["UPDATE t SET n = 1 WHERE id IN lower"], ["UPDATE t SET n = (id IN lower)"], ["UPDATE t SET n = 1 WHERE EXISTS (SELECT 1)"], ["UPDATE t SET n = x.id FROM up AS x WHERE x.t = t.id"], ["WITH x AS (SELECT 1 AS i) UPDATE t SET n = 1 WHERE id IN (SELECT i FROM x)"], ["INSERT INTO up (t) SELECT id FROM t"], ["INSERT INTO lower SELECT x FROM lower"], ["INSERT INTO lower SELECT (x) FROM lower"], ["INSERT INTO t DEFAULT VALUES"], ["INSERT INTO up VALUES (9, (SELECT MAX(id) FROM t))"],
    // Named in another way
    ["UPDATE main.t SET n = 1"], ["UPDATE t AS x SET n = 1"], ["DELETE FROM main.t"], ["DELETE FROM t AS x WHERE x.id = 2"], ["INSERT INTO t AS x (a) VALUES (1)"], ["UPDATE 't' SET n = 1"], ["UPDATE t INDEXED BY t_n SET n = 1 WHERE n > 0"], ["UPDATE t NOT INDEXED SET n = 1"], ["UPDATE t SET rowid = 9 WHERE id = 1"], ["UPDATE t SET (a, n) = (1, 2)"],
    // OR, REPLACE, RETURNING, several upserts, several new keys
    ["INSERT OR IGNORE INTO t (id) VALUES (1)"], ["INSERT OR ABORT INTO t (id) VALUES (9)"], ["REPLACE INTO t (id) VALUES (1)"], ["UPDATE OR IGNORE t SET u = 'x'"], ["UPDATE t SET n = 1 RETURNING id"], ["DELETE FROM t RETURNING *"], ["INSERT INTO t (a) VALUES (1) RETURNING id"], ["INSERT INTO t (id) VALUES (1), (9) ON CONFLICT DO NOTHING"], ["INSERT INTO t (id, a) VALUES (1, 'x') ON CONFLICT (id) WHERE id > 0 DO UPDATE SET a = 'x'"], ["INSERT INTO t (id, a) VALUES (1, 'x') ON CONFLICT (id) DO NOTHING ON CONFLICT (u) DO NOTHING"],
    ["UPDATE t SET u = id"], ["UPDATE t SET id = id + 10"], ["UPDATE t SET u = NULL WHERE id IN (1, 2)"],
    // Not one statement, not a change of rows, or none at all
    ["UPDATE t SET n = 1; SELECT 1"], ["UPDATE t SET n = 1;;SELECT 1"], ["UPDATE t SET n = n + 1; -- x"], ["UPDATE t SET n = n + 1; /* x */"], ["UPDATE t SET n = n + 1;;"], ["UPDATE t SET n = 1; -- x\n; DELETE FROM up"], ["CREATE INDEX i ON t (a)"], ["CREATE TEMP TABLE t (id)"], ["REINDEX"], ["ANALYZE"], ["EXPLAIN QUERY PLAN SELECT 1"], ["PRAGMA foreign_key_check"], ["PRAGMA defer_foreign_keys = ON"], ["SELECT COUNT(*) FROM pragma_table_list WHERE name = 't'"], ["SELECT COUNT(*) FROM sqlite_master WHERE name = 't'"], ["WITH x AS (SELECT 1) SELECT * FROM x"], [""], ["-- x"], ["INSERT INTO v (a) VALUES (1)"],
    // Its errors are SQLite's own
    ["UPDATE t SET n = "], ["UPDATE t SET n = (1"], ["UPDATE t SET n = 1 2"], ["UPDATE t SET n = 'open"], ["UPDATE t SET n = 1 WHERE"], ["UPDATE t SET"], ["INSERT INTO t (a) VALUES (1, 2)"], ["INSERT INTO t (a) VALUES (1"], ["DELETE FROM nowhere"], ["SELECT nope FROM t"], ["INSERT INTO t (id) VALUES (1)"], ["UPDATE up SET t = 77"], ["UPDATE t SET n = ? WHERE id = ?", 1]
  ];
  for (const q of copied) assert.equal(await asBefore(setup, [["INSERT INTO lower VALUES (3)"], ["UPDATE t SET n = 1 WHERE id = 2"], q, ["UPDATE t SET n = 2 WHERE id = 3"]]), "full", String(q[0]));
});

await test("the list: a table that isn't an ordinary one, or that a foreign key reaches, takes the full copy; as on r34", async () => {
  const K = "CREATE TABLE k (id INTEGER PRIMARY KEY, v)", ref = "REFERENCES k (id) ON DELETE CASCADE ON UPDATE CASCADE", rows = ["INSERT INTO k (id, v) VALUES (1, 1), (2, 2), (3, 3)"], write = [["UPDATE k SET v = 5 WHERE id = 1"], ["DELETE FROM k WHERE id = 2"]];
  const C = (def: string) => [K, `CREATE TABLE c (id INTEGER PRIMARY KEY, k ${def}`, ...rows, "INSERT INTO c (id, k) VALUES (1, 1), (2, 2), (3, 2)"];
  for (const [setup, want, q = write] of [
    [[K, ...rows], "rows"], [["CREATE TABLE k (id INTEGER PRIMARY KEY, v) WITHOUT ROWID", ...rows], "full"], [["CREATE TABLE k (id INTEGER PRIMARY KEY, v) STRICT, WITHOUT ROWID".replace("v)", "v ANY)"), ...rows], "full"], [["CREATE TABLE k (id INTEGER PRIMARY KEY, v ANY) STRICT", ...rows], "rows"],
    [["CREATE TABLE k (id PRIMARY KEY, v, rowid, oid, _rowid_)", ...rows], "full"], [["CREATE TABLE k (id INTEGER PRIMARY KEY, v UNIQUE ON CONFLICT IGNORE)", ...rows], "full"],
    // A default that reads the counters
    ...["last_insert_rowid()", "changes()", '"changes"()'].map((f) => [["CREATE TABLE k (id INTEGER PRIMARY KEY, v, w DEFAULT (" + f + "))", ...rows], "full", [["INSERT INTO k (v) VALUES (7), (8)"]]]),
    // Triggers: on it, on a table its foreign keys reach, elsewhere; made with any name
    ...[["UPDATE ON k", "full"], ["INSERT ON k", "full"], ["DELETE ON [K]", "full"], ["DELETE ON c", "full"], ["INSERT ON other", "rows"]].map(([on, want]) => [[...C(ref + ")"), "CREATE TABLE other (x)", `CREATE TRIGGER tr AFTER ${on} BEGIN INSERT INTO other VALUES (1); END`], want]),
    [C(ref + ")"), "rows"], [C(ref + ")"), "rows", [["UPDATE k SET id = 9 WHERE id = 2"]]], [C(ref + ") WITHOUT ROWID"), "full"], [C(ref + ") WITHOUT ROWID"), "rows", [["UPDATE k SET v = 5"]]], [C(ref + ", u UNIQUE ON CONFLICT REPLACE)"), "full"],
    // Two foreign keys further; a child whose new key is another's; one that refers to itself
    [[...C(ref + ")"), "CREATE TABLE d (c REFERENCES c (id) ON DELETE SET NULL, x) WITHOUT ROWID".replace("x)", "x PRIMARY KEY)"), "INSERT INTO d VALUES (2, 1)"], "full"],
    [C("UNIQUE REFERENCES k (id) ON DELETE SET DEFAULT)").slice(0, 3).concat("INSERT INTO c VALUES (1, 1), (2, 2)"), "full", [["DELETE FROM k WHERE id < 3"]]],
    [["CREATE TABLE k (id INTEGER PRIMARY KEY, v REFERENCES k (id) ON DELETE CASCADE)", "INSERT INTO k VALUES (1, NULL), (2, 1), (3, 2)"], "rows", [["DELETE FROM k WHERE id = 1"]]],
    [C("REFERENCES k (id) DEFERRABLE INITIALLY DEFERRED)"), "full", [["UPDATE k SET v = 1"]]], [[K, ...rows, "CREATE VIEW names AS SELECT name FROM sqlite_master"], "full"]
  ] as [string[], "rows" | "full", unknown[][]?][]) assert.equal(await asBefore(setup, q), want, setup.join("; ") + " then " + q);
  // (What total_changes() starts at hangs on the copy, also on r34)
  await roundTrip(await db("CREATE TABLE k (id INTEGER PRIMARY KEY, w DEFAULT (total_changes()))"), "INSERT INTO k (id) VALUES (7), (8)", "full");
});

await test("columns called null, nothing or rowid: a unique index on an expression, a foreign key and a refusal still see them", async () => {
  const Z = (name: string) => [`CREATE TABLE z (${name}, a, n)`, "INSERT INTO z VALUES (1, 'a', 3), (2, 'b', 2), (3, 'c', 1)", "CREATE INDEX zn ON z (n)", "CREATE UNIQUE INDEX ze ON z (lower(a))"];
  for (const name of ['"null"', '"undefined"', '""', "x"]) assert.equal(await asBefore(Z(name), [["UPDATE z SET a = CASE a WHEN 'c' THEN 'b' WHEN 'b' THEN 'a' ELSE 'z' END WHERE n > 0"]]), "full", name);
  // A cascade from a key without a name
  for (const type of ["TEXT", "INTEGER"]) for (const to of ['("")', ""]) {
    const d = await db(`CREATE TABLE p ("" ${type} PRIMARY KEY, v)`, "INSERT INTO p VALUES (1, 'x'), (2, 'y')", `CREATE TABLE c (id INTEGER PRIMARY KEY, p REFERENCES p ${to} ON DELETE CASCADE)`, "INSERT INTO c VALUES (1, '1'), (2, '2')");
    const { after } = await roundTrip(d, "DELETE FROM p WHERE v = 'x'");
    assert.equal(Object.keys(after.tables.c.rows).length, 1);
  }
  // A child whose rowid has no name left
  const P = ["CREATE TABLE p (id INTEGER PRIMARY KEY, v)", "INSERT INTO p VALUES (1, 1)", "CREATE TABLE three (rowid, oid, _rowid_, p REFERENCES p (id))"];
  await against(P, "INSERT INTO p VALUES (10, 1)", ["INSERT INTO three VALUES ('r', 2, 3, 10)"], /1 row of three \(r\) was saved, and belongs to a row of p that the script added/);
  await against(P, "INSERT INTO p VALUES (10, 1)", ["INSERT INTO three VALUES ('r', 2, 3, 1)"], "undone");
});

await test("db.exec with something else than a text: read once, as on r34", async () => {
  const setup = ["CREATE TABLE a (v)", "INSERT INTO a VALUES (1)", "CREATE TABLE b (v)", "INSERT INTO b VALUES (1)"];
  for (const [arg, kind] of [["{ toString: () => (i++ ? 'DELETE FROM b' : 'UPDATE a SET v = 2') }", "rows"], ["{ toString: () => (i++ ? 'UPDATE a SET v = 2' : 'DELETE FROM b; DELETE FROM a') }", "full"], ["new String('UPDATE a SET v = 3')", "rows"], ["['UPDATE a SET v = 3']", "rows"], ["{ [Symbol.toPrimitive]: (h) => (h === 'string' ? 'UPDATE a SET v = 5' : 'DELETE FROM b') }", "rows"], ["", "full"], ["null", "full"], ["5", "full"], ["{}", "full"], ["Symbol('x')", "rows"], ["{ toString() { throw new Error('mine'); } }", "rows"]]) {
    const runs: any[] = [];
    for (const runtime of ["r34", "now"]) {
      const d = await db(...setup), before = await d.read();
      d.runtime = runtime;
      const run = await d.run({ js: `export default async (db) => { let i = 0; try { db.exec(${arg}); } catch (e) { return e.name + ": " + e.message; } return i; }` });
      runs.push([run.ok, run.value, run.rowsChanged, (await d.read()).tables]);
      if (runtime === "r34") continue;
      assert.equal(run.backup.kind, kind, arg);
      assert.equal((await d.restore(run)).ok, true);
      same(before, await d.read(), arg);
    }
    assert.deepEqual(runs[1], runs[0], arg);
  }
});

await test("the order of the rows and last_insert_rowid() inside a statement: as on r34, by a copy first", async () => {
  const Q = ["CREATE TABLE q (id INTEGER PRIMARY KEY, pos, prio)", "INSERT INTO q VALUES (1, NULL, 3), (2, 2, 2), (3, 3, 1)", "CREATE INDEX qp ON q (prio)", "CREATE TABLE jobs (id INTEGER PRIMARY KEY, s)", "INSERT INTO jobs VALUES (1, 'new')"], JOB = [["UPDATE jobs SET s = 'done' WHERE id = 1"]];
  const A = ["CREATE TABLE a1 (x)", "INSERT INTO a1 (rowid, x) VALUES (7, 'a'), (9, 'b')", "CREATE TABLE a2 (x)", "CREATE TABLE jobs (id INTEGER PRIMARY KEY, s)", "INSERT INTO jobs VALUES (1, 'new')"];
  const O = ["CREATE TABLE o (id INTEGER PRIMARY KEY, w)", "CREATE TABLE i (id INTEGER PRIMARY KEY, o, s)", "INSERT INTO o VALUES (40, 1)"], order = ["INSERT INTO o (w) VALUES (2)"];
  for (const [setup, q] of [
    [O, [order, ["INSERT INTO i (o, s) VALUES (last_insert_rowid(), 'a'), (last_insert_rowid(), 'b')"]]], [O, [order, ["INSERT INTO i (o, s) VALUES (last_insert_rowid(), 'a')"]]], [O, [order, ["INSERT INTO i (o, s) SELECT last_insert_rowid(), w FROM o"]]],
    [O, [order, ["INSERT INTO i (o, s) VALUES ((SELECT MAX(id) FROM o), 'a'), ((SELECT MAX(id) FROM o), 'b')"]]], [O, [["INSERT INTO i (o) VALUES ((SELECT MAX(o) + 1 FROM i)), ((SELECT COUNT(*) FROM i))"]]],
    [Q, [["CREATE UNIQUE INDEX us ON q (pos)"], ["UPDATE OR IGNORE q SET pos = 'same' WHERE prio > 0"]]], [Q, [["CREATE UNIQUE INDEX us ON q (pos)"], ["UPDATE q SET pos = prio WHERE prio > 0"]]],
    [Q, [["UPDATE q SET pos = (SELECT COUNT(*) FROM main.q AS o WHERE o.pos IS NOT NULL) + 1 WHERE prio BETWEEN 1 AND 9"]]], [Q, [["UPDATE q SET pos = (SELECT o.pos FROM main.q AS o WHERE o.id = q.id + 1) WHERE prio > 0"]]],
    [[...Q, "CREATE TRIGGER rn AFTER UPDATE ON jobs BEGIN UPDATE q SET pos = (SELECT COUNT(*) FROM q AS o WHERE o.pos IS NOT NULL) + 1 WHERE prio BETWEEN 1 AND 9; END"], JOB], [[...Q, "CREATE TRIGGER rn AFTER UPDATE ON jobs BEGIN UPDATE q SET pos = (SELECT o.pos FROM q AS o WHERE o.id = q.id + 1) WHERE prio > 0; END"], JOB],
    [[...Q, "CREATE TRIGGER rn AFTER UPDATE ON jobs BEGIN UPDATE OR IGNORE q SET pos = 9 WHERE prio > 0; END"], [["CREATE UNIQUE INDEX qu ON q (pos)"], ...JOB]], [[...A, "CREATE TRIGGER c AFTER UPDATE ON jobs BEGIN INSERT INTO a2 SELECT * FROM a1; END"], JOB],
    [["CREATE TABLE n1 (v)", "INSERT INTO n1 VALUES (1), (2), (3), (4)", "CREATE INDEX nv ON n1 (v DESC)"], [["UPDATE n1 SET v = v + 10 * ((v + 1) IN n1) WHERE v > 0"]]], [A, [["INSERT INTO a2 SELECT (x) FROM a1"]]], [A, [['INSERT INTO a2 SELECT ALL * FROM a1 AS "where"']]]
  ] as [string[], unknown[][]][]) assert.equal(await asBefore(setup, q), "full", JSON.stringify(q));
});

await test("REPLACE on a table that refers to itself, deferred or not: as on r34", async () => {
  for (const act of ["", " ON DELETE CASCADE", " ON DELETE SET NULL"]) for (const deferred of ["", " DEFERRABLE INITIALLY DEFERRED"]) for (const key of ["INTEGER PRIMARY KEY", "TEXT PRIMARY KEY"]) {
    const setup = [`CREATE TABLE p (id ${key}, u UNIQUE, up REFERENCES p (id)${act}${deferred})`, "INSERT INTO p VALUES (1, 1, NULL), (2, 2, NULL), (4, 4, NULL)", "UPDATE p SET up = 1 WHERE id = 2"];
    for (const script of [["INSERT OR REPLACE INTO p VALUES (2, 2, 2)"], ["REPLACE INTO p VALUES (2, 2, 1)"], ["UPDATE p SET u = 9 WHERE id = 4", "UPDATE OR REPLACE p SET u = 1 WHERE id = 4"], ["UPDATE OR REPLACE p SET u = 1 WHERE id = 4; INSERT INTO p VALUES (3, 3, 3)"]]) assert.notEqual(await asBefore(setup, script.map((q) => [q])), "rows", script[0]);
  }
});

await test("a deferred foreign key that SQLite misses on main is missed here too", async () => {
  const late = "DEFERRABLE INITIALLY DEFERRED";
  const setup = ["CREATE TABLE a (id INTEGER PRIMARY KEY, v)", `CREATE TABLE b (id INTEGER PRIMARY KEY, a INTEGER REFERENCES a (id) ${late}, a2 INTEGER REFERENCES a (id) ON DELETE CASCADE ${late})`, `CREATE TABLE c (k PRIMARY KEY, u UNIQUE ON CONFLICT IGNORE, b INTEGER REFERENCES b (id) ON DELETE SET NULL ${late})`, "CREATE TRIGGER t BEFORE INSERT ON c BEGIN DELETE FROM a WHERE v = 3; END"];
  assert.equal(await asBefore(setup, [["INSERT INTO c VALUES (1, 1, 'A') ON CONFLICT DO NOTHING"]]), "full");
});

await test("an UPDATE whose outcome hangs on the order of the rows: as on r34, by a copy first; one unique value at a time is recorded", async () => {
  const T = (end: string, odd = "") => [`CREATE TABLE t (k TEXT, n, u UNIQUE${odd}, v, PRIMARY KEY (k, n))${end}`, "INSERT INTO t VALUES ('9', 2, 'a', 1), ('5', 'v', 'b', 2), ('7', 1, 'c', 3)", "CREATE INDEX t_v ON t (v DESC)"];
  for (const [end, odd] of [["", ""], ["", " ON CONFLICT IGNORE"], [" WITHOUT ROWID", ""]]) {
    for (const q of ["UPDATE t SET u = 'x'", "UPDATE t SET u = 'x' WHERE v > 1", "UPDATE t SET u = 'x' || v", "UPDATE t SET v = (SELECT MAX(v) FROM t) + 1", 'UPDATE "t" SET v = v + (SELECT COUNT(*) FROM [t] AS o WHERE o.v > t.v)']) assert.equal(await asBefore(T(end, odd), [[q]]), "full", q);
    const one = ["INSERT INTO t VALUES ('9', 2, 'z', 0) ON CONFLICT (k, n) DO UPDATE SET u = 'up'", "INSERT INTO t VALUES ('5', 'v', 'z', 0) ON CONFLICT (k, n) DO UPDATE SET u = 'up2'", "UPDATE t SET u = 'x' WHERE k = '9'", "UPDATE t SET u = 'y' WHERE k = '5'", "UPDATE t SET u = u, v = v + 1"];
    assert.equal(await asBefore(T(end, odd), one.map((q) => [q])), end || odd ? "full" : "rows");
  }
});

await test("changes() and last_insert_rowid(): a script and the app's triggers read what they would without a record, also after a copy halfway and a statement that failed", async () => {
  const look = ["SELECT changes() AS c, CAST(last_insert_rowid() AS TEXT) AS l"];
  const setup = ["CREATE TABLE a (id INTEGER PRIMARY KEY, v NOT NULL)", "INSERT INTO a VALUES (1, 1), (2, 2), (3, 3), (4, 4)", "CREATE TABLE c (a INTEGER REFERENCES a (id) ON DELETE CASCADE, k UNIQUE)", "INSERT INTO c VALUES (1, 7), (1, 8)", "CREATE TABLE seen (c, l)"];
  const counts = "CREATE TRIGGER counts AFTER UPDATE ON a BEGIN INSERT INTO seen VALUES (changes(), last_insert_rowid()); END";
  const steps = ["INSERT INTO a (v) VALUES (5), (6)", "UPDATE a SET v = v + 1 WHERE id < 4", "UPDATE a SET id = id + 100 WHERE id = 3", "DELETE FROM a WHERE id = 1", "UPDATE a SET v = 0 WHERE 0", "INSERT INTO a VALUES (50, 1) ON CONFLICT DO NOTHING", "INSERT INTO a VALUES (9223372036854775806, 1)", "INSERT INTO a VALUES (-9223372036854775800, 1), (-5, 1)", "DELETE FROM a WHERE id > 3"];
  const more = ["CREATE TABLE made (x REFERENCES a (id))", "CREATE INDEX i ON a (v)", "ALTER TABLE a ADD COLUMN w DEFAULT 1"];
  assert.equal(await asBefore(setup, steps.flatMap((q) => [[q], look])), "rows");
  assert.equal(await asBefore([...setup, counts], [...steps, ...more].flatMap((q) => [[q], look])), "full");
  // A full copy after each of them; and after each error, of one row and more
  for (const q of [...steps, ...more]) assert.equal(await asBefore(setup, [[steps[0]], [q], ["SELECT 1; SELECT 2"], look, [steps[1]], look]), "full", q);
  for (const q of ["INSERT INTO c VALUES (99, NULL)", "INSERT INTO c VALUES (2, 1), (99, NULL)", "INSERT INTO a VALUES (1, 1)", "INSERT INTO a VALUES (77, 1), (1, 1)", "UPDATE c SET a = 99", "INSERT INTO c VALUES (2, 7) ON CONFLICT DO UPDATE SET a = 99", "INSERT OR FAIL INTO a VALUES (81, 1), (1, 1)"]) assert.equal(await asBefore(setup, [[steps[0]], [q], look, [steps[1]], look]), "full", q);
  // Rows of total_changes() are counted from the first time a script asks
  const d = await db(...setup);
  assert.equal((await d.run({ js: `export default async (db) => { const n = () => db.exec("SELECT total_changes() AS n").one().n; const n0 = n(); db.exec("DELETE FROM c"); return n() - n0; }` })).value, "2");
});

await test("a script that catches the error of an OR ROLLBACK: nothing runs after that, and nothing of ours stays", async () => {
  const setup = ["CREATE TABLE t (id INTEGER PRIMARY KEY, v UNIQUE)", "INSERT INTO t VALUES (1, 'a')"], roll = "db.exec(\"UPDATE t SET v = 'b'\"); ", bad = "db.exec(\"INSERT OR ROLLBACK INTO t VALUES (1, 'z')\");";
  for (const backup of [true, false]) {
    const d = await db(...setup), was = await d.read(), js = (body: string) => d.run({ js: `export default async (db) => { ${roll}${body} }` }, { backup });
    assert.match((await js(`try { ${bad} } catch (e) {} try { db.exec("INSERT INTO t VALUES (9, 'z')"); } catch (e) {}`)).error, /^The script rolled its own work back/);
    // Nothing written after it
    for (const stop of [bad, `try { ${bad} } catch (e) {}`]) assert.match((await js(stop)).error, /^The script rolled its own work back/);
    const now = await d.read();
    same(was, now);
    assert.ok(!now.own.some((o) => /mark|log|undo/.test(o)), String(now.own));
    // An error that isn't one
    const run = await js("try { db.exec(\"INSERT INTO t VALUES (1, 'z')\"); } catch (e) {} db.exec(\"INSERT INTO t VALUES (2, 'c')\")");
    assert.deepEqual([run.ok, run.rowsChanged], [true, 2], run.error);
    assert.ok(!(await d.read()).own.some((o) => /mark/.test(o)));
  }
});

await test("without an undo (withoutUndo, for a deletion that must be final): nothing of it is kept", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE note (person REFERENCES people (id) ON DELETE CASCADE, text)", "INSERT INTO note VALUES (1, 'private')");
  const was = (await d.read()).own;
  for (const script of ["DELETE FROM people WHERE id = 1", { js: `export default async (db) => { db.exec("DELETE FROM people WHERE id = 2; DELETE FROM note"); }` }]) {
    const run = await d.run(script, { backup: false });
    assert.deepEqual([run.ok, run.backup], [true, undefined]);
    assert.deepEqual((await d.read()).own, was);
  }
});

await test("the keys and unique values the script freed are still free, or the undo is refused", async () => {
  for (const [setup, script, later, want] of [
    [PEOPLE, "DELETE FROM people WHERE id = 1", ["INSERT INTO people (email) VALUES ('a@x.io')"], /the key, or another unique value, of 1 row of people \(1\) is in use again/],
    [PEOPLE, "UPDATE people SET email = 'z' WHERE id = 1", ["INSERT INTO people (email) VALUES ('a@x.io')"], /unique value, of 1 row of people \(1\) is in use/],
    [SUBS, "DELETE FROM subs WHERE email = 'b@x'", ["INSERT INTO subs VALUES ('b@x', 'again')"], /of 1 row of subs \(b@x\) is in use/],
    [["CREATE TABLE post (id INTEGER PRIMARY KEY, t)", "INSERT INTO post VALUES (1, 'a'), (2, 'b')"], "DELETE FROM post WHERE id = 2", ["INSERT INTO post (t) VALUES ('new')"], /of 1 row of post \(2\) is in use/],
    [["CREATE TABLE e (id INTEGER PRIMARY KEY, email, off DEFAULT 0)", "CREATE UNIQUE INDEX ee ON e (lower(email)) WHERE off = 0", "INSERT INTO e (email) VALUES ('Ann'), ('Bob')"], "UPDATE e SET off = 1 WHERE id = 1", ["INSERT INTO e VALUES (9, 'ANN', 0)"], /of 1 row of e \(1\) is in use/],
    // The rowid doesn't matter in a table with a key of its own; without one it is the key
    [SUBS, "DELETE FROM subs WHERE email = 'b@x'", ["INSERT INTO subs VALUES ('c@x', 'new'), ('d@x', 'new')"], "undone"],
    [["CREATE TABLE s (v, w)", "INSERT INTO s VALUES (1, 1), (2, 2)"], "DELETE FROM s WHERE v = 2", ["INSERT INTO s VALUES (3, 3)"], /a new row took the place of 1 row of s \(2\)$/m],
    [["CREATE TABLE s (v, w)", "INSERT INTO s VALUES (1, 1), (2, 2)"], "DELETE FROM s WHERE v = 1; UPDATE s SET w = 5", ["INSERT INTO s VALUES (3, 3)"], "undone"],
    // NULLs in a unique key are no key
    [["CREATE TABLE u (a, b, v, UNIQUE (a, b))", "INSERT INTO u VALUES (NULL, 1, 'p'), (NULL, 1, 'q'), (1, 1, 'r')"], "UPDATE u SET v = v || '!'; DELETE FROM u WHERE v = 'q!'", ["INSERT INTO u VALUES (NULL, 1, 'new'), (NULL, 1, 'new')"], "undone"],
    [["CREATE TABLE u (k TEXT PRIMARY KEY, v)", "INSERT INTO u VALUES (NULL, 1), (NULL, 2), ('a', 3)"], "UPDATE u SET v = v * 10; DELETE FROM u WHERE v = 20", ["INSERT INTO u VALUES ('b', 1)"], "undone"]
  ] as [unknown[], string, unknown[], RegExp | "undone"][]) await against(setup, script, later, want);
  // Named, whatever the key: with spaces, of two columns, long, odd
  for (const [table, row, names] of [
    ["k TEXT PRIMARY KEY, v)", "'Ann Smith', 1", '"Ann Smith"'], ["a, b, v, PRIMARY KEY (a, b))", "'a', 1, 1", "a / 1"], ["a, b, v, PRIMARY KEY (a, b))", "'a b', 1, 1", '"a b" / 1'],
    ["k TEXT PRIMARY KEY, v)", "'" + "x".repeat(90) + "', 1", `"${"x".repeat(40)}..."`], ["k TEXT PRIMARY KEY, v)", "'<b>\"hi\"`', 1", '"?b??hi??"'], ["k NOT NULL UNIQUE, v)", "'u', 1", "u"]
  ]) {
    const d = await db(`CREATE TABLE s (${table}`, `INSERT INTO s VALUES (${row})`);
    const run = await d.run("DELETE FROM s");
    await d.app([`INSERT INTO s VALUES (${row})`]);
    const { error } = await d.restore(run);
    assert.ok(error.includes(`unique value, of 1 row of s (${names}) is in use again`), error);
  }
});

await test("the tables the script touched, and what is on them, are the same", async () => {
  const P = ["CREATE TABLE p (id INTEGER PRIMARY KEY, email TEXT, n)", "INSERT INTO p VALUES (1, 'a', 3), (2, 'b', 4)", "CREATE TABLE apart (id INTEGER PRIMARY KEY, p)", "CREATE INDEX pn ON p (n)"];
  const TRIGGER = "CREATE TRIGGER fu AFTER UPDATE ON p BEGIN UPDATE apart SET p = 1; END";
  for (const script of ["UPDATE p SET n = 9", "DELETE FROM p WHERE id = 1", "INSERT INTO p VALUES (3, 'c', 1)"]) {
    for (const [later, want] of [
      [["ALTER TABLE p RENAME COLUMN email TO mail"], /the table p was changed/], [["ALTER TABLE p ADD COLUMN tel DEFAULT 1"], /the table p was changed/],
      [["ALTER TABLE p ADD COLUMN total AS (n * 2)"], /the table p was changed/], [["ALTER TABLE p DROP COLUMN email"], /the table p was changed/],
      [["ALTER TABLE p RENAME TO q"], /the table p is gone, the index pn is gone/], [["DROP TABLE p"], /the table p is gone/], [["DROP TABLE p", "CREATE TABLE p (id, mail)"], /the table p was changed, the index pn is gone/],
      [[TRIGGER], /the trigger fu is new/], [["DROP INDEX pn"], /the index pn is gone/], [["DROP INDEX pn", "CREATE UNIQUE INDEX pn ON p (email)"], /the index pn was changed/],
      [["CREATE UNIQUE INDEX pe ON p (email)"], /the index pe is new/], [["CREATE VIEW v AS SELECT email FROM p"], /the view v is new/]
    ] as [string[], RegExp][]) await against(P, script, later, want);
    // Elsewhere, or the same again: fine
    await against(P, script, ["ALTER TABLE apart ADD COLUMN m", "CREATE INDEX ap ON apart (p)", "CREATE TABLE more (a)", "DROP INDEX pn", "CREATE INDEX pn ON p (n)"], "undone");
  }
  // Made again, all the same: the rows tell
  const again = ["CREATE TABLE f (id INTEGER PRIMARY KEY, email TEXT, n)", "INSERT INTO f SELECT * FROM p", "DROP TABLE p", P[0], "INSERT INTO p SELECT * FROM f", "DROP TABLE f", P[3]];
  await against(P, "UPDATE p SET n = 9", again, "undone");
  await against(P, "UPDATE p SET n = 9", [...again, "UPDATE p SET email = 'x' WHERE id = 2"], /1 row of p \(2\) was changed/);
  // Names in what was there already say nothing about a table with that name
  await against([...P, "CREATE TABLE tags (id)", "CREATE VIEW old AS SELECT email AS tags FROM p"], "INSERT INTO tags VALUES (1)", ["INSERT INTO p VALUES (5, 'e', 1)"], "undone");
});

await test("a row saved since belongs to a row that goes, or to a key that gets another row: refused", async () => {
  const CASCADE = "REFERENCES cust (id) ON UPDATE CASCADE ON DELETE CASCADE";
  const GAP = "DELETE FROM cust WHERE id = 1; UPDATE cust SET id = 1 WHERE id = 2; UPDATE cust SET id = 2 WHERE id = 3";
  const RELOAD = { js: `export default async (db) => { const all = db.exec("SELECT name FROM cust ORDER BY name DESC").toArray(); db.exec("DELETE FROM cust"); let i = 1; for (const x of all) db.exec("INSERT INTO cust VALUES (?, ?)", i++, x.name); }` };
  for (const [key, ref, script, later, which] of [
    ["INTEGER PRIMARY KEY", CASCADE, GAP, "INSERT INTO ord VALUES (2, 1, 'cup')", "2"],
    ["INTEGER PRIMARY KEY", CASCADE, RELOAD, "INSERT INTO ord VALUES (2, 1, 'for Cas'), (3, 3, 'for Ann')", "2, 3"],
    ["INTEGER PRIMARY KEY", CASCADE, "DELETE FROM cust WHERE id = 3; INSERT INTO cust VALUES (3, 'Dora')", "INSERT INTO ord VALUES (2, 3, 'by Dora')", "2"],
    ["INTEGER PRIMARY KEY", CASCADE, "INSERT INTO cust VALUES (9, 'Dora')", "INSERT INTO ord VALUES (2, 9, 'by Dora')", "2"],
    ["INTEGER PRIMARY KEY", CASCADE, "UPDATE cust SET id = id + 100 WHERE id = 1", "INSERT INTO ord VALUES (2, 101, 'by Ann')", "2"],
    ["TEXT PRIMARY KEY", CASCADE, "UPDATE cust SET id = 't' WHERE id = '1'; UPDATE cust SET id = '1' WHERE id = '2'; UPDATE cust SET id = '2' WHERE id = 't'", "INSERT INTO ord VALUES (2, '1', 'for Bob')", "2"]
  ] as [string, string, string | { js: string }, string, string][]) {
    for (const auto of key.startsWith("TEXT") ? [""] : ["", " AUTOINCREMENT"]) for (const type of ["", " INTEGER", " TEXT"]) {
      const setup = [`CREATE TABLE cust (id ${key}${auto}, name)`, `CREATE TABLE ord (id INTEGER PRIMARY KEY, cust${type} ${ref}, what)`, "INSERT INTO cust VALUES (1, 'Ann'), (2, 'Bob'), (3, 'Cas')", "INSERT INTO ord VALUES (1, 2, 'hat')"];
      await against(setup, script, [], "undone");
      await against(setup, script, [later], new RegExp(`\\d rows? of ord \\(${which}\\) (was|were) saved, and belongs? to a row of cust that the script added or gave its key`));
    }
  }
  const CUST = ["CREATE TABLE cust (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name)", "INSERT INTO cust VALUES (1, 'a@x.io', 'Ann'), (2, 'b@x.io', 'Bob'), (3, 'c@x.io', 'Cas')"];
  const ORD = [...CUST, `CREATE TABLE ord (id INTEGER PRIMARY KEY, cust ${CASCADE}, what)`, "INSERT INTO ord VALUES (1, 2, 'hat')"];
  for (const [setup, script, later, want] of [
    // Other columns changed: an order since is fine
    [ORD, "UPDATE cust SET name = upper(name); DELETE FROM cust WHERE id = 1; INSERT INTO cust VALUES (9, 'bot', 'bot')", ["INSERT INTO ord VALUES (2, 3, 'cup')", "UPDATE ord SET what = 'paid' WHERE id = 1"], "undone"],
    // An order the script moved along, changed since
    [ORD, GAP, ["UPDATE ord SET what = 'paid' WHERE id = 1"], /1 row of ord \(1\) was changed or deleted/],
    // By another column, two columns, another type of the same number
    [[...CUST, "CREATE TABLE mail (id INTEGER PRIMARY KEY, e REFERENCES cust (email))"], "UPDATE cust SET email = 't' WHERE id = 1; UPDATE cust SET email = 'a@x.io' WHERE id = 2; UPDATE cust SET email = 'b@x.io' WHERE id = 1", ["INSERT INTO mail VALUES (1, 'a@x.io')"], /1 row of mail \(1\) was saved, and belongs to a row of cust/],
    [["CREATE TABLE seat (hall, nr, who, PRIMARY KEY (hall, nr))", "INSERT INTO seat VALUES ('a', 1, 'Ann'), ('a', 2, 'Bob')"], "UPDATE seat SET nr = 0 WHERE nr = 1; UPDATE seat SET nr = 1 WHERE nr = 2", ["CREATE TABLE ticket (code TEXT PRIMARY KEY, h, n, FOREIGN KEY (h, n) REFERENCES seat)", "INSERT INTO ticket VALUES ('for Bob', 'a', 1)"], /1 row of ticket \("for Bob"\) was saved, and belongs to a row of seat/],
    ...[["TEXT", "", 2], ["TEXT", "INTEGER", 2], ["", "TEXT", "'2'"], ["INTEGER", "", "'2'"], ["TEXT COLLATE NOCASE", "", "'B'"]].map(([to, from, v]) => [[`CREATE TABLE p (id ${to} PRIMARY KEY, n)`, `CREATE TABLE c (id TEXT PRIMARY KEY, p ${from} REFERENCES p (id))`, `INSERT INTO p VALUES (1, 'a'), (${v === "'B'" ? "'b'" : v}, 'b')`], `DELETE FROM p WHERE n = 'b'; INSERT INTO p VALUES (${v}, 'new')`, [`INSERT INTO c VALUES ('x', ${v})`], /1 row of c \(x\) was saved, and belongs to a row of p/]),
    ...["'2.50'", "'2.5'", "2.5"].map((v) => [["CREATE TABLE p (v REAL PRIMARY KEY, n)", "CREATE TABLE c (id TEXT PRIMARY KEY, p TEXT REFERENCES p (v))", "INSERT INTO p VALUES (1.5, 'a'), (2.5, 'b')"], "UPDATE p SET v = 9 WHERE v = 1.5; UPDATE p SET v = 1.5 WHERE v = 2.5; UPDATE p SET v = 2.5 WHERE v = 9", [`INSERT INTO c VALUES ('x', ${v})`], /1 row of c \(x\) was saved, and belongs to a row of p/]),
    [["CREATE TABLE p (id INTEGER PRIMARY KEY, n)", "CREATE TABLE c (id TEXT PRIMARY KEY, p TEXT REFERENCES p (id))", "INSERT INTO p VALUES (10, 'a'), (11, 'b')"], "UPDATE p SET id = 9 WHERE id = 11; UPDATE p SET id = 11 WHERE id = 10; UPDATE p SET id = 10 WHERE id = 9", ["INSERT INTO c VALUES ('x', '1e1')"], /1 row of c \(x\) was saved, and belongs to a row of p/]
  ] as [unknown[], string, unknown[], RegExp | "undone"][]) await against(setup, script, later, want);
});

await test("a row put back has the parent it had: gone, or a newer one, refuses the undo; orphans of before come back as orphans", async () => {
  const C = (key: string) => [`CREATE TABLE c (id ${key}, name TEXT)`, "CREATE TABLE o (id INTEGER PRIMARY KEY, c REFERENCES c (id), what TEXT)", "INSERT INTO c VALUES (1, 'Ann'), (2, 'Bob')", "INSERT INTO o VALUES (1, 2, 'of Bob')"];
  // Its parent deleted since: also next to an old orphan
  for (const orphan of [[], [["fk off"], "INSERT INTO m VALUES ('gone', 1)"]]) {
    const team = ["CREATE TABLE team (id TEXT PRIMARY KEY)", `CREATE TABLE m (t REFERENCES team (id), u, PRIMARY KEY (t, u))`, "INSERT INTO team VALUES ('a'), ('b')", "INSERT INTO m VALUES ('a', 1), ('b', 1)", ...orphan, "PRAGMA foreign_keys = ON"];
    await against(team, "DELETE FROM m WHERE t = 'b'", ["DELETE FROM team WHERE id = 'b'"], /1 row of m \(b \/ 1\) belongs to a row of team that is gone or was made anew/);
    // The script cleans up orphans: undone, they are back
    if (orphan.length) await against(team, "DELETE FROM m WHERE t = 'gone'", ["INSERT INTO team VALUES ('c')"], "undone");
  }
  await against(C("INTEGER PRIMARY KEY AUTOINCREMENT"), "UPDATE o SET c = 1", ["DELETE FROM c WHERE id = 2"], /1 row of o \(1\) belongs to a row of c that is gone or was made anew/);
  // Its number given to a newer one: seen when that is higher than any of then
  await against([...C("INTEGER PRIMARY KEY"), ["fk off"], "INSERT INTO o VALUES (7, 3, 'lost')", "PRAGMA foreign_keys = ON"], "DELETE FROM o WHERE id = 7", ["INSERT INTO c (name) VALUES ('Cas')"], "undone");
  await against(C("TEXT PRIMARY KEY"), "DELETE FROM o", ["DELETE FROM c WHERE id = '2'", "INSERT INTO c VALUES ('3', 'x'), ('2', 'Bob the second')"], /1 row of o \(1\) belongs to a row of c that is gone or was made anew/);
  await against(["CREATE TABLE c (id INTEGER PRIMARY KEY)", "CREATE TABLE o (id INTEGER PRIMARY KEY, c REFERENCES c (id))", "INSERT INTO c VALUES (9007199254740993)", "INSERT INTO o VALUES (1, 9007199254740993)"], "DELETE FROM o", [], "undone");
  // Parent and child deleted by the script come back together, next to new ones
  await against(C("TEXT PRIMARY KEY"), "DELETE FROM o; DELETE FROM c WHERE id = 2", ["INSERT INTO c VALUES ('3', 'new')", "INSERT INTO o VALUES (2, '3', 'new')"], "undone");
});

await test("what it can't see (on the card): the same value, what wasn't saved because of the script, a number given out again", async () => {
  const unseen = async (setup: string[], script: string, later: string[], now: string, want: unknown[], never: unknown[]) => {
    const d = await db(...setup), other = await db(...setup);
    const run = await d.run(script);
    for (const x of [d, other]) await x.app(later);
    assert.equal((await d.restore(run)).ok, true, script);
    const of = async (x: Db) => (await x.app([now]))[0].map((r: any) => Object.values(r).join(" "));
    assert.deepEqual([await of(d), await of(other)], [want, never], script);
  };
  await unseen(["CREATE TABLE u (id INTEGER PRIMARY KEY, news)", "INSERT INTO u VALUES (1, 1), (2, 1)"], "UPDATE u SET news = 0", ["UPDATE u SET news = 0 WHERE id = 2"], "SELECT id, news FROM u", ["1 1", "2 1"], ["1 1", "2 0"]);
  await unseen(["CREATE TABLE s (email TEXT PRIMARY KEY, src DEFAULT 'web')"], "INSERT INTO s (email) VALUES ('a@x'), ('b@x')", ["INSERT OR IGNORE INTO s (email) VALUES ('a@x')"], "SELECT email FROM s", [], ["a@x"]);
  await unseen(["CREATE TABLE c (id INTEGER PRIMARY KEY, name TEXT)", "CREATE TABLE o (id INTEGER PRIMARY KEY, c REFERENCES c (id) ON DELETE CASCADE)", "INSERT INTO c VALUES (1, 'Ann'), (2, 'Bob')", "INSERT INTO o VALUES (1, 2)"], "DELETE FROM o WHERE id = 1", ["DELETE FROM c WHERE id = 2", "INSERT INTO c (name) VALUES ('Cas')"], "SELECT o.id, name FROM o JOIN c ON c.id = o.c", ["1 Cas"], []);
});

await test("the data from before the script, for a correcting one: key, before, after and now, a page at a time", async () => {
  const d = await db(...PEOPLE, "CREATE TABLE big (id INTEGER PRIMARY KEY, v)", "INSERT INTO big VALUES (9007199254740993, 1)", "CREATE TABLE bare (v)", "INSERT INTO bare VALUES (x'00ff'), ('b')");
  const run = await d.run("UPDATE people SET plan = 'pro' WHERE id < 3; DELETE FROM people WHERE id = 3; INSERT INTO people (email) VALUES ('d@x.io'); UPDATE big SET v = 2; DELETE FROM bare WHERE rowid = 1");
  await d.app(["UPDATE people SET name = 'Anna' WHERE id = 1", "DELETE FROM people WHERE id = 2"]);
  const all = await d.changes(run);
  assert.deepEqual([all.ok, all.next], [true, null]);
  assert.deepEqual(all.rows, [
    { table: "people", key: { id: 1 }, before: { name: "Ann", plan: "free" }, after: { name: "Ann", plan: "pro" }, now: { name: "Anna", plan: "pro" } },
    { table: "people", key: { id: 2 }, before: { plan: "free" }, after: { plan: "pro" }, now: null },
    { table: "people", key: { id: 3 }, before: { id: 3, email: "c@x.io", name: "Cas", plan: "free" }, after: null, now: null },
    { table: "big", key: { id: "9007199254740993" }, before: { v: 1 }, after: { v: 2 }, now: "as after" },
    { table: "bare", key: { rowid: "1" }, before: { v: "x'00ff'" }, after: null, now: null },
    { table: "people", key: { id: 4 }, before: null, after: { id: 4, email: "d@x.io", name: null, plan: "free" }, now: "as after" }
  ]);
  // Pages: each row once, also when one alone is over the size
  const pages: any[] = [];
  for (let from = 0, i = 0; i < 20; i++) {
    const page = await d.changes(run, from, 150);
    assert.ok(page.rows.length, "a row a page at least");
    pages.push(...page.rows);
    if (!page.next) break;
    from = page.next;
  }
  assert.deepEqual(pages, all.rows);
  // By its key also when the row was loaded again; an undone run, and a table that changed
  const s = await db(...SUBS), reload = await s.run("DELETE FROM subs; INSERT INTO subs VALUES ('b@x', 'new'), ('a@x', 'old')");
  assert.deepEqual((await s.changes(reload)).rows, [{ table: "subs", key: { email: "a@x" }, before: {}, after: {}, now: "as after" }, { table: "subs", key: { email: "b@x" }, before: { tag: "old" }, after: { tag: "new" }, now: "as after" }]);
  await s.app(["ALTER TABLE subs RENAME COLUMN email TO mail"]);
  assert.equal((await s.changes(reload)).rows[0].now, "its table changed");
  const full = await d.run("ALTER TABLE big DROP COLUMN v");
  assert.match((await d.changes(full)).error, /NO_RESTORE_POINT: this run has no list of its rows/);
});

await test("the data from before: long values by their size, and in parts; compared whole; an answer is never over its size", async () => {
  const MAX = 64 * 1024, A = "printf('%.*c', 70000, 'a')";
  // All parts of a value, on each side
  const whole = async (d: Db, run: any, table: string, key: any, column: string) => {
    const sides: Record<string, any> = {};
    for (let part = 1, parts = 1; part <= parts; part++) {
      const out = await d.call({ [OP_HEADER]: RESTORE_OP }, { backup: run.backup.id, read: { value: { table, key, column, part }, maxBytes: MAX } });
      assert.ok(out.ok, out.error);
      assert.ok(JSON.stringify(out).length <= MAX, "a part fits");
      parts = out.parts;
      for (const [side, v] of Object.entries(out.value as Record<string, any>)) {
        if (!v || typeof v !== "object" || "value" in v) { sides[side] = v; continue; }
        sides[side] ??= { text: "", base64: [] };
        if ("text" in v) { assert.ok(!/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(v.text), "whole characters"); sides[side].text += v.text; }
        else sides[side].base64.push(Buffer.from(v.base64, "base64"));
      }
    }
    return sides;
  };
  const hash = (v: any) => (v?.base64?.length ? Buffer.concat(v.base64).toString("hex") : v?.text);
  const d = await db("CREATE TABLE page (slug TEXT PRIMARY KEY, html, img)", `INSERT INTO page VALUES ('home', ${A} || 'x', zeroblob(50000)), ('help', ${A} || 'x', NULL)`);
  const run = await d.run(`UPDATE page SET html = replace(html, 'x', 'y'), img = CAST('${"0".repeat(20000)}' AS BLOB) WHERE slug = 'home'; DELETE FROM page WHERE slug = 'help'`);
  await d.app([`UPDATE page SET html = ${A} || 'z'`]);
  assert.deepEqual((await d.changes(run, 0, MAX)).rows, [
    { table: "page", key: { slug: "home" }, before: { html: "(text, 70001 characters: differs from after)", img: "(blob, 50000 bytes: differs from after)" }, after: { html: "(text, 70001 characters)", img: "(blob, 20000 bytes)" }, now: { html: "(text, 70001 characters: differs from after)", img: "(blob, 20000 bytes: same as after)" } },
    { table: "page", key: { slug: "help" }, before: { slug: "help", html: "(text, 70001 characters)", img: null }, after: null, now: null }
  ]);
  const html = await whole(d, run, "page", { slug: "home" }, "html"), a = "a".repeat(70000);
  assert.deepEqual([html.before.text === a + "x", html.after.text === a + "y", html.now.text === a + "z"], [true, true, true]);
  const img = await whole(d, run, "page", { slug: "home" }, "img");
  assert.deepEqual([hash(img.before) === "00".repeat(50000), hash(img.after) === "30".repeat(20000), img.now], [true, true, "as after"]);
  assert.deepEqual(await whole(d, run, "page", { slug: "help" }, "img"), { before: { value: null }, after: null, now: null });
  // Text that grows in JSON; characters of two halves
  const odd = await db("CREATE TABLE o (id INTEGER PRIMARY KEY, v)", ["INSERT INTO o VALUES (1, ?), (2, ?)", "\u0001\"".repeat(40000), "x" + "\u{1f600}".repeat(40000)]);
  const oddRun = await odd.run("DELETE FROM o");
  assert.ok((await whole(odd, oddRun, "o", { id: 1 }, "v")).before.text === "\u0001\"".repeat(40000));
  assert.ok((await whole(odd, oddRun, "o", { id: 2 }, "v")).before.text === "x" + "\u{1f600}".repeat(40000));
  // Found by its key as the rows show it, whatever it is
  const k = await db("CREATE TABLE k (id PRIMARY KEY, v)", "INSERT INTO k VALUES (9007199254740993, 'big'), (x'00ff', 'blob'), (1.5, 'real'), (NULL, 'null'), ('a b', 'text'), (7, 'int')", "CREATE TABLE bare (v)", "INSERT INTO bare VALUES ('r1'), ('r2')", "CREATE TABLE two (a, b, v, PRIMARY KEY (a, b))", "INSERT INTO two VALUES ('a', 1, 'ab')");
  const kRun = await k.run("DELETE FROM k; DELETE FROM bare; DELETE FROM two");
  const all = (await k.changes(kRun)).rows;
  assert.equal(all.length, 9);
  for (const r of all) assert.equal((await whole(k, kRun, r.table, r.key, "v")).before.text, r.before.v, JSON.stringify(r.key));
  for (const [value, error] of [[{ table: "none", key: { id: 7 }, column: "v" }, /touched no table none/], [{ table: "k", key: { id: 7 }, column: "x" }, /no column x of k/], [{ table: "k", key: {}, column: "v" }, /key must have id/], [{ table: "k", key: { id: 8 }, column: "v" }, /no such row of k/], [{ table: "k", key: { id: 7 }, column: "v", part: 2 }, /has 1 part\./]] as [any, RegExp][]) {
    assert.match((await k.call({ [OP_HEADER]: RESTORE_OP }, { backup: kRun.backup.id, read: { value, maxBytes: MAX } })).error, error);
  }
  // One row over the size of an answer: changed, or deleted
  const cols = Array.from({ length: 90 }, (_, i) => "c" + i);
  for (const [n, script] of [[60000, `UPDATE t SET ${cols.slice(0, 20).map((c) => `${c} = ${c} || 'b'`).join(", ")}`], [20000, "DELETE FROM t"], [900, "DELETE FROM t"], [700, "DELETE FROM t"]] as [number, string][]) {
    const w = await db(`CREATE TABLE t (id INTEGER PRIMARY KEY, ${cols.join(", ")})`, `INSERT INTO t VALUES (1, ${cols.map((_, i) => (n > 20000 && i >= 20 ? "1" : `printf('%.*c', ${n}, 'a')`)).join(", ")}), (2, ${cols.map(() => "2").join(", ")})`);
    const page = await w.changes(await w.run(script), 0, MAX);
    assert.ok(JSON.stringify(page.rows).length <= MAX + 100, `${n}: ${JSON.stringify(page.rows).length}`);
    assert.equal(page.rows[0].before.c0, n === 700 ? "a".repeat(700) : `(text, ${n} characters${n === 60000 ? ": differs from after" : ""})`);
  }
  // The same in JSON, not in SQLite
  const n = await db("CREATE TABLE n (id INTEGER PRIMARY KEY, v)", "INSERT INTO n VALUES (1, 1), (2, 1), (3, 9007199254740993), (4, 9e999), (5, 1)");
  const types = await n.run("UPDATE n SET v = CASE id WHEN 1 THEN 1.0 WHEN 2 THEN '1' WHEN 3 THEN '9007199254740993' WHEN 5 THEN 2 END");
  await n.app(["UPDATE n SET v = 2.0 WHERE id = 5"]);
  assert.deepEqual((await n.changes(types)).rows.map((r: any) => [r.before.v, r.after.v, r.now.v ?? r.now]), [["integer 1", "real 1.0", "as after"], [1, "1", "as after"], ["integer 9007199254740993", "text '9007199254740993'", "as after"], ["9.0e+999", null, "as after"], ["integer 1", "integer 2", "real 2.0"]]);
});

await test("a refused undo changes no byte, also of ours, and works once its cause is gone; stopped halfway it is all or nothing; visitors write meanwhile", async () => {
  const setup = [
    "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, email UNIQUE, v)", "CREATE TABLE kid (id INTEGER PRIMARY KEY AUTOINCREMENT, t REFERENCES t (id) ON DELETE CASCADE, v)",
    "WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 9000) INSERT INTO t SELECT i, 'e' || i, 'v' FROM c", "INSERT INTO kid SELECT id, id, 'k' FROM t WHERE id <= 3000"
  ];
  let d = await db(...setup);
  let run = await d.run("UPDATE t SET v = 'x' WHERE id < 4000; DELETE FROM t WHERE id IN (5, 6000)");
  await d.app(["INSERT INTO t (email) VALUES ('e6000')"]);
  const ours = async () => JSON.stringify(await d.app(["SELECT type, name, sql FROM sqlite_master ORDER BY name", "SELECT * FROM _openpolsia_backups"]));
  const was = await ours();
  for (let i = 0; i < 2; i++) await refused(d, run, /of 1 row of t \(6000\) is in use again/);
  assert.equal(await ours(), was);
  await d.app(["DELETE FROM t WHERE email = 'e6000'"]);
  assert.equal((await d.restore(run)).ok, true);
  // Asked again, as the platform lost the answer: the same, and nothing changes
  const once = await d.read(true);
  assert.deepEqual((await d.restore(run)).restored, { kind: "rows" });
  assert.deepEqual((await d.read(true)).tables, once.tables);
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
  run = await d.run("UPDATE t SET v = 'x' || id WHERE id < 7000; DELETE FROM kid WHERE id < 2000");
  const undo = d.restore(run);
  const all = await Promise.all(Array.from({ length: 30 }, (_, j) => d.app([`INSERT INTO t (email, v) VALUES ('n${j}', 'n')`, `DELETE FROM t WHERE id = ${7000 + j}`, "INSERT INTO kid (t) VALUES (9999999)"], true)));
  assert.equal((await undo).ok, true);
  assert.ok(all.every((x: any) => /FOREIGN KEY/.test(x[2].error)), "foreign keys hold for visitors");
  assert.deepEqual(Object.values((await d.app(["SELECT SUM(v = 'n') AS n, SUM(id BETWEEN 7000 AND 7029) AS g FROM t"]))[0][0]), [30, 0]);
});

await test("two runs: each undone on its own, in either order, also one recorded by row and one a full copy; the newest two are kept", async () => {
  const d = await db(...PEOPLE);
  const zero = await d.read();
  const first = await d.run("UPDATE people SET plan = 'one' WHERE id = 1");
  const second = await d.run("UPDATE people SET name = 'two' WHERE id = 2");
  assert.equal((await d.restore(first)).ok, true);
  assert.equal((await d.restore(second)).ok, true);
  same(zero, await d.read());
  // The same rows: the newer one first
  const one = await d.run("UPDATE people SET plan = 'one'");
  const mid = await d.read();
  const two = await d.run("UPDATE people SET name = 'two'");
  await refused(d, one, /3 rows of people \(1, 2, 3\) were changed or deleted/);
  assert.equal((await d.restore(two)).ok, true);
  same(mid, await d.read());
  assert.equal((await d.restore(one)).ok, true);
  same(zero, await d.read());
  const a = await d.run("UPDATE people SET plan = 'one'");
  const b = await d.run("UPDATE people SET name = 'two'; ALTER TABLE people DROP COLUMN plan");
  assert.equal(b.backup.kind, "full");
  assert.equal((await d.restore(b)).ok, true);
  same(mid, await d.read());
  assert.equal((await d.restore(a)).ok, true);
  same(zero, await d.read());
  assert.match((await d.restore(one)).error, /NO_RESTORE_POINT/);
  assert.equal((await d.app(["SELECT COUNT(*) AS n FROM _openpolsia_backups"]))[0][0].n, BACKUP_LIMITS.keep);
});

await test("text that names our tables is only text; a table of ours named in any way is refused", async () => {
  const d = await db(...PEOPLE);
  await roundTrip(d, "UPDATE people SET name = '_openpolsia_backups'; UPDATE people SET plan = 'see _openpolsia_x' WHERE name IN ('a', '_openpolsia_backups'); INSERT INTO people (email, name) VALUES ('_openpolsia_1', 'it''s _openpolsia_ -- text; and more')");
  await d.run("UPDATE people SET name = 'x'");
  const before = await d.read();
  for (const name of ["_openpolsia_backups", "'_openpolsia_backups'", '"_openpolsia_backups"', "`_OpenPolsia_backups`", "[_openpolsia_backups]", "main.'_openpolsia_backups'", "/* x */ '_openpolsia_backups'", "-- '\n'_openpolsia_backups'"]) {
    for (const s of [`DELETE FROM ${name}`, `UPDATE ${name} SET seq = '[]'`, `UPDATE ${name} SET id = id || 'x'`]) {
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
  const again = await d.run("CREATE TABLE r34 (a)");
  assert.equal(again.ok, true, JSON.stringify(again));
  d.runtime = "now";
  assert.equal((await d.restore(run)).ok, true);
  d.runtime = "r34";
  for (let i = 0; i < 2; i++) assert.equal((await d.run("UPDATE people SET plan = 'more'")).ok, true);
  const of = async (kind: string) => (await d.read()).own.filter((o) => o.startsWith(kind) && o.includes(run.backup.id));
  assert.deepEqual(await of("table"), [], "r34 dropped the log with its point");
});

// (A server keeps the sandbox of every script it ran: after about a thousand it is out of memory)
await mf.dispose();
mf = server();
await test("25 scripts as a founder's AI writes them, on 13 MB: recorded, refused with nothing changed, or recorded once written as NO_BACKUP says", async () => {
  const d = await db(
    "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT, plan TEXT DEFAULT 'free', created_at TEXT)", "CREATE TABLE orders (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL, total INTEGER, note TEXT, created_at TEXT)", "CREATE INDEX orders_user ON orders(user_id)",
    "CREATE TABLE products (id INTEGER PRIMARY KEY, slug TEXT UNIQUE, name TEXT, price INTEGER, position INTEGER)", "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)", "CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, body TEXT, updated_at TEXT)",
    "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 4000) INSERT INTO users (email, name, created_at) SELECT CASE WHEN i % 10 = 0 THEN ' User' || i || '@Example.com ' ELSE 'user' || i || '@example.com' END, 'User ' || i, '2026-01-01' FROM c",
    "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 8000) INSERT INTO orders SELECT 'o' || i, 1 + i % 4000, CASE i % 3 WHEN 0 THEN 'canceled' WHEN 1 THEN 'paid' ELSE 'open' END, i * 100, NULL, '2026-02-01' FROM c",
    "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 40) INSERT INTO products SELECT i, 'p-' || i, 'Product ' || i, i * 1000, i FROM c", "INSERT INTO settings VALUES ('currency','EUR'),('vat','21')",
    "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i < 600) INSERT INTO posts SELECT i, 'Post ' || i, hex(zeroblob(10000)), '2026-01-01' FROM c", "UPDATE users SET email = 'test' || id || '@test.com' WHERE id > 3990"
  );
  const js = (body: string) => ({ js: `export default async (db, env) => {\n${body}\n}` });
  const lower = js("for (const r of db.exec('SELECT id, email FROM users WHERE email != lower(trim(email))').toArray()) db.exec('UPDATE users SET email = ? WHERE id = ?', r.email.trim().toLowerCase(), r.id);");
  // [what it does, the script, rewritten]. No rewrite: a schema change has no undo by row
  type Script = string | { js: string };
  const scripts: [string, Script, Script?][] = [
    ["lowercase and trim emails", "UPDATE users SET email = lower(trim(email)) WHERE email != lower(trim(email));", lower], ["lowercase emails, no WHERE", "UPDATE users SET email = lower(trim(email));", lower],
    ["one email typo", "UPDATE users SET email = 'jan@example.com' WHERE email = 'user5@example.com';"],
    ["add a column and backfill", "-- currency of each product\nALTER TABLE products ADD COLUMN currency TEXT NOT NULL DEFAULT 'EUR';\nUPDATE products SET currency = 'USD' WHERE price > 20000;"],
    ["add a column and backfill, one exec", js("db.exec(`ALTER TABLE products ADD COLUMN currency TEXT; UPDATE products SET currency = 'EUR';`);")],
    ["ADD COLUMN in a try, it exists", js("try { db.exec(`ALTER TABLE users ADD COLUMN plan TEXT`); } catch (e) { /* exists */ }\ndb.exec(`UPDATE users SET plan = 'pro' WHERE id = 7`);"), js("const has = db.exec(`SELECT name FROM pragma_table_info('users')`).toArray().some((c) => c.name === 'plan'); if (!has) db.exec(`ALTER TABLE users ADD COLUMN plan TEXT`);\ndb.exec(`UPDATE users SET plan = 'pro' WHERE id = 7`);")],
    ["delete test rows", "DELETE FROM orders WHERE user_id IN (SELECT id FROM users WHERE email LIKE '%@test.com');\nDELETE FROM users WHERE email LIKE '%@test.com';", js("for (const u of db.exec(\"SELECT id FROM users WHERE email LIKE '%@test.com'\").toArray()) { db.exec('DELETE FROM orders WHERE user_id = ?', u.id); db.exec('DELETE FROM users WHERE id = ?', u.id); }")],
    ["delete test users, cascade", js("return db.exec(\"DELETE FROM users WHERE email LIKE '%@test.com' RETURNING id\").toArray().length;"), js("db.exec(\"DELETE FROM users WHERE email LIKE '%@test.com'\"); return db.exec('SELECT changes() AS n').one().n;")],
    ["import a list", js("const list = [['ann@x.com','Ann'],['bob@x.com','Bob; the builder'],['user9@example.com','Dup']];\nfor (const [email, name] of list) db.exec('INSERT INTO users (email, name) VALUES (?, ?) ON CONFLICT (email) DO UPDATE SET name = excluded.name', email, name);\nreturn db.exec('SELECT COUNT(*) AS n FROM users').one().n;")],
    ["import a list, OR IGNORE", "INSERT OR IGNORE INTO users (email, name) VALUES ('ann@x.com', 'Ann'), ('bob@x.com', 'Bob; the builder'), ('user9@example.com', 'Dup');", "INSERT INTO users (email, name) VALUES ('ann@x.com', 'Ann') ON CONFLICT (email) DO NOTHING; INSERT INTO users (email, name) VALUES ('bob@x.com', 'Bob; the builder') ON CONFLICT (email) DO NOTHING; INSERT INTO users (email, name) VALUES ('user9@example.com', 'Dup') ON CONFLICT (email) DO NOTHING;"],
    ["a setting, OR REPLACE", "INSERT OR REPLACE INTO settings (key, value) VALUES ('vat', '9');", "INSERT INTO settings (key, value) VALUES ('vat', '9') ON CONFLICT (key) DO UPDATE SET value = excluded.value;"],
    ["rename a status", "UPDATE orders SET status = 'cancelled' WHERE status = 'canceled';"],
    ["dedupe users", "DELETE FROM users WHERE id NOT IN (SELECT MIN(id) FROM users GROUP BY substr(lower(trim(email)), 1, 6));", js("const keep = new Set(db.exec('SELECT MIN(id) AS id FROM users GROUP BY substr(lower(trim(email)), 1, 6)').toArray().map((r) => r.id)); for (const u of db.exec('SELECT id FROM users').toArray()) if (!keep.has(u.id)) db.exec('DELETE FROM users WHERE id = ?', u.id);")],
    ["reorder products", "UPDATE products SET position = position + 1 WHERE position >= 5;\nINSERT INTO products (slug, name, price, position) VALUES ('new', 'New', 500, 5);"],
    ["slugs from the name", "UPDATE products SET slug = lower(replace(name, ' ', '-'));", js("for (const p of db.exec('SELECT id, name FROM products').toArray()) db.exec('UPDATE products SET slug = ? WHERE id = ?', p.name.toLowerCase().replaceAll(' ', '-'), p.id);")],
    ["prices up 10%", "UPDATE products SET price = CAST(ROUND(price * 1.1) AS INTEGER);"],
    ["a total per user", "ALTER TABLE users ADD COLUMN spent INTEGER DEFAULT 0;\nUPDATE users SET spent = (SELECT COALESCE(SUM(total), 0) FROM orders WHERE orders.user_id = users.id);"],
    ["a migration: table, index, copy", "CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE);\nCREATE INDEX IF NOT EXISTS orders_status ON orders(status);\nINSERT INTO tags (name) SELECT DISTINCT plan FROM users;"], ["drop an old column", "ALTER TABLE orders DROP COLUMN note;"],
    ["a guard that throws", js("const n = db.exec(\"UPDATE orders SET status = 'paid' WHERE id = 'o2'\").rowsWritten; if (n !== 1) throw new Error('expected 1 row, got ' + n);"), js("db.exec(\"UPDATE orders SET status = 'paid' WHERE id = 'o2'\"); const n = db.exec('SELECT changes() AS n').one().n; if (n !== 1) throw new Error('expected 1 row, got ' + n);")],
    ["check which tables there are", js("const t = db.exec(\"SELECT name FROM sqlite_master WHERE type = 'table'\").toArray().map((r) => r.name); if (t.includes('orders')) db.exec(\"UPDATE orders SET status = 'paid' WHERE id = 'o2'\");"), js("const t = db.exec(\"SELECT name FROM pragma_table_info('orders')\").toArray(); if (t.length) db.exec(\"UPDATE orders SET status = 'paid' WHERE id = 'o2'\");")],
    ["BEGIN and COMMIT", "BEGIN TRANSACTION;\nUPDATE orders SET status = 'paid' WHERE id = 'o2';\nCOMMIT;", "UPDATE orders SET status = 'paid' WHERE id = 'o2';"], ["a text with a semicolon", js("db.exec(\"UPDATE posts SET title = 'A; B' WHERE id = 1\");")], ["delete all test data", "DELETE FROM orders;"],
    // (More than 8 MB of rows: half of them a run)
    ["rewrite all posts", "UPDATE posts SET body = replace(body, '00', 'ab');", "UPDATE posts SET body = replace(body, '00', 'ab') WHERE id <= 300;"]
  ];
  const was = await d.read(true), counts = { recorded: 0, "recorded once rewritten": 0, "no undo": 0 };
  const recorded = async (name: string, script: Script) => {
    const run = await d.run(script);
    if (!run.ok) assert.match(run.error, /^Error: NO_BACKUP: .*, so its undo needs a full copy of the data/, name);
    else {
      assert.equal(run.backup.kind, "rows", name);
      assert.ok(run.rowsChanged > 0 && (await d.restore(run)).ok, name);
    }
    const now = await d.read(true);
    assert.deepEqual([now.tables, now.schema], [was.tables, was.schema], name);
    return run.ok;
  };
  for (const [name, script, again] of scripts) {
    if (await recorded(name, script)) { assert.equal(again, undefined, name); counts.recorded++; }
    else if (again) { assert.ok(await recorded(name, again), name); counts["recorded once rewritten"]++; }
    else { counts["no undo"]++; assert.match(JSON.stringify(script), /ALTER TABLE|CREATE TABLE/, name); }
  }
  console.log("     " + JSON.stringify(counts));
  assert.deepEqual(counts, { recorded: 7, "recorded once rewritten": 13, "no undo": 5 });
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
function schema(r: Rnd, o: { plain?: boolean; tag?: boolean; /** REPLACE and deferred keys too: those take a full copy */
  replace?: boolean; /** No triggers, WITHOUT ROWID or ON CONFLICT: its rows can be recorded */ ordinary?: boolean } = {}): { sql: string[]; tables: Table[] } {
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
      if (!o.plain && r.chance(0.2)) d += " UNIQUE" + (!o.ordinary && r.chance(0.3) ? " ON CONFLICT " + r.pick([o.replace ? "REPLACE" : "IGNORE", "IGNORE"]) : "");
      else if (!o.plain && tables.length && r.chance(0.35)) {
        const p = r.chance(0.2) ? { name, auto: kind < 3 } : r.pick(tables);
        if (p.auto) d = `${c} INTEGER REFERENCES "${p.name}" (id) ON DELETE ${r.pick(["CASCADE", "SET NULL", "NO ACTION", "SET DEFAULT"])} ON UPDATE ${r.pick(["CASCADE", "SET NULL", "NO ACTION"])}${o.replace && r.chance(0.4) ? " DEFERRABLE INITIALLY DEFERRED" : ""}`;
      } else if (!o.plain && r.chance(0.1)) d += " NOT NULL DEFAULT 1";
      return d;
    });
    if (!o.plain && r.chance(0.25)) defs.push(`g GENERATED ALWAYS AS (coalesce(c0, '') || 'g') ${r.pick(["STORED", "VIRTUAL"])}`);
    if (kind < 2) defs.unshift("id INTEGER PRIMARY KEY AUTOINCREMENT");
    else if (kind === 2) defs.unshift("id INTEGER PRIMARY KEY");
    // (A row's own for life, as no statement names it)
    if (o.tag) defs.push("tag DEFAULT (lower(hex(randomblob(6))))");
    const without = kind === 4 && !o.ordinary;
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
  if (!o.plain && !o.ordinary && r.chance(0.35)) {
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
function change(r: Rnd, t: Table, rules = ["", "", "", " OR REPLACE", " OR IGNORE", " OR FAIL"]): string {
  const T = `"${t.name}"`, or = r.pick(rules);
  const cols = t.auto && r.chance(0.4) ? ["id", ...t.cols] : t.cols;
  const row = () => `(${cols.map((c) => (c === "id" ? String(1 + r.int(12)) : value(r))).join(", ")})`;
  switch (r.int(8)) {
    case 0: case 1: return `INSERT${or} INTO ${T} (${cols.join(", ")}) VALUES ${Array.from({ length: 1 + r.int(3) }, row).join(", ")}${!or && r.chance(0.3) ? ` ON CONFLICT DO ${r.pick(["NOTHING", `UPDATE SET c1 = ${value(r)}`])}` : ""}`;
    case 2: case 3: case 4: return `UPDATE${or} ${T} SET ${r.pick(t.cols)} = ${value(r)}${r.chance(0.3) ? `, c1 = ${r.pick(["c0", value(r)])}` : ""} WHERE ${where(r, t)}`;
    case 5: return `UPDATE${or} ${T} SET ${t.key[0]} = ${t.key[0]} + ${1 + r.int(5)} WHERE ${where(r, t)}`;
    default: return `DELETE FROM ${T} WHERE ${where(r, t)}`;
  }
}
/** A value or a condition as the list has them (app-undo.ts): of these columns */
function expr(r: Rnd, cols: string[], deep = 2): string {
  const e = () => expr(r, cols, deep - 1), c = () => (cols.length && r.chance(0.7) ? r.pick([r.pick(cols), `"${r.pick(cols)}"`, r.pick(cols).toUpperCase()]) : value(r).replace(/'x' .*/, "'x;y'"));
  if (!deep || r.chance(0.35)) return c();
  return r.pick([
    () => `${e()} ${r.pick(["+", "-", "*", "/", "%", "||", "&", "|", "<<", ">>", "=", "==", "!=", "<>", "<", "<=", ">", ">=", "AND", "OR", "IS", "IS NOT", "LIKE", "GLOB", "/* ; */ ||"])} ${e()}`,
    () => `(${e()})`, () => `${r.pick(["NOT ", "-", "~", "+"])}${c()}`, () => `${c()} ${r.pick(["", "NOT "])}IN (${e()}, ${c()})`, () => `${c()} ${r.pick(["", "NOT "])}BETWEEN ${c()} AND ${c()}`,
    () => `CASE WHEN ${e()} THEN ${c()} ELSE ${e()} END`, () => `CASE ${c()} WHEN ${c()} THEN ${e()} END`, () => `CAST(${e()} AS ${r.pick(["TEXT", "INTEGER", "REAL", "NUMERIC", "blob"])})`,
    () => `${r.pick(["abs", "length", "LOWER", "upper", "trim", "ltrim", "rtrim", "round"])}(${c()})`, () => `${r.pick(["coalesce", "ifnull", "nullif", "trim"])}(${c()}, ${e()})`, () => `${r.pick(["replace", "substr"])}(${c()}, ${c()}, ${c()})`
  ])();
}
/** One statement of the list, on one of these tables */
function listed(r: Rnd, tables: Table[]): string {
  const t = r.pick(tables), T = r.pick([`"${t.name}"`, `[${t.name}]`, `"${t.name.toUpperCase()}"`]), own = [...t.cols, t.key[0]], c = () => r.pick(t.cols), v = () => (r.chance(0.6) ? value(r) : expr(r, []));
  const cond = () => (r.chance(0.5) ? where(r, t) : expr(r, own)), one = `rowid = ${1 + r.int(9)}`, cols = t.auto && r.chance(0.3) ? ["id", ...t.cols] : t.cols;
  const row = () => `(${cols.map((x) => (x === "id" ? String(1 + r.int(30)) : v())).join(", ")})`, set = () => `${c()} = ${r.chance(0.5) ? v() : expr(r, own)}`;
  return r.pick([
    () => `INSERT INTO ${T} (${cols.join(", ")}) VALUES ${Array.from({ length: 1 + r.int(4) }, row).join(", ")}`,
    () => `INSERT INTO ${T} (${cols.join(", ")}) VALUES ${row()} ON CONFLICT${t.uk && r.chance(0.5) ? ` (${t.uk.join(", ")})` : ""} DO ${r.pick(["NOTHING", `UPDATE SET ${set()}`, `UPDATE SET ${c()} = excluded.${c()}, ${set()} WHERE ${cond()}`])}`,
    () => `UPDATE ${T} SET ${set()}${r.chance(0.4) ? `, ${set()}` : ""} WHERE ${cond()}`, () => `UPDATE ${T} SET ${set()}`, () => `UPDATE ${T} SET ${set()} WHERE ${one}`,
    () => `UPDATE ${T} SET ${t.auto ? "id" : "c0"} = ${t.auto ? `id + ${r.int(40)}` : v()} WHERE ${one}`,
    () => `DELETE FROM ${T} WHERE ${cond()}`, () => `DELETE FROM ${T} WHERE ${one}`, () => (r.chance(0.3) ? `DELETE FROM ${T}` : `SELECT *, rowid AS r FROM ${T}`),
    () => "SELECT changes() AS c, CAST(last_insert_rowid() AS TEXT) AS l", () => `SELECT * FROM ${T} WHERE ${cond()}`
  ])();
}
/** A JS script that runs the statements given before it: an error is the
 *  statement's, not the script's */
const STEPS = `export default async (db) => { let bad = 0; for (const s of globalThis.__next) { try { db.exec(s); } catch (e) { if (String(e.message).includes("NO_BACKUP")) throw e; bad++; } if (s.length % 7 === 0) await null; } return bad; }`;
async function runEach(d: Db, statements: string[], o: { backup?: boolean } = {}) {
  await d.call({}, { next: statements }, STEPS);
  return d.run({ js: STEPS }, o);
}
/** Those that don't fail (an error takes a full copy) */
async function passing<T extends string | Exec>(d: Db, statements: T[]): Promise<T[]> {
  const js = `export default async (db) => { const good = []; globalThis.__next.forEach((s, i) => { try { db.exec(s.q ?? s, ...(s.b ?? [])).toArray(); good.push(i); } catch (e) {} }); throw new Error("GOOD" + JSON.stringify(good)); }`;
  await d.call({}, { next: statements }, js);
  const { error } = await d.run({ js }, { backup: false });
  // (A foreign key left broken, by OR FAIL: workerd's own error, with no undo too)
  if (/^internal error/.test(error)) return statements;
  return (JSON.parse(/GOOD(\[.*?\])/.exec(error)![1]) as number[]).map((i) => statements[i]);
}
const RUNS = Number(process.env.OP_UNDO_RUNS) || 120, FROM = Number(process.env.OP_UNDO_FROM) || 1;
const seeds = (n: number) => (process.env.OP_UNDO_SEED ? [Number(process.env.OP_UNDO_SEED)] : Array.from({ length: n }, (_, i) => FROM + i));

await test(`random scripts on random schemas: every table as before after the undo (${RUNS})`, async () => {
  const kinds: Record<string, number> = {};
  for (const seed of seeds(RUNS)) {
    const r = random(seed), plain = r.chance(0.8), s = schema(r, { replace: !plain, ordinary: plain });
    const d = new Db();
    await d.app(s.sql, true);
    // (In small requests: a foreign key left broken undoes the whole one)
    for (let i = 0; i < 6; i++) await d.app(Array.from({ length: 5 }, () => change(r, r.pick(s.tables))), true);
    const before = await d.read();
    let statements = Array.from({ length: 1 + r.int(12) }, () => (plain ? listed(r, s.tables) : change(r, r.pick(s.tables))));
    const t = r.pick(s.tables);
    if (!plain && r.chance(0.2)) statements.splice(r.int(statements.length), 0, r.pick([`CREATE TABLE made (id INTEGER PRIMARY KEY AUTOINCREMENT, t REFERENCES "${t.name}")`, `ALTER TABLE "${t.name}" ADD COLUMN late TEXT DEFAULT 'd'`, `CREATE INDEX made_ix ON "${t.name}" (c0)`, `CREATE VIEW made_v AS SELECT * FROM "${t.name}"`]));
    if (!plain && r.chance(0.15)) statements.splice(r.int(statements.length), 0, r.pick([`DROP TABLE "${t.name}"`, `ALTER TABLE "${t.name}" RENAME TO renamed`, `ALTER TABLE "${t.name}" RENAME COLUMN c0 TO cc`, `ALTER TABLE "${t.name}" DROP COLUMN c1`]));
    if (plain) statements = await passing(d, statements);
    const tell = () => `OP_UNDO_SEED=${seed}\n${s.sql.join(";\n")};\n-- script\n${statements.join(";\n")}\n`;
    const run = await runEach(d, statements);
    // (A foreign key left broken at the end fails the commit: the script's own error)
    if (!run.ok) {
      same(before, await d.read(), tell() + run.error);
      // Stopped by the script's own fault, also without its undo: a deferred
      // foreign key it broke (SQLite misses some of those at the commit)
      const bare = await runEach(d, statements, { backup: false });
      assert.ok(!bare.ok || (await d.read()).broken, tell() + run.error);
      kinds.failed = (kinds.failed || 0) + 1;
      continue;
    }
    kinds[run.backup.kind] = (kinds[run.backup.kind] || 0) + 1;
    const undo = await d.restore(run);
    // (Only when a row pointed to no parent before)
    if (before.broken && undo.error) continue;
    assert.ok(undo.ok, tell() + JSON.stringify(undo));
    const now = await d.read();
    same(before, now, tell() + JSON.stringify(undo));
  }
  console.log("     " + JSON.stringify(kinds));
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(kinds.rows > RUNS / 2 && kinds.full > 5, JSON.stringify(kinds));
});

/** A db.exec as a script may write it: one statement or several, with a
 *  comment at the end, a parameter, its cursor read now, later or never */
interface Exec { q: string; b: unknown[]; how: "all" | "open" | "one" | "total" }
const READS = `export default async (db) => {
  const out = [], open = [], all = []; let total = null;
  // (A run's sandbox is stopped after it, cursors and all; here it stays)
  try { for (const { q, b, how } of globalThis.__next) {
    try {
      const cur = db.exec(q, ...b); all.push(cur);
      if (how === "open") { open.push(cur); out.push([cur.columnNames, cur.next()]); }
      else if (how === "one") out.push(cur.one());
      else if (how === "total") { const n = cur.toArray()[0].n; out.push(n - (total ?? n)); total = n; }
      else out.push([cur.columnNames, [...cur.raw()]]);
    } catch (e) { if (/NO_BACKUP/.test(e.message)) throw e; out.push(q.includes("foreign_key_check") ? "some mismatch" : e.message); }
    if (q.length % 7 === 0) await null;
    if (q.length % 5 === 0 && open.length) { try { out.push([...open.shift()]); } catch (e) { out.push(e.message); } }
  }
  for (const c of open) try { out.push(c.next()); } catch (e) { out.push(e.message); } } finally { for (const c of all) try { c.toArray(); } catch (e) {} }
  let h = 5381; const text = JSON.stringify(out, (k, v) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v));
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h + " " + text;
}`;
function anyStatement(r: Rnd, tables: Table[]): string {
  const t = r.pick(tables), u = r.pick(tables), T = `"${t.name}"`, U = `"${u.name}"`, c = r.pick(t.cols);
  if (r.chance(0.5)) return change(r, t);
  switch (r.int(16)) {
    case 0: return `${change(r, t)} RETURNING *`;
    case 1: return "SELECT changes() AS c, CAST(last_insert_rowid() AS TEXT) AS l";
    case 2: return `UPDATE ${T} SET ${c} = (SELECT ${r.pick(["MAX", "MIN", "COUNT"])}(${r.pick(t.cols)}) FROM ${T}) WHERE ${where(r, t)}`;
    case 3: return `UPDATE ${T} SET ${c} = x.c1 FROM ${U} AS x WHERE x.c0 = ${T}.c0`;
    case 4: return `INSERT INTO ${T} (${t.cols.join(", ")}) SELECT ${t.cols.map(() => "c0").join(", ")} FROM ${U}`;
    case 5: return `INSERT INTO "${t.name} twin" SELECT * FROM ${T}`;
    case 6: return r.pick([`DELETE FROM ${T}`, `DELETE FROM "${t.name} twin"`]);
    case 7: return `WITH x AS (SELECT ${t.key[0]} AS k FROM ${T} WHERE ${where(r, t)}) DELETE FROM ${T} WHERE ${t.key[0]} IN (SELECT k FROM x)`;
    case 8: case 9: return `SELECT * FROM ${T} WHERE ${where(r, t)}`;
    case 10: return r.pick([`REPLACE INTO ${T} (c0, c1) VALUES (${value(r)}, replace('abc', 'b', ${value(r)}))`, `UPDATE ${T} SET ${c} = replace(${c}, 'a', 'b')`]);
    case 11: return r.pick(["PRAGMA defer_foreign_keys = ON", "PRAGMA foreign_key_check", `PRAGMA table_info(${T})`, "REINDEX", "SELECT type, name FROM sqlite_master WHERE name NOT LIKE '%openpolsia%' ORDER BY 1, 2"]);
    case 12: return r.pick([`CREATE TABLE IF NOT EXISTS made (id INTEGER PRIMARY KEY, t REFERENCES ${T}, u REFERENCES ${U} (c1))`, `CREATE TABLE copy AS SELECT * FROM ${T}`, "INSERT INTO made (t) VALUES (1), (2)", "INSERT INTO made SELECT * FROM made"]);
    case 13: return r.pick([`ALTER TABLE ${T} ADD COLUMN late TEXT DEFAULT 'd'`, `ALTER TABLE ${T} ADD late2 REFERENCES ${U} (c1)`, `CREATE INDEX made_ix ON ${T} (c0)`, `CREATE UNIQUE INDEX made_ux ON ${T} (c1)`, `CREATE VIEW made_v AS SELECT * FROM ${T}`]);
    case 14: return r.pick([`DROP TABLE ${T}`, `ALTER TABLE ${T} RENAME COLUMN c0 TO cc`, `ALTER TABLE ${T} DROP COLUMN c1`, `CREATE TRIGGER made_t AFTER UPDATE ON ${T} BEGIN DELETE FROM ${U} WHERE c0 = 1; END`, `DROP INDEX IF EXISTS ix1`]);
    default: return r.pick(["INSERT INTO nowhere VALUES (1)", `UPDATE ${T} SET nope = 1`, "SELEC 1", `INSERT INTO ${T} (c0) VALUES (1, 2)`, ""]);
  }
}
/** Likely recorded */
function plainExec(r: Rnd, tables: Table[]): Exec {
  const q = listed(r, tables), b: unknown[] = [], bind = r.chance(0.2) && !/^SELECT c/.test(q);
  // (Not a ? in a text)
  const bound = bind ? q.replace(/ (\d+|'[^']*')(?= |\)|,|$)/, (_, v) => { b.push(v[0] === "'" ? v.slice(1, -1) + ";" : Number(v)); return " ?"; }) : q;
  return { q: r.pick(["", "", "/* ; */ ", "-- c\n"]) + bound + r.pick(["", "", "", "", ";", " ; \n", " -- end", "\n-- it's", " /* open", r.pick([";;", "; -- end", ";"])]), b, how: r.pick(["all", "all", "open"]) };
}
function anyExec(r: Rnd, tables: Table[]): Exec {
  if (r.chance(0.03)) return { q: "SELECT total_changes() AS n", b: [], how: "total" };
  const b: unknown[] = [];
  let q = Array.from({ length: r.chance(0.2) ? 2 + r.int(2) : 1 }, () => anyStatement(r, tables)).join(r.pick(["; ", ";\n", "; /* a; */ ", ";-- b\n"]));
  if (r.chance(0.1)) { const t = r.pick(tables); q = q.includes(";") && r.chance(0.5) ? q + `; UPDATE "${t.name}" SET c0 = ? WHERE c1 = ?` : `UPDATE "${t.name}" SET c1 = ? WHERE c0 = ?`; b.push(r.pick([1, "a;b", null]), r.pick([2, "a"])); }
  q = r.pick(["", "", "", "-- c\n", "/* ; */ "]) + q + r.pick(["", "", "", ";", " ; ", "; -- end", " -- end", " /* open", "/* c */", ";;", "; /* open", "\n--; x", " -- it's"]);
  return { q, b, how: r.pick(["all", "all", "all", "open", "one"]) };
}
await test(`random: a recorded script does what it did without (r34): its results, errors, cursors left open, counters, and every row (${RUNS * 5})`, async () => {
  const kinds: Record<string, number> = {}, count = (k: string) => (kinds[k] = (kinds[k] || 0) + 1);
  for (const seed of seeds(RUNS)) {
    const r = random(seed * 7), ordinary = r.chance(0.8), s = schema(r, { replace: !ordinary, ordinary }), here = new Db(), there = new Db();
    const setup = [...s.sql, ...s.tables.map((t) => `CREATE TABLE "${t.name} twin" ${t.defs}`), "CREATE TABLE seen (a, b)"];
    if (r.chance(0.1)) setup.push(`CREATE TRIGGER counters AFTER ${r.pick(["UPDATE", "INSERT", "DELETE"])} ON "${r.pick(s.tables).name}" BEGIN INSERT INTO seen VALUES (changes(), last_insert_rowid()); END`);
    const tables = r.chance(0.3) ? [s.tables[0]] : s.tables, odd = r.pick([0, 0, 0, 0, 0.05, 1]), clean = r.chance(0.8);
    there.runtime = "r34";
    const fill = Array.from({ length: 6 }, () => Array.from({ length: 5 }, () => change(r, r.pick(tables))));
    for (const d of [here, there]) for (const steps of [setup, ...fill]) await d.app(steps, true);
    here.limits = { ...MAXED, rows: { maxRows: r.pick([2, 10, 20_000, 20_000]), maxBytes: r.pick([300, 5e6, 5e6]) } };
    for (let i = 0; i < 5; i++) {
      // (What the counters say before a script's first write is our copy's, also on r34)
      const script: Exec[] = [{ q: "INSERT INTO seen VALUES (0, 0)", b: [], how: "all" }, ...Array.from({ length: 1 + r.int(10) }, () => (r.chance(odd) ? anyExec : plainExec)(r, tables))];
      if (clean && odd < 1) script.splice(1, 99, ...(await passing(here, script.slice(1))));
      const run = async (d: Db, maxBytes: number) => {
        d.limits = { ...d.limits, maxBytes };
        await d.call({}, { next: script }, READS);
        const out = await d.run({ js: READS });
        return { ...out, ...(out.error ? { error: out.error.replace(/reference = \w+/, "") } : {}) };
      };
      const small = r.chance(0.1) ? 200 + r.int(600) : MAXED.maxBytes, is = await run(here, small);
      let was = await run(there, small);
      const steps = (x: any): string[] => (x.value ? JSON.parse(x.value.slice(x.value.indexOf(" ") + 1)).map((y: unknown) => JSON.stringify(y)) : []);
      const tell = (why: string) => { let at = 0; try { at = steps(is).findIndex((x, j) => x !== steps(was)[j]); } catch { at = -2; } return `${why}\nOP_UNDO_SEED=${seed} script ${i}, answer ${at}: ${at < 0 ? "" : steps(is)[at] + " and on r34 " + steps(was)[at]} ${JSON.stringify([is, was].map((x) => ({ ...x, value: 0 })))}\n-- script\n${script.map((x) => JSON.stringify(x)).join("\n")}\n-- database\n${setup.concat(fill.flat()).join(";\n")}`; };
      // Refused only if r34 refuses it. What r34 refuses may run now, by row
      if (/NO_BACKUP/.test(is.error)) {
        assert.match(String(was.error), /NO_BACKUP/, tell("refused"));
        count("refused");
        continue;
      }
      if (/NO_BACKUP/.test(was.error)) {
        count("refused by r34 only");
        assert.ok(!is.ok || is.backup.kind === "rows", tell("more than r34 copies"));
        was = await run(there, MAXED.maxBytes);
      }
      const reads = [await here.read(), await there.read()].map((x) => ({ ...x, broken: typeof x.broken === "string" ? "some mismatch" : x.broken }));
      count(is.ok ? is.backup.kind : "failed");
      assert.deepEqual([is.ok, is.error, is.value, is.rowsChanged], [was.ok, was.error, was.value, was.rowsChanged], tell("the script"));
      for (const k of ["schema", "tables", "seq", "broken", "settings"] as const) assert.deepEqual(reads[0][k], reads[1][k], tell(k));
      // (A database that doubles its rows each time: workerd gives out at 100,000s of changes, on r34 too)
      if (Object.values(reads[0].tables).some((t: any) => Object.keys(t.rows).length > 5000)) break;
    }
  }
  console.log("     " + JSON.stringify(kinds));
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(kinds.rows > RUNS * 1.5 && kinds.full > RUNS / 2, JSON.stringify(kinds));
});

await test("6,000 rows deleted and loaded again in another order, or given new keys, one by one in JS: quick, and undone", async () => {
  const lines: string[] = [], js = (body: string) => ({ js: `export default async (db) => { const all = db.exec("SELECT * FROM p ORDER BY name DESC").toArray(); ${body} }` });
  for (const [key, id, shift] of [["INTEGER PRIMARY KEY", "i", "x.id + 10000"], ["TEXT PRIMARY KEY", "'p' || i", "'x' + x.id"], ["TEXT", "'p' || i", "'x' + x.id"]]) {
    const d = await db(`CREATE TABLE p (id ${key}, name, price)`, "CREATE INDEX p_id ON p (id)", `WITH RECURSIVE c (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 6000) INSERT INTO p SELECT ${id}, 'name ' || i, i FROM c`);
    const all = async () => (await d.app(["SELECT group_concat(id || name || price) AS s FROM (SELECT * FROM p ORDER BY id)"]))[0][0].s;
    const before = await all();
    for (const [name, script] of [["loaded again", js('db.exec("DELETE FROM p"); for (const x of all) db.exec("INSERT INTO p VALUES (?, ?, ?)", x.id, x.name, x.price + (x.price % 10 === 7 ? 1 : 0));')], ["new keys", js(`for (const x of all) db.exec("UPDATE p SET id = ? WHERE id = ?", ${shift}, x.id);`)]] as const) {
      const run = await d.run(script), ms = d.last.ms;
      assert.deepEqual([run.ok, run.backup.kind], [true, "rows"], JSON.stringify(run));
      const undo = await d.restore(run);
      lines.push(`${key}, ${name}: ${run.backup.rows} rows, ${ms} ms, undone in ${d.last.ms} ms`);
      assert.deepEqual([undo.ok, (await all()) === before], [true, true], JSON.stringify(undo));
    }
    // In one statement: the copy
    assert.equal((await d.run("UPDATE p SET id = 'x' || id WHERE price > 9")).backup?.kind, key === "TEXT" ? "rows" : key === "TEXT PRIMARY KEY" ? "full" : undefined);
  }
  console.log("     " + lines.join("\n     "));
});

// ---------- Random: as if the script never ran ----------

/** Tables whose rows have an id of 1 to 7 (or more, by the script), with
 *  parents, unique values and a generated column */
interface Kin { name: string; two: boolean; keyed: boolean; parent: string | null }
function family(r: Rnd): { sql: string[]; tables: Kin[] } {
  const sql: string[] = [], tables: Kin[] = [];
  for (const name of ["cust", "ord", "Line Item"].slice(0, 1 + r.int(3))) {
    const kind = r.pick(["INTEGER PRIMARY KEY", "INTEGER PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT", "TEXT PRIMARY KEY", "TEXT COLLATE NOCASE PRIMARY KEY", "NOT NULL UNIQUE", "two", ""]);
    const parents = tables.filter((t) => t.keyed && !t.two), parent = parents.length && r.chance(0.7) ? r.pick(parents).name : null;
    const ref = parent ? ` REFERENCES "${parent}" (id)${r.pick(["", " ON DELETE CASCADE", " ON DELETE SET NULL", " ON UPDATE CASCADE", " ON DELETE CASCADE ON UPDATE CASCADE"])}` : "";
    sql.push(`CREATE TABLE "${name}" (id ${kind === "two" ? "" : kind}, k2 DEFAULT 0, a${r.chance(0.3) ? " UNIQUE" : ""}, b${r.pick([" TEXT", "", " INTEGER"])}, c DEFAULT 'dc', ref${ref}${r.chance(0.2) ? ", g AS (a || '-' || b)" : ""}${kind === "two" ? ", PRIMARY KEY (id, k2)" : ""})`);
    tables.push({ name, two: kind === "two", keyed: kind !== "", parent });
  }
  return { sql, tables };
}
/** A write by id. Each value is new, so it is nobody else's; `hits`: the rows
 *  it names (its own, and the parent it wants) */
interface Write { sql: string; hits: string[]; counts?: boolean; from?: string; ddl?: string; stopped?: boolean }
let values = 0;
const fresh = (who: string) => `'${who}${++values}'`;
function rowWrite(r: Rnd, t: Kin, who: string): Write {
  const T = `"${t.name}"`, id = 1 + r.int(7), k2 = t.two ? r.int(2) : 0, at = `id = ${id}${t.two ? ` AND k2 = ${k2}` : ""}`, own = `${t.name}|${id}|${k2}`;
  const ref = r.chance(0.3) ? null : 1 + r.int(7), hits = [own, ...(t.parent && ref ? [`${t.parent}|${ref}|0`] : [])];
  const insert = `INSERT INTO ${T} (id, k2, a, b, c, ref) VALUES (${id}, ${k2}, ${fresh(who)}, ${fresh(who)}, ${fresh(who)}, ${ref ?? "NULL"})`;
  return r.pick<() => Write>([
    () => ({ sql: `UPDATE ${T} SET ${r.pick(["a", "b", "c"])} = ${fresh(who)} WHERE ${at}${t.keyed ? "" : " AND 1"}`, hits: [own] }),
    () => ({ sql: `UPDATE ${T} SET b = ${fresh(who)}, c = ${fresh(who)} WHERE ${at}`, hits: [own] }),
    () => ({ sql: `UPDATE ${T} SET ref = ${ref ?? "NULL"} WHERE ${at}`, hits }),
    () => ({ sql: insert, hits, counts: true }),
    () => ({ sql: insert, hits, counts: true }),
    () => ({ sql: `DELETE FROM ${T} WHERE ${at}`, hits: [own], counts: true, from: own }),
    () => ({ sql: insert + (t.keyed ? ` ON CONFLICT (id${t.two ? ", k2" : ""}) DO UPDATE SET b = excluded.b` : ""), hits, counts: true })
  ])();
}
function scriptStep(r: Rnd, t: Kin, now: Read): string {
  const T = `"${t.name}"`, id = 1 + r.int(7), k2 = t.two ? " AND k2 = 0" : "";
  // What a script does that reads all rows, and loads them again in another order
  const { cols, rows } = now.tables[t.name], of = ["id", "k2", "a", "b", "c", "ref"], changed = r.chance(0.5);
  const literal = (v: string, c: string) => (v[0] === "t" ? `${changed && c === "b" ? "'S' || " : ""}CAST(x'${v.slice(1)}' AS TEXT)` : v.replace(/^[a-z]+/, "") || "NULL");
  const reload = (Object.values(rows) as string[][]).reverse().map((row) => `INSERT INTO ${T} (${of.join(", ")}) VALUES (${of.map((c) => literal(row[cols.indexOf(c)], c)).join(", ")})`);
  if (r.chance(0.5)) return rowWrite(r, t, "S").sql;
  return r.pick([
    `UPDATE ${T} SET ${r.pick(["b", "c"])} = ${r.pick(["'S' || id", "a", "upper(a)", "NULL", "ref", "'Sx'"])}`,
    `UPDATE ${T} SET id = id + ${r.pick([10, 1, -1])} WHERE id = ${id}${k2}`,
    Array.from({ length: 7 }, (_, i) => `UPDATE ${T} SET id = id + 1 WHERE id = ${7 - i}${k2}`).join("; "),
    `${r.pick([`DELETE FROM ${T} WHERE id = ${id}; `, ""])}INSERT INTO ${T} (id, a, b, c) VALUES (${id}, ${fresh("S")}, ${fresh("S")}, ${fresh("S")}) ON CONFLICT DO NOTHING`,
    `DELETE FROM ${T} WHERE id ${r.pick([">", "<", "!="])} ${id}`, `DELETE FROM ${T}`,
    [`DELETE FROM ${T}`, ...reload].join("; "), [`DELETE FROM ${T}`, ...reload].join("; "),
    `UPDATE ${T} SET id = 102 WHERE id = 1${k2}; UPDATE ${T} SET id = 1 WHERE id = 2${k2}; UPDATE ${T} SET id = 2 WHERE id = 102${k2}`,
    `INSERT INTO ${T} (id, k2, a, b) VALUES (${id + 20}, 0, ${fresh("S")}, 'S'), (${id + 30}, 0, ${fresh("S")}, 'S')`
  ]);
}
/** Its rows as "table|id|k2" (k2: 0 when it isn't in the key) and what they
 *  hold, without rowids */
let twoKeys = new Set<string>();
function rowsById(x: Read) {
  const out = new Map<string, string[]>();
  for (const [name, t] of Object.entries(x.tables)) for (const row of Object.values(t.rows) as string[][]) {
    const of = (c: string) => { const v = row[t.cols.indexOf(c)] ?? "null"; return /^t/.test(v) ? Buffer.from(v.slice(1), "hex").toString() : v.replace(/^(integer|real|null)/, ""); };
    const key = `${name}|${of("id")}|${twoKeys.has(name) ? of("k2") : 0}`;
    out.set(key, [...(out.get(key) || []), t.cols.map((c: string, i: number) => c + "=" + row[i]).join(",")].sort());
  }
  return out;
}
const changedIds = (a: Read, b: Read) => {
  const [x, y] = [rowsById(a), rowsById(b)];
  return new Set([...x.keys(), ...y.keys()].filter((k) => String(x.get(k)) !== String(y.get(k))));
};
/** The same, and each row that has another place (loaded again): enough for a
 *  refusal, no reason to differ after an undo */
function movedIds(a: Read, b: Read, tables: Kin[]) {
  const out = changedIds(a, b);
  for (const t of tables) {
    const both = [a.tables[t.name], b.tables[t.name]], cols = (both[0] || both[1])?.cols;
    const [x, y] = both.map((r) => (r?.rows || {}) as Record<string, string[]>);
    for (const id of new Set([...Object.keys(x), ...Object.keys(y)])) if (String(x[id]) !== String(y[id])) for (const row of [x[id], y[id]]) if (row) for (const k of rowsById({ tables: { [t.name]: { cols, rows: { 0: row } } } } as any).keys()) out.add(k);
  }
  return out;
}
/** The rows that belong to one of these, by a declared foreign key */
function children(of: Set<string>, tables: Kin[], reads: Read[]) {
  const out = new Set<string>();
  for (const x of reads) for (const t of tables) if (t.parent) for (const [key, rows] of rowsById(x)) if (key.startsWith(t.name + "|")) {
    for (const row of rows) { const ref = /(?:^|,)ref=(?:t([0-9A-F]*)|integer(-?\d+))/.exec(row); if (ref && of.has(`${t.parent}|${ref[2] ?? Buffer.from(ref[1], "hex").toString()}|0`)) out.add(key); }
  }
  return out;
}
/** The undo itself, exactly: each row the script changed is as before it, and
 *  each other one as it was right before the undo */
function exact(before: Read, after: Read, was: Read, is: Read, tables: Kin[], tell: (why: string) => string) {
  const [old, left, now, then] = [before, after, is, was].map(rowsById);
  const rows = (x: string[] | undefined) => (x || []).join("\n");
  for (const k of new Set([...old.keys(), ...now.keys(), ...then.keys()])) {
    // (No key: a newer row can have the same id)
    if (tables.some((t) => !t.keyed && k.startsWith(t.name + "|")) && rows(then.get(k)) !== rows(left.get(k))) continue;
    const script = rows(old.get(k)) !== rows(left.get(k));
    assert.equal(rows(now.get(k)), rows((script ? old : then).get(k)), tell(`${k} (${script ? "the script's" : "not the script's"})`));
  }
}
for (const order of ["one script", "two scripts, the newest undone first", "two scripts, the oldest undone first"] as const) await test(`random: ${order}, visitors in between; after the undo it never ran, after a refusal nothing changed (${RUNS})`, async () => {
  const seen: Record<string, number> = {}, count = (k: string) => (seen[k] = (seen[k] || 0) + 1);
  for (const seed of seeds(RUNS)) {
    const r = random(seed * 3 + order.length), { sql, tables } = family(r);
    twoKeys = new Set(tables.filter((t) => t.two).map((t) => t.name));
    const setup = [...sql, ...Array.from({ length: 12 }, () => rowWrite(r, r.pick(tables), "B").sql.replace(/^UPDATE|^DELETE FROM/, "INSERT INTO").startsWith("INSERT") ? `INSERT OR IGNORE INTO "${r.pick(tables).name}" (id, k2, a, b, ref) VALUES (${1 + r.int(7)}, ${r.int(2)}, ${fresh("B")}, ${fresh("B")}, ${r.pick(["NULL", "1", "2", "3", "4"])})` : "")];
    const d = new Db(), never = new Db();
    for (const x of [d, never]) await x.app(setup, true);
    const runs: any[] = [], touched = new Set<string>(), moved = new Set<string>(), reads: Read[] = [], log: string[] = [], writes: Write[] = [];
    const tell = (why: string) => `${why}\nOP_UNDO_SEED=${seed}\n${setup.join(";\n")};\n${log.join(";\n")}`;
    const visitors = async () => {
      const A = reads.at(-1)!;
      for (let i = r.int(4); i > 0; i--) {
        let w = rowWrite(r, r.pick(tables), "L");
        // Now and then exactly what is there already; or a deploy
        const same = r.chance(0.1) && [...rowsById(A)].filter(([k]) => tables.some((t) => k.startsWith(t.name + "|"))).at(0);
        if (same) { const [name, id, k2] = same[0].split("|"); const b = /,b=([^,]*)/.exec(same[1][0])![1]; w = { sql: `UPDATE "${name}" SET b = ${b === "null" ? "NULL" : b[0] === "t" ? `CAST(x'${b.slice(1)}' AS TEXT)` : b.replace(/^[a-z]+/, "")} WHERE id = '${id}'${twoKeys.has(name) ? ` AND k2 = ${k2}` : ""}`, hits: [same[0]] }; }
        if (r.chance(0.06)) { const t = r.pick(tables).name; w = { sql: r.pick([`ALTER TABLE "${t}" ADD COLUMN later${++values}`, `CREATE INDEX later${++values} ON "${t}" (c)`, `CREATE VIEW later${++values} AS SELECT * FROM "${t}"`]), hits: [], ddl: t }; }
        writes.push(w);
        log.push("/* visitors */ " + w.sql);
        const [here, there] = [await d.app([w.sql], true), await never.app([w.sql], true)] as any[];
        w.stopped = !!here[0]?.error && !there[0]?.error;
      }
    };
    let failed = false;
    for (let i = order === "one script" ? 1 : 2; i > 0; i--) {
      const before = await d.read(), plan = Array.from({ length: 1 + r.int(4) }, () => scriptStep(r, r.pick(tables), before));
      const statements = await passing(d, plan.flatMap((s) => s.split("; ")));
      log.push(...statements.map((s) => "/* script */ " + s));
      const run = await runEach(d, statements), after = await d.read();
      if (!run.ok) { failed = true; break; }
      if (run.backup.kind === "full") { failed = true; break; }
      runs.push(run);
      reads.push(before, after);
      for (const k of changedIds(before, after)) touched.add(k);
      for (const k of movedIds(before, after, tables)) moved.add(k);
      await visitors();
    }
    if (failed) { count("no script to undo"); continue; }
    // What the visitors' writes have to do with the rows of the scripts
    const rowsOf = (w: Write) => {
      let of = new Set(w.hits);
      for (let i = 0; w.from && i < 3; i++) of = new Set([...of, ...children(of, tables, reads)]);
      return of;
    };
    // (A new row can take the place, all a table without a key knows a row by)
    const place = (w: Write) => w.counts && !w.from && tables.some((t) => !t.keyed && w.hits[0].startsWith(t.name + "|") && [...touched].some((k) => k.startsWith(t.name + "|")));
    const near = new Set<string>(), kin = children(moved, tables, reads);
    let related = false;
    for (const w of writes) {
      const of = rowsOf(w);
      if (w.stopped || [...of].some((k) => touched.has(k))) for (const k of of) near.add(k);
      related ||= near.size > 0 || !!w.ddl || !!place(w) || [...of].some((k) => moved.has(k) || kin.has(k));
    }
    let refusals = 0;
    for (const run of order.endsWith("oldest undone first") ? runs : runs.slice().reverse()) {
      const was = await d.read(), undo = await d.restore(run);
      if (undo.ok) {
        exact(reads[2 * runs.indexOf(run)], reads[2 * runs.indexOf(run) + 1], was, await d.read(), tables, tell);
        continue;
      }
      refusals++;
      assert.match(undo.error, /^Error: CANT_UNDO: /, tell("refused"));
      same(was, await d.read(), tell("refused " + undo.error));
      if (order === "one script") assert.ok(related, tell("refused without a reason: " + undo.error));
    }
    if (refusals) { count("refused"); continue; }
    const changed = writes.find((w) => w.ddl && [...touched].some((k) => k.startsWith(w.ddl + "|")));
    if (order === "one script") assert.ok(!changed, tell("undone, with another schema since"));
    const [a, b] = [await d.read(), await never.read()];
    assert.deepEqual(a.schema, b.schema, tell("schema"));
    // They differ only where a visitor wrote to a row of the script, and that
    // can't be seen: the same value, not saved, or its parent's number again
    const other = [...changedIds(a, b)].filter((k) => !near.has(k));
    assert.deepEqual(other, [], tell(`not as if it never ran\n${JSON.stringify([...rowsById(a)])}\n${JSON.stringify([...rowsById(b)])}`));
    count(changedIds(a, b).size ? "undone, but for what can't be seen" : near.size ? "undone, next to writes to its rows" : "undone");
  }
  console.log("     " + JSON.stringify(seen));
  if (RUNS >= 100 && !process.env.OP_UNDO_SEED) assert.ok(seen.undone > RUNS / 5 && seen.refused > RUNS / 15, JSON.stringify(seen));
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
    assert.equal(undo.ok, true, JSON.stringify(undo));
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
    assert.ok(one.cost.written < 100 && big.cost.written < 100, "three triggers on its table and the rows changed, not the database");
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
  assert.ok(one.cost.written < 100 && big.cost.written < 100, "three triggers on its table and the rows changed, not the database");
  assert.match((await d.run("ALTER TABLE app_9 ADD COLUMN extra TEXT; UPDATE app_9 SET extra = 'e' WHERE id < 9")).error, /NO_BACKUP: it can't record "ALTER TABLE app_9/);
  console.log("     " + lines.join("\n     "));
});

await mf.dispose();
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
