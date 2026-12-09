// Tests for D1 databases of a Cloudflare Worker repo, deployed as they are
// (app-config.ts d1; the wrapper's D1_STORE_JS and D1_CLIENT_JS in
// app-runtime.ts): D1's Workers API (prepare, bind, first, all, run, raw,
// batch as one transaction, exec line by line, withSession and bookmarks),
// its result shapes, types and errors, what it refuses (transactions,
// ATTACH, PRAGMAs, platform names), one Durable Object per binding from a
// stateless worker and from a Durable Object, queryAppDb by the binding's
// name; and importAppData from "d1": the move kit's D1 route
// (packages/firmkit-move/index.js) run as the old worker over a D1 on Node's
// SQLite, the pages, the delta, the replace guard. The worker code really
// runs (Node imports the generated modules); the Worker Loader is a fake
// (scripts/app-fakes.ts). scripts/d1-workerd-test.ts runs the same API
// against Miniflare's real D1.
// Run: npm run check:app-d1 (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fakeCompany } from "./app-fakes";
import { appConfigOf } from "../src/capabilities/hosting/app-config";
import { D1_CLASS } from "../src/capabilities/hosting/app-runtime";
import { mcpWriteNote } from "../src/mcp/mcp-tools";
import * as firmkitMove from "../packages/firmkit-move/index.js";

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

type Files = Record<string, string>;

async function deployed(files: Files, name = "demo") {
  const c = fakeCompany();
  for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
  const out = (await c.apps.deploy({ name }, "acme")) as any;
  const req = async (path: string, init: RequestInit = {}) => {
    const r = await c.apps.serve(name, "preview", new Request(`https://${name}--acme.openpolsia.app${path}`, init));
    const text = await r.response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.response.status, text, json, error: r.error };
  };
  return { c, out, req, cleanup: () => c.cleanup() };
}

const D1_TOML = `name = "demo"
main = "src/index.js"

[[d1_databases]]
binding = "DB"
database_name = "demo-db"
database_id = "11111111-2222-3333-4444-555555555555"

[[d1_databases]]
binding = "OTHER"
database_name = "other-db"
database_id = "66666666-2222-3333-4444-555555555555"
`;

