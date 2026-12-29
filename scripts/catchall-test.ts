// Tests for the catch-all (src/capabilities/domains/domain-catchall.ts,
// edge-forward.ts): every subdomain of a domain in one of our Cloudflare
// accounts to one app. The forward's signature (accepted when valid now;
// refused unsigned, expired, for another host, for a platform host, without
// the secret), the edge worker's own source run against the platform's
// check, ownership (a registration here or an admin's grant; another
// company, a zone that isn't ours, the sandbox), the Cloudflare side (the
// route, the "*" record made or turned proxied, routes without a worker for
// proxied records of their own, a 403 naming the missing permission, a
// DNS-only "*" or another Worker's route in the way), routing (one level,
// not www, an explicit address wins, the app sees the original URL, Host,
// visitor IP, method and body through the real worker), removal (routing
// stops, our record and routes go, a record we didn't make stays), a
// domain that moves away, another account's company kept out of the zone,
// the plan rule, owners and admins only, the edge worker's deploy and the
// AI's tools.
// Nothing live: Cloudflare's API is faked (any other request fails the
// test); Node's SQLite stands in for D1, with every migration applied;
// worker apps run in the fake loader (scripts/app-fakes.ts).
// Run: npm run check:catchall (scripts/check.mjs bundles it).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { EDGE_HEADERS, EDGE_SCRIPT, FORWARD_MAX_SKEW_S, forwardedRequest, signForward, signedText } from "../src/capabilities/domains/edge-forward";
import { EDGE_WORKER_SOURCE } from "../src/capabilities/domains/edge-worker-source";
import {
  CATCHALL_CHANGES_PER_DAY,
  catchallTick,
  cleanupCatchall,
  cleanZone,
  deployEdge,
  getCatchall,
  grantZone,
  handleCatchallAdmin,
  removeCatchall,
  setCatchall
} from "../src/capabilities/domains/domain-catchall";
import { catchallTarget } from "../src/capabilities/domains/host-routes";
import { connectDomain } from "../src/capabilities/domains/domains";
import { handleDomainRoutes } from "../src/capabilities/domains/domain-routes";
import { transferCarries } from "../src/platform/handover";
import { dnsOf, removeRecord, type RegRow } from "../src/capabilities/domains/domain-sales";
import { domainPageHTML } from "../src/capabilities/domains/pages/domain-page";
import { companyInfoTools } from "../src/mcp/tools/company";
import { mcpDashboardTools } from "../src/mcp/mcp-dashboard";
import { TOOL_ROLES } from "../src/platform/tool-roles";
import { forgetPaidAccounts } from "../src/platform/paid-limits";
import { edgeControlOf, fakeCompany, hostControlOf } from "./app-fakes";
import { setPaid } from "./paid-fixture";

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
const SECRET = "s".repeat(40);

// ---------- D1 on Node's SQLite, every migration ----------

function fakeD1(db: DatabaseSync) {
  const exec = (sql: string, args: any[]) => {
    const r = db.prepare(sql).run(...args);
    return { meta: { changes: Number(r.changes) } };
  };
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => {
      const r = db.prepare(sql).get(...args) as any;
      return r ? { ...r } : null;
    },
    all: async () => ({ results: (db.prepare(sql).all(...args) as any[]).map((r) => ({ ...r })) }),
    run: async () => exec(sql, args),
    runNow: () => exec(sql, args)
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => list.map((s) => s.runNow()) } as unknown as D1Database;
}

