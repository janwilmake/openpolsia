// Several hostnames on one app environment (domains.ts, migration 0110), as a
// Cloudflare Worker has several custom domains: two hostnames serve the same
// app through the real worker (GET and POST, no redirect; the other one
// names the main one as canonical), the main address is the one for links
// (the openpolsia.app redirect, activeOwnDomains), primary makes another one
// main, removing the main one makes the oldest other one main, the panel's
// "change" replaces only the main one, a hostname of another company can't
// be taken, one of another app of the company moves there with the move
// tool, and the migration on rows from before it. x and www.x on one app:
// a page load on the one that isn't main goes on to the main one (301),
// any other method is served; setupDomain adds www.x next to x and x next
// to www.x; a bare domain sent on to www (domain_alias) stays as it was; the
// move tool keeps x and www.x as they were, also into an app with a main
// address of its own (to_twin, migration 0139). A
// domain bought here: x is the address and www.x is sent on to it, unless
// www was asked for or connected before.
// Nothing live: Cloudflare's API is faked (any other request fails the
// test); Node's SQLite stands in for D1, with every migration applied;
// worker apps run in the fake loader (scripts/app-fakes.ts).
// Run: node scripts/check.mjs domain-hosts
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import worker from "../src/worker";
import { connectDomain, getTargetDomain, getTargetDomains, releaseDomain, removeAppDomain } from "../src/capabilities/domains/domains";
import { addAlias, checkDomainForAi, checkPendingDomains, connectAppDomain, domainStatus, getAlias, releaseAlias, setupDomain, storedDomainStatuses } from "../src/capabilities/domains/domain-setup";
import { getRow } from "../src/capabilities/domains/host-routes";
import { buildGuide, guideText } from "../src/capabilities/domains/domain-guide";
import { activeOwnDomains, ownDomainHosts } from "../src/capabilities/hosting/app-address";
import { runMoveTool } from "../src/mcp/mcp-move";
import { applyDomainMove, planDomainMove, reverseDomainMove } from "../src/capabilities/domains/domain-manage";
import { appEdge } from "../src/capabilities/hosting/app-edge";
import { edgeControlOf, fakeCompany, hostControlOf } from "./app-fakes";

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 10).join("\n  "));
  }
}

const ROOT = process.env.OP_ROOT || process.cwd();
const MIGRATIONS = readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort();

// ---------- D1 on Node's SQLite ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a.map((x) => (x === undefined ? null : typeof x === "boolean" ? (x ? 1 : 0) : x))),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  // D1's batch: in order, all or nothing
  const batch = async (list: any[]) => {
    db.exec("BEGIN");
    try {
      const out = list.map((s) => s.runNow());
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return { prepare: (sql: string) => stmt(sql), batch } as unknown as D1Database;
}

function freshDb(upTo?: string) {
  const db = new DatabaseSync(":memory:");
  for (const f of MIGRATIONS) {
    if (upTo && f >= upTo) break;
    db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  }
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme-co.com', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${now}', 1), ('c3', 'u1', 'Side', 'side', 'manual', '${now}', 1);
  `);
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));

// ---------- Cloudflare for SaaS, faked: every hostname active at once ----------

const cf = { hostnames: new Map<string, string>(), calls: [] as string[], n: 0, /** Not served anymore */ blocked: new Set<string>() };
const CF_ZONES = new Set(["twin-co.com", "wwwfirst-co.com", "alias-co.com"]);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  // DNS-over-HTTPS: nothing (no record anywhere), but Cloudflare's
  // nameservers for the zones in CF_ZONES (their bare domain can point to us)
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") {
    const name = u.searchParams.get("name") || "";
    if (u.searchParams.get("type") === "NS" && CF_ZONES.has(name)) return Response.json({ Status: 0, Answer: [{ name, type: 2, data: "ada.ns.cloudflare.com." }] });
    return Response.json({ Status: 0, Answer: [] });
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  const path = u.pathname.replace("/client/v4", "");
  cf.calls.push(`${req.method} ${path}`);
  const m = path.match(/^\/zones\/z_saas\/custom_hostnames(?:\/([^/]+))?$/);
  if (!m) return Response.json({ success: false, errors: [{ code: 7000, message: "No route" }] }, { status: 404 });
  const view = (id: string) => ({ id, hostname: cf.hostnames.get(id), status: cf.blocked.has(cf.hostnames.get(id)!) ? "blocked" : "active", ssl: { status: "active", method: "http" } });
  if (req.method === "POST") {
    const body = (await req.json()) as { hostname: string };
    const id = `ch_${++cf.n}`;
    cf.hostnames.set(id, body.hostname);
    return Response.json({ success: true, errors: [], result: view(id) });
  }
  if (!m[1] || !cf.hostnames.has(m[1])) return Response.json({ success: false, errors: [{ code: 1436, message: "not found" }] }, { status: 404 });
  if (req.method === "DELETE") {
    cf.hostnames.delete(m[1]);
    return Response.json({ success: true, errors: [], result: { id: m[1] } });
  }
  return Response.json({ success: true, errors: [], result: view(m[1]) });
}) as typeof fetch;

function envOf(d1: D1Database, more: Record<string, unknown> = {}): any {
  return { DB: d1, BETTER_AUTH_URL: "https://openpolsia.com", BETTER_AUTH_SECRET: "test-auth-secret", CF_SAAS_TOKEN: "saas", CF_ZONE_ID: "z_saas", ...more };
}
const ctx: any = { waitUntil() {}, passThroughOnException() {}, exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };

/** Echoes what it was asked: the app, so two hostnames can be compared */
const ECHO = `export default {
  async fetch(request) {
    return Response.json({ app: "voice", url: request.url, method: request.method, body: request.method === "GET" ? null : await request.text() });
  }
};`;

/** connectDomain, a moment apart (the oldest address is main: its time
 *  tells them apart) */
async function connect(...a: Parameters<typeof connectDomain>) {
  const r = await connectDomain(...a);
  await new Promise((done) => setTimeout(done, 3));
  return r;
}

const main = (db: DatabaseSync, app: string, company = "c1") =>
  q(db, `SELECT hostname FROM custom_domain WHERE company_id = ? AND app_name = ? AND env = 'production' AND is_primary = 1`, company, app).map((r) => r.hostname);

// ---------- Tests ----------

await test("two hostnames on one app: both rows, the first is main; each serves the same app through the real worker, GET and POST, no redirect; the other one names the main one as canonical", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.write("apps/voice/index.js", ECHO);
    assert.equal((await c.apps.deploy({ name: "voice", goLive: true }, "acme")).error, undefined);
    const env = envOf(d1, { LOADER: c.workerEnv.LOADER, APP_HOST: c.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) } });
    const site = await connect(env, "c1", "voice.example.com", { app: "voice", env: "production" });
    assert.equal(site.ok, true, JSON.stringify(site));
    const api = await connect(env, "c1", "api.voice.example.com", { app: "voice", env: "production" });
    assert.equal(api.ok, true, JSON.stringify(api));
    assert.deepEqual(
      q(db, `SELECT hostname, app_name, env, is_primary, status FROM custom_domain ORDER BY hostname`),
      [
        { hostname: "api.voice.example.com", app_name: "voice", env: "production", is_primary: null, status: "active" },
        { hostname: "voice.example.com", app_name: "voice", env: "production", is_primary: 1, status: "active" }
      ]
    );
    assert.equal(cf.calls.filter((x) => x === "POST /zones/z_saas/custom_hostnames").length, 2, "a Cloudflare custom hostname for each");
    // Telnyx-style webhook: a POST with a body, answered by the app itself
    for (const host of ["voice.example.com", "api.voice.example.com"]) {
      const get = await worker.fetch(new Request(`https://${host}/calls?x=1`), env, ctx);
      assert.equal(get.status, 200, host);
      assert.deepEqual(await get.json(), { app: "voice", url: `https://${host}/calls?x=1`, method: "GET", body: null });
      const post = await worker.fetch(new Request(`https://${host}/hooks/inbound`, { method: "POST", body: '{"event":"call.initiated"}', headers: { "content-type": "application/json" } }), env, ctx);
      assert.equal(post.status, 200, `POST ${host}: not redirected`);
      assert.deepEqual(await post.json(), { app: "voice", url: `https://${host}/hooks/inbound`, method: "POST", body: '{"event":"call.initiated"}' });
    }
    const other = await worker.fetch(new Request("https://api.voice.example.com/page"), env, ctx);
    assert.match(other.headers.get("link") || "", /<https:\/\/voice\.example\.com\/page>; rel="canonical"/, "the other address names the main one");
    const own = await worker.fetch(new Request("https://voice.example.com/page"), env, ctx);
    assert.doesNotMatch(own.headers.get("link") || "", /canonical/, "the main address is its own canonical");
  } finally {
    c.cleanup();
  }
});