// Each path runs one case on env.DB; an error comes back as {error, cause}
const D1_WORKER = `const json = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
async function attempt(f) {
  try { return await f(); } catch (e) { return { error: String(e && e.message), cause: e && e.cause ? String(e.cause.message) : null }; }
}
const SCHEMA = "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, score REAL, active INTEGER, avatar BLOB)\\nCREATE INDEX users_score ON users (score)";
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const db = u.searchParams.get("db") === "other" ? env.OTHER : env.DB;
    const q = (s) => db.prepare(s);
    const cases = {
      setup: () => db.exec(SCHEMA),
      insert: () => q("INSERT INTO users (email, score, active, avatar) VALUES (?1, ?2, ?3, ?4)").bind("a@x.io", 1.5, true, new Uint8Array([1, 2, 255])).run(),
      insert2: () => q("INSERT INTO users (email, score, active, avatar) VALUES (?, ?, ?, ?)").bind("b@x.io", 2, false, [9, 8]).run(),
      insertBuffer: () => q("INSERT INTO users (email, avatar) VALUES (?, ?)").bind("buf@x.io", new Uint8Array([7, 7]).buffer).run(),
      first: () => q("SELECT * FROM users WHERE id = ?").bind(1).first(),
      firstCol: () => q("SELECT * FROM users WHERE id = ?").bind(1).first("email"),
      firstMissing: () => q("SELECT * FROM users WHERE id = ?").bind(1).first("nope"),
      firstNone: () => q("SELECT * FROM users WHERE id = ?").bind(99).first(),
      firstNoneCol: () => q("SELECT * FROM users WHERE id = ?").bind(99).first("email"),
      all: () => q("SELECT id, email FROM users ORDER BY id").all(),
      raw: () => q("SELECT id, email FROM users ORDER BY id").raw(),
      rawCols: () => q("SELECT id, email FROM users ORDER BY id").raw({ columnNames: true }),
      update: () => q("UPDATE users SET score = score + 1").run(),
      count: () => q("SELECT COUNT(*) AS n FROM users").first("n"),
      batchOk: () => db.batch([q("INSERT INTO users (email) VALUES (?)").bind("c@x.io"), q("UPDATE users SET score = 9 WHERE email = ?").bind("c@x.io"), q("SELECT score FROM users WHERE email = 'c@x.io'")]),
      batchFail: () => db.batch([q("INSERT INTO users (email) VALUES (?)").bind("d@x.io"), q("INSERT INTO users (email) VALUES (?)").bind("a@x.io")]),
      batchEmpty: () => db.batch([]),
      bindUndefined: () => q("SELECT ?").bind(undefined),
      bindObject: () => q("SELECT ?").bind({ a: 1 }),
      bindBigint: () => q("SELECT ?").bind(1n),
      begin: () => q("BEGIN TRANSACTION").run(),
      savepoint: () => q("SAVEPOINT x").run(),
      attach: () => q("ATTACH DATABASE 'x.db' AS x").run(),
      vacuum: () => q("VACUUM").run(),
      pragmaBad: () => q("PRAGMA journal_mode = DELETE").run(),
      pragmaFn: () => q("SELECT * FROM pragma_compile_options()").all(),
      pragmaOk: async () => (await q("PRAGMA table_info(users)").all()).results.map((c) => c.name),
      pragmaFnOk: async () => (await q("SELECT name FROM pragma_table_info('users') ORDER BY cid").raw()).map((r) => r[0]),
      cfTable: () => q("SELECT * FROM _cf_KV").all(),
      ownTable: () => q('SELECT * FROM "_openpolsia_served"').all(),
      ownDrop: () => q("DROP TABLE IF EXISTS _openpolsia_import").run(),
      ownString: () => q("SELECT * FROM '_openpolsia_served'").all(),
      ownStringList: () => q("SELECT * FROM users AS u, 'main'.'_openpolsia_served'").all(),
      ownStringValue: async () => (await q("SELECT name FROM sqlite_master WHERE substr(name, 1, 12) != '_openpolsia_' AND name NOT IN ('_openpolsia_served', 'x') AND type = 'table' ORDER BY name").raw()).map((r) => r[0]),
      ownQuoteHide: () => q("SELECT 1 AS \\"a'\\", * FROM _openpolsia_served WHERE 'y' = 'y'").all(),
      ownCommentHide: () => q('SELECT 1 AS "--", * FROM _openpolsia_served').all(),
      ownBracketHide: () => q("SELECT 1 AS [/*], * FROM _openpolsia_served -- */").all(),
      ownTrigger: () => q("CREATE TRIGGER t_own AFTER INSERT ON users BEGIN DELETE FROM _openpolsia_served; END").run(),
      trigger: () => q("CREATE TRIGGER users_ai AFTER INSERT ON users BEGIN UPDATE users SET score = -1 WHERE id = NEW.id AND score IS NULL; END").run(),
      triggerExec: () => db.exec("CREATE TRIGGER users_au AFTER UPDATE OF email ON users BEGIN UPDATE users SET active = CASE WHEN NEW.active IS NULL THEN 0 ELSE NEW.active END WHERE id = NEW.id; END;"),
      triggerThenBegin: () => q("CREATE TRIGGER t2 AFTER INSERT ON users BEGIN SELECT 1; END; BEGIN").run(),
      triggerFired: () => q("INSERT INTO users (email) VALUES ('trig@x.io') RETURNING id").first("id").then((id) => q("SELECT score FROM users WHERE id = ?").bind(id).first("score")),
      stringOk: () => q("SELECT '_cf_KV' AS v, '-- not a comment' AS w").first(),
      empty: () => q("  ").run(),
      execErr: () => db.exec("INSERT INTO users (email) VALUES ('e@x.io')\\nINSERT INTO nope VALUES (1)\\nINSERT INTO users (email) VALUES ('f@x.io')"),
      execMultiline: () => db.exec("CREATE TABLE t2 (\\n  a INTEGER\\n)"),
      emails: async () => (await q("SELECT email FROM users ORDER BY id").raw()).map((r) => r[0]),
      noTable: () => q("SELECT * FROM nope").all(),
      unique: () => q("INSERT INTO users (email) VALUES ('a@x.io')").run(),
      returning: () => q("INSERT INTO users (email) VALUES ('r@x.io') RETURNING id, email").all(),
      session: async () => {
        const s = db.withSession("first-primary");
        const b0 = s.getBookmark();
        const n = await s.prepare("SELECT COUNT(*) AS n FROM users").first("n");
        const b1 = s.getBookmark();
        await s.prepare("INSERT INTO users (email) VALUES (?)").bind("s" + Date.now() + "@x.io").run();
        const b2 = s.getBookmark();
        const again = await db.withSession(b2).prepare("SELECT COUNT(*) AS n FROM users").first("n");
        const read = db.withSession(b2);
        await read.prepare("SELECT 1").first();
        return { b0, n, b1, b2, later: b2 > b1, again, b3: read.getBookmark() };
      },
      sessionBad: () => db.withSession(5),
      dump: () => db.dump(),
      fromObject: () => env.OBJECTS.Counter.get("c").fetch("https://x/"),
      blob: async () => {
        const r = await q("SELECT avatar FROM users WHERE id = 1").first();
        return { isArray: Array.isArray(r.avatar), avatar: r.avatar };
      }
    };
    const f = cases[u.pathname.slice(1)];
    if (!f) return json({ error: "no case" });
    const out = await attempt(f);
    return out instanceof Response ? out : json(out === undefined ? null : out);
  }
};
export class Counter {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch() {
    await this.env.DB.prepare("INSERT INTO users (email) VALUES (?)").bind("from-object@x.io").run();
    const n = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first("n");
    return new Response(JSON.stringify({ n }), { headers: { "content-type": "application/json" } });
  }
}
`;

