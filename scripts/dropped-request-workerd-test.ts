// A request that goes away in workerd itself (Miniflare, headless): its code
// never goes on, so no finally, no timer and no .then of it runs, while the
// isolate's module state stays for everyone after it. Node can't show that.
// Here the platform's own code runs in a worker, a request starts it and
// ends without waiting, and the next request must not pay for it: bytes
// that wait for file pacing (app-files.ts), a read that is being retried
// (db-retry.ts), a company's count (file-total.ts), a host lookup
// (app-edge.ts). And a visitor who leaves while an app's file or code loads
// (app-edge.ts): a call through a service binding that is cancelled, which
// ends the request as a closed connection does on Cloudflare (Miniflare's
// own front door doesn't pass one on).
// Takes about 25 seconds: the end times are the real ones.
// Run: node scripts/check.mjs app-gateway
import assert from "node:assert/strict";
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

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

const WORKER = `
import { paceFiles } from "./src/capabilities/hosting/app-files";
import { AppEdge } from "./src/capabilities/hosting/app-edge";
import { retryRead } from "./src/platform/db-retry";
import { countCompany } from "./src/platform/file-total";

const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise(() => {});
const full = { limit: async () => ({ success: false }) };
const edge = new AppEdge();
const target = { companyId: "c1", slug: "acme", app: "shop", env: "production", via: "subdomain" };
let reads = 0;
const db = (first) => ({ prepare: () => ({ bind: () => ({ first: () => (reads++, first()) }) }) });
const overloaded = () => Promise.reject(new Error("D1_ERROR: D1 DB is overloaded."));

// An app's visits, as worker.ts hands them over: its company DO takes 800 ms
// for a file or the code, and counts how often it is asked
// (slow<seconds>...: that long)
const asked = {};
const slow = async (what, value) => {
  asked[what] = (asked[what] || 0) + 1;
  await sleep(1000 * (/slow([0-9]+)/.exec(what)?.[1] || 0.8));
  return value;
};
const version = (app) => ({ id: app, filesId: "f-" + app, hash: "h", kind: app.startsWith("code") ? "worker" : "static", database: false, files: ["index.html", "big.html"], serverModules: [], loaderId: app.startsWith("code") ? "c1:" + app + ":production:h" : null });
const visits = new AppEdge({
  control: () => ({
    appEdgeRecord: async (app) => ({ app, env: "production", found: true, main: false, disabled: false, previewToken: null, tier: "paid", overLimit: false, version: version(app), stamp: "s" }),
    appEdgeFile: (filesId, path) => slow(filesId, "<h1>" + path + "</h1>" + "x".repeat(MB)),
    appEdgeCode: (app) => slow(app, { modules: {} }),
    appEdgeReport: async () => ({})
  })
});
const LOADER = { get: () => ({ getEntrypoint: () => ({ fetch: async () => new Response("the app ran") }) }) };

const steps = {
  asked: () => asked,
  // Started, not waited for: the request ends, its context goes
  drop() {
    for (let i = 0; i < 3; i++) paceFiles(full, "c1", new Uint8Array(10 * MB)).catch(() => {});
    retryRead(overloaded, "k", [1000, 1000]).catch(() => {});
    countCompany(db(never), "c1").catch(() => {});
    edge.target("shop.example.com", never).catch(() => {});
  },
  // The same, but it goes while others already wait for it
  async leave() {
    countCompany(db(never), "c2").catch(() => {});
    edge.target("two.example.com", never).catch(() => {});
    await sleep(600);
  },
  // Let in to wait, or refused at once?
  put: () => Promise.race([paceFiles(full, "c2", new Uint8Array(10 * MB)).then(() => "stored", () => "refused"), sleep(300).then(() => "waits")]),
  async retry() {
    let n = 0;
    await retryRead(async () => (n++ ? "ok" : overloaded()), "k", [10]);
    return n;
  },
  async count(key) {
    reads = 0;
    const all = await Promise.all(Array.from({ length: 20 }, () => countCompany(db(async () => (await sleep(20), { bytes: 7 })), key)));
    return { bytes: all.every((x) => x === 7), reads };
  },
  async host(key) {
    let n = 0;
    const all = await Promise.all(Array.from({ length: 20 }, () => edge.target(key, async () => (n++, await sleep(20), target))));
    return { found: all.every((t) => t === target), reads: n };
  }
};
export default {
  async fetch(request, env, ctx) {
    const app = new URL(request.url).searchParams.get("app");
    const leave = Number(request.headers.get("leave-after"));
    if (leave) {
      const c = new AbortController();
      setTimeout(() => c.abort(), leave);
      return env.SELF.fetch(request.url, { signal: c.signal }).catch(() => new Response("left"));
    }
    if (app) return visits.serve(request, { LOADER }, ctx, { ...target, app });
    const [step, key] = new URL(request.url).pathname.slice(1).split("/");
    const at = Date.now();
    let got;
    try { got = await steps[step](key); } catch (e) { got = "ERROR " + e.message; }
    await sleep(20);
    return Response.json({ got: got ?? null, ms: Date.now() - at });
  }
};`;

const root = process.env.OP_ROOT || process.cwd();
const bundle = await build({
  stdin: { contents: WORKER, resolveDir: root, sourcefile: join(root, "dropped-request.js"), loader: "js" },
  bundle: true,
  write: false,
  format: "esm",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser", "import"],
  target: "es2022",
  logLevel: "error",
  external: ["cloudflare:*", "node:*"],
  loader: { ".html": "text", ".md": "text", ".png": "binary", ".webp": "binary" }
});
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "platform",
        // As the platform's worker (wrangler.json)
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
        env: { SELF: { type: "worker", worker: "platform" } }
      }
    }
  ]
} as any);
const go = async (step: string) => (await (await mf.dispatchFetch("http://platform/" + step)).json()) as { got: any; ms: number };

