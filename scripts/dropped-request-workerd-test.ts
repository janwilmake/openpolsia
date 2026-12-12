// A request that goes away in workerd itself (Miniflare, headless): its code
// never goes on, so no finally, no timer and no .then of it runs, while the
// isolate's module state stays for everyone after it. Node can't show that.
// Here the platform's own code runs in a worker, a request starts it and
// ends without waiting, and the next request must not pay for it: bytes
// that wait for file pacing (app-files.ts), a read that is being retried
// (db-retry.ts), a company's count (file-total.ts), a host lookup
// (app-edge.ts). Takes about 25 seconds: the end times are the real ones.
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

const steps = {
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
  async fetch(request) {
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
  loader: { ".html": "text", ".md": "text", ".png": "binary" }
});
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "platform",
        // As the platform's worker (wrangler.json)
        compatibilityDate: "2024-12-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "w.js", modules: { "w.js": { type: "esm", contents: bundle.outputFiles[0].text } } }
      }
    }
  ]
} as any);
const go = async (step: string) => (await (await mf.dispatchFetch("http://platform/" + step)).json()) as { got: any; ms: number };

try {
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
} finally {
  await mf.dispose();
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
