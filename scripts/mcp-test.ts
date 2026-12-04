// Checks for MCP for outside agents (src/mcp.ts, src/mcp-oauth.ts,
// src/mcp-tools.ts): node scripts/check.mjs mcp. The real worker
// (src/worker.ts) with D1 on Node's SQLite (the migrations' tables, Better
// Auth's included) and the company DO's MCP methods on a fake company
// (app-fakes.ts). The official MCP SDK client runs the whole OAuth flow
// against it: discovery from the 401, dynamic client registration, PKCE,
// the consent page (Google sign-in is faked: a session made directly),
// the code exchange; then it lists and calls tools. Also refused: no token,
// an expired token, a refresh token used twice, a revoked grant, a company
// the user no longer owns, PKCE missing or plain, another resource, a
// cross-site consent post, a write tool with the Read preset; the limits,
// the log, the metrics, and a client ID metadata document.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import worker from "../src/worker";
import { fakeCompany } from "./app-fakes";
import { mcpContext, mcpRunTool, mcpToolList, type McpCaller } from "../src/mcp-tools";
import { TOOL_SCOPES, toolNamesFor } from "../src/llm-operator";
import { argsSummary, mcpMetrics, originAllowed, MCP_PROTOCOL_VERSIONS } from "../src/mcp";
import { listCompanyGrants, revokeCompanyGrants, redirectMatches, validRedirectUri, cleanName, MAX_GRANTS_PER_COMPANY } from "../src/mcp-oauth";
import { agentsHTML, AGENTS_SCRIPT } from "../src/pages/agents-panel";
import { b64url } from "../src/encode";

const ROOT = process.env.OP_ROOT || process.cwd();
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

// ---------- D1 on Node's SQLite ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const meta = () => ({
    changes: Number((db.prepare("SELECT changes() AS n").get() as any).n),
    last_row_id: Number((db.prepare("SELECT last_insert_rowid() AS n").get() as any).n)
  });
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => {
      const results = (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
      return { results, success: true, meta: meta() };
    },
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })) })
  });
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._exec());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    exec: async (q: string) => db.exec(q)
  } as unknown as D1Database;
}

const main = new DatabaseSync(":memory:");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, task_credits INTEGER DEFAULT 50, tasks_used INTEGER DEFAULT 0, subscription_status TEXT DEFAULT 'none');
`);
main.exec(readFileSync(join(ROOT, "migrations/0013_daily_caps.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0038_mcp.sql"), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const now = new Date().toISOString();
for (const [id, email] of [["u1", "founder@example.com"], ["u2", "other@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, now, now);
}
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?)`).run(now);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u2', 'Other Co', 'other', 'describe', ?)`).run(now);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const MCP_URL = ORIGIN + "/mcp";

// The session cookie Better Auth would set after Google sign-in
async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, now, now, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

// ---------- The company DO's MCP side, on fake companies ----------

const companies: Record<string, ReturnType<typeof fakeCompany>> = {};
for (const [id, slug, name] of [["c1", "acme", "Acme"], ["c2", "other", "Other Co"]]) {
  const co = fakeCompany({ companyId: id });
  co.write("Business Profile", `${name} sells things.`);
  companies[id] = co;
  (co as any).meta = { slug, name };
}
const doCalls: { company: string; caller: McpCaller; name?: string }[] = [];
function depsOf(id: string) {
  const co = companies[id];
  return { sql: co.sql, db: DB, apps: co.apps, companyId: id, companySlug: (co as any).meta.slug, companyName: (co as any).meta.name, paid: true };
}
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async (caller: McpCaller) => {
      doCalls.push({ company: id, caller });
      return mcpToolList(mcpContext(depsOf(id), caller));
    },
    mcpCall: async (caller: McpCaller, name: string, args: unknown) => {
      doCalls.push({ company: id, caller, name });
      return mcpRunTool(mcpContext(depsOf(id), caller), name, args);
    },
    fetch: async () => Response.json({})
  })
};

const env: any = {
  DB,
  COMPANY_DO,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret"
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
let ip = "203.0.113.1";
async function call(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", ip);
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0));
  return res;
}

