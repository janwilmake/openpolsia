// How browsers keep an app's files (file-tag.ts): a static app, a worker's
// assets folder (before the code and env.ASSETS), images, and the helper's
// serveFiles in the sandbox (runtime r41 and on). Asked again each time
// (max-age=0, must-revalidate), a strong ETag of what is sent, a 304
// without a body for a visitor who has it (GET and HEAD), a new ETag only
// for a file a deploy changed; what an app's own code says wins, and a page
// the app changes after serveFiles is never a 304. A deploy shows at once:
// never a new page with the CSS the browser kept from before.
// The app code really runs (Node imports the generated modules); the Worker
// Loader is a fake (scripts/app-fakes.ts).
// Run: node scripts/check.mjs app-files-cache
import assert from "node:assert/strict";
import { fakeCompany } from "./app-fakes";
import { FILE_CACHE, FILE_CACHE_FRONT, fileTag, notModified } from "../src/capabilities/hosting/file-tag";
import { asksToBeKept } from "../src/capabilities/hosting/app-edge";
import { RUNTIME_VERSION } from "../src/capabilities/hosting/app-runtime";
import { FROZEN, RUNTIMES } from "../src/capabilities/hosting/runtimes/index";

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

type Files = Record<string, string>;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function company(runtime?: string) {
  const c = fakeCompany(runtime ? { runtimes: { ...RUNTIMES, current: runtime, builds: FROZEN } } : {});
  const deploy = async (name: string, files: Files, goLive = false) => {
    for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
    const out = (await c.apps.deploy({ name, goLive }, "acme")) as any;
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  const get = async (name: string, path: string, headers: Record<string, string> = {}, method = "GET", env: "preview" | "production" = "preview") => {
    const r = await c.apps.serve(name, env, new Request(`https://${name}--acme.openpolsia.app${path}`, { method, headers }));
    const res = r.response;
    return { status: res.status, etag: res.headers.get("etag"), cc: res.headers.get("cache-control"), type: res.headers.get("content-type"), text: await res.text(), headers: res.headers, error: r.error };
  };
  return { c, deploy, get };
}

await test("file-tag: a strong ETag of the content, the same for the same text or bytes; If-None-Match strong, weak (Cloudflare's compression), in a list, *; another tag is no 304", async () => {
  const t = await fileTag("body{color:red}", "v1\u0000style.css");
  assert.match(t, /^"[0-9a-f]{32}"$/);
  assert.equal(await fileTag("body{color:red}"), t, "the same content, the same tag");
  assert.notEqual(await fileTag("body{color:blue}"), t);
  assert.equal(await fileTag(new TextEncoder().encode("body{color:red}") as Uint8Array<ArrayBuffer>), t, "bytes as text");
  const req = (inm?: string) => new Request("https://x.example/", inm ? { headers: { "if-none-match": inm } } : {});
  for (const inm of [t, "W/" + t, `"other", ${t}`, "*"]) {
    const r = notModified(req(inm), t)!;
    assert.equal(r?.status, 304, inm);
    assert.equal(r.body, null);
    assert.equal(r.headers.get("etag"), t);
    assert.equal(r.headers.get("cache-control"), FILE_CACHE);
  }
  for (const inm of [undefined, '"other"', t.slice(1, -1), ""]) assert.equal(notModified(req(inm), t), null, String(inm));
  assert.equal(notModified(req(t), t, FILE_CACHE_FRONT)!.headers.get("cache-control"), FILE_CACHE_FRONT);
});

await test("the cache in front keeps what goes through an app's code a minute (s-maxage), never what a browser may not keep", () => {
  assert.equal(FILE_CACHE, "public, max-age=0, must-revalidate");
  assert.equal(asksToBeKept(new Headers({ "cache-control": FILE_CACHE_FRONT })), true);
  assert.equal(asksToBeKept(new Headers({ "cache-control": FILE_CACHE })), false);
});

await test("a static app: max-age=0, must-revalidate and an ETag on pages, CSS, JS and images; a 304 without a body for GET and HEAD; a 404 page has none", async () => {
  const { c, deploy, get } = company();
  try {
    await deploy("site", { "index.html": "<link rel=stylesheet href=style.css><h1>Hi</h1>", "style.css": "h1{color:red}", "app.js": "console.log(1)", "logo.png": PNG, "404.html": "<h1>Gone</h1>" });
    for (const path of ["/", "/style.css", "/app.js", "/logo.png"]) {
      const first = await get("site", path);
      assert.equal(first.status, 200, path);
      assert.equal(first.cc, FILE_CACHE, path);
      assert.match(first.etag || "", /^"[0-9a-f]{32}"$/, path);
      assert.ok(first.text.length > 0);
      const again = await get("site", path, { "if-none-match": first.etag! });
      assert.deepEqual([again.status, again.text, again.etag, again.cc], [304, "", first.etag, FILE_CACHE], path);
      assert.equal((await get("site", path, { "if-none-match": "W/" + first.etag }, "HEAD")).status, 304, path);
      assert.equal((await get("site", path, { "if-none-match": '"stale"' })).status, 200, path);
    }
    const img = await get("site", "/logo.png");
    assert.equal(img.type, "image/png");
    const part = await get("site", "/logo.png", { range: "bytes=0-3" });
    assert.deepEqual([part.status, part.etag, part.text.length], [206, img.etag, 4]);
    const missing = await get("site", "/nope", { "if-none-match": "*" });
    assert.deepEqual([missing.status, missing.etag, missing.text], [404, null, "<h1>Gone</h1>"]);
  } finally {
    c.cleanup();
  }
});

await test("a deploy: the changed file gets a new ETag at once (the old one is a 200 with the new content), an unchanged file keeps its own; live has the preview's", async () => {
  const { c, deploy, get } = company();
  try {
    await deploy("site", { "index.html": "<link rel=stylesheet href=style.css><h1>Hi</h1>", "style.css": "h1{color:red}" }, true);
    const page = await get("site", "/", {}, "GET", "production");
    const css = await get("site", "/style.css", {}, "GET", "production");
    assert.equal((await get("site", "/style.css", {}, "GET", "preview")).etag, css.etag, "the live version is the preview's files");
    await deploy("site", { "style.css": "h1{color:blue}" }, true);
    const css2 = await get("site", "/style.css", { "if-none-match": css.etag! }, "GET", "production");
    assert.deepEqual([css2.status, css2.text], [200, "h1{color:blue}"]);
    assert.notEqual(css2.etag, css.etag);
    assert.equal((await get("site", "/style.css", { "if-none-match": css2.etag! }, "GET", "production")).status, 304);
    const page2 = await get("site", "/", { "if-none-match": page.etag! }, "GET", "production");
    assert.deepEqual([page2.status, page2.etag], [304, page.etag], "index.html didn't change");
  } finally {
    c.cleanup();
  }
});

const WRANGLER = `name = "demo"
main = "src/index.js"
compatibility_date = "2025-06-01"

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api/*"]
`;
const WORKER = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/asset") return env.ASSETS.fetch(new Request(new URL("/app.css", url), { headers: request.headers }));
    if (url.pathname === "/api/own") return new Response("own", { headers: { "cache-control": "public, max-age=600", etag: '"mine"' } });
    return new Response("worker " + url.pathname);
  }
};`;

await test("a worker's assets folder: before the code as a static app; env.ASSETS as Cloudflare's (an ETag, a 304 when the request has it, a minute in the cache in front); the app's own Cache-Control and ETag stay its own", async () => {
  const { c, deploy, get } = company();
  try {
    await deploy("shop", { "wrangler.toml": WRANGLER, "src/index.js": WORKER, "public/index.html": "<h1>shop</h1>", "public/app.css": "h1{color:red}", "public/logo.png": PNG });
    const css = await get("shop", "/app.css");
    assert.deepEqual([css.status, css.cc, css.text], [200, FILE_CACHE, "h1{color:red}"]);
    assert.equal((await get("shop", "/app.css", { "if-none-match": css.etag! })).status, 304);
    const logo = await get("shop", "/logo.png");
    assert.equal((await get("shop", "/logo.png", { "if-none-match": logo.etag! })).status, 304);
    const via = await get("shop", "/api/asset");
    assert.deepEqual([via.status, via.cc, via.etag, via.text], [200, FILE_CACHE_FRONT, css.etag, "h1{color:red}"], "the same file, the same ETag");
    const viaSame = await get("shop", "/api/asset", { "if-none-match": css.etag! });
    assert.deepEqual([viaSame.status, viaSame.text, viaSame.cc], [304, "", FILE_CACHE_FRONT]);
    const own = await get("shop", "/api/own", { "if-none-match": '"mine"' });
    assert.deepEqual([own.status, own.cc, own.etag, own.text], [200, "public, max-age=600", '"mine"', "own"], "the app's answer as it is");
  } finally {
    c.cleanup();
  }
});

const ROUTER = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/direct.css") return env.ASSETS.fetch(new Request(new URL("/app.css", url), { headers: request.headers }));
    // As AI-written apps do: the file when there is one, else the router
    const a = await env.ASSETS.fetch(request);
    if (a.ok) return a;
    return new Response("router " + a.status, { status: 404 });
  }
};`;

