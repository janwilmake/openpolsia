// Tests for a Cloudflare Worker repo deployed as it is (app-config.ts,
// app-assets.ts, their use in apps.ts deploy, app-serve.ts and the wrapper
// in app-runtime.ts): wrangler's assets (files before the code,
// run_worker_first, not_found_handling, env.ASSETS, browser modules served
// and never loaded as code), Durable Object bindings by their own names
// (and names that aren't object names), vars from wrangler and
// openpolsia.json, the clashes deploy refuses, a version deployed before
// served as before, an app that only redirects (openpolsia.json
// "redirect"), and promote not offering the openpolsia.app address to
// IndexNow while the app's own domain isn't live. The worker code really
// runs (Node imports the generated modules); the Worker Loader is a fake
// (scripts/app-fakes.ts).
// Run: npm run check:app-wrangler (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { fakeCompany } from "./app-fakes";
import { findAsset, notFoundAsset, workerFirst } from "../src/capabilities/hosting/app-assets";
import { appConfigOf, assetsIgnored, parseRedirect, readWrangler } from "../src/capabilities/hosting/app-config";
import { indexNowKey } from "../src/capabilities/hosting/app-seo";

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

async function deployed(files: Files, name = "demo", opts: Parameters<typeof fakeCompany>[0] = {}) {
  const c = fakeCompany(opts);
  for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
  const out = (await c.apps.deploy({ name }, "acme")) as any;
  const get = async (path: string, init: RequestInit = {}, env: "preview" | "production" = "preview") => {
    const r = await c.apps.serve(name, env, new Request(`https://${name}--acme.openpolsia.app${path}`, init));
    return { status: r.response.status, type: r.response.headers.get("content-type") || "", location: r.response.headers.get("location"), text: await r.response.text(), error: r.error, kind: r.kind };
  };
  return { c, out, get };
}

// A worker in src/ (TypeScript), its files in public/, as `wrangler init` makes it
const WORKER_TS = `export default {
  async fetch(request: Request, env: any): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/hello") return Response.json({ hello: env.GREETING, n: env.LIMIT });
    if (url.pathname === "/via-assets") return env.ASSETS.fetch(new Request(new URL("/app.js", url)));
    if (url.pathname === "/via-assets-img") { const r = await env.ASSETS.fetch(new Request(new URL("/logo.png", url))); return new Response(String((await r.arrayBuffer()).byteLength) + " " + r.headers.get("content-type")); }
    if (url.pathname === "/via-assets-missing") { const r = await env.ASSETS.fetch(new Request(new URL("/nope/x", url))); return new Response(r.status + " " + (await r.text()).slice(0, 20)); }
    return new Response("worker " + request.method + " " + url.pathname, { status: url.pathname === "/missing" ? 404 : 200 });
  }
};`;
const WRANGLER = `name = "demo"
main = "src/index.ts"
compatibility_date = "2025-06-01"

[assets]
directory = "./public"
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = ["/api/*", "!/api/docs/*"]

[vars]
GREETING = "hi"
LIMIT = 3

[[kv_namespaces]]
binding = "CACHE"
id = "abc"
`;
const PUBLIC: Files = {
  "public/index.html": "<h1>spa</h1>",
  "public/about.html": "<h1>about</h1>",
  "public/app.js": 'import { x } from "./lib.js";\nimport confetti from "https://esm.sh/canvas-confetti";\nexport const y = x;\n',
  "public/lib.js": "export const x = 1;\n",
  "public/logo.png": PNG,
  "public/api/docs/index.html": "<h1>docs</h1>",
  "public/robots.txt": "User-agent: *\nAllow: /\n"
};

// ---------- Pure parts ----------

