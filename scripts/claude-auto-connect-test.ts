// Claude's auto-connect for a company's team (src/mcp/auto-connect.ts,
// src/platform/claude-org.ts, migration 0162): node scripts/check.mjs
// claude-auto-connect. The real worker, every migration on Node's SQLite, a
// fake company DO, and a fake Claude: an issuer with its discovery document
// and keys, and assertions signed with them. Covered: nothing while EMA_FROM
// is empty; turning it on (the owner only, a proven domain, the confirm link,
// its own passkey check, never in the chat, the customer-data tick); the happy
// path; a refusal for each check of an assertion; whose company and whose
// account a token reaches; who was removed; off, a lost domain and a handover
// in the middle of a token; a later sign-in of the same address; the page,
// the docs, the account's export and deletion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { AUTO_ACCOUNT_TOOLS, AUTO_CLIENT_ID, CLAUDE_CLIENT_ID, ID_JAG_PROFILE, JWT_BEARER, KEYS_COOLDOWN_MS, forgetIssuerKeys } from "../src/mcp/auto-connect";
import { ACCOUNT_TOOL_NAMES, accountTools } from "../src/mcp/mcp-account";
import { listedTools } from "../src/mcp/tool-surface";
import { pruneMcpAuth } from "../src/mcp/mcp-oauth";
import { autoConnectHolds, autoConnectOn, cleanIssuer, domainProblem, isBlocked, provenDomains, pruneAutoConnect } from "../src/platform/claude-org";
import { addConfirmation, seenOf } from "../src/platform/confirmations";
import { attestText, setCustomerData } from "../src/platform/customer-data";
import { createAuth, emailLinkAuth, googleSignInRedirect } from "../src/platform/auth";
import { deleteAccount, buildExport } from "../src/platform/account";
import { fileObjects, withFileIndex } from "./file-index-fakes";
import { stepupFor } from "./stepup-fake";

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

// ---------- D1 on Node's SQLite (as in members-test.ts) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync): D1Database {
  const meta = () => ({ changes: Number((db.prepare("SELECT changes() AS n").get() as any).n), last_row_id: 0 });
  const stmt = (q: string, args: any[] = []): any => ({
    bind: (...a: unknown[]) => stmt(q, a.map(conv)),
    first: async (col?: string) => {
      const r = (db.prepare(q).all(...args) as any[])[0];
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), success: true, meta: meta() }),
    run: async () => {
      const r = db.prepare(q).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _exec: () => {
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
        const r = db.prepare(q).run(...args);
        return { results: [], meta: { changes: Number(r.changes), last_row_id: 0 } };
      }
      return { results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: meta() };
    }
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
const MIGRATIONS = join(ROOT, "migrations");
const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
for (const f of files) if (f < "0162") main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const nowIso = new Date().toISOString();
const addUser = (id: string, email: string) => run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, id, email, nowIso, nowIso);
const addCompany = (id: string, owner: string, name: string) => run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`, id, owner, name, name.toLowerCase().replace(/\W+/g, "-"), nowIso);
for (const [id, email] of [["u1", "owner@acme-care.com"], ["u2", "ada@acme-care.com"], ["u3", "max@acme-care.com"], ["u4", "rival@rival-shop.com"], ["u5", "left@acme-care.com"]]) addUser(id, email);
addCompany("c1", "u1", "Acme Care");
addCompany("c2", "u1", "Secret Beta");
addCompany("c3", "u2", "Adas Own");
addCompany("c4", "u4", "Rival");
// Ada is an admin of Acme, Max a member; "left" joined once by an invite and was removed before 0162
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', ?), ('c1', 'u3', 'member', ?)`, nowIso, nowIso);
run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i1', 'h1', 'c1', 'Left+old@acme-care.com', 'member', 'u1', ?, 1, 1, 'u5'), ('i2', 'h2', 'c1', 'max@acme-care.com', 'member', 'u1', ?, 1, 1, 'u3')`, nowIso, nowIso);
for (const f of files) if (f >= "0162") main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));

