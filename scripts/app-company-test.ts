// Tests for env.COMPANY (src/capabilities/hosting/app-company.ts, the
// binding; app-company-run.ts, its work in the company DO): an app with
// "auth": true gets it, others (and an older {"google": ...} version) don't,
// a var or secret COMPANY is refused at deploy; who acts is only the
// platform's pass (app-auth.ts COMPANY_PASS), never anything the app's
// AUTH_SECRET seals: an owner, an admin and a member get in, a signed-in
// stranger, an AUTH_SECRET-sealed session, a forged pass, another app's,
// environment's or company's, an expired one don't; the helper's rules for
// another site (a WebSocket, a form POST); a removal counts on the next
// call, and raising the epochs (someone left) ends every pass; an app made
// again under a deleted one's name has new keys; writes only from the app's
// own pages or callApp's pass (for its method); the reads; the writes with
// the MCP's rules (trash, outside-text mark, log note "<email> via the app
// `admin`", the activity row, also for a refused write); file links bound
// to the person; the burst limit; the request itself refused as the
// argument. Worker apps really run (scripts/app-fakes.ts).
// Run: node scripts/check.mjs app-company
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { fakeCompany } from "./app-fakes";
import { APP_AUTH_API_HOST, COMPANY_PASS, appSessionSecret, sealForApp } from "../src/capabilities/hosting/app-auth";
import { AppCompany } from "../src/capabilities/hosting/app-company";
import { APP_COMPANY_LIMITS, APP_COMPANY_MAIL, credsOf, runAppCompany, resetAppCompanyBurst, signCompanyPass } from "../src/capabilities/hosting/app-company-run";
import { PASSES_LATER, teamShrank } from "../src/platform/team-shrank";
import { CompanyTrash } from "../src/platform/trash";
import { deleteForGood } from "./app-fakes";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { handleMcpFileLink, makeFileLink, FILE_LINK_PATH } from "../src/mcp/mcp-files";
import type { McpDeps } from "../src/mcp/mcp-tools";
import { readFileSync } from "node:fs";
import { fileObjects } from "./file-index-fakes";
import { noteFiles } from "../src/capabilities/email/mail-files";
import { APP_COMPANY_TOOL } from "../src/capabilities/hosting/app-company-run";
import { toolRole } from "../src/platform/tool-roles";
import { forgetSwitch } from "../src/platform/subprocessors";
import RECIPE from "../skills/start-my-business/customer-login.md";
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
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 8).join("\n  "));
  }
}

const OWNER = "fay@acme.example";
const ADMIN = "ada@acme.example";
const MEMBER = "mia@acme.example";
const STRANGER = "stan@else.example";
const OTHER_OWNER = "olga@other.example";

// The platform's D1: two companies, their people, the activity and the daily caps
const main = new DatabaseSync(":memory:");
main.exec(`CREATE TABLE "user" (id TEXT PRIMARY KEY, email TEXT, name TEXT, emailVerified INTEGER);
  CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, slug TEXT, description TEXT, brand TEXT, pass_epoch INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z',
    context_line TEXT, context_stage TEXT, context_kpis TEXT, context_updated_at TEXT, context_source TEXT, momentum_week TEXT, momentum_team INTEGER, momentum_engine INTEGER);
  CREATE TABLE company_member (company_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT '2026-02-01T00:00:00Z', PRIMARY KEY (company_id, user_id));
  CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));
  CREATE TABLE custom_domain (hostname TEXT PRIMARY KEY, company_id TEXT, app_name TEXT, env TEXT, added_by TEXT, created_at TEXT);
  CREATE TABLE company_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, company_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT, actor_label TEXT, via TEXT, action TEXT NOT NULL, detail TEXT, ok INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE mcp_grant (id TEXT PRIMARY KEY, user_id TEXT, revoked_at TEXT);
  INSERT INTO company (id, user_id, name, slug, description, context_line) VALUES ('c1', 'u1', 'Acme', 'acme', 'Acme makes anvils.', 'Anvils for coyotes'), ('c2', 'u9', 'Other', 'other', NULL, NULL);
  INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u2', 'admin'), ('c1', 'u3', 'member');`);
main.exec(readFileSync("migrations/0022_files.sql", "utf8"));
main.exec(readFileSync("migrations/0120_file_total.sql", "utf8"));
setPaid(main, "u1");
main.prepare(`INSERT INTO "user" VALUES ('u1', ?, 'Fay', 1), ('u2', ?, 'Ada', 1), ('u3', ?, 'Mia', 1), ('u4', ?, 'Stan', 1), ('u9', ?, 'Olga', 1)`).run(OWNER, ADMIN, MEMBER, STRANGER, OTHER_OWNER);
function d1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => (db.prepare(sql).run(...args), { meta: {} })
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (s: any[]) => Promise.all(s.map((x) => x.run())) } as unknown as D1Database;
}
const DB = d1(main);

// The app's only way out here: the platform's sign-in API (handleAuth's team check for callApp)
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  if (new URL(req.url).hostname === APP_AUTH_API_HOST) return Response.json({ team: null });
  throw new Error("no internet in tests: " + req.url);
}) as typeof fetch;

// The app: env.COMPANY as the request signs in; ?op= one call with the args (body, or ?args= for a GET)
const ADMIN_APP = `import { handleAuth } from "./__openpolsia.js";
export default {
  async fetch(request, env) {
    const a = await handleAuth(request, env, { name: "Admin" });
    if (a) return a;
    const url = new URL(request.url);
    if (url.pathname === "/has") return Response.json({ company: typeof env.COMPANY });
    if (url.pathname === "/whole") { try { await env.COMPANY.as(request); return Response.json({}); } catch (e) { return Response.json({ thrown: String(e.message) }); } }
    if (url.pathname === "/nomethod") { try { await env.COMPANY.as(request.headers); return Response.json({}); } catch (e) { return Response.json({ thrown: String(e.message) }); } }
    const co = await env.COMPANY.as(request.headers, request.method);
    if (!co) return Response.json({ co: null }, { status: 401 });
    const args = request.method === "POST" ? (await request.json()).args || [] : JSON.parse(url.searchParams.get("args") || "[]");
    try {
      return Response.json({ data: await co[url.searchParams.get("op")](...args) });
    } catch (e) {
      return Response.json({ error: String(e.message) }, { status: 400 });
    }
  }
};
`;