await test("env.ASSETS before r41: the ETag and max-age=0 but never a 304, so an app that takes only ok answers as files still gets the file; from r41 on a 304, as Cloudflare's binding", async () => {
  for (const runtime of ["r40", RUNTIME_VERSION]) {
    const { c, deploy, get } = company(runtime);
    try {
      await deploy("old", { "wrangler.toml": WRANGLER.replace('run_worker_first = ["/api/*"]', "run_worker_first = true"), "src/index.js": ROUTER, "public/app.css": "h1{color:red}" });
      const css = await get("old", "/app.css");
      assert.deepEqual([css.status, css.cc, css.text], [200, FILE_CACHE_FRONT, "h1{color:red}"], runtime);
      assert.match(css.etag || "", /^"[0-9a-f]{32}"$/);
      const direct = await get("old", "/direct.css", { "if-none-match": css.etag! });
      if (runtime === "r40") {
        assert.deepEqual([direct.status, direct.text], [200, "h1{color:red}"], runtime);
        const routed = await get("old", "/app.css", { "if-none-match": css.etag! });
        assert.deepEqual([routed.status, routed.text], [200, "h1{color:red}"], "the returning visitor gets the file, not the router's 404");
      } else assert.deepEqual([direct.status, direct.text, direct.etag], [304, "", css.etag], runtime);
    } finally {
      c.cleanup();
    }
  }
});

