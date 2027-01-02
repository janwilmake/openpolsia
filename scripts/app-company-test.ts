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
import { threadMail } from "../src/capabilities/email/mailbox";
import { noteFiles } from "../src/capabilities/email/mail-files";
import { APP_COMPANY_TOOL } from "../src/capabilities/hosting/app-company-run";
import { toolRole } from "../src/platform/tool-roles";
import { forgetSwitch } from "../src/platform/subprocessors";
import RECIPE from "../skills/start-my-business/customer-login.md";
import { setPaid } from "./paid-fixture";
import { CODE_SHOWN_MS, INBOX_PAGE, accountName, callItem, looksLikeCode, pageCursor, textItem } from "../src/capabilities/hosting/app-company-inbox";
import { storeInboxMessages, type InboxMessage } from "../src/capabilities/social/inbox";
import { registerInboxProvider, InboxError } from "../src/capabilities/social/inbox-providers";
import { CARD_TABLE_SQL } from "../src/platform/cards";
import { PHONE_AUTH_NAME } from "../src/capabilities/phone/phone-keys";
import { seal } from "../src/platform/secrets";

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
  f.sql.exec("CREATE TABLE IF NOT EXISTS email (id TEXT PRIMARY KEY, subject TEXT NOT NULL, body TEXT NOT NULL, from_addr TEXT NOT NULL, to_addr TEXT NOT NULL, reply_to TEXT, origin TEXT, created_at TEXT NOT NULL, copy_of TEXT, auth TEXT, needs_reply INTEGER NOT NULL DEFAULT 0)");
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
  card("w6", "email_reply", "pending", JSON.stringify({ to: "ann@x.example", subject: "S", body: "B", cc: ["bob@y.example"], bcc: ["eve@z.example"], attachments: [{ path: "reports/q3.pdf", name: "q3.pdf", size: 6, v: "r2:1:e" }, null] }));
  // Sent, but a restart put its card back
  card("s1", "email_reply", "pending", reply);
  const waiting = (await call(OWNER)).data.waiting;
  assert.deepEqual(waiting.find((w: any) => w.id === "w1"), { id: "w1", to: "ann@x.example", subject: "Re: Hello", body: "Hi Ann", inReplyTo: "long", at: "2026-12-05T10:00:00.000Z", cc: [], bcc: [], files: [] });
  assert.deepEqual(waiting.find((w: any) => w.id === "w6"), { id: "w6", to: "ann@x.example", subject: "S", body: "B", inReplyTo: null, at: "2026-12-05T10:00:00.000Z", cc: ["bob@y.example"], bcc: ["eve@z.example"], files: [{ name: "q3.pdf", size: 6 }] });
  assert.equal(waiting.length, 2);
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
    assert.match((await press(OWNER, { ai: true })).error, /only the owner's own press/);
    assert.equal((await press(OWNER, { method: "GET" })).status, 403);
    assert.equal((await press(OWNER, { site: "same-site" })).status, 401);
    assert.equal((await press(OWNER, { app: "admin" })).status, 404);
    assert.equal((await press(OWNER, { env: "preview" })).status, 404);
    assert.match((await press(OWNER)).error, /subject/, "the owner: as far as the email itself");
    // Taking a planned one back: the same; the formatted version: the owner, no AI
    for (const op of ["cancelMail", "mailHtml"]) {
      assert.match((await press(ADMIN, { op })).error, /needs the owner/);
      assert.match((await press(OWNER, { op, ai: true })).error, /only the owner|isn't for an AI/);
      assert.equal((await press(OWNER, { op, app: "admin" })).status, 404);
      assert.match((await press(OWNER, { op })).error, /isn't planned|no formatted version/);
    }
    assert.match((await press(OWNER, { op: "cancelMail", method: "GET" })).error, /only the owner/);
    // (stored the way mail is: with its thread)
    threadMail(f.sql, "z", {});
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

// ---------- The inbox app: social messages, texts and calls (app-company-inbox.ts) ----------

const inboxCo = await company("c1", APP_COMPANY_MAIL.company, "Firmkit");
inboxCo.write(`apps/${APP_COMPANY_MAIL.app}/index.js`, ADMIN_APP);
inboxCo.write(`apps/${APP_COMPANY_MAIL.app}/openpolsia.json`, `{"auth": true}`);
assert.equal(((await inboxCo.apps.deploy({ name: APP_COMPANY_MAIL.app, goLive: true }, APP_COMPANY_MAIL.company)) as any).error, undefined);
inboxCo.sql.exec(CARD_TABLE_SQL);
inboxCo.deps.env = { ...inboxCo.workerEnv, DB, TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32), TWILIO_API_KEY_SID: "SKmain", TWILIO_API_KEY_SECRET: "s", TWILIO_AUTH_TOKEN: "main-token" } as any;
/** One call as the browser of this person makes it */
const press = async (op: string, args: unknown[], o: { email?: string; method?: string; site?: string; env?: "preview" | "production"; app?: string; ai?: boolean } = {}) => {
  const app = o.app ?? APP_COMPANY_MAIL.app;
  const method = o.method ?? "POST";
  const pass = await passFor(o.email ?? OWNER, { co: inboxCo, app, env: o.env, kind: o.ai ? "a" : "s", method: o.ai ? method : undefined });
  const headers = new Headers(o.ai ? { [COMPANY_PASS.header]: pass } : { cookie: `${COMPANY_PASS.cookie}=${pass}`, "sec-fetch-site": o.site ?? "same-origin" });
  return (await runAppCompany(inboxCo.deps, { app, env: o.env ?? "production", creds: credsOf(headers, method), op, args })) as any;
};

await test("the inbox app's calls: the owner in the live app only; answering and deleting only from its own pages, never by an AI", async () => {
  resetAppCompanyBurst();
  for (const [op, args] of [["social", []], ["phone", []], ["answerSocial", ["sm_x", "hi", { repliedAt: null }]], ["deletePhone", ["SM" + "1".repeat(32)]]] as [string, unknown[]][]) {
    for (const who of [ADMIN, MEMBER]) assert.match((await press(op, args, { email: who })).error, /needs the owner of the company/, op);
    assert.equal((await press(op, args, { email: STRANGER })).status, 403, op);
    assert.match((await press(op, args, { app: "admin" })).error, new RegExp(`has no ${op} for this app`));
    assert.match((await press(op, args, { env: "preview" })).error, new RegExp(`has no ${op} for this app`));
  }
  for (const op of ["answerSocial", "deletePhone"]) {
    assert.match((await press(op, ["x"], { ai: true })).error, /only the owner's own press/, op);
    assert.equal((await press(op, ["x"], { method: "GET", site: "cross-site" })).status, 403, op);
    assert.equal((await press(op, ["x"], { site: "cross-site" })).status, 401, op);
  }
});

const sent: { text: string; to: string }[] = [];
let sendFails: InboxError | null = null;
let sendWaits: Promise<void> | null = null;
registerInboxProvider({
  network: "testnet",
  label: "Testnet",
  accounts: async (_e, companyId) => [{ company_id: companyId, network: "testnet", account_id: "a", handle: "acme", name: "Acme", token_enc: "", account_key: "tk", owner_kind: "founder", label: null, last_error: null } as any],
  reply: async (_e, _a, msg, text) => {
    await sendWaits;
    if (sendFails) throw sendFails;
    sent.push({ text, to: msg.author_id });
    return {};
  },
  canReply: (m) => (m.body === "no answers" ? "Not this one." : null)
});
const soc = (externalId: string, o: Partial<InboxMessage> = {}): InboxMessage => ({ network: "testnet", accountKey: "tk", kind: "comment", externalId, authorId: "u-" + externalId, authorName: "Ann", body: `hello ${externalId}`, receivedAt: new Date(Date.now() - 60_000).toISOString(), ...o });

await test("social: the inbox as it is kept, page by page, with what was answered, the AI's waiting draft and whether each can be answered", async () => {
  resetAppCompanyBurst();
  const at = new Date(Date.now() - 3600_000).toISOString();
  storeInboxMessages(inboxCo.sql, Array.from({ length: INBOX_PAGE + 5 }, (_, i) => soc(`p${i}`, { receivedAt: at })));
  storeInboxMessages(inboxCo.sql, [soc("top", { body: "no answers" }), soc("gone", { accountKey: "old", receivedAt: new Date(Date.now() - 120_000).toISOString() })]);
  const one = (await press("social", [], { method: "GET" })).data;
  assert.equal(one.messages.length, INBOX_PAGE);
  assert.deepEqual([one.messages[0].text, one.messages[0].label, one.messages[0].from, one.messages[0].can.reply, one.messages[0].waiting, one.messages[0].answers], ["no answers", "Testnet", "Ann", "Not this one.", null, []]);
  assert.match(one.messages[1].can.reply, /isn't connected any more/);
  assert.equal(one.messages[2].can.reply, true);
  assert.match(one.messages[2].can.dm, /aren't available here/);
  assert.deepEqual(one.accounts, [{ key: "tk", network: "testnet", label: "Testnet (acme)", name: "@acme" }]);
  const named = (network: string, handle: string | null, name: string | null) => accountName({ network, handle, name } as any);
  assert.deepEqual([named("x", "@acme", "Acme"), named("facebook", null, "Acme Page"), named("whatsapp", "+14155550100", "Acme Shop"), named("unipile_whatsapp", "+14155550100", null), named("linkedin", null, null)], ["@acme", "Acme Page", "Acme Shop", null, null]);
  const two = (await press("social", [one.cursor], { method: "GET" })).data;
  const ids = [...one.messages, ...two.messages].map((m: any) => m.id);
  assert.deepEqual([ids.length, new Set(ids).size, two.cursor], [INBOX_PAGE + 7, INBOX_PAGE + 7, null]);
  // A team member's personal account: by name only; one the company also has as its own, or of somebody else: not again
  main.exec(`CREATE TABLE social_account (company_id TEXT, network TEXT, account_id TEXT, handle TEXT, name TEXT, token_enc TEXT, last_error TEXT, owner_kind TEXT, label TEXT, account_key TEXT);
    INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, owner_kind, account_key) VALUES ('user:u3', 'youtube', 'y1', 'ann', 'Ann B', 'sealed', 'user', 'k1'), ('user:u3', 'x', 'x1', 'annx', NULL, 'sealed', 'user', 'k2'), ('c1', 'x', 'x1', 'annx', NULL, 'sealed', 'founder', 'k3'), ('user:stranger', 'x', 'x2', 'other', NULL, 'sealed', 'user', 'k4')`);
  const listed = (await press("social", [], { method: "GET" })).data.accounts;
  main.exec("DROP TABLE social_account");
  assert.deepEqual(listed.map((a: any) => [a.key, a.name, a.personal]), [["k3", "@annx", undefined], ["tk", "@acme", undefined], ["k1", "@ann", true]]);
  assert.doesNotMatch(JSON.stringify(listed), /sealed/);
  // A WhatsApp message says which of the company's numbers it came to, also once WhatsApp is off
  storeInboxMessages(inboxCo.sql, [soc("wa", { network: "whatsapp", accountKey: "wa14155550100", kind: "dm", receivedAt: new Date().toISOString() })]);
  const wa = (await press("social", [], { method: "GET" })).data.messages;
  assert.deepEqual([wa[0].network, wa[0].number, "number" in wa[1]], ["whatsapp", "+14155550100", false]);
  inboxCo.sql.exec("DELETE FROM social_message WHERE network = 'whatsapp'");
  for (const bad of ["x", "'; DROP TABLE social_message", 5, {}]) assert.equal((await press("social", [bad], { method: "GET" })).status, 400);
});

await test("answerSocial: the owner's press sends once, through the card; a second press, an old page and a refused text send nothing; one that failed waits in the approvals", async () => {
  resetAppCompanyBurst();
  const list = async () => (await press("social", [], { method: "GET" })).data.messages;
  const m = (await list())[2];
  assert.equal((await press("answerSocial", [m.id, "hi", {}])).status, 400, "what the page showed is asked");
  assert.equal((await press("answerSocial", ["sm_nope", "hi", { repliedAt: null }])).status, 404);
  assert.match((await press("answerSocial", [m.id, "  ", { repliedAt: null }])).error, /text is empty/);
  assert.equal(sent.length, 0);
  // Two presses at once
  let go = () => {};
  sendWaits = new Promise<void>((r) => (go = r));
  const first = press("answerSocial", [m.id, "Thanks!", { repliedAt: null }]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await press("answerSocial", [m.id, "Thanks!", { repliedAt: null }])).status, 409);
  go();
  const done = await first;
  sendWaits = null;
  assert.equal(done.data?.sent, true, JSON.stringify(done));
  assert.deepEqual(sent, [{ text: "Thanks!", to: m.id && "u-" + m.text.replace("hello ", "") }]);
  assert.equal((await press("answerSocial", [m.id, "Thanks!", { repliedAt: null }])).status, 409, "the page is from before the answer");
  const now = (await list()).find((x: any) => x.id === m.id);
  assert.ok(now.repliedAt);
  assert.deepEqual(now.answers.map((a: any) => a.text), ["Thanks!"]);
  const card = [...inboxCo.sql.exec("SELECT status, decided_by, decided_via FROM card WHERE kind = 'social_reply'")][0] as any;
  assert.deepEqual({ ...card }, { status: "done", decided_by: OWNER, decided_via: `app ${APP_COMPANY_MAIL.app}` });
  const row = audit().filter((r) => r.action === "answerSocial").at(-1)!;
  assert.deepEqual([row.actor_label, row.ok], [OWNER, 0], "a refused one is in the activity too");
  // The network refused: nothing is lost
  sendFails = new InboxError("Testnet is down.");
  const n = (await list())[3];
  assert.match((await press("answerSocial", [n.id, "Later", { repliedAt: null }])).error, /Testnet is down/);
  sendFails = null;
  assert.equal((await list()).find((x: any) => x.id === n.id).waiting.text, "Later");
  assert.equal((await press("answerSocial", [n.id, "Now", { repliedAt: null }])).data.sent, true);
  const after = (await list()).find((x: any) => x.id === n.id);
  assert.deepEqual([after.waiting, after.answers.map((a: any) => a.text)], [null, ["Now"]]);
  assert.equal(sent.length, 2);
  // Cut off mid-send: only on the owner's word
  const k = (await list())[4];
  inboxCo.sql.exec("UPDATE social_message SET sending_at = 'x' WHERE id = ?", k.id);
  assert.equal((await list()).find((x: any) => x.id === k.id).unsure, true);
  assert.match((await press("answerSocial", [k.id, "Hi", { repliedAt: null }])).error, /may have gone out/);
  assert.equal(sent.length, 2);
  assert.equal((await press("answerSocial", [k.id, "Hi", { repliedAt: null, again: true }])).data.sent, true);
  // One approved elsewhere that is going out now
  const j = (await list())[5];
  inboxCo.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES ('busy', 'social_reply', 'x', '', ?, 'sending', 'mcp', ?)", JSON.stringify({ _action: "social_reply", messageId: j.id }), new Date().toISOString());
  assert.match((await press("answerSocial", [j.id, "Hi", { repliedAt: null }])).error, /being sent right now/);
  inboxCo.sql.exec("DELETE FROM card WHERE id = 'busy'");
  for (let i = 0; i < 10; i++) inboxCo.sql.exec("INSERT INTO card (id, kind, title, body, payload, status, origin, created_at) VALUES (?, 'other', 'x', '', '{}', 'pending', 'mcp', ?)", `full${i}`, new Date().toISOString());
  assert.match((await press("answerSocial", [j.id, "Hi", { repliedAt: null }])).error, /already wait for your approval/);
  inboxCo.sql.exec("DELETE FROM card WHERE id LIKE 'full%'");
  assert.equal(sent.length, 3);
});

const US = "+15005550006";
const THEM = "+14155550123";
const sid = (kind: string, n: number) => kind + String(n).padStart(32, "0");
const when = (msAgo: number) => new Date(Date.now() - msAgo).toUTCString();

await test("texts and calls as Twilio has them: who, which number, missed or answered (and not said when it isn't sure), sign-in codes", async () => {
  const text = (o: any) => textItem({ sid: sid("SM", 1), direction: "inbound", from: THEM, to: US, body: "Hi", status: "received", num_media: "0", date_created: when(1000), ...o })!;
  assert.deepEqual([text({}).out, text({}).number, text({}).with, text({}).text], [false, US, THEM, "Hi"]);
  const mine = text({ direction: "outbound-api", from: US, to: THEM, status: "undelivered" });
  assert.deepEqual([mine.out, mine.number, mine.with, mine.status], [true, US, THEM, "failed"]);
  assert.equal(text({ from: "whatsapp:" + THEM }), null);
  const code = { body: "G-123456 is your verification code." };
  assert.deepEqual([text(code).code, text(code).text], [true, code.body]);
  assert.deepEqual([text({ ...code, date_created: when(CODE_SHOWN_MS + 1000) }).text, text({ date_created: when(CODE_SHOWN_MS + 1000) }).text], [null, "Hi"]);
  for (const t of ["Your code is 4821", "Je inlogcode: 123 456", "Ihr Code: 998877"]) assert.ok(looksLikeCode(t), t);
  for (const t of ["See you at 1500", "Call me on +31612345678 about the code", "That is $1500.00 with the code"]) assert.ok(!looksLikeCode(t), t);
  const call = (o: any, legs: any[] = []) => callItem({ sid: sid("CA", 1), direction: "inbound", from: THEM, to: US, status: "completed", duration: "40", date_created: when(1000), ...o }, legs)!;
  const leg = (o: any) => ({ sid: sid("CA", 2), parent_call_sid: sid("CA", 1), direction: "outbound-dial", from: THEM, to: "+31612345678", status: "completed", duration: "60", ...o });
  assert.equal(call({}, [leg({})]).status, "answered");
  assert.equal(call({}, [leg({ status: "no-answer", duration: "0" })]).status, "missed");
  assert.equal(call({}, [leg({ duration: "35" })]).status, "ended", "maybe the founder's own voicemail");
  assert.equal(call({}).status, "ended");
  assert.equal(call({ status: "no-answer" }).status, "missed");
  assert.equal(call({ status: "in-progress" }).status, "ongoing");
  // Call me first: the founder's phone, then the customer
  const first = call({ direction: "outbound-api", from: US, to: "+31612345678" }, [leg({ from: US, to: THEM })]);
  assert.deepEqual([first.out, first.number, first.with, first.status], [true, US, THEM, "answered"]);
  const web = call({ from: "client:founder", to: "" }, [leg({ from: US, to: THEM, status: "busy" })]);
  assert.deepEqual([web.out, web.number, web.with, web.status], [true, US, THEM, "missed"]);
  assert.equal(pageCursor("2026-12-01T10:00:00.000Z|x'"), undefined);
});

await test("phone and deletePhone: both regions in one list, page by page; a delete goes to the phone app, the recordings, the legs and the record; Twilio down is said, never an empty list", async () => {
  resetAppCompanyBurst();
  for (const m of ["0080_phone", "0219_phone_ireland", "0226_phone_number_name"]) main.exec(readFileSync(`migrations/${m}.sql`, "utf8"));
  const AC = "AC" + "a".repeat(32);
  assert.deepEqual((await press("phone", [], { method: "GET" })).data, { items: [], numbers: [], names: {}, cursor: null }, "no phone");
  main.prepare("INSERT INTO phone_account (company_id, user_id, status, account_sid, auth_token_sealed, created_at, updated_at) VALUES ('c1', 'u1', 'active', ?, ?, 'x', 'x')").run(AC, await seal(SECRET, "c1", PHONE_AUTH_NAME, "us-token"));
  main.prepare("INSERT INTO phone_region (account_sid, auth_token_sealed, created_at) VALUES (?, ?, 'x')").run(AC, await seal(SECRET, AC, "phone:ie1-auth", "ie-token"));
  main.prepare("INSERT INTO phone_number (sid, company_id, number, country, type, app, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN1', 'c1', ?, 'US', 'local', 'line', 1, 'x', 'x', 'x')").run(US);
  const store: Record<string, any[]> = { us: [], ie: [] };
  for (let i = 0; i < INBOX_PAGE + 10; i++) store.us.push({ sid: sid("SM", i), direction: "inbound", from: THEM, to: US, body: `t${i}`, status: "received", date_created: when(3600_000 + i * 1000) });
  store.ie.push({ sid: sid("CA", 1), direction: "inbound", from: THEM, to: US, status: "completed", duration: "70", date_created: when(1000) });
  store.ie.push({ sid: sid("CA", 2), parent_call_sid: sid("CA", 1), direction: "outbound-dial", from: THEM, to: "+31612345678", status: "completed", duration: "60", date_created: when(900) });
  store.ie.push({ sid: sid("RE", 1), call_sid: sid("CA", 1) });
  let down = false;
  let suspended = false;
  const dropped: string[] = [];
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const at = url.hostname === "api.twilio.com" ? "us" : url.hostname === "api.dublin.ie1.twilio.com" ? "ie" : null;
    if (!at) return before(input, init);
    if (down) return new Response("no", { status: 503 });
    const [user, pass] = atob(req.headers.get("authorization")!.slice(6)).split(":");
    const own = user === AC && pass === `${at}-token`;
    if (suspended ? own || pass !== "main-token" : !own) return Response.json({ code: 20003, message: "not active" }, { status: 401 });
    const path = url.pathname.replace(`/2010-04-01/Accounts/${AC}/`, "");
    const kind = path.startsWith("Messages") ? "SM" : path.startsWith("Calls") ? "CA" : "RE";
    const one = /\/(\w+)\.json$/.exec(path)?.[1];
    if (one) {
      const i = store[at].findIndex((r) => r.sid === one);
      if (i < 0) return Response.json({ code: 20404, message: "gone" }, { status: 404 });
      if (req.method !== "DELETE") return Response.json(store[at][i]);
      store[at].splice(i, 1);
      dropped.push(one);
      return new Response(null, { status: 204 });
    }
    const size = Number(url.searchParams.get("PageSize"));
    // As Twilio: newest first, up to a day, a page at a time
    const upTo = url.searchParams.get("DateSent<") ?? url.searchParams.get("StartTime<");
    const from = Number(url.searchParams.get("Page") || 0);
    const rows = store[at].filter((r) => r.sid.startsWith(kind) && (!upTo || new Date(r.date_created).toISOString().slice(0, 10) <= upTo) && (!url.searchParams.get("ParentCallSid") || r.parent_call_sid === url.searchParams.get("ParentCallSid")) && (!url.searchParams.get("CallSid") || r.call_sid === url.searchParams.get("CallSid")));
    return Response.json({ [kind === "SM" ? "messages" : kind === "CA" ? "calls" : "recordings"]: rows.slice(from * size, (from + 1) * size), next_page_uri: rows.length > (from + 1) * size ? `${url.pathname}?${new URLSearchParams({ ...Object.fromEntries(url.searchParams), Page: String(from + 1) })}` : null });
  }) as typeof fetch;
  const told: any[] = [];
  const deliver = inboxCo.apps.deliverPhone;
  let appSays = 204;
  inboxCo.apps.deliverPhone = (async (app: string, env: string, r: any) => (told.push([app, env, r.path, r.body]), { status: appSays, contentType: "", body: "" })) as any;
  try {
    const one = (await press("phone", [], { method: "GET" })).data;
    assert.equal(one.items.length, INBOX_PAGE);
    assert.deepEqual([one.items[0].id, one.items[0].status, one.items[0].with, one.numbers], [sid("CA", 1), "answered", THEM, [US]]);
    assert.deepEqual(one.names, {}, "no name yet");
    main.prepare("UPDATE phone_number SET name = 'Support line' WHERE sid = 'PN1'").run();
    assert.deepEqual((await press("phone", [], { method: "GET" })).data.names, { [US]: "Support line" });
    const two = (await press("phone", [one.cursor], { method: "GET" })).data;
    const ids = [...one.items, ...two.items].map((x: any) => x.id);
    assert.deepEqual([ids.length, new Set(ids).size, two.cursor], [INBOX_PAGE + 11, INBOX_PAGE + 11, null]);
    // Paused: our main account reads it (Ireland's main token isn't set here: its own is asked, and refused)
    suspended = true;
    assert.equal((await press("phone", [], { method: "GET" })).status, 503);
    suspended = false;
    down = true;
    const no = await press("phone", [], { method: "GET" });
    assert.deepEqual([no.status, /didn't answer/.test(no.error)], [503, true]);
    down = false;
    for (const bad of ["SM1", "../Calls/" + sid("CA", 1), null, sid("RE", 1)]) assert.equal((await press("deletePhone", [bad])).status, 400);
    const d = await press("deletePhone", [sid("CA", 1)]);
    assert.deepEqual(d, { ok: true, data: { deleted: true, app: true } });
    assert.deepEqual(told, [["line", "production", "/phone/forget", "CallSid=" + sid("CA", 1)]]);
    assert.deepEqual(dropped, [sid("RE", 1), sid("CA", 2), sid("CA", 1)]);
    assert.deepEqual(store.ie, []);
    // A phone app that fails: nothing goes at Twilio, so it can be tried again
    appSays = 502;
    assert.match((await press("deletePhone", [sid("SM", 0)])).error, /phone app "line" didn't answer/);
    assert.ok(store.us.some((r) => r.sid === sid("SM", 0)));
    appSays = 404;
    assert.deepEqual((await press("deletePhone", [sid("SM", 0)])).data, { deleted: true, app: false });
    assert.equal((await press("deletePhone", [sid("SM", 0)])).status, 404, "gone");
    assert.deepEqual(audit().filter((r) => r.action === "deletePhone" && r.ok).map((r) => r.detail), [`id: ${sid("CA", 1)}`, `id: ${sid("SM", 0)}`]);
    // More than one read takes, the newest all WhatsApp's (not shown here): every other one still comes, once
    store.us = Array.from({ length: 1300 }, (_, i) => ({ sid: sid("SM", i), direction: "inbound", from: i < 250 ? "whatsapp:" + THEM : THEM, to: US, body: "x", status: "received", date_created: when(3600_000 + Math.floor(i / 3) * 1000) }));
    const seen: string[] = [];
    let cursor: string | null = null;
    let reads = 0;
    do {
      resetAppCompanyBurst();
      const r: any = await press("phone", cursor ? [cursor] : [], { method: "GET" });
      assert.equal(r.ok, true, JSON.stringify(r));
      seen.push(...r.data.items.map((x: any) => x.id));
      cursor = r.data.cursor;
    } while (cursor && ++reads < 60);
    assert.deepEqual([seen.length, new Set(seen).size, cursor], [1050, 1050, null]);
    // A sign-in code: the owner's page, never their AI
    store.us = [{ sid: sid("SM", 1), direction: "inbound", from: THEM, to: US, body: "Your code is 4821", status: "received", date_created: when(1000) }];
    assert.equal((await press("phone", [], { method: "GET" })).data.items[0].text, "Your code is 4821");
    assert.deepEqual([(await press("phone", [], { ai: true })).data.items[0].text, (await press("phone", [], { ai: true })).data.items[0].code], [null, true]);
  } finally {
    globalThis.fetch = before;
    inboxCo.apps.deliverPhone = deliver;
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