/** Reads of the company's pass epoch in D1 (all companies here) */
const epochReads = { n: 0 };
/** A company with the admin app (and a plain one); env.COMPANY runs runAppCompany on its own DO state. */
async function company(companyId: string, slug: string, name: string) {
  const c = fakeCompany({ paid: true, companyId });
  c.sql.exec(DOC_REV_SQL);
  c.sql.exec("CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)");
  const deps: McpDeps & { apps: typeof c.apps } = { sql: c.sql, db: DB, env: { ...c.workerEnv, DB }, apps: c.apps, companyId, companySlug: slug, companyName: name, paid: true, onDataChange: () => {}, transact: (fn: any) => fn() };
  const door = {
    appCompanyCall: (app: string, env: any, creds: any, op: string, args: unknown[]) => runAppCompany(deps, { app, env, creds: structuredClone(creds), op, args }),
    appEdgeReport: async () => ({})
  };
  const ns = { idFromName: (n: string) => n, get: () => door };
  // The company's pass epoch is D1's (migration 0155): those reads go to the test's D1
  const stubPrepare = c.workerEnv.DB.prepare;
  c.workerEnv.DB = { ...c.workerEnv.DB, prepare: (q: string) => (/pass_epoch/.test(q) ? (epochReads.n++, DB.prepare(q)) : stubPrepare(q)) };
  c.hosts.exports.AppCompany = (o: { props: any }) => Object.assign(Object.create(AppCompany.prototype), { env: { COMPANY_DO: ns }, ctx: { props: o.props, waitUntil() {} } });
  c.write("apps/admin/index.js", ADMIN_APP);
  c.write("apps/admin/openpolsia.json", `{"auth": true}`);
  c.write("apps/plain/index.js", `export default { fetch: (r, env) => Response.json({ company: typeof env.COMPANY }) };`);
  c.write("FIRM.md", "# Acme\nWe make anvils.");
  c.write("plans/q1.md", "Ship the anvil.");
  for (const app of ["admin", "plain"]) {
    const out: any = await c.apps.deploy({ name: app, goLive: true }, slug);
    assert.equal(out.error, undefined, String(out.error));
  }
  return { ...c, deps, ns };
}
const c = await company("c1", "acme", "Acme");
const other = await company("c2", "other", "Other");
const SECRET = c.workerEnv.BETTER_AUTH_SECRET as string;

