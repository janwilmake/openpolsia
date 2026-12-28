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
// 1.5.0 as published: what founders' old workers may still run
const KIT15 = readFileSync(join(process.cwd(), "scripts/fixtures/firmkit-move-1.5.0.js"), "utf8");
const OLD_WORKER = `import { withFirmkitMove } from "./kit/index.js";
import { withFirmkitMove as kit15 } from "./kit15/index.js";
const app = {
  async fetch(request, env) {
    const sql = await request.text();
    try { return Response.json(await env.OLDDB.prepare(sql).raw()); } catch (e) { return Response.json({ error: String(e.message) }); }
  }
};
const [now, before] = [withFirmkitMove(app), kit15(app)];
export default { fetch: (request, env, ctx) => (request.headers.get("x-kit") === "1.5.0" ? before : now).fetch(request, env, ctx) };`;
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
          modules: { "index.js": { type: "esm", contents: OLD_WORKER }, "kit/index.js": { type: "esm", contents: KIT }, "kit15/index.js": { type: "esm", contents: KIT15 } }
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

/** What app_do_import keeps per object between imports (apps.ts's port) */
type Kept = { state: any; digest: string | null; target: string | null };
/** One D1 database of the old worker imported here by do-import.ts's driver.
 *  sent: what an answer is changed to on its way; exact: false, as for an
 *  object whose app is on a runtime before r45; kit: the old worker's;
 *  between: before each phase here; before: the platform before the checks
 *  of whole numbers (no 1.6), which took what an older kit gave */