await test("findAsset / notFoundAsset / workerFirst: Cloudflare's matching, not_found_handling and run_worker_first", () => {
  const files = new Set(["public/index.html", "public/about.html", "public/blog/index.html", "public/blog/404.html", "public/404.html", "public/a b.txt"]);
  const has = (p: string) => files.has(p);
  const a = { dir: "public" };
  assert.equal(findAsset("/", a, has), "public/index.html");
  assert.equal(findAsset("/about", a, has), "public/about.html");
  assert.equal(findAsset("/about.html", a, has), "public/about.html");
  assert.equal(findAsset("/blog/", a, has), "public/blog/index.html");
  assert.equal(findAsset("/blog", a, has), "public/blog/index.html");
  assert.equal(findAsset("/a%20b.txt", a, has), "public/a b.txt");
  assert.equal(findAsset("/nope", a, has), null);
  assert.equal(findAsset("/%E0%A4%A", a, has), null, "a path that doesn't decode");
  assert.deepEqual(notFoundAsset("/blog/x/y", { dir: "public", notFound: "404-page" }, has), { path: "public/blog/404.html", status: 404 });
  assert.deepEqual(notFoundAsset("/x", { dir: "public", notFound: "404-page" }, has), { path: "public/404.html", status: 404 });
  assert.deepEqual(notFoundAsset("/x/y", { dir: "public", notFound: "single-page-application" }, has), { path: "public/index.html", status: 200 });
  assert.equal(notFoundAsset("/x", { dir: "public" }, has), null);
  assert.equal(findAsset("/", { dir: "" }, (p) => p === "index.html"), "index.html");
  assert.equal(workerFirst({ first: true }, "/x"), true);
  assert.equal(workerFirst({}, "/x"), false);
  assert.equal(workerFirst({ first: ["/api/*", "!/api/docs/*"] }, "/api/users"), true);
  assert.equal(workerFirst({ first: ["/api/*", "!/api/docs/*"] }, "/api/docs/x"), false);
  assert.equal(workerFirst({ first: ["/api/*"] }, "/apix"), false);
  assert.equal(workerFirst({ first: ["/a.b"] }, "/axb"), false, "a dot is a dot");
});

