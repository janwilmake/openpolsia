// A preview's timed request (app-timing.ts) does for the app exactly what a
// request without it does: the same app, each case with and without
// TIMING_HEADER, in workerd itself with AppHost, AppObjects, the Worker
// Loader and facets as they are.
//
// Run: npm run check:app-near (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { TIMING_HEADER, LOG_HEADER } from "../src/capabilities/hosting/app-runtime";
import { parseLogHeader } from "../src/capabilities/hosting/app-logs";

const APP = `import { DurableObject, RpcTarget } from "cloudflare:workers";
let disposed = 0;
class Counter extends RpcTarget {
  n = 0;
  inc() { return ++this.n; }
  [Symbol.dispose]() { disposed++; }
}
export class Room extends DurableObject {
  plain(x) { return { got: x }; }
  nothing() {}
  parts() { return { parts: ["a"], value: 7 }; }
  types() { return { d: new Date(5), m: new Map([[1, 2]]), b: new Uint8Array([1, 2]), big: 5n }; }
  fail() { throw new TypeError("no good"); }
  stream() { return new Response("streamed text").body; }
  target() { return new Counter(); }
  withFn() { return { f: () => 42, n: 1 }; }
  async cb(f) { return await f(4); }
  disposed() { const n = disposed; disposed = 0; return n; }
  async fetch(r) { return Response.json([r.method, await r.text(), [...r.headers.keys()].filter((k) => k.startsWith("x-openpolsia"))]); }
}
const error = async (f) => { try { await f(); return "none"; } catch (e) { return [e.name, e.message]; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// How many of a case's Counters were let go, after a moment
const letGo = async (o, f) => { await o.disposed(); const out = await f(); await wait(50); return [out, await o.disposed()]; };
const CASES = {
  plain: async (o) => (await o.plain({ a: 1 })).got,
  nothing: async (o) => String(await o.nothing()),
  parts: async (o) => { const r = await o.parts(); return [r.parts, r.value]; },
  types: async (o) => { const r = await o.types(); return [r.d.getTime(), [...r.m], [...r.b], String(r.big)]; },
  fail: (o) => error(() => o.fail()),
  nomethod: (o) => error(() => o.nope()),
  badArg: (o) => { try { const p = o.plain(Symbol("x")); return error(() => p); } catch (e) { return ["at once", e.name]; } },
  stream: async (o) => new Response(await o.stream()).text(),
  // Chained on the promise, not awaited first
  chain: async (o) => [await o.target().inc(), await o.plain(3).got],
  target: async (o) => { const t = await o.target(); return [await t.inc(), await t.inc()]; },
  fnBack: async (o) => { const r = await o.withFn(); return [r.n, await r.f()]; },
  callback: async (o) => await o.cb((x) => x * 2),
  disposable: async (o) => { const p = o.plain(1); const kind = [typeof p, typeof p[Symbol.dispose], p instanceof Promise]; const r = await p; return [...kind, typeof r[Symbol.dispose]]; },
  letGo: (o) => letGo(o, async () => { const t = await o.target(); const n = await t.inc(); t[Symbol.dispose](); return n; }),
  letGoUsing: (o) => letGo(o, async () => { using t = await o.target(); return await t.inc(); }),
  letGoChained: (o) => letGo(o, async () => { using p = o.target(); return await p.inc(); }),
  // Nobody looks at it: its error is in the app's log
  forgotten: async (o) => { o.fail(); await wait(50); return "ok"; },
  caughtLater: async (o) => { const p = o.fail(); await wait(30); return error(() => p); },
  fetch: async (o, env, request) => (await o.fetch(request)).json(),
  body: async (o, env, request) => [request.method, request.url, (await request.arrayBuffer()).byteLength, [...request.headers.keys()].filter((k) => k.startsWith("x-"))],
  d1: async (o, env) => [(await env.DB.prepare("SELECT 1 AS a, x'01' AS b").all()).results, await error(() => env.DB.prepare("SELECT * FROM nope").run())],
  kv: async (o, env) => { await env.STORE.put("k", "v"); return [await env.STORE.get("k"), await env.STORE.get("none"), (await env.STORE.list()).keys.length, await error(() => env.STORE.put("", "x"))]; },
  queue: async (o, env) => {
    const key = "q" + crypto.randomUUID();
    const sent = [String(await env.JOBS.send({ key, n: 1 })), String(await env.JOBS.sendBatch([{ body: { key, n: 2 } }, { body: { key, n: 3 }, contentType: "json" }]))];
    const bad = [await error(() => env.JOBS.send("x".repeat(200000))), await error(() => env.JOBS.send({ key, n: 4 }, { delaySeconds: -1 }))];
    let got = [];
    for (let i = 0; i < 100 && got.length < 3; i++) { await wait(50); got = (await env.STORE.list({ prefix: key })).keys.map((k) => k.name.slice(key.length)); }
    return [sent, bad, got];
  },
  env: async (o, env) => [Object.keys(env).sort(), Object.keys(env.OBJECTS).sort(), env.SECRET]
};
export default {
  async fetch(request, env) {
    const name = new URL(request.url).pathname.slice(1);
    if (name === "proxied") return env.OBJECTS.Room.get("r").fetch(new Request(request, { method: "POST", body: "b" }));
    if (name === "crash") throw new RangeError("app threw");
    try { return Response.json(await CASES[name](env.OBJECTS.Room.get("r"), env, request)); } catch (e) { return Response.json({ threw: [e.name, e.message] }); }
  },
  async queue(batch, env) { for (const m of batch.messages) await env.STORE.put(m.body.key + ":" + m.body.n, "1"); }
};`;
const CASES = [...APP.matchAll(/^  (\w+): (?:async )?\(/gm)].map((m) => m[1]).concat("proxied", "crash");

const SOURCE = `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { AppHost, AppObjects } from "./src/capabilities/hosting/app-host";
import { sandboxBindings, withBindings } from "./src/capabilities/hosting/app-serve";
import { D1_CLASS, KV_CLASS, QUEUE_CLASS, WRAPPER_MODULE, RUNTIME_VERSION, wrapperSource } from "./src/capabilities/hosting/app-runtime";
export { AppHost, AppObjects };
export class AppGateway extends WorkerEntrypoint { fetch() { return new Response("no", { status: 403 }); } }
const classes = [D1_CLASS, KV_CLASS, QUEUE_CLASS, "Room"];
const wrapper = wrapperSource({ soft: 9e9, hard: 1e10, classes, appClass: false, entry: "index.js", kv: ["STORE"], d1: ["DB"], queues: { producers: { JOBS: { queue: "jobs" } }, consumers: { jobs: { batchSize: 10, timeout: 0, retries: 0 } } } });
const code = { compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, modules: { [WRAPPER_MODULE]: { js: wrapper }, "index.js": { js: APP_SOURCE } }, env: { SECRET: "s" } };
const spec = { companyId: "c1", app: "shop", key: "shop", env: "preview", incarnation: "2026-01-01T00:00:00.000Z", versionId: "v1", loaderId: ["c1", "shop", "preview", "v1", "paid", RUNTIME_VERSION, "k1"].join(":"), tier: "paid", classes, mode: "" };
export class CompanyDO extends DurableObject {
  appHostCode() { return code; }
  appHostSpec(app, env, cls, name) { return { spec: { ...spec, cls, name } }; }
  appObjectRegister() { return { ok: true }; }
  appObjectSize() {}
  appObjectLease() { return { ok: true, ms: 5000, free: 100 }; }
  appEdgeReport() { return { overLimit: false }; }
}
export default {
  fetch(request, env, ctx) {
    return env.LOADER.get(spec.loaderId, () => withBindings(code, sandboxBindings(ctx.exports, false, { companyId: "c1", app: "shop", env: "preview", tier: "paid" }, spec))).getEntrypoint().fetch(request);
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

const ask = async (name: string, timed: boolean) => {
  const init: any = name === "fetch" || name === "body" ? { method: "POST", body: "hello ".repeat(50_000) } : {};
  const res = await mf.dispatchFetch("http://shop/" + name, { ...init, headers: timed ? { [TIMING_HEADER]: "1" } : {} });
  const text = await res.text();
  return { seen: { status: res.status, text, log: parseLogHeader(res.headers.get(LOG_HEADER) || "").map((l) => l.level + " " + l.text.split("\n")[0]) }, numbers: res.headers.get(TIMING_HEADER) };
};

let failed = 0;
try {
  await ask("plain", false);
  for (const name of CASES) {
    try {
      const plain = await ask(name, false);
      const timed = await ask(name, true);
      if (process.env.SHOW) console.log(name, JSON.stringify(plain.seen).slice(0, 400), timed.numbers);
      assert.deepEqual(timed.seen, plain.seen);
      assert.ok(!plain.seen.text.includes('"threw"'), plain.seen.text);
      assert.equal(plain.numbers, null);
      // Calls to env.DB, KV and queues are in the numbers, with the first one's parts
      if (name !== "crash") assert.match(timed.numbers || "", ["d1", "kv", "queue"].includes(name) ? /^\d{13}(,\d+){10}$/ : /^\d{13},\d+,0,0$/);
      console.log("ok   with and without timing the same: " + name);
    } catch (e) {
      failed++;
      console.log("FAIL " + name + "\n  " + String((e as Error)?.message || e).split("\n").slice(0, 30).join("\n  "));
    }
  }
} finally {
  await mf.dispose();
}
console.log(`\n${CASES.length - failed} passed, ${failed} failed`);
if (failed) process.exit(1);
