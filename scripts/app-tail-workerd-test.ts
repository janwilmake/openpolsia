// What the trace of an app's run holds, in workerd itself (Miniflare,
// headless): the real AppTail as the tail of a sandbox from the Worker
// Loader, and real answers streamed by it. An answer that broke off halfway
// has no event.response in its trace; one that failed before it neither.
// workerd has no CPU limit here, so the app throws where Cloudflare would
// stop it, and only the trace's outcome is changed to exceededCpu (the
// outcome, and the missing response, were checked on Cloudflare).
// Run: node scripts/check.mjs app-cpu
import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { fakeCompany } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const APP = `export default { async fetch(request) {
  const p = new URL(request.url).pathname, e = new TextEncoder();
  if (p === "/early") throw new Error("stopped");
  if (p === "/text") return new Response("whole");
  let i = 0;
  return new Response(new ReadableStream({ async pull(c) {
    if (i++ < 2) { c.enqueue(e.encode("part ")); await new Promise((r) => setTimeout(r, 20)); }
    else if (p === "/cut") throw new Error("stopped");
    else c.close();
  } }));
} };`;
const WORKER = `
import { DurableObject } from "cloudflare:workers";
import { AppTail } from "./src/capabilities/hosting/app-tail";
export class Tail extends AppTail {
  async tail(events) {
    const store = this.env.COMPANY_DO.get(this.env.COMPANY_DO.idFromName("c1"));
    for (const e of events) await store.trace({ path: new URL(e.event.request.url).pathname, outcome: e.outcome, response: e.event.response ?? null });
    return super.tail(events.map((e) => (e.outcome === "exception" ? { outcome: "exceededCpu", cpuTime: 1200, event: e.event } : e)));
  }
}
export class Store extends DurableObject {
  traces = []; reports = [];
  trace(t) { this.traces.push(t); }
  appEdgeReport(r) { this.reports.push(r); return {}; }
  all() { return { traces: this.traces, reports: this.reports }; }
}
export default { async fetch(request, env, ctx) {
  if (new URL(request.url).pathname === "/all") return Response.json(await env.COMPANY_DO.get(env.COMPANY_DO.idFromName("c1")).all());
  const worker = env.LOADER.get("a1", () => ({ compatibilityDate: "2026-08-01", mainModule: "m.js", modules: { "m.js": env.APP }, env: {}, globalOutbound: null, tails: [ctx.exports.Tail({ props: { companyId: "c1", app: "demo", env: "production" } })] }));
  try { return await worker.getEntrypoint().fetch(request); } catch { return new Response("failed", { status: 500 }); }
} };`;
const root = process.cwd();
const bundle = await build({
  stdin: { contents: WORKER, resolveDir: root, sourcefile: join(root, "app-tail-workerd.js"), loader: "js" },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser", "import"],
  target: "es2022",
  logLevel: "error",
  external: ["cloudflare:*", "node:*"],
  loader: { ".html": "text", ".md": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }
});
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-08-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
        env: { LOADER: { type: "worker-loader" }, APP: { type: "json", value: APP }, COMPANY_DO: { type: "durable-object", worker: "w", exportName: "Store" } },
        exports: { Store: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
const visit = async (path: string) => {
  try {
    const res = await mf.dispatchFetch("http://x" + path);
    return `${res.status} ${await res.text()}`;
  } catch {
    return "broke off";
  }
};
const all = async () => (await (await mf.dispatchFetch("http://x/all")).json()) as { traces: { path: string; outcome: string; response: unknown }[]; reports: any[] };
/** Until this many lines were reported (the edge sends them within seconds) */
async function after(lines: number) {
  for (let i = 0; i < 100; i++) {
    const a = await all();
    if (a.reports.flatMap((r) => r.logs.flatMap((g: any) => g.lines)).length >= lines) return a;
    await new Promise((r) => setTimeout(r, 100));
  }
  return all();
}

try {
  await test("an answer that broke off halfway gives its line, though its trace has no response", async () => {
    assert.equal(await visit("/text"), "200 whole");
    assert.equal(await visit("/whole"), "200 part part ");
    assert.equal(await visit("/cut"), "broke off");
    const a = await after(1);
    assert.deepEqual(a.traces.filter((t) => t.path === "/cut"), [{ path: "/cut", outcome: "exception", response: null }]);
    const lines = a.reports.flatMap((r) => r.logs.flatMap((g: any) => g.lines.map((l: any) => [g.app, g.env, l.level, l.text.split(":")[0]])));
    assert.deepEqual(lines, [["demo", "production", "exception", "Stopped by the CPU limit"]]);
    // As the company keeps it
    const c = fakeCompany();
    try {
      c.write("apps/demo/index.html", "<h1>x</h1>");
      await c.apps.deploy({ name: "demo", goLive: true }, "acme");
      for (const r of a.reports) await c.apps.edgeReport(r);
      c.apps.flushLogs();
      assert.deepEqual(readAppLogs(c.sql as any, { app: "demo", env: "production" }).map((l) => l.text.split(":")[0]), ["Stopped by the CPU limit"]);
    } finally {
      c.cleanup();
    }
  });
  await test("one that failed before its answer has the same trace: that line is kept once (app-cpu-test)", async () => {
    assert.equal(await visit("/early"), "500 failed");
    const a = await after(2);
    assert.deepEqual(a.traces.filter((t) => t.path === "/early"), [{ path: "/early", outcome: "exception", response: null }]);
  });
} finally {
  await mf.dispose();
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
