// Tests for what helps an app be found (app-seo.ts, analytics.ts): missing
// pages (404s people got, with where they came from; never bots or
// scanners) and "redirects" in openpolsia.json (301 before the app runs,
// query kept, prefixes, checked at deploy, named by testApp and promoteApp
// when they cover a missing page), llms.txt made for apps without their own
// (not for noindex), and AI crawler visits per crawler with their pages.
// Served through the edge (app-edge.ts) with the company DO's side on Node's
// SQLite (scripts/app-fakes.ts), as in app-seo-test.ts.
// Run: node scripts/check.mjs seo-reach (also in app-edge and seo).
import assert from "node:assert/strict";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { MAIN_APP, type AppTarget } from "../src/capabilities/hosting/app-serve";
import { MAX_REDIRECTS, MAX_REDIRECTS_BYTES, llmsResponse, llmsTxt, parseRedirects, redirectLocation, redirectResponse } from "../src/capabilities/hosting/app-seo";
import { parseAppSettings } from "../src/capabilities/hosting/apps";
import { AI_AGENTS, AnalyticsBuffer, DIRECT, MAX_404_PATHS_PER_DAY, OTHER, classifyAgent, ensureAnalytics, hitFrom, notFoundPaths } from "../src/capabilities/analytics/analytics";
import { analyticsSummary } from "../src/capabilities/analytics/analytics-summary";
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
const SITE = "https://acme.openpolsia.app";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE = (title: string, description = "") =>
  `<!doctype html><html lang="en"><head><title>${title}</title>${description ? `<meta name="description" content="${description}">` : ""}</head><body><h1>${title}</h1></body></html>`;