await test("the wrangler config: TOML and JSON with comments, assets, Durable Object bindings, vars; openpolsia.json wins; what isn't set up is named", () => {
  const toml = readWrangler(new Map([["wrangler.toml", WRANGLER]]));
  assert.ok(toml && "data" in toml && toml.data.assets.directory === "./public");
  const jsonc = readWrangler(new Map([["wrangler.jsonc", '{\n // c\n "durable_objects": {"bindings": [{"name": "ROOMS", "class_name": "Room"},]},\n}']]));
  assert.ok(jsonc && "data" in jsonc && jsonc.data.durable_objects.bindings[0].name === "ROOMS");
  assert.match((readWrangler(new Map([["wrangler.toml", "name = "]])) as any).error, /wrangler\.toml doesn't parse/);
  const have = new Map(Object.entries({ "wrangler.toml": WRANGLER, "src/index.ts": WORKER_TS, ...PUBLIC }));
  const c = appConfigOf(have, { vars: { GREETING: "hello" }, objects: { ROOM: "Room" } }, { worker: true }) as any;
  assert.deepEqual(c.config.assets, { dir: "public", notFound: "single-page-application", first: ["/api/*", "!/api/docs/*"], binding: "ASSETS" });
  assert.deepEqual(c.config.vars, { GREETING: "hello", LIMIT: 3 });
  assert.deepEqual(c.config.objects, { ROOM: "Room" });
  assert.deepEqual(c.config.kv, ["CACHE"]);
  const err = (o: Files, settings: any = null) => (appConfigOf(new Map(Object.entries(o)), settings, { worker: true }) as any).error;
  assert.match(err({ "wrangler.toml": '[assets]\ndirectory = "./dist"' }), /"dist" has no files/);
  assert.match(err({ "wrangler.toml": '[assets]\nbinding = "ASSETS"' }), /needs "directory"/);
  assert.match(err({ "wrangler.toml": '[assets]\ndirectory = "../x"' }), /inside the app folder/);
  assert.match(err({ "wrangler.toml": '[assets]\ndirectory = "p"\nnot_found_handling = "spa"', "p/a": "x" }), /not_found_handling/);
  assert.match(err({ "wrangler.toml": '[[durable_objects.bindings]]\nname = "X"\nclass_name = "Y"\nscript_name = "other"' }), /another worker/);
  assert.match(err({}, { vars: { "a-b": "x" } }), /isn't a name for env/);
  assert.match(err({}, { vars: { BIG: "x".repeat(6000) } }), /over 5 KB/);
  assert.deepEqual(parseRedirect("https://www.example.com/", "f"), { value: "https://www.example.com" });
  assert.deepEqual(parseRedirect("https://example.com/blog/", "f"), { value: "https://example.com/blog" });
  assert.match((parseRedirect("http://example.com", "f") as any).error, /https/);
  assert.match((parseRedirect("https://example.com/?a=1", "f") as any).error, /query/);
});

await test(".assetsignore: names anywhere, /anchored, dir/, * and **", () => {
  const ig = (rel: string, ...lines: string[]) => assetsIgnored(rel, lines);
  assert.equal(ig("_worker.js/index.js", "_worker.js"), true);
  assert.equal(ig("a/b/secret.txt", "secret.txt"), true);
  assert.equal(ig("a/secret.txt", "/secret.txt"), false);
  assert.equal(ig("secret.txt", "/secret.txt"), true);
  assert.equal(ig("src/x.ts", "src/"), true);
  assert.equal(ig("src", "src/"), false, "dir/ is only a folder");
  assert.equal(ig("a/x.map", "*.map"), true);
  assert.equal(ig("a/b/c.map", "a/**/*.map"), true);
  assert.equal(ig("ab.map", "a.map"), false);
});

// ---------- Assets before the code ----------

await test("assets: the folder's files before the code, a browser module served (never loaded as code), run_worker_first, a single-page app's page loads, other methods to the code; the source stays hidden", async () => {
  const t = await deployed({ "wrangler.toml": WRANGLER, "src/index.ts": WORKER_TS, ...PUBLIC });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.assets, /^public\/ is served before the code/);
    assert.ok(t.out.config.env.includes("ASSETS: the assets (ASSETS.fetch(request))"));
    assert.ok(t.out.config.env.includes("GREETING: var"));
    assert.match(t.out.config.env.join(" "), /CACHE: KV namespace/);
    const home = await t.get("/");
    assert.equal(home.text, "<h1>spa</h1>");
    assert.equal(home.kind, "static", "no code ran");
    assert.equal((await t.get("/about")).text, "<h1>about</h1>");
    const js = await t.get("/app.js");
    assert.equal(js.status, 200);
    assert.match(js.type, /^application\/javascript/);
    assert.match(js.text, /esm\.sh\/canvas-confetti/, "a browser module with an https import deployed and served");
    const img = await t.get("/logo.png");
    assert.equal(img.status, 200);
    assert.equal(img.type, "image/png");
    // The code: run_worker_first's paths, paths without a file, other methods
    assert.deepEqual(JSON.parse((await t.get("/api/hello")).text), { hello: "hi", n: 3 });
    assert.equal((await t.get("/api/docs/")).text, "<h1>docs</h1>", "a ! pattern: the file first");
    assert.equal((await t.get("/missing")).text, "worker GET /missing");
    assert.equal((await t.get("/", { method: "POST", body: "x" })).text, "worker POST /");
    // A single-page app: a page load of a path without a file gets index.html; a fetch the code
    assert.equal((await t.get("/some/route", { headers: { "sec-fetch-mode": "navigate" } })).text, "<h1>spa</h1>");
    assert.equal((await t.get("/some/route")).text, "worker GET /some/route");
    // The source and the settings are never files
    for (const p of ["/src/index.ts", "/wrangler.toml", "/public/index.html"]) assert.match((await t.get(p)).text, /^worker GET/, p);
    // The app's own robots.txt (in the folder) wins over ours (live: a preview's says noindex)
    assert.equal((t.c.apps.promote("demo", "acme") as any).live, true);
    assert.equal((await t.get("/robots.txt", {}, "production")).text, PUBLIC["public/robots.txt"]);
    // env.ASSETS: a file, an image, and a missing path (the single-page app's index.html)
    assert.match((await t.get("/via-assets")).text, /canvas-confetti/);
    assert.equal((await t.get("/via-assets-img")).text, `${Buffer.from(PNG, "base64").length} image/png`);
    assert.equal((await t.get("/via-assets-missing")).text, "200 <h1>spa</h1>");
    // The browser modules weren't given to the sandbox as code
    const modules = Object.keys(t.c.calls.at(-1)?.code?.modules || {});
    assert.ok(modules.includes("__openpolsia/entry.js"), modules.join(","));
    assert.ok(!modules.includes("public/app.js") && !modules.includes("public/lib.js"), modules.join(","));
  } finally {
    t.c.cleanup();
  }
});