// ---------- The config ----------

await test("the wrangler config's d1_databases and openpolsia.json \"d1\" are set up (no longer named as missing); bad ones are refused", () => {
  const have = new Map(Object.entries({ "wrangler.toml": D1_TOML + '\n[[services]]\nbinding = "AUTH"\nservice = "auth"\n', "src/index.js": "export default { fetch() {} }" }));
  const c = appConfigOf(have, { d1: ["EXTRA", "DB"] }, { worker: true }) as any;
  assert.deepEqual(c.config.d1, ["DB", "OTHER", "EXTRA"]);
  const notes = c.notes.join(" ");
  assert.match(notes, /service AUTH/);
  assert.doesNotMatch(notes, /D1/);
  const err = (toml: string) => (appConfigOf(new Map([["wrangler.toml", toml]]), null, { worker: true }) as any).error;
  assert.match(err('[[d1_databases]]\ndatabase_name = "x"'), /needs a binding name/);
  assert.match(err('[[d1_databases]]\nbinding = "A-B"'), /needs a binding name/);
  assert.match(err('d1_databases = "DB"'), /must be a list/);
  assert.match((appConfigOf(new Map(), { d1: "DB" }, { worker: true }) as any).error, /"d1" in openpolsia.json must be a list/);
});

// ---------- The API ----------