await test("links use the main address: activeOwnDomains, ownDomainHosts and the openpolsia.app redirect; primary makes another one main (never two); not live yet, the next live one is used", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.equal((await connect(env, "c1", "zz.example.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await connect(env, "c1", "aa.example.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await activeOwnDomains(d1, "c1")).voice?.production, "zz.example.com", "the first one, not the first by name");
  assert.equal((await ownDomainHosts(d1, "c1")).voice, "zz.example.com");
  assert.equal((await getTargetDomain(env, "c1", { app: "voice", env: "production" }))?.hostname, "zz.example.com");
  // primary: aa is main now, zz stays as another address
  assert.equal((await connect(env, "c1", "aa.example.com", { app: "voice", env: "production" }, { primary: true })).ok, true);
  assert.deepEqual(main(db, "voice"), ["aa.example.com"]);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain WHERE app_name = 'voice'`)[0].n, 2);
  assert.equal((await activeOwnDomains(d1, "c1")).voice?.production, "aa.example.com");
  // A new one made main at once: the other main one steps back
  assert.equal((await connect(env, "c1", "new.example.com", { app: "voice", env: "production" }, { primary: true })).ok, true);
  assert.deepEqual(main(db, "voice"), ["new.example.com"]);
  // The main one not live (yet): links name the next live one, not a dead host
  db.prepare(`UPDATE custom_domain SET status = 'pending', ssl_status = 'pending_validation' WHERE hostname = 'new.example.com'`).run();
  assert.equal((await activeOwnDomains(d1, "c1")).voice?.production, "zz.example.com");
  // The database refuses two main ones
  assert.throws(() => db.prepare(`UPDATE custom_domain SET is_primary = 1 WHERE hostname = 'aa.example.com'`).run(), /UNIQUE/);
});

await test("the openpolsia.app address redirects page loads to the main address", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.write("apps/voice/index.js", ECHO);
    assert.equal((await c.apps.deploy({ name: "voice", goLive: true }, "acme")).error, undefined);
    const env = envOf(d1, { LOADER: c.workerEnv.LOADER, APP_HOST: c.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) } });
    assert.equal((await connect(env, "c1", "voice.example.com", { app: "voice", env: "production" })).ok, true);
    assert.equal((await connect(env, "c1", "api.voice.example.com", { app: "voice", env: "production" })).ok, true);
    assert.deepEqual(main(db, "voice"), ["voice.example.com"]);
    const res = await worker.fetch(new Request("https://voice--acme.openpolsia.app/start?a=1"), env, ctx);
    assert.equal(res.status, 301);
    assert.equal(res.headers.get("location"), "https://voice.example.com/start?a=1");
    assert.equal(res.headers.get("cache-control"), "public, max-age=300", "the openpolsia.app redirect: kept 5 minutes, as before");
  } finally {
    c.cleanup();
  }
});

await test("removing the main address: the oldest other one is main, at Cloudflare only that one goes; removing the last: none; deleting the app removes all its hostnames", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  for (const h of ["one.example.com", "two.example.com", "three.example.com"]) assert.equal((await connect(env, "c1", h, { app: "voice", env: "production" })).ok, true);
  assert.deepEqual(main(db, "voice"), ["one.example.com"]);
  const before = cf.hostnames.size;
  const one = (await getTargetDomain(env, "c1", { app: "voice", env: "production" }))!;
  assert.equal((await releaseDomain(env, one, false)).ok, true);
  assert.equal(cf.hostnames.size, before - 1, "one Cloudflare hostname deleted");
  assert.deepEqual(main(db, "voice"), ["two.example.com"], "the oldest other one is main");
  assert.equal((await activeOwnDomains(d1, "c1")).voice?.production, "two.example.com");
  // Removing one that isn't main: the main one stays
  const three = (await getTargetDomains(env, "c1", { app: "voice", env: "production" })).find((r) => r.hostname === "three.example.com")!;
  assert.equal((await releaseDomain(env, three, false)).ok, true);
  assert.deepEqual(main(db, "voice"), ["two.example.com"]);
  // The app deleted: every hostname of it goes
  assert.equal((await connect(env, "c1", "four.example.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await removeAppDomain(env, "c1", { app: "voice", env: "production" }, true)).ok, true);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain`)[0].n, 0);
  assert.deepEqual(await activeOwnDomains(d1, "c1"), {});
});

