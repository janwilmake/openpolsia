// env.<D1 binding> side by side with Miniflare's real D1, in workerd itself
// (Miniflare, from wrangler's node_modules; headless, no network): the
// wrapper as deployed (wrapperSource with a D1 binding: the database on a
// SQLite-backed Durable Object of class D1_CLASS, reached through an
// env.__OBJECTS that calls it as AppObjects does) runs the same steps as a
// real D1 binding, and the answers are compared: results, types (BLOBs as
// arrays, booleans as 1/0), meta.changes, last_row_id and changed_db, D1's
// errors and their texts, batch's rollback, exec line by line, bookmarks.
// Then the move kit's D1 route (packages/firmkit-move/index.js) reads a real
// D1 as the old worker would, and do-import.ts's driver writes its pages
// into a D1 database here through MOVE_IMPORT_OP: the same rows come back
// from both.
// Run: npm run check:app-d1 (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { wrapperSource, D1_CLASS, MOVE_IMPORT_OP, OP_HEADER, OBJECT_HEADER, OBJECT_TARGET_HEADER, DB_BYTES_HEADER, TIMING_HEADER } from "../src/capabilities/hosting/app-runtime";
import { importObjects } from "../src/capabilities/hosting/do-import";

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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
  }
}

// The app: runs a list of steps on env.DB (the shim) or env.REAL (D1)
const USER = `const dec = (v) => v && typeof v === "object" && !Array.isArray(v) ? (v.$b ? new Uint8Array(v.$b) : v.$u ? undefined : v.$i ? BigInt(v.$i) : v) : v;
async function step(db, s) {
  const st = () => { let p = db.prepare(s.sql); if (s.params) p = p.bind(...s.params.map(dec)); return p; };
  switch (s.op) {
    case "exec": return db.exec(s.sql);
    case "run": return st().run();
    case "all": return st().all();
    case "first": return s.col === undefined ? st().first() : st().first(s.col);
    case "raw": return st().raw(s.columnNames ? { columnNames: true } : undefined);
    case "batch": return db.batch(s.stmts.map((x) => { let p = db.prepare(x.sql); if (x.params) p = p.bind(...x.params.map(dec)); return p; }));
    case "session": {
      const ses = db.withSession(s.constraint);
      const out = [ses.getBookmark()];
      await ses.prepare("SELECT COUNT(*) AS n FROM users").first();
      out.push(ses.getBookmark());
      await ses.prepare("INSERT INTO users (email) VALUES (?)").bind("s" + Date.now() + Math.random() + "@x.io").run();
      out.push(ses.getBookmark());
      return out;
    }
  }
  throw new Error("no op " + s.op);
}
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    if (u.pathname === "/__import") {
      const h = new Headers(request.headers);
      return env.OBJECTS.${D1_CLASS}.get(u.searchParams.get("name")).fetch(new Request("https://x/__openpolsia/import", { method: "POST", headers: h, body: await request.text() }));
    }
    const { target, steps } = await request.json();
    const db = env[target];
    const out = [];
    for (const s of steps) {
      try { out.push({ ok: await step(db, s) }); }
      catch (e) { out.push({ error: String(e && e.message), cause: e && e.cause ? String(e.cause.message) : null }); }
    }
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  }
};`;