await test("D1: exec, prepare/bind/run with D1's result shape and meta; first, first(column), all, raw, raw({columnNames}); types in and out (booleans 1/0, BLOBs as arrays)", async () => {
  const t = await deployed({ "wrangler.toml": D1_TOML, "src/index.js": D1_WORKER });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.env.join(" "), /DB: D1 database/);
    const setup = (await t.req("/setup")).json;
    assert.equal(setup.count, 2);
    assert.equal(typeof setup.duration, "number");
    const ins = (await t.req("/insert")).json;
    assert.equal(ins.success, true);
    assert.deepEqual(ins.results, []);
    for (const k of ["duration", "changes", "last_row_id", "changed_db", "size_after", "rows_read", "rows_written"]) assert.ok(k in ins.meta, k);
    assert.equal(ins.meta.changes, 1);
    assert.equal(ins.meta.last_row_id, 1);
    assert.equal(ins.meta.changed_db, true);
    assert.ok(ins.meta.rows_written >= 1);
    assert.ok(ins.meta.size_after > 0);
    assert.equal((await t.req("/insert2")).json.meta.last_row_id, 2);
    assert.equal((await t.req("/insertBuffer")).json.meta.last_row_id, 3);
    assert.deepEqual((await t.req("/first")).json, { id: 1, email: "a@x.io", score: 1.5, active: 1, avatar: [1, 2, 255] });
    assert.deepEqual((await t.req("/blob")).json, { isArray: true, avatar: [1, 2, 255] });
    assert.equal((await t.req("/firstCol")).json, "a@x.io");
    assert.deepEqual((await t.req("/firstMissing")).json, { error: "D1_COLUMN_NOTFOUND: Column not found (nope)", cause: "Column not found" });
    assert.equal((await t.req("/firstNone")).json, null);
    assert.equal((await t.req("/firstNoneCol")).json, null);
    const all = (await t.req("/all")).json;
    assert.deepEqual(all.results, [
      { id: 1, email: "a@x.io" },
      { id: 2, email: "b@x.io" },
      { id: 3, email: "buf@x.io" }
    ]);
    assert.equal(all.success, true);
    assert.equal(all.meta.changes, 0);
    assert.equal(all.meta.changed_db, false);
    assert.deepEqual((await t.req("/raw")).json, [
      [1, "a@x.io"],
      [2, "b@x.io"],
      [3, "buf@x.io"]
    ]);
    assert.deepEqual((await t.req("/rawCols")).json[0], ["id", "email"]);
    assert.equal((await t.req("/update")).json.meta.changes, 3);
    const ret = (await t.req("/returning")).json;
    assert.deepEqual(ret.results, [{ id: 4, email: "r@x.io" }]);
    assert.equal(ret.meta.changes, 1);
    // One object per binding, the app's own
    const objs = [...t.c.sql.exec("SELECT cls, name FROM app_object WHERE app = 'demo' ORDER BY name")] as any[];
    assert.deepEqual(objs.map((o) => `${o.cls}/${o.name}`), [`${D1_CLASS}/DB`]);
    // queryAppDb by the binding's name; one not used yet says so
    const read = (await t.c.apps.queryDb({ name: "demo", env: "preview", sql: "SELECT email FROM users ORDER BY id", className: "DB" })) as any;
    assert.deepEqual(read.rows.map((r: any) => r.email), ["a@x.io", "b@x.io", "buf@x.io", "r@x.io"]);
    assert.equal(read.object, `${D1_CLASS}/DB`);
    assert.match(((await t.c.apps.queryDb({ name: "demo", env: "preview", sql: "SELECT 1", className: "OTHER" })) as any).error, /hasn't used its D1 database OTHER yet/);
    // The other binding is its own database
    const other = (await t.req("/count?db=other")).json;
    assert.match(String(other?.error), /^D1_ERROR: no such table: users/, JSON.stringify(other));
  } finally {
    t.cleanup();
  }
});