await test("assets: a folder that is the app folder itself serves everything but the code and settings; run_worker_first true sends all to the code", async () => {
  const t = await deployed({
    "wrangler.json": JSON.stringify({ main: "worker.js", assets: { directory: ".", not_found_handling: "404-page" } }),
    "worker.js": 'import { page } from "./lib/page.js";\nexport default { fetch: (r) => new Response(page(new URL(r.url).pathname)) };',
    "lib/page.js": "export const page = (p) => 'code ' + p;",
    "index.html": "<h1>home</h1>",
    "widget.js": "export const w = 1;",
    "404.html": "<h1>not here</h1>"
  });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.equal((await t.get("/")).text, "<h1>home</h1>");
    assert.equal((await t.get("/widget.js")).text, "export const w = 1;", "a browser module the code doesn't import");
    assert.equal((await t.get("/worker.js")).text, "code /worker.js", "the entry: code, never a file");
    assert.equal((await t.get("/lib/page.js")).text, "code /lib/page.js", "a module it imports: never a file");
    assert.equal((await t.get("/wrangler.json")).text, "code /wrangler.json");
    assert.equal((await t.get("/nope")).text, "code /nope", "with code, a path without a file goes to the code (404-page is for no code)");
  } finally {
    t.c.cleanup();
  }
  const first = await deployed({ "wrangler.toml": 'main = "index.js"\n[assets]\ndirectory = "public"\nrun_worker_first = true', "index.js": "export default { fetch: (r) => new Response('code ' + new URL(r.url).pathname) };", "public/index.html": "x" });
  try {
    assert.equal((await first.get("/")).text, "code /");
  } finally {
    first.c.cleanup();
  }
});

await test("assets without code: a static app from the folder, with 404-page and the sitemap of its pages", async () => {
  const t = await deployed({
    "wrangler.toml": 'name = "site"\n[assets]\ndirectory = "./dist"\nnot_found_handling = "404-page"',
    "dist/index.html": "<h1>home</h1>",
    "dist/docs/index.html": "<h1>docs</h1>",
    "dist/404.html": "<h1>gone</h1>",
    "dist/app.js": "export const a = 1;",
    "README.md": "readme"
  });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.equal(t.out.kind, "static");
    assert.equal((await t.get("/")).text, "<h1>home</h1>");
    assert.equal((await t.get("/docs/")).text, "<h1>docs</h1>");
    assert.equal((await t.get("/app.js")).text, "export const a = 1;");
    const gone = await t.get("/README.md");
    assert.equal(gone.status, 404);
    assert.equal(gone.text, "<h1>gone</h1>", "outside the folder: not a file");
    assert.equal((t.c.apps.promote("demo", "acme") as any).live, true);
    const sitemap = await t.get("/sitemap.xml", {}, "production");
    assert.match(sitemap.text, /<loc>https:\/\/demo--acme\.openpolsia\.app\/<\/loc>/);
    assert.match(sitemap.text, /\/docs\/<\/loc>/);
    assert.doesNotMatch(sitemap.text, /dist|404/);
  } finally {
    t.c.cleanup();
  }
});

await test("a version deployed before (no stored settings) is served as then: no files before the code, env.ASSETS and vars absent", async () => {
  const t = await deployed({ "wrangler.toml": WRANGLER, "src/index.ts": WORKER_TS, ...PUBLIC });
  try {
    t.c.sql.exec("UPDATE app_version SET config = NULL");
    t.c.apps.recordsChanged();
    assert.equal((await t.get("/")).text, "worker GET /");
    assert.equal((await t.get("/logo.png")).text, "worker GET /logo.png");
    assert.equal((await t.get("/public/logo.png")).type, "image/png", "images first, by their path in the app, as before");
    assert.deepEqual(JSON.parse((await t.get("/api/hello")).text), {}, "no vars");
    // The same files again: a new version (with its settings), not "unchanged"
    const again = (await t.c.apps.deploy({ name: "demo" }, "acme")) as any;
    assert.notEqual(again.unchanged, true);
    assert.equal((await t.get("/")).text, "<h1>spa</h1>");
  } finally {
    t.c.cleanup();
  }
});