type Co = typeof c;
/** The platform's pass for this person (what /verify or a mailed link's /consume gives) */
async function passFor(email: string, o: { co?: Co; app?: string; env?: "preview" | "production"; key?: string; kind?: "s" | "a"; method?: string; now?: number } = {}) {
  const t = (await (o.co ?? c).apps.passTarget(o.app ?? "admin", o.env ?? "production"))!;
  assert.ok(t, "a pass target");
  return signCompanyPass(o.key ?? SECRET, t, email, { kind: o.kind ?? "s", method: o.method, now: o.now });
}
const URL0 = "https://admin--acme.openpolsia.app";
/** A request to the admin app as a browser sends it: same-origin by default, the pass in its cookie */
async function ask(
  op: string,
  args: unknown[],
  o: { pass?: string | null; email?: string; method?: string; site?: string | null; origin?: string; host?: string; upgrade?: string; agentPass?: string; co?: Co; app?: string; env?: "preview" | "production"; extraCookie?: string } = {}
) {
  const co = o.co ?? c;
  const method = o.method ?? "POST";
  const headers = new Headers({ "content-type": "application/json" });
  const pass = o.pass !== undefined ? o.pass : await passFor(o.email ?? OWNER, { co, env: o.env });
  const cookies = [pass ? `${COMPANY_PASS.cookie}=${pass}` : "", o.extraCookie || ""].filter(Boolean);
  if (cookies.length) headers.set("cookie", cookies.join("; "));
  if (o.site !== null) headers.set("sec-fetch-site", o.site ?? "same-origin");
  if (o.origin) headers.set("origin", o.origin);
  if (o.host) headers.set("host", o.host);
  if (o.upgrade) headers.set("upgrade", o.upgrade);
  if (o.agentPass) headers.set(COMPANY_PASS.header, o.agentPass);
  const get = method === "GET" || method === "HEAD";
  const url = `${URL0}/x?op=${op}${get ? `&args=${encodeURIComponent(JSON.stringify(args))}` : ""}`;
  const res = (await co.apps.serve(o.app ?? "admin", o.env ?? "production", new Request(url, { method, headers, ...(get ? {} : { body: JSON.stringify({ args }) }) }))).response as Response;
  return { status: res.status, ...((await res.json()) as any) };
}
const audit = () => (main.prepare("SELECT actor_kind, actor_id, actor_label, via, action, detail, ok FROM company_audit ORDER BY id").all() as any[]).map((r) => ({ ...r }));
const notes = () => (c.sql.exec("SELECT content FROM chat_message ORDER BY created_at").toArray() as any[]).map((r) => String(r.content));
const credsFor = async (email: string, o: { method?: string; site?: string } = {}) => credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${await passFor(email)}`, "sec-fetch-site": o.site ?? "same-origin" }), o.method ?? "GET");

// ---------- The binding ----------

await test('"auth": true gives env.COMPANY; an app without it, or an older {"google": ...} version, has none; a var or secret named COMPANY is refused with "auth"', async () => {
  assert.deepEqual(await ((await c.apps.serve("admin", "production", new Request(URL0 + "/has"))).response as Response).json(), { company: "object" });
  assert.deepEqual(await ((await c.apps.serve("plain", "production", new Request(URL0 + "/"))).response as Response).json(), { company: "undefined" });
  c.write("apps/bad/index.js", `export default { fetch: () => new Response("x") };`);
  c.write("apps/bad/openpolsia.json", `{"auth": true, "secrets": ["COMPANY"]}`);
  assert.match(String(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error), /sets AUTH_SECRET, AUTH_URL, RESEND_KEY, COMPANY itself/);
  c.write("apps/bad/openpolsia.json", `{"auth": true, "vars": {"COMPANY": "x"}}`);
  assert.match(String(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error), /env\.COMPANY .* is a name OpenPolsia sets itself/);
  // Without "auth" COMPANY is the app's own name
  c.write("apps/bad/openpolsia.json", `{"secrets": [], "vars": {"COMPANY": "Acme"}}`);
  assert.equal(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error, undefined);
  // An older version's {"google": true}: sign-in as deployed, no env.COMPANY and no pass
  c.write("apps/old/index.js", `export default { fetch: (r, env) => Response.json({ company: typeof env.COMPANY }) };`);
  c.write("apps/old/openpolsia.json", `{"auth": true}`);
  assert.equal(((await c.apps.deploy({ name: "old", goLive: true }, "acme")) as any).error, undefined);
  c.sql.exec(`UPDATE app_file SET content = '{"auth": {"google": true}}' WHERE path = 'openpolsia.json' AND version_id IN (SELECT preview_version FROM app WHERE name = 'old' UNION SELECT production_version FROM app WHERE name = 'old')`);
  c.apps.recordsChanged();
  assert.equal(await c.apps.passTarget("old", "production"), null);
  await deleteForGood(c, "old");
  await deleteForGood(c, "bad");
});

await test("as() takes the headers and the method: a whole Request, or no method, is refused", async () => {
  const res = (await c.apps.serve("admin", "production", new Request(URL0 + "/whole"))).response as Response;
  assert.match((await res.json()).thrown, /takes \(request\.headers, request\.method\), not the request/);
  const res2 = (await c.apps.serve("admin", "production", new Request(URL0 + "/nomethod"))).response as Response;
  assert.match((await res2.json()).thrown, /the request's method too/);
  const cr = credsOf({ Cookie: `a=1; ${COMPANY_PASS.cookie}=v.s`, "Sec-Fetch-Site": "same-origin", Origin: "https://x", Host: "x", Upgrade: "websocket", "Sec-Fetch-Mode": "websocket" }, "get");
  assert.deepEqual(cr, { pass: "v.s", agentPass: null, method: "GET", upgrade: "websocket", origin: "https://x", host: "x", site: "same-origin", mode: "websocket" });
});

await test("the skill's example (customer-login.md) runs as written: me, the files, FIRM.md, the apps; signed out: to the login", async () => {
  const snippet = [...RECIPE.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes("env.COMPANY.as"))!;
  assert.ok(snippet, "the example is in the skill");
  c.write("apps/doc/index.js", `import { handleAuth } from "./__openpolsia.js";\nexport default { async fetch(request, env) { const a = await handleAuth(request, env, { name: "Admin" }); if (a) return a; const url = new URL(request.url);\n${snippet}\n} };`);
  c.write("apps/doc/openpolsia.json", `{"auth": true}`);
  const out: any = await c.apps.deploy({ name: "doc", goLive: true }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  const res = (await c.apps.serve("doc", "production", new Request(URL0 + "/", { headers: { cookie: `${COMPANY_PASS.cookie}=${await passFor(MEMBER, { app: "doc" })}` } }))).response as Response;
  const j = (await res.json()) as any;
  assert.deepEqual(j.me, { email: MEMBER, name: "Mia", role: "member" });
  assert.ok(j.files.includes("FIRM.md"));
  assert.equal(j.firm, "# Acme\nWe make anvils.");
  assert.ok(j.apps.some((a: any) => a.name === "admin" && a.state === "live"));
  const away = (await c.apps.serve("doc", "production", new Request(URL0 + "/"))).response as Response;
  assert.equal(away.status, 302);
  await deleteForGood(c, "doc");
});

// ---------- Who acts ----------

await test("role scoping: the owner, an admin and a member get in with their own role; a signed-in stranger and nobody get null", async () => {
  for (const [email, role] of [[OWNER, "owner"], [ADMIN, "admin"], [MEMBER, "member"]]) {
    const out = await ask("me", [], { email });
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.deepEqual(out.data, { email, name: email === OWNER ? "Fay" : email === ADMIN ? "Ada" : "Mia", role });
  }
  assert.deepEqual(await ask("me", [], { email: STRANGER }), { status: 401, co: null });
  assert.deepEqual(await ask("me", [], { pass: null }), { status: 401, co: null });
  assert.deepEqual((await ask("members", [], { email: MEMBER })).data, (await ask("members", [], { email: OWNER })).data);
});

await test("AUTH_SECRET is not enough: a session the app seals (even src platform), a pass under the app's key, a forged or expired one, another app's, environment's or company's: null", async () => {
  const appKey = await appSessionSecret(SECRET, "c1", "admin", "production", 0, (await c.apps.passTarget("admin", "production"))!.salt);
  const sealed = await sealForApp(appKey, "session", { user: { id: "g_x", email: OWNER, name: null }, exp: Date.now() + 3600_000, src: "platform" });
  assert.equal((await ask("me", [], { pass: null, extraCookie: `__Host-op_session=${sealed}` })).status, 401, "the helper's session cookie opens nothing");
  assert.equal((await ask("me", [], { pass: await sealForApp(appKey, "company-pass", { e: OWNER, k: "s", exp: Date.now() + 60_000 }) })).status, 401, "sealed with AUTH_SECRET");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { key: appKey }) })).status, 401, "signed with AUTH_SECRET as the platform key");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { key: "guessed" }) })).status, 401, "forged");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { app: "plain" }).catch(() => "x.y") })).status, 401, "another app's");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { env: "preview" }) })).status, 401, "the preview's on production");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { env: "preview" }), env: "preview" })).status, 200, "the preview's on the preview");
  assert.equal((await ask("me", [], { pass: await passFor(OTHER_OWNER, { co: other }) })).status, 401, "another company's");
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { now: Date.now() - COMPANY_PASS.sessionMs - 1000 }) })).status, 401, "expired");
  // A pass that claims to live long (as if made with a longer time): refused
  const t = (await c.apps.passTarget("admin", "production"))!;
  const long = await signCompanyPass(SECRET, t, OWNER, { kind: "s", now: Date.now() + 7 * 86400_000 });
  assert.equal((await ask("me", [], { pass: long })).status, 401, "longer than its kind's time");
  // callApp's pass as a cookie: not a sign-in's
  assert.equal((await ask("me", [], { pass: await passFor(OWNER, { kind: "a", method: "POST" }) })).status, 401);
});

await test("another site: a WebSocket from another origin, a cross-site or same-site form POST: null; the app's own origin (Sec-Fetch-Site, or Origin and Host) gets in", async () => {
  const ws = { method: "GET", upgrade: "websocket" };
  assert.equal((await ask("me", [], { ...ws, site: "same-site", origin: "https://evil--other.openpolsia.app" })).status, 401, "another app's page opens a WebSocket");
  assert.equal((await ask("me", [], { ...ws, site: null, origin: "https://evil--other.openpolsia.app", host: "admin--acme.openpolsia.app" })).status, 401);
  assert.equal((await ask("listFiles", [""], { ...ws, site: "same-origin" })).status, 200, "its own page's WebSocket");
  for (const site of ["cross-site", "same-site", "none"]) assert.deepEqual(await ask("listFiles", [""], { site }), { status: 401, co: null }, `a ${site} POST`);
  assert.equal((await ask("me", [], { site: null })).status, 401, "a POST that says nothing of where it is from");
  assert.equal((await ask("me", [], { site: null, origin: URL0, host: "admin--acme.openpolsia.app" })).status, 200, "Origin is its own");
  // Reads by a GET from a link elsewhere: as getUser
  assert.equal((await ask("readFile", ["FIRM.md"], { method: "GET", site: "cross-site" })).status, 200);
  // ...but no write by a GET from elsewhere
  const w = await ask("writeFile", ["plans/x.md", "x"], { method: "GET", site: "same-site" });
  assert.match(w.error, /only from this app's own pages/);
});

await test("a company that holds customer data: nothing of it for someone signed in to an app, also with a pass from before the switch; callApp's pass goes on; back when it is off", async () => {
  main.exec(`ALTER TABLE company ADD COLUMN customer_data_at TEXT`);
  const pass = await passFor(OWNER);
  assert.equal((await ask("me", [], { pass })).status, 200);
  const flip = (at: string | null) => (main.prepare(`UPDATE company SET customer_data_at = ?`).run(at), forgetSwitch());
  try {
    flip(new Date().toISOString());
    for (const op of ["me", "listFiles", "members"]) assert.equal((await ask(op, [], { pass })).status, 401, op);
    const creds = await credsFor(OWNER);
    const out = (await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "listFiles", args: [] })) as any;
    assert.equal(out.status, 403);
    assert.match(out.error, /only uses providers with a data processing agreement/);
    const mail = (await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "mail", args: [] })) as any;
    assert.equal(mail.status, 403);
    const agentPass = await passFor(OWNER, { kind: "a", method: "POST" });
    assert.equal((await ask("listFiles", [], { pass: null, agentPass })).status, 200, "the founder's AI");
    // The switch unread: not decided on a guess
    forgetSwitch();
    const down = { ...c.deps, db: { prepare: (q: string) => (/customer_data_at/.test(q) ? { bind: () => ({ first: async () => { throw new Error("D1 is down"); } }) } : DB.prepare(q)) } as any };
    assert.equal(((await runAppCompany(down, { app: "admin", env: "production", creds, op: "listFiles", args: [] })) as any).status, 503);
  } finally {
    flip(null);
  }
  assert.equal((await ask("me", [], { pass })).status, 200);
});

await test("a removal counts on the next call; someone leaving (teamShrank) raises the company's pass epoch: every pass ends, customers stay signed in", async () => {
  main.exec(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u4', 'member')`);
  const creds = await credsFor(STRANGER);
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "listFiles", args: [""] })) as any).ok, true);
  main.exec(`DELETE FROM company_member WHERE user_id = 'u4'`);
  assert.deepEqual(await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "listFiles", args: [""] }), { error: `${STRANGER} isn't in this company's team.`, status: 403 });
  // The owner's pass, kept by someone: ends when the team shrinks
  const kept = await passFor(OWNER);
  assert.equal((await ask("me", [], { pass: kept })).status, 200);
  const before = (await c.apps.passTarget("admin", "production"))!;
  const authBefore = await appSessionSecret(SECRET, "c1", "admin", "production", before.epoch, before.salt);
  assert.equal(await teamShrank({ DB } as any, "c1"), true);
  // Kept in the company's object for up to 20 s: then it counts
  assert.equal((await ask("me", [], { pass: kept })).status, 200, "within the 20 s the object keeps the epoch");
  c.apps.forgetPassEpoch();
  const after = (await c.apps.passTarget("admin", "production"))!;
  assert.equal(after.pe, before.pe + 1);
  assert.equal(after.epoch, before.epoch, "the app's session epoch stays: customers stay signed in");
  assert.equal(await appSessionSecret(SECRET, "c1", "admin", "production", after.epoch, after.salt), authBefore, "AUTH_SECRET unchanged");
  assert.equal((await ask("me", [], { pass: kept })).status, 401, "the kept pass is over");
  assert.equal((await ask("me", [], {})).status, 200, "a new sign-in works");
  // Another company's passes are untouched
  assert.equal((await ask("me", [], { co: other, email: OTHER_OWNER })).status, 200);
});