async function importD1(from: string, to: string, o: { exact?: boolean; replace?: boolean; onlyChanged?: boolean; kit?: string; before?: boolean; kept?: Map<string, Kept>; sent?: (answer: any) => any; local?: (body: any) => any; between?: (body: any) => Promise<unknown> } = {}) {
  const kept = o.kept ?? new Map<string, Kept>();
  const kit = o.kit ?? JSON.parse(readFileSync(join(process.cwd(), "packages/firmkit-move/package.json"), "utf8")).version;
  return importObjects({
    refs: [{ name: to }],
    onlyChanged: !!o.onlyChanged,
    replace: o.replace,
    newRun: () => "run1abcd",
    port: {
      exact: o.exact ?? true,
      objectMax: 1e10,
      remote: async (body) => {
        const res = await mfOld.dispatchFetch(`https://${HOST}/__firmkit/d1`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", host: HOST, "x-kit": kit }, body: JSON.stringify({ binding: from, ...body, maxBytes: 20000 }) });
        assert.equal(res.headers.get("x-firmkit-move-version"), kit);
        const answer: any = await res.json();
        if (o.before) answer.exact = true;
        return o.sent ? o.sent(answer) : answer;
      },
      local: async (target, body) => {
        await o.between?.(body);
        const res = await mf.dispatchFetch(`http://w/__import?name=${target}`, { method: "POST", headers: { [OP_HEADER]: MOVE_IMPORT_OP, "content-type": "application/json" }, body: JSON.stringify(o.local ? o.local(body) : body) });
        const j: any = await res.json();
        if (!j || j.ok !== true) return { error: String(j?.error || res.status), ...(j?.kept ? { kept: true } : {}) };
        if (o.before) for (const t of Object.values(j.tables || {}) as any[]) t.ints = 0;
        return { answer: j, bytes: Number(res.headers.get(DB_BYTES_HEADER)) };
      },
      done: async () => null,
      room: () => null,
      state: (ref) => {
        const x = kept.get(JSON.stringify(ref));
        return { state: x?.state || null, lastDigest: x?.digest ?? null, lastTarget: x?.target ?? null };
      },
      save: (ref, st) => {
        const was = kept.get(JSON.stringify(ref));
        const done = st.phase === "done";
        kept.set(JSON.stringify(ref), { state: structuredClone(st), digest: st.phase === "digest" ? was?.digest ?? null : done ? st.digest ?? null : null, target: st.phase === "digest" ? was?.target ?? null : done ? st.target ?? null : null });
      },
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
    assert.match(bent.failed[0]?.error, /^the table "member": whole numbers of 2\^53 or more aren't the same here as they came; what came in was removed again\.$/);
    assert.deepEqual(await text("SELECT name FROM sqlite_master WHERE name IN ('big', 'member')", "DB2"), []);
    // As a kit before 1.6 answers: rounded, and no word of it
    const older = (a: any) => JSON.parse(JSON.stringify(a, (k, v) => (k === "exact" ? undefined : v && typeof v === "object" && typeof v.$i === "string" ? Number(v.$i) : k === "seq" && typeof v === "string" ? Number(v) : v)));
    const was = await importD1("OLDDB", "DB2", { replace: true, sent: older });
    assert.match(was.failed[0]?.error, /^the table "big" has numbers of 2\^53 .* older than 1\.6, which rounds whole numbers that large\. Put 1\.6 or later there \(npm i firmkit-move@latest, or without npm: curl /);
    // An app on a runtime that can't take them (r44): the kit refuses
    const no = await importD1("OLDDB", "DB2", { replace: true, exact: false });
    assert.match(no.failed[0]?.error, /has whole numbers of 2\^53 \(9007199254740992\) or more, which would be rounded there\. Deploy the app on Firmkit again/);
  });

  const here = async (q: string) => {
    const [x] = await run("DB2" as any, [{ op: "raw", sql: q }]);
    if (!x.ok) throw new Error(`${q}: ${x.error}`);
    return x.ok as any[][];
  };
  /** The old database holds just this */
  const only = async (...sql: string[]) => {
    for (const [t] of await old("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")) await old(`DROP TABLE "${t}"`);
    for (const q of sql) {
      const x: any = await old(q);
      assert.ok(!x?.error, `${q}: ${JSON.stringify(x)}`);
    }
  };
  const upTo = (n: number) => `WITH RECURSIVE c (i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM c WHERE i < ${n})`;
  /** The README's own queries, on another table's columns */
  const README = readFileSync(join(process.cwd(), "packages/firmkit-move/README.md"), "utf8");
  const [COUNT, READ, FIX] = [...README.slice(README.indexOf("### Did you import with a kit before 1.6?")).matchAll(/```sql\n([^`]+)\n```/g)].map((m) => m[1]);

  await test("the README's repair, whole: imported with kit 1.5 (rounded, counted by its query, also where the number arrived as a real one); still 1.5: unchanged or refused with the copy kept; 1.6 with onlyChanged: every number exact, and unchanged after; a database without such numbers isn't copied again", async () => {
    const kept = new Map<string, Kept>();
    await only("CREATE TABLE messages (id INTEGER PRIMARY KEY, author_id INTEGER, any, raw BLOB, num NUMERIC, score DOUBLE, txt TEXT)", `INSERT INTO messages ${upTo(700)} SELECT i, 1234567890123456789 + i, 9007199254740993, 9007199254740993, 9007199254740993, 1.5e300, '9007199254740993' FROM c`, "INSERT INTO messages (id, author_id) VALUES (900, 9223372036854775807), (901, 5)");
    const exactly = "SELECT id, CAST(author_id AS TEXT), typeof(author_id), CAST(any AS TEXT), typeof(any), CAST(raw AS TEXT), CAST(num AS TEXT), score, txt FROM messages ORDER BY id";
    const count = async (col: string) => (await here(COUNT.replaceAll("author_id", col)))[0][0];
    const first = await importD1("OLDDB", "DB2", { replace: true, kit: "1.5.0", before: true, kept });
    assert.deepEqual(first.failed, []);
    assert.notDeepEqual(await here(exactly), await old(exactly), "1.5 rounds");
    assert.deepEqual([await count("author_id"), await count("any"), await count("raw"), await count("num"), await count("txt"), await count("id")], [701, 700, 700, 700, 0, 0]);
    // Nothing done yet: nothing lost
    assert.deepEqual((await importD1("OLDDB", "DB2", { onlyChanged: true, kit: "1.5.0", kept })).unchanged, ["DB2"]);
    const rows = await here(exactly);
    for (const o of [{ kit: "1.5.0", why: /older than 1\.6, .* Nothing here was changed\.$/ }, { exact: false, why: /which would be rounded there\. Deploy the app on Firmkit again/ }]) {
      const no = await importD1("OLDDB", "DB2", { ...o, kept });
      assert.match(no.failed[0]?.error, o.why);
      assert.deepEqual(await here(exactly), rows, "refused before anything here was emptied");
    }
    const again = await importD1("OLDDB", "DB2", { onlyChanged: true, kept });
    assert.deepEqual([again.failed, again.imported.length, again.imported[0]?.note], [[], 1, undefined]);
    assert.deepEqual(await here(exactly), await old(exactly));
    assert.deepEqual((await importD1("OLDDB", "DB2", { onlyChanged: true, kept })).unchanged, ["DB2"]);
    // Small numbers only: 1.5's digest is 1.6's
    await only("CREATE TABLE small (id INTEGER PRIMARY KEY, x, b BLOB)", `INSERT INTO small ${upTo(700)} SELECT i, i * 1.5, x'00ff' FROM c`);
    kept.clear();
    assert.equal((await importD1("OLDDB", "DB2", { replace: true, kit: "1.5.0", before: true, kept })).imported.length, 1);
    assert.deepEqual((await importD1("OLDDB", "DB2", { onlyChanged: true, kept })).unchanged, ["DB2"]);
  });

  await test("the README's repair by hand, when the app wrote since its import with kit 1.5: the import stops and keeps it; the values read and set by its queries, also where the key itself was rounded", async () => {
    const kept = new Map<string, Kept>();
    await only("CREATE TABLE messages (id INTEGER PRIMARY KEY, author_id INTEGER)", `INSERT INTO messages ${upTo(50)} SELECT 1234567890123456000 + i * 1001, 1234567890123456789 + i FROM c`, "INSERT INTO messages VALUES (42, 9007199254740993)");
    assert.deepEqual((await importD1("OLDDB", "DB2", { replace: true, kit: "1.5.0", before: true, kept })).failed, []);
    await here("INSERT INTO messages VALUES (77, 7)");
    const no = await importD1("OLDDB", "DB2", { onlyChanged: true, kept });
    assert.match(no.failed[0]?.error, /the app wrote to the object here since its last import/);
    const all = "SELECT CAST(id AS TEXT), CAST(author_id AS TEXT) FROM messages ORDER BY id";
    for (const [id, idHere, author] of await old(READ)) {
      await here(FIX.replaceAll("'1234567890123456789'", `'${author}'`).replace("'42'", `'${idHere}'`));
      await here(`UPDATE messages SET id = CAST('${id}' AS INTEGER) WHERE id = CAST('${idHere}' AS INTEGER)`);
    }
    assert.deepEqual((await here(all)).filter((x) => x[0] !== "77"), await old(all));
    assert.deepEqual(await here("SELECT author_id FROM messages WHERE id = 77"), [[7]], "what the app wrote is still there");
  });

  await test("the README's correction by hand works in a column of any type, and leaves a newer value of the app and one that is already right", async () => {
    // An INTEGER column stores the rounded number as an integer, an untyped or BLOB
    // one as a real, and near 2^63 every column does
    const big = ["1234567890123456789", "-1234567890123456789", "9007199254740993", "9223372036854775807", "-9223372036854775807"];
    const all = "SELECT id, typeof(author_id), CAST(author_id AS TEXT) FROM messages ORDER BY id";
    const fix = (id: number, author: string) => here(FIX.replaceAll("'1234567890123456789'", `'${author}'`).replace("'42'", `'${id}'`));
    for (const type of ["INTEGER", "BIGINT", "NUMERIC", "", "BLOB"]) {
      await only(`CREATE TABLE messages (id INTEGER PRIMARY KEY, author_id ${type})`, ...big.map((v, i) => `INSERT INTO messages VALUES (${i + 1}, ${v})`), "INSERT INTO messages VALUES (42, 1234567890123456789), (43, 1234567890123456789), (44, 1234567890123456789)");
      assert.deepEqual((await importD1("OLDDB", "DB2", { replace: true, kit: "1.5.0", before: true })).failed, [], type);
      const right = await old(all);
      const rounded = await here(all);
      for (let i = 0; i < right.length; i++) assert.notDeepEqual(rounded[i], right[i], `${type} ${right[i]}: rounded by 1.5`);
      // The app wrote since: a small number, and a large one next to the old value
      await here("UPDATE messages SET author_id = 7 WHERE id = 42");
      await here("UPDATE messages SET author_id = CAST('1234567890123456790' AS INTEGER) WHERE id = 43");
      const kept = (await here(all)).filter((x) => x[0] === 42 || x[0] === 43);
      for (const [id, , author] of right) await fix(id, author);
      const want = right.map((x) => kept.find((k) => k[0] === x[0]) ?? x);
      assert.deepEqual(await here(all), want, type);
      for (const [id, , author] of right) await fix(id, author);
      assert.deepEqual(await here(all), want, `${type}: a second time changes nothing`);
    }
  });

  await test("an app that writes while an import runs keeps what it wrote: a large number put in, a row deleted, a table changed; the import says what couldn't be compared; a rounded number alone is still found and removed", async () => {
    await only("CREATE TABLE messages (id INTEGER PRIMARY KEY, author_id INTEGER)", `INSERT INTO messages ${upTo(3000)} SELECT i, 1234567890123456789 + i FROM c`);
    const at = (n: number, f: () => Promise<unknown>) => {
      let k = 0;
      return async (body: any) => (body.phase === "rows" && ++k === n ? f() : null);
    };
    for (const [q, rows] of [
      ["INSERT INTO messages VALUES (900001, 1234567890123999999)", 3001],
      ["DELETE FROM messages WHERE id = 5", 2999],
      ["UPDATE messages SET author_id = 1 WHERE id = 5", 3000]
    ] as const) {
      const kept = new Map<string, Kept>();
      const r = await importD1("OLDDB", "DB2", { replace: true, kept, between: at(3, () => here(q)) });
      assert.deepEqual(r.failed, [], q);
      assert.match(r.imported[0].note!, /^Rows changed while it was copied: the app here wrote to it too, .* in "messages" couldn't be compared\. What the app wrote is kept\./);
      assert.deepEqual(await here("SELECT COUNT(*) FROM messages"), [[rows]], q);
      assert.deepEqual(await here("SELECT CAST(author_id AS TEXT) FROM messages WHERE id = 900001"), rows === 3001 ? [["1234567890123999999"]] : []);
      // Not taken for compared: the next onlyChanged doesn't say unchanged, and keeps it too
      const next = await importD1("OLDDB", "DB2", { onlyChanged: true, kept });
      assert.match(next.failed[0]?.error, /the app wrote to the object here since its last import: replace: true/);
      assert.deepEqual(await here("SELECT COUNT(*) FROM messages"), [[rows]]);
    }
    // A small number: the counts differ, the large ones are as they came
    const small = await importD1("OLDDB", "DB2", { replace: true, between: at(3, () => here("INSERT INTO messages VALUES (900001, 7)")) });
    assert.match(small.imported[0].note!, /^Rows changed while it was copied \(messages: 3001 here, 3000 there/);
    // The cleanup that fails says so
    let bent = false;
    let fails = 0;
    const r = await importD1("OLDDB", "DB2", {
      replace: true,
      local: (body) => {
        if (body.phase === "rows" && !bent) { bent = true; body.rows[0].rows[0][2] = { $i: "1234567890123456788" }; }
        return body;
      },
      between: async (body) => { if (body.phase === "begin" && ++fails === 2) throw new Error("the object restarted (test)"); }
    });
    assert.match(r.failed[0]?.error, /aren't the same here as they came; what came in couldn't be removed \(the object restarted \(test\)\): it may still be there, unfinished\.$/);
  });

  await test("what an app's older runtime can't take is refused before the object here is emptied: large numbers, sqlite_sequence's alone, an own rowid column; a column typed BLOB REAL imports, its large numbers exact", async () => {
    const back = async () => {
      await only("CREATE TABLE keep (id INTEGER PRIMARY KEY)", "INSERT INTO keep VALUES (1), (2)");
      assert.equal((await importD1("OLDDB", "DB2", { replace: true })).imported.length, 1);
    };
    for (const [sql, why] of [
      [["CREATE TABLE m (id INTEGER PRIMARY KEY, n)", `INSERT INTO m ${upTo(3000)} SELECT i, i FROM c`, "UPDATE m SET n = 9007199254740993 WHERE id = 3000"], /the table "m" has whole numbers of 2\^53/],
      [["CREATE TABLE m (id INTEGER PRIMARY KEY AUTOINCREMENT)", "INSERT INTO m VALUES (1), (9007199254740993)", "DELETE FROM m WHERE id > 1"], /the table "m" has whole numbers of 2\^53/],
      [["CREATE TABLE m (rowid INTEGER, x)", "INSERT INTO m (_rowid_, rowid) VALUES (1, 1), (2, NULL)"], /the table "m" has a column called rowid/]
    ] as [string[], RegExp][]) {
      await back();
      await only(...sql);
      const no = await importD1("OLDDB", "DB2", { replace: true, exact: false });
      assert.match(no.failed[0]?.error, why);
      assert.deepEqual(await here("SELECT id FROM keep ORDER BY id"), [[1], [2]], "still here");
    }
    // The same from kit 1.5, the number on its last page: read before anything goes
    await back();
    await only("CREATE TABLE m (id INTEGER PRIMARY KEY, n)", `INSERT INTO m ${upTo(3000)} SELECT i, i FROM c`, "UPDATE m SET n = 9007199254740993 WHERE id = 3000");
    const no = await importD1("OLDDB", "DB2", { replace: true, kit: "1.5.0" });
    assert.match(no.failed[0]?.error, /older than 1\.6/);
    assert.deepEqual(await here("SELECT id FROM keep ORDER BY id"), [[1], [2]]);
    await only("CREATE TABLE m (id INTEGER PRIMARY KEY, a BLOB REAL, b DOUBLE BLOB, c INTEGER)", "INSERT INTO m VALUES (1, 9007199254740993, -9007199254740995, 9007199254740997), (2, 1.5e300, NULL, 1)");
    const odd = await importD1("OLDDB", "DB2", { replace: true });
    assert.deepEqual([odd.failed, odd.imported[0]?.note], [[], undefined]);
    const q = "SELECT id, CAST(a AS TEXT), typeof(a), CAST(b AS TEXT), typeof(b), CAST(c AS TEXT) FROM m ORDER BY id";
    assert.deepEqual(await here(q), await old(q));
  });
} finally {
  await mf.dispose();
  await mfOld.dispose();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
