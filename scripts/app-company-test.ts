// Tests for env.COMPANY (src/capabilities/hosting/app-company.ts, the
// binding; app-company-run.ts, its work in the company DO): an app with
// "auth": true gets it, others don't, a var or secret COMPANY is refused at
// deploy; who acts is the person the request's session (or the agent's
// proof) signs in, never a name the app passes: an owner, an admin and a
// member get in, a signed-in stranger, an app-made session, a forged or
// another app's or environment's cookie don't; a removal counts on the next
// call; only the app's own company (another company's cookie, or its
// member, refused); writes only from the app's own pages (Sec-Fetch-Site
// same-origin) or the agent's proof; the reads (files, a document's plain
// text, apps, domains, members, usage, overview); the writes with the MCP's
// rules: the earlier version to the trash, the outside-text mark, the log
// note "<email> via the app `admin`", the activity row (also for a refused
// write); file links bound to the person; the request itself refused as
// the argument. Worker apps really run (scripts/app-fakes.ts).
// Run: node scripts/check.mjs app-company
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { fakeCompany } from "./app-fakes";
import { appSessionSecret, sealForApp, signAgentProof } from "../src/capabilities/hosting/app-auth";
import { AppCompany, credsOf } from "../src/capabilities/hosting/app-company";
import { runAppCompany, callerOf } from "../src/capabilities/hosting/app-company-run";
import { DOC_REV_SQL } from "../src/platform/doc-store";
import { handleMcpFileLink, makeFileLink, FILE_LINK_PATH } from "../src/mcp/mcp-files";
import type { McpDeps } from "../src/mcp/mcp-tools";
import { readFileSync } from "node:fs";
import { fileObjects } from "./file-index-fakes";
import { APP_COMPANY_TOOL } from "../src/capabilities/hosting/app-company-run";
import { toolRole } from "../src/platform/tool-roles";
import RECIPE from "../skills/start-my-business/customer-login.md";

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
  CREATE TABLE company (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, slug TEXT, description TEXT, brand TEXT, created_at TEXT NOT NULL DEFAULT '2026-01-01T00:00:00Z',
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
main.exec(`CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT); INSERT INTO user_billing VALUES ('u1', 'active');`);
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

// The app: env.COMPANY as the request signs in; ?op= one call with the body's args
const ADMIN_APP = `import { handleAuth } from "./__openpolsia.js";
export default {
  async fetch(request, env) {
    const a = await handleAuth(request, env, { name: "Admin" });
    if (a) return a;
    const url = new URL(request.url);
    if (url.pathname === "/has") return Response.json({ company: typeof env.COMPANY });
    if (url.pathname === "/whole") { try { await env.COMPANY.as(request); return Response.json({}); } catch (e) { return Response.json({ thrown: String(e.message) }); } }
    const co = await env.COMPANY.as(request.headers);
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

/** A company with the admin app (and a plain one); env.COMPANY runs runAppCompany on its own DO state. */
async function company(companyId: string, slug: string, name: string) {
  const c = fakeCompany({ paid: true, companyId });
  c.sql.exec(DOC_REV_SQL);
  c.sql.exec("CREATE TABLE IF NOT EXISTS chat_message (id TEXT PRIMARY KEY, role TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'message', content TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL)");
  const deps: McpDeps & { apps: typeof c.apps } = { sql: c.sql, db: DB, env: { ...c.workerEnv, DB }, apps: c.apps, companyId, companySlug: slug, companyName: name, paid: true, onDataChange: () => {}, transact: (fn: any) => fn() };
  const reports: unknown[] = [];
  const door = { appCompanyCall: (app: string, env: any, creds: any, op: string, args: unknown[]) => runAppCompany(deps, { app, env, creds, op, args }), appEdgeReport: async (r: unknown) => (reports.push(r), {}) };
  c.hosts.exports.AppCompany = (o: { props: any }) => Object.assign(Object.create(AppCompany.prototype), { env: { COMPANY_DO: { idFromName: (n: string) => n, get: () => door } }, ctx: { props: o.props, waitUntil() {} } });
  c.write("apps/admin/index.js", ADMIN_APP);
  c.write("apps/admin/openpolsia.json", `{"auth": true}`);
  c.write("apps/plain/index.js", `export default { fetch: (r, env) => Response.json({ company: typeof env.COMPANY }) };`);
  c.write("FIRM.md", "# Acme\nWe make anvils.");
  c.write("plans/q1.md", "Ship the anvil.");
  for (const app of ["admin", "plain"]) {
    const out: any = await c.apps.deploy({ name: app, goLive: true }, slug);
    assert.equal(out.error, undefined, String(out.error));
  }
  return { ...c, deps, reports };
}
const c = await company("c1", "acme", "Acme");
const other = await company("c2", "other", "Other");
const SECRET = c.workerEnv.BETTER_AUTH_SECRET as string;

const keyOf = (o: { companyId?: string; app?: string; env?: "preview" | "production"; epoch?: number } = {}) => appSessionSecret(SECRET, o.companyId ?? "c1", o.app ?? "admin", o.env ?? "production", o.epoch ?? 0);
/** The helper's session cookie, as handleAuth's verified flows make it (src "platform") */
const session = async (email: string, o: { companyId?: string; app?: string; env?: "preview" | "production"; src?: string; key?: string } = {}) =>
  `__Host-op_session=${await sealForApp(o.key ?? (await keyOf(o)), "session", { user: { id: "g_x", email, name: null, picture: null, via: "google" }, exp: Date.now() + 3600_000, src: o.src ?? "platform" })}`;
const URL0 = "https://admin--acme.openpolsia.app";
async function ask(op: string, args: unknown[], o: { cookie?: string | null; email?: string; site?: string | null; agent?: string; app?: string; env?: "preview" | "production"; co?: typeof c } = {}) {
  const co = o.co ?? c;
  const headers = new Headers({ "content-type": "application/json" });
  const cookie = o.cookie !== undefined ? o.cookie : await session(o.email ?? OWNER, { companyId: co === other ? "c2" : "c1", env: o.env });
  if (cookie) headers.set("cookie", cookie);
  if (o.site !== null) headers.set("sec-fetch-site", o.site ?? "same-origin");
  if (o.agent) headers.set("x-openpolsia-agent", o.agent);
  const body = JSON.stringify({ args });
  const res = (await co.apps.serve(o.app ?? "admin", o.env ?? "production", new Request(`${URL0}/x?op=${op}`, { method: "POST", headers, body }))).response as Response;
  return { status: res.status, ...((await res.json()) as any) };
}
const audit = () => (main.prepare("SELECT actor_kind, actor_id, actor_label, via, action, detail, ok FROM company_audit ORDER BY id").all() as any[]).map((r) => ({ ...r }));
const notes = () => (c.sql.exec("SELECT content FROM chat_message ORDER BY created_at").toArray() as any[]).map((r) => String(r.content));

// ---------- The binding ----------

await test('"auth": true gives env.COMPANY; an app without it has none; a var or secret named COMPANY is refused with "auth"', async () => {
  assert.deepEqual(await ((await c.apps.serve("admin", "production", new Request(URL0 + "/has"))).response as Response).json(), { company: "object" });
  assert.deepEqual(await ((await c.apps.serve("plain", "production", new Request(URL0 + "/"))).response as Response).json(), { company: "undefined" });
  c.write("apps/bad/index.js", `export default { fetch: () => new Response("x") };`);
  c.write("apps/bad/openpolsia.json", `{"auth": true, "secrets": ["COMPANY"]}`);
  assert.match(String(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error), /sets AUTH_SECRET, AUTH_URL, COMPANY/);
  c.write("apps/bad/openpolsia.json", `{"auth": true, "vars": {"COMPANY": "x"}}`);
  assert.match(String(((await c.apps.deploy({ name: "bad" }, "acme")) as any).error), /env\.COMPANY .* is a name OpenPolsia sets itself/);
});

await test("as() takes the headers: a whole Request is refused (its body would be used up)", async () => {
  const res = (await c.apps.serve("admin", "production", new Request(URL0 + "/whole", { headers: { cookie: await session(OWNER) } }))).response as Response;
  assert.match((await res.json()).thrown, /takes request\.headers, not the request/);
  assert.deepEqual(credsOf({ Cookie: "a=1; __Host-op_session=v.s", "Sec-Fetch-Site": "same-origin" }), { session: "v.s", agent: null, site: "same-origin" });
});

await test("the skill's example (customer-login.md) runs as written: me, the files, FIRM.md, the apps; signed out: to the login", async () => {
  const snippet = [...RECIPE.matchAll(/```js\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => b.includes("env.COMPANY.as"))!;
  assert.ok(snippet, "the example is in the skill");
  c.write("apps/doc/index.js", `import { handleAuth } from "./__openpolsia.js";\nexport default { async fetch(request, env) { const a = await handleAuth(request, env, { name: "Admin" }); if (a) return a; const url = new URL(request.url);\n${snippet}\n} };`);
  c.write("apps/doc/openpolsia.json", `{"auth": true}`);
  const out: any = await c.apps.deploy({ name: "doc", goLive: true }, "acme");
  assert.equal(out.error, undefined, String(out.error));
  const res = (await c.apps.serve("doc", "production", new Request(URL0 + "/", { headers: { cookie: await session(MEMBER, { app: "doc" }) } }))).response as Response;
  const j = (await res.json()) as any;
  assert.deepEqual(j.me, { email: MEMBER, name: "Mia", role: "member" });
  assert.ok(j.files.includes("FIRM.md"));
  assert.equal(j.firm, "# Acme\nWe make anvils.");
  assert.ok(j.apps.some((a: any) => a.name === "admin" && a.state === "live"));
  const away = (await c.apps.serve("doc", "production", new Request(URL0 + "/"))).response as Response;
  assert.equal(away.status, 302);
  await c.apps.deleteApp("doc", "acme");
});

