// KV namespaces and D1 databases run without the app's code (app-stores.ts),
// in workerd itself: AppHost and AppObjects as they are, the Worker Loader,
// facets and their SQLite. An object with data from the app's own sandbox
// opens unchanged, a deploy doesn't restart it, the data is there on another
// runtime and back in the app's sandbox, and a queue still runs the app's code.
//
// Run: npm run check:app-stores (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { RUNTIME_VERSION } from "../src/capabilities/hosting/app-runtime";
import { MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP, D1_CLASS, KV_CLASS } from "../src/capabilities/hosting/runtime-api";
import { STORE_RUNTIME } from "../src/capabilities/hosting/app-stores";
import { RUNTIMES, runtimeOrder } from "../src/capabilities/hosting/runtimes/index";

/** The app, as version VERSION */
const APP = `import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  which() { this.n = (this.n || 0) + 1; return "VERSION " + this.n; }
}
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const say = u.searchParams.get("say");
    if (say) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT, pic BLOB)").run();
      await env.DB.prepare("INSERT INTO notes (body, pic) VALUES (?, ?)").bind(say, new Uint8Array([1, 2, 255])).run();
      await env.STORE.put(say, "value of " + say, { metadata: { by: "VERSION" } });
      await env.STORE.put("big " + say, "x".repeat(3000000));
    }
    if (u.searchParams.get("send")) await env.JOBS.send(u.searchParams.get("send"));
    const db = env.DB;
    return Response.json({
      version: "VERSION",
      notes: (await db.prepare("SELECT id, body, hex(pic) AS pic FROM notes ORDER BY id").raw()).map((r) => r.join(" ")),
      // Counts since the database's object started
      changes: await db.prepare("SELECT total_changes() AS n").first("n"),
      keys: await Promise.all((await env.STORE.list()).keys.map(async (k) => k.name + (k.metadata ? "=" + (await env.STORE.get(k.name)) + " by " + k.metadata.by : ":" + (await env.STORE.get(k.name)).length))),
      handled: await env.STORE.get("handled"),
      room: await env.OBJECTS.Room.get("r1").which()
    });
  },
  async queue(batch, env) {
    for (const m of batch.messages) await env.STORE.put("handled", m.body + " by VERSION");
  }
};`;

const SOURCE = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { AppHost, AppObjects, hostStub } from "./src/capabilities/hosting/app-host";
import { objectRequest } from "./src/capabilities/hosting/app-move-steps";
import { sandboxBindings, withBindings } from "./src/capabilities/hosting/app-serve";
import { D1_CLASS, KV_CLASS, QUEUE_CLASS, WRAPPER_MODULE, TIMING_HEADER } from "./src/capabilities/hosting/app-runtime";
import { RUNTIMES } from "./src/capabilities/hosting/runtimes/index";
import { STORE_RUNTIME } from "./src/capabilities/hosting/app-stores";
export { AppHost, AppObjects };
export class AppGateway extends WorkerEntrypoint { fetch() { return new Response("no", { status: 403 }); } }

const classes = [D1_CLASS, KV_CLASS, QUEUE_CLASS, "Room"];
/** runtime "other": the current build under another id, as a next runtime
 *  next to the one before */
const REG = RUNTIMES.builds;
REG.other = REG[RUNTIMES.current];
/** runtime "r44-own": r44 as it is, its stores not on STORE_RUNTIME's (the
 *  platform rolled back) */
for (const r of Object.keys(STORE_RUNTIME)) REG[r + "-own"] = REG[r];
/** runtime "next": one whose import answers otherwise, for the stores of r44
 *  after a release (?stores=next) */
REG.next = { ...REG.other, wrapperSource: (o) => REG.other.wrapperSource(o).replaceAll("Unknown import phase.", "Not in the next runtime.") };
/** runtime "app": one the platform doesn't know, so every object runs in the
 *  app's own sandbox, as before app-stores.ts */