await test("a fake or forged pass costs no D1 read: the signature, time and origin are checked first, then the limit, then the pass epoch (kept 20 s)", async () => {
  resetAppCompanyBurst();
  c.apps.forgetPassEpoch();
  const forged = await passFor(OWNER, { key: "guessed" });
  const real = await passFor(OWNER);
  const creds = await credsFor(OWNER);
  c.apps.forgetPassEpoch();
  const before = epochReads.n;
  for (const pass of ["x".repeat(40), "eyJlIjoiYUBiLmMifQ.c2lnbmF0dXJlLWZha2UtZmFrZS1mYWtlLWZha2UtZmFrZQ", forged]) {
    assert.equal((await runAppCompany(c.deps, { app: "admin", env: "production", creds: credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${pass}` }), "GET"), op: "me", args: [] }) as any).status, 401);
  }
  // A real pass from another site's POST: refused before D1 too
  assert.equal((await runAppCompany(c.deps, { app: "admin", env: "production", creds: credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${real}`, "sec-fetch-site": "cross-site" }), "POST"), op: "me", args: [] }) as any).status, 401);
  assert.equal(epochReads.n, before, "no read of the pass epoch for any of them");
  // A good one reads it once, then it is kept
  for (let i = 0; i < 3; i++) assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] })) as any).ok, true);
  assert.equal(epochReads.n, before + 1, "read once, kept");
  // Over the minute's limit: refused before D1
  c.apps.forgetPassEpoch();
  resetAppCompanyBurst();
  for (let i = 0; i < APP_COMPANY_LIMITS.perMinute; i++) await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] });
  const at = epochReads.n;
  c.apps.forgetPassEpoch();
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] })) as any).status, 429);
  assert.equal(epochReads.n, at, "the 429 read nothing");
  resetAppCompanyBurst();
});

await test("a pass from before a team change (another pass epoch, signature good) is over; D1 that can't say: 503, no guess", async () => {
  c.apps.forgetPassEpoch();
  const t = (await c.apps.passTarget("admin", "production"))!;
  const stale = await signCompanyPass(SECRET, { ...t, pe: t.pe - 1 }, OWNER, { kind: "s" });
  assert.equal((await ask("me", [], { pass: stale })).status, 401);
  const creds = await credsFor(OWNER);
  c.apps.forgetPassEpoch();
  const orig = DB.prepare;
  (DB as any).prepare = (q: string) => (/pass_epoch/.test(q) ? { bind: () => ({ first: async () => { throw new Error("D1 is down"); } }) } : orig(q));
  try {
    const out: any = await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] });
    assert.equal(out.status, 503);
  } finally {
    (DB as any).prepare = orig;
    c.apps.forgetPassEpoch();
  }
});

await test("teamShrank tries three times; when D1 still refuses it says so (the passes end within 12 hours); before the migration there is nothing to raise", async () => {
  let n = 0;
  const failing = { prepare: () => ({ bind: () => ({ run: async () => { n++; throw new Error("D1 is down"); } }) }) };
  assert.equal(await teamShrank({ DB: failing } as any, "c1", async () => {}), false);
  assert.equal(n, 3);
  assert.match(PASSES_LATER, /within 12 hours/);
  const old = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error("D1_ERROR: no such column: pass_epoch"); } }) }) };
  assert.equal(await teamShrank({ DB: old } as any, "c1", async () => {}), true);
});

await test("a trashed app restored gets the company's pass epoch of now: a pass from before a team change stays over", async () => {
  c.write("apps/back/index.js", ADMIN_APP);
  c.write("apps/back/openpolsia.json", `{"auth": true}`);
  assert.equal(((await c.apps.deploy({ name: "back", goLive: true }, "acme")) as any).error, undefined);
  const old = await passFor(OWNER, { app: "back" });
  assert.equal((await ask("me", [], { pass: old, app: "back" })).status, 200);
  const del: any = await c.apps.deleteApp("back", "acme");
  assert.equal(del.error, undefined, String(del.error));
  await teamShrank({ DB } as any, "c1");
  c.apps.forgetPassEpoch();
  const restored: any = await new CompanyTrash(c.sql, { app: c.apps.trashHandler(() => "acme") }).restore(String(del.trashId));
  assert.ok(!restored?.error, JSON.stringify(restored));
  assert.equal((await ask("me", [], { pass: old, app: "back" })).status, 401, "the old pass");
  assert.equal((await ask("me", [], { app: "back", pass: await passFor(OWNER, { app: "back" }) })).status, 200, "a new one");
  await deleteForGood(c, "back");
});

await test("an app deleted and made again under its name has new keys: an old pass and AUTH_SECRET reach nothing", async () => {
  c.write("apps/tmp/index.js", ADMIN_APP);
  c.write("apps/tmp/openpolsia.json", `{"auth": true}`);
  assert.equal(((await c.apps.deploy({ name: "tmp", goLive: true }, "acme")) as any).error, undefined);
  const first = (await c.apps.passTarget("tmp", "production"))!;
  assert.ok(first.salt, "a new app has its own salt");
  const old = await passFor(OWNER, { app: "tmp" });
  assert.equal((await ask("me", [], { pass: old, app: "tmp" })).status, 200);
  await deleteForGood(c, "tmp");
  c.write("apps/tmp/index.js", ADMIN_APP);
  c.write("apps/tmp/openpolsia.json", `{"auth": true}`);
  assert.equal(((await c.apps.deploy({ name: "tmp", goLive: true }, "acme")) as any).error, undefined);
  const again = (await c.apps.passTarget("tmp", "production"))!;
  assert.equal(again.epoch, 0);
  assert.notEqual(again.salt, first.salt);
  assert.equal((await ask("me", [], { pass: old, app: "tmp" })).status, 401, "the old app's pass");
  assert.notEqual(await appSessionSecret(SECRET, "c1", "tmp", "production", 0, first.salt), await appSessionSecret(SECRET, "c1", "tmp", "production", 0, again.salt));
  await deleteForGood(c, "tmp");
});