// ---------- Who acts ----------

await test("role scoping: the owner, an admin and a member get in with their own role; a signed-in stranger and nobody get null", async () => {
  for (const [email, role] of [[OWNER, "owner"], [ADMIN, "admin"], [MEMBER, "member"]]) {
    const out = await ask("me", [], { email });
    assert.equal(out.status, 200, JSON.stringify(out));
    assert.deepEqual(out.data, { email, name: email === OWNER ? "Fay" : email === ADMIN ? "Ada" : "Mia", role });
  }
  assert.deepEqual(await ask("me", [], { email: STRANGER }), { status: 401, co: null });
  assert.deepEqual(await ask("me", [], { cookie: null }), { status: 401, co: null });
  // The members tool's reads are for every member: the same answers for a member and the owner
  assert.deepEqual((await ask("members", [], { email: MEMBER })).data, (await ask("members", [], { email: OWNER })).data);
});

await test("only a session from the platform's verified flows: an app-made one, a forged one, another app's or environment's, an expired one: null", async () => {
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { src: "app" }) })).status, 401, "signIn's own session (no team)");
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { key: "guessed-key" }) })).status, 401, "forged");
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { app: "plain" }) })).status, 401, "another app's");
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { env: "preview" }) })).status, 401, "the preview's on production");
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { env: "preview" }), env: "preview" })).status, 200, "the preview's on the preview");
  const old = `__Host-op_session=${await sealForApp(await keyOf(), "session", { user: { email: OWNER }, exp: Date.now() - 1, src: "platform" })}`;
  assert.equal((await ask("me", [], { cookie: old })).status, 401, "expired");
  // The agent's proof (callApp) with a cookie for someone else: the proof counts, as in getUser
  const agent = await signAgentProof(SECRET, { companyId: "c1", app: "admin", env: "production", epoch: 0 }, { id: "e", email: MEMBER, name: "Mia" }, { method: "POST", url: URL0 + "/x?op=me", body: JSON.stringify({ args: [] }) });
  assert.equal((await ask("me", [], { agent, email: OWNER })).data.email, MEMBER);
  // A raised epoch (signOutUsers): the old cookie stops working
  c.apps.signOutUsers("admin", "preview");
  assert.equal((await ask("me", [], { cookie: await session(OWNER, { env: "preview" }), env: "preview" })).status, 401);
});