const buildOf = (runtime) => RUNTIMES.builds[runtime] || RUNTIMES.builds[RUNTIMES.current];
function codeOf(version) {
  const [v, runtime] = version.split("@");
  const wrapper = buildOf(runtime).wrapperSource({ soft: 9e9, hard: 1e10, classes, appClass: false, entry: "index.js", kv: ["STORE"], d1: ["DB"], queues: { producers: { JOBS: { queue: "jobs" } }, consumers: { jobs: { batchSize: 1, timeout: 0, retries: 2 } } } });
  return { compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules: { [WRAPPER_MODULE]: { js: wrapper }, "index.js": { js: APP_SOURCE.replaceAll("VERSION", v) } }, env: { SECRET: "s" } };
}
function specOf(version) {
  const [v, runtime] = version.split("@");
  return { companyId: "c1", app: "shop", key: "shop", env: "production", incarnation: "2026-01-01T00:00:00.000Z", versionId: version, loaderId: ["c1", "shop", "production", v, "paid", runtime, "k1"].join(":"), tier: "paid", classes, mode: "" };
}
export class CompanyDO extends DurableObject {
  asked = [];
  live(version) { this.version = version; const a = this.asked; this.asked = []; return a; }
  appHostCode(app, env, version) { this.asked.push("code " + version); return codeOf(version); }
  appHostSpec(app, env, cls, name) { return { spec: { ...specOf(this.version), cls, name } }; }
  appObjectRegister(app, env, cls, name) { this.asked.push("new " + cls + " " + name); return { ok: true }; }
  appObjectSize() {}
  appObjectLease() { return { ok: true, ms: 5000, free: 100 }; }
  appEdgeReport() { return { overLimit: false }; }
}
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    const version = u.searchParams.get("version");
    if (u.searchParams.get("stores")) STORE_RUNTIME.r44 = u.searchParams.get("stores");
    const company = env.COMPANY_DO.get(env.COMPANY_DO.idFromName("c1"));
    await company.live(version);
    const spec = specOf(version);
    const move = u.searchParams.get("move");
    if (move) {
      // An operation of a company move (app-move-steps.ts), as the company DO asks it
      const { cls, name, op, body, own } = JSON.parse(move);
      let codes = 0;
      const port = {
        companyId: async () => "c1",
        specFor: async () => ({ ...spec, cls, name }),
        codeFor: async () => (codes++, codeOf(version)),
        host: () => hostStub(env, spec, cls, name),
        apps: { registerObject: async () => ({ ok: true }), noteObjectSize() {} },
        sql: { exec: () => [] }
      };
      const out = await objectRequest(port, { name: "shop", created_at: spec.incarnation }, { id: version }, { env: "production", cls, name }, op, body, own || {});
      return Response.json({ codes, ...(typeof out === "string" ? JSON.parse(out) : { failed: out.error }) });
    }
    const worker = env.LOADER.get(spec.loaderId, () => withBindings(codeOf(version), sandboxBindings(ctx.exports, false, { companyId: "c1", app: "shop", env: "production", tier: "paid" }, spec)));
    const res = await worker.getEntrypoint().fetch(new Request(u, { headers: { [TIMING_HEADER]: "1" } }));
    const text = await res.text();
    let out;
    try { out = JSON.parse(text); } catch { out = { error: text + " " + decodeURIComponent(res.headers.get("x-openpolsia-exception") || "") }; }
    // The first call is to the database
    return Response.json({ ...out, started: (res.headers.get(TIMING_HEADER) || "").split(",")[10] === "1", asked: await company.live(version) });
  }
};`;

const worker = (await build({ stdin: { contents: SOURCE, resolveDir: process.cwd(), loader: "js" }, define: { APP_SOURCE: JSON.stringify(APP) }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }, logLevel: "error" })).outputFiles[0].text;
const ns = (exportName: string) => ({ type: "durable-object", worker: "w", exportName });
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { COMPANY_DO: ns("CompanyDO"), APP_HOST: ns("AppHost"), LOADER: { type: "worker-loader" } },
        exports: { CompanyDO: { type: "durable-object", storage: "sqlite" }, AppHost: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
/** A move's operation on an object of the app */
const move = async (version: string, cls: string, name: string, op: string, body: unknown = {}, own: unknown = null, stores = "") => (await (await mf.dispatchFetch("http://x/?" + new URLSearchParams({ version, stores, move: JSON.stringify({ cls, name, op, body, own }) }))).json()) as any;
/** A visit on a version ("v1@r44": its content and runtime), maybe writing */
const visit = async (version: string, o: { say?: string; send?: string } = {}) => {
  const out = (await (await mf.dispatchFetch("http://x/?" + new URLSearchParams({ version, ...o }))).json()) as any;
  if (out.error) throw new Error(out.error);
  return out;
};

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 14).join("\n  "));
  }
}

const NOW = "@" + RUNTIME_VERSION;
const note = (id: number, say: string) => `${id} ${say} 0102FF`;
const kv = (say: string, by: string) => [`big ${say}:3000000`, `${say}=value of ${say} by ${by}`];
const codes = (out: any) => out.asked.filter((a: string) => a.startsWith("code"));

try {
  let before: any;
  await test("before: in the app's own sandbox each object fetches the app's code, and a deploy restarts the database", async () => {
    const one = await visit("v1@app", { say: "one" });
    assert.deepEqual([one.notes, one.keys, one.room], [[note(1, "one")], kv("one", "v1"), "v1 1"]);
    assert.deepEqual(one.asked, ["new __D1 DB", "code v1@app", "new __KV STORE", "code v1@app", "new Room r1", "code v1@app"]);
    assert.ok(one.started && one.changes > 0);
    before = await visit("v2@app");
    assert.deepEqual([before.started, before.changes, before.room], [true, 0, "v2 1"]);
  });

  await test("an object with data from the app's sandbox opens unchanged in its own: the same object, no code asked, writes go on", async () => {
    const same = await visit("v2" + NOW);
    assert.deepEqual([same.notes, same.keys], [before.notes, before.keys]);
    assert.deepEqual(same.asked, ["code v2" + NOW], "only for Room; no object is new");
    assert.equal(same.started, true, "once, to change over");
    const more = await visit("v2" + NOW, { say: "two" });
    assert.deepEqual([more.started, more.notes], [false, [note(1, "one"), note(2, "two")]], "ids go on");
    assert.deepEqual(more.keys, [...kv("one", "v1"), ...kv("two", "v2")].sort());
  });

  await test("a deploy doesn't restart the database and asks no code for it; the app's own class runs the new code", async () => {
    const { changes } = await visit("v2" + NOW);
    assert.ok(changes > 0);
    const next = await visit("v3" + NOW);
    assert.deepEqual([next.version, next.started, next.changes], ["v3", false, changes]);
    assert.equal(next.room, "v3 1");
    assert.deepEqual(next.asked, ["code v3" + NOW]);
    const back = await visit("v2" + NOW);
    assert.deepEqual([back.version, back.started, back.changes, back.room], ["v2", false, changes, "v2 1"], "nor does a rollback");
  });

  await test("an object whose AppHost was evicted while its code still runs: the same instance goes on, and a deploy's first call gets the new code", async () => {
    const evict = () => (mf as any).unsafeEvictDurableObject("w", "AppHost", { name: "c1:shop:production:Room:r1" });
    const n = Number((await visit("v2" + NOW)).room.split(" ")[1]);
    await evict();
    assert.equal((await visit("v2" + NOW)).room, "v2 " + (n + 1), "the facet outlived it");
    await evict();
    assert.equal((await visit("v3" + NOW)).room, "v3 1");
  });

  await test("a queue runs the app's code: the handler of the version that is live", async () => {
    const handled = async (version: string, want: string) => {
      for (let i = 0; i < 100; i++) {
        if ((await visit(version)).handled === want) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal((await visit(version)).handled, want);
    };
    const sent = await visit("v3" + NOW, { send: "m1" });
    assert.ok(sent.asked.includes("new __Queue jobs"));
    await handled("v3" + NOW, "m1 by v3");
    await visit("v4" + NOW, { send: "m2" });
    await handled("v4" + NOW, "m2 by v4");
  });

  await test("a store runs as another runtime's only when that has the same classes: nothing differs but a move's operations and how a size is summed", async () => {
    for (const [from, to] of Object.entries(STORE_RUNTIME)) {
      const [a, b] = [from, to].map((r) => {
        const js = RUNTIMES.builds[r].wrapperSource({ soft: 1, hard: 2, classes: [KV_CLASS, D1_CLASS], appClass: true, entry: "index.js" });
        const at = js.indexOf("const __MOVE_ROWS");
        const end = js.indexOf('throw new Error("Unknown operation.")', at);
        assert.ok(at > 0 && end > at, r);
        // (nor how a table's size is summed: the same number, do-import-workerd-test)
        const rest = js.slice(0, at) + js.slice(end);
        const from = rest.search(/(\/\*\* The columns with numbers that lead an index[\s\S]*?)?function __dataBytes\(/), to = rest.indexOf("function __count(");
        assert.ok(from > 0 && to > from, r);
        return rest.slice(0, from) + rest.slice(to);
      });
      assert.ok(a === b, `${from} and ${to} differ outside a move's operations: take ${from} out of STORE_RUNTIME`);
    }
  });

  await test("a move reads a store where the app's requests run: not restarted, no code asked, on the runtime whose copy minds large rows", async () => {
    await visit("v4@r44");
    const { changes, notes } = await visit("v4@r44");
    const first = await move("v4@r44", D1_CLASS, "DB", MOVE_EXPORT_OP);
    assert.deepEqual([first.failed, first.codes, first.schema.tables.map((t: any) => t.name)], [undefined, 0, ["notes"]]);
    const page = await move("v4@r44", D1_CLASS, "DB", MOVE_EXPORT_OP, { cursor: first.cursor });
    assert.equal(page.rows[0].rows.length, notes.length);
    assert.equal((await move("v4@r44", KV_CLASS, "STORE", MOVE_COUNTS_OP)).tables.kv.rows > 0, true);
    const after = await visit("v4@r44");
    assert.deepEqual([after.started, after.changes], [false, changes], "the same instance");
    const room = await move("v4@r44", "Room", "r1", MOVE_COUNTS_OP);
    assert.deepEqual([room.failed, room.codes], [undefined, 1], "the app's own class: with its code");
  });

  await test("a move's import into a store runs the runtime its export does: whole numbers over 2^53 go in as they are, and the app finds them there", async () => {
    const put = (body: unknown) => move("v4@r44", D1_CLASS, "DB2", MOVE_IMPORT_OP, body, { import: true });
    for (const body of [
      { phase: "begin" },
      { phase: "tables", tables: [{ name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)" }] },
      { phase: "rows", rows: [{ table: "t", cols: ["id", "n"], rowid: true, rows: [[{ $i: "9007199254740993" }, { $i: "9007199254740993" }, { $i: "-9007199254740995" }], [5, 5, 7]] }] },
      { phase: "finish", others: [], seq: [] }
    ]) assert.equal((await put(body)).failed, undefined, JSON.stringify(body));
    const { cursor } = await move("v4@r44", D1_CLASS, "DB2", MOVE_EXPORT_OP);
    const page = await move("v4@r44", D1_CLASS, "DB2", MOVE_EXPORT_OP, { cursor });
    assert.deepEqual(page.rows[0].rows, [[5, 5, 7], [{ $i: "9007199254740993" }, { $i: "9007199254740993" }, { $i: "-9007199254740995" }]]);
    // The app's own class right after: in a sandbox that has it
    const room = await move("v4@r44", "Room", "r2", MOVE_IMPORT_OP, { phase: "begin" }, { import: true });
    assert.deepEqual([room.failed, room.ok], [undefined, true]);
  });

  await test("a KV store's counts are r45's own, whichever of the two each side runs: keys that expire, that don't, both, and numbers of 2^53 and more", async () => {
    // "r45-own": r45 itself; r45 as it is: STORE_RUNTIME's
    const [old, now] = ["v4@r45-own", "v4@r45"];
    const big = ["9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740993", "9223372036854775807", "-9223372036854775808"].map((n) => ({ $i: n }));
    const sets: Record<string, unknown[]> = { set: [1799999999, 0, -1, 1800000000], none: [null, null, null], mixed: [null, 1799999999, null, 5, ...big], large: big };
    for (const [name, expirations] of Object.entries(sets)) {
      const rows = expirations.map((e, i) => [`${name} ${i}`, i % 2 ? (i === 1 ? "x".repeat(6000) : "é".repeat(i * 10)) : null, i % 3 ? '{"a":1}' : null, e, i % 2 ? 0 : 2]);
      const put = (v: string, body: unknown) => move(v, KV_CLASS, "EXP_" + name, MOVE_IMPORT_OP, body, { import: true });
      const others = [{ type: "index", name: "kv_expiration", sql: "CREATE INDEX kv_expiration ON kv (expiration) WHERE expiration IS NOT NULL" }];
      const seen: Record<string, any> = {};
      for (const [side, v] of Object.entries({ old, now })) {
        assert.equal((await put(v, { phase: "begin" })).failed, undefined);
        assert.equal((await put(v, { phase: "tables", tables: [{ name: "kv", sql: "CREATE TABLE kv (key TEXT PRIMARY KEY, value BLOB, metadata TEXT, expiration INTEGER, chunks INTEGER NOT NULL DEFAULT 0)" }] })).failed, undefined);
        const page = await put(v, { phase: "rows", rows: [{ table: "kv", cols: ["key", "value", "metadata", "expiration", "chunks"], rowid: false, rows }] });
        assert.equal(page.failed, undefined);
        const fin = await put(v, { phase: "finish", others, seq: [] });
        assert.equal(fin.failed, undefined);
        seen[side + " finish"] = fin.tables;
        for (const [other, w] of Object.entries({ old, now })) seen[`${side} finish, ${other} counts`] = (await move(w, KV_CLASS, "EXP_" + name, MOVE_COUNTS_OP)).tables;
      }
      const first = seen["old finish"];
      assert.deepEqual([first.kv.rows, first.kv.ints > 0], [rows.length, name === "mixed" || name === "large"], name);
      for (const [k, t] of Object.entries(seen)) assert.deepEqual(t, first, `${name}: ${k}`);
    }
  });

  await test("a store's import runs the runtime of this release, also when the sandbox of the release before is still in memory", async () => {
    const says = async (stores: string) => (await move("v4@r44", D1_CLASS, "DB3", MOVE_IMPORT_OP, { phase: "none" }, { import: true }, stores)).failed;
    assert.match(await says(STORE_RUNTIME.r44), /Unknown import phase/);
    assert.match(await says("next"), /Not in the next runtime/);
    assert.match(await says(STORE_RUNTIME.r44), /Unknown import phase/);
  });

  await test("on every other runtime with these classes, on the current again and back in the app's own sandbox: the data is there and can be written", async () => {
    // (one whose stores run as the current runtime's: by itself too, "-own",
    // as after a rollback of the platform)
    const others = [...runtimeOrder(Object.keys(RUNTIMES.builds)).filter((r) => r !== RUNTIME_VERSION).map((r) => (STORE_RUNTIME[r] ? r + "-own" : r)), "other"];
    assert.ok(others.includes("r44-own"));
    const said = ["one", "two"];
    for (const at of [...others.map((r) => "@" + r), NOW, "@app", NOW]) {
      const say = "on" + said.length;
      said.push(say);
      const r = await visit("v5" + at, { say });
      assert.equal(r.started, true, at);
      assert.deepEqual(r.notes, said.map((x, i) => note(i + 1, x)), at);
      assert.equal(r.keys.filter((k: string) => k.startsWith("big ")).length, said.length, at);
      assert.equal(r.handled, "m2 by v4");
      assert.ok(codes(r).length === 3 ? at === "@app" : at !== "@app" && codes(r).length <= 1, at + " " + r.asked);
    }
  });
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