await test("own company only: another company's pass, and its owner's own sign-in here, are refused; each company sees its own files", async () => {
  assert.equal((await ask("me", [], { co: other, pass: await passFor(OWNER) })).status, 401);
  assert.equal((await ask("me", [], { email: OTHER_OWNER })).status, 401);
  other.write("secret-plan.md", "Other's plan");
  const mine = await ask("listFiles", [""], { email: OWNER });
  assert.ok(!mine.data.documents.some((d: any) => d.path === "secret-plan.md"));
  assert.ok((await ask("listFiles", [""], { co: other, email: OTHER_OWNER })).data.documents.some((d: any) => d.path === "secret-plan.md"));
});

await test("an app environment without sign-in: refused (409); an unknown call: 404", async () => {
  const creds = await credsFor(OWNER);
  const out: any = await runAppCompany(c.deps, { app: "plain", env: "production", creds, op: "me", args: [] });
  assert.equal(out.status, 409);
  assert.match(out.error, /has no "auth": true/);
  assert.deepEqual(await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "deployApp", args: [] }), { error: "env.COMPANY has no deployApp.", status: 404 });
});

await test(`a burst limit per person: ${APP_COMPANY_LIMITS.perMinute} calls a minute, then a clear 429`, async () => {
  resetAppCompanyBurst();
  const creds = await credsFor(ADMIN);
  for (let i = 0; i < APP_COMPANY_LIMITS.perMinute; i++) assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] })) as any).ok, true, String(i));
  assert.deepEqual(await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "me", args: [] }), { error: `env.COMPANY: at most ${APP_COMPANY_LIMITS.perMinute} calls a minute per person. Try again in a minute.`, status: 429 });
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds: await credsFor(MEMBER), op: "me", args: [] })) as any).ok, true, "another person: their own minute");
  resetAppCompanyBurst();
});

// ---------- Reads ----------

await test("reads: overview, files, a document's plain text (FIRM.md), apps, members, domains, usage", async () => {
  const o = (await ask("overview", [])).data;
  assert.deepEqual({ ...o, counts: { ...o.counts, documents: o.counts.documents > 0 } }, { name: "Acme", slug: "acme", description: "Acme makes anvils.", oneLiner: "Anvils for coyotes", stage: null, counts: { apps: 2, documents: true, members: 3, domains: 0 } });
  const files = (await ask("listFiles", ["plans/"], { email: MEMBER })).data;
  assert.deepEqual(files.documents.map((d: any) => d.path), ["plans/q1.md"]);
  const firm = (await ask("readFile", ["FIRM.md"], { email: MEMBER })).data;
  assert.equal(firm.content, "# Acme\nWe make anvils.");
  assert.equal((await ask("readFile", ["Business Profile"], { email: MEMBER })).data.path, "FIRM.md", "its older name");
  assert.equal((await ask("readFile", [firm.id])).data.path, "FIRM.md", "by id");
  assert.match((await ask("readFile", ["nope.md"])).error, /No document or file nope\.md/);
  const apps = (await ask("apps", [], { email: MEMBER })).data;
  assert.deepEqual(apps.map((a: any) => [a.name, a.state, !!a.liveUrl, !!a.lastDeploy]).sort(), [["admin", "live", true, true], ["plain", "live", true, true]]);
  assert.ok(!("previewUrl" in apps[0]), "no preview address (its token)");
  const people = (await ask("members", [], { email: MEMBER })).data;
  assert.deepEqual(people.map((p: any) => [p.email, p.role]), [[OWNER, "owner"], [ADMIN, "admin"], [MEMBER, "member"]]);
  assert.deepEqual((await ask("domains", [])).data, []);
  const usage = await ask("usage", [], { email: MEMBER });
  assert.equal(usage.status, 200, JSON.stringify(usage));
  assert.equal(typeof usage.data, "object");
});

// ---------- Writes ----------

await test("writes as the MCP's: the earlier version to the trash, the outside-text mark, the note and the activity name the person and the app", async () => {
  main.exec("DELETE FROM company_audit");
  const w = await ask("writeFile", ["plans/q1.md", "Ship two anvils."], { email: MEMBER });
  assert.equal(w.status, 200, JSON.stringify(w));
  assert.equal(w.data.path, "plans/q1.md");
  assert.equal(w.data.updated, true);
  assert.equal(w.data.trashed.length, 1, "the earlier version is in the trash");
  const doc = c.sql.exec("SELECT id, content FROM document WHERE title = 'plans/q1.md'").toArray()[0] as any;
  assert.equal(doc.content, "Ship two anvils.");
  assert.equal((c.sql.exec("SELECT host FROM document_source WHERE id = ?", doc.id).toArray()[0] as any)?.host, "mcp", "marked as outside text");
  // The app reads it back plainly (no untrusted markers: those are for an AI)
  assert.equal((await ask("readFile", ["plans/q1.md"])).data.content, "Ship two anvils.");
  const e = await ask("editFile", ["plans/q1.md", [{ oldText: "two", newText: "three" }]], { email: ADMIN });
  assert.equal(e.data.replaced, 1);
  const n = await ask("writeFile", ["notes/new.md", "Hello"], { email: OWNER });
  assert.equal(n.data.created, true);
  const d = await ask("deleteFile", ["notes/new.md"], { email: MEMBER });
  assert.equal(d.status, 200, JSON.stringify(d));
  assert.equal(c.sql.exec("SELECT COUNT(*) AS n FROM document WHERE title = 'notes/new.md'").toArray()[0].n, 0);
  assert.ok((c.sql.exec("SELECT COUNT(*) AS n FROM trash WHERE kind = 'document'").toArray()[0] as any).n >= 2);
  const log = notes();
  assert.ok(log.some((l) => l === "(Note: mia@acme.example via the app `admin` changed the document `plans/q1.md` (the earlier version is in the trash).)"), log.join("\n"));
  assert.ok(log.some((l) => l.startsWith("(Note: ada@acme.example via the app `admin` changed the document")));
  assert.deepEqual(audit(), [
    { actor_kind: "user", actor_id: "u3", actor_label: MEMBER, via: "app admin", action: "writeFile", detail: "path: plans/q1.md", ok: 1 },
    { actor_kind: "user", actor_id: "u2", actor_label: ADMIN, via: "app admin", action: "editFile", detail: "path: plans/q1.md", ok: 1 },
    { actor_kind: "user", actor_id: "u1", actor_label: OWNER, via: "app admin", action: "writeFile", detail: "path: notes/new.md", ok: 1 },
    { actor_kind: "user", actor_id: "u3", actor_label: MEMBER, via: "app admin", action: "deleteFile", detail: "path: notes/new.md", ok: 1 }
  ]);
});