function setup() {
  const hits: any[] = [];
  const c = fakeCompany({ companyId: "c1", onHits: (h) => hits.push(...h) });
  const pending: Promise<unknown>[] = [];
  c.state.waitUntil = (p: Promise<unknown>) => void pending.push(p);
  const control = edgeControlOf(c.apps);
  const edge = new AppEdge({ control: () => control, limits: { flushMs: 5 } });
  const env: any = { BETTER_AUTH_SECRET: "test-auth-secret", FILES: {}, APP_HOST: c.workerEnv.APP_HOST, LOADER: c.loader };
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  const target = (app: string, appEnv: "preview" | "production" = "production", more: Partial<AppTarget> = {}): AppTarget => ({
    companyId: "c1",
    slug: SLUG,
    app,
    env: appEnv,
    via: app === MAIN_APP && appEnv === "production" ? "subdomain" : "app-host",
    ...more
  });
  const go = (url: string, t: AppTarget, init?: RequestInit) => edge.serve(new Request(url, init), env, ctx, t);
  const deploy = async (name: string, files: Record<string, string>, goLive = true) => {
    for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
    return c.apps.deploy({ name, goLive }, SLUG);
  };
  const okDeploy = async (name: string, files: Record<string, string>, goLive = true) => {
    const out = await deploy(name, files, goLive);
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  /** The hits reported so far, written into the DO's analytics tables. */
  const count = async () => {
    await settle();
    ensureAnalytics(c.sql as any);
    const b = new AnalyticsBuffer();
    for (const h of hits.splice(0)) b.add(h);
    b.flush(c.sql as any);
  };
  const token = (name: string) => (c.sql.exec("SELECT preview_token FROM app WHERE name = ?", name)[0] as any).preview_token as string;
  return { c, go, target, deploy, okDeploy, settle, count, token, hits, cleanup: () => c.cleanup() };
}

const site = (t: ReturnType<typeof setup>) => t.target(MAIN_APP, "production", { canonical: SITE });
const person = (more: Record<string, string> = {}) => ({ headers: { "user-agent": CHROME, "sec-fetch-dest": "document", ...more } });

// ---------- Missing pages (404s) ----------

await test("a person's page load that answers 404 is a missing page, with where they came from; bots, AI crawlers, scanners, images and other methods are not", async () => {
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, { "index.html": PAGE("Acme"), "about.html": PAGE("About") });
    const s = site(t);
    // People: from another site (twice), a broken link on its own page, direct
    await t.go(SITE + "/old-pricing", s, person({ referer: "https://news.ycombinator.com/item?id=1" }));
    await t.go(SITE + "/old-pricing", s, person({ referer: "https://news.ycombinator.com/item?id=2" }));
    await t.go(SITE + "/old-pricing?ref=mail", s, person({ referer: "https://news.ycombinator.com/item?id=3" }));
    await t.go(SITE + "/old-pricing", s, person());
    await t.go(SITE + "/team", s, person({ referer: SITE + "/about" }));
    // Not missing pages: bots, AI crawlers, a scanner, an image, a POST, a page that exists
    await t.go(SITE + "/old-pricing", s, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } });
    await t.go(SITE + "/old-pricing", s, { headers: { "user-agent": "GPTBot/1.1" } });
    await t.go(SITE + "/gone", s, { headers: { "user-agent": "curl/8.0" } });
    await t.go(SITE + "/.env", s, person());
    await t.go(SITE + "/wp-login.php", s, person());
    await t.go(SITE + "/logo.png", s, { headers: { "user-agent": CHROME, "sec-fetch-dest": "image", referer: SITE + "/" } });
    await t.go(SITE + "/old-form", s, { method: "POST", headers: { "user-agent": CHROME, "content-type": "application/json" }, body: "{}" });
    assert.equal((await t.go(SITE + "/about", s, person())).status, 200);
    await t.count();
    const sum = analyticsSummary(t.c.sql as any, MAIN_APP, "production", 7);
    assert.deepEqual(
      sum.notFound,
      [
        { path: "/old-pricing", n: 4, from: "news.ycombinator.com", fromN: 2 },
        { path: "/team", n: 1, from: "/about", fromN: 1 }
      ],
      "only people's page loads; a broken link on the app's own page: its path"
    );
    const refs = JSON.parse((t.c.sql.exec("SELECT m FROM an_dims")[0] as any).m).nfref;
    assert.deepEqual(refs, { "/old-pricing news.ycombinator.com": 2, "/old-pricing mail": 1, [`/old-pricing ${DIRECT}`]: 1, "/team /about": 1 }, "a ?ref= tag is a source too");
    assert.ok(sum.totals.e4 >= 4, "still errors people got");
    assert.equal(sum.totals.probes, 2);
    assert.deepEqual(notFoundPaths(t.c.sql as any, MAIN_APP, 30), [{ path: "/old-pricing", n: 4 }, { path: "/team", n: 1 }]);
  } finally {
    t.cleanup();
  }
});

await test("missing pages: the top source per path, direct when there is no referrer; at most MAX_404_PATHS_PER_DAY paths a day, the rest under (other) and left out of the report", () => {
  const db = fakeCompany();
  try {
    const sql = db.sql as any;
    ensureAnalytics(sql);
    const now = Date.now();
    const r = (path: string, ref?: string) =>
      hitFrom(new Request("https://acme.openpolsia.app" + path, { headers: { "user-agent": CHROME, ...(ref ? { referer: ref } : {}) } }), { status: 404, headers: new Headers({ "content-type": "text/html" }) }, MAIN_APP, "production", { now });
    const b = new AnalyticsBuffer();
    // No sec-fetch-dest: a page-like path counts, a file doesn't
    assert.equal(r("/a")?.notFound, true);
    assert.equal(r("/style.css")?.notFound, undefined);
    // Opened from the OpenPolsia dashboard: not a visitor's missing page (as with views)
    assert.equal(r("/a", "https://openpolsia.com/dashboard")?.notFound, undefined);
    for (let i = 0; i < 3; i++) b.add(r("/a", "https://google.com/search"));
    for (let i = 0; i < 2; i++) b.add(r("/a"));
    b.add(r("/b"));
    for (let i = 0; i < MAX_404_PATHS_PER_DAY + 5; i++) b.add(r(`/x${i}`));
    b.flush(sql, now);
    const s = analyticsSummary(sql, MAIN_APP, "production", 1, now, 100);
    assert.deepEqual(s.notFound[0], { path: "/a", n: 5, from: "google.com", fromN: 3 });
    assert.deepEqual(s.notFound.find((x) => x.path === "/b"), { path: "/b", n: 1, from: DIRECT, fromN: 1 });
    assert.equal(s.notFound.length, MAX_404_PATHS_PER_DAY, "50 paths kept that day");
    assert.ok(!s.notFound.some((x) => x.path === OTHER));
    const kept = JSON.parse((sql.exec("SELECT m FROM an_dims").toArray()[0] as any).m);
    assert.equal(Object.keys(kept.nf).length, MAX_404_PATHS_PER_DAY + 1, "50 paths and (other)");
    assert.equal(kept.nf[OTHER], 7, "/a, /b and 48 of the 55 kept");
  } finally {
    db.cleanup();
  }
});