// Outside fetches: only client ID metadata documents (served below)
const cimdDocs = new Map<string, unknown>();
globalThis.fetch = (async (input: any) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (cimdDocs.has(url)) return Response.json(cimdDocs.get(url));
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

// ---------- The client side ----------

const REDIRECT = "http://localhost:33418/callback";
class TestProvider implements OAuthClientProvider {
  client?: any;
  saved?: any;
  verifier = "";
  authUrl?: URL;
  constructor(public name = "Claude Code (check)") {}
  get redirectUrl() {
    return REDIRECT;
  }
  get clientMetadata() {
    return { client_name: this.name, redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" };
  }
  clientInformation() {
    return this.client;
  }
  saveClientInformation(c: any) {
    this.client = c;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(t: any) {
    this.saved = t;
  }
  redirectToAuthorization(u: URL) {
    this.authUrl = u;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    return this.verifier;
  }
}

const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function hiddenFields(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)) out[unescape(m[1])] = unescape(m[2]);
  return out;
}
const sameSite = (cookie: string, extra: Record<string, string> = {}) => ({ cookie, "sec-fetch-site": "same-origin", ...extra });
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM = { "content-type": "application/x-www-form-urlencoded" };

/** The founder's browser on the consent page: allow (or `choice`). */
async function consent(authUrl: URL | string, cookie: string, choice: Record<string, string> = {}): Promise<Response> {
  const page = await call(String(authUrl), { headers: { cookie } });
  assert.equal(page.status, 200, "consent page");
  const fields = hiddenFields(await page.text());
  return call(ORIGIN + "/oauth/consent", { method: "POST", headers: { ...sameSite(cookie), ...FORM }, body: form({ ...fields, company_id: "c1", preset: "read", decision: "allow", ...choice }) });
}
const codeOf = (res: Response) => new URL(res.headers.get("location")!).searchParams.get("code")!;

async function s256(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}
async function register(name = "raw client", redirectUris = [REDIRECT]) {
  const res = await call(ORIGIN + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: redirectUris }) });
  assert.equal(res.status, 201, "registered");
  return (await res.json()) as { client_id: string };
}
/** A whole flow without the SDK: register, consent, exchange. */
async function rawConnect(cookie: string, clientId?: string) {
  const id = clientId || (await register()).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(40)));
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: await s256(verifier), code_challenge_method: "S256", state: "st", resource: MCP_URL })) u.searchParams.set(k, v);
  const res = await consent(u, cookie);
  assert.equal(res.status, 302);
  const code = codeOf(res);
  const tok = await call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: id, code_verifier: verifier, resource: MCP_URL }) });
  assert.equal(tok.status, 200, "token exchange");
  const t = (await tok.json()) as { access_token: string; refresh_token: string };
  const grant = q(`SELECT id FROM mcp_grant ORDER BY created_at DESC, rowid DESC LIMIT 1`)[0].id as string;
  return { clientId: id, verifier, code, ...t, grant };
}
async function rpc(token: string, body: unknown, headers: Record<string, string> = {}) {
  return call(MCP_URL, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
}

const READ_TOOLS = [...TOOL_SCOPES.mcp_read].sort();
const founder = await sessionCookie("u1");

// ---------- The scope ----------

await test("mcp_read is exactly the plan's Read preset: no writes, sends, mail, bash or web", () => {
  assert.deepEqual(
    READ_TOOLS,
    ["appLogs", "appScriptRuns", "appUsage", "getAnalytics", "listApps", "listCards", "listSecrets", "listTasks", "listTrash", "queryAppDb", "readFile", "repoCloneLink", "repoHistory", "stripeEvents", "stripeStatus", "testApp", "whoami"]
  );
  assert.deepEqual(toolNamesFor("mcp_read"), READ_TOOLS);
  const all = toolNamesFor();
  for (const t of READ_TOOLS.filter((t) => t !== "whoami")) assert.ok(all.includes(t), `${t} is a real tool`);
  assert.ok(!all.includes("whoami"), "whoami is for MCP only, not the company AI");
  for (const t of ["writeFile", "deployApp", "promoteApp", "sendMail", "readMail", "listMail", "justBash", "webFetch", "webSearch", "decideCard", "requestSecret", "assignDomain", "updateCompany", "generateImage", "proposeCard", "createTask", "deleteApp"]) {
    assert.ok(!READ_TOOLS.includes(t), `no ${t}`);
  }
});

// ---------- Discovery ----------

await test("no token: 401 with WWW-Authenticate pointing to the protected resource metadata", async () => {
  const res = await call(MCP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`);
  const bad = await rpc("opat_nope", { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get("www-authenticate") || "", /error="invalid_token"/);
});

await test("metadata: protected resource (both paths) and authorization server", async () => {
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const prm = (await (await call(ORIGIN + p)).json()) as any;
    assert.equal(prm.resource, MCP_URL);
    assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  }
  const as = (await (await call(ORIGIN + "/.well-known/oauth-authorization-server")).json()) as any;
  assert.equal(as.issuer, ORIGIN);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.equal(as.registration_endpoint, ORIGIN + "/oauth/register");
  assert.equal(as.client_id_metadata_document_supported, true);
  assert.equal((await call(MCP_URL)).status, 405, "GET /mcp");
});

// ---------- The whole flow with the official SDK ----------

let sdk: { provider: TestProvider; client: Client } | null = null;
await test("the MCP SDK client: 401, registration, Google sign-in, consent, code exchange, then tools", async () => {
  const provider = new TestProvider();
  const first = new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch: call as typeof fetch });
  await assert.rejects(new Client({ name: "check", version: "1" }).connect(first), (e: unknown) => e instanceof UnauthorizedError);
  assert.ok(provider.client?.client_id, "registered dynamically");
  const authUrl = provider.authUrl!;
  assert.equal(authUrl.origin + authUrl.pathname, ORIGIN + "/oauth/authorize");
  assert.equal(authUrl.searchParams.get("resource"), MCP_URL);
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");

  // Not signed in: to Google, with the state cookie
  const signIn = await call(String(authUrl));
  assert.equal(signIn.status, 302);
  assert.equal(new URL(signIn.headers.get("location")!).host, "accounts.google.com");
  assert.ok(signIn.headers.getSetCookie().length > 0, "state cookie goes with the redirect");

  // Signed in: the consent page, never framed, only the founder's companies
  const page = await call(String(authUrl), { headers: { cookie: founder } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  const html = await page.text();
  assert.match(html, /Connect Claude Code \(check\)/);
  assert.match(html, /Sends you back to localhost:33418/);
  assert.match(html, /value="c1"/);
  assert.doesNotMatch(html, /value="c2"|Other Co/);
  assert.match(html, /can't change, send, deploy or delete/);

  const allowed = await consent(authUrl, founder);
  assert.equal(allowed.status, 302);
  const back = new URL(allowed.headers.get("location")!);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get("state"), authUrl.searchParams.get("state"));
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  await first.finishAuth(back.searchParams.get("code")!);
  assert.ok(provider.saved?.access_token && provider.saved?.refresh_token);
  assert.equal(provider.saved.expires_in, 3600);

  const client = new Client({ name: "check", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { authProvider: provider, fetch: call as typeof fetch }));
  assert.equal(client.getServerVersion()?.name, "openpolsia");
  assert.match(client.getInstructions() || "", /founder's own agent/);
  assert.match(client.getInstructions() || "", /"Acme"/);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), READ_TOOLS);
  const readFile = tools.find((t) => t.name === "readFile")!;
  assert.equal(readFile.inputSchema.type, "object");
  assert.ok((readFile.inputSchema.properties as any)?.id, "JSON schema from the tool's zod schema");
  sdk = { provider, client };
});

await test("tools/call: whoami, readFile, listApps; results are JSON text, nothing charged", async () => {
  const client = sdk!.client;
  const who = await client.callTool({ name: "whoami", arguments: {} });
  assert.equal(who.isError, false);
  const w = JSON.parse((who.content as any)[0].text);
  assert.equal(w.company.slug, "acme");
  assert.equal(w.company.name, "Acme");
  assert.equal(w.plan, "trial or paid");
  assert.equal(w.addresses.website, "https://acme.openpolsia.app");
  assert.equal(w.addresses.email, "acme@openpolsia.app");
  assert.equal(w.connection.client, "Claude Code (check)");
  const doc = w.documents.find((d: any) => d.title === "Business Profile");
  assert.ok(doc, "documents listed for readFile");
  const read = await client.callTool({ name: "readFile", arguments: { id: doc.id } });
  assert.match((read.content as any)[0].text, /Acme sells things/);
  const apps = await client.callTool({ name: "listApps", arguments: {} });
  assert.equal(apps.isError, false);
  const missing = await client.callTool({ name: "readFile", arguments: { id: "nope" } });
  assert.equal(missing.isError, true, "a tool's { error } is isError");
  const badArgs = await client.callTool({ name: "readFile", arguments: { id: 5 } });
  assert.equal(badArgs.isError, true, "bad arguments are isError");
  assert.ok(doCalls.every((c) => c.company === "c1" && c.caller.preset === "read" && c.caller.client === "Claude Code (check)"), "every call went to c1's DO");
  assert.equal(q(`SELECT COUNT(*) AS n FROM user_billing`)[0].n, 0, "no credits touched");
});

await test("mcp_read can't call a write tool; testApp is GET/HEAD only; a customer's clone link is refused", async () => {
  const client = sdk!.client;
  await assert.rejects(client.callTool({ name: "writeFile", arguments: { title: "x", content: "y" } }), /Unknown tool/);
  await assert.rejects(client.callTool({ name: "deployApp", arguments: { name: "site" } }), /Unknown tool/);
  await assert.rejects(client.callTool({ name: "sendMail", arguments: {} }), /Unknown tool/);
  const post = await client.callTool({ name: "testApp", arguments: { name: "site", path: "/", method: "POST", body: "x" } });
  assert.equal(post.isError, true);
  assert.match((post.content as any)[0].text, /GET or HEAD/);
  const link = await client.callTool({ name: "repoCloneLink", arguments: { repo: "x", for: "customer" } });
  assert.equal(link.isError, true);
  assert.match((link.content as any)[0].text, /only for \\"founder\\"|only for "founder"/);
});

await test("every tools/call is logged (secrets masked) and the grant shows as used", async () => {
  const rows = q(`SELECT * FROM mcp_call ORDER BY id`);
  assert.ok(rows.length >= 6, "calls logged");
  assert.ok(rows.every((r) => r.company_id === "c1" && r.client_name === "Claude Code (check)"));
  assert.ok(rows.some((r) => r.tool === "whoami" && r.ok === 1));
  assert.ok(rows.some((r) => r.tool === "writeFile" && r.ok === 0), "refused calls too");
  assert.equal(argsSummary({ apiKey: "sk_live_123", token: "x", nested: { password: "p" }, sql: "SELECT 1" }), '{"apiKey":"***","token":"***","nested":{"password":"***"},"sql":"SELECT 1"}');
  assert.ok(argsSummary({ text: "x".repeat(5000) }).length <= 301);
  const grants = await listCompanyGrants(DB, "c1");
  assert.equal(grants.length, 1);
  assert.equal(grants[0].client, "Claude Code (check)");
  assert.equal(grants[0].preset, "read");
  assert.ok(grants[0].lastUsedAt);
  const m = await mcpMetrics(DB);
  assert.ok(m.calls.some((c) => c.tool === "whoami" && c.calls >= 1));
  assert.equal(m.grants[0].made, 1);
});

// ---------- The protocol ----------

await test("protocol: versions, ping, notifications 202, unknown method, batches, bad Origin", async () => {
  const token = sdk!.provider.saved.access_token;
  const init = (v: string) => rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: v, capabilities: {}, clientInfo: { name: "x", version: "1" } } });
  for (const v of ["2025-03-26", "2025-06-18", "2025-11-25"]) assert.equal(((await (await init(v)).json()) as any).result.protocolVersion, v);
  assert.equal(((await (await init("2099-01-01")).json()) as any).result.protocolVersion, MCP_PROTOCOL_VERSIONS[0]);
  assert.deepEqual(((await (await rpc(token, { jsonrpc: "2.0", id: 2, method: "ping" })).json()) as any).result, {});
  assert.equal((await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
  assert.equal(((await (await rpc(token, { jsonrpc: "2.0", id: 3, method: "resources/list" })).json()) as any).error.code, -32601);
  assert.equal((await rpc(token, [{ jsonrpc: "2.0", id: 4, method: "ping" }])).status, 400);
  assert.equal((await rpc(token, { jsonrpc: "2.0", id: 5, method: "ping" }, { "mcp-protocol-version": "1999-01-01" })).status, 400);
  assert.equal((await rpc(token, { jsonrpc: "2.0", id: 6, method: "ping" }, { origin: "http://evil.example" })).status, 403);
  assert.equal((await rpc(token, { jsonrpc: "2.0", id: 7, method: "ping" }, { origin: "https://claude.ai" })).status, 200);
  assert.ok(originAllowed(null) && originAllowed("http://localhost:6274") && !originAllowed("null") && !originAllowed("http://192.168.1.2"));
});

await test("limits: 60 calls a minute, 3,000 a day per grant", async () => {
  const token = sdk!.provider.saved.access_token;
  const grant = q(`SELECT id FROM mcp_grant`)[0].id;
  const day = new Date().toISOString().slice(0, 10);
  const minute = new Date().toISOString().slice(11, 16);
  main.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, ?, 60)`).run(day, `mcp_min:${grant}:${minute}`);
  const r = (await (await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } })).json()) as any;
  // (the minute may have just turned: then the day's limit is checked below)
  if (new Date().toISOString().slice(11, 16) === minute) {
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /60 calls a minute/);
  }
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_min:%'`).run();
  main.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, ?, 3000)`).run(day, `mcp_day:${grant}`);
  const d = (await (await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "whoami", arguments: {} } })).json()) as any;
  assert.equal(d.result.isError, true);
  assert.match(d.result.content[0].text, /3000 calls a day/);
  main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_%'`).run();
});

