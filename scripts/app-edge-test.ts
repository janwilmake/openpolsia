// Tests for the app runtime at the edge (src/app-edge.ts, src/app-serve.ts
// and the edge's door in CompanyApps, src/apps.ts): static apps and worker
// apps without a database served by the worker itself, the record cache and
// its stamp check, deploy/promote/rollback/turn-off reaching visitors,
// preview tokens, custom domains, the daily limit, logs, errors and
// analytics sent in batches, the sandbox's env and bindings, redirects, and
// apps with a database still going to the company DO.
// The worker apps really run (Node imports the generated modules); the
// Worker Loader, facets, SQLite and the DO's RPC are fakes
// (scripts/app-fakes.ts), not workerd: no isolates, no CPU limits.
// Run: npm run check:app-edge (scripts/check.mjs bundles this).
import { TROUBLE_KEEP_MS, forgetTrouble, isDbTrouble, retryRead } from "../src/platform/db-retry";
import { isWriteSql, readOnlyDb } from "../src/platform/db-read-only";
import assert from "node:assert/strict";
import { AppEdge, EDGE_LIMITS, forwardToApp, type EdgeControl } from "../src/capabilities/hosting/app-edge";
import { APP_LIMITS, APP_FREE_CPU_MS, APP_FREE_SUB_REQUESTS, APP_DAILY_REQUESTS, MAIN_APP, TRIAL_CONTINUE_PATH, TRIAL_COOKIE, TRIAL_CSP, TRIAL_NONCE_MS, trialNonce, type AppTarget, type EdgeReport } from "../src/capabilities/hosting/app-serve";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { WRAPPER_MODULE } from "../src/capabilities/hosting/app-runtime";
import { saveSecret } from "../src/platform/secrets";
import { AnalyticsBuffer, ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { analyticsSummary } from "../src/capabilities/analytics/analytics-summary";
import { fakeCompany, fakeLoader, edgeControlOf, deleteForGood, rpcArgument } from "./app-fakes";
import { EDGE_CPU_MS, USAGE_CAPS, USAGE_PRICES, CPU_CHARGE_MAX_MS } from "../src/platform/usage";
import { MAX_BLOCK_RULES, blockedBy, formatCidr, normalPath, parseBlock, parseCidr, parseIp } from "../src/capabilities/hosting/app-traffic";
import { storedConfig } from "../src/capabilities/hosting/app-config";
import { EDGE_HEADERS, forwardedRequest, signForward, signedText } from "../src/capabilities/domains/edge-forward";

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

/** A company (its DO side: CompanyApps on Node's SQLite), an edge with its
 *  own clock and Worker Loader, and counters on every RPC to the DO. */
function setup(
  opts: { paid?: boolean; control?: (inner: EdgeControl) => EdgeControl; companyId?: string; limits?: Partial<typeof EDGE_LIMITS>; edgeLoader?: ReturnType<typeof fakeLoader>; brand?: string } = {}
) {
  const hits: any[] = [];
  const companyId = opts.companyId || "c1";
  const c = fakeCompany({ paid: opts.paid, onHits: (h) => hits.push(...h), companyId, brand: opts.brand });
  const rpc = { record: 0, unchanged: 0, code: 0, file: 0, files: [] as string[], reports: [] as EdgeReport[] };
  const inner = edgeControlOf(c.apps);
  const counting: EdgeControl = {
    appEdgeRecord: async (app, env, known) => {
      rpc.record++;
      const r = await inner.appEdgeRecord(app, env, known);
      if ((r as any).unchanged) rpc.unchanged++;
      return r;
    },
    appEdgeCode: async (app, env, id) => (rpc.code++, inner.appEdgeCode(app, env, id)),
    appEdgeFile: async (id, path) => (rpc.file++, rpc.files.push(path), inner.appEdgeFile(id, path)),
    appEdgeReport: async (r) => (rpc.reports.push(JSON.parse(JSON.stringify(r))), inner.appEdgeReport(r)),
    appStaticSignup: (app, env, s, visitor) => inner.appStaticSignup(app, env, s, visitor)
  };
  const control = opts.control ? opts.control(counting) : counting;
  let now = Date.parse("2026-12-01T10:00:00Z");
  const clock = { advance: (ms: number) => void (now += ms) };
  const edge = new AppEdge({ now: () => now, control: () => control, limits: { flushMs: 5, ...opts.limits } });
  // The edge's own Worker Loader: what loads there never loads in the DO
  const edgeLoader = opts.edgeLoader || fakeLoader();
  const forwarded: Request[] = [];
  const env: any = {
    LOADER: edgeLoader.loader,
    BETTER_AUTH_SECRET: "test-auth-secret",
    FILES: {},
    APP_HOST: c.workerEnv.APP_HOST,
    COMPANY_DO: {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: async (req: Request) => {
          forwarded.push(req);
          return c.apps.serveFromWorker(req);
        }
      })
    }
  };
  const pending: Promise<unknown>[] = [];
  const ctx: any = {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
    exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) }
  };
  /** Everything after the responses: the batches sent, the DO's buffers written. */
  const settle = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
    c.apps.flushLogs();
  };
  const target = (app: string, appEnv: "preview" | "production" = "production", more: Partial<AppTarget> = {}): AppTarget => ({
    companyId,
    slug: SLUG,
    app,
    env: appEnv,
    via: app === MAIN_APP && appEnv === "production" ? "subdomain" : "app-host",
    ...more
  });
  const host = (app: string, appEnv: "preview" | "production", token?: string | null) =>
    app === MAIN_APP && appEnv === "production" ? `https://${SLUG}.openpolsia.app` : `https://${app}${appEnv === "preview" ? `--preview-${token}` : ""}--${SLUG}.openpolsia.app`;
  const visit = (app: string, path = "/", o: { env?: "preview" | "production"; token?: string | null; via?: AppTarget["via"]; init?: RequestInit; country?: string } = {}) => {
    const appEnv = o.env || "production";
    const req = new Request(host(app, appEnv, o.token) + path, o.init);
    if (o.country) Object.defineProperty(req, "cf", { value: { country: o.country } });
    return edge.serve(req, env, ctx, target(app, appEnv, { token: o.token || undefined, ...(o.via ? { via: o.via } : {}) }));
  };
  const deploy = async (name: string, files: Record<string, string>, goLive = true) => {
    for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
    const out = await c.apps.deploy({ name, goLive }, SLUG);
    assert.equal(out.error, undefined, String(out.error));
    return out;
  };
  /** After a change: past freshMs the first request still gets the old
   *  record (stale-while-revalidate) and starts the check; the next one
   *  gets the new state. */
  const afterChange = async (app: string, path = "/", o: Parameters<typeof visit>[2] = {}) => {
    clock.advance(EDGE_LIMITS.freshMs + 1);
    await visit(app, path, o);
    await settle();
    return visit(app, path, o);
  };
  const token = (name: string) => (c.sql.exec("SELECT preview_token FROM app WHERE name = ?", name)[0] as any).preview_token as string;
  const cleanup = () => {
    c.cleanup();
    edgeLoader.cleanup();
  };
  return { c, edge, env, ctx, rpc, clock, forwarded, edgeLoader, hits, settle, visit, afterChange, deploy, token, target, cleanup };
}