await test("D1: batch is one transaction (a failing statement rolls back the others), D1's errors (D1_ERROR with the cause, D1_TYPE_ERROR), exec is a statement per line, all lines in one transaction", async () => {
  const t = await deployed({ "wrangler.toml": D1_TOML, "src/index.js": D1_WORKER });
  try {
    await t.req("/setup");
    await t.req("/insert");
    const ok = (await t.req("/batchOk")).json;
    assert.equal(ok.length, 3);
    assert.equal(ok[0].meta.changes, 1);
    assert.deepEqual(ok[2].results, [{ score: 9 }]);
    const bad = (await t.req("/batchFail")).json;
    assert.match(bad.error, /^D1_ERROR: UNIQUE constraint failed: users\.email/);
    assert.match(bad.cause, /^UNIQUE constraint failed/);
    assert.deepEqual((await t.req("/emails")).json, ["a@x.io", "c@x.io"], "d@x.io rolled back with the batch");
    assert.deepEqual((await t.req("/batchEmpty")).json, []);
    assert.match((await t.req("/unique")).json.error, /^D1_ERROR: UNIQUE constraint failed/);
    assert.match((await t.req("/noTable")).json.error, /^D1_ERROR: no such table: nope/);
    assert.equal((await t.req("/bindUndefined")).json.error, "D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
    assert.equal((await t.req("/bindObject")).json.error, "D1_TYPE_ERROR: Type 'object' not supported for value '[object Object]'");
    assert.equal((await t.req("/bindBigint")).json.error, "D1_TYPE_ERROR: Type 'bigint' not supported for value '1'");
    const ex = (await t.req("/execErr")).json;
    // As D1: the lines are one transaction, the error names line 1
    assert.match(ex.error, /^D1_EXEC_ERROR: Error in line 1: INSERT INTO users \(email\) VALUES \('e@x\.io'\): no such table: nope/);
    assert.deepEqual((await t.req("/emails")).json, ["a@x.io", "c@x.io"], "none of the lines stayed");
    assert.match((await t.req("/execMultiline")).json.error, /^D1_EXEC_ERROR: Error in line 1: CREATE TABLE t2 \(/, "a statement over lines fails, as on D1");
    assert.equal((await t.req("/empty")).json.error, "D1_ERROR: No SQL statements detected.");
  } finally {
    t.cleanup();
  }
});

await test("D1: what D1 refuses is refused (transactions, ATTACH, VACUUM, PRAGMAs other than D1's, _cf_ and _openpolsia_ names); D1's PRAGMAs and such names inside strings work", async () => {
  const t = await deployed({ "wrangler.toml": D1_TOML, "src/index.js": D1_WORKER });
  try {
    await t.req("/setup");
    await t.req("/insert");
    for (const p of ["/begin", "/savepoint"]) assert.match((await t.req(p)).json.error, /^D1_ERROR: To execute a transaction, please use the state\.storage\.transaction\(\)/, p);
    for (const p of ["/attach", "/vacuum", "/pragmaBad", "/pragmaFn"]) assert.equal((await t.req(p)).json.error, "D1_ERROR: not authorized: SQLITE_AUTH", p);
    assert.equal((await t.req("/cfTable")).json.error, "D1_ERROR: access to _cf_KV is prohibited: SQLITE_AUTH");
    assert.equal((await t.req("/ownTable")).json.error, "D1_ERROR: access to _openpolsia_served is prohibited: SQLITE_AUTH");
    assert.equal((await t.req("/ownDrop")).json.error, "D1_ERROR: access to _openpolsia_import is prohibited: SQLITE_AUTH");
    // A string where a name goes is that name to SQLite; a quote or "--" inside a quoted name hides nothing
    for (const p of ["/ownString", "/ownStringList", "/ownQuoteHide", "/ownCommentHide", "/ownBracketHide", "/ownTrigger"]) assert.equal((await t.req(p)).json.error, "D1_ERROR: access to _openpolsia_served is prohibited: SQLITE_AUTH", p);
    assert.deepEqual((await t.req("/stringOk")).json, { v: "_cf_KV", w: "-- not a comment" });
    assert.deepEqual((await t.req("/ownStringValue")).json, ["sqlite_sequence", "users"], "a platform name as a value is a value");
    assert.deepEqual((await t.req("/pragmaOk")).json, ["id", "email", "score", "active", "avatar"]);
    assert.deepEqual((await t.req("/pragmaFnOk")).json, ["id", "email", "score", "active", "avatar"]);
  } finally {
    t.cleanup();
  }
});

await test("D1: CREATE TRIGGER works (by prepare and by exec; its body's END isn't a transaction), a BEGIN after it is still refused", async () => {
  const t = await deployed({ "wrangler.toml": D1_TOML, "src/index.js": D1_WORKER });
  try {
    await t.req("/setup");
    const made = (await t.req("/trigger")).json;
    assert.equal(made.success, true, JSON.stringify(made));
    assert.equal((await t.req("/triggerExec")).json.count, 1);
    assert.equal((await t.req("/triggerFired")).json, -1, "the trigger ran");
    assert.match((await t.req("/triggerThenBegin")).json.error, /^D1_ERROR: To execute a transaction/);
  } finally {
    t.cleanup();
  }
});

await test("D1: withSession and getBookmark (null before a query, grows with each write, a bookmark opens a session), dump refused, env.DB from a Durable Object is the same database", async () => {
  const toml = D1_TOML + '\n[[durable_objects.bindings]]\nname = "COUNTER"\nclass_name = "Counter"\n';
  const t = await deployed({ "wrangler.toml": toml, "src/index.js": D1_WORKER });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    await t.req("/setup");
    await t.req("/insert");
    const s = (await t.req("/session")).json;
    assert.equal(s.b0, null);
    assert.equal(s.n, 1);
    assert.match(s.b1, /^[0-9a-f]{8}-[0-9a-f]{8}-00000000-[0-9a-f]{32}$/);
    assert.equal(s.later, true);
    assert.equal(s.again, 2);
    assert.equal(s.b3, s.b2, "a read doesn't move the bookmark");
    assert.match((await t.req("/sessionBad")).json.error, /withSession\(\) takes/);
    assert.match((await t.req("/dump")).json.error, /^D1_DUMP_ERROR: /);
    assert.deepEqual((await t.req("/fromObject")).json, { n: 3 });
    assert.equal((await t.req("/count")).json, 3);
  } finally {
    t.cleanup();
  }
});

await test("D1: a binding name that clashes (with a KV namespace, OpenPolsia's own) is refused at deploy", async () => {
  const t = await deployed({ "wrangler.toml": D1_TOML + '\n[[kv_namespaces]]\nbinding = "DB"\n', "src/index.js": D1_WORKER });
  try {
    assert.match(t.out.error, /env\.DB is both a KV namespace and a D1 database/);
  } finally {
    t.cleanup();
  }
  const u = await deployed({ "wrangler.toml": 'main = "src/index.js"\n[[d1_databases]]\nbinding = "FILES"\n', "src/index.js": D1_WORKER });
  try {
    assert.match(u.out.error, /env\.FILES \(a D1 database\) is a name OpenPolsia sets itself/);
  } finally {
    u.cleanup();
  }
});

// ---------- importAppData from "d1" ----------

const ORIGIN = "https://firmkit.cc";
const OLD = "https://old.example.workers.dev";
const kit: any = firmkitMove;
const TOKEN = `fkm1.${Math.floor(Date.now() / 1000) + 172800}.c1.old.example.workers.dev.${"ab".repeat(32)}`;

/** The old worker's D1 binding, on Node's SQLite, as D1 answers: rows as
 *  objects or arrays (raw), BLOBs as arrays of numbers */
function oldD1(db: DatabaseSync) {
  const out = (v: unknown) => (v instanceof Uint8Array ? Array.from(v) : v);
  const inp = (v: unknown) => (Array.isArray(v) ? new Uint8Array(v as number[]) : v);
  const stmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    async all() {
      const st = db.prepare(sql);
      const rows = (st.all(...(params.map(inp) as any[])) as any[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, out(v)])));
      return { success: true, results: rows, meta: {} };
    },
    async raw() {
      const st = db.prepare(sql);
      (st as any).setReturnArrays?.(true);
      const rows = st.all(...(params.map(inp) as any[])) as any[];
      return rows.map((r) => (Array.isArray(r) ? r : Object.values(r)).map(out));
    },
    async run() {
      db.prepare(sql).run(...(params.map(inp) as any[]));
      return { success: true, results: [], meta: {} };
    }
  });
  const sessions: string[] = [];
  const d: any = {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => Promise.all(list.map((s) => s.run())),
    exec: async (sql: string) => db.exec(sql),
    withSession: (c: string) => (sessions.push(c), d),
    sessions
  };
  return d;
}