function freshDb() {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(join(dir, f), "utf8"));
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@acme.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}'), ('u3', 'Cy', 'cy@free.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1), ('c1b', 'u1', 'Acme Two', 'acme-two', 'manual', '${now}', 1),
      ('c2', 'u2', 'Other', 'other', 'manual', '${now}', 1), ('c3', 'u3', 'Free', 'free', 'manual', '${now}', 1);
    INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_1'), ('u2', 'cus_2');
  `);
  for (const u of ["u1", "u2"]) setPaid(db, u);
  const reg = (id: string, domain: string, company: string, user: string, o: { sandbox?: number; state?: string } = {}) =>
    db
      .prepare(
        `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, zone_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'site', 1, ?, ?, 1000, 1000, 1100, '{}', ?, ?, ?, ?)`
      )
      .run(id, domain, company, user, o.state || "registered", o.sandbox || 0, now, null, now, now);
  reg("dr_1", "example.com", "c1", "u1");
  reg("dr_2", "example.org", "c2", "u2");
  reg("dr_3", "sandbox.com", "c1", "u1", { sandbox: 1 });
  reg("dr_4", "free.dev", "c3", "u3");
  return { db, d1: fakeD1(db) };
}
const q = (db: DatabaseSync, sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));

// ---------- Cloudflare's API, faked ----------

interface Zone {
  id: string;
  name: string;
  account: string;
  status: string;
  dns: { id: string; type: string; name: string; content: string; proxied: boolean; comment?: string }[];
  routes: { id: string; pattern: string; script?: string }[];
}
const TOKENS: Record<string, string> = { acc_reg: "tok_reg", acc_plat: "tok_plat" };
const cf = {
  zones: [] as Zone[],
  calls: [] as { method: string; path: string; body?: any }[],
  scripts: new Map<string, { metadata: any; source: string }>(),
  /** Paths (regex) answered 403 */
  deny: [] as RegExp[],
  /** Run before Cloudflare answers a call (a removal that overlaps) */
  before: null as null | ((method: string, path: string, body: any) => Promise<boolean>),
  n: 0
};
function resetCf() {
  cf.zones = [
    { id: "z_example_com", name: "example.com", account: "acc_reg", status: "active", dns: [], routes: [] },
    { id: "z_example_org", name: "example.org", account: "acc_reg", status: "active", dns: [], routes: [] },
    { id: "z_free_dev", name: "free.dev", account: "acc_reg", status: "active", dns: [], routes: [] },
    { id: "z_example_net", name: "example.net", account: "acc_plat", status: "active", dns: [], routes: [] }
  ];
  cf.calls = [];
  cf.scripts.clear();
  cf.deny = [];
  cf.before = null;
}
resetCf();
const zone = (name: string) => cf.zones.find((z) => z.name === name)!;
const ok = (result: unknown, info?: unknown) => Response.json({ success: true, errors: [], result, ...(info ? { result_info: info } : {}) });
const err = (status: number, code: number, message: string) => Response.json({ success: false, errors: [{ code, message }] }, { status });

/** What the edge worker's fetch sent (the edge worker test) */
let edgeSent: Request | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, { ...init, ...(init?.body && typeof init.body !== "string" && !(init.body instanceof FormData) ? { duplex: "half" } : {}) } as RequestInit);
  const u = new URL(req.url);
  if (u.hostname === "openpolsia.com" || u.hostname === "alice.example.com") {
    edgeSent = req;
    return new Response("sent");
  }
  if (u.hostname !== "api.cloudflare.com") throw new Error("unexpected fetch: " + u.hostname);
  const path = u.pathname.replace("/client/v4", "");
  const token = (req.headers.get("authorization") || "").replace("Bearer ", "");
  const form = req.method === "PUT" && path.includes("/workers/scripts/");
  const body = form ? await req.formData() : req.method === "GET" || req.method === "DELETE" ? undefined : await req.json().catch(() => undefined);
  cf.calls.push({ method: req.method, path: path + u.search, body: form ? "form" : body });
  if (cf.before) {
    const hook = cf.before;
    cf.before = null;
    if (!(await hook(req.method, path, body))) cf.before = hook;
  }
  if (cf.deny.some((d) => d.test(path))) return err(403, 10000, "Authentication error");
  let m: RegExpMatchArray | null;
  if (path === "/zones" && req.method === "GET") {
    const acct = u.searchParams.get("account.id")!;
    if (TOKENS[acct] !== token) return err(403, 9109, "Unauthorized to access requested resource");
    return ok(cf.zones.filter((z) => z.account === acct && z.name === u.searchParams.get("name")).map((z) => ({ id: z.id, name: z.name, status: z.status })));
  }
  if ((m = path.match(/^\/zones\/([^/]+)\/(dns_records|workers\/routes)(?:\/([^/]+))?$/))) {
    const z = cf.zones.find((x) => x.id === m![1]);
    if (!z) return err(404, 7003, "Could not route");
    if (TOKENS[z.account] !== token) return err(403, 9109, "Unauthorized to access requested resource");
    if (m[2] === "dns_records") {
      if (req.method === "GET" && !m[3]) return ok(z.dns, { total_pages: 1 });
      if (req.method === "POST") {
        const r = { id: `rec_${++cf.n}`, proxied: false, ...body };
        z.dns.push(r);
        return ok(r);
      }
      const r = z.dns.find((x) => x.id === m![3]);
      if (!r) return err(404, 81044, "Record does not exist.");
      if (req.method === "GET") return ok(r);
      if (req.method === "PATCH") return ok(Object.assign(r, body));
      if (req.method === "DELETE") {
        z.dns = z.dns.filter((x) => x !== r);
        return ok({ id: r.id });
      }
    } else {
      if (req.method === "GET" && !m[3]) return ok(z.routes);
      if (req.method === "POST") {
        if (z.routes.some((r) => r.pattern === body.pattern)) return err(409, 10020, "A route with the same pattern already exists.");
        if (body.script && !cf.scripts.has(z.account + "/" + body.script)) return err(400, 10007, "workers.api.error.script_not_found");
        const r = { id: `route_${++cf.n}`, pattern: body.pattern, ...(body.script ? { script: body.script } : {}) };
        z.routes.push(r);
        return ok(r);
      }
      if (req.method === "DELETE") {
        const r = z.routes.find((x) => x.id === m![3]);
        if (!r) return err(404, 10009, "Route not found");
        z.routes = z.routes.filter((x) => x !== r);
        return ok({ id: r.id });
      }
    }
  }
  if ((m = path.match(/^\/accounts\/([^/]+)\/workers\/scripts\/([^/]+)(\/subdomain)?$/))) {
    if (TOKENS[m[1]] !== token) return err(403, 9109, "Unauthorized to access requested resource");
    if (m[3]) return ok({ enabled: false });
    if (req.method === "PUT") {
      const f = body as FormData;
      const metadata = JSON.parse(await (f.get("metadata") as Blob).text());
      const source = await (f.get(metadata.main_module) as Blob).text();
      cf.scripts.set(m[1] + "/" + m[2], { metadata, source });
      return ok({ id: m[2] });
    }
  }
  return err(404, 7000, "No route for that URI");
}) as typeof fetch;

function envOf(d1: D1Database, more: Record<string, unknown> = {}): any {
  return {
    DB: d1,
    BETTER_AUTH_URL: "https://openpolsia.com",
    BETTER_AUTH_SECRET: "test-auth-secret",
    EDGE_FORWARD_SECRET: SECRET,
    CF_REGISTRAR_ACCOUNT_ID: "acc_reg",
    CF_REGISTRAR_TOKEN: "tok_reg",
    CF_EDGE_PLATFORM_ACCOUNT_ID: "acc_plat",
    CF_EDGE_PLATFORM_TOKEN: "tok_plat",
    CF_SAAS_TOKEN: "saas",
    CF_ZONE_ID: "z_saas",
    ...more
  };
}
/** The edge worker is deployed in both accounts (as after opadmin.sh edge-deploy) */
async function deployed(env: any) {
  assert.equal((await deployEdge(env, "registrar")).ok, true);
  assert.equal((await deployEdge(env, "platform")).ok, true);
  cf.calls = [];
}

/** A request as the edge worker sends it, signed now (or as told) */
async function signed(host: string, path = "/", o: { method?: string; body?: string; ip?: string; country?: string; ts?: number; secret?: string; signHost?: string; proto?: string } = {}) {
  const ts = String(o.ts ?? Math.floor(Date.now() / 1000));
  const method = o.method || "GET";
  const ip = o.ip ?? "203.0.113.7";
  const country = o.country ?? "NL";
  const proto = o.proto ?? "https:";
  const sig = await signForward(o.secret ?? SECRET, signedText({ ts, method, host: o.signHost ?? host, proto, ip, country }));
  return new Request("https://openpolsia.com" + path, {
    method,
    body: o.body,
    headers: { [EDGE_HEADERS.host]: host, [EDGE_HEADERS.proto]: proto, [EDGE_HEADERS.ip]: ip, [EDGE_HEADERS.country]: country, [EDGE_HEADERS.ts]: ts, [EDGE_HEADERS.sig]: sig, "cf-connecting-ip": "2a06:98c0:3600::103" }
  });
}

// ---------- The forward's signature ----------

await test("a request without any edge header is untouched; with one but no valid signature, 403", async () => {
  const env = envOf(fakeD1(new DatabaseSync(":memory:")));
  assert.equal(await forwardedRequest(new Request("https://openpolsia.com/"), env), null);
  const unsigned = new Request("https://openpolsia.com/", { headers: { [EDGE_HEADERS.host]: "alice.example.com" } });
  const r = await forwardedRequest(unsigned, env);
  assert.ok(r && "response" in r);
  assert.equal(r.response.status, 403);
  // A wrong signature, a signature for another host, another secret
  const wrongSig = await signed("alice.example.com");
  wrongSig.headers.set(EDGE_HEADERS.sig, "0".repeat(64));
  for (const req of [wrongSig, await signed("alice.example.com", "/", { signHost: "bob.example.com" }), await signed("alice.example.com", "/", { secret: "t".repeat(40) })]) {
    const out = await forwardedRequest(req, env);
    assert.ok(out && "response" in out, "refused");
    assert.equal(out.response.status, 403);
  }
  // The method is signed too
  const post = await signed("alice.example.com", "/", { method: "GET" });
  const asPost = new Request(post.url, { method: "POST", headers: post.headers, body: "x" });
  assert.equal(((await forwardedRequest(asPost, env)) as any).response.status, 403);
});

await test("a signed forward is accepted only within the minute, never for a platform host, never without the secret", async () => {
  const env = envOf(fakeD1(new DatabaseSync(":memory:")));
  const now = Math.floor(Date.now() / 1000);
  const fresh = await forwardedRequest(await signed("alice.example.com", "/", { ts: now - FORWARD_MAX_SKEW_S + 5 }), env);
  assert.ok(fresh && "request" in fresh);
  for (const ts of [now - FORWARD_MAX_SKEW_S - 5, now + FORWARD_MAX_SKEW_S + 5]) {
    const out = await forwardedRequest(await signed("alice.example.com", "/", { ts }), env);
    assert.equal((out as any).response.status, 403, "expired or from the future");
  }
  const refused = ["acme.openpolsia.app", "a_b.openpolsia.app", "openpolsia.com", "x.workers.dev", "alice.example.com:8080", "user@alice.example.com", "alice.example.com.", "bad host.com", "bad host.example.com", "a..b.com", "a..b.example.com", "-x.com", "-x.example.com", "x-.example.com", ".example.com", "1.2.3.4", "[::1]", "a_b.example.c_m", "a*b.example.com", "x".repeat(64) + ".example.com", ("a".repeat(60) + ".").repeat(4) + "example.com"];
  for (const host of refused) {
    const out = await forwardedRequest(await signed(host), env);
    assert.equal((out as any).response.status, 403, host);
  }
  // "_" in a label (GitHub owner_repo): accepted, as browsers and Cloudflare do
  for (const host of ["janwilmake_openpolsia.githus.com", "x__at__y.githus.com", "janwilmake_ts-json-schema-generator__at__next.githus.com", "_x_.example.com"]) {
    const out = await forwardedRequest(await signed(host), env);
    assert.ok(out && "request" in out, host);
    assert.equal(new URL(out.request.url).hostname, host);
    assert.equal(out.request.headers.get("host"), host);
  }
  const off = await forwardedRequest(await signed("alice.example.com"), { ...env, EDGE_FORWARD_SECRET: undefined });
  assert.equal((off as any).response.status, 403);
});

await test("an accepted forward is the visitor's request: original URL and Host, visitor IP and country, body, no edge headers", async () => {
  const env = envOf(fakeD1(new DatabaseSync(":memory:")));
  const out = await forwardedRequest(await signed("alice.example.com", "/p/q?x=1", { method: "POST", body: "hello", ip: "198.51.100.9", country: "DE" }), env);
  assert.ok(out && "request" in out);
  const r = out.request;
  assert.equal(r.url, "https://alice.example.com/p/q?x=1");
  assert.equal(r.method, "POST");
  assert.equal(r.headers.get("host"), "alice.example.com");
  assert.equal(r.headers.get("cf-connecting-ip"), "198.51.100.9");
  assert.equal(r.headers.get("x-forwarded-for"), "198.51.100.9");
  assert.equal(r.headers.get("cf-ipcountry"), "DE");
  assert.equal(r.headers.get("x-forwarded-proto"), "https");
  assert.ok(![...r.headers.keys()].some((k) => k.startsWith("x-firmkit-edge-")));
  assert.equal(r.redirect, "manual");
  assert.equal(await r.text(), "hello");
  const http = await forwardedRequest(await signed("alice.example.com", "/", { proto: "http:" }), env);
  assert.equal((http as any).request.url, "http://alice.example.com/");
});

await test("the edge worker's own source signs what the platform accepts; certificate checks go to the origin untouched", async () => {
  const mod = await import("data:text/javascript;base64," + Buffer.from(EDGE_WORKER_SOURCE).toString("base64"));
  const edgeEnv = { EDGE_FORWARD_SECRET: SECRET, PLATFORM_ORIGIN: "https://openpolsia.com" };
  edgeSent = null;
  const visitor = new Request("https://alice.example.com/upload?a=b", { method: "PUT", body: "file-bytes", headers: { "cf-connecting-ip": "203.0.113.50", "x-firmkit-edge-host": "evil.example.org", "content-type": "text/plain" } });
  Object.defineProperty(visitor, "cf", { value: { country: "BE" } });
  await mod.default.fetch(visitor, edgeEnv);
  const sent = edgeSent as unknown as Request;
  assert.ok(sent, "forwarded");
  assert.equal(sent.url, "https://openpolsia.com/upload?a=b");
  assert.equal(sent.redirect, "manual");
  assert.equal(sent.headers.get(EDGE_HEADERS.host), "alice.example.com", "the visitor's own edge header is replaced");
  const out = await forwardedRequest(sent, envOf(fakeD1(new DatabaseSync(":memory:"))));
  assert.ok(out && "request" in out, "the platform accepts the edge worker's signature");
  assert.equal(out.request.url, "https://alice.example.com/upload?a=b");
  assert.equal(out.request.headers.get("cf-connecting-ip"), "203.0.113.50");
  assert.equal(out.request.headers.get("cf-ipcountry"), "BE");
  assert.equal(out.request.headers.get("content-type"), "text/plain");
  assert.equal(await out.request.text(), "file-bytes");
  // An HTTP certificate check: passed on as it came
  edgeSent = null;
  await mod.default.fetch(new Request("https://alice.example.com/.well-known/acme-challenge/tok"), edgeEnv);
  assert.equal((edgeSent as unknown as Request).url, "https://alice.example.com/.well-known/acme-challenge/tok");
  // Not set up: 503, nothing forwarded
  edgeSent = null;
  const res = await mod.default.fetch(new Request("https://alice.example.com/"), {});
  assert.equal(res.status, 503);
  assert.equal(edgeSent, null);
});

await test("the edge worker: a path like //other.host/x or /\\other.host/x stays a path on the platform's own host", async () => {
  const mod = await import("data:text/javascript;base64," + Buffer.from(EDGE_WORKER_SOURCE).toString("base64"));
  const edgeEnv = { EDGE_FORWARD_SECRET: SECRET, PLATFORM_ORIGIN: "https://openpolsia.com" };
  for (const raw of ["https://alice.example.com//evil.example/x?a=1", "https://alice.example.com/\\evil.example/x?a=1"]) {
    edgeSent = null;
    const visitor = new Request(raw, { headers: { cookie: "session=secret" } });
    await mod.default.fetch(visitor, edgeEnv);
    const sent = edgeSent as unknown as Request;
    assert.ok(sent, "forwarded to the platform: " + raw);
    const u = new URL(sent.url);
    assert.equal(u.host, "openpolsia.com", raw);
    assert.equal(u.pathname, "//evil.example/x");
    assert.equal(u.search, "?a=1");
    // ... and the platform serves it on the visitor's host, the same path
    const out = await forwardedRequest(sent, envOf(fakeD1(new DatabaseSync(":memory:"))));
    assert.ok(out && "request" in out);
    assert.equal(new URL(out.request.url).host, "alice.example.com");
    assert.equal(new URL(out.request.url).pathname, "//evil.example/x");
  }
});

// ---------- Ownership and Cloudflare ----------

await test("the zone's company sets the catch-all: the route to the edge worker, then a proxied * record; set again is a no-op", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const r = await setCatchall(env, "c1", "*.Example.com", "hub");
  assert.deepEqual(r, { ok: true, zone: "example.com", app: "hub", live: true });
  const z = zone("example.com");
  assert.deepEqual(z.routes.map((x) => [x.pattern, x.script]), [["*.example.com/*", EDGE_SCRIPT]]);
  assert.equal(z.dns.length, 1);
  assert.deepEqual([z.dns[0].type, z.dns[0].name, z.dns[0].content, z.dns[0].proxied], ["AAAA", "*.example.com", "100::", true]);
  const row = q(db, `SELECT * FROM domain_catchall`)[0];
  assert.equal(row.state, "live");
  assert.equal(row.account, "registrar");
  assert.equal(row.dns_record_id, z.dns[0].id);
  // The route came before the record
  const order = cf.calls.filter((c) => c.method === "POST").map((c) => c.path);
  assert.ok(order[0].includes("workers/routes") && order[1].includes("dns_records"), order.join(", "));
  cf.calls = [];
  assert.deepEqual(await setCatchall(env, "c1", "example.com", "hub"), { ok: true, zone: "example.com", app: "hub", live: true });
  assert.equal(cf.calls.length <= 2, true, "only the zone read");
  assert.equal(z.routes.length, 1);
  // Another app: switched, nothing new at Cloudflare
  assert.equal((await setCatchall(env, "c1", "example.com", "other")).ok, true);
  assert.equal(q(db, `SELECT app_name FROM domain_catchall`)[0].app_name, "other");
  assert.equal(z.routes.length, 1);
  assert.equal(z.dns.length, 1);
});

await test("another company, a zone that isn't ours, the sandbox, a subdomain or a public suffix: refused, nothing at Cloudflare", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const other = await setCatchall(env, "c2", "example.com", "hub");
  assert.equal(other.ok, false);
  assert.match((other as any).error, /another company/);
  const notOurs = await setCatchall(env, "c1", "elsewhere.com", "hub");
  assert.equal(notOurs.ok, false);
  assert.match((notOurs as any).error, /isn't a domain bought or moved here/);
  const sandbox = await setCatchall(env, "c1", "sandbox.com", "hub");
  assert.match((sandbox as any).error, /isn't a domain bought or moved here/);
  assert.match((cleanZone("shop.example.com") as any).error, /the domain itself/);
  assert.match((cleanZone("co.uk") as any).error, /domain itself/);
  assert.equal((cleanZone("example.co.uk") as any).zone, "example.co.uk");
  assert.equal(cf.calls.filter((c) => c.method !== "GET").length, 0, "no change at Cloudflare");
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
  // A company of the same owner isn't the zone's company either
  assert.match((await setCatchall(env, "c1b", "example.com", "hub") as any).error, /another company/);
});

await test("a zone of the platform's account: only with an admin's grant, on that account's token", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  assert.match((await setCatchall(env, "c1", "example.net", "hub") as any).error, /isn't a domain bought or moved here/);
  // The grant checks the zone is in the account
  assert.equal((await grantZone(env, { zone: "missing.net", company: "acme" })).ok, false);
  // A domain registered here can't be given to another company
  assert.match(((await grantZone(env, { zone: "example.org", company: "acme" })) as any).error, /registered here/);
  const g = await grantZone(env, { zone: "example.net", company: "acme" });
  assert.equal(g.ok, true);
  assert.equal(q(db, `SELECT company_id, account, zone_id FROM owned_zone`)[0].zone_id, "z_example_net");
  const r = await setCatchall(env, "c1", "example.net", "hub");
  assert.equal(r.ok && r.live, true);
  assert.equal(zone("example.net").routes[0].script, EDGE_SCRIPT);
  assert.equal(q(db, `SELECT account FROM domain_catchall WHERE zone = 'example.net'`)[0].account, "platform");
  assert.deepEqual(await catchallTarget(d1, "x.example.net"), { companyId: "c1", app: "hub", env: "production" });
  // Taken back: routing stops at once, the routes go
  const back = await grantZone(env, { zone: "example.net", remove: true });
  assert.equal(back.ok, true);
  assert.equal(await catchallTarget(d1, "x.example.net"), null);
  assert.equal(zone("example.net").routes.length, 0);
  assert.equal(zone("example.net").dns.length, 0);
});

await test("taking back a stale grant leaves the catch-all of the zone's registration live (githus.com)", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  // A grant from before the zone moved to the registrar account and was imported (a registration of the same company)
  db.prepare(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('example.com', 'c1', 'platform', 'z_old', 'admin', ?)`).run(new Date().toISOString());
  const r = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(r.ok && r.live, true);
  assert.equal(q(db, `SELECT account FROM domain_catchall WHERE zone = 'example.com'`)[0].account, "registrar");
  cf.calls = [];
  const back = await grantZone(env, { zone: "example.com", remove: true });
  assert.equal(back.ok, true);
  assert.equal((back as any).catchallRemoved, false);
  assert.equal(q(db, `SELECT state FROM domain_catchall WHERE zone = 'example.com'`)[0]?.state, "live");
  assert.deepEqual(await catchallTarget(d1, "b2b.example.com"), { companyId: "c1", app: "hub", env: "production" });
  assert.equal(zone("example.com").routes.length, 1, "the route stays");
  assert.equal(cf.calls.filter((c) => c.method !== "GET").length, 0, "no change at Cloudflare");
  // ... also while its app is in the owner's other company
  db.exec(`INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('example.com', 'c1', 'platform', 'z_old', 'admin', 'x'); UPDATE domain_catchall SET company_id = 'c1b'`);
  assert.equal(((await grantZone(env, { zone: "example.com", remove: true })) as any).catchallRemoved, false);
  assert.equal((await catchallTarget(d1, "b2b.example.com"))?.companyId, "c1b");
  // A grant that the catch-all stood on still takes it along
  assert.equal((await grantZone(env, { zone: "example.net", company: "acme" })).ok, true);
  assert.equal((await setCatchall(env, "c1", "example.net", "hub")).ok, true);
  const gone = await grantZone(env, { zone: "example.net", remove: true });
  assert.equal((gone as any).catchallRemoved, true);
  assert.equal(zone("example.net").routes.length, 0);
});

