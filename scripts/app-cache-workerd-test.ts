// The Cache API of worker apps (cachesModuleSource in app-runtime.ts,
// AppCache in app-cache.ts) in workerd itself (Miniflare, headless, with
// its own cache): app code written for Cloudflare, behind the runtime's
// wrapper, for several companies and environments on one platform worker.
// Run: npm run check:app-cache (with app-front-test)
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { CACHES_MODULE, CACHE_BINDING, WRAPPER_MODULE, cachesModuleSource, wrapperSource } from "../src/capabilities/hosting/app-runtime";
import { APP_COMPAT_DATE } from "../src/capabilities/hosting/app-serve";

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

const USER = `import { DurableObject } from "cloudflare:workers";
const top = caches.default; // at the top of the module: before any request
async function api(u) {
  const c = u.searchParams.get("name") ? await caches.open(u.searchParams.get("name")) : top;
  const key = u.searchParams.get("key") || "https://site.example/page", h = JSON.parse(u.searchParams.get("h") || "{}"), method = u.searchParams.get("m") || "GET";
  try {
    switch (u.pathname) {
      case "/match": {
        const r = await c.match(new Request(key, { headers: h, method }), u.searchParams.get("ignore") ? { ignoreMethod: true } : undefined);
        return Response.json(r ? { status: r.status, text: await r.text(), type: r.headers.get("content-type") } : { none: r === undefined });
      }
      case "/raw": {
        const r = await c.match(new Request(key, { headers: h }));
        return Response.json({ status: r.status, noBody: r.body === null, text: await r.text(), headers: Object.fromEntries(r.headers) });
      }
      case "/put": {
        const res = new Response(u.searchParams.has("v") ? u.searchParams.get("v") : null, { status: Number(u.searchParams.get("s") || 200), headers: { "cache-control": "public, max-age=300", etag: '"e1"', "content-type": "text/x-test", ...h } });
        if (u.searchParams.get("used")) await res.text();
        const out = u.searchParams.get("clone") ? res.clone() : res;
        await c.put(new Request(key, { method }), out);
        return Response.json({ put: true, still: u.searchParams.get("clone") ? await res.text() : null });
      }
      case "/delete": return Response.json({ deleted: await c.delete(key) });
    }
  } catch (e) { return Response.json({ threw: e.name + ": " + e.message }); }
}
export class Room extends DurableObject { fetch(request) { return api(new URL(request.url)); } }
export default { async fetch(request, env) {
  const u = new URL(request.url);
  if (u.pathname === "/env") return Response.json(Object.keys(env));
  return api(u);
} };`;

// The platform's worker: AppCache as deployed
const platform = (
  await build({ entryPoints: ["src/capabilities/hosting/app-cache.ts"], bundle: true, format: "esm", write: false, external: ["cloudflare:workers"], logLevel: "error" })
).outputFiles[0].text;

const CACHE_OF: Record<string, { companyId: string; app: string; env: string }> = {
  c1: { companyId: "c1", app: "shop", env: "production" },
  c1preview: { companyId: "c1", app: "shop", env: "preview" },
  c1blog: { companyId: "c1", app: "blog", env: "production" },
  c2: { companyId: "c2", app: "shop", env: "production" }
};
const wrapper = wrapperSource({ soft: 1e9, hard: 2e9, classes: ["Room"], appClass: false, caches: true });
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "door",
        compatibilityDate: APP_COMPAT_DATE,
        manifest: {
          mainModule: "door.js",
          modules: { "door.js": { type: "esm", contents: `export default { fetch(r, env) { const u = new URL(r.url); const o = env[u.searchParams.get("as") + (u.searchParams.get("room") ? "_room" : "")]; return (u.searchParams.get("room") ? o.get(o.idFromName("r")) : o).fetch(r); } };` } }
        },
        env: Object.fromEntries(Object.keys(CACHE_OF).flatMap((k) => [[k, { type: "worker", worker: k }], [k + "_room", { type: "durable-object", worker: k, exportName: "Room" }]]))
      }
    },
    { config: { name: "platform", compatibilityDate: "2024-12-01", compatibilityFlags: ["nodejs_compat"], manifest: { mainModule: "p.js", modules: { "p.js": { type: "esm", contents: platform + "\nexport default {};" } } } } },
    ...Object.entries(CACHE_OF).map(([name, props]) => ({
      config: {
        name,
        compatibilityDate: APP_COMPAT_DATE,
        manifest: {
          mainModule: "front.js",
          modules: {
            "front.js": { type: "esm", contents: `export { default, Room } from "./${WRAPPER_MODULE}";` },
            [WRAPPER_MODULE]: { type: "esm", contents: wrapper },
            [CACHES_MODULE]: { type: "esm", contents: cachesModuleSource() },
            "index.js": { type: "esm", contents: USER }
          }
        },
        env: { [CACHE_BINDING]: { type: "worker", worker: "platform", exportName: "AppCache", props } },
        exports: { Room: { type: "durable-object", storage: "sqlite" } }
      }
    }))
  ]
} as any);

const call = async (as: string, path: string, o: Record<string, string> = {}) => (await (await mf.dispatchFetch(`http://x${path}?` + new URLSearchParams({ as, ...o }))).json()) as any;