await test("the domain page's change replaces only the main address; the other addresses stay", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.equal((await connect(env, "c1", "old.example.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await connect(env, "c1", "api.example.com", { app: "voice", env: "production" })).ok, true);
  const r = await connectAppDomain(env, "c1", "voice", "production", "new.example.com", { replace: true, move: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(q(db, `SELECT hostname, is_primary FROM custom_domain ORDER BY hostname`), [
    { hostname: "api.example.com", is_primary: null },
    { hostname: "new.example.com", is_primary: 1 }
  ]);
});

await test("a hostname of another company can't be taken (connect, also as primary); one of another app of the same company stays there unless moved", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  assert.equal((await connect(env, "c1", "api.acme-co.com", { app: "voice", env: "production" })).ok, true);
  for (const opts of [{}, { primary: true }, { replace: true }]) {
    const r = await connect(env, "c2", "api.acme-co.com", { app: "site", env: "production" }, opts);
    assert.equal(r.ok, false);
    assert.equal((r as any).status, 409);
    assert.match((r as any).error, /already connected to another company/);
  }
  const other = await connect(env, "c1", "api.acme-co.com", { app: "site", env: "production" });
  assert.equal(other.ok, false);
  assert.match((other as any).error, /already connected to the app voice\. Remove it there first, or move it to site without downtime \(moveToCompany: kind domain/);
  assert.deepEqual(q(db, `SELECT company_id, app_name, is_primary FROM custom_domain`), [{ company_id: "c1", app_name: "voice", is_primary: 1 }]);
});

/** The worker's env with the echo app "voice" live (fakeCompany) */
async function liveVoice(d1: D1Database) {
  const c = fakeCompany({ companyId: "c1" });
  c.write("apps/voice/index.js", ECHO);
  assert.equal((await c.apps.deploy({ name: "voice", goLive: true }, "acme")).error, undefined);
  const env = envOf(d1, { LOADER: c.workerEnv.LOADER, APP_HOST: c.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) } });
  return { c, env };
}
const hit = (url: string, init: RequestInit, env: any) => worker.fetch(new Request(url, { redirect: "manual", ...init }), env, ctx);
/** The edge keeps a host's target 10 s (app-edge.ts hostMs): forgotten after a change here */
const forgetHosts = () => (appEdge as any).hosts.clear();

await test("x and www.x on one app, x main: GET and HEAD page loads on www.x are a 301 to x (path and query kept, as from an openpolsia.app address, but never cached); a POST, PUT, DELETE, an API call (Authorization) or a page's fetch there is served; x serves; once www.x is main, x goes on to www.x the same way", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    assert.equal((await connect(env, "c1", "voice-co.com", { app: "voice", env: "production" })).ok, true);
    assert.equal((await connect(env, "c1", "www.voice-co.com", { app: "voice", env: "production" })).ok, true);
    assert.deepEqual(main(db, "voice"), ["voice-co.com"]);
    for (const method of ["GET", "HEAD"]) {
      const r = await hit("https://www.voice-co.com/calls/1?x=1&y=2", { method }, env);
      assert.equal(r.status, 301, method);
      assert.equal(r.headers.get("location"), "https://voice-co.com/calls/1?x=1&y=2", method);
      assert.equal(r.headers.get("cache-control"), "no-store", `${method}: never cached (the main one can flip: a kept 301 would loop)`);
    }
    for (const headers of [{ authorization: "Bearer k" }, { "sec-fetch-mode": "cors", origin: "https://voice-co.com" }]) {
      const r = await hit("https://www.voice-co.com/api/me", { headers }, env);
      assert.equal(r.status, 200, `GET with ${Object.keys(headers)[0]}: served`);
    }
    assert.equal((await hit("https://www.voice-co.com/", { headers: { "sec-fetch-mode": "navigate" } }, env)).status, 301, "a browser's navigation");
    for (const method of ["POST", "PUT", "DELETE"]) {
      const r = await hit("https://www.voice-co.com/hooks/inbound?k=1", { method, body: method === "DELETE" ? undefined : '{"a":1}' }, env);
      assert.equal(r.status, 200, `${method}: served, not redirected`);
      assert.equal(((await r.json()) as any).url, "https://www.voice-co.com/hooks/inbound?k=1");
    }
    const bare = await hit("https://voice-co.com/calls?x=1", {}, env);
    assert.equal(bare.status, 200, "the main address serves");
    assert.deepEqual(await bare.json(), { app: "voice", url: "https://voice-co.com/calls?x=1", method: "GET", body: null });
    // The main one not live: www.x serves (no redirect to a dead host)
    db.prepare(`UPDATE custom_domain SET status = 'pending', ssl_status = 'pending_validation' WHERE hostname = 'voice-co.com'`).run();
    forgetHosts();
    assert.equal((await hit("https://www.voice-co.com/", {}, env)).status, 200, "main not live: served");
    db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active' WHERE hostname = 'voice-co.com'`).run();
    forgetHosts();
    // www.x made main: the bare domain goes on to it
    assert.equal((await connect(env, "c1", "www.voice-co.com", { app: "voice", env: "production" }, { primary: true })).ok, true);
    assert.deepEqual(main(db, "voice"), ["www.voice-co.com"]);
    forgetHosts();
    const toWww = await hit("https://voice-co.com/a/b?c=d", {}, env);
    assert.equal(toWww.status, 301);
    assert.equal(toWww.headers.get("location"), "https://www.voice-co.com/a/b?c=d");
    assert.equal(toWww.headers.get("cache-control"), "no-store");
    const post = await hit("https://voice-co.com/hooks", { method: "POST", body: "x" }, env);
    assert.equal(post.status, 200, "POST on the bare domain: served");
    assert.equal(((await post.json()) as any).body, "x");
    assert.equal((await hit("https://www.voice-co.com/a", {}, env)).status, 200);
  } finally {
    c.cleanup();
  }
});

await test("only x and www.x: an app with one hostname, and two that aren't each other's www (api.x next to x), serve every method as before", async () => {
  const { d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    assert.equal((await connect(env, "c1", "solo-co.com", { app: "voice", env: "production" })).ok, true);
    const solo = await hit("https://solo-co.com/p?q=1", {}, env);
    assert.equal(solo.status, 200);
    assert.equal(solo.headers.get("location"), null);
    assert.equal((await hit("https://solo-co.com/p", { method: "POST", body: "x" }, env)).status, 200);
    assert.equal((await connect(env, "c1", "api.solo-co.com", { app: "voice", env: "production" })).ok, true);
    assert.equal((await connect(env, "c1", "www.api.other-co.com", { app: "voice", env: "production" })).ok, true);
    for (const host of ["api.solo-co.com", "www.api.other-co.com"]) assert.equal((await hit(`https://${host}/p`, {}, env)).status, 200, host);
  } finally {
    c.cleanup();
  }
});

