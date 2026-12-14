// An app's own users bring their own domain (app-user-domains.ts, migration
// 0146): "domains": true gives the app Cloudflare's placeholders, and its
// calls to Cloudflare's custom_hostnames API go through the real AppGateway.
// What it checks: the switch and the env; a hostname added by the live
// version serves that app's live version through the real worker (its own
// canonical, never the founder's main address); the first day charged; a
// bare domain's tip; a preview refused; an app never sees, gets or deletes
// another app's, another company's or the founder's hostname (also with
// path and id tricks, encoded ids, other zone ids, other methods), and the
// placeholder token never leaves; duplicates and the rest of Firmkit
// refused; the daily limit; the daily charge; the 7-day cleanup; the switch
// off keeps existing ones; a move and a delete of the app take them along;
// the admin's switch; the founder's list; the founder's flows leave them
// alone.
// Nothing live: Cloudflare's API and DNS-over-HTTPS are faked (any other
// request fails the test); Node's SQLite stands in for D1, with every
// migration applied; worker apps run in the fake loader (app-fakes.ts).
// Run: node scripts/check.mjs app-user-domains
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
// The second part first: its modules load in the order the worker needs
import "../src/late-part";
import worker from "../src/worker";
import { AppGateway, parseAppSettings } from "../src/capabilities/hosting/apps";
import { APP_DOMAINS_TOKEN, APP_DOMAINS_ZONE, isAppDomainsRequest } from "../src/capabilities/hosting/app-domains-key";
import { APP_USER_DOMAINS, APP_USERS_KIND, appUserDomainsDaily, appUserDomainsOfOwner, checkAppUserDomains, dayMicros, handleAppUserDomainsAdmin, removeAppUserDomains } from "../src/capabilities/domains/app-user-domains";
import { connectDomain, getTargetDomain, getTargetDomains, promotePrimary } from "../src/capabilities/domains/domains";
import { activeOwnDomains, ownDomainHosts } from "../src/capabilities/hosting/app-address";
import { applyDomainMove, planDomainMove, reverseDomainMove } from "../src/capabilities/domains/domain-manage";
import { storedDomainStatuses } from "../src/capabilities/domains/domain-setup";
import { CNAME_TARGET } from "../src/capabilities/domains/domain-guide";
import { USE_KINDS } from "../src/capabilities/payments/finances";
import { SPEND_KINDS_SQL } from "../src/platform/pricing";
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
    // (a read in a batch answers its rows, as D1's does)
    runNow: () => (/^\s*SELECT/i.test(sql) ? { results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0 } } : exec(sql, args))
  });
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

function freshDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of MIGRATIONS) db.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme-co.com', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c2', 'u2', 'Other', 'other', 'manual', '${now}', 1), ('c3', 'u1', 'Side', 'side', 'manual', '${now}', 1);
    INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'topup', 20000000, 'seed:u1', '${now}'), ('u2', 'topup', 20000000, 'seed:u2', '${now}');
  `);
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));

// ---------- Cloudflare for SaaS and DNS, faked ----------

const cf = {
  hostnames: new Map<string, { hostname: string; status: string }>(),
  calls: [] as string[],
  /** Authorization headers Cloudflare saw */
  tokens: [] as string[],
  n: 0,
  /** New hostnames start with this status */
  start: "pending",
  /** Zones whose DNS is at Cloudflare (NS answers) */
  zones: new Set(["flat-co.com"])
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  if (u.hostname === "cloudflare-dns.com" || u.hostname === "dns.google") {
    const name = u.searchParams.get("name") || "";
    if (u.searchParams.get("type") === "NS" && cf.zones.has(name)) return Response.json({ Status: 0, Answer: [{ name, type: 2, data: "ada.ns.cloudflare.com." }] });
    return Response.json({ Status: 0, Answer: [] });
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  cf.tokens.push(req.headers.get("authorization") || "");
  const path = u.pathname.replace("/client/v4", "");
  cf.calls.push(`${req.method} ${path}`);
  const m = path.match(/^\/zones\/z_saas\/custom_hostnames(?:\/([^/]+))?$/);
  if (!m) return Response.json({ success: false, errors: [{ code: 7003, message: "Could not route" }] }, { status: 404 });
  const view = (id: string) => {
    const h = cf.hostnames.get(id)!;
    return { id, hostname: h.hostname, status: h.status, ssl: { status: h.status === "active" ? "active" : "pending_validation", method: "http", type: "dv" }, ownership_verification: { type: "txt", name: `_cf-custom-hostname.${h.hostname}`, value: "v" }, created_at: "2026-12-14T00:00:00Z" };
  };
  if (req.method === "POST") {
    const body = (await req.json()) as { hostname: string; ssl?: { method?: string } };
    assert.equal(body.ssl?.method, "http", "HTTP validation: the user's CNAME is the proof");
    if ([...cf.hostnames.values()].some((h) => h.hostname === body.hostname)) return Response.json({ success: false, errors: [{ code: 1406, message: "Duplicate custom hostname found." }] }, { status: 409 });
    const id = `00000000-0000-4000-8000-${String(++cf.n).padStart(12, "0")}`;
    cf.hostnames.set(id, { hostname: body.hostname, status: cf.start });
    return Response.json({ success: true, errors: [], result: view(id) });
  }
  if (!m[1] || !cf.hostnames.has(m[1])) return Response.json({ success: false, errors: [{ code: 1436, message: "Custom hostname not found" }] }, { status: 404 });
  if (req.method === "DELETE") {
    cf.hostnames.delete(m[1]);
    return Response.json({ success: true, errors: [], result: { id: m[1] } });
  }
  return Response.json({ success: true, errors: [], result: view(m[1]) });
}) as typeof fetch;
const cfStatus = (hostname: string, status: string) => {
  for (const h of cf.hostnames.values()) if (h.hostname === hostname) h.status = status;
};

// ---------- Companies with apps ----------

const APP = (name: string) => `export default {
  async fetch(request, env) {
    return Response.json({ app: "${name}", host: new URL(request.url).hostname, url: request.url, token: env.CLOUDFLARE_API_TOKEN || null, zone: env.CLOUDFLARE_ZONE_ID || null, appEnv: env.APP_ENV });
  }
};`;

type Co = ReturnType<typeof fakeCompany>;
async function companyWith(id: string, slug: string, apps: Record<string, string | null>): Promise<Co> {
  const c = fakeCompany({ companyId: id });
  for (const [name, settings] of Object.entries(apps)) {
    c.write(`apps/${name}/index.js`, APP(name));
    if (settings !== null) c.write(`apps/${name}/openpolsia.json`, settings);
    const r = await c.apps.deploy({ name, goLive: true }, slug);
    assert.equal(r.error, undefined, JSON.stringify(r));
  }
  return c;
}

function envOf(d1: D1Database, cos: Record<string, Co>): any {
  const control = (id: string) => {
    const c = cos[id];
    if (!c) return { appDomainsSwitch: async () => "gone" };
    return { ...hostControlOf(c.apps), ...edgeControlOf(c.apps), appDomainsSwitch: async (app: string) => c.apps.domainsSwitch(app) };
  };
  const first = Object.values(cos)[0];
  return {
    DB: d1,
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "test-auth-secret",
    CF_SAAS_TOKEN: "saas-real-token",
    CF_ZONE_ID: "z_saas",
    LOADER: first?.workerEnv.LOADER,
    APP_HOST: first?.workerEnv.APP_HOST,
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => control(id) }
  };
}
const ctx: any = { waitUntil() {}, passThroughOnException() {}, exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };

/** The app's own fetch, through the real AppGateway with its props */
function gatewayOf(env: any, companyId: string, app: string, appEnv: "production" | "preview" = "production") {
  const gw = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId, app, tier: "paid", env: appEnv }, waitUntil() {} } }) as AppGateway;
  return async (method: string, path = "", body?: unknown, token = APP_DOMAINS_TOKEN, zone = APP_DOMAINS_ZONE) => {
    const url = path.startsWith("https://") ? path : `https://api.cloudflare.com/client/v4/zones/${zone}/custom_hostnames${path}`;
    const res = await gw.fetch(new Request(url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
}

const leaked = () => cf.tokens.filter((t) => t.includes(APP_DOMAINS_TOKEN));
const today = () => new Date().toISOString().slice(0, 10);

// ---------- Tests ----------

await test('the switch: "domains": true parsed (true or false only), refused next to a secret of its names, and static apps refused', async () => {
  const ok = parseAppSettings('{"domains": true}');
  assert.ok(!("error" in ok) && ok.domains === true);
  const off = parseAppSettings('{"domains": false}');
  assert.ok(!("error" in off) && off.domains === undefined);
  assert.match((parseAppSettings('{"domains": "yes"}') as any).error, /"domains" in openpolsia\.json is true or false/);
  assert.match((parseAppSettings('{"domains": true, "secrets": ["CLOUDFLARE_API_TOKEN"]}') as any).error, /sets CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID itself/);
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.write("apps/flat/index.html", "<h1>hi</h1>");
    c.write("apps/flat/openpolsia.json", '{"domains": true}');
    const r = await c.apps.deploy({ name: "flat", goLive: true }, "acme");
    assert.match(String(r.error), /asks for "domains", but only worker apps/);
  } finally {
    c.cleanup();
  }
  // Only a call to Cloudflare's API with the placeholder is ours
  assert.equal(isAppDomainsRequest(new Request("https://api.cloudflare.com/client/v4/zones/x", { headers: { Authorization: `Bearer ${APP_DOMAINS_TOKEN}` } })), true);
  assert.equal(isAppDomainsRequest(new Request("https://api.cloudflare.com/client/v4/zones/x", { headers: { "X-Auth-Key": APP_DOMAINS_TOKEN } })), true);
  assert.equal(isAppDomainsRequest(new Request("https://api.cloudflare.com/client/v4/zones/x", { headers: { Authorization: "Bearer real-token" } })), false);
  assert.equal(isAppDomainsRequest(new Request("https://example.com/", { headers: { Authorization: `Bearer ${APP_DOMAINS_TOKEN}` } })), false);
});