await test("a token without a permission: the setting stays, the answer names the permission, the cron makes it live later", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  cf.deny = [/workers\/routes/];
  const r = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(r.ok, true);
  assert.equal((r as any).live, false);
  assert.match((r as any).problem, /registrar account's Cloudflare token lacks "Zone > Workers Routes > Edit"/);
  assert.doesNotMatch((r as any).problem, /tok_reg/);
  assert.equal(q(db, `SELECT state FROM domain_catchall`)[0].state, "failed");
  assert.equal(zone("example.com").dns.length, 0, "no * record without its route");
  cf.deny = [];
  await catchallTick(env);
  assert.equal(q(db, `SELECT state FROM domain_catchall`)[0].state, "live");
  assert.equal(zone("example.com").routes.length, 1);
  assert.equal(zone("example.com").dns.length, 1);
  // The edge worker not deployed yet: said so
  resetCf();
  const { d1: d2 } = freshDb();
  const r2 = await setCatchall(envOf(d2), "c1", "example.com", "hub");
  assert.match((r2 as any).problem, /edge worker isn't deployed in the registrar account yet/);
  // Deploying without Workers Scripts: Edit
  cf.deny = [/workers\/scripts/];
  const d = await deployEdge(envOf(d2), "registrar");
  assert.equal(d.ok, false);
  assert.match((d as any).error, /lacks "Account > Workers Scripts > Edit"/);
});

await test("a DNS-only * record of the founder's, or another Worker's route: refused, nothing left behind", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  zone("example.com").dns.push({ id: "own_star", type: "A", name: "*.example.com", content: "192.0.2.10", proxied: false });
  const r = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(r.ok, false);
  assert.match((r as any).error, /\*\.example\.com has a DNS-only record \(A 192\.0\.2\.10\)/);
  assert.equal(zone("example.com").routes.length, 0);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
  zone("example.com").dns = [];
  zone("example.com").routes.push({ id: "theirs", pattern: "*.example.com/*", script: "someone-else" });
  const r2 = await setCatchall(env, "c1", "example.com", "hub");
  assert.match((r2 as any).error, /already runs the Worker someone-else/);
  assert.deepEqual(zone("example.com").routes.map((x) => x.id), ["theirs"]);
  assert.equal(zone("example.com").dns.length, 0);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
});

