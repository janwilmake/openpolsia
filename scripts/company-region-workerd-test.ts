// Companies in the EU in workerd itself (Miniflare): companyDo's stand-in
// stub on real Durable Object stubs (fetch, RPC, awaited), the region list
// and a company's row read from a real D1 with migration 0188, env.FILES
// routed between two real R2 buckets, and an app's object (hostStub) in its
// company's region. workerd has no jurisdiction() ("not implemented"), so
// the EU side is a second namespace behind a stand-in jurisdiction("eu"):
// an EU id is got from it whichever view asks, as Cloudflare's does.
//
// Run: node scripts/check.mjs company-region
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const ROOT = process.env.OP_ROOT || process.cwd();
const MIGRATION = readFileSync(join(ROOT, "migrations/0188_company_region.sql"), "utf8");

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { companyDo, resetCompanyRegions } from "./src/platform/company-region";
import { regionEnv } from "./src/platform/region-files";
import { hostStub } from "./src/capabilities/hosting/app-host";

class Place extends DurableObject {
  where() { return this.constructor.name.endsWith("Eu") ? "eu" : "default"; }
  async who(x) { return { where: this.where(), x }; }
  // What CompanyDO's region check reads when nothing is stored (a stray)
  async idName() { return this.ctx.id.name ?? null; }
  async fetch(request) { return new Response(this.where() + " " + new URL(request.url).pathname); }
}
export class Company extends Place {}
export class CompanyEu extends Place {}
export class Host extends Place {}
export class HostEu extends Place {}

/** One namespace and its EU side: jurisdiction("eu") and ids made there */
function regional(plain, eu) {
  const euIds = new WeakSet();
  const euView = { idFromName: (n) => { const id = eu.idFromName(n); euIds.add(id); return id; }, get: (id, o) => eu.get(id, o), jurisdiction: () => euView };
  return { idFromName: (n) => plain.idFromName(n), get: (id, o) => (euIds.has(id) ? eu.get(id, o) : plain.get(id, o)), jurisdiction: (j) => { if (j !== "eu") throw new Error(j); return euView; } };
}