await test("added by the live version: Cloudflare's answer with cname_target, a row of the app (added_by app, never main), the first day charged; it serves the app's live version through the real worker, its own canonical, with the placeholders in its env", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    const call = gatewayOf(env, "c1", "docs");
    const before = cf.calls.length;
    const r = await call("POST", "", { hostname: "Docs.Tenant-One.com" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.success, true);
    assert.equal(r.json.result.hostname, "docs.tenant-one.com");
    assert.equal(r.json.result.cname_target, CNAME_TARGET);
    assert.equal(r.json.result.apex_tip, undefined, "a subdomain: no tip");
    assert.ok(r.json.result.ownership_verification, "Cloudflare's own answer passed through");
    assert.deepEqual(cf.calls.slice(before), ["POST /zones/z_saas/custom_hostnames"]);
    assert.deepEqual(leaked(), [], "the placeholder never reaches Cloudflare");
    const [row] = q(db, `SELECT * FROM custom_domain WHERE hostname = 'docs.tenant-one.com'`);
    assert.equal(row.company_id, "c1");
    assert.equal(row.app_name, "docs");
    assert.equal(row.env, "production");
    assert.equal(row.added_by, "app");
    assert.equal(row.is_primary, null);
    assert.equal(row.cf_id, r.json.result.id);
    assert.ok(row.verified_at && row.updated_at);
    const [led] = q(db, `SELECT * FROM wallet_ledger WHERE kind = ?`, APP_USERS_KIND);
    assert.equal(led.user_id, "u1");
    assert.equal(led.company_id, "c1");
    assert.equal(led.amount_micros, -dayMicros(Date.now()));
    assert.match(led.ref, new RegExp(`^app_domain:c1:docs\\.tenant-one\\.com:${today()}$`));
    assert.equal(q(db, `SELECT last_company_id FROM domain_history WHERE hostname = 'docs.tenant-one.com'`)[0]?.last_company_id, "c1");
    // Served: the app's live version, the Host header its own
    const res = await worker.fetch(new Request("https://docs.tenant-one.com/page?x=1"), env, ctx);
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    assert.equal(body.app, "docs");
    assert.equal(body.host, "docs.tenant-one.com");
    assert.equal(body.appEnv, "production");
    assert.equal(body.token, APP_DOMAINS_TOKEN);
    assert.equal(body.zone, APP_DOMAINS_ZONE);
    assert.doesNotMatch(res.headers.get("link") || "", /canonical.*(?!docs\.tenant-one\.com)openpolsia/, "never canonical elsewhere");
    // The founder's own main address of the app wins nothing: theirs isn't main, and a founder address is
    cfStatus("docs.tenant-one.com", "active");
    await call("GET", `/${row.cf_id}`); // (fresh: from the row)
    db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active', active_at = ?, updated_at = ? WHERE hostname = 'docs.tenant-one.com'`).run(new Date().toISOString(), new Date().toISOString());
    assert.deepEqual(await activeOwnDomains(d1, "c1"), {}, "never the app's address for people");
    assert.deepEqual(await ownDomainHosts(d1, "c1"), {});
    assert.equal(await getTargetDomain(env, "c1", { app: "docs", env: "production" }), null);
    const own = await connectDomain(env, "c1", "docs.acme-co.com", { app: "docs", env: "production" });
    assert.equal(own.ok, true, JSON.stringify(own));
    assert.equal(q(db, `SELECT is_primary FROM custom_domain WHERE hostname = 'docs.acme-co.com'`)[0].is_primary, 1, "the founder's first address is main");
    db.prepare(`UPDATE custom_domain SET status = 'active', ssl_status = 'active', active_at = ?, updated_at = ? WHERE hostname = 'docs.acme-co.com'`).run(new Date().toISOString(), new Date().toISOString());
    assert.deepEqual(await activeOwnDomains(d1, "c1"), { docs: { production: "docs.acme-co.com" } });
    const again = await worker.fetch(new Request("https://docs.tenant-one.com/page"), env, ctx);
    assert.equal(again.status, 200, "not sent on to the founder's main address");
    assert.doesNotMatch(again.headers.get("link") || "", /docs\.acme-co\.com/, "its own canonical, not the app's main address");
    // The founder's main one removed: the user's never becomes main
    db.prepare(`DELETE FROM custom_domain WHERE hostname = 'docs.acme-co.com'`).run();
    await promotePrimary(d1, "c1", { app: "docs", env: "production" });
    assert.equal(q(db, `SELECT is_primary FROM custom_domain WHERE hostname = 'docs.tenant-one.com'`)[0].is_primary, null);
    assert.deepEqual(await getTargetDomains(env, "c1", { app: "docs", env: "production" }), []);
    assert.deepEqual((await storedDomainStatuses(d1, "c1")).map((s) => s.hostname), [], "not on the founder's domain page");
    // The founder can't take it as their own address, nor remove it as one
    const taken = await connectDomain(env, "c1", "docs.tenant-one.com", { app: "docs", env: "production" });
    assert.equal(taken.ok, false);
    assert.match((taken as any).error, /users of the app docs/);
  } finally {
    c1.cleanup();
  }
});