await test("changes a day: 20 for a free company (its refusal says paying raises it), 10x for a paid one; removal always goes through", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  forgetPaidAccounts();
  const day = new Date().toISOString().slice(0, 10);
  const used = (c: string, n: number) => db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(day, `catchall:${c}`, n);
  used("c1", CATCHALL_CHANGES_PER_DAY);
  const free = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(free.ok, false);
  assert.match((free as any).error, /That's 20 catch-all changes today/);
  assert.match((free as any).error, /Paying \(a wallet top-up\) raises this limit 10×/);
  // Paid (a wallet top-up): ten times the free limit, never lifted
  db.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 50000000, 'pi:pi_1', 'pi_1', ?)`).run(new Date().toISOString());
  forgetPaidAccounts();
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  db.prepare(`UPDATE daily_cap SET n = ? WHERE kind = 'catchall:c1'`).run(CATCHALL_CHANGES_PER_DAY * 10);
  const paid = await setCatchall(env, "c1", "example.com", "other");
  assert.match((paid as any).error, /That's 200 catch-all changes today/);
  assert.doesNotMatch((paid as any).error, /Paying/);
  assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true, "removal past the limit");
  forgetPaidAccounts();
});

await test("a removal that overlaps a sync: what the sync made after the removal read the row is undone, nothing stays at Cloudflare", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const z = zone("example.com");
  // The removal runs while Cloudflare makes the "*" record (the route was written down already)
  cf.before = async (method, path) => {
    if (method !== "POST" || !path.endsWith("/dns_records")) return false;
    await cleanupCatchall(env, (await getCatchall(d1, "example.com"))!);
    return true;
  };
  const r = await setCatchall(env, "c1", "example.com", "hub");
  assert.equal(r.ok, false);
  assert.match((r as any).error, /removed meanwhile/);
  assert.deepEqual(z.routes, []);
  assert.deepEqual(z.dns, []);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
  // ... or while it makes the route, before anything was written down
  cf.before = async (method, path) => {
    if (method !== "POST" || !path.endsWith("/workers/routes")) return false;
    await cleanupCatchall(env, (await getCatchall(d1, "example.com"))!);
    return true;
  };
  const r2 = await setCatchall(env, "c1", "example.com", "hub");
  assert.match((r2 as any).error, /removed meanwhile/);
  assert.deepEqual(z.routes, []);
  assert.deepEqual(z.dns, []);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
  // A resync of a live one (the cron, a DNS change) overlapping a removal: the same
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  z.dns.push({ id: "api", type: "A", name: "api.example.com", content: "198.51.100.1", proxied: true });
  cf.before = async (method, path, body) => {
    if (method !== "POST" || body?.pattern !== "api.example.com/*") return false;
    assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
    return true;
  };
  await catchallTick(env, Date.now() + 2 * 3_600_000);
  assert.deepEqual(z.routes, [], "the skip route made during the removal is undone");
  assert.deepEqual(z.dns.map((x) => x.id), ["api"]);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
});

await test("removal: the * CNAME we turned proxied goes back to DNS-only only while it is still ours unchanged", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const z = zone("example.com");
  z.dns.push({ id: "star", type: "CNAME", name: "*.example.com", content: "fallback.openpolsia.com", proxied: false });
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  // The founder points it elsewhere meanwhile (still proxied)
  Object.assign(z.dns[0], { content: "other.example.net" });
  assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
  assert.deepEqual(z.dns.map((r) => [r.id, r.content, r.proxied]), [["star", "other.example.net", true]]);
  assert.equal(z.routes.length, 0);
});

await test("the domains tool protects the * record the catch-all uses, not another proxied *.sub record", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const z = zone("example.com");
  z.dns.push({ id: "mine", type: "A", name: "*.example.com", content: "192.0.2.10", proxied: true });
  z.dns.push({ id: "sub", type: "A", name: "*.sub.example.com", content: "192.0.2.11", proxied: true });
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  db.prepare(`UPDATE domain_registration SET zone_id = 'z_example_com' WHERE id = 'dr_1'`).run();
  const row = q(db, `SELECT * FROM domain_registration WHERE domain = 'example.com'`)[0] as RegRow;
  const shown = (await dnsOf(env, row)) as any;
  assert.match(shown.records.find((r: any) => r.id === "mine").neededFor, /catch-all/);
  assert.ok(!shown.records.find((r: any) => r.id === "sub").neededFor);
  // The app in the owner's other company (moved with its catch-all): still protected
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b'`);
  const moved = (await dnsOf(env, row)) as any;
  assert.match(moved.records.find((r: any) => r.id === "mine").neededFor, /catch-all/);
  assert.equal((await removeRecord(env, row, "mine")).ok, false);
});