try {
  await test("match, put and delete as on Cloudflare; a miss is undefined; a clone leaves the original; env doesn't show the binding", async () => {
    assert.deepEqual(await call("c1", "/match"), { none: true });
    assert.deepEqual(await call("c1", "/put", { v: "hello", clone: "1" }), { put: true, still: "hello" });
    assert.deepEqual(await call("c1", "/match"), { status: 200, text: "hello", type: "text/x-test" });
    assert.deepEqual(await call("c1", "/delete"), { deleted: true });
    assert.deepEqual(await call("c1", "/match"), { none: true });
    assert.deepEqual(await call("c1", "/delete"), { deleted: false });
    assert.ok(!(await call("c1", "/env")).includes(CACHE_BINDING));
  });

  await test("another company, the preview and another app never see an entry, whatever URL they ask for, nor overwrite or delete it", async () => {
    await call("c1", "/put", { v: "c1's" });
    for (const as of ["c2", "c1preview", "c1blog"]) {
      assert.deepEqual(await call(as, "/match"), { none: true }, as);
      await call(as, "/put", { v: "poison from " + as });
      assert.equal((await call(as, "/match")).text, "poison from " + as);
      await call(as, "/delete");
    }
    assert.equal((await call("c1", "/match")).text, "c1's");
    // Keys that look like ours
    for (const key of ["https://app-cache.openpolsia.com/c1", `https://app-cache.openpolsia.com/?${encodeURIComponent('["c1","shop","production",null,"https://site.example/page"]')}`]) assert.deepEqual(await call("c2", "/match", { key }), { none: true });
  });

  await test("caches.open(name) is its own cache; a Durable Object of the app has the same caches", async () => {
    await call("c1", "/put", { v: "default" });
    assert.deepEqual(await call("c1", "/match", { name: "two" }), { none: true });
    await call("c1", "/put", { v: "two", name: "two" });
    assert.equal((await call("c1", "/match")).text, "default");
    assert.equal((await call("c1", "/match", { room: "1" })).text, "default");
    assert.equal((await call("c1", "/match", { room: "1", name: "two" })).text, "two");
    assert.deepEqual(await call("c2", "/match", { room: "1" }), { none: true });
  });

  await test("If-None-Match gives 304, Range gives 206", async () => {
    await call("c1", "/put", { v: "0123456789" });
    assert.equal((await call("c1", "/match", { h: '{"if-none-match":"\\"e1\\""}' })).status, 304);
    const r = await call("c1", "/match", { h: '{"range":"bytes=2-4"}' });
    assert.deepEqual([r.status, r.text], [206, "234"]);
  });

  await test("what Cloudflare refuses is refused with its words; no-store and Set-Cookie aren't kept", async () => {
    assert.match((await call("c1", "/put", { v: "x", m: "POST" })).threw, /^TypeError: Cannot cache response to non-GET request/);
    assert.match((await call("c1", "/put", { v: "x", s: "206" })).threw, /^TypeError: Cannot cache response to a range request/);
    assert.match((await call("c1", "/put", { v: "x", h: '{"vary":"*"}' })).threw, /^TypeError: Cannot cache response with 'Vary: \*' header/);
    assert.match((await call("c1", "/put", { v: "x", used: "1" })).threw, /^TypeError: Body has already been used/);
    for (const [key, h] of [["https://site.example/ns", '{"cache-control":"no-store"}'], ["https://site.example/sc", '{"set-cookie":"a=b"}']]) {
      await call("c1", "/put", { v: "x", key, h });
      assert.deepEqual(await call("c1", "/match", { key }), { none: true }, h);
    }
    assert.deepEqual(await call("c1", "/match", { m: "POST" }), { none: true });
    assert.equal((await call("c1", "/match", { m: "POST", ignore: "1" })).status, 200);
  });
  await test("an answer without a body comes back without one, its status and headers kept; the mark for it is neither the app's to see nor to set; one with a body is as it was", async () => {
    const mark = "x-openpolsia-empty";
    const raw = async (key: string, o: Record<string, string> = {}) => {
      const r = await call("c1", "/raw", { key, ...o });
      assert.ok(!(mark in r.headers), key);
      return r;
    };
    for (const [key, s, h] of [["https://site.example/gone", "404", { "x-why": "gone" }], ["https://site.example/moved", "301", { location: "/new" }], ["https://site.example/marked", "404", { [mark]: "0" }]] as const) {
      await call("c1", "/put", { key, s, h: JSON.stringify(h) });
      const r = await raw(key);
      assert.deepEqual([r.status, r.noBody, r.text, r.headers.etag, r.headers["cache-control"]], [Number(s), true, "", '"e1"', "public, max-age=300"], key);
      for (const [k, v] of Object.entries(h)) if (k !== mark) assert.equal(r.headers[k], v);
    }
    assert.equal((await raw("https://site.example/gone", { h: '{"if-none-match":"\\"e1\\""}' })).status, 304);
    // With a body, also when the app sets the mark itself, and an empty text
    for (const [key, v, h] of [["https://site.example/a", "hello", {}], ["https://site.example/b", "hello", { [mark]: "1" }], ["https://site.example/c", "", { [mark]: "1" }]] as const) {
      await call("c1", "/put", { key, v, h: JSON.stringify({ "x-own": "1", ...h }) });
      const r = await raw(key);
      assert.deepEqual([r.status, r.noBody, r.text, r.headers["x-own"], r.headers["content-type"]], [200, false, v, "1", "text/x-test"], key);
    }
  });
} finally {
  await mf.dispose();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