const proveMail = (company: string, domain: string) => run(`INSERT INTO mail_domain (domain, company_id, status, created_at, verified_at) VALUES (?, ?, 'verified', ?, ?)`, domain, company, nowIso, nowIso);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const RESOURCE = ORIGIN + "/mcp";
const ORG = "https://identity.anthropic.com/issuers/iss_acme";
const OTHER_ORG = "https://identity.anthropic.com/issuers/iss_rival";

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`, crypto.randomUUID(), new Date(Date.now() + 7 * 86400_000).toISOString(), token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}
/** A connection this user signed in for */
function connect(userId: string): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + "abcdefghijk";
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`, grant, userId, nowIso);
  run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`, createHash("sha256").update("mcp:" + token).digest("hex"), grant, RESOURCE, Date.now() + 3600_000, Date.now());
  return { token, grant };
}

const doCalls: { company: string; name: string; caller: any }[] = [];
const notes: { company: string; text: string }[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (caller: any, name: string) => {
      doCalls.push({ company: id, name, caller });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], isError: false };
    },
    mcpAppData: async () => ({ cards: [] }),
    mcpAccountNote: async () => {},
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    teamLinksOff: async () => ({}),
    forgetPerson: async () => 0,
    fetch: async () => Response.json({ ok: true })
  })
};
const env: any = { DB, COMPANY_DO: withFileIndex(COMPANY_DO as any, fileObjects(DB)), BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "s", RESEND_API_KEY: "re_test", EMA_FROM: "" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}

// ---------- A fake Claude: issuers, their documents and keys ----------

const ec = await generateKeyPair("ES256", { extractable: true });
const ec2 = await generateKeyPair("ES256", { extractable: true });
const rsa = await generateKeyPair("RS256", { extractable: true });
const jwkOf = async (k: CryptoKey, kid: string, alg: string): Promise<JWK> => ({ ...(await exportJWK(k)), kid, alg, use: "sig" });
let KEYS: JWK[] = [await jwkOf(ec.publicKey, "k1", "ES256"), await jwkOf(rsa.publicKey, "r1", "RS256")];
const asked: string[] = [];
/** Another answer for one of the issuer's addresses */
let odd: Record<string, () => Response> = {};
let googleIdToken = "";
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("https://identity.anthropic.com/")) {
    asked.push(url);
    assert.equal(init?.redirect, "manual", "redirects are never followed");
    if (odd[url]) return odd[url]();
    const doc = url.match(/^(https:\/\/identity\.anthropic\.com\/issuers\/[^/]+)\/\.well-known\/openid-configuration$/);
    if (doc) return Response.json({ issuer: doc[1], jwks_uri: `${doc[1]}/jwks.json` }, { headers: { "cache-control": "public, max-age=3600" } });
    if (/\/issuers\/[^/]+\/jwks\.json$/.test(url)) return Response.json({ keys: KEYS });
  }
  if (url.startsWith("https://api.resend.com/")) return Response.json({ id: "m1" });
  if (url === "https://oauth2.googleapis.com/token" && googleIdToken) return Response.json({ access_token: "ya29.t", id_token: googleIdToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  asked.push(url);
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const sec = () => Math.floor(Date.now() / 1000);
/** An assertion as Claude signs them (its docs' example); o changes it */
async function assertion(o: { claims?: Record<string, unknown>; header?: Record<string, unknown>; key?: CryptoKey | Uint8Array } = {}): Promise<string> {
  const claims: Record<string, unknown> = {
    iss: ORG, sub: "opaque-sub", email: "new.person@acme-care.com", aud: [ORIGIN], client_id: CLAUDE_CLIENT_ID, resource: RESOURCE, scope: "full", iat: sec(), exp: sec() + 45, jti: crypto.randomUUID(), ...o.claims
  };
  for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
  const header: any = { alg: "ES256", typ: "oauth-id-jag+jwt", kid: "k1", ...o.header };
  for (const k of Object.keys(header)) if (header[k] === undefined) delete header[k];
  return new SignJWT(claims as any).setProtectedHeader(header).sign((o.key ?? ec.privateKey) as any, { crit: { odd: true } } as any);
}
async function exchange(jwt: string, o: { params?: Record<string, string | undefined>; origin?: string; headers?: Record<string, string> } = {}) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries({ grant_type: JWT_BEARER, assertion: jwt, client_id: CLAUDE_CLIENT_ID, scope: "full", resource: (o.origin ?? ORIGIN) + "/mcp", ...o.params })) if (v !== undefined) p.set(k, v);
  const res = await call((o.origin ?? ORIGIN) + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...o.headers }, body: p.toString() });
  return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as any };
}
const GENERIC = "The assertion isn't valid here.";
const tokens = () => Number(q(`SELECT COUNT(*) AS n FROM mcp_token`)[0].n);
const users = () => Number(q(`SELECT COUNT(*) AS n FROM "user"`)[0].n);
/** Refused as any other broken assertion: no token, nobody made, no reason given */
async function refused(what: string, jwt: string | Promise<string>, o: Parameters<typeof exchange>[1] = {}, error = "invalid_grant") {
  const before = [tokens(), users()];
  const r = await exchange(await jwt, o);
  assert.equal(r.body.error, error, `${what}: ${JSON.stringify(r.body)}`);
  assert.ok(r.status >= 400 && r.status < 500, what);
  if (error === "invalid_grant") assert.equal(r.body.error_description, GENERIC, `${what}: says no more`);
  assert.deepEqual([tokens(), users()], before, `${what}: nothing made`);
}
async function token(email: string, claims: Record<string, unknown> = {}): Promise<string> {
  const r = await exchange(await assertion({ claims: { email, ...claims } }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.access_token;
}

let rpcId = 1;
async function rpc(tok: string, method: string, params: Record<string, unknown> = {}) {
  run(`DELETE FROM daily_cap WHERE kind LIKE 'mcp_min:%' OR kind LIKE 'mcp_start:%'`);
  return call(RESOURCE, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
}
async function tool(tok: string, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(tok, "tools/call", { name, arguments: args });
  const r: any = await res.json();
  assert.ok(r.result, `${res.status} ${JSON.stringify(r)}`);
  let data: any = r.result.content[0].text;
  try {
    data = JSON.parse(data);
  } catch {}
  return { isError: !!r.result.isError, data, text: r.result.content.map((c: any) => c.text).join("\n") };
}
const works = async (tok: string) => (await rpc(tok, "ping")).status === 200;
const post = (cookie: string, body: string, headers: Record<string, string> = {}) => ({ method: "POST", headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers }, body });
const cfRow = (id: string) => q(`SELECT * FROM confirmation WHERE id = ?`, id)[0];
/** The owner's click on the confirm page, with (or without) the passkey check for it alone */
async function confirm(id: string, o: { userId?: string; step?: "own" | "batch" | "none"; attest?: boolean; decision?: string } = {}) {
  const userId = o.userId ?? "u1";
  let cookie = await sessionCookie(userId);
  if (o.step !== "none") cookie += `; ${await stepupFor(main, SECRET, userId, o.step === "batch" ? {} : { purpose: id })}`;
  return call(`${ORIGIN}/approvals/${id}`, post(cookie, `decision=${o.decision ?? "approve"}&seen=${await seenOf(cfRow(id) as any)}${o.attest ? "&attest=1" : ""}`));
}
const live = () => q(`SELECT company_id, issuer, domain FROM claude_org_trust WHERE off_at IS NULL ORDER BY domain, company_id`);
const owner = connect("u1");
const ada = connect("u2");
const ON = "2026-12-01T00:00:00Z";

// ---------- Off ----------

await test("off (EMA_FROM empty, not a time, or later): not advertised, not taken, not in the tools, on the page or in the docs", async () => {
  proveMail("c1", "acme-care.com");
  for (const v of ["", "soon", "2999-01-01T00:00:00Z"]) {
    env.EMA_FROM = v;
    assert.equal(autoConnectOn(env), false, v);
    const meta: any = await (await call(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(meta.grant_types_supported, ["authorization_code", "refresh_token"]);
    assert.ok(!("authorization_grant_profiles_supported" in meta));
    const r = await exchange(await assertion());
    assert.ok(["invalid_client", "unsupported_grant_type"].includes(r.body.error), JSON.stringify(r.body));
  }
  run(`INSERT INTO mcp_client (client_id, client_name, redirect_uris, kind, created_at) VALUES (?, 'Claude', '["https://claude.ai/api/mcp/auth_callback"]', 'cimd', ?)`, CLAUDE_CLIENT_ID, nowIso);
  assert.equal((await exchange(await assertion())).body.error, "unsupported_grant_type");
  assert.equal(asked.length, 0, "nobody is asked for keys");
  const team = listedTools(accountTools()).find((t) => t.name === "manageTeam")!;
  assert.doesNotMatch(JSON.stringify(team), /autoConnect|letBackIn|claudeOrganisation/);
  assert.match(String((await tool(owner.token, "manageTeam", { action: "autoConnect", company: "acme-care" })).data.error), /action is one of "invite", "revoke", "remove", "role", "transfer", "cancelTransfer"\./);
  assert.match(String((await tool(owner.token, "members", { action: "autoConnect", company: "acme-care" })).data.error), /Invalid arguments|action:/);
  assert.equal((await call(`${ORIGIN}/api/company/c1/auto-connect`, post(await sessionCookie("u1"), `issuer=${ORG}&domain=acme-care.com`))).status, 404);
  assert.doesNotMatch(await (await call(`${ORIGIN}/dashboard/c1`, { headers: { cookie: await sessionCookie("u1") } })).text(), /Claude team/);
  assert.doesNotMatch(await (await call(`${ORIGIN}/docs`)).text(), /claude-team/);
  assert.equal(JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8")).env.prod.vars.EMA_FROM, "", "a deploy changes nothing");
});

await test("on: the metadata has the grant type and the ID-JAG profile; the rest as it was", async () => {
  env.EMA_FROM = ON;
  const meta: any = await (await call(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(meta.grant_types_supported, ["authorization_code", "refresh_token", JWT_BEARER]);
  assert.deepEqual(meta.authorization_grant_profiles_supported, [ID_JAG_PROFILE]);
  assert.ok(meta.token_endpoint_auth_methods_supported.includes("none"));
  assert.equal(meta.issuer, ORIGIN);
  assert.match(await (await call(`${ORIGIN}/docs`)).text(), /id="claude-team"[\s\S]*https:\/\/openpolsia\.com\/mcp[\s\S]*Claude-issued/);
});

// ---------- Turning it on ----------

await test("issuers and domains: only Claude's, exactly; only a domain of one's own", () => {
  assert.equal(cleanIssuer(`  ${ORG} `), ORG);
  for (const bad of ["http://identity.anthropic.com/issuers/iss_a", "https://identity.anthropic.com/issuers/iss_a/", "https://identity.anthropic.com/issuers/", "https://identity.anthropic.com/issuers/..", "https://identity.anthropic.com/agents", "https://identity.anthropic.com.evil.com/issuers/iss_a", "https://evil.com/issuers/iss_a", "https://x@identity.anthropic.com/issuers/iss_a", "https://identity.anthropic.com:444/issuers/iss_a", "https://identity.anthropic.com/issuers/a?b", "https://identity.anthropic.com/issuers/a#b", "https://acme.okta.com", "", null, 5]) assert.equal(cleanIssuer(bad), null, String(bad));
  assert.equal(domainProblem("acme-care.com"), null);
  for (const bad of ["gmail.com", "outlook.com", "icloud.com", "shop.acme-care.com", "co.uk", "com", "firmkit.cloud", "acme.openpolsia.app", "", "a b.com"]) assert.ok(domainProblem(bad), bad);
});

await test("proven means DNS: an address added without a proof, www only, another name in it, an app's customer's domain, a failed or someone else's email domain don't count", async () => {
  const add = (host: string, o: Record<string, unknown> = {}) => {
    const r: Record<string, unknown> = { hostname: host, company_id: "c4", token: "t", verified_at: nowIso, created_at: nowIso, env: "production", app_name: host.slice(0, 20), ...o };
    run(`INSERT INTO custom_domain (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...(Object.values(r) as any[]));
  };
  add("typed-only.com");
  add("www.only-www.com", { active_at: nowIso });
  add("shop.only-shop.com", { active_at: nowIso });
  add("an-apps-customer.com", { active_at: nowIso, added_by: "app" });
  add("gone-again.com", { active_at: nowIso, lapse_emailed_at: nowIso });
  run(`INSERT INTO mail_domain (domain, company_id, status, created_at) VALUES ('mail-pending.com', 'c4', 'pending', ?)`, nowIso);
  run(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('wild-new.com', 'c4', 't', ?, 'new', ?, ?), ('wild-txt.com', 'c4', 't', ?, 'txt', ?, ?)`, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
  add("live-apex.com", { active_at: nowIso });
  assert.deepEqual(await provenDomains(DB, "c4"), ["live-apex.com", "wild-txt.com"]);
  const rival = connect("u4");
  for (const domain of ["typed-only.com", "only-www.com", "an-apps-customer.com", "acme-care.com", "mail-pending.com", "gmail.com"]) {
    const r = await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain });
    assert.ok(r.isError, domain);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM confirmation`)[0].n, 0);
});