await test("a DNS-only * CNAME to us is turned proxied, and back on removal; a proxied * of the founder's is used and left", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const z = zone("example.com");
  z.dns.push({ id: "star", type: "CNAME", name: "*.example.com", content: "fallback.openpolsia.com", proxied: false });
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  assert.equal(z.dns.length, 1);
  assert.equal(z.dns[0].proxied, true);
  assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
  assert.deepEqual(z.dns.map((r) => [r.id, r.proxied]), [["star", false]]);
  assert.equal(z.routes.length, 0);
  // Proxied already: used, never touched
  z.dns = [{ id: "mine", type: "A", name: "*.example.com", content: "192.0.2.10", proxied: true }];
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
  assert.deepEqual(z.dns.map((r) => [r.id, r.proxied]), [["mine", true]]);
});

await test("a proxied record of its own keeps its origin (a route without a worker); it follows DNS changes, and goes on removal", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  const z = zone("example.com");
  z.dns.push({ id: "api", type: "A", name: "api.example.com", content: "198.51.100.1", proxied: true });
  z.dns.push({ id: "plain", type: "CNAME", name: "www.example.com", content: "fallback.openpolsia.com", proxied: false });
  z.dns.push({ id: "apex", type: "A", name: "example.com", content: "198.51.100.1", proxied: true });
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  assert.deepEqual(
    z.routes.map((r) => [r.pattern, r.script ?? null]).sort(),
    [["*.example.com/*", EDGE_SCRIPT], ["api.example.com/*", null]]
  );
  // The founder deletes the record through the domains tool: the route follows
  const row = q(db, `SELECT * FROM domain_registration WHERE domain = 'example.com'`)[0] as RegRow;
  db.prepare(`UPDATE domain_registration SET zone_id = 'z_example_com' WHERE id = 'dr_1'`).run();
  const del = await removeRecord(env, { ...row, zone_id: "z_example_com" }, "api");
  assert.equal(del.ok, true);
  assert.deepEqual(z.routes.map((r) => r.pattern), ["*.example.com/*"]);
  // The * record we made is marked needed: the domains tool won't delete it
  const shown = await dnsOf(env, { ...row, zone_id: "z_example_com" });
  const star = (shown as any).records.find((r: any) => r.name === "*.example.com");
  assert.match(star.neededFor, /catch-all/);
  assert.equal((await removeRecord(env, { ...row, zone_id: "z_example_com" }, star.id)).ok, false);
  // Removal: our route and record go; the founder's records stay
  assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
  assert.deepEqual(z.routes, []);
  assert.deepEqual(z.dns.map((r) => r.id).sort(), ["apex", "plain"]);
});