await test("a bare domain: apex_tip from its DNS provider (a CNAME on Cloudflare DNS, else www and a forward)", async () => {
  const { d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  try {
    const call = gatewayOf(envOf(d1, { c1 }), "c1", "docs");
    const flat = await call("POST", "", { hostname: "flat-co.com" });
    assert.equal(flat.status, 200, JSON.stringify(flat.json));
    assert.equal(flat.json.result.apex_tip.mode, "flatten");
    assert.deepEqual(flat.json.result.apex_tip.record, { type: "CNAME", name: "@", value: CNAME_TARGET });
    const other = await call("POST", "", { hostname: "plain-co.com" });
    assert.equal(other.json.result.apex_tip.mode, "forward");
    assert.match(other.json.result.apex_tip.text, /www\.plain-co\.com/);
  } finally {
    c1.cleanup();
  }
});

await test("a preview lists but never adds or removes; the switch off keeps existing ones working and adds none; a turned-off or deleted app adds none", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    const live = gatewayOf(env, "c1", "docs");
    const preview = gatewayOf(env, "c1", "docs", "preview");
    const r = await live("POST", "", { hostname: "a.tenant-one.com" });
    assert.equal(r.status, 200);
    const id = r.json.result.id;
    const p = await preview("POST", "", { hostname: "b.tenant-one.com" });
    assert.equal(p.status, 403);
    assert.match(p.json.errors[0].message, /Only the live version/);
    assert.equal((await preview("DELETE", `/${id}`)).status, 403);
    const list = await preview("GET");
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.result.map((h: any) => h.hostname), ["a.tenant-one.com"]);
    // The switch off: a new live version without "domains"
    c1.write("apps/docs/openpolsia.json", "{}");
    assert.equal((await c1.apps.deploy({ name: "docs", goLive: true }, "acme")).error, undefined);
    const off = await live("POST", "", { hostname: "c.tenant-one.com" });
    assert.equal(off.status, 403);
    assert.match(off.json.errors[0].message, /Add "domains": true/);
    assert.equal((await live("GET")).json.result.length, 1, "still listed");
    const served = await worker.fetch(new Request("https://a.tenant-one.com/"), env, ctx);
    assert.equal(served.status, 200, "still served");
    // Turned off: none added
    c1.write("apps/docs/openpolsia.json", '{"domains": true}');
    assert.equal((await c1.apps.deploy({ name: "docs", goLive: true }, "acme")).error, undefined);
    c1.apps.setDisabled("docs", true, "test", "founder");
    assert.match((await live("POST", "", { hostname: "d.tenant-one.com" })).json.errors[0].message, /isn't live here/);
    c1.apps.setDisabled("docs", false, undefined, "founder");
    assert.equal((await live("DELETE", `/${id}`)).status, 200);
    assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain`)[0].n, 0);
  } finally {
    c1.cleanup();
  }
});

await test("an app never sees, gets or deletes another app's, another company's or the founder's hostname: ids, path tricks, encoded ids, other zones, other methods, a query; the placeholder never leaves", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}', shop: '{"domains": true}' });
  const c2 = await companyWith("c2", "other", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1, c2 });
    const docs = gatewayOf(env, "c1", "docs");
    const shop = gatewayOf(env, "c1", "shop");
    const theirs = gatewayOf(env, "c2", "docs");
    const start = cf.calls.length;
    const mine = (await docs("POST", "", { hostname: "mine.tenant.com" })).json.result.id;
    const shops = (await shop("POST", "", { hostname: "shop.tenant.com" })).json.result.id;
    const others = (await theirs("POST", "", { hostname: "other.tenant.com" })).json.result.id;
    assert.ok(mine && shops && others);
    const founder = await connectDomain(env, "c1", "www.acme-co.com", { app: "docs", env: "production" });
    assert.equal(founder.ok, true);
    const founderId = q(db, `SELECT cf_id FROM custom_domain WHERE hostname = 'www.acme-co.com'`)[0].cf_id;
    // Lists: only its own
    assert.deepEqual((await docs("GET")).json.result.map((h: any) => h.hostname), ["mine.tenant.com"]);
    assert.deepEqual((await docs("GET", "?hostname=other.tenant.com")).json.result, []);
    assert.deepEqual((await docs("GET", `?id=${shops}`)).json.result, []);
    assert.deepEqual((await docs("GET", "?hostname=www.acme-co.com")).json.result, []);
    assert.equal((await docs("GET", "?per_page=500")).json.result_info.per_page, APP_USER_DOMAINS.maxPerPage);
    // One by id: its own only
    assert.equal((await docs("GET", `/${mine}`)).status, 200);
    for (const id of [shops, others, founderId, `${shops.slice(0, -1)}%`, encodeURIComponent(shops), `${shops}%00`, shops.toUpperCase(), "fallback_origin", "%2e%2e"]) {
      const got = await docs("GET", `/${id}`);
      assert.ok([403, 404].includes(got.status), `GET ${id}: ${got.status}`);
      if ([shops, others, founderId].includes(id)) assert.equal(got.status, 404, "as if it weren't there");
      const del = await docs("DELETE", `/${id}`);
      assert.ok([403, 404].includes(del.status), `DELETE ${id}: ${del.status}`);
    }
    // Path tricks: resolved by the URL, then not its own, or not this API
    const tricks = [
      `/${mine}/../${shops}`,
      `/${mine}/..%2F${shops}`,
      `/${mine}%2F..%2F${shops}`,
      `/%2e%2e/%2e%2e/z_saas/custom_hostnames/${shops}`,
      `/../../z_saas/custom_hostnames/${shops}`,
      `/${shops}?x=/${mine}`,
      `/${mine}/extra`,
      `//${shops}`
    ];
    for (const t of tricks) {
      for (const method of ["GET", "DELETE"]) {
        const r = await docs(method, t);
        assert.ok([403, 404].includes(r.status), `${method} ${t}: ${r.status} ${JSON.stringify(r.json)}`);
      }
    }
    // Other zones (ours, a made-up one), other paths, other methods: 403
    assert.equal((await docs("GET", "", undefined, APP_DOMAINS_TOKEN, "z_saas")).status, 403);
    assert.equal((await docs("DELETE", `/${shops}`, undefined, APP_DOMAINS_TOKEN, "z_saas")).status, 403);
    assert.equal((await docs("GET", "", undefined, APP_DOMAINS_TOKEN, "0123456789abcdef0123456789abcdef")).status, 403);
    assert.equal((await docs("GET", "https://api.cloudflare.com/client/v4/zones")).status, 403);
    assert.equal((await docs("GET", "https://api.cloudflare.com/client/v4/user/tokens/verify")).status, 403);
    assert.equal((await docs("GET", `https://api.cloudflare.com/client/v4/zones/${APP_DOMAINS_ZONE}/dns_records`)).status, 403);
    assert.equal((await docs("GET", `https://api.cloudflare.com/client/v4/zones/${APP_DOMAINS_ZONE}/custom_hostnames/fallback_origin`)).status, 404);
    assert.equal((await docs("PATCH", `/${mine}`, { ssl: { method: "txt" } })).status, 403);
    assert.equal((await docs("PUT", `/${mine}`, { hostname: "x.tenant.com" })).status, 403);
    assert.equal((await docs("POST", `/${mine}`, { hostname: "x.tenant.com" })).status, 403);
    assert.equal((await docs("DELETE", "")).status, 403, "no delete of all");
    // Nothing of theirs changed or left
    assert.deepEqual(q(db, `SELECT hostname, company_id, app_name FROM custom_domain ORDER BY hostname`), [
      { hostname: "mine.tenant.com", company_id: "c1", app_name: "docs" },
      { hostname: "other.tenant.com", company_id: "c2", app_name: "docs" },
      { hostname: "shop.tenant.com", company_id: "c1", app_name: "shop" },
      { hostname: "www.acme-co.com", company_id: "c1", app_name: "docs" }
    ]);
    assert.ok(!cf.calls.slice(start).some((x) => x.startsWith("DELETE")), "nothing deleted at Cloudflare");
    assert.deepEqual(leaked(), [], "the placeholder never reaches Cloudflare");
    // Another token (the founder's own) is a normal fetch, sent on as it is
    const before = cf.tokens.length;
    const real = await docs("GET", `/${shops}`, undefined, "founders-own-token", "z_saas");
    assert.equal(real.status, 200, "Cloudflare's own answer");
    assert.deepEqual(cf.tokens.slice(before), ["Bearer founders-own-token"]);
    // Its own: deleted
    assert.equal((await docs("DELETE", `/${mine}`)).status, 200);
    assert.equal(q(db, `SELECT 1 FROM custom_domain WHERE hostname = 'mine.tenant.com'`).length, 0);
  } finally {
    c1.cleanup();
    c2.cleanup();
  }
});