const visit = async (path: string, leaveAfter = 0) => {
  const res = await mf.dispatchFetch("http://platform" + path, leaveAfter ? { headers: { "leave-after": String(leaveAfter) } } : {});
  return res.status + " " + (await res.text()).slice(0, 19);
};
const twenty = (path: string) => Promise.all(Array.from({ length: 20 }, () => visit(path)));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  // reads: the file's first one is gone with its visitor; the code's goes on
  // (waitUntil)
  for (const [what, path, name, right, reads] of [
    ["a big file", "/big.html", "site", "200 <h1>big.html</h1>xx", 2],
    ["the app's code", "/", "code", "200 the app ran", 1]
  ] as const) {
    await test(`${what}: a visitor leaves while it loads; the next 20 get it, with ${reads - 1 || "no"} more read`, async () => {
      const path1 = `${path}?app=${name}1`;
      assert.equal(await visit(path1, 300), "200 left");
      await pause(100);
      const at = Date.now();
      assert.deepEqual([...new Set(await twenty(path1))], [right]);
      assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
      const n = (await go("asked")).got;
      assert.equal(n[name + "1"] ?? n[`f-${name}1`], reads);
    });
    await test(`${what}: the same when the 20 already wait for it`, async () => {
      const path2 = `${path}?app=${name}2`;
      const first = visit(path2, 400);
      await pause(150);
      const at = Date.now();
      assert.deepEqual([...new Set(await twenty(path2))], [right]);
      assert.equal(await first, "200 left");
      assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
      const n = (await go("asked")).got;
      assert.equal(n[name + "2"] ?? n[`f-${name}2`], reads);
    });
  }

  // Slow, nobody leaves: these run on while the rest is tested
  const started = Date.now();
  const inMs = async (ms: number, path: string) => (await pause(ms), visit(path));
  const slowFile = Promise.all(Array.from({ length: 48 }, (_, i) => inMs(i * 20, "/big.html?app=slow10file"))).then((got) => ({ got, ms: Date.now() - started }));
  const slowCode = Promise.all([0, 2000, 4000, 7000, 9000].map((ms) => inMs(ms, "/?app=codeslow6")));
  const slowerCode = Promise.all([0, 3000, 8000, 11000, 13000].map((ms) => inMs(ms, "/?app=codeslow12")));

  const dropped = Date.now();
  await go("drop");
  // At once: whoever waits for the read of a request that is gone takes it over, one of them
  const count = await go("count/c1");
  const host = await go("host/shop.example.com");
  const leaving = go("leave");
  await new Promise((r) => setTimeout(r, 200));
  const waited = await Promise.all([go("count/c2"), go("host/two.example.com")]);
  await leaving;
  console.log(JSON.stringify({ count: count.ms, host: host.ms, waited: waited.map((w) => w.ms) }));
  await test("file pacing: what waits counts, also of a request that just went away", async () => {
    assert.equal((await go("put")).got, "refused");
  });
  await test("a company's count started by a request that is gone: the next ones count themselves, once", () => {
    assert.deepEqual(count.got, { bytes: true, reads: 1 });
    assert.ok(count.ms < 4000, String(count.ms));
  });
  await test("a host lookup: the same", () => {
    assert.deepEqual(host.got, { found: true, reads: 1 });
    assert.ok(host.ms < 4000, String(host.ms));
  });
  await test("both, when it goes while others wait: one of them takes it over within 3 seconds", () => {
    assert.deepEqual(waited.map((w) => w.got), [{ bytes: true, reads: 1 }, { found: true, reads: 1 }]);
    assert.ok(waited.every((w) => w.ms < 4000), JSON.stringify(waited));
  });
  await test("a retried read: after 3 seconds the next caller may retry again", async () => {
    await new Promise((r) => setTimeout(r, Math.max(0, dropped + 3_300 - Date.now())));
    assert.equal((await go("retry")).got, 2);
  });
  await new Promise((r) => setTimeout(r, dropped + 21_000 - Date.now()));
  await test("file pacing: 20 seconds later the bytes of a request that is gone are free again", async () => {
    assert.equal((await go("put")).got, "waits");
  });
  await test("a file that takes 10 seconds: 48 visitors get it when the first read answers, with 4 reads at most", async () => {
    const { got, ms } = await slowFile;
    assert.deepEqual([...new Set(got)], ["200 <h1>big.html</h1>xx"]);
    assert.ok(ms < 14_000, `${ms} ms`);
    const n = (await go("asked")).got["f-slow10file"];
    assert.ok(n <= 4, `${n} reads`);
  });
  await test("app code that takes 6 seconds: everyone waits for it and gets the app; 12 seconds: who comes first gives up after 10, everyone after that gets the app", async () => {
    const got = await slowCode;
    assert.deepEqual([...new Set(got)], ["200 the app ran"]);
    const slower = await slowerCode;
    assert.equal(slower[0].slice(0, 3), "503");
    assert.deepEqual([...new Set(slower.slice(1))], ["200 the app ran"]);
    const n = (await go("asked")).got;
    assert.ok(n.codeslow6 <= 2 && n.codeslow12 <= 2, `${n.codeslow6} and ${n.codeslow12} loads`);
  });
} finally {
  await mf.dispose();
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