// ---------- Routing ----------

await test("routing: one level below the zone, never www, the zone itself or deeper; stops when the domain goes to another owner", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  await setCatchall(env, "c1", "example.com", "hub");
  assert.deepEqual(await catchallTarget(d1, "alice.example.com"), { companyId: "c1", app: "hub", env: "production" });
  assert.deepEqual(await catchallTarget(d1, "team--blog.example.com"), { companyId: "c1", app: "hub", env: "production" });
  for (const h of ["janwilmake_openpolsia.example.com", "x__at__y.example.com"]) assert.deepEqual(await catchallTarget(d1, h), { companyId: "c1", app: "hub", env: "production" }, h);
  for (const h of ["www.example.com", "example.com", "a.b.example.com", "alice.example.org", "com"]) assert.equal(await catchallTarget(d1, h), null, h);
  // The domain goes to another owner's company: no longer served at once; the cron removes the rest
  db.prepare(`UPDATE domain_registration SET company_id = 'c2', user_id = 'u2' WHERE id = 'dr_1'`).run();
  assert.equal(await catchallTarget(d1, "alice.example.com"), null);
  await catchallTick(env);
  assert.equal(await getCatchall(d1, "example.com"), null);
  assert.equal(zone("example.com").routes.length, 0);
  assert.equal(zone("example.com").dns.length, 0);
});

await test("the zone and the app in two companies of one owner (an app moved with its catch-all, the domain later): served, kept by the cron and its sync; either company handed over: stopped; set again by the zone's company: switched there, nothing changed at Cloudflare", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  await setCatchall(env, "c1", "example.com", "hub");
  const at = () => catchallTarget(d1, "alice.example.com");
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b', app_name = 'moved'`);
  assert.deepEqual(await at(), { companyId: "c1b", app: "moved", env: "production" });
  const routes = structuredClone(zone("example.com").routes);
  const dns = structuredClone(zone("example.com").dns);
  await catchallTick(env, Date.now() + 2 * 3_600_000);
  assert.deepEqual(await at(), { companyId: "c1b", app: "moved", env: "production" });
  // Moved while a sync runs: what it makes stays (the same setting), a removal still undoes it
  zone("example.com").dns.push({ id: "api", type: "A", name: "api.example.com", content: "198.51.100.1", proxied: true });
  cf.before = async (method, path, body) => {
    if (method !== "POST" || body?.pattern !== "api.example.com/*") return false;
    db.exec(`UPDATE domain_catchall SET company_id = 'c1', app_name = 'hub'`);
    return true;
  };
  await catchallTick(env, Date.now() + 4 * 3_600_000);
  assert.ok(zone("example.com").routes.some((r) => r.pattern === "api.example.com/*"), "the skip route of the sync stays");
  assert.match((await getCatchall(d1, "example.com"))!.skip_routes!, /api\.example\.com/);
  zone("example.com").dns = dns;
  await catchallTick(env, Date.now() + 6 * 3_600_000);
  assert.deepEqual(zone("example.com").routes, routes);
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b', app_name = 'moved'`);
  // Only the zone's company sets it; the other one of the owner can't
  assert.match((await setCatchall(env, "c1b", "example.com", "x") as any).error, /connected to another company/);
  const calls = cf.calls.length;
  assert.deepEqual(await setCatchall(env, "c1", "example.com", "hub"), { ok: true, zone: "example.com", app: "hub", live: true });
  assert.deepEqual(await at(), { companyId: "c1", app: "hub", env: "production" });
  assert.ok(!cf.calls.slice(calls).some((c) => c.method !== "GET"), "nothing changed at Cloudflare");
  // A handover of either says it stops; of a third company, nothing
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b'`);
  for (const [id, zones] of [["c1", ["example.com"]], ["c1b", ["example.com"]], ["c2", []]] as const) assert.deepEqual((await transferCarries(d1, id, null)).catchalls, zones, id);
  // Handed over, either of them: nothing served, the cron removes the rest
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b'; UPDATE "company" SET user_id = 'u2' WHERE id = 'c1b'`);
  assert.equal(await at(), null);
  db.exec(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1b'; UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  assert.equal(await at(), null);
  await catchallTick(env);
  assert.equal(await getCatchall(d1, "example.com"), null);
  assert.deepEqual(zone("example.com").routes, []);
});

await test("a grant (owned_zone) in the owner's other company serves too; a company without an owner row, or a deleted one, doesn't", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  db.exec(`UPDATE domain_registration SET state = 'expired' WHERE domain = 'example.com'; INSERT INTO owned_zone (zone, company_id, account, zone_id, source, created_at) VALUES ('example.com', 'c1', 'registrar', 'z_example_com', 'dns-move', '2026-12-01')`);
  assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
  db.exec(`UPDATE domain_catchall SET company_id = 'c1b'`);
  assert.equal((await catchallTarget(d1, "a.example.com"))?.companyId, "c1b");
  db.exec(`UPDATE owned_zone SET company_id = 'nobody'`);
  assert.equal(await catchallTarget(d1, "a.example.com"), null);
});