// ---------- Refusals ----------

await test("an expired access token is refused; the refresh token rotates; a refresh token used twice revokes the grant", async () => {
  const { access_token, refresh_token, client_id } = { ...sdk!.provider.saved, client_id: sdk!.provider.client.client_id };
  main.prepare(`UPDATE mcp_token SET expires_at = 1 WHERE kind = 'access'`).run();
  const expired = await rpc(access_token, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get("www-authenticate") || "", /invalid_token/);
  const refresh = (rt: string) => call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "refresh_token", refresh_token: rt, client_id, resource: MCP_URL }) });
  const r1 = await refresh(refresh_token);
  assert.equal(r1.status, 200);
  const t2 = (await r1.json()) as any;
  assert.notEqual(t2.refresh_token, refresh_token, "rotated");
  assert.equal((await rpc(t2.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  const wrongResource = await call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id, resource: "https://evil.example/mcp" }) });
  assert.equal(((await wrongResource.json()) as any).error, "invalid_target");
  const reused = await refresh(refresh_token);
  assert.equal(reused.status, 400);
  assert.equal(((await reused.json()) as any).error, "invalid_grant");
  assert.equal((await rpc(t2.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "the whole grant stopped");
  assert.equal((await refresh(t2.refresh_token)).status, 400);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant`)[0].revoked_at);
  assert.equal((await listCompanyGrants(DB, "c1")).length, 0);
});

await test("a code works once (used again, its grant is revoked); PKCE verifier must match", async () => {
  const c = await rawConnect(founder);
  const again = await call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "authorization_code", code: c.code, redirect_uri: REDIRECT, client_id: c.clientId, code_verifier: c.verifier }) });
  assert.equal(((await again.json()) as any).error, "invalid_grant");
  assert.equal((await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);

  const id = (await register()).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(40)));
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: await s256(verifier), code_challenge_method: "S256" })) u.searchParams.set(k, v);
  const code = codeOf(await consent(u, founder));
  const wrong = await call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: id, code_verifier: "x".repeat(43) }) });
  assert.equal(((await wrong.json()) as any).error, "invalid_grant");
});

await test("PKCE missing or plain, another resource, a wrong redirect URI: refused before any consent", async () => {
  const id = (await register()).client_id;
  const authorize = (extra: Record<string, string>) => {
    const u = new URL(ORIGIN + "/oauth/authorize");
    for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: REDIRECT, state: "s1", ...extra })) u.searchParams.set(k, v);
    return call(String(u), { headers: { cookie: founder } });
  };
  // Said on a page, never by a redirect: no open redirector before consent
  const errorOf = async (res: Response) => {
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("location"), null);
    return (await res.text()).match(/\((invalid_\w+|unsupported_\w+)\)/)?.[1];
  };
  const challenge = await s256("v".repeat(50));
  assert.equal(await errorOf(await authorize({})), "invalid_request");
  assert.equal(await errorOf(await authorize({ code_challenge: "v".repeat(50), code_challenge_method: "plain" })), "invalid_request");
  assert.equal(await errorOf(await authorize({ code_challenge: challenge })), "invalid_request", "method must be given (S256)");
  assert.equal(await errorOf(await authorize({ code_challenge: challenge, code_challenge_method: "S256", resource: "https://evil.example/mcp" })), "invalid_target");
  assert.equal(await errorOf(await authorize({ code_challenge: challenge, code_challenge_method: "S256", response_type: "token" })), "unsupported_response_type");
  assert.equal((await authorize({ code_challenge: challenge, code_challenge_method: "S256", resource: MCP_URL })).status, 200);
  const elsewhere = await authorize({ code_challenge: challenge, code_challenge_method: "S256", redirect_uri: "https://evil.example/cb" });
  assert.equal(elsewhere.status, 400, "an unregistered redirect URI gets a page, not a redirect");
  assert.equal(elsewhere.headers.get("location"), null);
  const unknown = await call(ORIGIN + `/oauth/authorize?client_id=nope&redirect_uri=${encodeURIComponent(REDIRECT)}`, { headers: { cookie: founder } });
  assert.equal(unknown.status, 400);
  // A loopback redirect may use another port (RFC 8252)
  assert.equal((await authorize({ code_challenge: challenge, code_challenge_method: "S256", redirect_uri: "http://localhost:9999/callback" })).status, 200);
});

await test("consent: cross-site posts, forged fields and someone else's company are refused; Cancel says no", async () => {
  const id = (await register()).client_id;
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: await s256("w".repeat(50)), code_challenge_method: "S256", state: "s2" })) u.searchParams.set(k, v);
  const fields = hiddenFields(await (await call(String(u), { headers: { cookie: founder } })).text());
  const post = (headers: Record<string, string>, extra: Record<string, string> = {}) =>
    call(ORIGIN + "/oauth/consent", { method: "POST", headers: { ...FORM, ...headers }, body: form({ ...fields, company_id: "c1", preset: "read", decision: "allow", ...extra }) });
  assert.equal((await post({ cookie: founder, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post({ cookie: founder, origin: "https://evil.example" })).status, 403);
  const other = await post(sameSite(founder), { company_id: "c2" });
  assert.equal(other.status, 400);
  assert.match(await other.text(), /Pick one of your companies/);
  const forged = await post(sameSite(founder), { redirect_uri: "http://localhost:1/callback" });
  assert.equal(forged.status, 400, "fields that differ from the signed request");
  const preset = await post(sameSite(founder), { preset: "build" });
  assert.equal(preset.status, 400, "only Read exists in step 1");
  const stranger = await post(sameSite(await sessionCookie("u2")));
  assert.equal(stranger.status, 400, "another user's session doesn't match the signature");
  assert.equal((await post({ "sec-fetch-site": "same-origin" })).status, 401, "signed out");
  const cancel = await post(sameSite(founder), { decision: "deny" });
  assert.equal(new URL(cancel.headers.get("location")!).searchParams.get("error"), "access_denied");
});

await test("revoking on the dashboard stops the tokens at once (owner, same-origin only)", async () => {
  const c = await rawConnect(founder);
  assert.equal((await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  const path = `${ORIGIN}/api/company/c1/mcp/grants/${c.grant}/revoke`;
  assert.equal((await call(path, { method: "POST", headers: { cookie: founder, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await call(path.replace("/c1/", "/c2/"), { method: "POST", headers: sameSite(founder) })).status, 404, "not the founder's company");
  assert.equal((await call(path, { method: "POST", headers: sameSite(await sessionCookie("u2")) })).status, 404, "another user");
  assert.equal((await call(path, { method: "POST", headers: sameSite(founder) })).status, 200);
  assert.equal((await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  const refreshed = await call(ORIGIN + "/oauth/token", { method: "POST", headers: FORM, body: form({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.clientId }) });
  assert.equal(refreshed.status, 400);
});

await test("a company the user no longer owns: refused and the grant revoked; deleting a company revokes its grants", async () => {
  const c = await rawConnect(founder);
  main.prepare(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`).run();
  const res = await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } });
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`).run();
  assert.equal(res.status, 401);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, c.grant)[0].revoked_at, "revoked for good");
  assert.equal((await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "also after the owner is back");

  const d = await rawConnect(founder);
  await revokeCompanyGrants(DB, "c1");
  assert.equal((await rpc(d.access_token, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
  assert.equal((await listCompanyGrants(DB, "c1")).length, 0);
});

await test(`at most ${MAX_GRANTS_PER_COMPANY} active grants per company`, async () => {
  for (let i = 0; i < MAX_GRANTS_PER_COMPANY; i++) {
    main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, 'u1', 'c1', 'read', 'x', 'x', ?)`).run(`fill${i}`, now);
  }
  const id = (await register()).client_id;
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: await s256("z".repeat(50)), code_challenge_method: "S256" })) u.searchParams.set(k, v);
  const res = await consent(u, founder);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /10 connected agents/);
  main.prepare(`DELETE FROM mcp_grant WHERE id LIKE 'fill%'`).run();
});