await test("refused: a hostname already on Firmkit (any app's, a founder's, a bare domain sent on, a \"*\", a catch-all, one another company connected before), wildcards, IP addresses, Firmkit's own; the wallet that can't pay", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  const c2 = await companyWith("c2", "other", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1, c2 });
    const docs = gatewayOf(env, "c1", "docs");
    const theirs = gatewayOf(env, "c2", "docs");
    assert.equal((await docs("POST", "", { hostname: "one.tenant.com" })).status, 200);
    const dup = await docs("POST", "", { hostname: "one.tenant.com" });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.success, false);
    assert.equal((await theirs("POST", "", { hostname: "ONE.tenant.com." })).status, 409, "another company's app");
    assert.equal((await connectDomain(env, "c2", "www.other-co.com", { app: "docs", env: "production" })).ok, true);
    assert.equal((await docs("POST", "", { hostname: "www.other-co.com" })).status, 409, "a founder's address");
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO domain_alias (hostname, primary_hostname, company_id, created_at, updated_at) VALUES ('other-co.com', 'www.other-co.com', 'c2', ?, ?)`).run(now, now);
    assert.equal((await docs("POST", "", { hostname: "other-co.com" })).status, 409, "a bare domain sent on");
    db.prepare(`INSERT INTO domain_wildcard (zone, company_id, token, proof, verified_at, dns_ok_at, created_at, updated_at) VALUES ('star-co.com', 'c2', 't', 'txt', ?, ?, ?, ?)`).run(now, now, now, now);
    assert.equal((await docs("POST", "", { hostname: "x.star-co.com" })).status, 409, '"*"');
    db.prepare(`INSERT INTO domain_catchall (zone, company_id, app_name, account, zone_id, state, created_at, updated_at) VALUES ('all-co.com', 'c2', 'docs', 'platform', 'z', 'live', ?, ?)`).run(now, now);
    assert.equal((await docs("POST", "", { hostname: "x.all-co.com" })).status, 409, "a catch-all");
    db.prepare(`INSERT INTO domain_history (hostname, last_company_id, first_connected_at, last_released_at) VALUES ('old.tenant.com', 'c2', ?, ?)`).run(now, now);
    const old = await docs("POST", "", { hostname: "old.tenant.com" });
    assert.equal(old.status, 409, "connected before by another company: a record to us may be theirs");
    assert.match(old.json.errors[0].message, /someone else before/);
    for (const bad of ["*.tenant.com", "1.2.3.4", "[::1]", "acme.openpolsia.app", "x.openpolsia.com", "localhost", "a b.com", "", 42]) {
      const r = await docs("POST", "", { hostname: bad });
      assert.equal(r.status, 400, `${bad}: ${r.status}`);
    }
    assert.equal((await docs("POST", "", "not json")).status, 400);
    // Nothing made for any of them
    assert.deepEqual(q(db, `SELECT hostname FROM custom_domain WHERE added_by = 'app'`).map((r) => r.hostname), ["one.tenant.com"]);
    // A wallet that can't pay (no auto-recharge): not added, nothing left behind
    db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, created_at) VALUES ('u1', 'adjustment', -20000000, 'empty', ?)`).run(now);
    const before = cf.calls.length;
    const poor = await docs("POST", "", { hostname: "two.tenant.com" });
    assert.equal(poor.status, 402);
    assert.equal(q(db, `SELECT 1 FROM custom_domain WHERE hostname = 'two.tenant.com'`).length, 0);
    assert.equal(cf.calls.length, before, "Cloudflare not asked");
  } finally {
    c1.cleanup();
    c2.cleanup();
  }
});