await test("a bare domain sent on to www (domain_alias): unchanged, a 302 to www for every method, path and query kept", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    assert.equal((await connect(env, "c1", "www.alias-old.com", { app: "voice", env: "production" })).ok, true);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES ('alias-old.com', 'www.alias-old.com', 'c1', ?, 'ch_alias', 'active', 'active', ?, ?)`).run(now, now, now);
    for (const method of ["GET", "POST"]) {
      const r = await hit("https://alias-old.com/p/q?r=1", { method, body: method === "POST" ? "x" : undefined }, env);
      assert.equal(r.status, 302, method);
      assert.equal(r.headers.get("location"), "https://www.alias-old.com/p/q?r=1");
    }
    assert.equal((await hit("https://www.alias-old.com/p", {}, env)).status, 200, "www, the only address: served");
  } finally {
    c.cleanup();
  }
});

await test("setupDomain: www.x next to an app's x (the bare domain's own row stays, no alias made), x next to www.x; a bare domain that is www's alias already stays its alias", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const rows = (zone: string) => q(db, `SELECT hostname, app_name, is_primary FROM custom_domain WHERE hostname IN (?, ?) ORDER BY hostname`, zone, "www." + zone);
  const aliases = () => q(db, `SELECT hostname, primary_hostname FROM domain_alias ORDER BY hostname`);
  // x first (bare only), then www.x as the tool's defaults send it (www and bare ticked)
  const bare = await setupDomain(env, "c1", "voice", "twin-co.com", { bare: true });
  assert.equal(bare.ok, true, JSON.stringify(bare));
  assert.deepEqual((bare as any).errors, []);
  const www = await setupDomain(env, "c1", "voice", "twin-co.com", { www: true, bare: true });
  assert.equal(www.ok, true, JSON.stringify(www));
  assert.deepEqual((www as any).errors, [], "not refused as already connected");
  assert.deepEqual(rows("twin-co.com"), [
    { hostname: "twin-co.com", app_name: "voice", is_primary: 1 },
    { hostname: "www.twin-co.com", app_name: "voice", is_primary: null }
  ]);
  assert.deepEqual(aliases(), [], "the bare domain keeps its own row");
  // www.x first (www only), then x
  assert.equal((await setupDomain(env, "c1", "shop", "wwwfirst-co.com", { www: true })).ok, true);
  const then = await setupDomain(env, "c1", "shop", "wwwfirst-co.com", { bare: true });
  assert.equal(then.ok, true, JSON.stringify(then));
  assert.deepEqual((then as any).errors, []);
  assert.deepEqual(rows("wwwfirst-co.com"), [
    { hostname: "www.wwwfirst-co.com", app_name: "shop", is_primary: 1 },
    { hostname: "wwwfirst-co.com", app_name: "shop", is_primary: null }
  ]);
  // www.x with x as its alias (the usual set-up): x stays the alias
  assert.equal((await setupDomain(env, "c1", "crm", "alias-co.com", { www: true, bare: true })).ok, true);
  assert.deepEqual(aliases(), [{ hostname: "alias-co.com", primary_hostname: "www.alias-co.com" }]);
  const again = await setupDomain(env, "c1", "crm", "alias-co.com", { bare: true });
  assert.match(((again as any).errors || []).join(" "), /alias-co\.com already sends visitors to www\.alias-co\.com/);
  assert.deepEqual(rows("alias-co.com"), [{ hostname: "www.alias-co.com", app_name: "crm", is_primary: 1 }]);
  assert.deepEqual(aliases(), [{ hostname: "alias-co.com", primary_hostname: "www.alias-co.com" }]);
});

await test("setupDomain env preview: exactly the subdomain typed shows the preview, and nothing else is set up; the bare domain, www and an address of a live version are refused; another company's hostname too; the old preview: true stays", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const rows = () => q(db, `SELECT hostname, company_id, app_name, env FROM custom_domain ORDER BY hostname`).map((r) => `${r.hostname} ${r.company_id} ${r.app_name} ${r.env}`);
  const defaults = { www: true, bare: true, preview: false, wildcard: false, email: false };
  const r: any = await setupDomain(env, "c1", "site", "https://Test.Alias-Co.com/", defaults, { env: "preview" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.zone, r.errors, r.notice], ["alias-co.com", [], undefined]);
  assert.deepEqual(rows(), ["test.alias-co.com c1 site preview"], "only that address");
  // Everything ticked: still only the preview
  assert.equal((await setupDomain(env, "c1", "shop", "a.b.alias-co.com", { www: true, bare: true, preview: true, wildcard: true, email: true }, { env: "preview" })).ok, true);
  for (const t of ["domain_alias", "domain_wildcard", "mail_domain"]) assert.equal(q(db, `SELECT * FROM ${t}`).length, 0, t);
  assert.deepEqual(rows(), ["a.b.alias-co.com c1 shop preview", "test.alias-co.com c1 site preview"]);
  // Again: the same, no second one
  assert.equal((await setupDomain(env, "c1", "site", "test.alias-co.com", defaults, { env: "preview" })).ok, true);
  assert.equal(rows().length, 2);
  for (const h of ["alias-co.com", "www.alias-co.com", "nodns.co.uk", "www.nodns.co.uk"]) {
    const no: any = await setupDomain(env, "c1", "site", h, defaults, { env: "preview" });
    assert.equal(no.ok, false, h);
    assert.match(no.error, /Give a subdomain for the preview, e\.g\. test\.(alias-co\.com|nodns\.co\.uk)\./);
  }
  // An address of a live version isn't moved to a preview
  assert.equal((await connect(env, "c1", "shop.alias-co.com", { app: "shop", env: "production" })).ok, true);
  for (const app of ["shop", "site"]) {
    const live: any = await setupDomain(env, "c1", app, "shop.alias-co.com", defaults, { env: "preview" });
    assert.equal(live.ok, false);
    assert.match(live.error, /shop\.alias-co\.com serves the live version of the app shop.*setupDomain remove shop\.alias-co\.com/);
  }
  // Another company's
  assert.equal((await connect(env, "c2", "their.side-co.com", { app: "site", env: "production" })).ok, true);
  const taken: any = await setupDomain(env, "c1", "site", "their.side-co.com", defaults, { env: "preview" });
  assert.equal(taken.ok, false);
  assert.match(taken.error, /already connected to another company/);
  assert.ok(rows().includes("their.side-co.com c2 site production"));
  // The daily limit: as before, an error of its own
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'domain_connect:c1', 1000000) ON CONFLICT(day, kind) DO UPDATE SET n = 1000000`).run(new Date().toISOString().slice(0, 10));
  assert.match(((await setupDomain(env, "c1", "site", "test2.alias-co.com", defaults, { env: "preview" })) as any).limited, /times today/);
  // preview: true without env: the names we pick, next to the live address
  assert.equal((await setupDomain(env, "c3", "site", "twin-co.com", { www: true, bare: true, preview: true })).ok, true);
  assert.equal((await setupDomain(env, "c3", "shop", "shop.twin-co.com", { www: true, bare: true, preview: true })).ok, true);
  assert.deepEqual(rows().filter((x) => / c3 /.test(x)), [
    "preview-shop.twin-co.com c3 shop preview",
    "preview.twin-co.com c3 site preview",
    "shop.twin-co.com c3 shop production",
    "www.twin-co.com c3 site production"
  ]);
});