// env.__OBJECTS as AppObjects gives it: call() runs the object's method
// through the wrapper's __openpolsiaCall; fetch() goes to the object named
// in the target header
const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
export * from "./__openpolsia_main.js";
export { default } from "./__openpolsia_main.js";
export class Objects extends WorkerEntrypoint {
  stub(cls, name) { const ns = this.env.NS; return ns.get(ns.idFromName(cls + "/" + name)); }
  async call(cls, name, method, args) {
    const out = await this.stub(cls, name).__openpolsiaCall(method, args, name, "", null);
    if (out && out.error) throw new Error(out.error);
    return out ? out.value : undefined;
  }
  async callTimed(cls, name, method, args) {
    return { value: await this.call(cls, name, method, args), parts: [5, 4, 1, 1, 1, 0] };
  }
  async fetch(request) {
    const [cls, name] = (request.headers.get(${JSON.stringify(OBJECT_TARGET_HEADER)}) || "/").split("/");
    const h = new Headers(request.headers);
    h.delete(${JSON.stringify(OBJECT_TARGET_HEADER)});
    h.set(${JSON.stringify(OBJECT_HEADER)}, name);
    return this.stub(cls, name).fetch(new Request(request, { headers: h }));
  }
  async setAlarmOf() {}
  async reportUsage() { return { budget: null }; }
}`;

// The old worker: the kit's D1 route over its own D1 binding
const KIT = readFileSync(join(process.cwd(), "packages/firmkit-move/index.js"), "utf8");
const OLD_WORKER = `import { withFirmkitMove } from "./kit/index.js";
export default withFirmkitMove({
  async fetch(request, env) {
    const sql = await request.text();
    try { return Response.json(await env.OLDDB.prepare(sql).raw()); } catch (e) { return Response.json({ error: String(e.message) }); }
  }
});`;
const HOST = "old.example.workers.dev";
const TOKEN = `fkm1.${Math.floor(Date.now() / 1000) + 172800}.c1.${HOST}.${"ab".repeat(32)}`;

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2025-04-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "main.js",
          modules: {
            "main.js": { type: "esm", contents: MAIN },
            "__openpolsia_main.js": { type: "esm", contents: wrapperSource({ soft: 9e9, hard: 1e10, classes: [D1_CLASS], appClass: false, entry: "index.js", d1: ["DB", "DB2"] }) },
            "index.js": { type: "esm", contents: USER }
          }
        },
        env: {
          REAL: { type: "d1", id: "real-db" },
          NS: { type: "durable-object", worker: "w", exportName: D1_CLASS },
          __OBJECTS: { type: "worker", worker: "w", exportName: "Objects" }
        },
        exports: { [D1_CLASS]: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
// The old worker on its own (dispatchFetch reaches the first worker)
const mfOld = new Miniflare({
  workers: [
    {
      config: {
        name: "old",
        compatibilityDate: "2025-04-01",
        manifest: {
          mainModule: "index.js",
          modules: { "index.js": { type: "esm", contents: OLD_WORKER }, "kit/index.js": { type: "esm", contents: KIT } }
        },
        env: { OLDDB: { type: "d1", id: "old-db" }, FIRMKIT_EXPORT_TOKEN: { type: "text", value: TOKEN } }
      }
    }
  ]
} as any);

const run = async (target: "DB" | "REAL", steps: unknown[]) => {
  const res = await mf.dispatchFetch("http://w/", { method: "POST", body: JSON.stringify({ target, steps }) });
  const text = await res.text();
  try {
    return JSON.parse(text) as any[];
  } catch {
    throw new Error(`not JSON (${res.status}): ${text.slice(0, 500)}`);
  }
};
const old = async (sql: string) => (await (await mfOld.dispatchFetch(`https://${HOST}/sql`, { method: "POST", body: sql, headers: { host: HOST } } as any)).json()) as any;

/** What must be the same: values, and meta's changes, last_row_id and changed_db */
function norm(r: any): any {
  if (!r || typeof r !== "object") return r;
  if ("error" in r) return { error: r.error, cause: r.cause };
  const v = r.ok;
  const one = (x: any) => (x && typeof x === "object" && "meta" in x && "results" in x ? { success: x.success, results: x.results, changes: x.meta.changes, last_row_id: x.meta.last_row_id, changed_db: x.meta.changed_db } : x);
  if (v && typeof v === "object" && "count" in v && "duration" in v) return { count: v.count };
  return Array.isArray(v) && v.length && v[0] && typeof v[0] === "object" && "meta" in v[0] ? v.map(one) : one(v);
}