await test("the daily limit: 20 new hostnames per app per day (another app still adds); no cap in total", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}', shop: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    const docs = gatewayOf(env, "c1", "docs");
    for (let i = 0; i < APP_USER_DOMAINS.perDay; i++) assert.equal((await docs("POST", "", { hostname: `t${i}.limit-co.com` })).status, 200, `#${i}`);
    const over = await docs("POST", "", { hostname: "t99.limit-co.com" });
    assert.equal(over.status, 429);
    assert.match(over.json.errors[0].message, /20 domains today/);
    assert.equal((await gatewayOf(env, "c1", "shop")("POST", "", { hostname: "s.limit-co.com" })).status, 200);
    // Tomorrow it adds again (the counter is per UTC day)
    db.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'app_user_domain:%'`).run();
    assert.equal((await docs("POST", "", { hostname: "t20.limit-co.com" })).status, 200);
    assert.equal(q(db, `SELECT COUNT(*) AS n FROM custom_domain WHERE app_name = 'docs'`)[0].n, 21);
  } finally {
    c1.cleanup();
  }
});

await test("money: each hostname's day charged daily from the owner's wallet ($0.11 a month), pending ones too, once a day; labelled App users' domains", async () => {
  const { db, d1 } = freshDb();
  const env = envOf(d1, {});
  const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const add = (h: string, co: string, app: string, created: string, active = true) =>
    db
      .prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, active_at, created_at, updated_at, added_by) VALUES (?, ?, ?, 'production', 't', ?, ?, ?, ?, ?, ?, ?, 'app')`)
      .run(h, co, app, created, "cf-" + h, active ? "active" : "pending", active ? "active" : "pending_validation", active ? created : null, created, created);
  add("a.bill.com", "c1", "docs", at(3));
  add("b.bill.com", "c1", "shop", at(1), false);
  add("c.bill.com", "c1", "docs", new Date().toISOString());
  add("d.bill.com", "c2", "docs", at(2));
  // A founder's own domain: not this charge
  db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, created_at, updated_at) VALUES ('www.founder.com', 'c1', 'site', 'production', 't', ?, ?)`).run(at(5), at(5));
  const r = await appUserDomainsDaily(env);
  assert.equal(r.charged, 2);
  const rows = q(db, `SELECT user_id, company_id, amount_micros, ref, note FROM wallet_ledger WHERE kind = ? ORDER BY company_id`, APP_USERS_KIND);
  assert.deepEqual(
    rows.map((x) => [x.user_id, x.company_id, x.amount_micros, x.ref]),
    [
      ["u1", "c1", -2 * dayMicros(Date.now()), `app_domains:c1:${today()}`],
      ["u2", "c2", -dayMicros(Date.now()), `app_domains:c2:${today()}`]
    ],
    "today's added one was charged when added; pending ones count"
  );
  assert.match(rows[0].note, /App users' domains: 2 × \$0\.11 a month/);
  assert.equal((await appUserDomainsDaily(env)).charged, 0, "once a day");
  // A month of days is $0.11 (within rounding)
  const d = new Date();
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  assert.ok(Math.abs(dayMicros(Date.now()) * days - 110_000) <= days);
  assert.equal(USE_KINDS[APP_USERS_KIND], "App users' domains");
  assert.match(SPEND_KINDS_SQL, /'app_domain'/);
});

await test("still pending after 7 days: removed at Cloudflare and here (one live meanwhile stays; a younger one stays); the 15-minute check reads pending ones again", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    const docs = gatewayOf(env, "c1", "docs");
    for (const h of ["stale.wait.com", "late.wait.com", "young.wait.com"]) assert.equal((await docs("POST", "", { hostname: h })).status, 200);
    const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
    db.prepare(`UPDATE custom_domain SET created_at = ? WHERE hostname IN ('stale.wait.com', 'late.wait.com')`).run(old);
    cfStatus("late.wait.com", "active");
    // The 15-minute check: status read again
    assert.equal(await checkAppUserDomains(env), 3);
    assert.equal(q(db, `SELECT status FROM custom_domain WHERE hostname = 'late.wait.com'`)[0].status, "active");
    assert.ok(q(db, `SELECT active_at FROM custom_domain WHERE hostname = 'late.wait.com'`)[0].active_at);
    const r = await appUserDomainsDaily(env);
    assert.equal(r.removed, 1);
    assert.deepEqual(q(db, `SELECT hostname FROM custom_domain ORDER BY hostname`).map((x) => x.hostname), ["late.wait.com", "young.wait.com"]);
    assert.ok(![...cf.hostnames.values()].some((h) => h.hostname === "stale.wait.com"), "gone at Cloudflare");
    assert.ok(q(db, `SELECT last_released_at FROM domain_history WHERE hostname = 'stale.wait.com'`)[0].last_released_at);
  } finally {
    c1.cleanup();
  }
});

await test("a move of the app takes its users' hostnames along (no withDomains needed; updated_at set; history moves; undone puts them back), next to the founder's own; a single one never moves alone", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    const docs = gatewayOf(env, "c1", "docs");
    for (const h of ["m1.move.com", "m2.move.com"]) assert.equal((await docs("POST", "", { hostname: h })).status, 200);
    assert.equal((await connectDomain(env, "c1", "docs.side-move.com", { app: "docs", env: "production" })).ok, true);
    const stamp = "2000-01-01T00:00:00.000Z";
    db.prepare(`UPDATE custom_domain SET updated_at = ?`).run(stamp);
    const from = { id: "c1", slug: "acme" };
    const to = { id: "c3", slug: "side" };
    const alone = await planDomainMove(d1, { userId: "u1", from, to, name: "m1.move.com", targetApps: async () => ({}) });
    assert.match((alone as any).error, /moves with that app/);
    const plan = await planDomainMove(d1, { userId: "u1", from, to, name: "docs.side-move.com", ofApp: "docs", targetApps: async (n) => Object.fromEntries(n.map((x) => [x, "pending" as const])) });
    assert.ok(!("error" in plan), JSON.stringify(plan));
    assert.deepEqual((plan as any).hostnames.map((h: any) => h.hostname), ["docs.side-move.com"], "the founder's own, as before");
    assert.deepEqual((plan as any).appUsers, { fromApp: "docs", toApp: "docs", count: 2 });
    const done = await applyDomainMove(env, plan as any, from, to);
    assert.equal(done.ok, true, JSON.stringify(done));
    const rows = q(db, `SELECT hostname, company_id, app_name, is_primary, added_by, updated_at FROM custom_domain ORDER BY hostname`);
    assert.deepEqual(rows.map((r) => [r.hostname, r.company_id, r.is_primary, r.added_by]), [
      ["docs.side-move.com", "c3", 1, null],
      ["m1.move.com", "c3", null, "app"],
      ["m2.move.com", "c3", null, "app"]
    ]);
    assert.ok(rows.every((r) => r.updated_at !== stamp), "updated_at set (host-lookup.ts LISTED_AFTER_MS)");
    assert.equal(q(db, `SELECT last_company_id FROM domain_history WHERE hostname = 'm1.move.com'`)[0].last_company_id, "c3");
    const back = await applyDomainMove(env, reverseDomainMove(plan as any), to, from);
    assert.equal(back.ok, true, JSON.stringify(back));
    assert.deepEqual(q(db, `SELECT DISTINCT company_id FROM custom_domain`).map((r) => r.company_id), ["c1"]);
    // Only the users' ones (no address of the founder): they move too
    db.prepare(`DELETE FROM custom_domain WHERE hostname = 'docs.side-move.com'`).run();
    const only = await planDomainMove(d1, { userId: "u1", from, to, name: "m1.move.com", ofApp: "docs", app: "wiki", targetApps: async (n) => Object.fromEntries(n.map((x) => [x, "pending" as const])) });
    assert.ok(!("error" in only));
    assert.equal((await applyDomainMove(env, only as any, from, to)).ok, true);
    assert.deepEqual(q(db, `SELECT DISTINCT company_id, app_name FROM custom_domain`), [{ company_id: "c3", app_name: "wiki" }], "renamed with the app");
    // Another owner's company: refused, nothing moved
    db.prepare(`UPDATE custom_domain SET company_id = 'c1', app_name = 'docs'`).run();
    const foreign = await planDomainMove(d1, { userId: "u1", from, to: { id: "c2", slug: "other" }, name: "m1.move.com", ofApp: "docs", targetApps: async (n) => Object.fromEntries(n.map((x) => [x, "pending" as const])) });
    const refused = await applyDomainMove(env, foreign as any, from, { id: "c2" });
    assert.equal(refused.ok, false);
    assert.deepEqual(q(db, `SELECT DISTINCT company_id FROM custom_domain`).map((r) => r.company_id), ["c1"]);
  } finally {
    c1.cleanup();
  }
});

await test("a deleted app (purged from the trash): its users' hostnames go at Cloudflare and here, not another app's", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}', shop: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    for (const h of ["x1.del.com", "x2.del.com"]) assert.equal((await gatewayOf(env, "c1", "docs")("POST", "", { hostname: h })).status, 200);
    assert.equal((await gatewayOf(env, "c1", "shop")("POST", "", { hostname: "keep.del.com" })).status, 200);
    const late = await import("../src/late-part");
    assert.equal(typeof late.removeAppUserDomains, "function", "the company's object finds it in the second part");
    assert.equal(await removeAppUserDomains(env, "c1", "docs"), 2);
    assert.deepEqual(q(db, `SELECT hostname FROM custom_domain`).map((r) => r.hostname), ["keep.del.com"]);
    assert.deepEqual([...cf.hostnames.values()].filter((h) => h.hostname.endsWith(".del.com")).map((h) => h.hostname), ["keep.del.com"]);
  } finally {
    c1.cleanup();
  }
});

await test("the admin switches off one hostname, or all of an app's; the founder's list shows them per app with status and cost", async () => {
  const { db, d1 } = freshDb();
  const c1 = await companyWith("c1", "acme", { docs: '{"domains": true}', shop: '{"domains": true}' });
  try {
    const env = envOf(d1, { c1 });
    for (const h of ["a1.adm.com", "a2.adm.com", "a3.adm.com"]) assert.equal((await gatewayOf(env, "c1", "docs")("POST", "", { hostname: h })).status, 200);
    assert.equal((await gatewayOf(env, "c1", "shop")("POST", "", { hostname: "s1.adm.com" })).status, 200);
    cfStatus("a1.adm.com", "active");
    await checkAppUserDomains(env);
    const groups = await appUserDomainsOfOwner(d1, "u1");
    assert.deepEqual(
      groups.map((g) => [g.company, g.app, g.hostnames, g.live, g.pending, g.usdPerMonth]),
      [
        ["acme", "docs", 3, 1, 2, 0.33],
        ["acme", "shop", 1, 0, 1, 0.11]
      ]
    );
    assert.deepEqual(groups[0].list[0], { hostname: "a1.adm.com", status: "live" });
    assert.deepEqual(await appUserDomainsOfOwner(d1, "u2"), [], "only the owner's companies");
    const admin = (method: string, path: string, body?: unknown) =>
      handleAppUserDomainsAdmin(new Request(`https://openpolsia.com${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), env, new URL(`https://openpolsia.com${path}`)).then(async (r) => ({ status: r!.status, json: (await r!.json()) as any }));
    const listed = await admin("GET", "/admin/api/app-user-domains?company=acme&app=docs");
    assert.equal(listed.json.domains.length, 3);
    const one = await admin("POST", "/admin/api/app-user-domains/off", { hostname: "a2.adm.com" });
    assert.deepEqual(one.json.removed, ["a2.adm.com"]);
    const all = await admin("POST", "/admin/api/app-user-domains/off", { company: "c1", app: "docs" });
    assert.deepEqual(all.json.removed.sort(), ["a1.adm.com", "a3.adm.com"]);
    assert.deepEqual(q(db, `SELECT hostname FROM custom_domain`).map((r) => r.hostname), ["s1.adm.com"]);
    assert.equal((await admin("POST", "/admin/api/app-user-domains/off", { hostname: "www.nothing.com" })).status, 404);
  } finally {
    c1.cleanup();
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