await test("writes only from the app's own pages: a GET from another site is refused and recorded, a POST from one gets no company at all; callApp writes (its pass, for its method only)", async () => {
  main.exec("DELETE FROM company_audit");
  for (const site of ["same-site", "cross-site", "none"]) {
    const out = await ask("writeFile", ["plans/q1.md", "Hacked"], { email: OWNER, method: "GET", site });
    assert.equal(out.status, 400, site);
    assert.match(out.error, /only from this app's own pages/);
    assert.equal((await ask("writeFile", ["plans/q1.md", "Hacked"], { email: OWNER, site })).status, 401, `a ${site} POST`);
  }
  assert.notEqual(c.sql.exec("SELECT content FROM document WHERE title = 'plans/q1.md'").toArray()[0].content, "Hacked");
  assert.deepEqual(audit().map((r) => [r.action, r.ok]), [["writeFile", 0], ["writeFile", 0], ["writeFile", 0]]);
  // callApp (the founder's or a member's own connection): the proof for handleAuth, the pass for env.COMPANY
  const out: any = await c.apps.callAs({ name: "admin", env: "production", method: "POST", path: "/x?op=writeFile", body: JSON.stringify({ args: ["plans/agent.md", "By the agent"] }), contentType: "application/json" }, { email: ADMIN, name: "Ada" }, "acme");
  assert.equal(out.status, 200, JSON.stringify(out));
  assert.equal(c.sql.exec("SELECT content FROM document WHERE title = 'plans/agent.md'").toArray()[0].content, "By the agent");
  assert.equal(audit().at(-1).actor_label, ADMIN);
  // callApp's pass for a POST doesn't do for a GET (or the other way round)
  const t = (await c.apps.passTarget("admin", "production"))!;
  const agentPass = await signCompanyPass(SECRET, t, ADMIN, { kind: "a", method: "POST" });
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds: credsOf(new Headers({ [COMPANY_PASS.header]: agentPass }), "GET"), op: "me", args: [] })) as any).status, 401);
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds: credsOf(new Headers({ [COMPANY_PASS.header]: agentPass }), "POST"), op: "me", args: [] })) as any).ok, true);
});

await test("not exposed: deploys, secrets, the team's changes, money; arguments of the wrong kind are refused", async () => {
  for (const op of ["deployApp", "promoteApp", "uploadSecretLink", "stripeWrite", "updateCompany", "invite", "setupDomain"]) {
    const out = await ask(op, []);
    assert.equal(out.status, 400, op);
    assert.match(out.error, /is not a function/, op);
  }
  assert.match((await ask("writeFile", ["x.md"])).error, /writeFile\(path, text\)/);
  assert.match((await ask("editFile", ["plans/q1.md", "x"])).error, /edits is a list/);
  assert.match((await ask("uploadFile", ["a.pdf", 42])).error, /Files aren't available|data is text/);
});

// ---------- Company files (R2) ----------

/** R2 enough for files.ts: head, get, put, list, delete */
class FakeR2 {
  objects = new Map<string, { bytes: Uint8Array; contentType?: string; uploaded: Date }>();
  private meta(key: string, o: { bytes: Uint8Array; contentType?: string; uploaded: Date }) {
    return { key, size: o.bytes.byteLength, uploaded: o.uploaded, etag: `e${o.uploaded.getTime()}`, httpEtag: `"e${o.uploaded.getTime()}"`, httpMetadata: { contentType: o.contentType } };
  }
  async head(key: string) {
    const o = this.objects.get(key);
    return o ? this.meta(key, o) : null;
  }
  async get(key: string) {
    const o = this.objects.get(key);
    return o ? { ...this.meta(key, o), body: new Response(o.bytes.slice()).body!, arrayBuffer: async () => o.bytes.slice().buffer } : null;
  }
  private clock = Date.parse("2026-12-15T10:00:00Z");
  async put(key: string, value: any, opts?: { httpMetadata?: { contentType?: string }; onlyIf?: Headers }) {
    const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer());
    if (opts?.onlyIf?.get("If-None-Match") === "*" && this.objects.has(key)) return null;
    const o = { bytes, contentType: opts?.httpMetadata?.contentType, uploaded: new Date((this.clock += 1000)) };
    this.objects.set(key, o);
    return this.meta(key, o);
  }
  async list(opts: { prefix?: string; limit?: number; cursor?: string } = {}) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(opts.prefix || "")).sort();
    const start = Number(opts.cursor || 0);
    const limit = Math.min(opts.limit || 1000, 1000);
    const truncated = start + limit < keys.length;
    return { objects: keys.slice(start, start + limit).map((k) => this.meta(k, this.objects.get(k)!)), truncated, ...(truncated ? { cursor: String(start + limit) } : {}), delimitedPrefixes: [] };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
}