const blob = (bytes: number[]) => ({ $b: bytes });
const STEPS = [
  { op: "exec", sql: "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, score REAL, active INTEGER, avatar BLOB)\nCREATE INDEX users_score ON users (score)" },
  { op: "run", sql: "INSERT INTO users (email, score, active, avatar) VALUES (?1, ?2, ?3, ?4)", params: ["a@x.io", 1.5, true, blob([1, 2, 255])] },
  { op: "run", sql: "INSERT INTO users (email, score, active, avatar) VALUES (?, ?, ?, ?)", params: ["b@x.io", 2, false, [9, 8]] },
  { op: "first", sql: "SELECT * FROM users WHERE id = ?", params: [1] },
  { op: "first", sql: "SELECT * FROM users WHERE id = ?", params: [1], col: "email" },
  { op: "first", sql: "SELECT * FROM users WHERE id = ?", params: [1], col: "nope" },
  { op: "first", sql: "SELECT * FROM users WHERE id = ?", params: [99] },
  { op: "first", sql: "SELECT * FROM users WHERE id = ?", params: [99], col: "email" },
  { op: "all", sql: "SELECT id, email, active FROM users ORDER BY id" },
  { op: "raw", sql: "SELECT id, email FROM users ORDER BY id" },
  { op: "raw", sql: "SELECT id, email FROM users ORDER BY id", columnNames: true },
  { op: "raw", sql: "SELECT id FROM users WHERE id > 100", columnNames: true },
  { op: "run", sql: "UPDATE users SET score = score + 1" },
  { op: "run", sql: "UPDATE users SET score = 0 WHERE id > 100" },
  { op: "all", sql: "INSERT INTO users (email) VALUES ('r@x.io') RETURNING id, email" },
  { op: "first", sql: "INSERT INTO users (email) VALUES ('nf@x.io')" },
  { op: "batch", stmts: [{ sql: "INSERT INTO users (email) VALUES (?)", params: ["c@x.io"] }, { sql: "UPDATE users SET score = 9 WHERE email = ?", params: ["c@x.io"] }, { sql: "SELECT score FROM users WHERE email = 'c@x.io'" }] },
  { op: "batch", stmts: [{ sql: "INSERT INTO users (email) VALUES (?)", params: ["d@x.io"] }, { sql: "INSERT INTO users (email) VALUES (?)", params: ["a@x.io"] }] },
  { op: "raw", sql: "SELECT email FROM users ORDER BY id" },
  { op: "all", sql: "SELECT 1 AS a, 2 AS a" },
  { op: "first", sql: "SELECT 1.5 AS r, 9007199254740991 AS big, NULL AS n, x'00ff' AS b, 'text' AS t, 2 = 2 AS yes" },
  { op: "run", sql: "SELECT * FROM nope" },
  { op: "run", sql: "INSERT INTO users (email) VALUES ('a@x.io')" },
  { op: "run", sql: "INSERT INTO users (email) VALUES (NULL)" },
  { op: "run", sql: "SELEC 1" },
  { op: "run", sql: "SELECT ?", params: [{ $u: 1 }] },
  { op: "run", sql: "SELECT ?", params: [{ $i: "1" }] },
  { op: "run", sql: "SELECT ?, ?", params: [1] },
  { op: "exec", sql: "INSERT INTO users (email) VALUES ('e@x.io')\nINSERT INTO nope VALUES (1)\nINSERT INTO users (email) VALUES ('f@x.io')" },
  { op: "raw", sql: "SELECT email FROM users WHERE email IN ('e@x.io', 'f@x.io')" },
  { op: "run", sql: "PRAGMA foreign_keys = ON" },
  { op: "all", sql: "PRAGMA table_info(users)" },
  { op: "first", sql: "SELECT COUNT(*) AS n FROM pragma_table_info('users')" },
  { op: "run", sql: "DELETE FROM users WHERE email LIKE '%@x.io' AND id > 3" },
  { op: "run", sql: "CREATE TABLE IF NOT EXISTS users (x)" },
  { op: "run", sql: "DROP TABLE IF EXISTS nothing_here" },
  { op: "run", sql: "CREATE TRIGGER users_ai AFTER INSERT ON users BEGIN UPDATE users SET score = -1 WHERE id = NEW.id AND score IS NULL; END" },
  { op: "exec", sql: "CREATE TRIGGER users_bu BEFORE UPDATE OF email ON users BEGIN SELECT CASE WHEN NEW.email = '' THEN RAISE(ABORT, 'empty email') END; END;" },
  { op: "run", sql: "INSERT INTO users (email) VALUES ('trig@x.io')" },
  { op: "first", sql: "SELECT score FROM users WHERE email = 'trig@x.io'" },
  { op: "run", sql: "UPDATE users SET email = '' WHERE email = 'trig@x.io'" },
  { op: "exec", sql: "-- a comment line\nSELECT 1" },
  { op: "exec", sql: "SELECT 1;\n\n-- the end" },
  { op: "run", sql: "SELECT 1; -- trailing" },
  { op: "run", sql: "CREATE TRIGGER t_then AFTER INSERT ON users BEGIN SELECT 1; END; BEGIN" }
];
// Refused by D1 (the texts can differ: D1's are SQLite's or the runtime's)
const REFUSED = [
  { op: "run", sql: "BEGIN TRANSACTION" },
  { op: "run", sql: "SAVEPOINT x" },
  { op: "run", sql: "ATTACH DATABASE 'x.db' AS x" },
  { op: "run", sql: "PRAGMA journal_mode = DELETE" },
  { op: "all", sql: "SELECT * FROM pragma_compile_options()" },
  { op: "all", sql: "SELECT * FROM _cf_KV" },
  { op: "run", sql: "VACUUM" }
];