let ask = "";
await test("the tool: only the owner, and only a confirm link: an admin, a wrong issuer, an unproven and a public domain are refused", async () => {
  const on = { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" };
  assert.match((await tool(ada.token, "manageTeam", on)).data.error, /Only the owner/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, claudeOrganisation: "https://acme.okta.com" })).data.error, /exactly as Claude shows it/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, domain: "not-ours.com" })).data.error, /isn't proven/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, domain: "gmail.com" })).data.error, /Anyone can have an address/);
  assert.match((await tool(owner.token, "manageTeam", { action: "autoConnect", company: "acme-care" })).data.error, /claudeOrganisation/);
  const r = await tool(owner.token, "manageTeam", on);
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.waiting, true);
  assert.match(r.data.confirmUrl, /^https:\/\/openpolsia\.com\/approvals\/cf_/);
  assert.ok(!("confirmInChat" in r.data));
  ask = r.data.confirmationId;
  assert.deepEqual(live(), [], "nothing is on");
});

await test("never by the chat: decideApproval gives the link back, and with Confirm in the chat on there is no code for it", async () => {
  run(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'x', ?)`, nowIso);
  const again = await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" });
  assert.equal(again.data.confirmationId, ask, "the same ask");
  assert.doesNotMatch(again.text, /confirmInChat/);
  const r = await tool(owner.token, "decideApproval", { id: ask, decision: "approve", company: "acme-care" });
  assert.match(r.text, /Not approved here: only the founder confirms this/);
  assert.equal((await tool(owner.token, "confirmAction", { code: "abcdefgh" })).isError, true);
  assert.equal(q(`SELECT COUNT(*) AS n FROM confirm_chat_code`)[0].n, 0);
  assert.deepEqual(live(), []);
  assert.equal(cfRow(ask).status, "pending");
  run(`DELETE FROM confirm_in_chat`);
});

await test("the confirm: the page says which organisation and domain; a batch's passkey check isn't enough, nor another account; with its own it is on", async () => {
  const html = await (await call(`${ORIGIN}/approvals/${ask}`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(html.includes(ORG) && html.includes("Addresses at: acme-care.com"));
  assert.match(html, /joins as a member and sees the documents/);
  for (const step of ["none", "batch"] as const) {
    const r = await confirm(ask, { step });
    assert.match(r.headers.get("location") || "", /^\/approvals\/verify\?next=/, step);
  }
  assert.equal((await confirm(ask, { userId: "u2" })).status, 404);
  assert.deepEqual(live(), []);
  assert.match((await confirm(ask)).headers.get("location") || "", /\?done=/);
  assert.equal(cfRow(ask).status, "approved", cfRow(ask).result);
  assert.deepEqual(live(), [{ company_id: "c1", issuer: ORG, domain: "acme-care.com" }]);
  const audit = q(`SELECT actor_id, detail FROM company_audit WHERE company_id = 'c1' AND action = 'autoConnect.on'`);
  assert.equal(audit.length, 1);
  assert.deepEqual([audit[0].actor_id, JSON.parse(audit[0].detail).claudeOrganisation], ["u1", ORG]);
});

// ---------- The happy path ----------

let newTok = "";
await test("a new colleague: an access token for an hour, no refresh token, a member of that one company, an account of their own; in the activity and their connected agents", async () => {
  forgetIssuerKeys();
  const r = await exchange(await assertion({ claims: { email: "New.Person@Acme-Care.com" } }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.cache, "no-store");
  assert.deepEqual(Object.keys(r.body).sort(), ["access_token", "expires_in", "scope", "token_type"]);
  assert.equal(r.body.expires_in, 3600);
  newTok = r.body.access_token;
  const [u] = q(`SELECT id, email, emailVerified FROM "user" WHERE lower(email) = 'new.person@acme-care.com'`);
  assert.deepEqual([u.email, u.emailVerified], ["new.person@acme-care.com", 1]);
  assert.deepEqual(q(`SELECT company_id, role, invited_by FROM company_member WHERE user_id = ?`, u.id), [{ company_id: "c1", role: "member", invited_by: "u1" }]);
  for (const t of ["account", "session"]) assert.equal(q(`SELECT COUNT(*) AS n FROM "${t}" WHERE "userId" = ?`, u.id)[0].n, 0, `no ${t}`);
  const [g] = q(`SELECT * FROM mcp_grant WHERE user_id = ?`, u.id);
  assert.deepEqual([g.client_id, g.client_name, g.company_id], [AUTO_CLIENT_ID, "Claude (auto-connect, acme-care)", "c1"]);
  const act = q(`SELECT action, via, detail, actor_label FROM company_audit WHERE actor_id = ?`, u.id);
  assert.deepEqual(act.map((a) => [a.action, a.via, a.actor_label]), [["autoConnect.join", "Claude", "new.person@acme-care.com"]]);
  assert.deepEqual(JSON.parse(act[0].detail), { claudeOrganisation: ORG, role: "member" });
  assert.ok(notes.some((n) => n.company === "c1" && n.text === "new.person@acme-care.com joined as a member, through the Claude organisation iss_acme."));
  // It works, as a member
  const who = await tool(newTok, "whoami");
  assert.equal(who.isError, false);
  assert.deepEqual([doCalls.at(-1)!.company, doCalls.at(-1)!.caller.role], ["c1", "member"]);
  const list = await tool(newTok, "listCompanies");
  assert.deepEqual(list.data.companies.map((c: any) => c.slug), ["acme-care"]);
  assert.ok(!("plan" in list.data));
  // The next hour: the same person, the same connection
  await token("new.person@acme-care.com");
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_grant WHERE user_id = ?`, u.id)[0].n, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE actor_id = ? AND action LIKE 'autoConnect%'`, u.id)[0].n, 1);
  // The daily cron leaves it (it has no refresh token)
  run(`UPDATE mcp_grant SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`, g.id);
  run(`UPDATE mcp_token SET expires_at = 0 WHERE grant_id = ?`, g.id);
  await pruneMcpAuth(DB);
  await pruneAutoConnect(DB);
  assert.equal(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, g.id)[0].revoked_at, null);
  newTok = await token("new.person@acme-care.com");
});

await test("RS256, aud as a string, no resource parameter, a trailing slash, our own id as tenant: fine too", async () => {
  assert.equal((await exchange(await assertion({ header: { alg: "RS256", kid: "r1" }, key: rsa.privateKey }))).status, 200);
  assert.equal((await exchange(await assertion({ claims: { aud: ORIGIN } }), { params: { resource: undefined } })).status, 200);
  assert.equal((await exchange(await assertion({ claims: { resource: "https://OpenPolsia.com:443/mcp/" } }))).status, 200);
  for (const t of ["", "c1", "acme-care"]) assert.equal((await exchange(await assertion({ claims: { aud_tenant: t } }))).status, 200, t);
  for (const scope of [undefined, "read write"]) assert.equal((await exchange(await assertion({ claims: { scope } }))).status, 200);
});

// ---------- A refusal for each check ----------

await test("the header: another type, no signature, HMAC, another alg, no key id, crit; a key in the header is ignored", async () => {
  for (const typ of ["JWT", "at+jwt", "oauth-wag+jwt", undefined]) await refused(`typ ${typ}`, assertion({ header: { typ } }));
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const claims = JSON.parse(Buffer.from((await assertion()).split(".")[1], "base64url").toString());
  for (const alg of ["none", "None", "nOnE"]) await refused(alg, `${b({ alg, typ: "oauth-id-jag+jwt", kid: "k1" })}.${b(claims)}.`);
  // HMAC with the public key as the secret
  await refused("HS256", assertion({ header: { alg: "HS256" }, key: new TextEncoder().encode(JSON.stringify(KEYS[0])) }));
  const es384 = await generateKeyPair("ES384", { extractable: true });
  await refused("ES384", assertion({ header: { alg: "ES384" }, key: es384.privateKey }));
  await refused("no kid", assertion({ header: { kid: undefined } }));
  await refused("crit", assertion({ header: { crit: ["odd"], odd: 1 } }));
  const own = await jwkOf(ec2.publicKey, "k1", "ES256");
  asked.length = 0;
  await refused("its own key", assertion({ header: { jwk: own, jku: "https://evil.com/jwks.json" }, key: ec2.privateKey }));
  assert.ok(!asked.some((u) => u.includes("evil")), "never fetched");
  for (const junk of ["", "x", "a.b.c", "x".repeat(7000)]) assert.ok((await exchange(junk)).status >= 400);
});

await test("the issuer: one nobody trusts (also one that differs a little), another host; nobody asks such an issuer for keys", async () => {
  asked.length = 0;
  for (const iss of [OTHER_ORG, ORG + "2", ORG + "/", ORG.toUpperCase(), "https://identity.anthropic.com/agents", "https://identity.anthropic.com.evil.com/issuers/iss_acme", "https://evil.com/issuers/iss_acme", "http://identity.anthropic.com/issuers/iss_acme", undefined, [ORG]]) await refused(`iss ${iss}`, assertion({ claims: { iss } }));
  assert.deepEqual(asked, []);
});

await test("the signature: another key, a changed claim, the other key's alg", async () => {
  await refused("another key", assertion({ key: ec2.privateKey }));
  const [h, , s] = (await assertion()).split(".");
  const changed = Buffer.from(JSON.stringify({ iss: ORG, sub: "x", email: "owner@acme-care.com", aud: [ORIGIN], client_id: CLAUDE_CLIENT_ID, resource: RESOURCE, iat: sec(), exp: sec() + 45, jti: "changed" })).toString("base64url");
  await refused("changed", `${h}.${changed}.${s}`);
  await refused("RS256 named, an EC key's id", assertion({ header: { alg: "RS256", kid: "k1" }, key: rsa.privateKey }));
  assert.equal(q(`SELECT COUNT(*) AS n FROM claude_org_jti WHERE id = ?`, createHash("sha256").update(`ema-jti:${ORG}\nchanged`).digest("hex"))[0].n, 0, "a forged one uses up no id");
});

await test("audience, client, resource, subject, email: each must be ours, exactly", async () => {
  for (const aud of ["https://firmkit.ai", ORIGIN + "/", RESOURCE, [ORIGIN, "https://evil.com"], [], undefined]) await refused(`aud ${aud}`, assertion({ claims: { aud } }));
  await refused("another client's assertion", assertion({ claims: { client_id: "https://evil.com/client.json" } }));
  await refused("no client_id", assertion({ claims: { client_id: undefined } }));
  for (const resource of [ORIGIN, "https://firmkit.ai/mcp", RESOURCE + "?ref=x", RESOURCE + "/x", [RESOURCE, "https://evil.com/mcp"], [], undefined]) await refused(`resource ${resource}`, assertion({ claims: { resource } }));
  await refused("resource parameter", assertion(), { params: { resource: "https://evil.com/mcp" } }, "invalid_target");
  for (const sub of ["", undefined]) await refused("sub", assertion({ claims: { sub } }));
  for (const email of [undefined, "", "acme-care.com", "a b@acme-care.com", "a@b@acme-care.com", "ówner@acme-care.com", ["owner@acme-care.com"]]) await refused(`email ${email}`, assertion({ claims: { email } }));
  await refused("email said to be unverified", assertion({ claims: { email_verified: false } }));
  for (const aud_tenant of ["c4", "rival", "c2", 5]) await refused(`tenant ${aud_tenant}`, assertion({ claims: { aud_tenant } }));
});

await test("the client at the endpoint: only Claude's own, as the public client it is", async () => {
  for (const params of [{ client_id: "https://evil.com/client.json" }, { client_id: undefined }, { client_secret: "s" }, { client_assertion: "x" }]) await refused(JSON.stringify(params), assertion(), { params: params as any }, "invalid_client");
  await refused("basic", assertion(), { headers: { authorization: "Basic eDp5" } }, "invalid_client");
  // An assertion for our other site's issuer, sent here and there
  const there = await exchange(await assertion({ claims: { aud: ["https://firmkit.ai"], resource: "https://firmkit.ai/mcp" } }), { origin: "https://firmkit.ai" });
  assert.equal(there.status, 200, "the host the request came to is the issuer");
  assert.equal((await rpc(there.body.access_token, "ping")).status, 401, "its token works only there");
});

await test("time: expired, from the future, no iat or exp, or living too long; a minute's skew is fine", async () => {
  await refused("expired", assertion({ claims: { iat: sec() - 200, exp: sec() - 61 } }));
  await refused("from the future", assertion({ claims: { iat: sec() + 120, exp: sec() + 160 } }));
  await refused("too long", assertion({ claims: { exp: sec() + 301 } }));
  await refused("a day", assertion({ claims: { iat: sec() - 86400, exp: sec() + 30 } }));
  for (const c of [{ iat: undefined }, { exp: undefined }, { exp: String(sec() + 45) }, { exp: sec() - 10, iat: sec() - 5 }, { nbf: sec() + 120 }]) await refused(JSON.stringify(c), assertion({ claims: c }));
  assert.equal((await exchange(await assertion({ claims: { iat: sec() - 90, exp: sec() - 45 } }))).status, 200);
  assert.equal((await exchange(await assertion({ claims: { iat: sec() + 45, exp: sec() + 90 } }))).status, 200);
});

await test("once: the same assertion again, also two at once; a jti is needed", async () => {
  const jwt = await assertion();
  assert.equal((await exchange(jwt)).status, 200);
  await refused("again", jwt);
  const two = await assertion();
  const both = await Promise.all([exchange(two), exchange(two)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  await refused("no jti", assertion({ claims: { jti: undefined } }));
  // (another issuer's same jti is another one, and the daily cron forgets only what expired)
  const n = q(`SELECT COUNT(*) AS n FROM claude_org_jti`)[0].n;
  run(`INSERT INTO claude_org_jti (id, expires_at) VALUES ('old', 1)`);
  await pruneAutoConnect(DB);
  assert.equal(q(`SELECT COUNT(*) AS n FROM claude_org_jti`)[0].n, n);
});

await test("the keys: kept; an unknown key id asks once more, then not for a minute; a new key then works, a removed one stops", async () => {
  forgetIssuerKeys();
  await token("new.person@acme-care.com");
  asked.length = 0;
  await token("new.person@acme-care.com");
  assert.deepEqual(asked, [], "from the cache");
  for (let i = 0; i < 5; i++) await refused("unknown kid", assertion({ header: { kid: "k2" }, key: ec2.privateKey }));
  assert.deepEqual(asked, [], "just read: not again within the cooldown");
  const real = Date.now;
  try {
    KEYS = [await jwkOf(ec2.publicKey, "k2", "ES256")];
    Date.now = () => real() + KEYS_COOLDOWN_MS + 1000;
    const r = await exchange(await assertion({ header: { kid: "k2" }, key: ec2.privateKey, claims: { iat: Math.floor(real() / 1000) + 30, exp: Math.floor(real() / 1000) + 75 } }));
    assert.equal(r.status, 200, "Claude's new key, after one refetch");
    assert.equal(asked.length, 2, "the document and the keys, once");
    await refused("the old key", assertion({ claims: { iat: Math.floor(real() / 1000) + 30, exp: Math.floor(real() / 1000) + 75 } }));
    assert.equal(asked.length, 2);
  } finally {
    Date.now = real;
    KEYS = [await jwkOf(ec.publicKey, "k1", "ES256"), await jwkOf(rsa.publicKey, "r1", "RS256")];
    forgetIssuerKeys();
  }
});

await test("the keys' addresses: on another host, a redirect, another issuer's document, http, too big, not JSON, down: refused, and nothing else is fetched", async () => {
  const DOC = `${ORG}/.well-known/openid-configuration`;
  const SET = `${ORG}/jwks.json`;
  const cases: [string, Record<string, () => Response>][] = [
    ["keys on another host", { [DOC]: () => Response.json({ issuer: ORG, jwks_uri: "https://evil.com/jwks.json" }) }],
    ["keys on a lookalike", { [DOC]: () => Response.json({ issuer: ORG, jwks_uri: "https://identity.anthropic.com@evil.com/jwks.json" }) }],
    ["http", { [DOC]: () => Response.json({ issuer: ORG, jwks_uri: "http://identity.anthropic.com/jwks.json" }) }],
    ["another port", { [DOC]: () => Response.json({ issuer: ORG, jwks_uri: "https://identity.anthropic.com:8443/jwks.json" }) }],
    ["no keys' address", { [DOC]: () => Response.json({ issuer: ORG }) }],
    ["another issuer's document", { [DOC]: () => Response.json({ issuer: OTHER_ORG, jwks_uri: SET }) }],
    ["the document redirects", { [DOC]: () => new Response(null, { status: 302, headers: { location: "https://evil.com/doc" } }) }],
    ["the keys redirect", { [SET]: () => new Response(null, { status: 301, headers: { location: `${OTHER_ORG}/jwks.json` } }) }],
    ["too big", { [SET]: () => new Response(JSON.stringify({ keys: KEYS, pad: "x".repeat(70_000) })) }],
    ["not JSON", { [DOC]: () => new Response("<html>") }],
    ["down", { [DOC]: () => new Response("no", { status: 503 }) }],
    ["two keys with one id", { [SET]: () => Response.json({ keys: [KEYS[0], KEYS[0]] }) }],
    ["a key not for signing", { [SET]: () => Response.json({ keys: [{ ...KEYS[0], use: "enc" }] }) }],
    ["nothing thrown out", { [SET]: () => { throw new Error("timeout"); } }]
  ];
  for (const [what, o] of cases) {
    forgetIssuerKeys();
    odd = o;
    asked.length = 0;
    await refused(what, assertion());
    assert.ok(asked.every((u) => u.startsWith("https://identity.anthropic.com/")), `${what}: ${asked}`);
    const n = asked.length;
    await refused(what + ", again", assertion());
    assert.equal(asked.length, n, `${what}: not asked again at once`);
  }
  odd = {};
  forgetIssuerKeys();
});

await test("limits: one address asking for one issuer is stopped before the issuer is asked; another address isn't", async () => {
  run(`DELETE FROM daily_cap WHERE kind LIKE 'ema_%'`);
  let stopped = 0;
  for (let i = 0; i < 125; i++) if ((await exchange(await assertion({ key: ec2.privateKey }), { headers: { "cf-connecting-ip": "198.51.100.7" } })).status === 429) stopped++;
  assert.ok(stopped >= 1 && stopped <= 5, String(stopped));
  assert.equal((await exchange(await assertion())).status, 200);
  run(`DELETE FROM daily_cap WHERE kind LIKE 'ema_%'`);
});

// ---------- Who may come in ----------

await test("another domain, and one that isn't proven any more: access_denied, in words, nobody made", async () => {
  for (const email of ["someone@gmail.com", "someone@partner.com", "someone@sub.acme-care.com", "owner@acme-care.com.evil.com"]) {
    const before = users();
    const r = await exchange(await assertion({ claims: { email } }));
    assert.deepEqual([r.status, r.body.error], [400, "access_denied"], email);
    assert.match(r.body.error_description, /lets this Claude organisation in/);
    assert.equal(users(), before);
  }
  run(`UPDATE mail_domain SET status = 'failed' WHERE domain = 'acme-care.com'`);
  assert.equal((await exchange(await assertion())).body.error, "access_denied");
  assert.equal(await works(newTok), false, "and a token given before stops at the next call");
  run(`UPDATE mail_domain SET status = 'verified' WHERE domain = 'acme-care.com'`);
  assert.equal(await works(newTok), true);
});

await test("an existing account: Ada (an admin here, with her own company) keeps her role here, and reaches nothing else of hers", async () => {
  const tok = await token("ada@acme-care.com");
  assert.equal(users(), Number(q(`SELECT COUNT(DISTINCT lower(email)) AS n FROM "user"`)[0].n), "the same account");
  assert.deepEqual((await tool(tok, "listCompanies")).data.companies.map((c: any) => [c.slug, c.role]), [["acme-care", "admin"]]);
  doCalls.length = 0;
  // Her own company, by id or slug, in a company tool, the team tool and an account tool
  for (const company of ["c3", "adas-own"]) {
    for (const [name, args] of [["whoami", {}], ["listFiles", {}], ["readFile", { title: "FIRM.md" }], ["deployApp", { app: "site" }], ["team", {}], ["manageTeam", { action: "invite", email: "x@y.com" }], ["switchCompany", {}]] as const) {
      const r = await tool(tok, name, { ...args, company });
      assert.ok(r.isError, `${name} on ${company}`);
      assert.match(r.text, /No company of the founder's is/, name);
    }
  }
  assert.deepEqual(doCalls, []);
  // Everything of her account
  for (const name of ACCOUNT_TOOL_NAMES.filter((n) => !AUTO_ACCOUNT_TOOLS.includes(n))) {
    const r = await tool(tok, name, {});
    assert.ok(r.isError && /Not with this connection/.test(r.text), `${name}: ${r.text}`);
  }
  for (const [name, args] of [["account", { action: "token", label: "x" }], ["account", { action: "delete" }], ["createCompany", { method: "idea", text: "x" }], ["wallet", {}], ["moveToCompany", { from: "c1", to: "c3" }], ["deleteCompany", { company: "acme-care" }], ["listConnections", {}], ["updateCompany", { parent: "c3" }], ["updateCompany", { accountSecrets: true }], ["socialLink", {}], ["restoreFromTrash", { id: "company:c3" }]] as const) {
    const r = await tool(tok, name, args as any);
    assert.ok(r.isError, `${name} ${JSON.stringify(args)}: ${r.text}`);
  }
  assert.deepEqual(doCalls, []);
  const listed = ((await (await rpc(tok, "tools/list")).json()) as any).result.tools.map((t: any) => t.name);
  for (const n of ["createCompany", "wallet", "walletSettings", "account", "deleteCompany", "moveToCompany", "confirmAction", "listConnections", "buyDomain"]) assert.ok(!listed.includes(n) || n === "buyDomain", n);
  for (const n of ["whoami", "team", "manageTeam", "deployApp"]) assert.ok(listed.includes(n), n);
  const hello = ((await (await rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude" } })).json()) as any).result.instructions;
  assert.match(hello, /works on the company "acme-care" only/);
  assert.doesNotMatch(hello, /createCompany makes a new one/);
  // Her own connection still reaches both
  assert.equal((await tool(ada.token, "listCompanies")).data.companies.length, 2);
  // Not a session: no page of hers opens with it
  assert.notEqual((await call(`${ORIGIN}/dashboard`, { headers: { authorization: `Bearer ${tok}` } })).status, 200);
});

await test("the owner by it: an admin's work at once, live money and the team's big steps still wait for their own confirm; nothing of their wallet; only this company's approvals are counted", async () => {
  const other = await addConfirmation(DB, { userId: "u1", companyId: "c2", kind: "act", key: "k", title: "Secret thing", askedBy: null, grantId: null, payload: {} });
  assert.ok("id" in other);
  const tok = await token("owner@acme-care.com");
  doCalls.length = 0;
  await tool(tok, "whoami");
  assert.equal(doCalls.at(-1)!.caller.role, "admin", "whoami shows an owner their wallet and limits");
  await tool(tok, "stripeWrite", { mode: "live", path: "/v1/refunds" });
  assert.equal(doCalls.at(-1)!.caller.role, "owner", "the company's object then only makes a card");
  for (const [name, args] of [["phone", { action: "setup" }], ["adBalance", { action: "topUp" }], ["uploadSecretLink", { name: "X", level: "account" }]] as const) assert.match((await tool(tok, name, args as any)).text, /Not with this connection/, name);
  const inbox = await tool(tok, "listApprovals");
  assert.doesNotMatch(inbox.text, /1 waits/);
  assert.match((await tool(tok, "decideApproval", { id: (other as any).id, decision: "reject" })).text, /Nothing with this id waits/);
  assert.equal(cfRow((other as any).id).status, "pending");
  for (const args of [{ action: "role", email: "max@acme-care.com", role: "admin" }, { action: "invite", email: "boss@else.com", role: "owner", why: "" }]) {
    const r = await tool(tok, "manageTeam", args);
    assert.equal(r.data.waiting, true, r.text);
    assert.equal(r.data.approvals.pending >= 1, true);
  }
  assert.equal(q(`SELECT role FROM company_member WHERE company_id = 'c1' AND user_id = 'u3'`)[0].role, "member");
  run(`DELETE FROM confirmation`);
});

await test("removed from the team: out at once, and Claude doesn't bring them back, also with a +tag, until an admin lets them; before 0162 too", async () => {
  const bob = await token("bob@acme-care.com");
  assert.equal(await works(bob), true);
  const gone = await tool(ada.token, "manageTeam", { action: "remove", email: "bob@acme-care.com", company: "acme-care" });
  assert.equal(gone.isError, false, gone.text);
  assert.equal(await works(bob), false);
  for (const email of ["bob@acme-care.com", "BOB@acme-care.com", "bob+2@acme-care.com", "left@acme-care.com"]) {
    const before = users();
    const r = await exchange(await assertion({ claims: { email } }));
    assert.equal(r.body.error, "access_denied", email);
    assert.match(r.body.error_description, /left Acme Care or was removed/);
    assert.equal(users(), before);
  }
  const team = await tool(ada.token, "team", { company: "acme-care" });
  assert.deepEqual(team.data.autoConnect.keptOut.sort(), ["bob@acme-care.com", "left@acme-care.com"]);
  assert.deepEqual(team.data.autoConnect.on, [{ claudeOrganisation: ORG, domain: "acme-care.com", since: nowIso.slice(0, 10) }]);
  // Not by a member, nor by themselves
  assert.ok((await tool(await token("max@acme-care.com"), "manageTeam", { action: "letBackIn", email: "bob@acme-care.com" })).isError);
  assert.equal((await tool(ada.token, "manageTeam", { action: "letBackIn", email: "bob@acme-care.com", company: "acme-care" })).isError, false);
  assert.equal(await works(await token("bob@acme-care.com")), true);
  // Leaving is leaving
  const bob2 = connect(q(`SELECT id FROM "user" WHERE email = 'bob@acme-care.com'`)[0].id);
  assert.equal((await tool(bob2.token, "manageTeam", { action: "remove", email: "bob@acme-care.com", company: "acme-care" })).isError, false);
  assert.equal((await exchange(await assertion({ claims: { email: "bob@acme-care.com" } }))).body.error, "access_denied");
  // Every way out of a team goes through the block
  const src = (f: string) => readFileSync(join(ROOT, "src", f), "utf8");
  const users_ = readdirSync(join(ROOT, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && /\bdeleteMember\(/.test(src(f)));
  assert.deepEqual(users_.sort(), ["platform/claude-org.ts", "platform/members.ts"]);
});

await test("a full team, and a company that sells through its owner's own Stripe account: told so, no account left behind", async () => {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) SELECT 'f' || value, 'f', 'f' || value || '@else.com', 1, ?, ? FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 10) SELECT value FROM n)`, nowIso, nowIso);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) SELECT 'c1', id, 'member', ? FROM "user" WHERE id LIKE 'f%'`, nowIso);
  const before = users();
  const r = await exchange(await assertion({ claims: { email: "late@acme-care.com" } }));
  assert.deepEqual([r.body.error, r.body.error_description], ["access_denied", "Acme Care is full: its owner or an admin makes room first."]);
  assert.equal(users(), before);
  assert.equal((await exchange(await assertion({ claims: { email: "max@acme-care.com" } }))).status, 200, "who is in stays in");
  run(`DELETE FROM company_member WHERE user_id LIKE 'f%'`);
});

await test("one company for an organisation and domain: not squatted without the domain, and taken once; another domain of another company is its own", async () => {
  // Both companies prove the same domain (one by email, one by the domain itself)
  run(`INSERT INTO custom_domain (hostname, company_id, token, verified_at, active_at, created_at, env, app_name) VALUES ('acme-care.com', 'c4', 't', ?, ?, ?, 'production', 'x')`, nowIso, nowIso, nowIso);
  const rival = connect("u4");
  assert.match((await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com" })).data.error, /Another company here already/);
  const r = await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "live-apex.com" });
  assert.equal(r.data.waiting, true, r.text);
  await confirm(r.data.confirmationId, { userId: "u4" });
  assert.equal(live().length, 2);
  const t1 = await token("sue@live-apex.com");
  assert.deepEqual((await tool(t1, "listCompanies")).data.companies.map((c: any) => c.slug), ["rival"], "by the address's domain");
  assert.deepEqual((await tool(await token("new.person@acme-care.com"), "listCompanies")).data.companies.map((c: any) => c.slug), ["acme-care"]);
  // The asking rival at the moment of the confirm: checked again
  const again = await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: OTHER_ORG, domain: "acme-care.com" });
  run(`DELETE FROM custom_domain WHERE hostname = 'acme-care.com'`);
  await confirm(again.data.confirmationId, { userId: "u4" });
  assert.equal(cfRow(again.data.confirmationId).status, "failed");
  assert.match(cfRow(again.data.confirmationId).result, /isn't proven/);
});

// ---------- It ends ----------

await test("off in the middle of a token: an admin may; every token by it stops at once, who joined stays, their own connections too", async () => {
  const max = await token("max@acme-care.com");
  newTok = await token("new.person@acme-care.com");
  assert.ok((await works(max)) && (await works(newTok)));
  assert.ok((await tool(max, "manageTeam", { action: "autoConnectOff" })).isError, "not a member");
  const off = await tool(ada.token, "manageTeam", { action: "autoConnectOff", company: "acme-care" });
  assert.equal(off.isError, false, off.text);
  assert.ok(off.data.connectionsEnded >= 2);
  assert.deepEqual([await works(max), await works(newTok)], [false, false]);
  assert.equal(await works(ada.token), true);
  assert.equal((await exchange(await assertion())).body.error, "access_denied", "the rival still trusts the issuer, for its own domain");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member m JOIN "user" u ON u.id = m.user_id WHERE m.company_id = 'c1' AND u.email = 'new.person@acme-care.com'`)[0].n, 1);
  assert.ok((await tool(ada.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" })).isError, "but not on again");
  run(`UPDATE claude_org_trust SET off_at = ? WHERE company_id = 'c4'`, nowIso);
});

await test("the company page: the owner's form (then the passkey), an admin's without it; another site's post and a member do nothing; turned off there", async () => {
  const cookie = await sessionCookie("u1");
  const path = `${ORIGIN}/api/company/c1/auto-connect`;
  const page = async (c = cookie) => (await call(`${ORIGIN}/dashboard/c1`, { headers: { cookie: c } })).text();
  let html = await page();
  assert.match(html, /<h2>Let your Claude team in automatically<\/h2>[\s\S]*name="issuer"[\s\S]*<option>acme-care\.com<\/option>/);
  assert.doesNotMatch(await page(await sessionCookie("u2")), /Let your Claude team/, "an admin: only once it is on");
  const body = `issuer=${encodeURIComponent(ORG)}&domain=acme-care.com`;
  assert.equal((await call(path, post(cookie, body, { "sec-fetch-site": "cross-site", origin: "https://evil.com" }))).status, 403);
  const noOrigin = post(cookie, body);
  delete (noOrigin.headers as any).origin;
  assert.equal((await call(path, noOrigin)).status, 403);
  assert.equal((await call(path, post(await sessionCookie("u2"), body))).status, 403, "an admin");
  assert.equal((await call(path, post(await sessionCookie("u3"), body))).status, 404, "a member");
  assert.equal((await call(path, post(cookie, body.replace("acme-care", "gmail")))).status, 400);
  const r = await call(path, post(cookie, body));
  assert.equal(r.status, 303);
  const id = r.headers.get("location")!.split("/").pop()!;
  assert.deepEqual(live(), []);
  await confirm(id);
  assert.equal(live().length, 1, cfRow(id).result);
  await token("new.person@acme-care.com");
  html = await page();
  assert.match(html, /acme-care\.com <span class="muted">iss_acme[\s\S]*Turn off[\s\S]*new\.person@acme-care\.com[\s\S]*bob@acme-care\.com[\s\S]*Let back in/);
  assert.match(await page(await sessionCookie("u2")), /Let your Claude team[\s\S]*Turn off/);
  assert.doesNotMatch(await page(await sessionCookie("u2")), /name="issuer"/);
  assert.equal((await call(path, post(await sessionCookie("u2"), "back=bob%40acme-care.com"))).status, 303);
  assert.equal(await isBlocked(DB, "c1", "bob@acme-care.com"), false);
  const tid = q(`SELECT id FROM claude_org_trust WHERE off_at IS NULL`)[0].id;
  assert.equal((await call(path, post(await sessionCookie("u4"), `off=${tid}`))).status, 404);
  assert.equal(live().length, 1);
  assert.equal((await call(path, post(cookie, `off=${tid}`))).status, 303);
  assert.deepEqual(live(), []);
});

/** On again for Acme, from its page, through the confirm (the owner's own AI would need its own tick first) */
async function turnOn(attest = false) {
  const r = await call(`${ORIGIN}/api/company/c1/auto-connect`, post(await sessionCookie("u1"), `issuer=${encodeURIComponent(ORG)}&domain=acme-care.com`));
  assert.equal(r.status, 303);
  const id = r.headers.get("location")!.split("/").pop()!;
  return { id, res: await confirm(id, { attest }) };
}

await test("a company that holds customer data: the owner ticks the DPA sentence once, at the confirm; then colleagues work without a page; without the tick nothing is on", async () => {
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" });
  const no = await turnOn(false);
  assert.equal(no.res.status, 400);
  assert.deepEqual(live(), []);
  assert.equal(cfRow(no.id).status, "pending");
  const html = await (await call(`${ORIGIN}/approvals/${no.id}`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.ok(html.includes('name="attest" value="1" required') && html.includes(attestText("Acme Care").replace(/'/g, "&#39;")));
  await confirm(no.id, { attest: true });
  assert.equal(live().length, 1, cfRow(no.id).result);
  const tok = await token("new.person@acme-care.com");
  assert.equal((await tool(tok, "whoami")).isError, false);
  const rows = q(`SELECT user_id, text, via FROM ai_attestation`);
  assert.deepEqual(rows, [{ user_id: "u1", text: attestText("Acme Care"), via: "auto-connect" }]);
  await token("new.person@acme-care.com");
  assert.equal(q(`SELECT COUNT(*) AS n FROM ai_attestation`)[0].n, 1);
  // Switched on again later: the earlier word doesn't count; each person is asked, or the owner confirms again
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" }, Date.now() + 5);
  await new Promise((r) => setTimeout(r, 10));
  const stopped = await tool(await token("new.person@acme-care.com"), "whoami");
  assert.match(stopped.data.attestUrl, /\/attest\/c1\?grant=/);
  await turnOn(true);
  assert.equal((await tool(await token("new.person@acme-care.com"), "whoami")).isError, false);
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
});

await test("the company changes owner: what the old owner allowed ends at once, and the new one may take the pair", async () => {
  const tok = await token("new.person@acme-care.com");
  run(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  run(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = 'u2'`);
  assert.equal(await works(tok), false);
  assert.equal((await exchange(await assertion())).body.error, "invalid_grant");
  const [g] = q(`SELECT id, user_id, company_id FROM mcp_grant WHERE client_id = ? AND revoked_at IS NULL AND user_id = (SELECT id FROM "user" WHERE email = 'new.person@acme-care.com')`, AUTO_CLIENT_ID);
  assert.equal(await autoConnectHolds(DB, g as any), false);
  await pruneAutoConnect(DB);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, g.id)[0].revoked_at, "the cron ends it");
  const r = await tool(ada.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" });
  await confirm(r.data.confirmationId, { userId: "u2" });
  assert.equal(q(`SELECT set_by FROM claude_org_trust WHERE off_at IS NULL`)[0].set_by, "u2", cfRow(r.data.confirmationId).result);
  run(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', ?)`, nowIso);
  await turnOn();
});

// ---------- The account ----------

await test("a later sign-in of the same address opens the same account, by Google and by an emailed link, with nothing planted in it", async () => {
  await token("gina@acme-care.com");
  await token("ed@acme-care.com");
  const idOf = (email: string) => q(`SELECT id FROM "user" WHERE email = ?`, email).map((u) => u.id);
  const [gina] = idOf("gina@acme-care.com");
  const url = new URL(ORIGIN + "/sign-in");
  const start = (await googleSignInRedirect(createAuth(env, url), new Request(url), "/dashboard"))!;
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  googleIdToken = `${b({ alg: "none", typ: "JWT" })}.${b({ iss: "https://accounts.google.com", sub: "google-gina", email: "gina@acme-care.com", email_verified: true, name: "Gina", aud: "google-client", exp: sec() + 3600 })}.sig`;
  const back = await call(`${ORIGIN}/api/auth/callback/google?code=c&state=${encodeURIComponent(state)}`, { headers: { cookie: start.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") } });
  googleIdToken = "";
  assert.ok(back.status === 302 && !/error/.test(back.headers.get("location") || ""), back.headers.get("location") || String(back.status));
  assert.deepEqual(idOf("gina@acme-care.com"), [gina]);
  assert.deepEqual(q(`SELECT "providerId" AS p FROM "account" WHERE "userId" = ?`, gina), [{ p: "google" }]);
  const [ed] = idOf("ed@acme-care.com");
  let link = "";
  const auth = emailLinkAuth(env, url, (t) => (link = t));
  await auth.api.signInMagicLink({ body: { email: "ed@acme-care.com" }, headers: new Headers() });
  const signed: any = await auth.api.magicLinkVerify({ query: { token: link }, headers: new Headers(), returnHeaders: true });
  assert.equal(signed.response.user.id, ed);
  // A passkey, a token or another sign-in way can't have been left there
  for (const t of ["account_passkey", "mcp_token_link", "account_secret", "confirm_in_chat"]) assert.equal(q(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (?, ?)`, gina, ed)[0].n, 0, t);
  // Signed in, their own connection is an ordinary one
  assert.equal((await tool(connect(gina).token, "createCompany", {})).data.error.includes("Not with this connection"), false);
});

await test("the person's own page lists the connection; disconnecting it ends the token", async () => {
  const tok = await token("gina@acme-care.com");
  const [gina] = q(`SELECT id FROM "user" WHERE email = 'gina@acme-care.com'`);
  const list = (await tool(connect(gina.id).token, "listConnections")).data.connections;
  const auto = list.find((c: any) => c.client === "Claude (auto-connect, acme-care)");
  assert.ok(auto, JSON.stringify(list));
  assert.equal((await call(`${ORIGIN}/api/mcp/grants/${auto.id}/revoke`, { method: "POST", headers: { cookie: await sessionCookie(gina.id), origin: ORIGIN, "sec-fetch-site": "same-origin" } })).status, 200);
  assert.equal(await works(tok), false);
});

await test("their account's export says it; deleting the account removes the address, keeps them out, and Claude doesn't make it again", async () => {
  const [ed] = q(`SELECT id FROM "user" WHERE email = 'ed@acme-care.com'`);
  const exp: any = await buildExport(env, ed.id);
  assert.deepEqual(exp.autoConnect.map((a: any) => [a.company, a.issuer]), [["Acme Care", ORG]]);
  const own: any = await buildExport(env, "u1");
  assert.ok(own.companies.find((c: any) => c.company.id === "c1").autoConnect.length >= 1);
  const r = await deleteAccount(env, ed.id, (p) => void pending.push(p));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`, ed.id)[0].n, 0);
  for (const t of ["claude_org_person"]) assert.equal(q(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id = ?`, ed.id)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM team_block WHERE person LIKE '%ed@%'`)[0].n, 0, "no address left");
  assert.equal((await exchange(await assertion({ claims: { email: "ed@acme-care.com" } }))).body.error, "access_denied");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE email = 'ed@acme-care.com'`)[0].n, 0);
});

await test("the database fails: nothing is given", async () => {
  const jwt = await assertion();
  const was = env.DB;
  env.DB = { ...was, prepare: (sql: string) => (/claude_org_jti/.test(sql) ? { bind: () => ({ run: async () => { throw new Error("D1 down"); } }) } : was.prepare(sql)) };
  const r = await exchange(jwt);
  env.DB = was;
  assert.deepEqual([r.status, r.body.error], [503, "temporarily_unavailable"]);
  assert.equal((await exchange(jwt)).status, 200, "the assertion wasn't used up");
});

await test("switched off again (EMA_FROM empty): the tokens given stop", async () => {
  const tok = await token("new.person@acme-care.com");
  env.EMA_FROM = "";
  assert.equal(await works(tok), false);
  assert.equal(await works(owner.token), true);
  env.EMA_FROM = ON;
  assert.equal(await works(tok), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
