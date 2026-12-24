// The D1 read-only switch (db-read-only.ts) in workerd itself (Miniflare):
// real D1 statements through regionEnv's env.DB with DB_READ_ONLY = "1" as
// a binding: reads, a batch of real statements and exec as before; writes
// (run, a batch with one in, exec) refused with the message and the table
// unchanged; a Durable Object's env (regionEnv in its constructor) the
// same, its refusal through RPC still known as the switch's; off again
// without the binding.
//
// Run: node scripts/check.mjs db-read-only (also in company-region)
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const ROOT = process.env.OP_ROOT || process.cwd();

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { regionEnv } from "./src/platform/region-files";
import { isReadOnlyError } from "./src/platform/db-read-only";

const said = async (p) => { try { await p; return "ok"; } catch (e) { return String(e?.message || e); } };

export class Obj extends DurableObject {
  constructor(ctx, env) {
    env = regionEnv(env);
    super(ctx, env);
    this.e = env;
  }
  async write() { await this.e.DB.prepare("INSERT INTO t (x) VALUES (?)").bind("from the object").run(); return "written"; }
  async readIt() { return (await this.e.DB.prepare("SELECT count(*) AS n FROM t").first()).n; }
}

export default {
  async fetch(request, raw) {
    const u = new URL(request.url);
    const env = regionEnv(raw);
    const out = {};
    try {
      if (u.pathname === "/setup") {
        await raw.DB.prepare("CREATE TABLE IF NOT EXISTS t (x TEXT)").run();
        await raw.DB.prepare("DELETE FROM t").run();
        await raw.DB.prepare("INSERT INTO t (x) VALUES ('a')").run();
        return Response.json({ ok: true });
      }
      const db = env.DB;
      out.wrapped = db !== raw.DB;
      out.first = await db.prepare("SELECT x FROM t WHERE x = ?").bind("a").first("x");
      out.all = (await db.prepare("SELECT x FROM t").all()).results;
      out.raw = await db.prepare("SELECT x FROM t").raw();
      out.batch = (await db.batch([db.prepare("SELECT count(*) AS n FROM t"), db.prepare("SELECT 2 AS two")])).map((r) => r.results[0]);
      out.execRead = await said(db.exec("SELECT 1"));
      out.run = await said(db.prepare("INSERT INTO t (x) VALUES (?)").bind("b").run());
      out.update = await said(db.prepare("UPDATE t SET x = 'z'").run());
      out.returning = await said(db.prepare("DELETE FROM t RETURNING x").first());
      out.batchWrite = await said(db.batch([db.prepare("SELECT 1"), db.prepare("INSERT INTO t (x) VALUES ('c')")]));
      out.execWrite = await said(db.exec("INSERT INTO t (x) VALUES ('d')"));
      out.session = typeof db.withSession === "function" ? await said(db.withSession().prepare("INSERT INTO t (x) VALUES ('e')").run()) : "no withSession";
      const o = raw.OBJ.get(raw.OBJ.idFromName("one"));
      out.objectRead = await o.readIt();
      try { out.object = await o.write(); } catch (e) { out.object = String(e?.message || e); out.objectKnown = isReadOnlyError(e); }
      out.rows = (await raw.DB.prepare("SELECT x FROM t ORDER BY x").all()).results.map((r) => r.x);
    } catch (err) {
      out.error = String(err?.stack || err?.message || err);
    }
    return Response.json(out);
  }
};`;

const worker = (await build({ stdin: { contents: SOURCE, resolveDir: ROOT, loader: "js" }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }, logLevel: "error" })).outputFiles[0].text;
const mf = (readOnly: boolean) =>
  new Miniflare({
    workers: [
      {
        config: {
          name: "w",
          compatibilityDate: "2026-11-01",
          compatibilityFlags: ["nodejs_compat"],
          manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
          env: { DB: { type: "d1", id: "db" }, OBJ: { type: "durable-object", worker: "w", exportName: "Obj" }, ...(readOnly ? { DB_READ_ONLY: { type: "text", value: "1" } } : {}) },
          exports: { Obj: { type: "durable-object", storage: "sqlite" } }
        }
      }
    ]
  } as any);

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}
const REFUSED = "D1 DB read-only: The platform is being moved to the EU for a few minutes: try again shortly.";

const on = mf(true);
try {
  const get = async (path: string) => (await (await on.dispatchFetch("http://x" + path)).json()) as any;
  assert.deepEqual(await get("/setup"), { ok: true });
  const out = await get("/");

  await test("DB_READ_ONLY = \"1\": real D1 reads as before (first, all, raw, a batch of real statements, exec of a read)", async () => {
    assert.equal(out.error, undefined);
    assert.equal(out.wrapped, true);
    assert.equal(out.first, "a");
    assert.deepEqual(out.all, [{ x: "a" }]);
    assert.deepEqual(out.raw, [["a"]]);
    assert.deepEqual(out.batch, [{ n: 1 }, { two: 2 }]);
    assert.equal(out.execRead, "ok");
  });

  await test("every write refused with the message, and the table unchanged: run, RETURNING, a batch with one write, exec, a session's", async () => {
    for (const k of ["run", "update", "returning", "batchWrite", "execWrite"]) assert.equal(out[k], REFUSED, k);
    assert.ok(out.session === REFUSED || out.session === "no withSession", out.session);
    assert.deepEqual(out.rows, ["a"]);
  });

  await test("a Durable Object's env (regionEnv in its constructor): reads, its write refused, the error through RPC still the switch's", async () => {
    assert.equal(out.objectRead, 1);
    assert.match(out.object, /being moved to the EU for a few minutes: try again shortly\./);
    assert.equal(out.objectKnown, true);
  });
} finally {
  await on.dispose();
}

const off = mf(false);
try {
  const get = async (path: string) => (await (await off.dispatchFetch("http://x" + path)).json()) as any;
  assert.deepEqual(await get("/setup"), { ok: true });
  const out = await get("/");
  await test("without DB_READ_ONLY: env.DB is D1 as it is, writes go through", async () => {
    assert.equal(out.error, undefined);
    assert.equal(out.wrapped, false);
    assert.equal(out.run, "ok");
    assert.equal(out.object, "written");
  });
} finally {
  await off.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
