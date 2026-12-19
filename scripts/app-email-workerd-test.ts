// An email for an app in workerd itself (the rest: app-email-test.ts): the
// message streamed from a Worker through a Durable Object into the app's
// sandbox (the Worker Loader) or App's facet, the email handler of each
// shape, waitUntil work that is waited for, setReject, forward(), the time
// limit, and an object that answers without reading the message.
// Run: npm run check:mail-domain (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const HANDLE = `async email(message, env, ctx) {
    const raw = await new Response(message.raw).text();
    const c = ctx || this.ctx;
    if (message.to === "hang@x.example") await new Promise((r) => setTimeout(r, 60000));
    if (message.to === "forward@x.example") await message.forward("me@x.example");
    if (message.to === "reject@x.example") message.setReject("no");
    c.waitUntil((async () => { await new Promise((r) => setTimeout(r, 30)); console.log("done " + message.from + " " + raw.length + " " + message.rawSize + " " + message.headers.get("authentication-results") + " " + message.headers.get("x-name")); })());
  }`;
const APPS: Record<string, string> = {
  plain: `export default { async fetch() { return new Response("x"); }, ${HANDLE} };`,
  entrypoint: `import { WorkerEntrypoint } from "cloudflare:workers"; export default class extends WorkerEntrypoint { async fetch() { return new Response("x"); } ${HANDLE.replace("const c = ctx || this.ctx;", "const c = this.ctx;")} }`,
  app: `import { DurableObject } from "cloudflare:workers"; export class App extends DurableObject { async fetch() { return new Response("x"); } ${HANDLE} }`,
  none: `export default { async fetch() { return new Response("x"); } };`
};
const SOURCE = `
import { DurableObject } from "cloudflare:workers";
import { emailOpBody } from "./src/capabilities/email/app-email";
import { WRAPPER_MODULE, EMAIL_OP, OP_HEADER, LOG_HEADER, wrapperSource } from "./src/capabilities/hosting/app-runtime";
import { parseLogHeader } from "./src/capabilities/hosting/app-logs";
export class Company extends DurableObject {
  async fetch(request) {
    const shape = new URL(request.url).searchParams.get("shape");
    if (shape === "refuses") { await request.body.cancel().catch(() => {}); return Response.json({ ok: false, error: "refused" }); }
    const appClass = shape === "app" || shape === "full";
    const worker = this.env.LOADER.get(shape, () => ({ compatibilityDate: "2026-11-01", mainModule: WRAPPER_MODULE, env: {}, modules: { "index.js": { js: APPS[appClass ? "app" : shape] }, [WRAPPER_MODULE]: { js: wrapperSource({ soft: shape === "full" ? 1 : 1e9, hard: 2e9, classes: appClass ? ["App"] : [], appClass, entry: "index.js" }) } } }));
    const target = appClass ? this.ctx.facets.get(shape, () => ({ class: worker.getDurableObjectClass("App") })) : worker.getEntrypoint();
    const res = await target.fetch(new Request("https://openpolsia.internal/__openpolsia/email", { method: "POST", headers: { [OP_HEADER]: EMAIL_OP }, body: request.body, duplex: "half" }));
    return Response.json({ ...(await res.json()), logs: parseLogHeader(res.headers.get(LOG_HEADER)).map((l) => l.text) });
  }
}
export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const size = Number(u.searchParams.get("size"));
    const head = "From: a@x.example\\r\\nAuthentication-Results: resend.com; dmarc=pass\\r\\nX-Name: J\\u00fcrgen\\r\\n\\r\\n";
    let sent = 0;
    const source = new ReadableStream({ pull(c) { if (!sent) { c.enqueue(new TextEncoder().encode(head)); sent = 1; } else if (sent <= size) { const n = Math.min(65536, size - sent + 1); c.enqueue(new Uint8Array(n).fill(97)); sent += n; } else c.close(); } });
    const body = await emailOpBody(source, { from: "b@x.example", to: u.searchParams.get("to"), timeoutMs: 1500 }, () => [["Authentication-Results", "ours"]]);
    return env.COMPANY.get(env.COMPANY.idFromName("c1")).fetch(new Request("https://do/app-email?shape=" + u.searchParams.get("shape"), { method: "POST", body, duplex: "half" }));
  }
};`;
const worker = (await build({ stdin: { contents: SOURCE, resolveDir: process.cwd(), loader: "js" }, define: { APPS: JSON.stringify(APPS) }, bundle: true, format: "esm", write: false, external: ["cloudflare:workers", "node:*"], loader: { ".md": "text", ".html": "text", ".png": "binary", ".webp": "binary", ".wasm": "binary" }, logLevel: "error" })).outputFiles[0].text;
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2026-11-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: worker } } },
        env: { COMPANY: { type: "durable-object", worker: "w", exportName: "Company" }, LOADER: { type: "worker-loader" } },
        exports: { Company: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
let failed = 0;
try {
  const send = async (shape: string, to = "a@x.example", size = 10) => (await (await mf.dispatchFetch(`https://x.example/?shape=${shape}&to=${to}&size=${size}`)).json()) as any;
  const test = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
      console.log("ok   " + name);
    } catch (e) {
      failed++;
      console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).slice(0, 900));
    }
  };
  for (const shape of ["plain", "entrypoint", "app"]) {
    await test(`${shape}: a 5 MB message whole, its waitUntil work waited for, setReject, forward() refused, stopped at its limit`, async () => {
      const r = await send(shape, "a@x.example", 5_000_000);
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500));
      const [, from, , bytes, auth, name] = r.logs[0].split(" ");
      assert.deepEqual([from, auth, name], ["b@x.example", "ours", "J\u00fcrgen"]);
      assert.ok(Number(bytes) > 5_000_000 && Number(bytes) < 5_000_200, bytes);
      assert.deepEqual([(await send(shape, "reject@x.example")).rejected], ["no"]);
      assert.match((await send(shape, "forward@x.example")).error, /message\.forward\(\) isn't available here/);
      const late = await send(shape, "hang@x.example");
      assert.deepEqual([late.ok, late.late], [false, true]);
    });
  }
  await test("no handler, a full database, or an object that doesn't read the message: an answer, not a hang", async () => {
    const full = await send("full", "a@x.example", 5_000_000);
    assert.equal(full.ok, false);
    assert.match(full.error, /database is full/);
    assert.deepEqual(full.logs, [], "its handler didn't run");
    assert.equal((await send("none", "a@x.example", 5_000_000)).noHandler, true);
    assert.equal((await send("refuses", "a@x.example", 5_000_000)).error, "refused");
  });
} finally {
  await mf.dispose();
}
console.log(failed ? `${failed} failed` : "4 passed, 0 failed");
process.exit(failed ? 1 : 0);