/** Bought here, or moved in (imported_at), by c1 */
function owned(db: DatabaseSync, domain: string, o: { imported?: boolean; state?: string; company?: string } = {}) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at, imported_at)
     VALUES (?, ?, ?, 'u1', 'voice', 1, ?, 0, 1000, 1000, 1100, '{}', ?, ?, ?, ?)`
  ).run("reg_" + domain, domain, o.company || "c1", o.state || "registered", now, now, now, o.imported ? now : null);
}
const setUp = (db: DatabaseSync) => ({
  rows: q(db, `SELECT hostname, is_primary FROM custom_domain ORDER BY hostname`).map((r) => `${r.hostname}${r.is_primary ? " main" : ""}`),
  aliases: q(db, `SELECT hostname, primary_hostname FROM domain_alias ORDER BY hostname`).map((r) => `${r.hostname} -> ${r.primary_hostname}`)
});
const TICKS = { www: true, bare: true };

await test("a domain bought here: x is the address and www.x goes to it (302, every method, path and query kept; http is the zone's); a padlock for each; again, or after www.x was stopped, the same", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    owned(db, "bought-co.com");
    const r: any = await setupDomain(env, "c1", "voice", "bought-co.com", TICKS);
    assert.deepEqual([r.ok, r.errors], [true, []], JSON.stringify(r));
    const want = { rows: ["bought-co.com main"], aliases: ["www.bought-co.com -> bought-co.com"] };
    assert.deepEqual(setUp(db), want);
    // Its record reaches us (connectBought says so): www.x gets its own hostname at Cloudflare
    assert.equal((await addAlias(env, (await getRow(d1, "bought-co.com"))!, { verified: true, pointed: true })).ok, true);
    assert.deepEqual([...cf.hostnames.values()].filter((h) => h.endsWith("bought-co.com")).sort(), ["bought-co.com", "www.bought-co.com"]);
    db.exec(`UPDATE custom_domain SET verified_at = created_at; UPDATE domain_alias SET verified_at = created_at, status = 'active', ssl_status = 'active', active_at = created_at`);
    forgetHosts();
    assert.equal((await hit("https://bought-co.com/p?q=1", {}, env)).status, 200);
    for (const method of ["GET", "HEAD", "POST", "PUT"]) {
      const to = await hit("https://www.bought-co.com/p/q?r=1&s=2", { method, body: method[0] === "P" ? "x" : undefined }, env);
      assert.equal(to.status, 302, method);
      assert.equal(to.headers.get("location"), "https://bought-co.com/p/q?r=1&s=2", method);
      assert.equal(to.headers.get("cache-control"), "no-store");
    }
    assert.equal(((await setupDomain(env, "c1", "voice", "bought-co.com", TICKS)) as any).errors.length, 0);
    assert.deepEqual(setUp(db), want, "again: nothing changes");
    // www.x stopped: offered again, and back
    const row = (await getRow(d1, "bought-co.com"))!;
    await releaseAlias(env, (await getAlias(d1, "bought-co.com"))!, true);
    const off = (await storedDomainStatuses(d1, "c1"))[0].bare;
    assert.deepEqual([off.possible, off.hostname, off.added], [true, "www.bought-co.com", false]);
    assert.equal((await addAlias(env, row)).ok, true);
    assert.deepEqual(setUp(db), want);
    // The 15-minute checks keep it
    await checkPendingDomains(env);
    assert.deepEqual(setUp(db), want);
    // The address removed: www.x goes with it
    assert.equal((await releaseDomain(env, (await getRow(d1, "bought-co.com"))!, false)).ok, true);
    assert.deepEqual(setUp(db), { rows: [], aliases: [] });
  } finally {
    c.cleanup();
  }
});

await test("domains bought and connected before: x sent on to www.x, and x and www.x both connected, answer as they did, also after the domain is set up again and after the 15-minute checks", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    for (const zone of ["alias-co.com", "twin-co.com"]) owned(db, zone);
    for (const h of ["www.alias-co.com", "www.twin-co.com", "twin-co.com"]) assert.equal((await connect(env, "c1", h, { app: "voice", env: "production" })).ok, true);
    cf.hostnames.set("ch_old", "alias-co.com");
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, verified_at, cf_id, status, ssl_status, active_at, created_at, updated_at) VALUES ('alias-co.com', 'www.alias-co.com', 'c1', ?1, 'ch_old', 'active', 'active', ?1, ?1, ?1)`).run(old);
    db.exec(`UPDATE custom_domain SET verified_at = created_at, active_at = created_at, zone = REPLACE(hostname, 'www.', '')`);
    const before = setUp(db);
    const main = (db.prepare(`SELECT hostname FROM custom_domain WHERE is_primary = 1`).get() as any).hostname;
    assert.equal(main, "www.alias-co.com");
    const answers = async () => {
      forgetHosts();
      const out: unknown[] = [];
      for (const host of ["alias-co.com", "www.alias-co.com", "twin-co.com", "www.twin-co.com"])
        for (const method of ["GET", "POST"]) {
          const r = await hit(`https://${host}/p?q=1`, { method, body: method === "POST" ? "x" : undefined }, env);
          out.push(`${method} ${host} ${r.status} ${r.headers.get("location") || ""}`.trim());
        }
      return out;
    };
    const want = [
      "GET alias-co.com 302 https://www.alias-co.com/p?q=1",
      "POST alias-co.com 302 https://www.alias-co.com/p?q=1",
      "GET www.alias-co.com 200",
      "POST www.alias-co.com 200",
      "GET twin-co.com 200",
      "POST twin-co.com 200",
      "GET www.twin-co.com 200",
      "POST www.twin-co.com 200"
    ];
    assert.deepEqual(await answers(), want);
    await checkPendingDomains(env);
    for (const zone of ["alias-co.com", "twin-co.com"]) await setupDomain(env, "c1", "voice", zone, TICKS);
    assert.deepEqual(setUp(db), before);
    assert.deepEqual(await answers(), want);
  } finally {
    c.cleanup();
  }
});

await test("the 15-minute checks with www.x sent on to a bare x: one that stopped being served is seen (no redirect anymore), one whose x is gone is dropped", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    owned(db, "check-co.com");
    await setupDomain(env, "c1", "voice", "check-co.com", TICKS);
    await addAlias(env, (await getRow(d1, "check-co.com"))!, { verified: true, pointed: true });
    const old = new Date(Date.now() - 2 * 3600_000).toISOString();
    db.prepare(`UPDATE custom_domain SET verified_at = created_at, active_at = created_at`).run();
    db.prepare(`UPDATE domain_alias SET verified_at = created_at, status = 'active', ssl_status = 'active', active_at = ?1, updated_at = ?1`).run(old);
    assert.equal((await hit("https://www.check-co.com/", {}, env)).status, 302);
    cf.blocked.add("www.check-co.com");
    await checkPendingDomains(env);
    assert.equal(q(db, `SELECT status FROM domain_alias`)[0].status, "blocked");
    forgetHosts();
    assert.equal((await hit("https://www.check-co.com/", {}, env)).status, 404);
    db.exec(`DELETE FROM custom_domain`);
    await checkPendingDomains(env);
    assert.deepEqual(setUp(db), { rows: [], aliases: [] });
  } finally {
    cf.blocked.clear();
    c.cleanup();
  }
});

await test("a domain bought here, www asked for: www.x typed is the address and x goes to it; only x, only www; x first, then www.x as main (removeDomain, setupDomain)", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const clear = () => db.exec(`DELETE FROM custom_domain; DELETE FROM domain_alias`);
  owned(db, "twin-co.com");
  await setupDomain(env, "c1", "voice", "www.twin-co.com", TICKS);
  assert.deepEqual(setUp(db), { rows: ["www.twin-co.com main"], aliases: ["twin-co.com -> www.twin-co.com"] });
  // Connected on www already: the domain typed without it leaves it so
  await setupDomain(env, "c1", "voice", "twin-co.com", TICKS);
  await connectAppDomain(env, "c1", "voice", "production", "twin-co.com", { replace: true });
  assert.deepEqual(setUp(db), { rows: ["www.twin-co.com main"], aliases: ["twin-co.com -> www.twin-co.com"] });
  clear();
  await setupDomain(env, "c1", "voice", "twin-co.com", { bare: true });
  assert.deepEqual(setUp(db), { rows: ["twin-co.com main"], aliases: [] });
  // One part alone again: the other one stays, and stops only when unticked
  const both = { rows: ["twin-co.com main"], aliases: ["www.twin-co.com -> twin-co.com"] };
  await setupDomain(env, "c1", "voice", "twin-co.com", TICKS);
  assert.deepEqual(setUp(db), both);
  await setupDomain(env, "c1", "voice", "twin-co.com", { bare: true });
  assert.deepEqual(setUp(db), both, "www isn't named: it stays");
  await setupDomain(env, "c1", "voice", "twin-co.com", { bare: true, www: false });
  assert.deepEqual(setUp(db), { rows: ["twin-co.com main"], aliases: [] }, "www unticked");
  clear();
  await setupDomain(env, "c1", "voice", "www.twin-co.com", TICKS);
  await setupDomain(env, "c1", "voice", "www.twin-co.com", { www: true });
  assert.deepEqual(setUp(db).aliases, ["twin-co.com -> www.twin-co.com"], "the bare domain isn't named: it stays");
  await setupDomain(env, "c1", "voice", "www.twin-co.com", { www: true, bare: false });
  assert.deepEqual(setUp(db).aliases, [], "the bare domain unticked");
  clear();
  await setupDomain(env, "c1", "voice", "twin-co.com", { www: true });
  assert.deepEqual(setUp(db), { rows: ["www.twin-co.com main"], aliases: [] });
  clear();
  // The domain page's Connect
  assert.equal((await connectAppDomain(env, "c1", "voice", "production", "twin-co.com", { replace: true })).ok, true);
  assert.deepEqual(setUp(db), { rows: ["twin-co.com main"], aliases: ["www.twin-co.com -> twin-co.com"] });
  // To www later
  const no: any = await setupDomain(env, "c1", "voice", "www.twin-co.com", TICKS, { primary: true });
  assert.match(no.errors.join(" "), /www\.twin-co\.com already sends visitors to twin-co\.com\. Stop using it there first/);
  await releaseAlias(env, (await getAlias(d1, "twin-co.com"))!, false);
  assert.deepEqual(((await setupDomain(env, "c1", "voice", "www.twin-co.com", TICKS, { primary: true })) as any).errors, []);
  assert.deepEqual(setUp(db), { rows: ["twin-co.com", "www.twin-co.com main"], aliases: [] });
});