await test("another account's company can't connect an address in a zone with a catch-all; the same owner's company can try", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  await setCatchall(env, "c1", "example.com", "hub");
  const r = await connectDomain(env, "c2", "evil.example.com", { app: "site", env: "production" });
  assert.equal(r.ok, false);
  assert.match((r as any).error, /another company/);
  const bare = await connectDomain(env, "c2", "example.com", { app: "site", env: "production" });
  assert.equal(bare.ok, false);
  // The owner's other company gets past this check (Cloudflare for SaaS, faked: 404)
  const same = await connectDomain(env, "c1b", "shop.example.com", { app: "site", env: "production" });
  assert.doesNotMatch(String((same as any).error || ""), /another company/);
  // Addresses of a company of another account in the zone keep the catch-all out
  const { db: db2, d1: d2 } = freshDb();
  const now = new Date().toISOString();
  db2.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, created_at, updated_at) VALUES ('old.example.com', 'c2', 'site', 'production', 't', ?, 'cf', 'active', ?, ?)`).run(now, now, now);
  const blocked = await setCatchall(envOf(d2), "c1", "example.com", "hub");
  assert.match((blocked as any).error, /Another company still has addresses on example.com \(old.example.com\)/);
});

await test("the plan rule: every company (no plan for an own domain); an unknown company is refused", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  assert.equal((await setCatchall(env, "c3", "free.dev", "hub")).ok, true);
  const none = await setCatchall(env, "nope", "free.dev", "hub");
  assert.equal(none.ok, false);
  assert.ok(q(db, `SELECT * FROM domain_catchall`).length <= 1);
});

// ---------- Through the real worker ----------

const HUB = `export default {
  async fetch(request) {
    return Response.json({ url: request.url, host: request.headers.get("host"), ip: request.headers.get("cf-connecting-ip"), method: request.method, body: request.method === "GET" ? null : await request.text(), edge: [...request.headers.keys()].filter((k) => k.startsWith("x-firmkit-edge-")) });
  }
};`;

await test("through the real worker: the app sees the original host, URL, visitor IP, method and body; an explicit address wins; removal stops routing", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    for (const [name, code] of [["hub", HUB], ["shop", "export default { fetch() { return new Response('shop app') } }"]]) {
      c.write(`apps/${name}/index.js`, code);
      const out = await c.apps.deploy({ name, goLive: true }, "acme");
      assert.equal(out.error, undefined, String(out.error));
    }
    const env = envOf(d1, {
      LOADER: c.workerEnv.LOADER,
      APP_HOST: c.workerEnv.APP_HOST,
      COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) }
    });
    await deployed(env);
    const ctx: any = { waitUntil() {}, passThroughOnException() {}, exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
    assert.equal((await setCatchall(env, "c1", "example.com", "hub")).ok, true);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, cf_id, status, ssl_status, created_at, updated_at) VALUES ('shop.example.com', 'c1', 'shop', 'production', 't', ?, 'cf1', 'active', 'active', ?, ?)`).run(now, now, now);
    // A pending address (not live yet) also wins over the catch-all
    db.prepare(`INSERT INTO custom_domain (hostname, company_id, app_name, env, token, verified_at, created_at, updated_at) VALUES ('soon.example.com', 'c1', 'shop', 'preview', 't', NULL, ?, ?)`).run(now, now);

    let res = await worker.fetch(await signed("alice.example.com", "/path?x=1", { method: "POST", body: "hello", ip: "198.51.100.23" }), env, ctx);
    assert.equal(res.status, 200);
    const seen = (await res.json()) as any;
    assert.equal(seen.url, "https://alice.example.com/path?x=1");
    assert.equal(seen.host, "alice.example.com");
    assert.equal(seen.ip, "198.51.100.23");
    assert.equal(seen.method, "POST");
    assert.equal(seen.body, "hello");
    assert.deepEqual(seen.edge, []);
    res = await worker.fetch(await signed("shop.example.com"), env, ctx);
    assert.equal(await res.text(), "shop app", "the explicit address wins");
    res = await worker.fetch(await signed("soon.example.com"), env, ctx);
    assert.equal(res.status, 404, "an address assigned but not live: never the catch-all");
    for (const h of ["www.example.com", "a.b.example.com"]) assert.equal((await worker.fetch(await signed(h), env, ctx)).status, 404, h);
    // Unsigned: refused before anything else
    const unsigned = new Request("https://openpolsia.com/", { headers: { [EDGE_HEADERS.host]: "alice.example.com" } });
    assert.equal((await worker.fetch(unsigned, env, ctx)).status, 403);
    // Removed: routing stops (a host not cached by this isolate yet)
    assert.equal((await removeCatchall(env, "c1", "example.com")).ok, true);
    assert.equal((await worker.fetch(await signed("bob.example.com"), env, ctx)).status, 404);
    assert.equal(zone("example.com").routes.length, 0);
    assert.equal(zone("example.com").dns.length, 0);
  } finally {
    c.cleanup();
  }
});

await test("through the real worker: owner_repo hosts with \"_\" reach the catch-all app (githus.com)", async () => {
  resetCf();
  cf.zones.push({ id: "z_githus_com", name: "githus.com", account: "acc_reg", status: "active", dns: [], routes: [] });
  const { db, d1 } = freshDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, app_name, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, zone_id, created_at, updated_at)
     VALUES ('dr_g', 'githus.com', 'c1', 'u1', 'site', 1, 'registered', 0, 1000, 1000, 1100, '{}', ?, NULL, ?, ?)`
  ).run(now, now, now);
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.write("apps/hub/index.js", HUB);
    assert.equal((await c.apps.deploy({ name: "hub", goLive: true }, "acme")).error, undefined);
    const env = envOf(d1, {
      LOADER: c.workerEnv.LOADER,
      APP_HOST: c.workerEnv.APP_HOST,
      COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...hostControlOf(c.apps), ...edgeControlOf(c.apps) }) }
    });
    await deployed(env);
    const ctx: any = { waitUntil() {}, passThroughOnException() {}, exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
    assert.equal((await setCatchall(env, "c1", "githus.com", "hub")).ok, true);
    for (const h of ["janwilmake_openpolsia.githus.com", "x__at__y.githus.com", "janwilmake_ts-json-schema-generator__at__next.githus.com"]) {
      const res = await worker.fetch(await signed(h, "/tree/main?x=1"), env, ctx);
      assert.equal(res.status, 200, h);
      const seen = (await res.json()) as any;
      assert.equal(seen.url, `https://${h}/tree/main?x=1`);
      assert.equal(seen.host, h);
    }
    for (const h of ["bad host.githus.com", "a..githus.com", "-x.githus.com"]) assert.equal((await worker.fetch(await signed(h), env, ctx)).status, 403, h);
    // A name a founder registers stays strict
    const strict = await connectDomain(env, "c1", "a_b.githus.com", { app: "hub", env: "production" });
    assert.equal(strict.ok, false);
    assert.match(String((strict as any).error), /letters, numbers, dots and hyphens/);
  } finally {
    c.cleanup();
  }
});