await test("a removal counts on the next call: a session from as() refuses once the person left", async () => {
  main.exec(`INSERT INTO company_member (company_id, user_id, role) VALUES ('c1', 'u4', 'member')`);
  const key = await keyOf();
  const creds = credsOf(new Headers({ cookie: await session(STRANGER), "sec-fetch-site": "same-origin" }));
  assert.equal(((await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "listFiles", args: [""] })) as any).ok, true);
  main.exec(`DELETE FROM company_member WHERE user_id = 'u4'`);
  assert.deepEqual(await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "listFiles", args: [""] }), { error: `${STRANGER} isn't in this company's team.`, status: 403 });
  assert.equal(await callerOf(key, { session: null, agent: null, site: null }), null);
});

await test("own company only: another company's cookie, and its owner's own session here, are refused; each company sees its own files", async () => {
  // c1's cookie on c2's admin app: another key
  assert.equal((await ask("me", [], { co: other, cookie: await session(OWNER, { companyId: "c1" }) })).status, 401);
  // c2's owner, signed in to c1's app: not in c1's team
  assert.equal((await ask("me", [], { email: OTHER_OWNER })).status, 401);
  other.write("secret-plan.md", "Other's plan");
  const mine = await ask("listFiles", [""], { email: OWNER });
  assert.ok(!mine.data.documents.some((d: any) => d.path === "secret-plan.md"));
  assert.ok((await ask("listFiles", [""], { co: other, email: OTHER_OWNER })).data.documents.some((d: any) => d.path === "secret-plan.md"));
});

