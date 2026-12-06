// Tests for search engines and the apps (src/capabilities/hosting/app-seo.ts,
// research/tools-roi.md "SEO basics"): robots.txt and sitemap.xml made for
// live apps without their own (never over the founder's files), noindex for
// previews, apps turned off and inactive companies, Link rel="canonical" on
// the addresses that aren't an app's own, IndexNow on promote with the
// company's key file, and the page check of testApp and promoteApp.
// Served through the edge (app-edge.ts) with the company DO's side on Node's
// SQLite (scripts/app-fakes.ts), as in app-edge-test.ts.
// Run: node scripts/check.mjs app-edge (or seo).
import assert from "node:assert/strict";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { MAIN_APP, type AppTarget } from "../src/capabilities/hosting/app-serve";
import { INDEXNOW, changedPaths, htmlPages, indexNowKey, seoSummary, seoTarget, seoWarnings, sitemapXml, submitIndexNow } from "../src/capabilities/hosting/app-seo";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { fakeCompany, edgeControlOf } from "./app-fakes";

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

const SLUG = "acme";
type Sent = { origin: string; key: string; urls: string[] };

function setup(opts: { brand?: string; inactive?: boolean; indexNow?: (s: Sent) => Promise<unknown>; paid?: boolean } = {}) {
  const c = fakeCompany({ companyId: "c1", brand: opts.brand, inactive: opts.inactive, indexNow: opts.indexNow, paid: opts.paid });
  // The DO's background work (IndexNow) is awaited by settle()
  const pending: Promise<unknown>[] = [];
  c.state.waitUntil = (p: Promise<unknown>) => void pending.push(p);
  const control = edgeControlOf(c.apps);
  const edge = new AppEdge({ control: () => control, limits: { flushMs: 5 } });
  const env: any = { BETTER_AUTH_SECRET: "test-auth-secret", FILES: {}, APP_HOST: c.workerEnv.APP_HOST, LOADER: c.loader };
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  const target = (app: string, env: "preview" | "production" = "production", more: Partial<AppTarget> = {}): AppTarget => ({
    companyId: "c1",
    slug: SLUG,
    app,
    env,
    via: app === MAIN_APP && env === "production" ? "subdomain" : "app-host",
    ...more
  });
  const go = (url: string, t: AppTarget, init?: RequestInit) => edge.serve(new Request(url, init), env, ctx, t);
  const deploy = async (name: string, files: Record<string, string>, goLive = true) => {
    for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
    const out = await c.apps.deploy({ name, goLive }, SLUG);
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  const token = (name: string) => (c.sql.exec("SELECT preview_token FROM app WHERE name = ?", name)[0] as any).preview_token as string;
  return { c, edge, env, ctx, settle, target, go, deploy, token, cleanup: () => c.cleanup() };
}

const SITE = "https://acme.openpolsia.app";
const GOOD_PAGE =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>Acme bakery in Utrecht</title><meta name="description" content="Fresh bread every morning.">' +
  '<meta property="og:title" content="Acme bakery"><meta property="og:image" content="https://acme.openpolsia.app/images/bread.jpg">' +
  "</head><body><h1>Acme bakery</h1></body></html>";

// ---------- robots.txt and sitemap.xml ----------

await test("a live static app without its own files: robots.txt allows all and points to sitemap.xml, which lists its HTML pages and its \"sitemap\" paths on the canonical address", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, {
      "index.html": GOOD_PAGE,
      "about.html": "<h1>about</h1>",
      "blog/index.html": "<h1>blog</h1>",
      "menu.htm": "<h1>menu</h1>",
      "404.html": "<h1>missing</h1>",
      "_drafts/x.html": "draft",
      "style.css": "body{}",
      "openpolsia.json": JSON.stringify({ sitemap: ["/events/launch", "/search?q=bread&x=1"] })
    });
    const site = t.target(MAIN_APP, "production", { canonical: SITE });
    const robots = await t.go(SITE + "/robots.txt", site);
    assert.equal(robots.status, 200);
    assert.equal(await robots.text(), `User-agent: *\nAllow: /\n\nSitemap: ${SITE}/sitemap.xml\n`);
    assert.equal(robots.headers.get("x-robots-tag"), null);
    const map = await t.go(SITE + "/sitemap.xml", site);
    assert.equal(map.status, 200);
    assert.equal(map.headers.get("content-type"), "application/xml;charset=utf-8");
    const xml = await map.text();
    const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, [`${SITE}/`, `${SITE}/about`, `${SITE}/blog/`, `${SITE}/events/launch`, `${SITE}/menu.htm`, `${SITE}/search?q=bread&amp;x=1`]);
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>') && xml.includes('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'));
    // The other brand's host: the same files, the URLs on the canonical address
    const other = await t.go("https://acme.firmkit.cloud/sitemap.xml", site);
    assert.ok((await other.text()).includes(`<loc>${SITE}/about</loc>`));
    const otherRobots = await t.go("https://acme.firmkit.cloud/robots.txt", site);
    assert.match(await otherRobots.text(), new RegExp(`Sitemap: ${SITE}/sitemap.xml`));
    // HEAD: no body
    const head = await t.go(SITE + "/sitemap.xml", site, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("the founder's own robots.txt and sitemap.xml are served as they are (a static file, or a worker's own answer); a worker's 404 gets ours", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "<h1>shop</h1>", "robots.txt": "User-agent: *\nDisallow: /cart\n", "sitemap.xml": "<urlset>mine</urlset>" });
    const shop = t.target("shop", "production", { canonical: "https://shop--acme.openpolsia.app" });
    assert.equal(await (await t.go("https://shop--acme.openpolsia.app/robots.txt", shop)).text(), "User-agent: *\nDisallow: /cart\n");
    assert.equal(await (await t.go("https://shop--acme.openpolsia.app/sitemap.xml", shop)).text(), "<urlset>mine</urlset>");
    // Only one of the two: the other is made
    await t.deploy("blog", { "index.html": "<h1>blog</h1>", "robots.txt": "User-agent: *\nAllow: /\n" });
    const blog = t.target("blog", "production", { canonical: "https://blog--acme.openpolsia.app" });
    assert.equal(await (await t.go("https://blog--acme.openpolsia.app/robots.txt", blog)).text(), "User-agent: *\nAllow: /\n");
    assert.match(await (await t.go("https://blog--acme.openpolsia.app/sitemap.xml", blog)).text(), /<loc>https:\/\/blog--acme\.openpolsia\.app\/<\/loc>/);
    // A worker that answers the paths itself
    await t.deploy("api", {
      "index.js": `export default { fetch(req) { const p = new URL(req.url).pathname; if (p === "/robots.txt") return new Response("User-agent: *\\nDisallow: /api\\n"); if (p === "/") return new Response("<h1>api</h1>", { headers: { "content-type": "text/html" } }); return new Response("nope", { status: 404 }); } };`,
      "openpolsia.json": JSON.stringify({ sitemap: ["/items/1", "/items/2"] })
    });
    const api = t.target("api", "production", { canonical: "https://api--acme.openpolsia.app" });
    assert.equal(await (await t.go("https://api--acme.openpolsia.app/robots.txt", api)).text(), "User-agent: *\nDisallow: /api\n", "the worker's own robots.txt");
    const map = await t.go("https://api--acme.openpolsia.app/sitemap.xml", api);
    assert.equal(map.status, 200, "the worker said 404: ours");
    const locs = [...(await map.text()).matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
    assert.deepEqual(locs, ["https://api--acme.openpolsia.app/items/1", "https://api--acme.openpolsia.app/items/2"]);
    assert.equal((await t.go("https://api--acme.openpolsia.app/other", api)).status, 404, "other paths: the worker's own 404");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("openpolsia.json \"sitemap\": a list of paths, checked at deploy", () => {
  assert.deepEqual((parseAppSettings(JSON.stringify({ sitemap: ["/a", "/b?x=1", "/a"] })) as any).sitemap, ["/a", "/b?x=1"]);
  assert.equal((parseAppSettings("{}") as any).sitemap, undefined);
  for (const bad of ["/a", ["a"], ["//evil.example/x"], ["/with space"], [1]]) {
    const out = parseAppSettings(JSON.stringify({ sitemap: bad })) as any;
    assert.ok(out.error && /sitemap/.test(out.error), JSON.stringify(bad) + ": " + out.error);
  }
  assert.ok((parseAppSettings(JSON.stringify({ sitemap: Array.from({ length: 1001 }, (_, i) => "/p" + i) })) as any).error);
  // A path can never leave the app's address
  assert.ok(!sitemapXml("https://acme.openpolsia.app", ["//evil.example/x", "/ok"]).includes("evil"));
});

// ---------- noindex ----------

await test("noindex: a preview, an app turned off and an inactive company's app answer X-Robots-Tag noindex and a disallow-all robots.txt, also over their own; no sitemap is made for them", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "<h1>shop</h1>", "robots.txt": "User-agent: *\nAllow: /\n" }, false);
    const tok = t.token("shop");
    const preview = t.target("shop", "preview", { token: tok, noindex: true });
    const pUrl = `https://shop--preview-${tok}--acme.openpolsia.app`;
    const page = await t.go(pUrl + "/", preview);
    assert.equal(page.headers.get("x-robots-tag"), "noindex, nofollow");
    const robots = await t.go(pUrl + "/robots.txt", preview);
    assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n", "over the app's own robots.txt");
    assert.equal(robots.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal((await t.go(pUrl + "/sitemap.xml", preview)).status, 404, "no sitemap made for a preview");
    // The preview on its own custom domain: noindex too (seoTarget)
    assert.deepEqual(seoTarget({}, "preview.example.com", "", "preview", "preview.example.com"), { noindex: true });

    // An inactive company (a subscriber's company the plan doesn't cover)
    await t.deploy(MAIN_APP, { "index.html": GOOD_PAGE });
    const inactive = t.target(MAIN_APP, "production", { noindex: true });
    const home = await t.go(SITE + "/", inactive);
    assert.equal(home.status, 200, "still online");
    assert.equal(home.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.equal(home.headers.get("link"), null, "no canonical for a noindex app");
    assert.equal(await (await t.go(SITE + "/robots.txt", inactive)).text(), "User-agent: *\nDisallow: /\n");
    assert.equal((await t.go(SITE + "/sitemap.xml", inactive)).status, 404);
    assert.deepEqual(seoTarget({ inactive: 1 }, "acme.openpolsia.app", "acme", "production"), { noindex: true });

    // A live app turned off by OpenPolsia
    await t.deploy("blog", { "index.html": "<h1>blog</h1>" });
    t.c.apps.setDisabled("blog", true, "abuse");
    const blog = t.target("blog", "production", { canonical: "https://blog--acme.openpolsia.app" });
    const off = await t.go("https://blog--acme.openpolsia.app/robots.txt", blog);
    assert.equal(await off.text(), "User-agent: *\nDisallow: /\n");
    const offPage = await t.go("https://blog--acme.openpolsia.app/", blog);
    assert.equal(offPage.status, 503);
    assert.equal(offPage.headers.get("x-robots-tag"), "noindex, nofollow");

    // A live app of an active company: no X-Robots-Tag
    const live = await t.go(SITE + "/", t.target(MAIN_APP, "production", { canonical: SITE }));
    assert.equal(live.headers.get("x-robots-tag"), null);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- Canonical ----------

await test("canonical: the other brand's host and answers not sent on to the own domain carry Link rel=\"canonical\" (path and query kept); the canonical address itself and an app's own canonical don't get one", async () => {
  // Where the host resolution says the canonical address is
  assert.deepEqual(seoTarget({ brand: null }, "acme.firmkit.cloud", "acme", "production"), { canonical: "https://acme.openpolsia.app" });
  assert.deepEqual(seoTarget({ brand: "firmkit" }, "acme.openpolsia.app", "acme", "production"), { canonical: "https://acme.firmkit.cloud" });
  assert.deepEqual(seoTarget({ brand: "firmkit" }, "shop--acme.openpolsia.app", "shop--acme", "production", "shop.example.com"), { canonical: "https://shop.example.com" });
  assert.deepEqual(seoTarget({}, "acme.localhost.localhost", "acme", "production"), {}, "wrangler dev: none");
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": GOOD_PAGE, "about.html": "<h1>about</h1>" });
    const site = t.target(MAIN_APP, "production", { canonical: SITE });
    const other = await t.go("https://acme.firmkit.cloud/about?ref=x", site);
    assert.equal(other.status, 200, "served on both apps domains, no redirect");
    assert.equal(other.headers.get("link"), `<${SITE}/about?ref=x>; rel="canonical"`);
    assert.equal((await t.go(SITE + "/about", site)).headers.get("link"), null, "on its canonical address: nothing");
    // An active own domain: page loads go there (301, app-address.ts); a
    // fetch from a page is answered here, with the canonical link
    const own = t.target(MAIN_APP, "production", { ownHost: "acme.example", canonical: "https://acme.example" });
    const nav = await t.go(SITE + "/about", own);
    assert.equal(nav.status, 301);
    assert.equal(nav.headers.get("location"), "https://acme.example/about");
    const fetched = await t.go(SITE + "/about", own, { headers: { "sec-fetch-mode": "cors", origin: "https://other.example" } });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("link"), '<https://acme.example/about>; rel="canonical"');
    // A worker that sets its own canonical link: left as it is
    await t.deploy("api", { "index.js": `export default { fetch() { return new Response("<h1>x</h1>", { headers: { "content-type": "text/html", link: '<https://mine.example/x>; rel="canonical"' } }); } };` });
    const api = await t.go("https://api--acme.firmkit.cloud/", t.target("api", "production", { canonical: "https://api--acme.openpolsia.app" }));
    assert.equal(api.headers.get("link"), '<https://mine.example/x>; rel="canonical"');
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- IndexNow ----------

await test("IndexNow: promoteApp sends the changed pages of the live address with the company's key, which every address of its apps serves at /<key>.txt; then only what changed", async () => {
  const sent: Sent[] = [];
  const t = setup({ indexNow: async (s) => void sent.push(s) });
  try {
    await t.deploy(MAIN_APP, { "index.html": GOOD_PAGE, "about.html": "<h1>about</h1>", "style.css": "a{}" }, false);
    const out = t.c.apps.promote(MAIN_APP, SLUG) as any;
    assert.equal(out.live, true);
    assert.match(out.indexNow, /^2 changed pages offered to Bing/);
    await t.settle();
    assert.equal(sent.length, 1);
    const key = await indexNowKey("c1", "test-auth-secret");
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.deepEqual(sent[0], { origin: SITE, key, urls: ["/", "/about"] });
    // The key file, on the live address (and any other address of its apps)
    const site = t.target(MAIN_APP, "production", { canonical: SITE });
    const file = await t.go(`${SITE}/${key}.txt`, site);
    assert.equal(file.status, 200);
    assert.equal(await file.text(), key);
    assert.equal(await (await t.go(`https://acme.firmkit.cloud/${key}.txt`, site)).text(), key);
    assert.equal((await t.go(`${SITE}/${"0".repeat(32)}.txt`, site)).status, 404, "another key: no file");
    // Not on a preview or for a noindex app
    await t.deploy("shop", { "index.html": "x" }, false);
    const tok = t.token("shop");
    assert.equal((await t.go(`https://shop--preview-${tok}--acme.openpolsia.app/${key}.txt`, t.target("shop", "preview", { token: tok, noindex: true }))).status, 404);
    // Next promote: only the page that changed (and one that went away)
    await t.deploy(MAIN_APP, { "index.html": GOOD_PAGE, "about.html": "<h1>about us</h1>", "style.css": "a{color:red}" }, false);
    t.c.apps.promote(MAIN_APP, SLUG);
    await t.settle();
    assert.deepEqual(sent[1]?.urls, ["/about"]);
    // Nothing changed in the pages (only CSS): nothing sent
    await t.deploy(MAIN_APP, { "style.css": "a{color:blue}" }, false);
    const quiet = t.c.apps.promote(MAIN_APP, SLUG) as any;
    assert.equal(quiet.indexNow, undefined);
    await t.settle();
    assert.equal(sent.length, 2);
  } finally {
    t.cleanup();
  }
});

await test("IndexNow: rate-limited per company per day, skipped for an inactive company, and a failure never stops the promote", async () => {
  const sent: Sent[] = [];
  const t = setup({ indexNow: async (s) => void sent.push(s) });
  try {
    t.c.sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, 'indexnow', ?)", new Date().toISOString().slice(0, 10), INDEXNOW.daily);
    await t.deploy(MAIN_APP, { "index.html": GOOD_PAGE }, false);
    const out = t.c.apps.promote(MAIN_APP, SLUG) as any;
    assert.equal(out.live, true);
    assert.equal(out.indexNow, undefined, "today's submissions are used up");
    await t.settle();
    assert.equal(sent.length, 0);
  } finally {
    t.cleanup();
  }
  const inactive = setup({ inactive: true, indexNow: async (s) => void sent.push(s) });
  try {
    await inactive.deploy(MAIN_APP, { "index.html": GOOD_PAGE }, false);
    assert.equal((inactive.c.apps.promote(MAIN_APP, SLUG) as any).live, true);
    await inactive.settle();
    assert.equal(sent.length, 0, "an inactive company's pages aren't offered");
  } finally {
    inactive.cleanup();
  }
  const broken = setup({ indexNow: async () => { throw new Error("indexnow down"); } });
  try {
    await broken.deploy(MAIN_APP, { "index.html": GOOD_PAGE }, false);
    assert.equal((broken.c.apps.promote(MAIN_APP, SLUG) as any).live, true);
    await broken.settle();
  } finally {
    broken.cleanup();
  }
  // submitIndexNow itself: the request IndexNow asks for; a failure is a 0, never a throw
  const calls: { url: string; body: any }[] = [];
  const status = await submitIndexNow({
    origin: "https://acme.example",
    key: "k".repeat(32),
    urls: ["/", "/about", "//evil.example/x"],
    fetch: (async (url: any, init: any) => (calls.push({ url: String(url), body: JSON.parse(init.body) }), new Response(null, { status: 202 }))) as typeof fetch
  });
  assert.equal(status, 202);
  assert.deepEqual(calls, [
    { url: INDEXNOW.endpoint, body: { host: "acme.example", key: "k".repeat(32), keyLocation: `https://acme.example/${"k".repeat(32)}.txt`, urlList: ["https://acme.example/", "https://acme.example/about"] } }
  ]);
  assert.equal(await submitIndexNow({ origin: "https://acme.example", key: "k", urls: ["/"], fetch: (async () => { throw new Error("offline"); }) as typeof fetch }), 0);
  // What counts as changed
  const page = (path: string, content: string) => ({ path, content });
  assert.deepEqual(changedPaths({ kind: "static", pages: [page("/", "a"), page("/b", "b")], sitemap: [] }, null), ["/", "/b"]);
  assert.deepEqual(changedPaths({ kind: "static", pages: [page("/", "a2"), page("/b", "b")], sitemap: ["/new"] }, { pages: [page("/", "a"), page("/b", "b"), page("/gone", "g")], sitemap: [] }), ["/", "/gone", "/new"]);
  assert.deepEqual(changedPaths({ kind: "worker", pages: [page("/", "a")], sitemap: ["/x"] }, { pages: [page("/", "a")], sitemap: ["/x"] }), ["/", "/x"], "a worker: every page");
});

// ---------- The page check ----------

await test("the page check: testApp lists what a page misses (title over 60, description, og:title, og:image, h1 count, lang, viewport) as seo warnings, nothing for a good page; promoteApp lists them per page", async () => {
  const bad = `<html><head><title>${"Acme ".repeat(15)}</title><!-- <h1>in a comment</h1> --></head><body><h1>a</h1><h1>b</h1><script>"<h1>"</script></body></html>`;
  assert.deepEqual(seoWarnings(bad), [
    "<title> is 74 characters (search results cut it after about 60)",
    'no <meta name="description">',
    'no <meta property="og:title">',
    'no <meta property="og:image"> (link previews show no picture)',
    "2 <h1> elements (one is best)",
    'no lang on <html> (like <html lang="en">)',
    'no <meta name="viewport"> (phones show it zoomed out)'
  ]);
  assert.deepEqual(seoWarnings(GOOD_PAGE), []);
  assert.deepEqual(seoWarnings("<p>hi</p>").slice(0, 1), ["no <title>"]);
  assert.deepEqual(seoSummary([{ file: "index.html", html: GOOD_PAGE.replace(/<h1>[^<]*<\/h1>/, "") }, { file: "about.html", html: GOOD_PAGE.replace(/<h1>[^<]*<\/h1>/, "") }]), ["no <h1>: index.html, about.html"]);
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": bad, "about.html": GOOD_PAGE, "404.html": "<p>missing</p>" }, false);
    const tested = (await t.c.apps.test({ name: MAIN_APP, path: "/" }, SLUG)) as any;
    assert.equal(tested.status, 200);
    assert.ok(Array.isArray(tested.seo) && tested.seo.length === 7, JSON.stringify(tested.seo));
    const good = (await t.c.apps.test({ name: MAIN_APP, path: "/about" }, SLUG)) as any;
    assert.equal(good.seo, undefined, "a good page: no seo field");
    const css = (await t.c.apps.test({ name: MAIN_APP, path: "/nope" }, SLUG)) as any;
    assert.equal(css.seo, undefined, "a 404: not checked");
    const robots = (await t.c.apps.test({ name: MAIN_APP, path: "/robots.txt" }, SLUG)) as any;
    assert.equal(robots.body, "User-agent: *\nDisallow: /\n", "testApp reaches the preview: never indexed");
    const out = t.c.apps.promote(MAIN_APP, SLUG) as any;
    assert.equal(out.live, true);
    assert.ok(out.seo.includes("<title> over 60 characters: index.html"), JSON.stringify(out.seo));
    assert.ok(out.seo.includes("no <h1>: 404.html") === false, "404.html isn't checked");
    assert.ok(!out.seo.some((l: string) => l.includes("about.html")), "the good page has nothing");
    assert.match(out.note, /seo/);
    await t.settle();
  } finally {
    t.cleanup();
  }
  // Which files are pages
  assert.deepEqual(
    htmlPages({ files: ["index.html", "a.html", "b/index.html", "c.htm", "404.html", "_x/y.html", ".well-known/z.html", "openpolsia.json", "s.js"], serverModules: [] }).map((p) => p.path),
    ["/", "/a", "/b/", "/c.htm"]
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
