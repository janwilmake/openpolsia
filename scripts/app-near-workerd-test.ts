// Apps from near the visitor in workerd itself (Miniflare, headless): the
// real AppRegion, NearControl and RegionPush (app-region.ts) with real
// Durable Objects, storage, alarms and RPC, and the copies (app-copies.ts) in
// real KV with workerd's AES-GCM. The company's object is a small one around
// RegionPush. And which app an address is (host-near.ts) with real D1. The
// rules themselves: app-near-test, host-near-test.
// Run: node scripts/check.mjs app-near
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { APP_REGION_SQL, NearControl, RegionPush } from "./src/capabilities/hosting/app-region";
export { AppRegion } from "./src/capabilities/hosting/app-region";
import { AppEdge } from "./src/capabilities/hosting/app-edge";
import { hostLookup } from "./src/capabilities/hosting/host-near";
const code = (id) => ({ compatibilityDate: "x", mainModule: "m.js", modules: { "m.js": { js: "/*" + "é".repeat(300000) + "*/" } }, env: { KEY: "secret of " + id } });
export class CompanyDO extends DurableObject {
  asked = { record: 0, near: 0, code: 0, file: 0 };
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(APP_REGION_SQL);
    this.sql.exec("CREATE TABLE IF NOT EXISTS live (v TEXT)");
    this.near = new RegionPush({
      sql: this.sql, env, companyId: async () => "c1", region: null,
      record: (app, e) => this.record(app, e),
      code: async (app, e, id) => this.appNearCode(app, e, id),
      file: (id, path) => id + path, filesIds: () => [],
      alarmWithin: (ms) => ctx.storage.setAlarm(Date.now() + ms), waitUntil: (p) => ctx.waitUntil(p)
    });
    this.near.retry();
  }
  async record(app, env) {
    const v = [...this.sql.exec("SELECT v FROM live")][0]?.v || "v0";
    const rec = { app, env, found: true, main: false, disabled: false, previewToken: null, tier: "paid", overLimit: false, stamp: "s" + v,
      version: { id: v, filesId: v, hash: v, kind: "worker", database: false, files: ["a.css"], serverModules: [], loaderId: "c1:" + v, copy: "1" } };
    return { ...rec, n: this.near.number(rec) };
  }
  async appEdgeRecord(app, env) { this.asked.record++; return this.record(app, env); }
  async appNearRecord(app, env, known, region) {
    this.asked.near++;
    const rec = await this.record(app, env);
    this.near.has(region, rec, known, true);
    return known === rec.stamp ? { unchanged: true, stamp: rec.stamp, n: rec.n } : rec;
  }
  async appNearCode(app, env, id) { this.asked.code++; return { code: code(id), id: "c1:" + id + "|1" }; }
  async appEdgeFile(id, path) { this.asked.file++; return id + path; }
  async set(v) {
    this.sql.exec("DELETE FROM live");
    this.sql.exec("INSERT INTO live VALUES (?)", v);
    this.near.changed({ app: "shop", env: "production" });
    return this.near.told();
  }
  // Stopped in the same turn as the change: before anything was sent
  async setAndStop(v) {
    this.sql.exec("DELETE FROM live");
    this.sql.exec("INSERT INTO live VALUES (?)", v);
    this.near.start = () => {};
    this.near.changed();
    await this.ctx.storage.sync();
    this.ctx.abort("stopped");
  }
  async seen() { const a = this.asked; this.asked = { record: 0, near: 0, code: 0, file: 0 }; return { ...a, regions: [...this.sql.exec("SELECT region FROM app_region")].map((r) => r.region), owed: [...this.sql.exec("SELECT 1 FROM app_near_owed")].length }; }
  alarm() { this.near.retry(); }
}
export default {
  async fetch(request, env, ctx) {
    const u = new URL(request.url);
    const company = env.COMPANY_DO.get(env.COMPANY_DO.idFromName("c1"));
    if (u.pathname === "/set") return Response.json({ told: await company.set(u.searchParams.get("v")) });
    if (u.pathname === "/stop") return Response.json(await company.setAndStop(u.searchParams.get("v")).then(() => ({}), (e) => ({ stopped: String(e) })));
    if (u.pathname === "/seen") return Response.json(await company.seen());
    if (u.pathname === "/keys") return Response.json((await env.APP_COPIES.list()).keys);
    if (u.pathname === "/forget") return Response.json(await env.APP_REGION.get(env.APP_REGION.idFromName("c1:" + u.searchParams.get("region"))).forget().then(() => ({})));
    if (u.pathname === "/sql") return Response.json(await env.DB.batch((await request.json()).map((q) => env.DB.prepare(q))).then(() => ({})));
    if (u.pathname === "/host") {
      // A new isolate, with D1 far away
      const began = Date.now(), host = u.searchParams.get("name"), waitUntil = (p) => ctx.waitUntil(p);
      const { resolve, near } = hostLookup(new Request("https://" + host), env, host, waitUntil);
      const t = await new AppEdge().target(host, async () => (await scheduler.wait(400), resolve()), { waitUntil, near });
      return Response.json({ ms: Date.now() - began, ...(t instanceof Response ? { status: t.status } : t) });
    }
    const near = new NearControl(env, "c1", company, (p) => ctx.waitUntil(p), u.searchParams.get("region") || "weur", u.searchParams.get("env") || "production");
    if (u.pathname === "/file") return Response.json(await near.appEdgeFile(u.searchParams.get("of"), u.searchParams.get("path")));
    if (u.pathname === "/dropfiles") return Response.json(await Promise.all((await env.APP_COPIES.list({ prefix: "f/" })).keys.map((k) => env.APP_COPIES.delete(k.name))));
    const rec = await near.record("shop", "production");
    const c = await near.code("shop", "production", rec.version);
    return Response.json({ v: rec.version.id, key: c.env.KEY, size: c.modules["m.js"].js.length, file: await near.appEdgeFile(rec.version.filesId, "a.css") });
  }
};`;

const worker = (await build({ stdin: { contents: SOURCE, resolveDir: process.cwd(), loader: "js" }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }, logLevel: "error" })).outputFiles[0].text;
const ns = (exportName: string) => ({ type: "durable-object", worker: "w", exportName });
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { COMPANY_DO: ns("CompanyDO"), APP_REGION: ns("AppRegion"), APP_COPIES: { type: "kv", id: "copies" }, DB: { type: "d1", id: "db" }, APP_NEAR: { type: "text", value: "c1" }, BETTER_AUTH_SECRET: { type: "text", value: "test-secret" } },
        exports: { CompanyDO: { type: "durable-object", storage: "sqlite" }, AppRegion: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
const call = async (path: string) => (await (await mf.dispatchFetch("http://x" + path)).json()) as any;
const until = async (what: string, f: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("never: " + what);
};

let failed = false;
try {
  await call("/set?v=v1");
  const regions = ["weur", "enam"];
  for (const r of regions) assert.equal((await call("/visit?region=" + r)).v, "v1");
  await until("both registered", async () => (await call("/seen")).regions.length === 2);
  for (const r of regions) assert.deepEqual(await call("/visit?region=" + r), { v: "v1", key: "secret of v1", size: 300_004, file: "v1a.css" });
  assert.deepEqual(await call("/seen"), { record: 0, near: 0, code: 0, file: 0, regions: regions.sort(), owed: 0 });
  console.log("ok   the record from the region's object, 600 KB of code and a file from KV, nothing from the company's object");

  const began = Date.now();
  assert.deepEqual(await call("/set?v=v2"), { told: null });
  assert.ok(Date.now() - began < 2_000);
  await call("/seen");
  for (const r of regions) assert.equal((await call("/visit?region=" + r)).key, "secret of v2");
  assert.equal((await call("/seen")).record, 0);
  const keys = (await call("/keys")) as { name: string; expiration: number }[];
  assert.equal(keys.filter((k) => k.name.startsWith("c/c1/shop/production/")).length, 1, "the code before it is gone");
  assert.ok(keys.every((k) => k.expiration > Date.now() / 1000 + 6 * 86_400));
  console.log("ok   a change is confirmed by every region before the tool answers");

  assert.match((await call("/stop?v=v3")).stopped, /stopped/);
  await until("pushed after the restart", async () => (await call("/seen")).owed === 0);
  for (const r of regions) assert.equal((await call("/visit?region=" + r)).v, "v3");
  assert.equal((await call("/seen")).record, 0, "the regions were told");
  console.log("ok   the company's object stops right after a change: the push is still made");

  await call("/forget?region=weur");
  assert.equal((await call("/visit?region=weur")).v, "v3");
  assert.equal((await call("/seen")).record, 1);
  console.log("ok   a region that forgot asks first");

  // A live app's file in the data centre's cache: without its copy in KV the
  // company's object isn't asked; a preview's always is, as before
  const file = (of: string, path: string, env = "production") => call(`/file?of=${of}&path=${path}&env=${env}`);
  const objectAsked = async () => (await call("/seen")).file;
  await file("f1", "a.css", "preview");
  await call("/dropfiles");
  await objectAsked();
  assert.equal(await file("f1", "a.css"), "f1a.css");
  assert.equal(await objectAsked(), 1, "a preview left nothing in the cache");
  await until("in the cache", async () => {
    await call("/dropfiles");
    await objectAsked();
    assert.equal(await file("f1", "a.css"), "f1a.css");
    return (await objectAsked()) === 0;
  });
  await call("/dropfiles");
  assert.equal(await file("f1", "a.css", "preview"), "f1a.css");
  assert.equal(await objectAsked(), 1, "a preview doesn't read it");
  assert.deepEqual([await file("f2", "a.css"), await file("f1", "b.css")], ["f2a.css", "f1b.css"]);
  assert.equal(await objectAsked(), 2, "another version or path is another file");
  console.log("ok   a live app's file comes from the data centre's cache, a preview's never");

  const sql = async (...q: string[]) => (await mf.dispatchFetch("http://x/sql", { method: "POST", body: JSON.stringify(q) })).json();
  await sql(
    "CREATE TABLE company (id TEXT, slug TEXT, region TEXT, brand TEXT)",
    "CREATE TABLE agent_trial (company_id TEXT, expires_at TEXT, claimed_at TEXT, ended_at TEXT)",
    "CREATE TABLE custom_domain (hostname TEXT, company_id TEXT, app_name TEXT, env TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, created_at TEXT, updated_at TEXT, is_primary INTEGER, added_by TEXT)",
    "CREATE TABLE domain_alias (hostname TEXT, primary_hostname TEXT, verified_at TEXT, cf_id TEXT, status TEXT, ssl_status TEXT, company_id TEXT)",
    "CREATE TABLE domain_catchall (zone TEXT, company_id TEXT, app_name TEXT, env TEXT, state TEXT)",
    "INSERT INTO company VALUES ('c1', 'acme', NULL, NULL)",
    `INSERT INTO custom_domain VALUES ('api.example', 'c1', 'api', 'production', 'x', 'cf', 'active', 'active', 'x', '${new Date(Date.now() - 3_600_000).toISOString()}', 1, NULL)`
  );
  const host = (name: string) => call("/host?name=" + name);
  for (const name of ["shop--acme.openpolsia.app", "api.example"]) {
    const far = await host(name);
    assert.ok(far.ms >= 400 && far.companyId === "c1", JSON.stringify(far));
    let near: any;
    await until("known near the visitor", async () => (near = await host(name)).ms < 300);
    assert.deepEqual({ ...near, ms: 0 }, { ...far, ms: 0 });
  }
  await sql("DELETE FROM custom_domain");
  await until("gone", async () => (await host("api.example")).status === 404);
  console.log("ok   an address is known near the visitor before D1 answers, and gone once it is removed");
} catch (e) {
  failed = true;
  console.log("FAIL " + String((e as Error)?.stack || e).split("\n").slice(0, 12).join("\n  "));
} finally {
  await mf.dispose();
}
process.exit(failed ? 1 : 0);