export default {
  async fetch(request, raw) {
    const u = new URL(request.url);
    const env = regionEnv({ ...raw, COMPANY_DO: regional(raw.COMPANY_DO, raw.COMPANY_DO_EU), APP_HOST: regional(raw.APP_HOST, raw.APP_HOST_EU) });
    const out = {};
    try {
      if (u.pathname === "/setup") {
        await raw.DB.batch([raw.DB.prepare('CREATE TABLE "company" (id TEXT PRIMARY KEY, name TEXT)'), raw.DB.prepare("CREATE TABLE company_trash (company_id TEXT PRIMARY KEY, company TEXT NOT NULL)")]);
        await raw.DB.batch(MIGRATION.replace(/--.*$/gm, "").split(";").map((s) => s.trim()).filter(Boolean).map((s) => raw.DB.prepare(s)));
        await raw.DB.batch([raw.DB.prepare("INSERT INTO company (id, name, region) VALUES ('e', 'E', 'eu'), ('d', 'D', NULL)"), raw.DB.prepare("INSERT INTO company_trash (company_id, company) VALUES ('t', json_object('id', 't', 'region', 'eu'))")]);
        return Response.json({ ok: true });
      }
      if (u.pathname === "/reset") { resetCompanyRegions(); return Response.json({ ok: true }); }
      if (u.pathname === "/move") { await raw.DB.prepare("UPDATE company SET region_moving_at = 'now' WHERE id = 'd'").run(); resetCompanyRegions(); return Response.json({ ok: true }); }
      const e = companyDo(env, "e"), d = companyDo(env, "d"), t = companyDo(env, "t");
      out.then = typeof e.then;
      out.awaited = (await e) === e;
      out.e = await e.who(1);
      out.eFetch = await (await e.fetch("https://do/init")).text();
      out.d = await d.who("y");
      out.names = [await e.idName(), await d.idName(), await raw.COMPANY_DO.get(raw.COMPANY_DO.idFromName("plain")).idName()];
      out.t = await t.who(null);
      // Two calls on one stand-in, at once
      out.both = (await Promise.all([e.who(2), e.who(3)])).map((r) => r.where + r.x);
      await env.FILES.put("e/files/a.txt", "for the EU");
      await env.FILES.put("d/files/b.txt", "default");
      await env.FILES.put("mcp-staging/e/up1", "staged");
      out.euKeys = (await raw.FILES_EU.list()).objects.map((o) => o.key);
      out.defaultKeys = (await raw.FILES.list()).objects.map((o) => o.key);
      out.read = await (await env.FILES.get("e/files/a.txt")).text();
      out.host = await (await hostStub(env, { companyId: "e", key: "shop", env: "production", region: "eu" }, "App", "main").fetch("https://host/x")).text();
      out.hostDefault = await (await hostStub(env, { companyId: "d", key: "shop", env: "production" }, "App", "main").fetch("https://host/x")).text();
    } catch (err) {
      out.error = String(err?.message || err);
    }
    return Response.json(out);
  }
};`;

const worker = (await build({ stdin: { contents: SOURCE, resolveDir: ROOT, loader: "js" }, define: { MIGRATION: JSON.stringify(MIGRATION) }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }, logLevel: "error" })).outputFiles[0].text;
const ns = (exportName: string) => ({ type: "durable-object", worker: "w", exportName });
const sqlite = { type: "durable-object", storage: "sqlite" };
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { COMPANY_DO: ns("Company"), COMPANY_DO_EU: ns("CompanyEu"), APP_HOST: ns("Host"), APP_HOST_EU: ns("HostEu"), DB: { type: "d1", id: "db" }, FILES: { type: "r2", name: "files" }, FILES_EU: { type: "r2", name: "files-eu" } },
        exports: { Company: sqlite, CompanyEu: sqlite, Host: sqlite, HostEu: sqlite }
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
const get = async (path: string) => (await (await mf.dispatchFetch("http://x" + path)).json()) as any;

try {
  assert.deepEqual(await get("/setup"), { ok: true });
  const out = await get("/");

  await test("an EU company's object is its EU one, through the stand-in stub (RPC, fetch, awaited, two calls at once); a default one's as before; one in the trash by its row there", async () => {
    assert.equal(out.error, undefined);
    assert.equal(out.then, "undefined");
    assert.equal(out.awaited, true);
    assert.deepEqual(out.e, { where: "eu", x: 1 });
    assert.equal(out.eFetch, "eu /init");
    assert.deepEqual(out.d, { where: "default", x: "y" });
    assert.deepEqual(out.t, { where: "eu", x: null });
    assert.deepEqual(out.both, ["eu2", "eu3"]);
  });

  await test("inside the object, ctx.id.name is the company's id (an object made by idFromName): CompanyDO's region check of a stray reads it", async () => {
    assert.deepEqual(out.names, ["e", "d", "plain"]);
  });

  await test("env.FILES: an EU company's files and staged uploads in the EU bucket, a default one's in the default", async () => {
    assert.deepEqual(out.euKeys.sort(), ["e/files/a.txt", "mcp-staging/e/up1"]);
    assert.deepEqual(out.defaultKeys, ["d/files/b.txt"]);
    assert.equal(out.read, "for the EU");
  });

  await test("an app's object in its company's region", async () => {
    assert.equal(out.host, "eu /x");
    assert.equal(out.hostDefault, "default /x");
  });

  await test("a company being moved: its object and its files wait (an error saying so), the others go on", async () => {
    await get("/move");
    const moved = await get("/");
    assert.match(moved.error, /being moved to another region right now\. Try again in a minute\./);
    // (the EU company's calls before d's went through)
    assert.deepEqual(moved.e, { where: "eu", x: 1 });
  });
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