await test("client registration: checked redirect URIs, rate-limited per IP address", async () => {
  ip = "198.51.100.7";
  const bad = await call(ORIGIN + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
  assert.equal(bad.status, 400);
  let last = 0;
  for (let i = 0; i < 25 && last !== 429; i++) {
    last = (await call(ORIGIN + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).status;
  }
  assert.equal(last, 429);
  ip = "203.0.113.1";
  assert.ok(validRedirectUri("https://claude.ai/api/mcp/auth_callback") && validRedirectUri("http://127.0.0.1:5000/cb") && validRedirectUri("cursor://anysphere.cursor-retrieval/oauth/callback"));
  assert.ok(!validRedirectUri("http://example.com/cb") && !validRedirectUri("javascript:alert(1)") && !validRedirectUri("https://a.example/cb#x"));
  assert.ok(redirectMatches(["http://localhost:1234/cb"], "http://localhost:5678/cb") && !redirectMatches(["http://localhost:1234/cb"], "http://localhost:5678/other"));
  assert.ok(!redirectMatches(["https://a.example/cb"], "https://a.example/cb2"));
  assert.equal(cleanName("Evil‮Name\n<b>"), "Evil Name <b>");
});

await test("a client ID metadata document: the https client_id is fetched, checked and shown with its host", async () => {
  const cid = "https://agent.example.org/oauth/metadata.json";
  cimdDocs.set(cid, { client_id: cid, client_name: "Example Agent", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
  const c = await rawConnect(founder, cid);
  const list = (await (await rpc(c.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
  assert.deepEqual(list.result.tools.map((t: any) => t.name).sort(), READ_TOOLS);
  assert.equal(q(`SELECT client_name FROM mcp_grant WHERE id = ?`, c.grant)[0].client_name, "Example Agent");
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: cid, redirect_uri: REDIRECT, code_challenge: await s256("y".repeat(50)), code_challenge_method: "S256" })) u.searchParams.set(k, v);
  assert.match(await (await call(String(u), { headers: { cookie: founder } })).text(), /From agent\.example\.org/);
  // A document that names another client_id is refused
  const liar = "https://liar.example.org/meta.json";
  cimdDocs.set(liar, { client_id: "https://other.example.org/meta.json", client_name: "Liar", redirect_uris: [REDIRECT] });
  u.searchParams.set("client_id", liar);
  assert.equal((await call(String(u), { headers: { cookie: founder } })).status, 400);
});

await test("Connected agents: server and browser render the same HTML, escaped", () => {
  const render = new Function(AGENTS_SCRIPT + "; return renderAgents;")() as (g: unknown) => string;
  const grants = [
    { id: "g1", client: 'Claude <script>"x"', preset: "read", createdAt: now, lastUsedAt: now },
    { id: "g2", client: "Cursor", preset: "read", createdAt: now, lastUsedAt: null }
  ];
  for (const g of [grants, []]) assert.equal(render(g), agentsHTML(g));
  assert.doesNotMatch(agentsHTML(grants), /<script>/);
  assert.match(agentsHTML([]), /claude mcp add --transport http openpolsia https:\/\/openpolsia\.com\/mcp/);
  assert.equal(agentsHTML(undefined), "");
});

for (const co of Object.values(companies)) co.cleanup?.();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