// ---------- Redirects ----------

await test("redirects: a 301 before the files with the query kept; a prefix keeps the rest of the path; an https address; a POST gets a 308; other paths as before", async () => {
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, {
      "index.html": PAGE("Acme"),
      "old.html": PAGE("Old page, still a file"),
      "openpolsia.json": JSON.stringify({
        redirects: [
          { from: "/old", to: "/new" },
          { from: "/blog/*", to: "/news/*" },
          { from: "/docs/*", to: "https://docs.example.com/*" },
          { from: "/shop", to: "https://shop.example.com/?from=acme" },
          { from: "/über-uns", to: "/about" },
          { from: "/menu", to: "/café" },
          { from: "/japan", to: "/日本" }
        ]
      })
    });
    const s = site(t);
    const r = await t.go(SITE + "/old?ref=mail&x=1", s, person());
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), SITE + "/new?ref=mail&x=1", "the query kept; before old.html");
    assert.equal((await t.go(SITE + "/old/", s, person())).headers.get("location"), SITE + "/new", "a trailing slash matches too");
    assert.equal((await t.go(SITE + "/blog/2024/launch?p=2", s, person())).headers.get("location"), SITE + "/news/2024/launch?p=2");
    assert.equal((await t.go(SITE + "/blog", s, person())).headers.get("location"), SITE + "/news/", "the folder itself");
    assert.equal((await t.go(SITE + "/docs/api/a%20b", s, person())).headers.get("location"), "https://docs.example.com/api/a%20b");
    assert.equal((await t.go(SITE + "/shop?utm_source=x", s, person())).headers.get("location"), "https://shop.example.com/?from=acme&utm_source=x");
    assert.equal((await t.go(SITE + "/%C3%BCber-uns", s, person())).headers.get("location"), SITE + "/about");
    assert.equal((await t.go(SITE + "/menu", s, person())).headers.get("location"), SITE + "/caf%C3%A9");
    assert.equal((await t.go(SITE + "/japan?x=1", s, person())).headers.get("location"), SITE + "/%E6%97%A5%E6%9C%AC?x=1");
    const post = await t.go(SITE + "/old", s, { method: "POST", body: "a=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(post.status, 308);
    assert.equal((await t.go(SITE + "/", s, person())).status, 200);
    assert.equal((await t.go(SITE + "/oldies", s, person())).status, 404, "a path, not a prefix");
    // The preview has them too
    const tok = t.token(MAIN_APP);
    const pr = await t.go(`https://site--preview-${tok}--acme.openpolsia.app/old`, t.target(MAIN_APP, "preview", { token: tok, noindex: true }), person());
    assert.equal(pr.status, 301);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("redirects run before a worker's code", async () => {
  const t = setup();
  try {
    await t.okDeploy("api", {
      "index.js": `export default { fetch(req) { return new Response("code " + new URL(req.url).pathname); } };`,
      "openpolsia.json": JSON.stringify({ redirects: [{ from: "/v1/*", to: "/v2/*" }] })
    });
    const api = t.target("api", "production", { canonical: "https://api--acme.openpolsia.app" });
    const r = await t.go("https://api--acme.openpolsia.app/v1/items?limit=5", api);
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), "https://api--acme.openpolsia.app/v2/items?limit=5");
    assert.equal(await (await t.go("https://api--acme.openpolsia.app/v2/items", api)).text(), "code /v2/items");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("redirects are checked at deploy: loops, bad paths and addresses, a * in the wrong place, twice the same from, too many; the live version stays", async () => {
  const bad: [unknown, RegExp][] = [
    [{ from: "/a", to: "/b" }, /list/],
    [[{ from: "/a", to: "/a" }], /loop/],
    [[{ from: "/a", to: "/b" }, { from: "/b", to: "/a" }], /loop: \/a → \/b → \/a/],
    [[{ from: "/a", to: "/b/" }, { from: "/b", to: "/a" }], /loop/],
    [[{ from: "/x/*", to: "/x/y/*" }], /loop/],
    [[{ from: "old", to: "/new" }], /"from"/],
    [[{ from: "//evil.example", to: "/new" }], /"from"/],
    [[{ from: "/a?x=1", to: "/new" }], /"from"/],
    [[{ from: "/a*b", to: "/new" }], /"from"/],
    [[{ from: "/a", to: "http://example.com/" }], /"to"/],
    [[{ from: "/a", to: "javascript:alert(1)" }], /"to"/],
    [[{ from: "/a", to: "new" }], /"to"/],
    [[{ from: "/a", to: "/new#x" }], /"to"/],
    [[{ from: "/a", to: "/b/*" }], /\*/],
    [[{ from: "/a", to: "/b", status: 302 }], /only "from" and "to"/],
    // An address whose host the visitor's part of the path could change
    [[{ from: "/x/*", to: "https://example.com*" }], /"\/" after the address's domain/],
    [[{ from: "/x/*", to: "https://example.com.*" }], /"\/" after the address's domain/],
    [Array.from({ length: 150 }, (_, i) => ({ from: `/old/${"p".repeat(60)}${i}`, to: `/new/${"q".repeat(60)}${i}` })), new RegExp(`over ${MAX_REDIRECTS_BYTES / 1024} KB`)],
    [[{ from: "/a", to: "/b" }, { from: "/a", to: "/c" }], /twice/],
    [[{ from: "/a" }], /"from" and "to"/],
    [Array.from({ length: MAX_REDIRECTS + 1 }, (_, i) => ({ from: `/p${i}`, to: "/" })), /at most 200/]
  ];
  for (const [raw, re] of bad) {
    const out = parseRedirects(raw);
    assert.ok("error" in out && re.test(out.error), JSON.stringify(raw).slice(0, 80) + ": " + JSON.stringify(out).slice(0, 200));
  }
  assert.deepEqual(parseRedirects([{ from: "/a", to: "/b" }, { from: "/b", to: "/c" }, { from: "/%C3%BC", to: "https://example.com/x?y=1" }]), {
    value: [{ from: "/a", to: "/b" }, { from: "/b", to: "/c" }, { from: "/ü", to: "https://example.com/x?y=1" }]
  });
  assert.equal(redirectLocation([{ from: "/a", to: "/b" }, { from: "/b", to: "/c" }], "/a"), "/b", "one hop per request");
  assert.equal(MAX_REDIRECTS_BYTES, 16 * 1024);
  // A "to" is stored as a URL writes it: a Location is ASCII
  assert.deepEqual(parseRedirects([{ from: "/a", to: "/café" }, { from: "/b", to: "/日本?q=ü&x=1" }, { from: "/c/*", to: "https://example.com/日本/*" }, { from: "/d", to: "/caf%C3%A9" }]), {
    value: [
      { from: "/a", to: "/caf%C3%A9" },
      { from: "/b", to: "/%E6%97%A5%E6%9C%AC?q=%C3%BC&x=1" },
      { from: "/c/*", to: "https://example.com/%E6%97%A5%E6%9C%AC/*" },
      { from: "/d", to: "/caf%C3%A9" }
    ]
  });
  // A rule from before the check (or made by hand) whose host the visitor
  // could pick is never followed
  const evil = redirectResponse([{ from: "/x/*", to: "https://example.com*" }], new Request("https://acme.openpolsia.app/x/.evil.com/a"));
  assert.equal(evil, null, "example.com.evil.com is another host");
  assert.equal(redirectResponse([{ from: "/x/*", to: "https://example.com/*" }], new Request("https://acme.openpolsia.app/x/.evil.com/a"))?.headers.get("location"), "https://example.com/.evil.com/a");
  assert.equal(redirectResponse([{ from: "/x/*", to: "/*" }], new Request("https://acme.openpolsia.app/x//evil.com/a"))?.headers.get("location"), "https://acme.openpolsia.app//evil.com/a", "a path stays on the app's host");
  // openpolsia.json takes the key; deploy refuses a bad list and keeps what is live
  assert.ok(!("error" in parseAppSettings(JSON.stringify({ redirects: [{ from: "/a", to: "/b" }] }))));
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, { "index.html": PAGE("Acme"), "openpolsia.json": JSON.stringify({ redirects: [{ from: "/old", to: "/" }] }) });
    for (const redirects of [[{ from: "/a", to: "/b" }, { from: "/b", to: "/a" }], [{ from: "nope", to: "/" }]]) {
      const out = await t.deploy(MAIN_APP, { "index.html": PAGE("Acme 2"), "openpolsia.json": JSON.stringify({ redirects }) });
      assert.match(String(out.error), /redirects/);
    }
    assert.equal((await t.go(SITE + "/old", site(t), person())).status, 301, "the live version's rules stay");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("testApp and promoteApp name the missing pages (404s people got live) that the new redirects cover", async () => {
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, { "index.html": PAGE("Acme"), "pricing.html": PAGE("Pricing") });
    const s = site(t);
    for (let i = 0; i < 4; i++) await t.go(SITE + "/old-pricing", s, person({ referer: "https://google.com/" }));
    await t.go(SITE + "/blog/first", s, person());
    await t.go(SITE + "/never", s, person());
    await t.count();
    // A preview with redirects for two of them
    await t.okDeploy(
      MAIN_APP,
      { "index.html": PAGE("Acme"), "pricing.html": PAGE("Pricing"), "openpolsia.json": JSON.stringify({ redirects: [{ from: "/old-pricing", to: "/pricing" }, { from: "/blog/*", to: "/news/*" }] }) },
      false
    );
    const tested = await t.c.apps.test({ name: MAIN_APP, path: "/old-pricing" }, SLUG);
    assert.equal(tested.status, 301);
    // The paths are visitors': in one untrusted-input block
    const block = (v: unknown) => String(v).split("\n").slice(1, -1);
    assert.match(String(tested.redirected), /^<<<UNTRUSTED INPUT id=[0-9a-f]{8}: missing pages people asked for \(paths from visitors\)/);
    assert.match(String(tested.redirected), /\n<<<END UNTRUSTED INPUT id=[0-9a-f]{8}>>>$/);
    assert.deepEqual(block(tested.redirected), ["/old-pricing (4) → /pricing", "/blog/first (1) → /news/first"]);
    assert.match(String(tested.redirectedNote), /promoteApp/);
    const promoted = t.c.apps.promote(MAIN_APP, SLUG) as any;
    assert.match(String(promoted.redirected), /^<<<UNTRUSTED INPUT id=/);
    assert.deepEqual(block(promoted.redirected), ["/old-pricing (4) → /pricing", "/blog/first (1) → /news/first"]);
    // Live now: testApp doesn't name them again, nor does the next promote
    assert.equal((await t.c.apps.test({ name: MAIN_APP, path: "/" }, SLUG)).redirected, undefined);
    await t.okDeploy(MAIN_APP, { "index.html": PAGE("Acme 3"), "pricing.html": PAGE("Pricing"), "openpolsia.json": JSON.stringify({ redirects: [{ from: "/old-pricing", to: "/pricing" }, { from: "/blog/*", to: "/news/*" }] }) }, false);
    assert.equal((t.c.apps.promote(MAIN_APP, SLUG) as any).redirected, undefined);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- llms.txt ----------

await test("llms.txt: made for a live app without one, with the home page's name and description and every page of the sitemap with its title", async () => {
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, {
      "index.html": PAGE("Acme bakery", "Fresh bread every morning in Utrecht."),
      "about.html": PAGE("About [us]", "Who bakes"),
      "blog/index.html": PAGE("Blog"),
      "thanks.html": '<html><head><title>Thanks</title><meta name="robots" content="noindex, follow"></head></html>',
      "404.html": PAGE("missing"),
      "openpolsia.json": JSON.stringify({ sitemap: ["/events/launch"] })
    });
    const r = await t.go(SITE + "/llms.txt", site(t));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "text/plain;charset=utf-8");
    assert.equal(
      await r.text(),
      [
        "# Acme bakery",
        "",
        "> Fresh bread every morning in Utrecht.",
        "",
        "## Pages",
        "",
        `- [Acme bakery](${SITE}/): Fresh bread every morning in Utrecht.`,
        `- [About \\[us\\]](${SITE}/about): Who bakes`,
        `- [Blog](${SITE}/blog/)`,
        `- [/events/launch](${SITE}/events/launch)`,
        ""
      ].join("\n")
    );
    assert.equal(await (await t.go(SITE + "/llms.txt", site(t), { method: "HEAD" })).text(), "");
    // On another address: the canonical one's URLs
    assert.match(await (await t.go("https://acme.firmkit.cloud/llms.txt", site(t))).text(), new RegExp(`\\(${SITE}/about\\)`));
    // og:site_name wins over the title; no pages: the host
    assert.match(await llmsTxt(SITE, { files: ["index.html"], serverModules: [] }, async () => '<title>Home | Acme</title><meta property="og:site_name" content="Acme">'), /^# Acme\n/);
    assert.match(await llmsTxt("https://api.example.com", { files: ["index.js"], serverModules: ["index.js"] }, async () => null), /^# api\.example\.com\n/);
    // Made once per version and address; HEAD reads nothing
    let reads = 0;
    const v = { id: "v-cache", filesId: "v-cache", hash: "h", files: ["index.html", "a.html"], serverModules: [] };
    const read = async (f: string) => (reads++, PAGE(f));
    assert.equal(await (await llmsResponse({ origin: SITE }, v, read, "HEAD")).text(), "");
    assert.equal(reads, 0, "HEAD: nothing read");
    const first = await (await llmsResponse({ origin: SITE }, v, read)).text();
    assert.equal(reads, 2);
    assert.equal(await (await llmsResponse({ origin: SITE }, v, read)).text(), first);
    assert.equal(reads, 2, "the second from the cache");
    await llmsResponse({ origin: "https://other.example.com" }, v, read);
    assert.equal(reads, 4, "another address: its own");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("llms.txt: the app's own wins (a file, or a worker's answer); a worker's 404 gets ours; none for a preview or an app turned off", async () => {
  const t = setup();
  try {
    await t.okDeploy("shop", { "index.html": PAGE("Shop"), "llms.txt": "# My own\n" });
    const shop = t.target("shop", "production", { canonical: "https://shop--acme.openpolsia.app" });
    assert.equal(await (await t.go("https://shop--acme.openpolsia.app/llms.txt", shop)).text(), "# My own\n");
    await t.okDeploy("api", {
      "index.js": `export default { fetch(req) { const p = new URL(req.url).pathname; if (p === "/llms.txt" && req.headers.get("x-own")) return new Response("# worker's own"); return new Response("nope", { status: 404 }); } };`,
      "openpolsia.json": JSON.stringify({ sitemap: ["/items/1"] })
    });
    const api = t.target("api", "production", { canonical: "https://api--acme.openpolsia.app" });
    assert.equal(await (await t.go("https://api--acme.openpolsia.app/llms.txt", api, { headers: { "x-own": "1" } })).text(), "# worker's own");
    const made = await t.go("https://api--acme.openpolsia.app/llms.txt", api);
    assert.equal(made.status, 200);
    assert.equal(await made.text(), "# api--acme.openpolsia.app\n\n## Pages\n\n- [/items/1](https://api--acme.openpolsia.app/items/1)\n");
    // A worker's HTML files may be served only after sign-in: paths, no titles
    await t.okDeploy("members", {
      "index.js": `export default { fetch() { return new Response("sign in first", { status: 404 }); } };`,
      "account.html": PAGE("Secret account page", "Your invoices")
    });
    const members = await t.go("https://members--acme.openpolsia.app/llms.txt", t.target("members", "production", { canonical: "https://members--acme.openpolsia.app" }));
    const mt = await members.text();
    assert.match(mt, /- \[\/account\]\(https:\/\/members--acme\.openpolsia\.app\/account\)/);
    assert.ok(!/Secret|invoices/.test(mt), mt);
    // A preview: noindex, so none
    await t.okDeploy("blog", { "index.html": PAGE("Blog") }, false);
    const tok = t.token("blog");
    const preview = await t.go(`https://blog--preview-${tok}--acme.openpolsia.app/llms.txt`, t.target("blog", "preview", { token: tok, noindex: true }));
    assert.equal(preview.status, 404);
    // Turned off
    await t.okDeploy("menu", { "index.html": PAGE("Menu") });
    t.c.apps.setDisabled("menu", true, "abuse");
    assert.notEqual((await t.go("https://menu--acme.openpolsia.app/llms.txt", t.target("menu", "production"))).status, 200);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- AI crawlers ----------

await test("AI crawlers: each named one is counted per crawler with the pages it read, never as visitors", async () => {
  const names = ["GPTBot", "OAI-SearchBot", "ChatGPT-User", "ClaudeBot", "Claude-User", "Claude-SearchBot", "PerplexityBot", "Perplexity-User", "Google-Extended", "Bytespider", "CCBot", "Applebot-Extended", "Amazonbot", "meta-externalagent"];
  for (const n of names) {
    assert.ok(AI_AGENTS.some((a) => a.name === n && a.kind === "ai"), n + " is an AI crawler");
    assert.deepEqual(classifyAgent(`Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ${n}/1.0; +https://example.com/bot)`), { agent: "ai", name: n });
  }
  const t = setup();
  try {
    await t.okDeploy(MAIN_APP, { "index.html": PAGE("Acme"), "about.html": PAGE("About") });
    const s = site(t);
    const ua = (n: string) => ({ headers: { "user-agent": `Mozilla/5.0 (compatible; ${n}/1.0)` } });
    for (const n of names) await t.go(SITE + "/", s, ua(n));
    await t.go(SITE + "/about", s, ua("ClaudeBot"));
    await t.go(SITE + "/llms.txt", s, ua("ClaudeBot"));
    await t.go(SITE + "/about", s, ua("GPTBot"));
    await t.go(SITE + "/", s, person());
    await t.count();
    const sum = analyticsSummary(t.c.sql as any, MAIN_APP, "production", 7);
    assert.equal(sum.totals.ai, names.length + 3);
    assert.equal(sum.totals.views, 1, "only the person");
    assert.equal(sum.totals.visitors, 1);
    const by = Object.fromEntries(sum.ai.map((a) => [a.name, a]));
    assert.deepEqual(Object.keys(by).sort(), [...names].sort());
    assert.equal(by.ClaudeBot.n, 3);
    assert.deepEqual(by.ClaudeBot.pages.map((p) => p.path).sort(), ["/", "/about", "/llms.txt"]);
    assert.equal(by.GPTBot.n, 2);
    assert.equal(by["Claude-User"].what, "Claude, opened for a user");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