await test("only the address of a domain bought here moved to another company: www stopped there is offered again, and set up again", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  owned(db, "twin-co.com");
  await setupDomain(env, "c1", "voice", "twin-co.com", TICKS);
  // What the move tool does (domain-manage.ts): the rows and their history go, the registration stays
  db.exec(`UPDATE custom_domain SET company_id = 'c3', app_name = 'site'; UPDATE domain_alias SET company_id = 'c3'; UPDATE domain_history SET last_company_id = 'c3'`);
  await releaseAlias(env, (await getAlias(d1, "twin-co.com"))!, false);
  const b = (await domainStatus(env, (await getRow(d1, "twin-co.com"))!))!.bare;
  assert.deepEqual([b.possible, b.added, b.hostname], [true, false, "www.twin-co.com"]);
  await setupDomain(env, "c3", "site", "twin-co.com", TICKS);
  assert.deepEqual(setUp(db), { rows: ["twin-co.com main"], aliases: ["www.twin-co.com -> twin-co.com"] });
});

await test("every other domain keeps www: registered elsewhere, moved in, its DNS here only, a purchase that isn't done, bought by another company; a bare address from before isn't offered www", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  const now = new Date().toISOString();
  const cases: [string, () => void][] = [
    ["registered elsewhere", () => {}],
    ["moved in", () => owned(db, "twin-co.com", { imported: true })],
    ["DNS here", () => db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('twin-co.com', 'c1', 'platform', 'z1', 'admin', ?)`).run(now)],
    ["being registered", () => owned(db, "twin-co.com", { state: "registering" })],
    ["another founder's", () => owned(db, "twin-co.com", { company: "c2" })]
  ];
  for (const [what, make] of cases) {
    db.exec(`DELETE FROM custom_domain; DELETE FROM domain_alias; DELETE FROM domain_registration; DELETE FROM owned_zone; DELETE FROM domain_history`);
    make();
    await setupDomain(env, "c1", "voice", "twin-co.com", TICKS);
    assert.deepEqual(setUp(db), { rows: ["www.twin-co.com main"], aliases: ["twin-co.com -> www.twin-co.com"] }, what);
    db.exec(`DELETE FROM custom_domain; DELETE FROM domain_alias`);
    await setupDomain(env, "c1", "voice", "twin-co.com", { bare: true });
    const row = (await getRow(d1, "twin-co.com"))!;
    assert.equal((await domainStatus(env, row))!.bare.possible, false, what);
    const r: any = await addAlias(env, row);
    assert.deepEqual([r.ok, r.status], [false, 400], what);
  }
});

await test("what the founder and their AI read for a bare address with www: the records for both in one table, www's own state (wwwAddress), never \"the bare domain\"", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  owned(db, "twin-co.com");
  await setupDomain(env, "c1", "voice", "twin-co.com", TICKS);
  db.exec(`UPDATE domain_alias SET status = 'pending', ssl_status = 'pending_validation'`);
  const s = (await domainStatus(env, (await getRow(d1, "twin-co.com"))!, { forceDns: true }))!;
  assert.deepEqual([s.hostname, s.bare.possible, s.bare.hostname, s.bare.added, s.bare.live, s.bare.mode], ["twin-co.com", true, "www.twin-co.com", true, false, "www"]);
  assert.deepEqual(s.guide.table.filter((r) => r.type !== "TXT").map((r) => r.fqdn), ["twin-co.com", "www.twin-co.com"]);
  assert.deepEqual(s.guide.table.find((r) => r.fqdn === "www.twin-co.com"), { type: "CNAME", name: "www", value: "fallback.openpolsia.com", fqdn: "www.twin-co.com" });
  assert.deepEqual([s.diagnosis!.apex!.hostname, s.diagnosis!.apex!.ok], ["www.twin-co.com", false]);
  assert.match(JSON.stringify(s.diagnosis!.apex!.check), /www\.twin-co\.com/);
  assert.doesNotMatch(JSON.stringify(s.diagnosis!.apex), /CNAME record for @|without www/);
  const ai: any = await checkDomainForAi(d1, "c1", "voice");
  assert.deepEqual([ai.wwwAddress.hostname, ai.wwwAddress.added, ai.bareDomain], ["www.twin-co.com", true, undefined]);
  // The guide of a www address is the one it always was, at every provider
  for (const provider of ["cloudflare", "namecheap", "godaddy", "other"] as const) {
    const o = { hostname: "www.twin-co.com", zone: "twin-co.com", provider };
    assert.equal(guideText(buildGuide({ ...o, www: true })), guideText(buildGuide(o)), provider);
  }
});

// The move tool's half in the company DOs: only what the domain kind asks
const LIVE = { production: true, preview: true, off: false };
const moveDOs = (apps: Record<string, Record<string, typeof LIVE>>) =>
  ({
    idFromName: (n: string) => n,
    get: (id: string) => ({
      moveStep: async (_companyId: string, step: string, a: any) => (step === "appsState" ? Object.fromEntries(a.names.map((n: string) => [n, apps[id]?.[n] || null])) : { error: `no step ${step}` }),
      mcpAccountNote: async () => {}
    })
  }) as any;
const founder = () => ({ grant: { user_id: "u1", client_name: "test" }, origin: "https://openpolsia.com" }) as any;

await test("the move tool: one address to another app of the same company (no downtime: the same Cloudflare hostname); it joins that app's addresses, its main one stays; the app it left gets a main one", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1, { COMPANY_DO: moveDOs({ c1: { voice: LIVE, site: LIVE } }) });
  for (const [h, app] of [["www.acme-co.com", "site"], ["voice.acme-co.com", "voice"], ["api.acme-co.com", "voice"]] as const) assert.equal((await connect(env, "c1", h, { app, env: "production" })).ok, true);
  const cfId = q(db, `SELECT cf_id FROM custom_domain WHERE hostname = 'voice.acme-co.com'`)[0].cf_id;
  const noApp = await runMoveTool(env, founder(), { kind: "domain", name: "voice.acme-co.com", from: "acme", to: "acme" });
  assert.equal(noApp.isError, true);
  assert.match((noApp as any).content[0].text, /same company: give app/);
  const out = await runMoveTool(env, founder(), { kind: "domain", name: "voice.acme-co.com", from: "acme", to: "acme", app: "site" });
  assert.equal(out.isError, false, (out as any).content[0].text);
  assert.deepEqual(q(db, `SELECT hostname, app_name, is_primary, cf_id FROM custom_domain WHERE hostname = 'voice.acme-co.com'`), [{ hostname: "voice.acme-co.com", app_name: "site", is_primary: null, cf_id: cfId }]);
  assert.deepEqual(main(db, "site"), ["www.acme-co.com"], "the website keeps its main address");
  assert.deepEqual(main(db, "voice"), ["api.acme-co.com"], "voice's other address is its main one now");
  const again = await runMoveTool(env, founder(), { kind: "domain", name: "voice.acme-co.com", from: "acme", to: "acme", app: "site" });
  assert.match((again as any).content[0].text, /serves site already/);
});

await test("the move tool: an address to another company's app that has addresses joins them (not main); one main address moving to an app with none stays main", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1, { COMPANY_DO: moveDOs({ c3: { voice: LIVE } }) });
  assert.equal((await connect(env, "c1", "voice.acme-co.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await connect(env, "c3", "voice.side-co.com", { app: "voice", env: "production" })).ok, true);
  assert.equal((await connect(env, "c1", "solo.acme-co.com", { app: "solo", env: "production" })).ok, true);
  const out = await runMoveTool(env, founder(), { kind: "domain", name: "voice.acme-co.com", from: "acme", to: "side" });
  assert.equal(out.isError, false, (out as any).content[0].text);
  assert.deepEqual(main(db, "voice", "c3"), ["voice.side-co.com"]);
  assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain WHERE company_id = 'c3' AND app_name = 'voice'`)[0].n, 2);
  const solo = await runMoveTool(env, founder(), { kind: "domain", name: "solo.acme-co.com", from: "acme", to: "side", app: "voice" });
  assert.equal(solo.isError, false, (solo as any).content[0].text);
  assert.deepEqual(main(db, "voice", "c3"), ["voice.side-co.com"], "never two main ones");
});