await test("assets: a framework's server bundle in the assets folder (.assetsignore, _worker.js) is code, never a file; run_worker_first can't be passed by an encoded path; a paused app (one that needs the card, without one) serves no assets", async () => {
  const t = await deployed({
    "wrangler.jsonc": JSON.stringify({ main: "./dist/_worker.js/index.js", assets: { directory: "./dist", binding: "ASSETS", run_worker_first: ["/admin/*"] } }),
    "dist/_worker.js/index.js": 'import { render } from "./chunks/render.js";\nexport default { fetch: (r) => new Response(render(new URL(r.url).pathname)) };',
    "dist/_worker.js/chunks/render.js": "export const render = (p) => 'ssr ' + p;",
    "dist/.assetsignore": "_worker.js\n_routes.json\nprivate/\n",
    "dist/_routes.json": "{}",
    "dist/private/notes.txt": "secret",
    "dist/admin/secret.html": "<h1>admin</h1>",
    "dist/index.html": "<h1>home</h1>",
    "dist/_headers": "/*\n  X-Frame-Options: DENY"
  });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.notes.join(" "), /_headers in the assets folder is not applied/);
    assert.equal((await t.get("/")).text, "<h1>home</h1>");
    for (const p of ["/_worker.js/index.js", "/_worker.js/chunks/render.js", "/_routes.json", "/private/notes.txt", "/.assetsignore"]) assert.equal((await t.get(p)).text, "ssr " + p, p);
    assert.equal((await t.get("/admin/secret.html")).text, "ssr /admin/secret.html");
    for (const p of ["/admin%2Fsecret.html", "/%61dmin/secret.html"]) assert.match((await t.get(p)).text, /^ssr /, p);
  } finally {
    t.c.cleanup();
  }
  const paused = await deployed({ "wrangler.toml": 'main = "index.js"\n[assets]\ndirectory = "public"', "index.js": "export default { fetch: () => new Response('code') };", "public/index.html": "<h1>x</h1>", "openpolsia.json": '{"email": true}' });
  try {
    assert.equal((await paused.get("/")).text, "<h1>x</h1>");
    // The plan ends (the tier is cached: drop it)
    (paused.c.apps as any).o.isPaid = async () => false;
    (paused.c.apps as any).paidCache = null;
    paused.c.apps.recordsChanged();
    const r = await paused.get("/");
    assert.equal(r.status, 503);
    assert.match(r.text, /App paused/);
  } finally {
    paused.c.cleanup();
  }
});

await test("the website without assets, as before: a missing page with ?email gets its 404.html (404), a page with ?email the notice", async () => {
  const t = await deployed({ "index.html": "<h1>home</h1>", "404.html": "<h1>gone</h1>" }, "site");
  try {
    const miss = await t.get("/missing?email=a@b.c");
    assert.equal(miss.status, 404);
    assert.equal(miss.text, "<h1>gone</h1>");
    assert.match((await t.get("/?email=a@b.c")).text, /This form can't be sent/);
  } finally {
    t.c.cleanup();
  }
});

// ---------- Durable Object bindings and vars ----------

const DO_APP = `import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async add(n) { const v = ((await this.ctx.storage.get("n")) || 0) + n; await this.ctx.storage.put("n", v); return v; }
  async fetch(request) { return new Response("counter " + new URL(request.url).pathname); }
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const name = url.searchParams.get("name") || "a";
    if (url.pathname === "/add") return Response.json({ n: await env.COUNTER.get(env.COUNTER.idFromName(name)).add(1), same: env.COUNTER === env.OBJECTS.Counter });
    if (url.pathname === "/fetch") return env.COUNTER.getByName(name).fetch("https://x/hi");
    if (url.pathname === "/unique") { const id = env.COUNTER.newUniqueId(); return Response.json({ id: id.toString(), n: await env.COUNTER.get(id).add(5), again: await env.COUNTER.get(env.COUNTER.idFromString(id.toString())).add(1) }); }
    if (url.pathname === "/env") return Response.json({ domain: env.DOMAIN, flags: env.FLAGS, keys: Object.keys(env).filter((k) => !k.startsWith("__")).sort() });
    return new Response("ok");
  }
};`;

await test("Durable Object bindings by their own names (env.COUNTER is env.OBJECTS.Counter): idFromName with any text, getByName, newUniqueId and idFromString; vars as plain env values", async () => {
  const t = await deployed({
    "index.js": DO_APP,
    "wrangler.toml": 'name = "demo"\nmain = "index.js"\n[[durable_objects.bindings]]\nname = "COUNTER"\nclass_name = "Counter"\n\n[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["Counter"]\n\n[vars]\nDOMAIN = "short.example"\nFLAGS = { beta = true }',
    "openpolsia.json": '{"vars": {"DOMAIN": "go.example"}}'
  });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.ok(t.out.config.env.includes("COUNTER: Durable Object Counter (also env.OBJECTS.Counter)"), JSON.stringify(t.out.config));
    assert.deepEqual(JSON.parse((await t.get("/add?name=a")).text), { n: 1, same: true });
    assert.deepEqual(JSON.parse((await t.get("/add?name=a")).text), { n: 2, same: true });
    // Names Cloudflare takes that aren't object names here: the same object each time
    const odd = encodeURIComponent("user@example.com/path:1");
    assert.equal(JSON.parse((await t.get(`/add?name=${odd}`)).text).n, 1);
    assert.equal(JSON.parse((await t.get(`/add?name=${odd}`)).text).n, 2);
    assert.equal(JSON.parse((await t.get(`/add?name=${encodeURIComponent("other@example.com")}`)).text).n, 1);
    assert.equal((await t.get("/fetch?name=b")).text, "counter /hi");
    const u = JSON.parse((await t.get("/unique")).text);
    assert.match(u.id, /^[0-9a-f]{64}$/);
    assert.deepEqual([u.n, u.again], [5, 6]);
    const env = JSON.parse((await t.get("/env")).text);
    assert.equal(env.domain, "go.example", "openpolsia.json wins");
    assert.deepEqual(env.flags, { beta: true }, "a JSON var");
    assert.ok(env.keys.includes("COUNTER") && env.keys.includes("OBJECTS"));
  } finally {
    t.c.cleanup();
  }
});