await test("a file saved as text before its type was binary (an .ico): an ETag and a 304 too", async () => {
  const { c, deploy, get } = company();
  try {
    await deploy("site", { "index.html": "<h1>Hi</h1>", "favicon.ico": "not base64 ~~~" });
    const ico = await get("site", "/favicon.ico");
    assert.deepEqual([ico.status, ico.text, ico.cc], [200, "not base64 ~~~", FILE_CACHE]);
    assert.match(ico.etag || "", /^"[0-9a-f]{32}"$/);
    assert.deepEqual([(await get("site", "/favicon.ico", { "if-none-match": ico.etag! })).status, (await get("site", "/favicon.ico", {}, "HEAD")).text], [304, ""]);
  } finally {
    c.cleanup();
  }
});

const HELPER = `import { serveFiles } from "./__openpolsia.js";
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/changed") {
      // A page the app changes (a CMS): the file's headers copied, ETag and all
      const res = serveFiles(new Request(new URL("/", url), { headers: request.headers }));
      if (res.status !== 200) return res;
      const headers = new Headers(res.headers);
      headers.set("cache-control", "no-cache");
      return new Response((await res.text()).replace("{{n}}", url.searchParams.get("n") || "0"), { headers });
    }
    if (url.pathname === "/style.css" && url.searchParams.has("cc")) {
      const res = serveFiles(request);
      res.headers.set("cache-control", "public, max-age=3600");
      return res;
    }
    if (url.pathname === "/style.css" && url.searchParams.has("tag")) {
      const res = serveFiles(request);
      res.headers.set("etag", '"app-own"');
      return res;
    }
    return serveFiles(request);
  }
};`;

await test(`serveFiles (${RUNTIME_VERSION}): an ETag, asked again each time, a minute in the cache in front; a 304 only when the app answers with serveFiles' own response; a page it changed is sent whole; its own Cache-Control and ETag win`, async () => {
  const { c, deploy, get } = company();
  try {
    await deploy("cms", { "index.js": HELPER, "index.html": "<h1>{{n}}</h1>", "style.css": "h1{color:red}", "404.html": "<h1>Gone</h1>" });
    const css = await get("cms", "/style.css");
    assert.deepEqual([css.status, css.cc, css.text], [200, FILE_CACHE_FRONT, "h1{color:red}"]);
    assert.match(css.etag || "", /^"[0-9a-z]+-[0-9a-z]+-[0-9a-z]+"$/);
    const same = await get("cms", "/style.css", { "if-none-match": css.etag! });
    assert.deepEqual([same.status, same.text, same.etag, same.cc], [304, "", css.etag, FILE_CACHE_FRONT]);
    assert.equal((await get("cms", "/style.css", { "if-none-match": "W/" + css.etag }, "HEAD")).status, 304);
    assert.equal((await get("cms", "/style.css", { "if-none-match": '"old"' })).status, 200);
    // The app's own Cache-Control on serveFiles' response: still a 304, with it
    const cc = await get("cms", "/style.css?cc", { "if-none-match": css.etag! });
    assert.deepEqual([cc.status, cc.cc], [304, "public, max-age=3600"]);
    // The app's own ETag: never our 304
    const tagged = await get("cms", "/style.css?tag", { "if-none-match": css.etag! });
    assert.deepEqual([tagged.status, tagged.etag, tagged.text], [200, '"app-own"', "h1{color:red}"]);
    // A page the app changed, with the file's ETag copied: sent whole each time
    const one = await get("cms", "/changed?n=1");
    assert.equal(one.text, "<h1>1</h1>");
    const two = await get("cms", "/changed?n=2", { "if-none-match": one.etag! });
    assert.deepEqual([two.status, two.text], [200, "<h1>2</h1>"]);
    const missing = await get("cms", "/nope", { "if-none-match": "*" });
    assert.deepEqual([missing.status, missing.etag, missing.text], [404, null, "<h1>Gone</h1>"]);
    // A deploy that changes the file: another ETag
    await deploy("cms", { "style.css": "h1{color:blue}" });
    const css2 = await get("cms", "/style.css", { "if-none-match": css.etag! });
    assert.deepEqual([css2.status, css2.text], [200, "h1{color:blue}"]);
    assert.notEqual(css2.etag, css.etag);
  } finally {
    c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