await test("the move tool keeps x and www.x as they were: moved into an app with a main address of its own (not main there), page loads on www.x still go on to x (and the other way round), path and query kept; naming one of the two moves both; the twin gone or the address made main: no redirect from it", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    for (const app of ["shop", "news"]) {
      c.write(`apps/${app}/index.js`, ECHO.replace('app: "voice"', `app: "${app}"`));
      assert.equal((await c.apps.deploy({ name: app, goLive: true }, "acme")).error, undefined);
    }
    const moveEnv = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps), moveStep: async (_id: string, step: string, a: any) => (step === "appsState" ? c.apps.moveTargets(a.names) : { error: `no step ${step}` }), mcpAccountNote: async () => {} }) } };
    // shop has its main address; voice has x main with www.x, news www.y main with y
    for (const [h, app] of [["shop-co.com", "shop"], ["voice-co.com", "voice"], ["www.voice-co.com", "voice"], ["www.y-co.com", "news"], ["y-co.com", "news"]] as const) {
      assert.equal((await connect(moveEnv, "c1", h, { app, env: "production" })).ok, true, h);
    }
    assert.deepEqual([main(db, "voice"), main(db, "news")], [["voice-co.com"], ["www.y-co.com"]]);
    const go = async (url: string, method = "GET") => {
      forgetHosts();
      const r = await hit(url, { method, ...(method === "POST" ? { body: "x" } : {}) }, moveEnv);
      return { status: r.status, location: r.headers.get("location"), app: r.status === 200 ? ((await r.json()) as any).app : null };
    };
    const before = { www: await go("https://www.voice-co.com/a/b?c=d"), bare: await go("https://y-co.com/p?q=1") };
    assert.deepEqual(before, { www: { status: 301, location: "https://voice-co.com/a/b?c=d", app: null }, bare: { status: 301, location: "https://www.y-co.com/p?q=1", app: null } });
    // Naming one of each pair moves both, to shop (main there: shop-co.com)
    for (const name of ["voice-co.com", "y-co.com"]) {
      const out = await runMoveTool(moveEnv, founder(), { kind: "domain", name, from: "acme", to: "acme", app: "shop" });
      assert.equal(out.isError, false, (out as any).content[0].text);
      assert.match((out as any).content[0].text, /move together \(page loads on one go on to the other\)/);
    }
    assert.deepEqual(q(db, `SELECT hostname, app_name, is_primary, to_twin FROM custom_domain WHERE hostname != 'shop-co.com' ORDER BY hostname`), [
      { hostname: "voice-co.com", app_name: "shop", is_primary: null, to_twin: null },
      { hostname: "www.voice-co.com", app_name: "shop", is_primary: null, to_twin: 1 },
      { hostname: "www.y-co.com", app_name: "shop", is_primary: null, to_twin: null },
      { hostname: "y-co.com", app_name: "shop", is_primary: null, to_twin: 1 }
    ]);
    assert.deepEqual(main(db, "shop"), ["shop-co.com"], "shop keeps its main address");
    // As before the move: the 301s (path and query kept), and what they go to serves shop
    assert.deepEqual(await go("https://www.voice-co.com/a/b?c=d"), before.www);
    assert.deepEqual(await go("https://y-co.com/p?q=1"), before.bare);
    assert.deepEqual(await go("https://voice-co.com/a"), { status: 200, location: null, app: "shop" });
    assert.deepEqual(await go("https://www.y-co.com/a"), { status: 200, location: null, app: "shop" });
    assert.deepEqual(await go("https://www.voice-co.com/hooks", "POST"), { status: 200, location: null, app: "shop" }, "a POST is served, as before");
    // The twin not live, or live without an active certificate: served, never sent on to it
    for (const [status, ssl] of [["pending", "pending_validation"], ["active", "inactive"], ["active", "staging_active"], ["active_redeploying", "inactive"]]) {
      db.prepare(`UPDATE custom_domain SET status = ?, ssl_status = ? WHERE hostname = 'voice-co.com'`).run(status, ssl);
      assert.deepEqual(await go("https://www.voice-co.com/a"), { status: 200, location: null, app: "shop" }, `${status} / ${ssl}`);
    }
    db.prepare(`UPDATE custom_domain SET status = 'active_redeploying', ssl_status = 'active' WHERE hostname = 'voice-co.com'`).run();
    assert.deepEqual(await go("https://www.voice-co.com/a?b=1"), { status: 301, location: "https://voice-co.com/a?b=1", app: null }, "active_redeploying with its certificate: live");
    db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active' WHERE hostname = 'voice-co.com'`).run();
    // y-co.com made shop's main: its page loads stay, www.y-co.com goes on to it
    assert.equal((await connect(moveEnv, "c1", "y-co.com", { app: "shop", env: "production" }, { primary: true })).ok, true);
    assert.deepEqual(q(db, `SELECT to_twin FROM custom_domain WHERE hostname = 'y-co.com'`), [{ to_twin: null }]);
    assert.deepEqual(await go("https://y-co.com/a"), { status: 200, location: null, app: "shop" });
    assert.deepEqual(await go("https://www.y-co.com/a?b=1"), { status: 301, location: "https://y-co.com/a?b=1", app: null });
  } finally {
    c.cleanup();
  }
});

