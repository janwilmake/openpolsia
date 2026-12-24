// What an app's Durable Object may use of ctx.storage (app-runtime.ts,
// __lockStorage), in workerd itself: AppHost and AppObjects as they are, the
// Worker Loader, a facet and its SQLite. On the current runtime the
// point-in-time recovery methods (getCurrentBookmark, getBookmarkForTime,
// onNextSessionRestoreBookmark) throw OpenPolsia's error before reaching
// workerd, also when the app replaced the built-ins first; SQL, the
// key-value API, transactions and sync work. Before (r43) they reached
// workerd, so every older runtime is in INSECURE_RUNTIMES.
//
// Run: node scripts/check.mjs app-storage (also in app-runtimes)
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { RUNTIME_VERSION } from "../src/capabilities/hosting/app-runtime";
import { RUNTIMES, runtimeOrder } from "../src/capabilities/hosting/runtimes/index";

const PITR = ["getCurrentBookmark", "getBookmarkForTime", "onNextSessionRestoreBookmark"];

/** The app: PRELUDE runs at the top of its module, before the wrapper's code */
const APP = `PRELUDE
import { DurableObject } from "cloudflare:workers";
export class Room extends DurableObject {
  async probe() {
    const s = this.ctx.storage;
    const said = async (f) => { try { await f(); return "ran"; } catch (e) { return String(e && e.message || e); } };
    const out = {};
    for (const m of ${JSON.stringify(PITR)}) out[m] = await said(() => s[m](m === "onNextSessionRestoreBookmark" ? "0000000000000000-0000000000000000" : Date.now() - 1000));
    out.after = await said(() => { try { delete Object.getPrototypeOf(s).getCurrentBookmark; } catch (e) {} return s.getCurrentBookmark(); });
    s.sql.exec("CREATE TABLE IF NOT EXISTS t (v TEXT)");
    s.transactionSync(() => s.sql.exec("INSERT INTO t VALUES ('a')"));
    await s.transaction(async (txn) => { await txn.put("k", "v"); });
    s.kv.put("sync", 1);
    await s.sync();
    out.works = [s.sql.exec("SELECT count(*) AS n FROM t").one().n > 0, await s.get("k"), (await s.list()).size, s.kv.get("sync")];
    return out;
  }
}
export default {
  async fetch(request, env) { return Response.json(await env.OBJECTS.Room.get("r1").probe()); }
};`;

const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { AppHost, AppObjects } from "./src/capabilities/hosting/app-host";
import { sandboxBindings, withBindings } from "./src/capabilities/hosting/app-serve";
import { WRAPPER_MODULE, CACHES_MODULE } from "./src/capabilities/hosting/app-runtime";
import { RUNTIMES } from "./src/capabilities/hosting/runtimes/index";
export { AppHost, AppObjects };

const classes = ["Room"];
function codeOf(version) {
  const [v, runtime, tamper] = version.split("@");
  const b = RUNTIMES.builds[runtime];
  const wrapper = b.wrapperSource({ soft: 9e9, hard: 1e10, classes, appClass: false, entry: "index.js", caches: true });
  const prelude = tamper ? "Object.getPrototypeOf = () => null; Reflect.ownKeys = () => []; Object.getOwnPropertyDescriptor = () => undefined; Object.defineProperty = (o) => o;" : "";
  return { compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules: { [WRAPPER_MODULE]: { js: wrapper }, [CACHES_MODULE]: { js: b.cachesModuleSource() }, "index.js": { js: APP_SOURCE.replace("PRELUDE", prelude) } }, env: {} };
}
function specOf(version) {
  const [v, runtime] = version.split("@");
  return { companyId: "c1", app: "shop", key: "shop", env: "production", incarnation: "2026-01-01T00:00:00.000Z", versionId: version, loaderId: ["c1", "shop", "production", version, "paid", runtime, "k1"].join(":"), tier: "paid", classes, mode: "" };
}
export class CompanyDO extends DurableObject {
  live(version) { this.version = version; }
  appHostCode(app, env, version) { return codeOf(version); }
  appHostSpec(app, env, cls, name) { return { spec: { ...specOf(this.version), cls, name } }; }
  appObjectRegister() { return { ok: true }; }
  appObjectSize() {}
  appObjectLease() { return { ok: true, ms: 5000, free: 100 }; }
  appEdgeReport() { return { overLimit: false }; }
}
export default {
  async fetch(request, env, ctx) {
    const version = new URL(request.url).searchParams.get("version");
    const company = env.COMPANY_DO.get(env.COMPANY_DO.idFromName("c1"));
    await company.live(version);
    const spec = specOf(version);
    const worker = env.LOADER.get(spec.loaderId, () => withBindings(codeOf(version), sandboxBindings(ctx.exports, false, { companyId: "c1", app: "shop", env: "production", tier: "paid" }, spec)));
    const res = await worker.getEntrypoint().fetch(new Request(request.url));
    const text = await res.text();
    try { return Response.json(JSON.parse(text)); } catch { return Response.json({ error: text + " " + decodeURIComponent(res.headers.get("x-openpolsia-exception") || "") }); }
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
const probe = async (version: string) => {
  const out = (await (await mf.dispatchFetch("http://x/?" + new URLSearchParams({ version }))).json()) as any;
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

const blocked = (m: string) => new RegExp(`^ctx\\.storage\\.${m} isn't available to apps on OpenPolsia`);
const works = [true, "v", 2, 1];

try {
  await test("the current runtime: point-in-time recovery throws OpenPolsia's error, for good; SQL, the key-value API, transactions and sync work", async () => {
    const out = await probe("v1@" + RUNTIME_VERSION);
    for (const m of PITR) assert.match(out[m], blocked(m), m);
    assert.match(out.after, blocked("getCurrentBookmark"), "the app can't take it off the prototype");
    assert.deepEqual(out.works, works);
  });

  await test("the same when the app replaced the built-ins the lock uses before the wrapper ran", async () => {
    const out = await probe("v2@" + RUNTIME_VERSION + "@tamper");
    for (const m of PITR) assert.match(out[m], blocked(m), m);
    assert.deepEqual(out.works, works);
  });

  await test("every older runtime reached workerd's own methods, so each is marked insecure (its versions run on the current one)", async () => {
    for (const r of runtimeOrder(Object.keys(RUNTIMES.builds)).filter((r) => r !== RUNTIME_VERSION)) {
      const out = await probe("v3@" + r);
      for (const m of PITR) assert.doesNotMatch(out[m], /isn.t available to apps on OpenPolsia/, `${r} ${m}: ${out[m]}`);
      // (Miniflare's storage answers getCurrentBookmark; the other two throw that it has no point-in-time recovery: Cloudflare's has)
      assert.equal(out.getCurrentBookmark, "ran", r);
      assert.ok(RUNTIMES.insecure[r], `${r} is in INSECURE_RUNTIMES`);
    }
  });
} finally {
  await mf.dispose();
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