/** One D1 database of the old worker imported here by do-import.ts's driver.
 *  sent: what a page is changed to on its way; exact: false, as for an
 *  object whose app is on a runtime before r45 */
async function importD1(from: string, to: string, o: { exact?: boolean; replace?: boolean; sent?: (answer: any) => any; local?: (body: any) => any } = {}) {
  const states = new Map<string, any>();
  return importObjects({
    refs: [{ name: to }],
    onlyChanged: false,
    replace: o.replace,
    newRun: () => "run1abcd",
    port: {
      exact: o.exact ?? true,
      objectMax: 1e10,
      remote: async (body) => {
        const res = await mfOld.dispatchFetch(`https://${HOST}/__firmkit/d1`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", host: HOST }, body: JSON.stringify({ binding: from, ...body, maxBytes: 20000 }) });
        assert.equal(res.headers.get("x-firmkit-move-version"), JSON.parse(readFileSync(join(process.cwd(), "packages/firmkit-move/package.json"), "utf8")).version);
        const answer = await res.json();
        return o.sent ? o.sent(answer) : answer;
      },
      local: async (target, body) => {
        const res = await mf.dispatchFetch(`http://w/__import?name=${target}`, { method: "POST", headers: { [OP_HEADER]: MOVE_IMPORT_OP, "content-type": "application/json" }, body: JSON.stringify(o.local ? o.local(body) : body) });
        const j: any = await res.json();
        if (!j || j.ok !== true) return { error: String(j?.error || res.status) };
        return { answer: j, bytes: Number(res.headers.get(DB_BYTES_HEADER)) };
      },
      done: async () => null,
      room: () => null,
      state: (ref) => ({ state: states.get(JSON.stringify(ref)) || null, lastDigest: null, lastTarget: null }),
      save: (ref, s) => void states.set(JSON.stringify(ref), s),
      wrote: () => {}
    }
  });
}

try {
  await test("a preview's timed calls (callTimed): the same answers as without, and the numbers", async () => {
    const steps = [{ op: "first", sql: "SELECT 1.5 AS r, NULL AS n, x'00ff' AS b, 'text' AS t" }, { op: "batch", stmts: [{ sql: "SELECT ?", params: [1] }, { sql: "SELECT 2" }] }, { op: "run", sql: "SELECT * FROM nope" }];
    const ask = (headers: Record<string, string>) => mf.dispatchFetch("http://w/", { method: "POST", body: JSON.stringify({ target: "DB", steps }), headers });
    const [plain, timed] = [await ask({}), await ask({ [TIMING_HEADER]: "1" })];
    const out = async (res: any) => ((await res.json()) as any[]).map(norm);
    assert.deepEqual(await out(timed), await out(plain));
    assert.equal(plain.headers.get(TIMING_HEADER), null);
    assert.match(timed.headers.get(TIMING_HEADER) || "", /^\d{13},\d+,3,\d+,\d+,5,4,1,1,1,0$/);
  });
  await test("the same steps on env.DB (a Durable Object's SQLite) and on Miniflare's real D1: the same results, types, changes, last_row_id, changed_db and errors", async () => {
    const shim = await run("DB", STEPS);
    const real = await run("REAL", STEPS);
    const diffs: string[] = [];
    STEPS.forEach((s, i) => {
      const a = norm(shim[i]);
      const b = norm(real[i]);
      try {
        assert.deepEqual(a, b);
      } catch {
        diffs.push(`#${i} ${JSON.stringify(s).slice(0, 120)}\n    here: ${JSON.stringify(a).slice(0, 400)}\n    D1:   ${JSON.stringify(b).slice(0, 400)}`);
      }
    });
    assert.equal(diffs.length, 0, "\n" + diffs.join("\n"));
  });

  await test("what D1 refuses is refused here too (each step fails on both, with D1_ERROR)", async () => {
    const shim = await run("DB", REFUSED);
    const real = await run("REAL", REFUSED);
    REFUSED.forEach((s, i) => {
      assert.ok(real[i].error, `D1 ran ${s.sql}: ${JSON.stringify(real[i])}`);
      assert.match(String(shim[i].error), /^D1_ERROR: /, `${s.sql}: ${JSON.stringify(shim[i])} (D1: ${real[i].error})`);
    });
  });

  await test("withSession and getBookmark: null before the first query, a string after, not smaller after a write; a bookmark opens a session", async () => {
    for (const target of ["DB", "REAL"] as const) {
      const [r] = await run(target, [{ op: "session", constraint: "first-primary" }]);
      assert.ok(r.ok, JSON.stringify(r));
      const [b0, b1, b2] = r.ok;
      assert.equal(b0, null, target);
      assert.equal(typeof b1, "string", target);
      assert.ok(b2 >= b1, `${target}: ${b1} then ${b2}`);
      const [again] = await run(target, [{ op: "session", constraint: b2 }]);
      assert.ok(again.ok && again.ok[1] >= b2, `${target}: ${JSON.stringify(again)}`);
    }
  });

  await test("the move kit's D1 route on a real D1, imported by do-import.ts's driver into a D1 database here: schema, rows (BLOBs, WITHOUT ROWID), indexes, views, triggers, AUTOINCREMENT; the same rows come back", async () => {
    for (const q of [
      "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, avatar BLOB, score REAL)",
      "CREATE TABLE notes (user INTEGER REFERENCES users (id), n INTEGER, body TEXT, PRIMARY KEY (user, n)) WITHOUT ROWID",
      "CREATE TABLE log (what TEXT)",
      "CREATE INDEX users_score ON users (score)",
      "CREATE VIEW active AS SELECT id, email FROM users WHERE score > 0",
      "CREATE TRIGGER users_log AFTER INSERT ON users BEGIN INSERT INTO log (what) VALUES ('user ' || new.id); END",
      "INSERT INTO users (email, avatar, score) SELECT 'u' || value || '@x.io', randomblob(3), value % 3 FROM generate_series(1, 700)",
      "DELETE FROM users WHERE id = 700",
      "INSERT INTO notes (user, n, body) VALUES (1, 1, 'first'), (1, 2, 'second'), (3, 1, 'x')"
    ]) {
      const r = await old(q);
      if (r && r.error) {
        // No generate_series in this SQLite: the rows one statement at a time
        if (!/generate_series/.test(r.error)) throw new Error(`${q}: ${r.error}`);
        for (let i = 1; i <= 700; i++) await old(`INSERT INTO users (email, avatar, score) VALUES ('u${i}@x.io', randomblob(3), ${i % 3})`);
      }
    }
    const r = await importD1("OLDDB", "DB2");
    assert.deepEqual(r.failed, []);
    assert.equal(r.imported.length, 1, JSON.stringify(r));
    assert.equal(r.imported[0].rows, 699 + 3 + 700);
    const same = async (sql: string) => {
      const [here] = await run("DB2" as any, [{ op: "raw", sql }]);
      const there = await old(sql);
      assert.deepEqual(here.ok, there, sql);
    };
    await same("SELECT id, email, hex(avatar), score FROM users ORDER BY id");
    await same("SELECT user, n, body FROM notes ORDER BY user, n");
    await same("SELECT COUNT(*) FROM log");
    await same("SELECT COUNT(*) FROM active");
    await same("SELECT type, name FROM sqlite_master WHERE substr(name, 1, 7) != 'sqlite_' AND substr(name, 1, 4) != '_cf_' AND substr(name, 1, 12) != '_openpolsia_' ORDER BY name");
    const [next] = await run("DB2" as any, [{ op: "first", sql: "INSERT INTO users (email) VALUES ('new@x.io') RETURNING id", col: "id" }]);
    assert.equal(next.ok, 701, "AUTOINCREMENT goes on after the old database's highest id");
  });

  await test("whole numbers of 2^53 and more from the old D1 (kit 1.6): the same here in keys, rowids, columns and sqlite_sequence; rounded on the way, by an older kit or for an app that can't take them, the import fails and says what to do", async () => {
    const rows = "WITH RECURSIVE c (i) AS (VALUES (0) UNION ALL SELECT i + 1 FROM c WHERE i < 400)";
    const text = async (q: string, name: string) => ((await run(name as any, [{ op: "raw", sql: q }]))[0] as any).ok;
    for (const t of ["users", "notes", "log", "active"]) await old(`DROP ${t === "active" ? "VIEW" : "TABLE"} IF EXISTS ${t}`).catch(() => null);
    for (const q of [
      "CREATE TABLE big (id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER, x, r REAL)",
      `INSERT INTO big ${rows} SELECT 9007199254740900 + i, CASE i % 2 WHEN 0 THEN i ELSE -1234567890123456789 - i END, CASE i % 2 WHEN 0 THEN 1.5e300 ELSE 9007199254740993 + i END, 9007199254740992.0 * i FROM c`,
      "INSERT INTO big (id, n, x) VALUES (9223372036854775806, -9223372036854775807 - 1, 9223372036854775807)",
      "CREATE TABLE member (guild INTEGER, user INTEGER, PRIMARY KEY (guild, user)) WITHOUT ROWID",
      `INSERT INTO member ${rows} SELECT 1152921504606846977 + i / 9, 1234567890123456789 + i FROM c`,
      "CREATE TABLE loose (body TEXT)",
      `INSERT INTO loose (rowid, body) ${rows} SELECT 4611686018427387905 + i, 'b' || i FROM c`
    ]) {
      const out: any = await old(q);
      assert.ok(!out?.error, `${q}: ${JSON.stringify(out)}`);
    }
    const ok = await importD1("OLDDB", "DB2", { replace: true });
    assert.deepEqual(ok.failed, []);
    assert.equal(ok.imported[0].note, undefined);
    const queries = [
      "SELECT CAST(id AS TEXT), CAST(n AS TEXT), typeof(n), CAST(x AS TEXT), typeof(x), r, typeof(r) FROM big ORDER BY id",
      "SELECT CAST(guild AS TEXT), CAST(user AS TEXT) FROM member ORDER BY guild, user",
      "SELECT CAST(rowid AS TEXT), body FROM loose ORDER BY rowid",
      "SELECT name, CAST(seq AS TEXT) FROM sqlite_sequence WHERE name = 'big'"
    ];
    for (const q of queries) assert.deepEqual(await text(q, "DB2"), await old(q), q);
    // One rounded on its way into the object, after the kit gave it right
    let once = 0;
    const bent = await importD1("OLDDB", "DB2", {
      replace: true,
      local: (body) => {
        const cell = body.phase === "rows" && body.rows.find((p: any) => p.table === "member")?.rows[0];
        if (cell && ++once === 1) cell[1] = { $i: String(BigInt(cell[1].$i) - 1n) };
        return body;
      }
    });
    assert.ok(once >= 1);
    assert.match(bent.failed[0]?.error, /^the table "member": whole numbers of 2\^53 or more aren't the same here as they came\. What came in was removed again\.$/);
    assert.deepEqual(await text("SELECT name FROM sqlite_master WHERE name IN ('big', 'member')", "DB2"), []);
    // As a kit before 1.6 answers: rounded, and no word of it
    const older = (a: any) => JSON.parse(JSON.stringify(a, (k, v) => (k === "exact" ? undefined : v && typeof v === "object" && typeof v.$i === "string" ? Number(v.$i) : k === "seq" && typeof v === "string" ? Number(v) : v)));
    const was = await importD1("OLDDB", "DB2", { replace: true, sent: older });
    assert.match(was.failed[0]?.error, /^the table "big" has numbers of 2\^53 .* older than 1\.6, which rounds whole numbers that large\. Put 1\.6 or later there \(npm i firmkit-move@latest, or without npm: curl /);
    // The same in a page only (seq is small)
    const pageOnly = await importD1("OLDDB", "DB2", { replace: true, sent: (a) => { const x = older(a); if (x.schema) x.schema.seq = []; return x; } });
    assert.match(pageOnly.failed[0]?.error, /^the table "\w+" has numbers of 2\^53/);
    // An app on a runtime that can't take them (r44): the kit refuses
    const no = await importD1("OLDDB", "DB2", { replace: true, exact: false });
    assert.match(no.failed[0]?.error, /has whole numbers of 2\^53 \(9007199254740992\) or more, which would be rounded there\. Deploy the app on Firmkit again/);
  });
} finally {
  await mf.dispose();
  await mfOld.dispose();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