await test("to_twin: never a loop when the address it marks stands in as main (the marked main one not live); marked only where the app has another main address; the redirecting one never becomes main of an app with none; a move undone puts the marks back; the twin removed: the mark goes", async () => {
  const { db, d1 } = freshDb();
  const { c, env } = await liveVoice(d1);
  try {
    for (const app of ["shop", "blog"]) {
      c.write(`apps/${app}/index.js`, ECHO.replace('app: "voice"', `app: "${app}"`));
      assert.equal((await c.apps.deploy({ name: app, goLive: true }, "acme")).error, undefined);
    }
    const moveEnv = { ...env, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps), moveStep: async (_id: string, step: string, a: any) => (step === "appsState" ? c.apps.moveTargets(a.names) : { error: `no step ${step}` }), mcpAccountNote: async () => {} }) } };
    // voice: www.a-co.com main, a-co.com sent on to it (a-co.com sorts first)
    for (const [h, app] of [["shop-co.com", "shop"], ["www.a-co.com", "voice"], ["a-co.com", "voice"]] as const) assert.equal((await connect(moveEnv, "c1", h, { app, env: "production" })).ok, true, h);
    const go = async (url: string) => {
      forgetHosts();
      const r = await hit(url, {}, moveEnv);
      return { status: r.status, location: r.headers.get("location") };
    };
    const rows = () => q(db, `SELECT hostname, app_name, is_primary, to_twin FROM custom_domain WHERE hostname LIKE '%a-co.com' ORDER BY hostname`);
    const move = async (app: string) => {
      const out = await runMoveTool(moveEnv, founder(), { kind: "domain", name: "a-co.com", from: "acme", to: "acme", app });
      assert.equal(out.isError, false, (out as any).content[0].text);
    };
    // Into shop (main shop-co.com): a-co.com marked
    await move("shop");
    assert.deepEqual(rows(), [
      { hostname: "a-co.com", app_name: "shop", is_primary: null, to_twin: 1 },
      { hostname: "www.a-co.com", app_name: "shop", is_primary: null, to_twin: null }
    ]);
    // shop's main one not live, and a-co.com the oldest live one (it stands in as main): no loop
    db.prepare(`UPDATE custom_domain SET status = 'pending', ssl_status = 'pending_validation' WHERE hostname = 'shop-co.com'`).run();
    db.prepare(`UPDATE custom_domain SET created_at = '2000-01-01T00:00:00.000Z' WHERE hostname = 'a-co.com'`).run();
    assert.deepEqual(await go("https://a-co.com/p?q=1"), { status: 200, location: null }, "the stand-in main serves");
    assert.deepEqual(await go("https://www.a-co.com/p?q=1"), { status: 301, location: "https://a-co.com/p?q=1" });
    db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active' WHERE hostname = 'shop-co.com'`).run();
    // Into blog (no address yet): www.a-co.com becomes main there (the one a-co.com goes to), the mark isn't needed
    const plan = await planDomainMove(d1, { userId: "u1", from: { id: "c1", slug: "acme" }, to: { id: "c1", slug: "acme" }, name: "a-co.com", app: "blog", onlyAddress: true, targetApps: async (n) => Object.fromEntries(n.map((x) => [x, LIVE])) });
    assert.ok(!("error" in plan), JSON.stringify(plan));
    assert.deepEqual(plan.hostnames.map((h) => h.hostname), ["www.a-co.com", "a-co.com"], "the redirecting one last");
    const before = rows();
    assert.deepEqual(await applyDomainMove(moveEnv, plan, { id: "c1" }, { id: "c1" }), { ok: true });
    assert.deepEqual(rows(), [
      { hostname: "a-co.com", app_name: "blog", is_primary: null, to_twin: null },
      { hostname: "www.a-co.com", app_name: "blog", is_primary: 1, to_twin: null }
    ]);
    assert.deepEqual(await go("https://a-co.com/x?y=2"), { status: 301, location: "https://www.a-co.com/x?y=2" }, "as before: a-co.com goes on to www");
    // Undone (the switch of an app's move failed): exactly as before, marks too
    assert.deepEqual(await applyDomainMove(moveEnv, reverseDomainMove(plan), { id: "c1" }, { id: "c1" }), { ok: true });
    assert.deepEqual(rows(), before);
    // www.a-co.com removed: a-co.com's mark goes (it would send page loads nowhere)
    const www = await getRow(d1, "www.a-co.com");
    assert.deepEqual(await releaseDomain(moveEnv, www as any, true), { ok: true });
    assert.deepEqual(q(db, `SELECT to_twin FROM custom_domain WHERE hostname = 'a-co.com'`), [{ to_twin: null }]);
    assert.deepEqual(await go("https://a-co.com/p"), { status: 200, location: null });
  } finally {
    c.cleanup();
  }
});

await test("email: the website put on a domain the company has verified email on, with no default email domain, makes that one the default; another app's address, or a company with a default, changes nothing", async () => {
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    for (const app of ["site", "voice"]) {
      c.write(`apps/${app}/index.js`, ECHO);
      assert.equal((await c.apps.deploy({ name: app, goLive: true }, "acme")).error, undefined);
    }
    const env = envOf(d1, { LOADER: c.workerEnv.LOADER, APP_HOST: c.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) } });
    const now = new Date().toISOString();
    const mail = db.prepare(`INSERT INTO mail_domain (company_id, domain, local_part, is_default, status, receiving, created_at) VALUES (?, ?, 'hello', ?, ?, 1, ?)`);
    mail.run("c1", "grok.example.com", 0, "verified", now);
    mail.run("c1", "mail.grok.example.com", 0, "verified", now);
    mail.run("c1", "wait.example.com", 0, "pending", now);
    const defaults = () => q(db, `SELECT domain FROM mail_domain WHERE company_id = 'c1' AND is_default = 1`).map((r) => r.domain);
    // Another app's address: nothing
    const v = await connect(env, "c1", "voice.grok.example.com", { app: "voice", env: "production" });
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(defaults(), []);
    // A domain still waiting for its records: nothing yet (once verified it is
    // the default: checkMailDomain promotes it, mail-domain-test)
    assert.equal((await connect(env, "c1", "www.wait.example.com", { app: "site", env: "production" })).ok, true);
    assert.deepEqual(defaults(), []);
    // The website on www.mail.grok.example.com: the most specific verified one
    assert.equal((await connect(env, "c1", "www.mail.grok.example.com", { app: "site", env: "production" })).ok, true);
    assert.deepEqual(defaults(), ["mail.grok.example.com"]);
    // With a default already: the next address of the website changes nothing
    assert.equal((await connect(env, "c1", "shop.grok.example.com", { app: "site", env: "production" })).ok, true);
    assert.deepEqual(defaults(), ["mail.grok.example.com"]);
  } finally {
    c.cleanup();
  }
});

await test("migration 0110 on rows from before it: each one is main; the old index is gone (several per app); the new one allows one main per app environment", async () => {
  const { db } = freshDb("0110");
  const now = new Date().toISOString();
  const ins = db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, created_at, updated_at) VALUES (?, 'c1', ?, ?, 't', ?, ?)`);
  ins.run("www.acme-co.com", "site", "production", now, now);
  ins.run("preview.acme-co.com", "site", "preview", now, now);
  ins.run("shop.acme-co.com", "shop", "production", now, now);
  assert.throws(() => ins.run("api.acme-co.com", "site", "production", now, now), /UNIQUE/, "before: one per app environment");
  db.exec(readFileSync(join(ROOT, "migrations", MIGRATIONS.find((f) => f.startsWith("0110"))!), "utf8"));
  assert.deepEqual(q(db, `SELECT hostname, is_primary FROM custom_domain ORDER BY hostname`), [
    { hostname: "preview.acme-co.com", is_primary: 1 },
    { hostname: "shop.acme-co.com", is_primary: 1 },
    { hostname: "www.acme-co.com", is_primary: 1 }
  ]);
  // The code from before 0110 inserts without is_primary: allowed now
  ins.run("api.acme-co.com", "site", "production", now, now);
  assert.throws(() => db.prepare(`UPDATE custom_domain SET is_primary = 1 WHERE hostname = 'api.acme-co.com'`).run(), /UNIQUE/);
  // A hostname stays unique across companies (the table's primary key)
  assert.throws(() => db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, created_at, updated_at) VALUES ('api.acme-co.com', 'c2', 'site', 'production', 't', ?, ?)`).run(now, now), /UNIQUE|PRIMARY/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