// ---------- Who may, the tools and the page ----------

await test("owners and admins only: the AI's tools are admin tools; the page's route refuses a member", async () => {
  assert.equal(TOOL_ROLES.assignDomain, "admin");
  assert.equal(TOOL_ROLES.removeDomain, "admin");
  resetCf();
  const { db, d1 } = freshDb();
  const env = envOf(d1);
  await deployed(env);
  db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', ?)`).run(new Date().toISOString());
  const as = (userId: string) => ({ api: { getSession: async () => ({ user: { id: userId, email: "x@example.com" } }) } }) as any;
  const call = (userId: string, method: string, body?: unknown) => {
    const url = new URL("https://openpolsia.com/api/company/c1/catchall/example.com");
    return handleDomainRoutes(new Request(url, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json" } }), env, url, as(userId));
  };
  assert.equal((await call("u2", "POST", { app: "site" }))!.status, 404);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
  db.prepare(`UPDATE company_member SET role = 'admin' WHERE user_id = 'u2'`).run();
  const res = await call("u2", "POST", { app: "site" });
  assert.equal(res!.status, 200);
  assert.deepEqual(await res!.json(), { zone: "example.com", app: "site", live: true });
  assert.equal((await call("u2", "DELETE"))!.status, 200);
  assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
});

await test("assignDomain *.example.com sets it (live version only), removeDomain *.example.com stops it; domainSteps shows it", async () => {
  resetCf();
  const { db, d1 } = freshDb();
  const c = fakeCompany({ companyId: "c1" });
  try {
    c.write("apps/hub/index.html", "hub");
    assert.equal((await c.apps.deploy({ name: "hub", goLive: true }, "acme")).error, undefined);
    const env = envOf(d1);
    await deployed(env);
    const ctx: any = { db: d1, env, companyId: "c1", companySlug: "acme", sql: c.sql, apps: c.apps, mcp: { origin: "https://openpolsia.com" } };
    const assign = companyInfoTools(ctx).assignDomain as any;
    assert.match(assign.description, /\*\.example\.com/);
    assert.match(assign.description, /one level deep only/);
    assert.match((await assign.execute({ app: "nope", hostname: "*.example.com", env: "production", replace: false })).error, /no app called nope/);
    assert.match((await assign.execute({ app: "hub", hostname: "*.example.com", env: "preview", replace: false })).error, /live version only/);
    const out = await assign.execute({ app: "hub", hostname: "*.example.com", env: "production", replace: false });
    assert.equal(out.ok, true);
    assert.equal(out.catchAll, "*.example.com");
    assert.equal(out.live, true);
    const dash = mcpDashboardTools(ctx) as any;
    const steps = await dash.domainSteps.execute({ domain: "example.com", share: false });
    assert.equal(steps.catchAll.app, "hub");
    assert.match(steps.catchAll.status, /^live/);
    const removed = await dash.removeDomain.execute({ hostname: "*.example.com" });
    assert.equal(removed.removed, "*.example.com");
    assert.equal(removed.what, "catch-all");
    assert.equal(q(db, `SELECT * FROM domain_catchall`).length, 0);
    assert.match((await dash.removeDomain.execute({ hostname: "*.example.com" })).error, /isn't set up on example\.com for this company/);
  } finally {
    c.cleanup();
  }
});

await test("the domain page: a compact row per domain bought here, with one button; text escaped", async () => {
  const html = domainPageHTML({
    company: { id: "c1", name: "Acme" },
    app: "hub",
    eligible: true,
    inactive: false,
    cloudflare: false,
    production: null,
    preview: null,
    showPreview: false,
    catchall: [
      { zone: "example.com", app: "hub", live: true },
      { zone: "example.org", app: "shop", live: false, problem: "<b>no</b>" },
      { zone: "example.net", app: null, live: false }
    ]
  });
  assert.match(html, /All subdomains/);
  assert.match(html, /\*\.example\.com<\/span><span class="dp-muted">→ this app/);
  assert.match(html, /data-ca="remove" data-zone="example.com"/);
  assert.match(html, /data-ca="set" data-zone="example.org">Send here instead/);
  assert.match(html, /data-ca="set" data-zone="example.net">Send here</);
  assert.ok(!html.includes("<b>no</b>"));
  const none = domainPageHTML({ company: { id: "c1", name: "Acme" }, app: "hub", eligible: true, inactive: false, cloudflare: false, production: null, preview: null, showPreview: false });
  assert.doesNotMatch(none, /All subdomains/);
});

await test("the edge worker's deploy: the module, the platform's address and the secret as a secret binding, no workers.dev; the admin route", async () => {
  resetCf();
  const { d1 } = freshDb();
  const env = envOf(d1);
  const r = await deployEdge(env, "registrar");
  assert.equal(r.ok, true);
  assert.ok(!JSON.stringify(r).includes(SECRET), "the secret isn't answered");
  const s = cf.scripts.get("acc_reg/" + EDGE_SCRIPT)!;
  assert.equal(s.source, EDGE_WORKER_SOURCE);
  assert.equal(s.metadata.main_module, "edge.js");
  assert.deepEqual(s.metadata.bindings, [
    { type: "plain_text", name: "PLATFORM_ORIGIN", text: "https://openpolsia.com" },
    { type: "secret_text", name: "EDGE_FORWARD_SECRET", text: SECRET }
  ]);
  assert.ok(cf.calls.some((c) => c.path.endsWith("/subdomain") && c.body?.enabled === false));
  assert.match(((await deployEdge({ ...env, EDGE_FORWARD_SECRET: "short" }, "registrar")) as any).error, /EDGE_FORWARD_SECRET/);
  assert.match(((await deployEdge({ ...env, CF_EDGE_PLATFORM_TOKEN: undefined }, "platform")) as any).error, /CF_EDGE_PLATFORM_ACCOUNT_ID and CF_EDGE_PLATFORM_TOKEN/);
  const url = new URL("https://openpolsia.com/admin/api/domains/edge-deploy");
  const res = await handleCatchallAdmin(new Request(url, { method: "POST", body: JSON.stringify({ account: "platform" }) }), env, url);
  assert.equal(res!.status, 200);
  assert.ok(cf.scripts.has("acc_plat/" + EDGE_SCRIPT));
  const bad = await handleCatchallAdmin(new Request(url, { method: "POST", body: JSON.stringify({ account: "other" }) }), env, url);
  assert.equal(bad!.status, 400);
  const list = new URL("https://openpolsia.com/admin/api/domains/catchalls");
  assert.equal((await handleCatchallAdmin(new Request(list), env, list))!.status, 200);
});

globalThis.fetch = realFetch;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