await test("deploy refuses: a binding to a class the entry doesn't export, env names used twice or OpenPolsia's own, a var that is also a secret, redirect with code", async () => {
  const bad = async (files: Files) => (await deployed(files)).out.error as string;
  const base = 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\nexport default { fetch: () => new Response("x") };';
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"objects": {"ROOMS": "Room"}}' }), /binds env\.ROOMS to the Durable Object class Room, but index\.js doesn't export it/);
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"objects": {"X": "Counter"}, "vars": {"X": "1"}}' }), /env\.X is both a var and a Durable Object binding/);
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"vars": {"FILES": "x"}}' }), /env\.FILES \(a var\) is a name OpenPolsia sets itself/);
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"vars": {"RESEND_KEY": "x"}, "email": true}' }), /env\.RESEND_KEY/);
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"redirect": "https://example.com"}' }), /"redirect"/);
  assert.match(await bad({ "index.js": base, "openpolsia.json": '{"vars": {"A": "1"}, "nope": 1}' }), /unknown keys \(nope\)/);
  // A re-export counts as exported
  const ok = await deployed({ "index.js": 'export { Counter } from "./counter.js";\nexport default { fetch: () => new Response("x") };', "counter.js": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}', "openpolsia.json": '{"objects": {"C": "Counter"}}' });
  try {
    assert.equal(ok.out.error, undefined, ok.out.error);
  } finally {
    ok.c.cleanup();
  }
  // A var with a secret's name
  const c = fakeCompany();
  try {
    c.sql.exec("INSERT INTO company_secret (name, value_enc, created_at, updated_at) VALUES ('API_KEY', 'x', '2026-01-01', '2026-01-01')");
    c.write("apps/demo/index.js", base);
    c.write("apps/demo/openpolsia.json", '{"secrets": ["API_KEY"], "vars": {"API_KEY": "x"}}');
    assert.match(((await c.apps.deploy({ name: "demo" }, "acme")) as any).error, /env\.API_KEY is both a var and a secret/);
  } finally {
    c.cleanup();
  }
});