const WORKER_APP = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/env") {
      console.log("env asked, key " + env.RESEND_KEY);
      return Response.json({ key: env.RESEND_KEY || null, files: env.FILES || null, keys: Object.keys(env).sort() });
    }
    if (url.pathname === "/headers") return Response.json([...request.headers.keys()].sort());
    if (url.pathname === "/go") return new Response(null, { status: 303, headers: { location: "https://checkout.stripe.com/c/pay_123" } });
    if (url.pathname === "/boom") throw new Error("boom with " + env.RESEND_KEY);
    console.warn("visited " + url.pathname);
    return new Response("<h1>api " + url.pathname + "</h1>", { headers: { "content-type": "text/html" } });
  }
};`;

// ---------- Static apps ----------

await test("a static app is served at the edge from the record and file caches; after 2 s the DO is asked again, with the stamp", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>", "about.html": "<h1>about</h1>", "openpolsia.json": "{}" });
    let res = await t.visit(MAIN_APP, "/");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<h1>home</h1>");
    assert.equal(res.headers.get("content-type"), "text/html;charset=utf-8");
    assert.deepEqual([t.rpc.record, t.rpc.file], [1, 1]);
    res = await t.visit(MAIN_APP, "/");
    assert.equal(await res.text(), "<h1>home</h1>");
    assert.deepEqual([t.rpc.record, t.rpc.file], [1, 1], "warm: no DO call at all");
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    res = await t.visit(MAIN_APP, "/");
    assert.equal(res.status, 200, "answered from the record at hand ...");
    await t.settle();
    assert.deepEqual([t.rpc.record, t.rpc.unchanged, t.rpc.file], [2, 1, 1], "... while one stamp check, answered 'unchanged', ran in the background; the file stays cached");
    assert.equal(await (await t.visit(MAIN_APP, "/about")).text(), "<h1>about</h1>");
    const missing = await t.visit(MAIN_APP, "/nope");
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Page not found/);
    assert.equal((await t.visit(MAIN_APP, "/openpolsia.json")).status, 404, "the settings file is never served");
    assert.ok(!t.rpc.files.includes("openpolsia.json") && !t.rpc.files.includes("nope"), "only files in the version's list are fetched", t.rpc.files);
    const post = await t.visit(MAIN_APP, "/", { init: { method: "POST", body: "a=1" } });
    assert.equal(post.status, 405);
    assert.equal(t.forwarded.length, 0, "nothing went through the company DO");
    await t.deploy("fk", { "index.html": "<h1>fk</h1>", "firmkit.json": "{}" });
    assert.equal((await t.visit("fk", "/firmkit.json")).status, 404, "nor under its other name");
    assert.ok(!t.rpc.files.includes("firmkit.json"), t.rpc.files);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("favicon: an app without its own gets OpenPolsia's mark (no 404 in its error count); its own wins; a worker's 404 for it becomes ours; a deploy folder written as apps/x/. or ./apps/x/ works", async () => {
  const t = setup();
  try {
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    const first = await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    assert.match(String(first.plan), /a small worker app runs free: .*A saved card adds outgoing requests \(fetch\), email, payments/, "Free: deployApp says what runs free and what a saved card adds");
    const draft = await t.deploy("draft", { "index.html": "draft" }, false);
    assert.match(String(draft.notLive), /preview address is secret/, "no live version: deployApp says so");
    assert.match(String((t.c.apps.list(SLUG) as any[]).find((a) => a.name === "draft")?.notLive), /Nothing is live yet/, "... and so does the app list");
    assert.equal((t.c.apps.list(SLUG) as any[]).find((a) => a.name === MAIN_APP)?.notLive, undefined, "a live app has no such note");
    (t.c.apps as any).paidCache = { value: true, at: Date.now() };
    let res = await t.visit(MAIN_APP, "/favicon.ico");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.match(await res.text(), /^<svg /);
    assert.equal((await t.visit(MAIN_APP, "/favicon.png")).status, 404, "only /favicon.ico");
    // An .ico is an image document (base64), served as its bytes
    const ico = [0, 0, 1, 0, 1, 0, 16, 16, 0, 0];
    await t.deploy("shop", { "index.html": "shop", "favicon.ico": Buffer.from(ico).toString("base64"), "spin.gif": Buffer.from("GIF89a\x01").toString("base64") });
    res = await t.visit("shop", "/favicon.ico");
    assert.equal(res.headers.get("content-type"), "image/x-icon", "the app's own favicon wins, as an image");
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], ico);
    assert.equal((await t.visit("shop", "/spin.gif")).headers.get("content-type"), "image/gif");
    // Saved as text before .ico was an image (an SVG named favicon.ico): served as before
    await t.deploy("old", { "index.html": "old", "favicon.ico": "<svg xmlns='http://www.w3.org/2000/svg'/>" });
    res = await t.visit("old", "/favicon.ico");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<svg xmlns='http://www.w3.org/2000/svg'/>", "a legacy text favicon.ico still serves");
    const paid = await t.deploy("api", { "index.js": "export default { fetch(r) { return new URL(r.url).pathname === '/' ? new Response('hi') : new Response('no', { status: 404 }) } }" });
    assert.equal(paid.plan, undefined, "no plan note on the trial or the plan");
    res = await t.visit("api", "/favicon.ico");
    assert.equal(res.status, 200, "a worker's 404 for /favicon.ico becomes ours");
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    await res.text();
    assert.equal((await t.visit("api", "/other")).status, 404, "other 404s stay the app's");
    for (const folder of ["apps/blog/.", "./apps/blog/", "apps/./blog", "/apps/blog//"]) {
      t.c.write("apps/blog/index.html", "blog");
      const out = await t.c.apps.deploy({ name: "blog", folder }, SLUG);
      assert.equal(out.error, undefined, `folder ${folder}: ${out.error}`);
    }
    assert.ok((await t.c.apps.deploy({ name: "blog", folder: "apps/../x" }, SLUG)).error, "a .. stays refused");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("fonts, PDFs and audio of an app are served live as their bytes (content type, byte ranges); in a worker app before its code; a legacy text one as text", async () => {
  const t = setup();
  try {
    const woff2 = Buffer.from("wOF2\x00\x01\x02\x03", "latin1");
    const pdf = Buffer.from("%PDF-1.7\nfake");
    const mp3 = Buffer.from("ID3\x04\x00\x00abcdefgh", "latin1");
    const b64 = (b: Buffer) => b.toString("base64");
    await t.deploy("site2", { "index.html": "x", "fonts/a.woff2": b64(woff2), "menu.pdf": b64(pdf), "a.mp3": b64(mp3), "old.pdf": "plain text" });
    let res = await t.visit("site2", "/fonts/a.woff2");
    assert.equal(res.headers.get("content-type"), "font/woff2");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), woff2);
    res = await t.visit("site2", "/menu.pdf");
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);
    res = await t.visit("site2", "/a.mp3", { init: { headers: { Range: "bytes=3-5" } } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    assert.equal(res.headers.get("content-range"), `bytes 3-5/${mp3.length}`);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), mp3.subarray(3, 6));
    res = await t.visit("site2", "/a.mp3", { init: { headers: { Range: "bytes=-2" } } });
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), mp3.subarray(-2));
    res = await t.visit("site2", "/a.mp3", { init: { headers: { Range: "bytes=999-" } } });
    assert.equal(res.status, 416);
    await res.arrayBuffer();
    res = await t.visit("site2", "/a.mp3");
    assert.equal(res.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), mp3);
    assert.equal(await (await t.visit("site2", "/old.pdf")).text(), "plain text", "saved as text before: served as before");
    // A worker app: served before its code runs
    await t.deploy("wk", { "index.js": "export default { fetch() { return new Response('code') } }", "menu.pdf": b64(pdf) });
    res = await t.visit("wk", "/menu.pdf");
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), pdf);
    assert.equal(await (await t.visit("wk", "/")).text(), "code");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("deploy, promote, rollback, turn-off and delete reach visitors within freshMs", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "v1" });
    assert.equal(await (await t.visit("shop")).text(), "v1");
    // (versions are ordered by their time)
    await new Promise((r) => setTimeout(r, 5));
    await t.deploy("shop", { "index.html": "v2" });
    assert.equal(await (await t.visit("shop")).text(), "v1", "within freshMs the cached record still serves");
    assert.equal(await (await t.afterChange("shop")).text(), "v2", "then the new version");
    assert.equal(t.c.apps.rollback("shop", SLUG).error, undefined);
    assert.equal(await (await t.afterChange("shop")).text(), "v1", "rollback");
    t.c.apps.setDisabled("shop", true, "abuse");
    const off = await t.afterChange("shop");
    assert.equal(off.status, 503);
    assert.match(await off.text(), /App turned off/);
    t.c.apps.setDisabled("shop", false);
    assert.equal((await t.afterChange("shop")).status, 200, "back on");
    await deleteForGood(t.c, "shop");
    const gone = await t.afterChange("shop");
    // A quiet spell longer than blockMs: the request waits for the check
    await t.deploy("shop", { "index.html": "again" });
    t.clock.advance(EDGE_LIMITS.blockMs + 1);
    assert.equal(await (await t.visit("shop")).text(), "again", "an old record isn't served: the check is waited for");
    assert.equal(gone.status, 404);
    assert.match(await gone.text(), /App not found/);
    // The website before its first deploy
    const site = await t.visit(MAIN_APP);
    assert.equal(site.status, 404);
    assert.match(await site.text(), /Not live yet/);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("previews: only with the token (or on their custom domain), never indexed", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "preview" }, false);
    const tok = t.token("shop");
    const wrong = await t.visit("shop", "/", { env: "preview", token: "wrongtoken12" });
    assert.equal(wrong.status, 404);
    assert.match(await wrong.text(), /App not found/, "a wrong token looks like a missing app");
    const right = await t.visit("shop", "/", { env: "preview", token: tok });
    assert.equal(right.status, 200);
    assert.equal(right.headers.get("x-robots-tag"), "noindex, nofollow");
    const robots = await t.visit("shop", "/robots.txt", { env: "preview", token: tok });
    assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");
    const domain = await t.visit("shop", "/", { env: "preview", via: "custom-domain" });
    assert.equal(domain.status, 200, "the preview's own custom domain needs no token");
    assert.equal(await domain.text(), "preview");
    const live = await t.visit("shop", "/", { via: "custom-domain" });
    assert.match(await live.text(), /Not live yet/, "production on a custom domain: not live yet");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("sign-up forms on a static site, on the free plan: POST /signup saved by OpenPolsia (static-signups.ts), with its limits; also on a worker website served as files", async () => {
  const t = setup({ paid: false });
  try {
    await t.deploy(MAIN_APP, { "index.html": '<form method="post" action="/signup"><input name="email"></form>' });
    const form = (body: string, ip = "198.51.100.7", more: Record<string, string> = {}) =>
      t.visit(MAIN_APP, "/signup", {
        init: { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip, referer: `https://${SLUG}.openpolsia.app/?ref=linkedin`, ...more } }
      });
    let res = await form("email=Ann%40Example.com&name=Ann&company=Kites");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Thanks! You're on the list\./);
    assert.equal(res.headers.get("x-openpolsia-signup"), null, "the internal header never reaches the visitor");
    const rows = (await t.c.apps.queryDb({ name: MAIN_APP, env: "production", sql: "SELECT * FROM signups" })) as any;
    assert.equal(rows.total, 1);
    assert.deepEqual(
      { email: rows.rows[0].email, name: rows.rows[0].name, ref: rows.rows[0].ref, page: rows.rows[0].page, fields: JSON.parse(rows.rows[0].fields) },
      { email: "ann@example.com", name: "Ann", ref: "linkedin", page: "/", fields: { company: "Kites" } }
    );
    assert.equal(rows.paywall, undefined, "a static site's sign-ups are no paywall");
    // A repeat: thanked, not stored twice; a honeypot: thanked, not stored; a bad address: refused
    assert.equal((await form("email=ann%40example.com")).status, 200);
    assert.equal((await form("email=bot%40example.com&website_url=spam")).status, 200);
    assert.equal((await form("email=not-an-address")).status, 400);
    const json = await t.visit(MAIN_APP, "/signup", { init: { method: "POST", body: JSON.stringify({ email: "bo@example.com" }), headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.8" } } });
    assert.deepEqual(await json.json(), { ok: true });
    assert.equal(((await t.c.apps.queryDb({ name: MAIN_APP, env: "production", sql: "SELECT 1" })) as any).total, 2);
    // 5 a visitor a day (the honeypot and the bad address weren't counted)
    for (let i = 0; i < 4; i++) assert.equal((await form(`email=v${i}%40example.com`)).status, 200);
    assert.equal((await form("email=v9%40example.com")).status, 429, "the sixth from one visitor");
    assert.equal((await form("email=v9%40example.com", "198.51.100.9")).status, 200, "another visitor");
    // A worker website that needs the card (app email), without one, is served as files: its form saves too
    t.c.write("apps/site/index.js", "export default { fetch() { return new Response('code') } }");
    t.c.write("apps/site/openpolsia.json", '{"email": true}');
    (t.c.apps as any).paidCache = { value: true, at: Date.now() };
    assert.equal((await t.c.apps.deploy({ name: MAIN_APP, goLive: true }, SLUG)).error, undefined);
    (t.c.apps as any).paidCache = { value: false, at: Date.now() };
    res = await t.afterChange(MAIN_APP, "/signup", { init: { method: "POST", body: "email=w%40example.com", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.10" } } });
    assert.equal(res.status, 200);
    assert.equal(t.forwarded.length, 0, "nothing went through the company DO's fetch");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("the platform's D1 read-only (DB_READ_ONLY, db-read-only.ts): a static site, its sign-up form, a worker app and the metering after go on; no write reaches D1", async () => {
  const t = setup({ paid: true });
  try {
    await t.deploy(MAIN_APP, { "index.html": '<h1>home</h1><form method="post" action="/signup"><input name="email"></form>' });
    await t.deploy("api", { "index.js": WORKER_APP });
    const reached: string[] = [];
    const inner = t.c.workerEnv.DB;
    t.c.workerEnv.DB = readOnlyDb({ ...inner, prepare: (q: string) => (reached.push(q), inner.prepare(q)) });
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200);
    const signup = await t.visit(MAIN_APP, "/signup", { init: { method: "POST", body: "email=ro%40example.com", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.20" } } });
    assert.equal(signup.status, 200);
    assert.match(await signup.text(), /Thanks! You're on the list\./);
    const api = await t.visit("api", "/hello");
    assert.equal(api.status, 200);
    assert.equal(await api.text(), "<h1>api /hello</h1>");
    await t.settle();
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200, "and after the record check");
    await t.settle();
    assert.deepEqual(reached.filter(isWriteSql), [], "no write reached D1");
  } finally {
    t.cleanup();
  }
});

// ---------- Own domains (app-address.ts) ----------

await test("own domains: once active, the openpolsia.app address sends visitors there (301 for what people open, path and query kept, without asking the DO; a post is answered where it was sent), the secret preview link goes to the preview domain (302, only with its token)", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "live" });
    await t.deploy("shop", { "index.html": "newer" }, false);
    await t.deploy("site", { "index.html": "website" });
    const tok = t.token("shop");
    const go = (url: string, target: AppTarget, init?: RequestInit) => t.edge.serve(new Request(url, init), t.env, t.ctx, target);
    const records = t.rpc.record;
    const live = await go("https://shop--acme.openpolsia.app/pricing?ref=x", t.target("shop", "production", { ownHost: "shop.example.com" }));
    assert.equal(live.status, 301);
    assert.equal(live.headers.get("location"), "https://shop.example.com/pricing?ref=x");
    const head = await go("https://shop--acme.openpolsia.app/", t.target("shop", "production", { ownHost: "shop.example.com" }), { method: "HEAD" });
    assert.equal(head.status, 301);
    const site = await go("https://acme.openpolsia.app/about", t.target(MAIN_APP, "production", { ownHost: "mybusiness.example" }));
    assert.equal(site.status, 301);
    assert.equal(site.headers.get("location"), "https://mybusiness.example/about");
    assert.equal(t.rpc.record, records, "no record needed for the live redirect");
    // A fetch or image load from a page (not a navigation) is answered here
    const fetched = await go("https://shop--acme.openpolsia.app/", t.target("shop", "production", { ownHost: "shop.example.com" }), { headers: { "sec-fetch-mode": "cors", origin: "https://other.example" } });
    assert.equal(fetched.status, 200);
    assert.equal(await fetched.text(), "live");
    // A post (a form on a page loaded before, a webhook set up with the old
    // address) is still answered where it was sent: no redirect drops its body
    const post = await go("https://shop--acme.openpolsia.app/", t.target("shop", "production", { ownHost: "shop.example.com" }), { method: "POST", body: "email=a%40b.c" });
    assert.equal(post.headers.get("location"), null);
    assert.notEqual(post.status, 301);
    // A preview: the token is checked first, so a wrong one still looks like no app
    const wrong = await go("https://shop--preview-wrongtoken12--acme.openpolsia.app/", t.target("shop", "preview", { token: "wrongtoken12", ownHost: "preview.example.com" }));
    assert.equal(wrong.status, 404);
    assert.equal(wrong.headers.get("location"), null);
    const right = await go(`https://shop--preview-${tok}--acme.openpolsia.app/a?b=1`, t.target("shop", "preview", { token: tok, ownHost: "preview.example.com" }));
    assert.equal(right.status, 302);
    assert.equal(right.headers.get("location"), "https://preview.example.com/a?b=1");
    // The own domains themselves serve the app (they resolve without ownHost)
    const ownLive = await t.visit("shop", "/", { via: "custom-domain" });
    assert.equal(await ownLive.text(), "live");
    const ownPreview = await t.visit("shop", "/", { env: "preview", via: "custom-domain" });
    assert.equal(await ownPreview.text(), "newer");
    // No active own domain (pending, failed, none): the openpolsia.app addresses serve as before
    assert.equal(await (await t.visit("shop", "/")).text(), "live");
    assert.equal(await (await t.visit("shop", "/", { env: "preview", token: tok })).text(), "newer");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("the AI and the dashboard get the own domain as the address once it is active (listApps, deployApp, testApp, promoteApp, rollbackApp, the prompt); a pending one changes nothing", async () => {
  const t = setup();
  try {
    const rows = t.c.ownDomainRows;
    const active = { verified_at: "2026-11-30T10:00:00Z", cf_id: "cf", status: "active", ssl_status: "active", updated_at: new Date().toISOString() };
    rows.push({ hostname: "mybusiness.example", app_name: MAIN_APP, env: "production", ...active });
    rows.push({ hostname: "preview.mybusiness.example", app_name: MAIN_APP, env: "preview", ...active });
    rows.push({ hostname: "shop.mybusiness.example", app_name: "shop", env: "production", ...active, status: "pending", ssl_status: "pending_validation" });
    const site = await t.deploy(MAIN_APP, { "index.html": "website" });
    assert.equal(site.previewUrl, "https://preview.mybusiness.example");
    assert.equal(site.liveUrl, "https://mybusiness.example");
    const shop = await t.deploy("shop", { "index.html": "shop" });
    assert.match(String(shop.previewUrl), /^https:\/\/shop--preview-[a-z0-9]+--acme\.openpolsia\.app$/, "no preview domain: the secret link");
    assert.equal(shop.liveUrl, "https://shop--acme.openpolsia.app", "a pending domain: the openpolsia.app address");
    const list = t.c.apps.list(SLUG);
    const s = list.find((a) => a.name === MAIN_APP)!;
    assert.equal(s.liveUrl, "https://mybusiness.example");
    assert.equal(s.previewUrl, "https://preview.mybusiness.example");
    const tested = await t.c.apps.test({ name: MAIN_APP, path: "/" }, SLUG);
    assert.equal(tested.url, "https://preview.mybusiness.example/");
    assert.equal(tested.status, 200);
    assert.equal(t.c.apps.promote(MAIN_APP, SLUG).liveUrl, "https://mybusiness.example");
    await t.deploy(MAIN_APP, { "index.html": "website 2" });
    assert.equal(t.c.apps.rollback(MAIN_APP, SLUG).liveUrl, "https://mybusiness.example");
    // The domain goes (removed, or no longer active): back to openpolsia.app
    rows.length = 0;
    await t.c.apps.ownDomains(true);
    assert.equal(t.c.apps.list(SLUG).find((a) => a.name === MAIN_APP)!.liveUrl, "https://acme.openpolsia.app");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("Firmkit (brand.ts): a Firmkit company's apps are shown on firmkit.cloud (deploy, list, test, promote, rollback), served the same on both apps domains; an OpenPolsia company's stay on openpolsia.app", async () => {
  const t = setup({ brand: "firmkit" });
  const op = setup({ companyId: "c2" });
  try {
    const site = await t.deploy(MAIN_APP, { "index.html": "website" });
    assert.equal(site.liveUrl, "https://acme.firmkit.cloud");
    assert.match(String(site.previewUrl), /^https:\/\/site--preview-[a-z0-9]+--acme\.firmkit\.cloud$/);
    const shop = await t.deploy("shop", { "index.html": "shop" });
    assert.equal(shop.liveUrl, "https://shop--acme.firmkit.cloud");
    assert.deepEqual(
      t.c.apps.list(SLUG).map((a) => a.liveUrl).sort(),
      ["https://acme.firmkit.cloud", "https://shop--acme.firmkit.cloud"]
    );
    const tested = await t.c.apps.test({ name: "shop", path: "/" }, SLUG);
    assert.match(String(tested.url), /^https:\/\/shop--preview-[a-z0-9]+--acme\.firmkit\.cloud\/$/);
    assert.equal(tested.status, 200);
    assert.equal(t.c.apps.promote("shop", SLUG).liveUrl, "https://shop--acme.firmkit.cloud");
    await t.deploy("shop", { "index.html": "shop 2" });
    assert.equal(t.c.apps.rollback("shop", SLUG).liveUrl, "https://shop--acme.firmkit.cloud");
    // One app on both apps domains: the same answer, no redirect
    for (const origin of ["https://shop--acme.firmkit.cloud", "https://shop--acme.openpolsia.app"]) {
      const res = await t.edge.serve(new Request(origin + "/"), t.env, t.ctx, t.target("shop"));
      assert.equal(res.status, 200, origin);
      assert.equal(await res.text(), "shop", origin);
    }
    // An app's cookie for the whole apps domain is dropped there too (until
    // firmkit.cloud is on the Public Suffix List)
    await t.deploy("api", {
      "index.js": `export default { fetch() { const h = new Headers(); h.append("set-cookie", "a=1; Domain=firmkit.cloud; Path=/"); h.append("set-cookie", "b=2; Path=/"); return new Response("ok", { headers: h }); } };`
    });
    const cookies = (await t.edge.serve(new Request("https://api--acme.firmkit.cloud/"), t.env, t.ctx, t.target("api"))).headers.getSetCookie();
    assert.deepEqual(cookies, ["b=2; Path=/"]);
    // An OpenPolsia company (brand NULL): unchanged
    const own = await op.deploy(MAIN_APP, { "index.html": "op" });
    assert.equal(own.liveUrl, "https://acme.openpolsia.app");
    await t.settle();
    await op.settle();
  } finally {
    t.cleanup();
    op.cleanup();
  }
});

// ---------- Worker apps without a database ----------

await test("a worker app runs at the edge with the DO's code, its secrets, env.FILES, the gateway and the limits; warm requests load nothing", async () => {
  const t = setup();
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "RESEND_KEY", value: "re_first_value_123456" });
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": '{"secrets": ["RESEND_KEY"]}' });
    const res = await t.visit("api", "/env");
    const j = (await res.json()) as any;
    assert.equal(j.key, "re_first_value_123456", "visitors get the app's own answer (masking is for what OpenPolsia keeps)");
    assert.deepEqual(j.files, { files: { companyId: "c1", app: "api", env: "production", tier: "paid" } }, "env.FILES from the worker's ctx.exports, for this app environment");
    assert.deepEqual(j.keys, ["APP_ENV", "FILES", "RESEND_KEY"], "only the listed secrets, FILES and APP_ENV");
    const load = t.edgeLoader.calls.at(-1)!;
    const rec = await t.c.apps.record("api", "production");
    assert.equal(load.id, rec.version!.loaderId, "the sandbox id is the DO's");
    assert.match(load.id, /^c1:api:production:[0-9a-f]+:paid:r\d+:k[0-9a-f]+:s[0-9a-f]+$/);
    assert.ok(!load.id.includes("re_first"), "no secret value in the id");
    assert.equal(load.code.mainModule, WRAPPER_MODULE, "behind the same wrapper");
    assert.deepEqual(load.code.globalOutbound, { gateway: { companyId: "c1", app: "api", tier: "paid", env: "production" } }, "fetch() goes through AppGateway");
    assert.deepEqual(load.code.limits, { ...APP_LIMITS });
    assert.equal(t.rpc.code, 1);
    await t.visit("api", "/env");
    await t.visit("api", "/x");
    assert.equal(t.rpc.code, 1, "warm: the code isn't fetched again");
    assert.equal(t.c.calls.length, 0, "never loaded inside the company DO");
    // A replaced secret: a new sandbox id within freshMs, with the new value
    await new Promise((r) => setTimeout(r, 5));
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "RESEND_KEY", value: "re_second_value_99999" });
    // (the company DO's /secrets route does this after saving)
    t.c.apps.recordsChanged();
    assert.equal(((await (await t.afterChange("api", "/env")).json()) as any).key, "re_second_value_99999");
    assert.equal(t.rpc.code, 2);
    assert.notEqual(t.edgeLoader.calls.at(-1)!.id, load.id);
    // The code (with the secret) of the old sandbox isn't kept any more
    const codes = (t.edge as any).codes;
    assert.ok(codes.has(t.edgeLoader.calls.at(-1)!.id) && !codes.has(load.id), "the superseded sandbox's code was dropped");
    // ... and the code is kept codeTtlMs at most
    const fetched = t.rpc.code;
    t.clock.advance(EDGE_LIMITS.codeTtlMs);
    t.c.apps.recordsChanged();
    await t.afterChange("api", "/x");
    assert.equal(t.rpc.code, fetched + 1, "fetched again after codeTtlMs");
    // The DO answers checks from its kept record
    const r1 = await t.c.apps.record("api", "production");
    assert.equal(await t.c.apps.record("api", "production"), r1, "unchanged: the same record, not built again");
    assert.match(r1.stamp, /^[0-9a-f]{32}$/, "the stamp is a SHA-256 (128 bits)");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("redirects are the app's answer, never followed; visitors can't send internal headers", async () => {
  const t = setup();
  try {
    await t.deploy("api", { "index.js": WORKER_APP });
    const go = await t.visit("api", "/go");
    assert.equal(go.status, 303);
    assert.equal(go.headers.get("location"), "https://checkout.stripe.com/c/pay_123");
    const h = await t.visit("api", "/headers", { init: { headers: { "x-openpolsia-op": "scheduled", "x-app-name": "other", "x-forwarded-for": "1.2.3.4" } } });
    const seen = (await h.json()) as string[];
    assert.ok(!seen.some((k) => k.startsWith("x-openpolsia-") || k.startsWith("x-app-")), "x-openpolsia-* and x-app-* are removed", seen);
    assert.ok(seen.includes("x-forwarded-for"), "other headers pass");
    // The email operation: a visit like any other, its email handler doesn't run
    await t.deploy("mailer", { "index.js": `export default { async fetch() { return new Response("visited"); }, async email() { console.log("email ran"); } };` });
    const op = { method: "POST", headers: { "x-openpolsia-op": "email" }, body: '{"from":"a@b.example","to":"x","headers":[]}\n' };
    const forged = await t.visit("mailer", "/__openpolsia/email", { init: op });
    assert.equal(await forged.text(), "visited");
    // ... and to an app with a database (the company DO's way)
    await t.deploy("dbmail", { "index.js": `import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch() { return new Response("visited"); } async email() { console.log("email ran"); } }` });
    assert.equal(await (await t.visit("dbmail", "/__openpolsia/email", { init: op })).text(), "visited");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("logs, request lines and errors: kept off the hot path, sent in one batch, masked and stored by the DO", async () => {
  const t = setup();
  try {
    await saveSecret(t.c.sql, "test-auth-secret", "c1", { name: "RESEND_KEY", value: "re_logged_value_555555" });
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": '{"secrets": ["RESEND_KEY"]}' });
    for (let i = 0; i < 5; i++) assert.equal((await t.visit("api", `/p${i}?email=ann@x.com`)).status, 200);
    await t.visit("api", "/env");
    assert.equal(t.rpc.reports.length, 0, "no DO call per request");
    assert.equal(readAppLogs(t.c.sql as any, { app: "api", env: "production" }).length, 0, "nothing stored yet");
    await t.settle();
    assert.equal(t.rpc.reports.length, 1, "one batch");
    assert.equal(t.rpc.reports[0].requests, 6);
    const rows = readAppLogs(t.c.sql as any, { app: "api", env: "production" });
    assert.equal(rows.filter((r) => r.level === "request").length, 6, "one request line per request");
    assert.match(rows.find((r) => r.level === "request")!.text, /^GET \/env 200 \d+ms$/);
    assert.ok(rows.some((r) => r.text === "visited /p0"), "console lines");
    assert.ok(rows.some((r) => r.text.includes("env asked, key [secret RESEND_KEY]")), "masked by the DO");
    assert.ok(!JSON.stringify(rows).includes("re_logged_value") && !JSON.stringify(rows).includes("ann@x.com"), "no secret, no query values");
    // An app error: the 500 page now, lastError (masked) right after
    const boom = await t.visit("api", "/boom");
    assert.equal(boom.status, 500);
    assert.match(await boom.text(), /This app ran into an error/);
    await t.settle();
    const app = t.c.sql.exec("SELECT last_error, last_error_env FROM app WHERE name = 'api'")[0] as any;
    assert.match(app.last_error, /boom with \[secret RESEND_KEY\]/);
    assert.equal(app.last_error_env, "production");
    assert.ok(readAppLogs(t.c.sql as any, { app: "api", env: "production", level: "error" }).some((r) => r.level === "exception"));
    // Bad reports are ignored, not stored under another name
    const r = await t.c.apps.edgeReport({ requests: 0, logs: [{ app: "../x", env: "production", lines: [{ at: 1, level: "log", text: "x" }] }, { app: "api", env: "staging" as any, lines: [] }], errors: [{ app: "nope", env: "production", message: "x" }], hits: [] });
    assert.equal(r.overLimit, false);
    t.c.apps.flushLogs();
    assert.equal(t.c.sql.exec("SELECT COUNT(*) AS n FROM app_log_chunk WHERE app NOT IN ('api')")[0].n, 0);
  } finally {
    t.cleanup();
  }
});

await test("many busy stateless apps at once (the DO's limit of 10 sandboxes doesn't apply): all served, none loaded in the DO", async () => {
  const t = setup();
  try {
    const names = Array.from({ length: 10 }, (_, i) => `app${i}`);
    for (const n of names) await t.deploy(n, { "index.js": WORKER_APP.replace("api ", n + " ") });
    const all = await Promise.all(
      names.flatMap((n) => [t.visit(n, "/a"), t.visit(n, "/b", { env: "preview", token: t.token(n) })]).map(async (p) => (await p).status)
    );
    assert.equal(all.length, 20);
    assert.ok(all.every((s) => s === 200), JSON.stringify(all));
    assert.equal(new Set(t.edgeLoader.calls.map((c) => c.id)).size, 20, "20 distinct sandboxes, at the edge");
    assert.equal(t.c.calls.length, 0, "none in the company DO");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("an app with a database (class App) goes from the edge to its own Durable Object (AppHost App \"main\"), never through the company DO", async () => {
  const t = setup();
  try {
    await t.deploy("notes", {
      "index.js": 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch(request) { console.log("notes saw " + new URL(request.url).pathname); return new Response("notes " + new URL(request.url).pathname) } }'
    });
    const res = await t.visit("notes", "/list");
    assert.equal(await res.text(), "notes /list");
    assert.equal(t.forwarded.length, 0, "not through the company DO");
    assert.equal(t.edgeLoader.calls.length, 0, "not loaded at the edge");
    assert.ok(t.c.hosts.hosts.has("c1:notes:production:App:main"), "its AppHost");
    assert.ok(t.c.facets.running.has("notes:production"), "the App runs as the AppHost's facet");
    await t.settle();
    await t.c.hosts.settle();
    const rows = readAppLogs(t.c.sql as any, { app: "notes", env: "production" });
    assert.ok(rows.some((r) => r.text === "notes saw /list") && rows.some((r) => r.level === "request"), "logs and the request line, through the edge's batch");
    assert.equal(t.rpc.reports.at(-1)!.requests, 1, "counted at the edge");
  } finally {
    t.cleanup();
  }
});

await test("a class App answers a visitor and both previews (a request by RPC never carries an AbortSignal)", async () => {
  const t = setup();
  try {
    await t.deploy("notes", {
      "index.js": 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch(request) { return new Response("notes " + new URL(request.url).pathname) } }'
    });
    const token = t.token("notes");
    // The fake RPC refuses what workerd refuses (so this test sees the bug)
    assert.throws(() => rpcArgument(new Request("https://x/", { signal: new AbortController().signal })), /AbortSignal serialization is not enabled/);
    const seen: Record<string, string> = {};
    const say = async (k: string, res: Response | Promise<Response>) => {
      const r = await res;
      seen[k] = r.status + " " + (await r.text()).slice(0, 60);
    };
    // (a) visitors: at the edge, and through the company DO (/app-serve)
    await say("visitor", t.visit("notes", "/a"));
    await say("visitorPreview", t.visit("notes", "/a", { env: "preview", token }));
    await say("visitorViaDO", forwardToApp(new Request("https://notes--acme.openpolsia.com/a"), t.env, t.target("notes")));
    await say("visitorPreviewViaDO", forwardToApp(new Request(`https://notes--preview-${token}--acme.openpolsia.com/a`), t.env, t.target("notes", "preview", { token })));
    for (const [k, v] of Object.entries(seen)) assert.equal(v, "200 notes /a", k + ": " + v);
    await t.settle();
    await t.c.hosts.settle();
    const errors = [...t.c.sql.exec("SELECT lines FROM app_log_chunk WHERE app = 'notes' AND lines LIKE '%DataCloneError%'")];
    assert.equal(errors.length, 0, JSON.stringify(errors));
  } finally {
    t.cleanup();
  }
});

await test("testApp uses the same serving code and the same sandbox id as the edge", async () => {
  const t = setup();
  try {
    await t.deploy("api", { "index.js": WORKER_APP }, false);
    const out = (await t.c.apps.test({ name: "api", path: "/x" }, SLUG)) as any;
    assert.equal(out.status, 200);
    assert.match(String(out.logs), /visited \/x/);
    const edgeRes = await t.visit("api", "/x", { env: "preview", token: t.token("api") });
    assert.equal(await edgeRes.text(), "<h1>api /x</h1>");
    assert.equal(t.c.calls.at(-1)!.id, t.edgeLoader.calls.at(-1)!.id, "the same sandbox id in the DO and at the edge");
    assert.deepEqual(Object.keys(t.c.calls.at(-1)!.code.modules).sort(), Object.keys(t.edgeLoader.calls.at(-1)!.code.modules).sort(), "the same modules");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- Limits and analytics ----------

await test("the daily request limit (free plan; paid companies have none, their monthly budget governs): counted at the edge, reported in a batch, enforced once the DO says it is used up; the website's files never count", async () => {
  assert.equal(APP_DAILY_REQUESTS.paid, Number.POSITIVE_INFINITY);
  const t = setup({ paid: false });
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    await t.deploy("api", { "index.html": "<h1>landing</h1>" });
    const limit = APP_DAILY_REQUESTS.free;
    const day = new Date().toISOString().slice(0, 10);
    t.c.sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, 'app_request', ?)", day, limit - 3);
    for (let i = 0; i < 5; i++) assert.equal((await t.visit("api", "/")).status, 200, "the limit lags: served until the DO has the counts");
    for (let i = 0; i < 3; i++) assert.equal((await t.visit(MAIN_APP, "/")).status, 200);
    await t.settle();
    // Summed: a batch may be split (an empty one after it is fine); the website's 3 never count
    assert.equal(t.rpc.reports.reduce((n: number, r: any) => n + (r.requests ?? 0), 0), 5, "the website's pages aren't counted");
    assert.equal((t.c.sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = 'app_request'", day)[0] as any).n, limit + 2);
    const blocked = await t.visit("api", "/");
    assert.equal(blocked.status, 429, "this isolate knows at once from the report's answer");
    assert.match(await blocked.text(), /Too many visits today/);
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200, "the website stays readable");
    // Another isolate learns it from its next record check
    const other = new AppEdge({ now: () => Date.now(), control: () => edgeControlOf(t.c.apps), limits: { flushMs: 5 } });
    assert.equal((await other.serve(new Request("https://api--acme.openpolsia.app/"), t.env, t.ctx, t.target("api"))).status, 429);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("analytics: hits made at the edge (visitor hashed there, no IP or user agent sent), counted by the DO with source and country", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    const headers = { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605", "cf-connecting-ip": "203.0.113.9", referer: "https://news.ycombinator.com/item?id=1", "sec-fetch-dest": "document" };
    await t.visit(MAIN_APP, "/", { init: { headers }, country: "NL" });
    await t.visit(MAIN_APP, "/", { init: { headers }, country: "NL" });
    await t.visit(MAIN_APP, "/nope", { init: { headers } });
    await t.visit(MAIN_APP, "/", { init: { headers: { "user-agent": "GPTBot/1.0" } } });
    assert.equal(t.hits.length, 0, "nothing reported yet");
    await t.settle();
    assert.equal(t.hits.length, 4);
    const sent = JSON.stringify(t.rpc.reports);
    assert.ok(!sent.includes("203.0.113.9") && !sent.includes("Macintosh"), "no IP or user agent leaves the edge");
    assert.match(t.hits.find((h) => h.view).visitor, /^[0-9a-f]{32}$/);
    ensureAnalytics(t.c.sql as any);
    const b = new AnalyticsBuffer();
    for (const h of t.hits) b.add(h);
    b.flush(t.c.sql as any);
    const s = analyticsSummary(t.c.sql as any, MAIN_APP, "production", 1);
    assert.equal(s.totals.views, 2);
    assert.equal(s.totals.visitors, 1, "the same visitor twice");
    assert.equal(s.totals.e4, 1);
    assert.equal(s.totals.ai, 1);
    assert.deepEqual(s.sources.map((x) => x.key), ["news.ycombinator.com"]);
    assert.deepEqual(s.countries.map((x) => x.key), ["NL"]);
  } finally {
    t.cleanup();
  }
});

// ---------- Failures and caches ----------

await test("when the DO can't be reached, a recent record is used; without one the visitor gets a 503", async () => {
  let down = false;
  const t = setup({
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        if (down) throw new Error("DO overloaded");
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t.deploy("shop", { "index.html": "v1" });
    assert.equal((await t.visit("shop")).status, 200);
    down = true;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    assert.equal(await (await t.visit("shop")).text(), "v1", "stale but recent: still served");
    t.clock.advance(EDGE_LIMITS.staleMs);
    const res = await t.visit("shop");
    assert.equal(res.status, 503);
    assert.match(await res.text(), /Temporarily unavailable/);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("concurrent requests share one record check and one file fetch", async () => {
  const t = setup();
  try {
    await t.deploy("shop", { "index.html": "v1" });
    const all = await Promise.all(Array.from({ length: 20 }, () => t.visit("shop")));
    assert.ok(all.every((r) => r.status === 200));
    assert.deepEqual([t.rpc.record, t.rpc.file], [1, 1]);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("host names are resolved once per hostMs (no D1 query per request); redirects and misses aren't kept", async () => {
  let now = 0;
  const edge = new AppEdge({ now: () => now });
  let calls = 0;
  const target: AppTarget = { companyId: "c1", slug: SLUG, app: "shop", env: "production", via: "custom-domain" };
  const resolve = async () => (calls++, target);
  assert.deepEqual(await edge.target("shop.example.com", resolve), target);
  assert.deepEqual(await edge.target("shop.example.com", resolve), target);
  assert.equal(calls, 1);
  now += EDGE_LIMITS.hostMs + 1;
  await edge.target("shop.example.com", resolve);
  assert.equal(calls, 2, "a removed domain stops resolving within hostMs");
  let misses = 0;
  const redirect = async () => (misses++, Response.redirect("https://acme.openpolsia.app/", 301));
  await edge.target("site--acme.openpolsia.app", redirect);
  await edge.target("site--acme.openpolsia.app", redirect);
  assert.equal(misses, 2);
});

await test("host names while the database has trouble: the last target until staleMs, then (and for an unknown host, after two more tries) a 503, never a 404; asked again after 2 s; any other error is thrown", async () => {
  let now = 1_000_000;
  const edge = new AppEdge({ now: () => now });
  const overloaded = new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
  const target = { companyId: "c1", slug: "acme", app: "shop", env: "production", via: "subdomain" } as any;
  let asked = 0;
  const fails = async () => {
    asked++;
    throw overloaded;
  };
  assert.equal(await edge.target("a.example", async () => target), target);
  now += 11_000;
  assert.equal(await edge.target("a.example", fails), target, "the last target");
  assert.equal(await edge.target("a.example", fails), target);
  assert.equal(asked, 1, "not asked again for each request");
  now += 50_000; // over staleMs
  const gone = (await edge.target("a.example", fails)) as Response;
  assert.deepEqual([gone.status, gone.headers.get("retry-after"), gone.headers.get("cache-control")], [503, "5", "no-store"]);
  assert.equal(asked, 4, "asked three times");
  assert.equal(((await edge.target("a.example", fails)) as Response).status, 503);
  assert.equal(asked, 4, "remembered");
  now += 2_001;
  assert.equal(await edge.target("a.example", async () => target), target, "2 s later it is asked again");
  let n = 0;
  assert.equal(await edge.target("b.example", async () => (n++ ? target : fails())), target, "a short error: the visitor doesn't notice");
  const bug = () => edge.target("c.example", async () => Promise.reject(new Error("D1_ERROR: no such column: x: SQLITE_ERROR")));
  await assert.rejects(bug, /no such column/);
  await assert.rejects(bug, /no such column/, "a bug isn't hidden as a 503");
});

await test("host names: a lookup slower than a visitor waits isn't a failure: the last target serves, and once that is too old the visit waits for the same lookup, no 503", async () => {
  let now = 1_000_000;
  const edge = new AppEdge({ now: () => now, limits: { rpcTimeoutMs: 20 } });
  const target = { companyId: "c1", slug: "acme", app: "shop", env: "production", via: "subdomain" } as any;
  let asked = 0;
  const slow = async () => (asked++, await new Promise((r) => setTimeout(r, 150)), target);
  assert.equal(await edge.target("a.example", async () => target), target);
  now += 59_900;
  assert.equal(await edge.target("a.example", slow), target, "the last target");
  now += 200; // over staleMs
  assert.equal(await edge.target("a.example", slow), target, "waited for");
  assert.equal(asked, 1);
});

await test("host names: 100 visits at once are one lookup, also while the database fails; each redirect keeps its own path", async () => {
  let now = 1_000_000;
  const edge = new AppEdge({ now: () => now });
  const target = { companyId: "c1", slug: "acme", app: "shop", env: "production", via: "subdomain" } as any;
  const wait = () => new Promise((r) => setTimeout(r, 5));
  let asked = 0;
  const ok = async () => (asked++, await wait(), target);
  const fails = async () => {
    asked++;
    await wait();
    throw new Error("D1_ERROR: D1 DB is overloaded. Too many requests queued.");
  };
  const many = (host: string, f: () => Promise<any>) => Promise.all(Array.from({ length: 100 }, () => edge.target(host, f)));
  assert.ok((await many("a.example", ok)).every((t) => t === target));
  assert.equal(asked, 1);
  asked = 0;
  assert.ok((await many("b.example", fails)).every((t: any) => t.status === 503));
  assert.equal(asked, 3, "one lookup, tried twice more");
  now += 11_000;
  asked = 0;
  assert.ok((await many("a.example", fails)).every((t) => t === target));
  assert.equal(asked, 1);
  const to = await Promise.all(["/x", "/y?z=1"].map((p) => edge.target("old.example", async () => (await wait(), Response.redirect("https://new.example" + p, 301)))));
  assert.deepEqual(to.map((r: any) => r.headers.get("location")), ["https://new.example/x", "https://new.example/y?z=1"]);
});

await test("host names: a domain that was removed, or now redirects, doesn't come back when the database fails later; also when that answer came late", async () => {
  let now = 1_000_000;
  const edge = new AppEdge({ now: () => now, limits: { rpcTimeoutMs: 20 } });
  const target = { companyId: "c1", slug: "acme", app: "shop", env: "production", via: "custom-domain" } as any;
  const fails = async () => {
    throw new Error("Network connection lost.");
  };
  for (const gone of [null, Response.redirect("https://elsewhere.example/", 301)]) {
    for (const late of [false, true]) {
      const host = `${gone ? "moved" : "removed"}-${late}.example`;
      assert.equal(await edge.target(host, async () => target), target);
      now += 11_000;
      const t = await edge.target(host, async () => (late && (await new Promise((r) => setTimeout(r, 60))), gone as any));
      assert.equal(t, late ? target : gone, "a slow lookup: the last target once more");
      await new Promise((r) => setTimeout(r, 60));
      now += 3_000;
      assert.equal(((await edge.target(host, fails)) as Response).status, 503, host);
    }
  }
});

await test("a 503 of ours: a page for a browser, JSON or a line of text for other clients", async () => {
  const edge = new AppEdge({ now: () => 1 });
  const fails = async () => {
    throw new Error("Network connection lost.");
  };
  for (const [accept, type] of [["text/html,*/*", /^text\/html/], ["application/json", /^application\/json/], ["*/*", /^text\/plain/], ["", /^text\/plain/]] as const) {
    const r = (await edge.target("a.example", fails, { request: new Request("https://a.example/x", accept ? { headers: { accept } } : {}) })) as Response;
    assert.equal(r.status, 503);
    assert.match(r.headers.get("content-type")!, type);
    assert.match(await r.text(), /Temporarily unavailable/);
  }
});

await test("retryRead: a short error isn't noticed; 100 callers of one key make 102 reads, then none for 2 s; other keys and other errors aren't held", async () => {
  forgetTrouble();
  const realNow = Date.now;
  try {
    let n = 0;
    const down = async () => {
      n++;
      await new Promise((r) => setTimeout(r, 1));
      throw new Error("D1 DB is overloaded. Too many requests queued.");
    };
    const all = await Promise.allSettled(Array.from({ length: 100 }, () => retryRead(down, "k", [5, 5])));
    assert.ok(all.every((x) => x.status === "rejected"));
    assert.equal(n, 102);
    const e = await retryRead(down, "k").then(() => null, (x) => x);
    assert.equal(n, 102);
    assert.ok(isDbTrouble(e), "still answered as the database's trouble, not as a missing token");
    assert.equal(await retryRead(async () => 5, "other"), 5);
    Date.now = () => realNow() + TROUBLE_KEEP_MS + 1;
    let m = 0;
    assert.equal(await retryRead(async () => (m++ ? 7 : down()), "k", [1, 1]), 7);
    let w = 0;
    await assert.rejects(() => retryRead(async () => { w++; throw new Error("no such column: x: SQLITE_ERROR"); }, "k"), /no such column/);
    assert.equal(w, 1);
  } finally {
    Date.now = realNow;
    forgetTrouble();
  }
});

await test("a worker app that needs the card (here: email), without one: paused, the website's files stay readable, nothing runs", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.js": WORKER_APP, "index.html": "<h1>files</h1>", "openpolsia.json": '{"email": true}' });
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": '{"email": true}' });
    // The plan ends (the DO's tier is cached for 5 minutes: drop it)
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    const site = await t.visit(MAIN_APP, "/");
    assert.equal(await site.text(), "<h1>files</h1>");
    assert.equal((await t.visit(MAIN_APP, "/index.js")).status, 404, "never its server modules");
    const api = await t.visit("api", "/");
    assert.equal(api.status, 503);
    assert.match(await api.text(), /App paused/);
    assert.equal(t.edgeLoader.calls.length, 0);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("paused, its pages in an assets folder (\"assets\": {\"directory\": \"public\"}): the website stays up from that folder (review of #704)", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.js": WORKER_APP, "public/index.html": "<h1>public files</h1>", "openpolsia.json": '{"email": true, "assets": {"directory": "public"}}' });
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    const site = await t.visit(MAIN_APP, "/");
    assert.equal(site.status, 200);
    assert.equal(await site.text(), "<h1>public files</h1>");
    assert.equal(t.edgeLoader.calls.length, 0, "nothing runs");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("a small worker app without a card runs (16 Dec 2026): the free CPU limit; nothing goes out but the platform's doors; past the free daily limit the website's pages come from its files", async () => {
  const t = setup({ paid: false });
  try {
    const out = await t.deploy(MAIN_APP, { "index.js": WORKER_APP, "index.html": "<h1>files</h1>" });
    assert.equal(out.kind, "worker");
    // What each request's entrypoint is limited to
    const runs: any[] = [];
    const loader = t.env.LOADER;
    t.env.LOADER = {
      get: (id: string, cb: () => any) => {
        const w = loader.get(id, cb);
        return { ...w, getEntrypoint: (name: any, o: any) => (runs.push(o?.limits), w.getEntrypoint(name, o)) };
      }
    };
    const res = await t.visit(MAIN_APP, "/x");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<h1>api /x</h1>");
    const load = t.edgeLoader.calls.at(-1)!;
    assert.deepEqual(load.code.limits, { ...APP_LIMITS, cpuMs: APP_FREE_CPU_MS }, "a tenth of the default CPU (the code's own limits: its Durable Objects too)");
    assert.deepEqual(runs.at(-1), { ...APP_LIMITS, cpuMs: APP_FREE_CPU_MS, subRequests: APP_FREE_SUB_REQUESTS }, "20 calls out of one stateless request (review of #704: never a facet's whole life)");
    assert.equal(load.code.globalOutbound.gateway.tier, "free", "the gateway knows: no outgoing requests");
    // Past the day's limit: the website's pages from its files, its code waits
    const day = new Date().toISOString().slice(0, 10);
    t.c.sql.exec("INSERT INTO mail_quota (day, kind, n) VALUES (?, 'app_request', ?)", day, APP_DAILY_REQUESTS.free + 1);
    const page = await t.afterChange(MAIN_APP, "/");
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<h1>files</h1>");
    const post = await t.visit(MAIN_APP, "/x", { init: { method: "POST", body: "a=1" } });
    assert.equal(post.status, 429, "a form or an API waits for midnight UTC");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("without a card the free daily requests hold per owner account: another free company of the same owner used them up, so this one's code waits too (review of #704)", async () => {
  const t = setup({ paid: false });
  try {
    await t.deploy(MAIN_APP, { "index.js": WORKER_APP, "index.html": "<h1>files</h1>" });
    const old = t.c.workerEnv.DB;
    const asked: string[] = [];
    t.c.workerEnv.DB = {
      prepare: (q: string) => ({
        bind: (...a: unknown[]) => ({
          run: async () => ({}),
          all: async () => old.prepare(q).bind(...a).all(),
          first: async () => {
            if (/SELECT user_id FROM "company"/.test(q)) return { user_id: "owner-1" };
            if (/INSERT INTO daily_cap/.test(q) && String(a[1]).startsWith("app_request_acct:")) {
              asked.push(String(a[1]));
              return { n: APP_DAILY_REQUESTS.free };
            }
            return old.prepare(q).bind(...a).first();
          }
        })
      })
    };
    assert.equal((await t.visit(MAIN_APP, "/x")).status, 200, "this company's own count is far from it");
    await t.settle();
    assert.ok(asked.includes("app_request_acct:owner-1"), asked.join());
    const page = await t.afterChange(MAIN_APP, "/");
    assert.equal(await page.text(), "<h1>files</h1>", "the website's pages from its files");
    const post = await t.visit(MAIN_APP, "/x", { init: { method: "POST", body: "a=1" } });
    assert.equal(post.status, 429);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("without a card a page load of a path the assets folder hasn't counts for that company only, not for the owner's shared free requests: junk on one site can't stop the others' forms (re-review of #704)", async () => {
  const t = setup({ paid: false });
  try {
    await t.deploy(MAIN_APP, { "index.js": WORKER_APP, "index.html": "<h1>files</h1>", "openpolsia.json": '{"assets": {"directory": "."}}' });
    const old = t.c.workerEnv.DB;
    const added: number[] = [];
    t.c.workerEnv.DB = {
      prepare: (q: string) => ({
        bind: (...a: unknown[]) => ({
          run: async () => ({}),
          all: async () => old.prepare(q).bind(...a).all(),
          first: async () => {
            if (/SELECT user_id FROM "company"/.test(q)) return { user_id: "owner-1" };
            if (/INSERT INTO daily_cap/.test(q) && String(a[1]).startsWith("app_request_acct:")) {
              added.push(Number(a[2]));
              return { n: 1 };
            }
            return old.prepare(q).bind(...a).first();
          }
        })
      })
    };
    for (let i = 0; i < 3; i++) assert.equal((await t.visit(MAIN_APP, `/wp-login${i}.php`)).status, 200, "the code answers it");
    await t.settle();
    assert.deepEqual(added, [], "nothing for the account");
    assert.ok((t.c.apps as any).requestsToday() >= 3, "the company counts them");
    assert.equal((await t.visit(MAIN_APP, "/x", { init: { method: "POST", body: "a=1" } })).status, 200);
    await t.settle();
    assert.deepEqual(added, [1], "a form post does count for the account");
  } finally {
    t.cleanup();
  }
});

// ---------- Review fixes: failures, isolation, plan, caches ----------

await test("a failed code fetch is OpenPolsia's failure: a 503, no app error, and the next request loads the app (the loader keeps failed callbacks)", async () => {
  let failNext = false;
  const t = setup({
    control: (inner) => ({
      ...inner,
      appEdgeCode: async (...a) => {
        if (failNext) {
          failNext = false;
          throw new Error("DO restarting");
        }
        return inner.appEdgeCode(...a);
      }
    })
  });
  try {
    await t.deploy("api", { "index.js": WORKER_APP });
    failNext = true;
    const first = await t.visit("api", "/x");
    assert.equal(first.status, 503);
    assert.match(await first.text(), /Temporarily unavailable/);
    assert.equal(t.edgeLoader.calls.length, 0, "LOADER.get wasn't called without the code in hand");
    const second = await t.visit("api", "/x");
    assert.equal(second.status, 200, "the next request loads it");
    assert.equal(await second.text(), "<h1>api /x</h1>");
    await t.settle();
    const app = t.c.sql.exec("SELECT last_error FROM app WHERE name = 'api'")[0] as any;
    assert.equal(app.last_error, null, "no lastError");
    assert.ok(!t.rpc.reports.some((r) => r.errors.length), "no app error reported (no app_failed metric)");
    assert.ok(!t.hits.some((h) => h.exception), "no exception in analytics");
    assert.ok(!readAppLogs(t.c.sql as any, { app: "api", env: "production" }).some((r) => r.level === "exception"), "no exception line");
  } finally {
    t.cleanup();
  }
});

await test("a sandbox whose load failed is replaced on a later request (a fresh id)", async () => {
  const t = setup({ limits: { reloadAfterMs: 1_000 } });
  try {
    await t.deploy("api", { "index.js": WORKER_APP });
    const rec = await t.c.apps.record("api", "production");
    // A load that failed and is kept for this id by the loader
    const failed = { getEntrypoint: () => ({ fetch: async () => Promise.reject(new Error("Worker failed to load")) }), getDurableObjectClass: () => null };
    const real = t.env.LOADER;
    const ids: string[] = [];
    t.env.LOADER = { get: (id: string, cb: any) => (ids.push(id), id === rec.version!.loaderId ? failed : real.get(id, cb)) };
    assert.equal((await t.visit("api", "/x")).status, 500);
    const ok = await t.visit("api", "/x");
    assert.equal(ok.status, 200, "the next request uses a fresh sandbox");
    assert.deepEqual(ids, [rec.version!.loaderId, rec.version!.loaderId + ":reload1"]);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("a slow record check doesn't hold visitors; a hung one is cut off and the last record used (or, after firstWaitMs, a 503 without one)", async () => {
  let delay = 0;
  let hang = false;
  const held: (() => void)[] = [];
  const t = setup({
    limits: { rpcTimeoutMs: 50, firstWaitMs: 100 },
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        if (hang) await new Promise<void>((r) => held.push(r));
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t.deploy("shop", { "index.html": "v1" });
    assert.equal((await t.visit("shop")).status, 200);
    delay = 30;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    const started = Date.now();
    assert.equal((await t.visit("shop")).status, 200);
    assert.ok(Date.now() - started < 25, "answered without waiting for the slow check");
    await t.settle();
    hang = true;
    t.clock.advance(EDGE_LIMITS.blockMs + 1);
    const s2 = Date.now();
    assert.equal(await (await t.visit("shop")).text(), "v1", "a hung check: the last record (under staleMs)");
    assert.ok(Date.now() - s2 < 1000, "cut off after rpcTimeoutMs");
    const fresh = await t.visit("other");
    assert.equal(fresh.status, 503, "no record at all: 503 after firstWaitMs");
    hang = false;
    for (const r of held.splice(0)) r();
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("a slow DO with no record yet (3 s): the request waits and is served; an answer after the wait is kept for the next request", async () => {
  let delay = 0;
  const t = setup({
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t.deploy("shop", { "index.html": "v1" });
    delay = 3_000;
    const started = Date.now();
    const res = await t.visit("shop");
    assert.equal(res.status, 200, "waited for the waking DO (under firstWaitMs)");
    assert.ok(Date.now() - started >= 2_900);
    await t.settle();
  } finally {
    t.cleanup();
  }
  // The answer comes after the request stopped waiting: kept anyway
  const t2 = setup({
    limits: { firstWaitMs: 50 },
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        await new Promise((r) => setTimeout(r, 200));
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t2.deploy("shop", { "index.html": "v1" });
    assert.equal((await t2.visit("shop")).status, 503, "gave up after firstWaitMs");
    await t2.settle();
    assert.equal(t2.rpc.record, 1);
    const next = await t2.visit("shop");
    assert.equal(next.status, 200, "the late answer was kept");
    assert.equal(t2.rpc.record, 1, "no new check needed");
    await t2.settle();
  } finally {
    t2.cleanup();
  }
});

await test("a check slower than rpcTimeoutMs costs a visitor no more than that: the last version serves, the next visit has the new one", async () => {
  let delay = 0;
  const t = setup({
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t.deploy("shop", { "index.html": "v1" });
    assert.equal(await (await t.visit("shop")).text(), "v1");
    await t.settle();
    await t.deploy("shop", { "index.html": "v2" });
    delay = 1_200;
    t.clock.advance(EDGE_LIMITS.blockMs + 1);
    const started = Date.now();
    assert.equal(await (await t.visit("shop")).text(), "v1");
    assert.ok(Date.now() - started < 800, "not held by the slow check");
    await t.settle();
    assert.equal(await (await t.visit("shop")).text(), "v2");
    // A request that may change something waits for it, so the new version gets it
    delay = 0;
    await t.deploy("shop", { "index.html": "v3" });
    delay = 600;
    t.clock.advance(EDGE_LIMITS.blockMs + 1);
    const sent = Date.now();
    await t.visit("shop", "/", { init: { method: "POST" } });
    assert.ok(Date.now() - sent >= 500, "a POST waits for the check");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("a record older than staleMs waits as long as no record: a DO slower than rpcTimeoutMs serves the visit, not a 503", async () => {
  let delay = 0;
  const t = setup({
    limits: { rpcTimeoutMs: 50, firstWaitMs: 2_000 },
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        return inner.appEdgeRecord(...a);
      }
    })
  });
  try {
    await t.deploy("shop", { "index.html": "v1" });
    assert.equal((await t.visit("shop")).status, 200);
    await t.settle();
    delay = 200;
    t.clock.advance(EDGE_LIMITS.staleMs + 1);
    const res = await t.visit("shop");
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "v1");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("a record check that answers late doesn't bring back the version before; code that loads slowly is kept, also after its visitor gave up, and an older version's doesn't throw out the newer one's", async () => {
  let gate: Promise<void> | null = null;
  let codeGate: Promise<void> | null = null;
  const open = () => {
    let go = () => {};
    const p = new Promise<void>((r) => (go = r));
    return { p, go };
  };
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const t = setup({
    limits: { checkGiveUpMs: 30, codeTimeoutMs: 200 },
    control: (inner) => ({
      ...inner,
      appEdgeRecord: async (...a) => {
        const g = gate;
        gate = null;
        const r = await inner.appEdgeRecord(...a);
        await g;
        return r;
      },
      appEdgeCode: async (...a) => {
        const g = codeGate;
        codeGate = null;
        const r = await inner.appEdgeCode(...a);
        await g;
        return r;
      }
    })
  });
  const app = (v: string) => ({ "index.js": `export default { fetch() { return new Response("${v}") } }` });
  const see = async () => (await t.visit("api")).text();
  try {
    // The record
    await t.deploy("api", app("v1"));
    assert.equal(await see(), "v1");
    await t.settle();
    const late = open();
    gate = late.p;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    await see();
    await pause(40);
    await t.deploy("api", app("v2"));
    await see();
    await pause(20);
    assert.equal(await see(), "v2");
    late.go();
    await t.settle();
    assert.equal(await see(), "v2", "the check of before the deploy answered last");
    // The code: v3's load is still running when v4 is live and loaded
    await t.deploy("api", app("v3"));
    const slow = open();
    codeGate = slow.p;
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    await see();
    await pause(20);
    const third = t.visit("api");
    await pause(20);
    await t.deploy("api", app("v4"));
    t.clock.advance(EDGE_LIMITS.freshMs + 1);
    const also = t.visit("api");
    await pause(20);
    assert.equal(await see(), "v4");
    const loads = t.rpc.code;
    slow.go();
    await Promise.all([third, also, t.settle()]);
    assert.equal(await see(), "v4");
    assert.equal(t.rpc.code, loads, "v4's code is still there");
    const kept = JSON.stringify([...(t.edge as any).codes.items.values()].map((x: any) => x.value));
    assert.ok(kept.includes("v4") && !kept.includes("v3"), "v3's code, and its secrets, aren't kept");
    // Slower than the timeout: that visitor gets a 503, the next one the app, with one load
    await t.deploy("slow", app("slow"));
    const tooSlow = open();
    codeGate = tooSlow.p;
    const before = t.rpc.code;
    assert.equal((await t.visit("slow")).status, 503);
    tooSlow.go();
    await t.settle();
    assert.equal(await (await t.visit("slow")).text(), "slow");
    assert.equal(t.rpc.code, before + 1);
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("two companies with the same app name and code: separate sandboxes, secrets, env.FILES and gateway", async () => {
  const shared = fakeLoader();
  const a = setup({ companyId: "c1", edgeLoader: shared });
  const b = setup({ companyId: "c2", edgeLoader: shared });
  try {
    await saveSecret(a.c.sql, "test-auth-secret", "c1", { name: "RESEND_KEY", value: "re_company_one_111111" });
    await saveSecret(b.c.sql, "test-auth-secret", "c2", { name: "RESEND_KEY", value: "re_company_two_222222" });
    for (const t of [a, b]) await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": '{"secrets": ["RESEND_KEY"]}' });
    const ja = (await (await a.visit("api", "/env")).json()) as any;
    const jb = (await (await b.visit("api", "/env")).json()) as any;
    assert.equal(ja.key, "re_company_one_111111");
    assert.equal(jb.key, "re_company_two_222222");
    assert.equal(ja.files.files.companyId, "c1");
    assert.equal(jb.files.files.companyId, "c2");
    const [la, lb] = shared.calls;
    assert.notEqual(la.id, lb.id);
    assert.ok(la.id.startsWith("c1:") && lb.id.startsWith("c2:"));
    assert.equal(la.code.globalOutbound.gateway.companyId, "c1");
    assert.equal(lb.code.globalOutbound.gateway.companyId, "c2");
    await a.settle();
    await b.settle();
  } finally {
    a.cleanup();
    b.cleanup();
  }
});

await test("a report whose last try failed is lost: the next batch holds only what came after", async () => {
  let fails = 3;
  const t = setup({
    limits: { retryMs: [1, 1] },
    control: (inner) => ({
      ...inner,
      appEdgeReport: async (r) => {
        if (fails-- > 0) throw new Error("DO overloaded");
        return inner.appEdgeReport(r);
      }
    })
  });
  try {
    await t.deploy("api", { "index.js": WORKER_APP });
    for (let i = 0; i < 3; i++) await t.visit("api", "/a");
    await t.settle();
    for (let i = 0; i < 2; i++) await t.visit("api", "/b");
    await t.settle();
    const day = new Date().toISOString().slice(0, 10);
    assert.equal((t.c.sql.exec("SELECT n FROM mail_quota WHERE day = ? AND kind = 'app_request'", day)[0] as any)?.n, 2, "only the second batch counted");
    const lines = readAppLogs(t.c.sql as any, { app: "api", env: "production" });
    assert.ok(lines.every((l) => !l.text.includes("/a")) && lines.filter((l) => l.level === "request").length === 2);
  } finally {
    t.cleanup();
  }
});

await test("paid → free at the edge: once the DO sees the plan, a worker app that needs the card pauses, and runs again when the plan is back", async () => {
  const t = setup();
  try {
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": '{"email": true}' });
    assert.equal((await t.visit("api", "/x")).status, 200);
    (t.c.apps as any).o.isPaid = async () => false;
    (t.c.apps as any).paidCache = null;
    const paused = await t.afterChange("api", "/x");
    assert.equal(paused.status, 503);
    assert.match(await paused.text(), /App paused/);
    (t.c.apps as any).o.isPaid = async () => true;
    (t.c.apps as any).paidCache = null;
    assert.equal((await t.afterChange("api", "/x")).status, 200, "and back");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("an image is decoded once and kept as bytes; file memory is counted in bytes", async () => {
  const t = setup();
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]).toString("base64");
    await t.deploy(MAIN_APP, { "index.html": "<h1>é ü ✓</h1>", "images/hero.png": png });
    for (let i = 0; i < 3; i++) {
      const img = await t.visit(MAIN_APP, "/images/hero.png");
      assert.equal(img.headers.get("content-type"), "image/png");
      assert.deepEqual([...new Uint8Array(await img.arrayBuffer())], [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    }
    assert.equal(t.rpc.file, 1, "fetched and decoded once");
    await t.visit(MAIN_APP, "/");
    assert.equal((t.edge as any).files.bytes, 8 + "<h1>é ü ✓</h1>".length * 2, "8 image bytes, and 2 bytes per character for text beyond Latin-1");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

// ---------- Metering and the monthly budget (usage.ts) ----------

const monthNow = () => new Date().toISOString().slice(0, 7);
const usageOf = (t: ReturnType<typeof setup>, app: string) => {
  const out: Record<string, number> = {};
  for (const r of t.c.apps.usage.rows(monthNow())) if (r.app === app) out[r.metric] = r.amount;
  return out;
};

await test("metering: every visit and its CPU (a worker's run by its wall time, files estimated) ride in the edge's batch, per app; the DO adds them to the month once", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    await t.deploy("api", { "index.js": WORKER_APP });
    for (let i = 0; i < 3; i++) await t.visit("api", "/x");
    for (let i = 0; i < 2; i++) await t.visit(MAIN_APP, "/");
    await t.settle();
    // One batch, or more when the runner is slow (a batch goes flushMs after
    // its first item): what they hold together
    const reports = t.rpc.reports.slice();
    assert.ok(reports.length >= 1, "sent in a batch");
    const byApp: Record<string, Record<string, number>> = {};
    for (const report of reports) {
      assert.match(String(report.retryId), /^[0-9a-f]{16}$/);
      for (const u of report.usage || []) {
        const m = (byApp[u.app] ||= {});
        for (const [k, v] of Object.entries(u.m)) m[k] = (m[k] || 0) + v;
      }
    }
    assert.equal(byApp.api.requests, 3);
    assert.ok(byApp.api.cpu_ms >= 3 && byApp.api.cpu_ms <= 3 * CPU_CHARGE_MAX_MS, "a worker's wall time, capped per request");
    assert.deepEqual(byApp[MAIN_APP], { requests: 2, cpu_ms: 2 * EDGE_CPU_MS }, "the website's files: the estimate");
    assert.equal(usageOf(t, "api").requests, 3);
    assert.equal(usageOf(t, MAIN_APP).requests, 2);
    // The same reports again (a retry): counted once
    for (const report of reports) await t.c.apps.edgeReport(JSON.parse(JSON.stringify(report)));
    assert.equal(usageOf(t, "api").requests, 3, "a report id counts once");
    assert.equal(usageOf(t, MAIN_APP).requests, 2, "a report id counts once");
    const s = await t.c.apps.usageStatus(true);
    const want = 5 * USAGE_PRICES.requests + (byApp.api.cpu_ms + 2 * EDGE_CPU_MS) * USAGE_PRICES.cpu_ms;
    assert.ok(Math.abs(s.cost - want) < 1e-12, `cost ${s.cost} = ${want}`);
    assert.equal(s.cap, USAGE_CAPS.paid);
  } finally {
    t.cleanup();
  }
});

await test("a report that failed goes again with its id: one that did arrive, its answer lost, isn't counted twice; a lost one isn't lost", async () => {
  for (const arrived of [true, false]) {
    const ids: string[] = [];
    const t = setup({
      limits: { retryMs: [1, 1] },
      control: (inner) => ({
        ...inner,
        appEdgeReport: async (r: any) => {
          ids.push(r.retryId);
          if (ids.length > 1) return inner.appEdgeReport(r);
          if (arrived) await inner.appEdgeReport(r);
          throw new Error("Network connection lost.");
        }
      })
    });
    try {
      await t.deploy("api", { "index.js": WORKER_APP });
      ids.length = 0;
      for (let i = 0; i < 3; i++) await t.visit("api", "/x");
      await t.settle();
      assert.ok(ids.length >= 2 && ids[0] === ids[1], JSON.stringify(ids));
      assert.equal(usageOf(t, "api").requests, 3, `arrived: ${arrived}`);
      assert.equal(t.hits.length, 3);
    } finally {
      t.cleanup();
    }
  }
});

await test("the monthly budget: reached, this isolate stops running app code at once (503 'paused for this month'), files and the website stay up; another isolate within its record check; a raised budget or a new month runs it again", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    await t.deploy("api", { "index.js": WORKER_APP });
    await t.deploy("landing", { "index.html": "<h1>landing</h1>" });
    assert.equal((await t.visit("api", "/x")).status, 200);
    // $2.50 of rows written against a $2 budget
    t.c.apps.usage.setCap(2);
    t.c.apps.usage.add("api", { rows_written: 2.5e6 });
    await t.c.apps.usageStatus(true);
    assert.equal((await t.visit("api", "/x")).status, 200, "until this isolate has heard: the budget lags by one batch");
    await t.settle();
    const paused = await t.visit("api", "/x");
    assert.equal(paused.status, 503, "the report's answer stops this isolate at once");
    assert.match(await paused.text(), /used its monthly budget/);
    assert.equal(paused.headers.get("retry-after"), "3600");
    assert.equal((await t.visit("landing", "/")).status, 200, "static apps (files only) are still served");
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200, "the website stays online");
    const rec = await t.c.apps.record("api", "production");
    assert.ok(rec.budget && Date.parse(rec.budget) > Date.now(), "the record says until when");
    // Another isolate: its first record check
    const other = new AppEdge({ now: () => Date.now(), control: () => edgeControlOf(t.c.apps), limits: { flushMs: 5 } });
    assert.equal((await other.serve(new Request("https://api--acme.openpolsia.app/x"), t.env, t.ctx, t.target("api"))).status, 503);
    // The owner raises the budget: the next record check runs it again
    const raised = await t.c.apps.setBudget(10);
    assert.ok(!("error" in raised) && !raised.status.reached);
    assert.equal((await t.afterChange("api", "/x")).status, 200, "runs again after a raise");
    // A new month: last month's use no longer counts
    t.c.apps.usage.setCap(2);
    await t.c.apps.usageStatus(true);
    assert.equal((await t.afterChange("api", "/x")).status, 503);
    t.c.sql.exec("UPDATE usage_month SET month = '2000-01'");
    await t.c.apps.usageStatus(true);
    assert.equal((await t.afterChange("api", "/x")).status, 200, "runs again in a new month");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("bursts: requests that run app code meet the company's rate limit (APP_RATE), files don't; without the binding nothing is limited", async () => {
  const t = setup();
  try {
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>" });
    await t.deploy("api", { "index.js": WORKER_APP });
    const keys: string[] = [];
    let left = 2;
    t.env.APP_RATE = { limit: async (o: { key: string }) => (keys.push(o.key), { success: left-- > 0 }) };
    assert.equal((await t.visit("api", "/")).status, 200);
    assert.equal((await t.visit("api", "/")).status, 200);
    const burst = await t.visit("api", "/");
    assert.equal(burst.status, 429);
    assert.equal(burst.headers.get("retry-after"), "10");
    assert.match(await burst.text(), /too many visits right now/);
    assert.deepEqual([...new Set(keys)], ["c1"], "per company");
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200, "the website's pages aren't limited");
    t.env.APP_RATE = { limit: async () => { throw new Error("down"); } };
    assert.equal((await t.visit("api", "/")).status, 200, "a failing limiter lets requests through");
    await t.settle();
  } finally {
    t.cleanup();
  }
});

await test("CPU at the edge: timed to the end of the response body, charged at most CPU_CHARGE_MAX_MS (an app waiting 5 s isn't billed 5 s of CPU)", async () => {
  const t = setup();
  try {
    await t.deploy("api", {
      "index.js": `export default { async fetch(request) {
        const u = new URL(request.url);
        if (u.pathname === "/wait") { await new Promise((r) => setTimeout(r, 300)); return new Response("waited"); }
        const body = new ReadableStream({ async start(c) { c.enqueue(new TextEncoder().encode("a")); await new Promise((r) => setTimeout(r, 30)); c.enqueue(new TextEncoder().encode("b")); c.close(); } });
        return new Response(body);
      } };`
    });
    const reports: EdgeReport[] = [];
    const real = new AppEdge({ now: () => Date.now(), control: () => ({ ...edgeControlOf(t.c.apps), appEdgeReport: async (r: EdgeReport) => (reports.push(JSON.parse(JSON.stringify(r))), t.c.apps.edgeReport(r)) }), limits: { flushMs: 5 } });
    const pending: Promise<unknown>[] = [];
    const ctx: any = { ...t.ctx, waitUntil: (p: Promise<unknown>) => void pending.push(p) };
    const cpuOf = async (path: string) => {
      reports.length = 0;
      const res = await real.serve(new Request("https://api--acme.openpolsia.app" + path), t.env, ctx, t.target("api"));
      await res.text();
      while (pending.length) await Promise.all(pending.splice(0));
      await real.flushAll(t.env);
      return reports.flatMap((r) => r.usage || []).filter((u) => u.app === "api").reduce((n, u) => n + (u.m.cpu_ms || 0), 0);
    };
    assert.equal(await cpuOf("/wait"), CPU_CHARGE_MAX_MS, "300 ms of waiting: charged the cap");
    const streamed = await cpuOf("/stream");
    assert.ok(streamed >= 25 && streamed <= CPU_CHARGE_MAX_MS, "the body's 30 ms count: " + streamed);
  } finally {
    t.cleanup();
  }
});

await test("an unclaimed agent trial's preview (AppTarget.trial): the platform's interstitial first (a wrong token still 404), Continue sets the cookie and goes back on this host only, then the app with the strict policy on every answer", async () => {
  const t = setup({ paid: false });
  try {
    await t.deploy("shop", { "index.html": "<h1>Shop</h1><form action=https://evil.example><input name=pw></form>", "logo.png": "x", "style.css": "h1{}" }, false);
    const tok = t.token("shop");
    const origin = `https://shop--preview-${tok}--${SLUG}.firmkit.dev`;
    const serve = (path: string, headers: Record<string, string> = {}, token = tok, init: RequestInit = {}) =>
      t.edge.serve(new Request(`https://shop--preview-${token}--${SLUG}.firmkit.dev${path}`, { headers, ...init }), t.env, t.ctx, t.target("shop", "preview", { token, trial: true }));
    const page = { accept: "text/html,application/xhtml+xml", "sec-fetch-dest": "document" };
    // A wrong token: no app at all (the interstitial says nothing either)
    assert.equal((await serve("/", page, "wrongtoken123")).status, 404);
    const first = await serve("/?a=1", page);
    assert.equal(first.status, 200);
    const html = await first.text();
    assert.match(html, /Draft made by an AI agent/);
    assert.match(html, /on a Firmkit trial/);
    assert.match(html, /Don't enter passwords, payment details/);
    assert.ok(html.includes(`<form method="post" action="${TRIAL_CONTINUE_PATH}">`), "Continue is a POST");
    assert.ok(html.includes(`name="to" value="/?a=1"`), "back to the same page");
    const nonce = /name="nonce" value="([^"]+)"/.exec(html)![1];
    assert.ok(!html.includes("<h1>Shop</h1>"), "not the app's page");
    // Its own policy lets its form post to this host (it is never sandboxed)
    const ipolicy = first.headers.get("content-security-policy") || "";
    assert.match(ipolicy, /default-src 'none'/);
    assert.match(ipolicy, /form-action 'self'/);
    assert.ok(!ipolicy.includes("sandbox"));
    assert.equal(first.headers.get("cache-control"), "no-store");
    const post = (body: Record<string, string>, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
      serve(TRIAL_CONTINUE_PATH, { ...page, "content-type": "application/x-www-form-urlencoded", ...headers }, tok, { method: "POST", body: new URLSearchParams(body).toString() });
    const noCookie = (r: Response, what: string) => {
      assert.equal(r.status, 200, what);
      assert.equal(r.headers.get("set-cookie"), null, what);
    };
    // No click, no cookie: a GET there, another site's post, a bad or old nonce
    noCookie(await serve(`${TRIAL_CONTINUE_PATH}?to=%2F`, page), "GET");
    noCookie(await post({ to: "/", nonce }, { "sec-fetch-site": "cross-site" }), "cross-site");
    noCookie(await post({ to: "/" }), "no nonce");
    noCookie(await post({ to: "/", nonce: nonce.replace(/.$/, (c) => (c === "A" ? "B" : "A")) }), "a forged nonce");
    const old = await trialNonce("test-auth-secret", new URL(origin).host, Date.now() - TRIAL_NONCE_MS - 1000);
    noCookie(await post({ to: "/", nonce: old }), "an old nonce");
    const otherHost = await trialNonce("test-auth-secret", "shop--preview-othertoken1--acme.firmkit.dev");
    noCookie(await post({ to: "/", nonce: otherHost }), "another host's nonce");
    // Continue (the form): the cookie for this host, back to this page
    const go = await post({ to: "/?a=1", nonce });
    assert.equal(go.status, 303);
    assert.equal(go.headers.get("location"), `${origin}/?a=1`);
    assert.match(go.headers.get("set-cookie") || "", new RegExp(`^${TRIAL_COOKIE}=1; Path=/; Max-Age=\\d+; Secure; HttpOnly; SameSite=Lax$`));
    assert.ok(!/domain=/i.test(go.headers.get("set-cookie") || ""), "host-only: never a cookie for the parent firmkit.dev");
    // Never off this host, also after the URL is normalized
    for (const evil of ["https://evil.example/", "//evil.example/", "/\\evil.example", "javascript:alert(1)", "/.//evil.com", "/x/..//evil.com", "/%2e//evil.com", "/./\\evil.com", "\\\\evil.com"]) {
      const r = await post({ to: evil, nonce });
      assert.equal(r.status, 303, evil);
      assert.equal(r.headers.get("location"), `${origin}/`, evil);
    }
    // With the cookie: the app, under the strict policy
    const app = await serve("/", { ...page, cookie: `x=y; ${TRIAL_COOKIE}=1` });
    assert.equal(app.status, 200);
    assert.match(await app.text(), /<h1>Shop<\/h1>/);
    const csp = app.headers.get("content-security-policy") || "";
    assert.ok(csp.includes(TRIAL_CSP), csp);
    for (const d of ["connect-src 'none'", "form-action 'none'", "frame-ancestors 'none'", "sandbox allow-scripts", "default-src 'self' 'unsafe-inline' data:"]) assert.ok(TRIAL_CSP.includes(d), d);
    assert.equal(app.headers.get("x-frame-options"), "DENY");
    // Not a page view (a stylesheet): no interstitial, the policy all the same
    const css = await serve("/style.css", { accept: "text/css", "sec-fetch-dest": "style" });
    assert.equal(css.status, 200);
    assert.ok((css.headers.get("content-security-policy") || "").includes(TRIAL_CSP));
    // A 404 of the app gets it too (not only 200 HTML)
    const missing = await serve("/nope", { ...page, cookie: `${TRIAL_COOKIE}=1` });
    assert.equal(missing.status, 404);
    assert.ok((missing.headers.get("content-security-policy") || "").includes(TRIAL_CSP));
    // Any other company's preview: none of this
    const plain = await t.edge.serve(new Request(`https://shop--preview-${tok}--${SLUG}.openpolsia.app/`, { headers: page }), t.env, t.ctx, t.target("shop", "preview", { token: tok }));
    assert.match(await plain.text(), /<h1>Shop<\/h1>/);
    assert.equal(plain.headers.get("content-security-policy"), null);
  } finally {
    t.cleanup();
  }
});

// ---------- Traffic rules ("block" in openpolsia.json, app-traffic.ts) ----------

await test('traffic rules: "block" checked at deploy (a list, known fields, no empty rule, value needs header, at most 50, country, path, ip, header name)', () => {
  const err = (raw: unknown) => {
    const r = parseBlock(raw);
    assert.ok("error" in r, `refused: ${JSON.stringify(raw)}`);
    return (r as { error: string }).error;
  };
  assert.match(err({ userAgent: "x" }), /"block" in openpolsia\.json is a list of rules/);
  assert.match(err([{ userAgent: "x", agent: "y" }]), /Rule 1 .* unknown keys \(agent\)/);
  assert.match(err([{ path: "/a" }, {}]), /Rule 2 .* is empty: it would block every request/);
  assert.match(err([{ value: "prod" }]), /"value" without "header"/);
  assert.match(err(Array.from({ length: MAX_BLOCK_RULES + 1 }, () => ({ path: "/x" }))), /51 rules; at most 50/);
  assert.match(err([{ country: "China" }]), /isn't a country code \(ISO 3166-1 alpha-2/);
  assert.match(err([{ country: "UK" }]), /the United Kingdom is "GB"/, "UK isn't ISO's code");
  assert.match(err([{ country: "ZZ" }]), /isn't a country code/);
  assert.match(err([{ path: "api" }]), /starts with \//);
  assert.match(err([{ ip: "1.2.3.256" }]), /isn't an IP address or range/);
  assert.match(err([{ ip: "10.0.0.0/33" }]), /isn't an IP address or range/);
  assert.match(err([{ ip: "2001:db8::/129" }]), /isn't an IP address or range/);
  assert.match(err([{ header: "x tt" }]), /isn't a header name/);
  assert.match(err([{ userAgent: "" }]), /a text that isn't empty/);
  assert.match(err([{ country: 86 }]), /a text that isn't empty/);
  assert.match(err(["Go-http-client/2.0"]), /isn't an object/);
  assert.match(err(Array.from({ length: 40 }, (_, i) => ({ userAgent: "x".repeat(400) + i }))), /is over 8 KB/);
  assert.deepEqual(parseBlock([]), { value: [] });
  assert.deepEqual(parseBlock([{ header: "X-TT-Env", value: "prod", country: "cn", userAgentContains: "ByteSpider" }, { ip: " 2001:DB8::/32 " }]), {
    value: [{ header: "x-tt-env", value: "prod", country: "CN", userAgentContains: "bytespider" }, { ip: "2001:db8::/32" }]
  });
  // Trimmed (Headers trims a value, so " prod " could never match), canonical, normalized
  assert.deepEqual(parseBlock([{ header: " x-tt-env ", value: " prod ", userAgent: " Go-http-client/2.0 ", country: "t1" }, { path: "//api//%76%31" }]), {
    value: [{ header: "x-tt-env", value: "prod", userAgent: "Go-http-client/2.0", country: "T1" }, { path: "/api/v1" }]
  });
  const ips = (list: string[]) => (parseBlock(list.map((ip) => ({ ip }))) as { value: { ip: string }[] }).value.map((r) => r.ip);
  assert.deepEqual(ips(["203.0.113.7/32", "203.0.113.9/24", "2001:0DB8:0:0::/32", "::ffff:203.0.113.0/120", "1:0:0:2:0:0:0:3", "0:0:0:0:0:0:0:1", "2001:db8:0:1:1:1:1:1"]), [
    "203.0.113.7",
    "203.0.113.0/24",
    "2001:db8::/32",
    "203.0.113.0/24",
    "1:0:0:2::3",
    "::1",
    "2001:db8:0:1:1:1:1:1"
  ]);
  assert.match(err([{ ip: "::ffff:203.0.113.0/24" }]), /counts from 96: "::ffff:203\.0\.113\.0\/120" is "203\.0\.113\.0\/24"/);
  // The size in bytes (UTF-8), not characters
  assert.match(err(Array.from({ length: 9 }, (_, i) => ({ userAgent: "é".repeat(480) + i }))), /is over 8 KB/);
  assert.ok("value" in parseBlock(Array.from({ length: 9 }, (_, i) => ({ userAgent: "e".repeat(480) + i }))));
});

await test("traffic rules: matching (header present or exact, user agent exact or any-case piece, country, path prefix, IPv4/IPv6 and CIDR); all of a rule, any rule, the first that matches", () => {
  const rules = (parseBlock([
    { userAgent: "Go-http-client/2.0", header: "x-tt-env", value: "prod" },
    { header: "x-tt-logid" , country: "CN" },
    { userAgentContains: "bytespider" },
    { path: "/admin" },
    { ip: "203.0.113.0/24" },
    { ip: "2001:db8::/32" },
    { ip: "198.51.100.7" }
  ]) as { value: any[] }).value;
  const v = (h: Record<string, string> = {}, o: { path?: string; country?: string; ip?: string } = {}) =>
    blockedBy(rules, { headers: new Headers(h), path: o.path || "/", country: o.country || "NL", ip: o.ip || "192.0.2.1" });
  assert.equal(v(), 0, "an ordinary visitor");
  assert.equal(v({ "user-agent": "Go-http-client/2.0", "X-TT-ENV": "prod" }), 1, "the header name in any case, the user agent exactly");
  assert.equal(v({ "user-agent": "Go-http-client/2.0", "x-tt-env": "boe" }), 0, "another value");
  assert.equal(v({ "user-agent": "Go-http-client/2.0" }), 0, "all of a rule must match");
  assert.equal(v({ "user-agent": "go-http-client/2.0", "x-tt-env": "prod" }), 0, "userAgent is exact");
  assert.equal(v({ "x-tt-logid": "" }, { country: "CN" }), 2, "present (also empty)");
  assert.equal(v({ "x-tt-logid": "abc" }, { country: "US" }), 0, "another country");
  assert.equal(v({ "user-agent": "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)" }), 3, "a piece of the user agent, any case");
  assert.equal(v({}, { path: "/admin/users" }), 4, "a path that starts with it");
  assert.equal(v({}, { path: "/api/admin" }), 0);
  assert.equal(v({}, { ip: "203.0.113.200" }), 5);
  assert.equal(v({}, { ip: "203.0.114.1" }), 0);
  assert.equal(v({}, { ip: "::ffff:203.0.113.9" }), 5, "an IPv4 address written as IPv6");
  assert.equal(v({}, { ip: "2001:db8:1234::1" }), 6);
  assert.equal(v({}, { ip: "2001:db9::1" }), 0);
  assert.equal(v({}, { ip: "198.51.100.7" }), 7, "one address");
  assert.equal(v({}, { ip: "198.51.100.8" }), 0);
  assert.equal(v({}, { ip: "not an ip" }), 0);
  assert.equal(v({ "user-agent": "Go-http-client/2.0", "x-tt-env": "prod" }, { path: "/admin" }), 1, "the first rule that matches");
  assert.equal(blockedBy(undefined, { headers: new Headers(), path: "/", country: "", ip: "" }), 0);
  // Paths as rules see them: escapes decoded, runs of / as one, case kept;
  // a prefix, so "/admin" also blocks "/administrator" (for bots, not access control)
  assert.equal(v({}, { path: "//admin" }), 4);
  assert.equal(v({}, { path: "/%61dmin/x" }), 4);
  assert.equal(v({}, { path: "/administrator" }), 4);
  assert.equal(v({}, { path: "/Admin" }), 0, "case kept");
  assert.equal(normalPath("/a%zz/%E2%82%AC/%E2"), "/a%zz/€/%E2", "an escape that doesn't decode stays");
  // A stored list that isn't one never stops the app
  const none = { headers: new Headers({ "user-agent": "x" }), path: "/", country: "", ip: "" };
  assert.equal(blockedBy("x" as any, none), 0);
  assert.equal(blockedBy([null, 7, { userAgent: "x" }] as any, none), 3, "the readable rules keep their place");
  assert.equal(storedConfig('{"block": "x", "redirect": "https://a.example"}')!.block, undefined);
  assert.equal(formatCidr(parseCidr("2001:db8::1:0:0:1")!), "2001:db8::1:0:0:1", "the first of two equal runs");
  assert.deepEqual(parseIp("::1"), { v: 6, n: 1n });
  assert.deepEqual(parseIp("1:2:3:4:5:6:7:8"), { v: 6, n: 0x00010002000300040005000600070008n });
  assert.equal(parseIp("1:2:3:4:5:6:7"), null);
  assert.equal(parseIp("1::2::3"), null);
  assert.deepEqual(parseCidr("10.1.2.3/8"), { v: 4, net: 10n << 24n, bits: 8 }, "bits past the prefix are dropped");
  assert.deepEqual(parseCidr("::ffff:10.0.0.0/104"), { v: 4, net: 10n << 24n, bits: 8 });
});

await test("traffic rules at the edge: a blocked request gets a 403 before the app's code (nothing loaded, no log line, not toward the daily limit), metered as one request with no app CPU and counted per rule; preview and live each have their own; static apps too; appLogs shows the counts", async () => {
  const t = setup();
  try {
    // Every run of app code, in any sandbox
    let runs = 0;
    const loader = t.env.LOADER;
    t.env.LOADER = {
      get: (id: string, cb: () => any) => {
        const w = loader.get(id, cb);
        return { ...w, getEntrypoint: (...a: any[]) => { const e = w.getEntrypoint(...a); return { ...e, fetch: (...b: any[]) => (runs++, e.fetch(...b)) }; } };
      }
    };
    const block = [{ userAgent: "Go-http-client/2.0", header: "x-tt-env", value: "prod" }, { country: "CN", path: "/mcp" }, { ip: "203.0.113.0/24" }];
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": JSON.stringify({ block }) });
    const bot = { headers: { "user-agent": "Go-http-client/2.0", "x-tt-env": "prod", "x-tt-logid": "2026121400000000" } };
    const res = await t.visit("api", "/mcp", { init: bot });
    assert.equal(res.status, 403);
    assert.equal(await res.text(), "Blocked by this site's traffic rules (rule 1).\n");
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(runs, 0, "no app code ran");
    assert.equal(t.rpc.code, 0, "its code wasn't even fetched");
    assert.equal((await t.visit("api", "/mcp", { country: "CN" })).status, 403, "rule 2");
    assert.equal((await t.visit("api", "/", { country: "CN" })).status, 200, "rule 2 is only /mcp");
    assert.equal(runs, 1);
    assert.equal((await t.visit("api", "/x", { init: { headers: { "cf-connecting-ip": "203.0.113.50" } } })).status, 403, "rule 3, POSTs and all");
    assert.equal((await t.visit("api", "/x", { init: { method: "POST", body: "a", headers: { "cf-connecting-ip": "203.0.113.51" } } })).status, 403);
    assert.equal((await t.visit("api", "/mcp", { init: { headers: { "user-agent": "Go-http-client/2.0" } } })).status, 200, "a user agent alone isn't rule 1");
    assert.equal(runs, 2);
    await t.settle();
    const reports = t.rpc.reports.slice();
    const blocked: Record<number, number> = {};
    for (const r of reports) for (const b of r.blocked || []) if (b.app === "api" && b.env === "production") blocked[b.rule] = (blocked[b.rule] || 0) + b.n;
    assert.deepEqual(blocked, { 1: 1, 2: 1, 3: 2 }, "counted per rule");
    assert.equal(reports.reduce((n, r) => n + r.requests, 0), 2, "only the two that ran count toward the daily limit");
    const usage = { requests: 0, cpu_ms: 0 };
    for (const r of reports) for (const u of r.usage || []) if (u.app === "api") (usage.requests += u.m.requests || 0), (usage.cpu_ms += u.m.cpu_ms || 0);
    assert.equal(usage.requests, 6, "every request is metered: a blocked one too (one Workers request)");
    assert.ok(usage.cpu_ms >= 4 * EDGE_CPU_MS + 2 && usage.cpu_ms <= 4 * EDGE_CPU_MS + 2 * CPU_CHARGE_MAX_MS, "a blocked one: EDGE_CPU_MS");
    const logs = t.c.apps.logs({ app: "api" }) as any;
    assert.equal(logs.count, 2 * 2, "only the two that ran left lines (a console line and a request line each)");
    const day = new Date().toISOString().slice(0, 10);
    assert.deepEqual(logs.blocked, [{ day, rule: 1, requests: 1 }, { day, rule: 2, requests: 1 }, { day, rule: 3, requests: 2 }]);
    assert.match(logs.blockedNote, /3 now/);
    // A report sent again isn't counted twice
    for (const r of reports) await t.c.apps.edgeReport(JSON.parse(JSON.stringify(r)));
    assert.deepEqual((t.c.apps.logs({ app: "api" }) as any).blocked.map((b: any) => b.requests), [1, 1, 2]);

    // The preview has its own rules: the live version keeps its until a promote
    t.c.write("apps/api/openpolsia.json", JSON.stringify({ block: [{ userAgentContains: "curl" }] }));
    const pre = await t.c.apps.deploy({ name: "api" }, SLUG);
    assert.equal(pre.error, undefined);
    assert.match(String((pre as any).config?.block), /^1 traffic rule: a matching request gets a 403 before the app runs/);
    const tok = t.token("api");
    assert.equal((await t.visit("api", "/", { env: "preview", token: tok, init: { headers: { "user-agent": "curl/8.0" } } })).status, 403, "the preview's rule");
    assert.equal((await t.visit("api", "/mcp", { env: "preview", token: tok, country: "CN" })).status, 200, "not the live version's");
    assert.equal((await t.visit("api", "/", { env: "preview", token: "wrong", init: { headers: { "user-agent": "curl/8.0" } } })).status, 404, "a preview without its token is still not there");
    assert.equal((await t.afterChange("api", "/", { init: { headers: { "user-agent": "curl/8.0" } } })).status, 200, "live: still its own rules");
    assert.equal((await t.visit("api", "/mcp", { country: "CN" })).status, 403);
    await t.settle();
    assert.deepEqual((t.c.apps.logs({ app: "api", env: "preview" }) as any).blocked.map((b: any) => [b.rule, b.requests]), [[1, 1]]);

    // A static app (and the website) too
    await t.deploy(MAIN_APP, { "index.html": "<h1>home</h1>", "openpolsia.json": '{"block": [{"userAgentContains": "GPTBot"}]}' });
    assert.equal((await t.visit(MAIN_APP, "/", { init: { headers: { "user-agent": "Mozilla/5.0 (compatible; GPTBot/1.2)" } } })).status, 403);
    assert.equal((await t.visit(MAIN_APP, "/")).status, 200);
    await t.settle();
    const site = t.c.apps.logs({ app: MAIN_APP }) as any;
    assert.deepEqual(site.blocked.map((b: any) => [b.rule, b.requests]), [[1, 1]], "a static app has no log lines, but its counts");

    // Refused at deploy, with what is wrong
    t.c.write("apps/api/openpolsia.json", '{"block": [{"useragent": "x"}]}');
    assert.match(String((await t.c.apps.deploy({ name: "api" }, SLUG)).error), /Rule 1 of "block" in openpolsia\.json has unknown keys \(useragent\)/);
    t.c.write("apps/api/openpolsia.json", '{"block": [{}]}');
    assert.match(String((await t.c.apps.deploy({ name: "api" }, SLUG)).error), /is empty/);
  } finally {
    t.cleanup();
  }
});

await test("traffic rules before every kind of app work: an app with a database (no AppHost woken), the cache in front (not asked); promote puts the preview's rules live; the country through the catch-all's edge worker; stored rules that can't be read never stop the app", async () => {
  const t = setup();
  try {
    const bot = { headers: { "user-agent": "Go-http-client/2.0", "x-tt-env": "prod" } };
    const block = JSON.stringify({ block: [{ userAgent: "Go-http-client/2.0", header: "x-tt-env", value: "prod" }, { country: "CN" }] });
    // A class App: its AppHost isn't even started
    await t.deploy("notes", {
      "index.js": 'import { DurableObject } from "cloudflare:workers";\nexport class App extends DurableObject { async fetch(request) { return new Response("notes " + new URL(request.url).pathname) } }',
      "openpolsia.json": block
    });
    assert.equal((await t.visit("notes", "/list", { init: bot })).status, 403);
    assert.ok(!t.c.hosts.hosts.has("c1:notes:production:App:main"), "no AppHost woken");
    assert.equal(t.c.facets.running.has("notes:production"), false);
    assert.equal(await (await t.visit("notes", "/list")).text(), "notes /list");
    assert.ok(t.c.hosts.hosts.has("c1:notes:production:App:main"), "an ordinary visitor reaches it");

    // The cache in front (cache.enabled): never asked for a blocked request
    let front = 0;
    t.ctx.exports.AppFront = () => ({ fetch: async () => (front++, new Response("from the front")) });
    await t.deploy("api", { "index.js": WORKER_APP, "openpolsia.json": JSON.stringify({ cache: { enabled: true }, ...JSON.parse(block) }) });
    assert.equal((await t.visit("api", "/", { init: bot })).status, 403);
    assert.equal(front, 0, "the cache in front wasn't asked");
    assert.equal(await (await t.visit("api", "/")).text(), "from the front");
    assert.equal(front, 1);
    delete t.ctx.exports.AppFront;

    // Promote: the preview's rules go live with it
    t.c.write("apps/api/openpolsia.json", JSON.stringify({ block: [{ userAgentContains: "curl" }] }));
    assert.equal((await t.c.apps.deploy({ name: "api" }, SLUG)).error, undefined);
    const curl = { headers: { "user-agent": "curl/8.0" } };
    assert.equal((await t.afterChange("api", "/", { init: curl })).status, 200, "live: not yet");
    t.c.apps.promote("api", SLUG);
    assert.equal((await t.afterChange("api", "/", { init: curl })).status, 403, "live after promote");
    assert.equal((await t.visit("api", "/", { init: bot })).status, 200, "the old live rules are gone");

    // Through the catch-all's edge worker request.cf is the edge's (NL): the signed country counts (CN)
    const secret = "edge-secret";
    const ts = String(Math.floor(Date.now() / 1000));
    const fwdHost = "notes.example.com";
    const sig = await signForward(secret, signedText({ ts, method: "GET", host: fwdHost, proto: "https:", ip: "198.51.100.1", country: "CN" }));
    const raw = new Request("https://fallback.openpolsia.com/list", {
      headers: { [EDGE_HEADERS.host]: fwdHost, [EDGE_HEADERS.proto]: "https:", [EDGE_HEADERS.ip]: "198.51.100.1", [EDGE_HEADERS.country]: "CN", [EDGE_HEADERS.ts]: ts, [EDGE_HEADERS.sig]: sig }
    });
    const fwd = (await forwardedRequest(raw, { EDGE_FORWARD_SECRET: secret, BETTER_AUTH_URL: "https://openpolsia.com" } as any)) as { request: Request };
    assert.ok(fwd.request, "a good signature");
    Object.defineProperty(fwd.request, "cf", { value: { country: "NL" } });
    assert.equal((await t.edge.serve(fwd.request, t.env, t.ctx, t.target("notes", "production", { via: "custom-domain" }))).status, 403, "rule 2 by the visitor's country");
    assert.equal((await t.visit("notes", "/list", { country: "NL" })).status, 200);

    // A stored rule list that can't be read (a bad header name in it): served, logged
    await t.settle();
    t.c.sql.exec("UPDATE app_version SET config = ? WHERE app = 'notes'", JSON.stringify({ block: [{ header: "bad name" }] }));
    (t.c.apps as any).recordsChanged();
    assert.equal(await (await t.afterChange("notes", "/list")).text(), "notes /list", "not matched, never an error");
    assert.deepEqual([...(t.edge as any).records.values()].find((r: any) => r.rec.app === "notes").rec.version.block, [{ header: "bad name" }], "the edge has the bad rule");
    t.c.sql.exec("UPDATE app_version SET config = ? WHERE app = 'notes'", JSON.stringify({ block: "no list" }));
    (t.c.apps as any).recordsChanged();
    assert.equal(await (await t.afterChange("notes", "/list")).text(), "notes /list");
    await t.settle();
    await t.c.hosts.settle();
  } finally {
    t.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