await test("company files: uploadFile (what is there to the trash first), listFiles and readFile see it, fileLink makes a link for the person, deleteFile to the trash", async () => {
  const r2 = new FakeR2();
  const index = fileObjects(DB);
  c.deps.env = { ...c.deps.env, FILES: r2, COMPANY_DO: index.ns } as any;
  try {
    main.exec("DELETE FROM company_audit");
    const up = await ask("uploadFile", ["reports/q3.pdf", "%PDF-1.4 first", "application/pdf"], { email: MEMBER });
    assert.equal(up.status, 200, JSON.stringify(up));
    assert.deepEqual({ ...up.data, contentType: String(up.data.contentType).split(";")[0] }, { path: "reports/q3.pdf", bytes: 14, contentType: "application/pdf" });
    const again = await ask("uploadFile", ["reports/q3.pdf", "%PDF-1.4 second", "application/pdf"], { email: MEMBER });
    assert.equal(again.data.trashed.length, 1, "the earlier one went to the trash");
    assert.ok((c.sql.exec("SELECT COUNT(*) AS n FROM trash WHERE kind = 'file'").toArray()[0] as any).n >= 1);
    const listed = (await ask("listFiles", ["reports/"], { email: MEMBER })).data;
    assert.deepEqual(listed.files.map((f: any) => f.path ?? f.name), ["reports/q3.pdf"]);
    const read = (await ask("readFile", ["reports/q3.pdf"], { email: MEMBER })).data;
    assert.deepEqual({ ...read, contentType: String(read.contentType).split(";")[0] }, { path: "reports/q3.pdf", kind: "file", bytes: 15, contentType: "application/pdf", content: null });
    const link = (await ask("fileLink", ["reports/q3.pdf"], { email: MEMBER })).data;
    assert.match(link.url, /\/mcp\/file\//);
    const token = JSON.parse(Buffer.from(new URL(link.url).pathname.split("/").at(-1)!.split(".")[0], "base64url").toString());
    assert.deepEqual([token.c, token.u, token.p, token.g], ["c1", "u3", "reports/q3.pdf", undefined], "bound to the person, not a connection");
    const got = await handleMcpFileLink(new Request(link.url), { BETTER_AUTH_SECRET: SECRET, DB, FILES: r2, COMPANY_DO: index.ns } as any, new URL(link.url));
    assert.equal(got.status, 200);
    assert.equal(await got.text(), "%PDF-1.4 second");
    const del = await ask("deleteFile", ["reports/q3.pdf"], { email: ADMIN });
    assert.equal(del.status, 200, JSON.stringify(del));
    assert.match((await ask("readFile", ["reports/q3.pdf"])).error, /No document or file/);
    assert.ok(notes().some((l) => l === "(Note: mia@acme.example via the app `admin` uploaded the file `reports/q3.pdf` (the earlier one is in the trash).)"));
    assert.deepEqual(audit().map((r) => [r.actor_label, r.action, r.ok]), [[MEMBER, "uploadFile", 1], [MEMBER, "uploadFile", 1], [ADMIN, "deleteFile", 1]]);
    // A cross-site upload: refused like every write
    const before = r2.objects.size;
    assert.equal((await ask("uploadFile", ["reports/x.pdf", "x"], { site: "cross-site" })).status, 401);
    assert.equal(r2.objects.size, before, "nothing stored");
  } finally {
    c.deps.env = { ...c.workerEnv, DB } as any;
  }
});

await test("every call needs at most a member's role in the MCP's matrix (tool-roles.ts): nothing an admin or owner alone may see (mail asks for the owner on top, below)", async () => {
  for (const [op, tool] of Object.entries(APP_COMPANY_TOOL)) assert.equal(toolRole(tool, {}), "member", `${op} (${tool})`);
});

await test("mail: our own company's mail app reads the company's emails for the owner, page by page; nobody else, no other app or company; copies of a colleague's mailbox stay out", async () => {
  const f = await company("c1", APP_COMPANY_MAIL.company, "Firmkit");
  f.write(`apps/${APP_COMPANY_MAIL.app}/index.js`, ADMIN_APP);
  f.write(`apps/${APP_COMPANY_MAIL.app}/openpolsia.json`, `{"auth": true}`);
  const deployed: any = await f.apps.deploy({ name: APP_COMPANY_MAIL.app, goLive: true }, APP_COMPANY_MAIL.company);
  assert.equal(deployed.error, undefined);
  f.sql.exec("CREATE TABLE IF NOT EXISTS email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, reply_to TEXT, origin TEXT, created_at TEXT NOT NULL, copy_of TEXT)");
  const put = (id: string, at: string, o: Record<string, string> = {}) =>
    f.sql.exec("INSERT INTO email (id, subject, body, from_addr, to_addr, reply_to, origin, created_at, copy_of) VALUES (?, 'Hello', ?, ?, 'hi@firm.example', ?, ?, ?, ?)", id, o.body ?? `text ${id}`, o.from ?? "Ann <ann@x.example>", o.replyTo ?? null, o.origin ?? "external", at, o.copyOf ?? null);
  // (Two at one moment, over the page's edge)
  for (let i = 0; i < APP_COMPANY_MAIL.page + 10; i++) put(`m${String(i).padStart(3, "0")}`, `2026-12-01T10:00:${String(Math.floor(i / 20)).padStart(2, "0")}.000Z`);
  put("s1", "2026-12-02T10:00:00.000Z", { origin: "sent", from: "hi@firm.example" });
  put("long", "2026-12-03T10:00:00.000Z", { body: "x".repeat(APP_COMPANY_MAIL.bodyChars + 1), replyTo: "other@x.example" });
  put("copy", "2026-12-04T10:00:00.000Z", { copyOf: "mia@home.example" });
  const call = async (email: string, args: unknown[] = [], co = f, app: string = APP_COMPANY_MAIL.app, o: { method?: string; site?: string; env?: "preview" | "production" } = {}) =>
    (await runAppCompany(co.deps, { app, env: o.env ?? "production", creds: credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${await passFor(email, { co, app, env: o.env })}`, "sec-fetch-site": o.site ?? "same-origin" }), o.method ?? "GET"), op: "mail", args })) as any;
  const one = (await call(OWNER)).data;
  assert.equal(one.emails.length, APP_COMPANY_MAIL.page);
  assert.deepEqual(one.emails.slice(0, 2).map((e: any) => [e.id, e.sent, e.cut, e.body.length, e.replyTo]), [["long", false, true, APP_COMPANY_MAIL.bodyChars, "other@x.example"], ["s1", true, false, 7, null]]);
  const two = (await call(OWNER, [one.cursor])).data;
  assert.equal(two.cursor, null);
  // The drafted replies that wait in Approvals: on the first page
  assert.deepEqual([one.waiting, "waiting" in two], [[], false]);
  const card = (id: string, kind: string, status: string, payload: string) => f.sql.exec("INSERT INTO card (id, kind, title, payload, status, created_at) VALUES (?, ?, 'T', ?, ?, '2026-12-05T10:00:00.000Z')", id, kind, payload, status);
  const reply = JSON.stringify({ to: "ann@x.example", subject: "Re: Hello", body: "Hi Ann", inReplyToEmailId: "long" });
  card("w1", "email_reply", "pending", reply);
  card("w2", "email_reply", "done", reply);
  card("w3", "email_reply", "rejected", reply);
  card("w4", "decision", "pending", reply);
  card("w5", "email_reply", "pending", "not json");
  // Sent, but a restart put its card back
  card("s1", "email_reply", "pending", reply);
  assert.deepEqual((await call(OWNER)).data.waiting, [{ id: "w1", to: "ann@x.example", subject: "Re: Hello", body: "Hi Ann", inReplyTo: "long", at: "2026-12-05T10:00:00.000Z" }]);
  const ids = [...one.emails, ...two.emails].map((e: any) => e.id);
  assert.equal(ids.length, APP_COMPANY_MAIL.page + 12);
  assert.equal(new Set(ids).size, ids.length, "each once");
  assert.ok(!ids.includes("copy"));
  // Each with its thread (mailbox-test): without one of its own, itself
  assert.ok([...one.emails, ...two.emails].every((e: any) => e.thread === e.id));
  for (const bad of ["x", "'; DROP TABLE email", 5, {}]) assert.equal((await call(OWNER, [bad])).status, 400, JSON.stringify(bad));
  for (const who of [ADMIN, MEMBER]) assert.match((await call(who)).error, /mail needs the owner of the company/);
  assert.equal((await call(STRANGER)).status, 403);
  assert.equal((await call(OWNER, [], f, APP_COMPANY_MAIL.app, { method: "POST", site: "cross-site" })).status, 401);
  // Another app of the company, and another company
  assert.equal((await call(OWNER, [], f, "admin")).status, 404);
  assert.equal((await call(OWNER, [], c, "admin")).status, 404);
  // An app with that name in another company, for that company's owner
  other.write(`apps/${APP_COMPANY_MAIL.app}/index.js`, ADMIN_APP);
  other.write(`apps/${APP_COMPANY_MAIL.app}/openpolsia.json`, `{"auth": true}`);
  const theirs: any = await other.apps.deploy({ name: APP_COMPANY_MAIL.app, goLive: true }, "other");
  assert.equal(theirs.error, undefined);
  const denied = await call(OTHER_OWNER, [], other);
  assert.equal(denied.status, 404);
  assert.match(denied.error, /no mail for this app/);
  // A preview: any member can deploy one
  const preview = await call(OWNER, [], f, APP_COMPANY_MAIL.app, { env: "preview" });
  assert.equal(preview.status, 404);
  assert.match(preview.error, /no mail for this app/);
  // By their own AI: the owner's yes, a member's and an admin's no
  const byAi = async (email: string) => ask("mail", [], { co: f, app: APP_COMPANY_MAIL.app, pass: null, agentPass: await passFor(email, { co: f, app: APP_COMPANY_MAIL.app, kind: "a", method: "POST" }) });
  assert.equal((await byAi(OWNER)).status, 200);
  for (const who of [ADMIN, MEMBER]) assert.match((await byAi(who)).error, /mail needs the owner of the company/, who);
  // Long emails: a page ends early, and nothing is skipped
  f.sql.exec("DELETE FROM email");
  const fit = APP_COMPANY_MAIL.pageChars / APP_COMPANY_MAIL.bodyChars;
  for (let i = 0; i < fit + 2; i++) put(`big${i}`, `2026-12-05T10:00:${String(i).padStart(2, "0")}.000Z`, { body: "x".repeat(APP_COMPANY_MAIL.bodyChars) });
  const big = (await call(OWNER)).data;
  assert.equal(big.emails.length, fit);
  const rest = (await call(OWNER, [big.cursor])).data;
  assert.deepEqual([rest.emails.map((e: any) => e.id), rest.cursor], [["big1", "big0"], null]);
  put("z", "2026-12-06T10:00:00.000Z", { body: "hi" });
  // Through the app itself, as the owner
  const shown = await ask("mail", [], { co: f, app: APP_COMPANY_MAIL.app, pass: await passFor(OWNER, { co: f, app: APP_COMPANY_MAIL.app }) });
  assert.equal(shown.data.emails[0].id, "z");
  // Its files: a download link under the name it came with, for the same person, app and version as mail()
  noteFiles(f.sql, "z", "r1", [{ id: "a1", name: "Price list.pdf", size: 4 }]);
  f.sql.exec("UPDATE email_file SET kept = 1");
  const r2 = new FakeR2();
  const index = fileObjects(DB);
  await r2.put("c1/files/mail/z/1.pdf", "%PDF", { httpMetadata: { contentType: "application/pdf" } });
  const had = f.deps.env;
  f.deps.env = { ...had, FILES: r2, COMPANY_DO: index.ns } as any;
  try {
    assert.deepEqual((await call(OWNER)).data.emails[0].files, [{ n: 1, name: "Price list.pdf", path: "mail/z/1.pdf", size: 4, type: "application/pdf" }]);
    const file = async (email: string, args: unknown[], app: string = APP_COMPANY_MAIL.app, env: "preview" | "production" = "production") =>
      (await runAppCompany(f.deps, { app, env, creds: credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${await passFor(email, { co: f, app, env })}`, "sec-fetch-site": "same-origin" }), "GET"), op: "mailFile", args })) as any;
    const link = (await file(OWNER, ["z", 1])).data;
    const got = await handleMcpFileLink(new Request(link.url), { BETTER_AUTH_SECRET: SECRET, DB, FILES: r2, COMPANY_DO: index.ns } as any, new URL(link.url));
    assert.equal(await got.text(), "%PDF");
    assert.match(got.headers.get("content-disposition")!, /^attachment; filename="Price list\.pdf"/);
    assert.match(got.headers.get("content-security-policy")!, /sandbox/);
    for (const who of [ADMIN, MEMBER]) assert.match((await file(who, ["z", 1])).error, /mailFile needs the owner/);
    for (const [args, status] of [[["z", 2], 404], [["nothing", 1], 404], [["z", "x"], 400], [[], 400]] as const) assert.equal((await file(OWNER, [...args])).status, status);
    assert.equal((await file(OWNER, ["z", 1], "admin")).status, 404);
    assert.equal((await file(OWNER, ["z", 1], APP_COMPANY_MAIL.app, "preview")).status, 404);
    // Not by the calls every member's app has
    for (const [op, a] of [["listFiles", "mail/"], ["listFiles", "/mail/z/"], ["readFile", "mail/z/1.pdf"], ["fileLink", "mail/z/1.pdf"], ["deleteFile", "mail/z/1.pdf"]]) assert.match((await ask(op, [a], { co: f, app: APP_COMPANY_MAIL.app, pass: await passFor(MEMBER, { co: f, app: APP_COMPANY_MAIL.app }) })).error, /aren't open to apps/, `${op} ${a}`);
    // Send: the signed-in owner, by a POST from the app's own page; no member, other app, preview, other site, or AI
    const press = async (email: string, o: { app?: string; env?: "preview" | "production"; method?: string; site?: string; ai?: boolean; op?: string } = {}) => {
      const t = { co: f, app: o.app ?? APP_COMPANY_MAIL.app, env: o.env };
      const creds = o.ai
        ? credsOf(new Headers({ "x-openpolsia-pass": await passFor(email, { ...t, kind: "a", method: "POST" }) }), "POST")
        : credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${await passFor(email, t)}`, "sec-fetch-site": o.site ?? "same-origin" }), o.method ?? "POST");
      return (await runAppCompany(f.deps, { app: t.app, env: o.env ?? "production", creds, op: o.op ?? "sendMail", args: [o.op ? "z" : { id: "new1", to: [] }] })) as any;
    };
    for (const who of [ADMIN, MEMBER]) assert.match((await press(who)).error, /sendMail needs the owner/);
    assert.match((await press(OWNER, { ai: true })).error, /Only the owner can send/);
    assert.equal((await press(OWNER, { method: "GET" })).status, 403);
    assert.equal((await press(OWNER, { site: "same-site" })).status, 401);
    assert.equal((await press(OWNER, { app: "admin" })).status, 404);
    assert.equal((await press(OWNER, { env: "preview" })).status, 404);
    assert.match((await press(OWNER)).error, /subject/, "the owner: as far as the email itself");
    // Taking a planned one back: the same; the formatted version: the owner, no AI
    for (const op of ["cancelMail", "mailHtml"]) {
      assert.match((await press(ADMIN, { op })).error, /needs the owner/);
      assert.match((await press(OWNER, { op, ai: true })).error, /Only the owner|isn't for an AI/);
      assert.equal((await press(OWNER, { op, app: "admin" })).status, 404);
      assert.match((await press(OWNER, { op })).error, /isn't planned|no formatted version/);
    }
    assert.match((await press(OWNER, { op: "cancelMail", method: "GET" })).error, /Only the owner/);
    // Moving and read: the owner, in the live mail app
    const move = async (email: string, args: unknown[], op = "moveMail", app: string = APP_COMPANY_MAIL.app) =>
      (await runAppCompany(f.deps, { app, env: "production", creds: credsOf(new Headers({ cookie: `${COMPANY_PASS.cookie}=${await passFor(email, { co: f, app })}`, "sec-fetch-site": "same-origin" }), "POST"), op, args })) as any;
    for (const who of [ADMIN, MEMBER]) assert.match((await move(who, [["z"], "trash"])).error, /moveMail needs the owner/);
    assert.equal((await move(OWNER, [["z"], "trash"], "moveMail", "admin")).status, 404);
    for (const bad of [[], [[], "trash"], [["z"], "gone"], [[5], "trash"]]) assert.equal((await move(OWNER, bad)).status, 400);
    assert.deepEqual((await move(OWNER, [["z"], "archive"])).data, { emails: 1 });
    await move(OWNER, [["z"]], "markSeen");
    const moved = (await call(OWNER, [undefined, 1])).data;
    assert.deepEqual([moved.emails[0].folder, moved.emails[0].seen, moved.changed.map((m: any) => [m.id, m.folder, m.seen])], ["archive", true, [["z", "archive", true]]]);
    await r2.delete("c1/files/mail/z/1.pdf");
    assert.match((await file(OWNER, ["z", 1])).error, /was deleted/);
  } finally {
    f.deps.env = had;
  }
});

// ---------- File links ----------

await test("fileLink's links from an app are bound to the person: they stop when that person leaves the team", async () => {
  const env: any = { BETTER_AUTH_SECRET: SECRET, DB };
  const link = await makeFileLink(SECRET, "https://openpolsia.com", { c: "c1", u: "u3", p: "reports/q3.pdf", e: Date.now() + 60_000 });
  const get = async () => {
    const u = new URL(link);
    return handleMcpFileLink(new Request(link), env, u);
  };
  assert.ok(link.includes(FILE_LINK_PATH));
  // A member: past the maker's check (no R2 here: 503)
  assert.equal((await get()).status, 503);
  main.exec(`DELETE FROM company_member WHERE user_id = 'u3'`);
  const gone = await get();
  assert.equal(gone.status, 404);
  assert.match((await gone.json()).error, /doesn't work any more/);
  main.exec(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u3', 'member')`);
  // Neither a grant nor a person: nothing
  const bare = await makeFileLink(SECRET, "https://openpolsia.com", { c: "c1", p: "reports/q3.pdf", e: Date.now() + 60_000 });
  assert.equal((await handleMcpFileLink(new Request(bare), env, new URL(bare))).status, 404);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