await test("a jurisdiction is never ignored: deploy refuses it on D1 and R2, notes jurisdiction() in the code, and the call throws when it asks for a region", async () => {
  const bad = async (files: Files) => (await deployed(files)).out.error as string;
  const plain = 'export default { fetch: () => new Response("x") };';
  assert.match(await bad({ "index.js": plain, "wrangler.toml": 'main = "index.js"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "x"\njurisdiction = "eu"' }), /D1 database DB in wrangler\.toml asks for jurisdiction "eu".*can't keep data in one region yet/);
  assert.match(await bad({ "index.js": plain, "wrangler.json": '{"main": "index.js", "r2_buckets": [{"binding": "MEDIA", "bucket_name": "media", "jurisdiction": "eu"}]}' }), /R2 bucket MEDIA in wrangler\.json asks for jurisdiction "eu"/);
  const t = await deployed({
    "index.js": DO_APP.replace('if (url.pathname === "/fetch")', `if (url.pathname === "/eu" || url.pathname === "/euid" || url.pathname === "/none") {
      try {
        if (url.pathname === "/euid") env.COUNTER.newUniqueId({ jurisdiction: "eu" });
        const ns = url.pathname === "/eu" ? env.COUNTER.jurisdiction("eu") : env.COUNTER.jurisdiction(undefined);
        return Response.json({ n: await ns.get(ns.idFromName("j")).add(1) });
      } catch (e) { return Response.json({ error: String(e.message) }); }
    }
    if (url.pathname === "/fetch")`),
    "openpolsia.json": '{"objects": {"COUNTER": "Counter"}}'
  });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(JSON.stringify(t.out), /calls jurisdiction\(\) on Durable Objects/);
    assert.match(JSON.parse((await t.get("/eu")).text).error, /can't keep Durable Objects in one region yet/);
    assert.match(JSON.parse((await t.get("/euid")).text).error, /can't keep Durable Objects in one region yet/);
    assert.equal(JSON.parse((await t.get("/none")).text).n, 1, "no region asked: the first write, so the refused calls stored nothing");
  } finally {
    t.c.cleanup();
  }
  const quiet = await deployed({ "index.js": DO_APP, "openpolsia.json": '{"objects": {"COUNTER": "Counter"}}' });
  try {
    assert.ok(!/jurisdiction/.test(JSON.stringify(quiet.out)), "no note without the call");
  } finally {
    quiet.c.cleanup();
  }
});

// ---------- Redirects ----------

await test('"redirect": an app with only openpolsia.json sends every request on (301 for GET, 308 otherwise), path and query kept; never to its own host', async () => {
  const t = await deployed({ "openpolsia.json": '{"redirect": "https://www.example.com/"}' }, "old");
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.equal(t.out.kind, "static");
    assert.match(t.out.config.redirect, /^Every request goes on to https:\/\/www\.example\.com \(301/);
    const r = await t.get("/a/b?c=1");
    assert.equal(r.status, 301);
    assert.equal(r.location, "https://www.example.com/a/b?c=1");
    assert.equal((await t.get("/")).location, "https://www.example.com/");
    assert.equal((await t.get("/robots.txt")).location, "https://www.example.com/robots.txt");
    assert.equal((await t.get("/f", { method: "POST", body: "x" })).status, 308);
  } finally {
    t.c.cleanup();
  }
  const blog = await deployed({ "openpolsia.json": '{"redirect": "https://example.com/blog"}', "index.html": "ignored" }, "old");
  try {
    assert.equal((await blog.get("/")).location, "https://example.com/blog");
    assert.equal((await blog.get("/x")).location, "https://example.com/blog/x");
  } finally {
    blog.c.cleanup();
  }
  const self = await deployed({ "openpolsia.json": '{"redirect": "https://old--acme.openpolsia.app"}' }, "old");
  try {
    assert.equal((await self.get("/")).status, 508);
  } finally {
    self.c.cleanup();
  }
});

// ---------- IndexNow and the app's own domain ----------

await test("IndexNow: not on the openpolsia.app address while the app's own domain isn't live; on the domain once it is (ownDomainLive)", async () => {
  const sent: { origin: string; urls: string[] }[] = [];
  const t = await deployed({ "index.html": "<h1>home</h1>", "about.html": "<h1>about</h1>" }, "shop", { indexNow: async (s) => void sent.push(s) });
  try {
    const row = { hostname: "shop.example.com", app_name: "shop", env: "production", verified_at: null, cf_id: null, status: "pending", ssl_status: "pending_validation", updated_at: new Date().toISOString() };
    t.c.ownDomainRows.push(row);
    await t.c.apps.ownDomains(true);
    const out = t.c.apps.promote("shop", "acme") as any;
    assert.equal(out.live, true);
    assert.match(out.indexNow, /^not sent: search engines hear of its pages on shop\.example\.com once that domain is live/);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent.length, 0);
    // The domain is live now
    Object.assign(row, { verified_at: "2026-01-01", cf_id: "cf1", status: "active", ssl_status: "active", updated_at: new Date().toISOString() });
    const n = await t.c.apps.ownDomainLive("shop");
    assert.equal(n, 2);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent.map((s) => [s.origin, s.urls]), [["https://shop.example.com", ["/", "/about"]]]);
    assert.match(await indexNowKey("c1", "test-auth-secret"), /^[0-9a-f]{32}$/);
  } finally {
    t.c.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