function fillOld(db: DatabaseSync) {
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, avatar BLOB, score REAL);
CREATE TABLE notes (user INTEGER REFERENCES users (id), n INTEGER, body TEXT, PRIMARY KEY (user, n)) WITHOUT ROWID;
CREATE TABLE log (what TEXT);
CREATE INDEX users_score ON users (score);
CREATE VIEW active AS SELECT id, email FROM users WHERE score > 0;
CREATE TRIGGER users_log AFTER INSERT ON users BEGIN INSERT INTO log (what) VALUES ('user ' || new.id); END;
CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');
CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
INSERT INTO _cf_KV VALUES ('internal', x'00');`);
  const ins = db.prepare("INSERT INTO users (email, avatar, score) VALUES (?, ?, ?)");
  for (let i = 1; i <= 1200; i++) ins.run(`u${i}@x.io`, new Uint8Array([i % 256, 0, 255]), i % 3);
  db.exec("DELETE FROM users WHERE id = 1200");
  db.exec("INSERT INTO notes (user, n, body) VALUES (1, 1, 'first'), (1, 2, 'second'), (3, 1, 'x')");
}

function oldWorker(env: any) {
  const real = globalThis.fetch;
  const calls: string[] = [];
  const handler = kit.withFirmkitMove({ fetch: async () => new Response("<html>old app</html>", { headers: { "content-type": "text/html" } }) });
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.origin === OLD) {
      calls.push(`${req.method} ${u.pathname}`);
      return handler.fetch(req, env, {});
    }
    return real(input, init);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

const NEW_TOML = `name = "demo"
main = "index.js"
[[d1_databases]]
binding = "DB"
database_name = "demo-db"
database_id = "11111111-2222-3333-4444-555555555555"
`;
const NEW_APP = `export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const q = (s, ...b) => env.DB.prepare(s).bind(...b);
    if (u.pathname === "/insert") return Response.json(await q("INSERT INTO users (email) VALUES (?) RETURNING id", "new@x.io").first("id"));
    const names = (await q("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND substr(name, 1, 4) != '_cf_' AND substr(name, 1, 12) != '_openpolsia_' ORDER BY name").raw()).map((r) => r[0] + ":" + r[1]);
    return Response.json({
      names,
      users: await q("SELECT COUNT(*) AS n FROM users").first("n"),
      u7: await q("SELECT id, email, avatar, score FROM users WHERE id = 7").first(),
      notes: (await q("SELECT user, n, body FROM notes ORDER BY user, n").raw()),
      active: await q("SELECT COUNT(*) AS n FROM active").first("n"),
      log: await q("SELECT COUNT(*) AS n FROM log").first("n"),
      migrations: (await q("SELECT name FROM d1_migrations").raw()).map((r) => r[0])
    });
  }
};`;

await test("importAppData from \"d1\": the steps; the kit's D1 route reads the old worker's binding (primary session); schema, rows in pages, BLOBs, WITHOUT ROWID, views, triggers, AUTOINCREMENT; the delta; the replace guard", async () => {
  const oldDb = new DatabaseSync(":memory:");
  fillOld(oldDb);
  const oldEnv: any = { FIRMKIT_EXPORT_TOKEN: TOKEN, DB: oldD1(oldDb) };
  const w = oldWorker(oldEnv);
  const t = await deployed({ "wrangler.toml": NEW_TOML, "index.js": NEW_APP });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    const base = { app: "demo", env: "preview", binding: "DB", from: "d1", exportUrl: OLD, origin: ORIGIN };
    const steps = (await t.c.apps.importAppData({ ...base, exportUrl: undefined })) as any;
    assert.match(steps.setup.join(" "), /npm i firmkit-move \(1\.3 or later has the D1 route/);
    assert.match(steps.setup.join(" "), /"from": "d1"/);
    assert.match(((await t.c.apps.importAppData({ ...base, binding: "NOPE" })) as any).error, /has no D1 database "NOPE". It has: DB/);
    assert.match(((await t.c.apps.importAppData({ ...base, objects: ["x"] })) as any).error, /leave out list, objects, ids and names/);
    assert.match(((await t.c.apps.importAppData(base)) as any).error, /No secret FIRMKIT_EXPORT_TOKEN/);
    const { saveSecret } = await import("../src/platform/secrets");
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: TOKEN });
    let out = (await t.c.apps.importAppData(base)) as any;
    for (let i = 0; out.cursor && i < 20; i++) out = (await t.c.apps.importAppData({ ...base, cursor: out.cursor })) as any;
    assert.equal(out.error, undefined, out.error);
    assert.equal(out.imported, 1, JSON.stringify(out));
    assert.equal(out.objects[0].as, "DB");
    // users (1,199) + notes (3) + log (1,200 from the trigger) + d1_migrations (1)
    assert.equal(out.objects[0].rows, 1199 + 3 + 1200 + 1);
    assert.ok(oldEnv.DB.sessions.includes("first-primary"), "read from the primary");
    assert.ok(w.calls.every((c) => c === "POST /__firmkit/d1"), w.calls.join(","));
    const got = (await t.req("/")).json;
    assert.deepEqual(got.names.sort(), ["index:users_score", "table:d1_migrations", "table:log", "table:notes", "table:users", "trigger:users_log", "view:active"]);
    assert.equal(got.users, 1199);
    assert.deepEqual(got.u7, { id: 7, email: "u7@x.io", avatar: [7, 0, 255], score: 1 });
    assert.deepEqual(got.notes, [
      [1, 1, "first"],
      [1, 2, "second"],
      [3, 1, "x"]
    ]);
    assert.equal(got.active, 800);
    assert.equal(got.log, 1200);
    assert.deepEqual(got.migrations, ["0001_init.sql"]);
    // The delta: nothing changed there
    const same = (await t.c.apps.importAppData({ ...base, onlyChanged: true })) as any;
    assert.equal(same.unchanged, 1, JSON.stringify(same));
    // A change there is copied again
    oldDb.exec("UPDATE users SET email = 'changed@x.io' WHERE id = 7");
    const again = (await t.c.apps.importAppData({ ...base, onlyChanged: true })) as any;
    assert.equal(again.imported, 1, JSON.stringify(again));
    assert.equal((await t.req("/")).json.u7.email, "changed@x.io");
    // AUTOINCREMENT goes on after the old database's highest id (1200 was deleted there)
    assert.equal((await t.req("/insert")).json, 1201);
    // The app wrote since its import: never replaced unasked
    oldDb.exec("UPDATE users SET email = 'again@x.io' WHERE id = 7");
    const refused = (await t.c.apps.importAppData({ ...base, onlyChanged: true })) as any;
    assert.match(JSON.stringify(refused.failed || refused.error), /replace/);
    const replaced = (await t.c.apps.importAppData({ ...base, onlyChanged: true, replace: true })) as any;
    assert.equal(replaced.imported, 1, JSON.stringify(replaced));
    assert.equal((await t.req("/")).json.u7.email, "again@x.io");
    // The company's activity names it a D1 database
    assert.match(mcpWriteNote("importAppData", base, replaced, false)!, /^imported the old worker's D1 database into `DB` of `demo` \(preview\)/);
    assert.match(mcpWriteNote("importAppData", base, { imported: 0, wiped: ["DB"] }, true)!, /emptied the D1 database `DB` of `demo` \(preview\) had/);
  } finally {
    w.restore();
    t.cleanup();
  }
});

await test("importAppData from \"d1\": an old worker without the D1 route (kit 1.1) or without that binding says so", async () => {
  const oldDb = new DatabaseSync(":memory:");
  fillOld(oldDb);
  const w = oldWorker({ FIRMKIT_EXPORT_TOKEN: TOKEN, MAIN: oldD1(oldDb) });
  const t = await deployed({ "wrangler.toml": NEW_TOML, "index.js": NEW_APP });
  try {
    const { saveSecret } = await import("../src/platform/secrets");
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: TOKEN });
    const base = { app: "demo", env: "preview", binding: "DB", from: "d1", exportUrl: OLD, origin: ORIGIN };
    const out = (await t.c.apps.importAppData(base)) as any;
    assert.match(JSON.stringify(out.failed || out.error), /No D1 binding \\"DB\\" in this worker. It has: MAIN/);
  } finally {
    w.restore();
    t.cleanup();
  }
  // Kit 1.1: the route isn't there, the old app answers (HTML)
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const u = new URL(new Request(input, init).url);
    if (u.origin === OLD) return new Response("<html>old app</html>", { headers: { "content-type": "text/html" } });
    return real(input, init);
  }) as typeof fetch;
  const t2 = await deployed({ "wrangler.toml": NEW_TOML, "index.js": NEW_APP });
  try {
    const { saveSecret } = await import("../src/platform/secrets");
    await saveSecret(t2.c.sql, "test-auth-secret", "c1", { name: "FIRMKIT_EXPORT_TOKEN", value: TOKEN });
    const out = (await t2.c.apps.importAppData({ app: "demo", env: "preview", binding: "DB", from: "d1", exportUrl: OLD, origin: ORIGIN })) as any;
    assert.match(out.error, /firmkit-move 1\.3 or later/);
  } finally {
    globalThis.fetch = real;
    t2.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