await test("an app environment without sign-in: env.COMPANY's DO side refuses (409), as() throws", async () => {
  const creds = credsOf(new Headers({ cookie: await session(OWNER, { app: "plain" }) }));
  const out: any = await runAppCompany(c.deps, { app: "plain", env: "production", creds, op: "me", args: [] });
  assert.equal(out.status, 409);
  assert.match(out.error, /has no "auth": true/);
  assert.deepEqual(await runAppCompany(c.deps, { app: "admin", env: "production", creds, op: "deployApp", args: [] }), { error: "env.COMPANY has no deployApp.", status: 404 });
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

await test("writes only from the app's own pages: another site's request (same-site apps too) or none: refused and recorded; the agent's proof writes", async () => {
  main.exec("DELETE FROM company_audit");
  for (const site of ["same-site", "cross-site", "none", null]) {
    const out = await ask("writeFile", ["plans/q1.md", "Hacked"], { email: OWNER, site });
    assert.equal(out.status, 400, String(site));
    assert.match(out.error, /only from this app's own pages/);
  }
  assert.notEqual(c.sql.exec("SELECT content FROM document WHERE title = 'plans/q1.md'").toArray()[0].content, "Hacked");
  assert.equal((await ask("readFile", ["plans/q1.md"], { site: "cross-site" })).status, 200, "reads don't need it");
  assert.deepEqual(audit().map((r) => [r.action, r.ok]), [["writeFile", 0], ["writeFile", 0], ["writeFile", 0], ["writeFile", 0]]);
  const agent = await signAgentProof(SECRET, { companyId: "c1", app: "admin", env: "production", epoch: 0 }, { id: "e", email: ADMIN, name: "Ada" }, { method: "POST", url: URL0 + "/x?op=writeFile", body: JSON.stringify({ args: ["plans/agent.md", "By the agent"] }) });
  const out = await ask("writeFile", ["plans/agent.md", "By the agent"], { agent, cookie: null, site: null });
  assert.equal(out.status, 200, JSON.stringify(out));
  assert.equal(audit().at(-1).actor_label, ADMIN);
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
    assert.equal((await ask("uploadFile", ["reports/x.pdf", "x"], { site: "cross-site" })).status, 400);
    assert.equal(r2.objects.size, before, "nothing stored");
  } finally {
    c.deps.env = { ...c.workerEnv, DB } as any;
  }
});

await test("every call needs at most a member's role in the MCP's matrix (tool-roles.ts): nothing an admin or owner alone may see", async () => {
  for (const [op, tool] of Object.entries(APP_COMPANY_TOOL)) assert.equal(toolRole(tool, {}), "member", `${op} (${tool})`);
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
