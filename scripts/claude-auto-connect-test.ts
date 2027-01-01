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
// the docs, the account's export and deletion; "Only our organisation's AI"
// (ai-access.ts): on by the owner's passkey with a live trust, what a
// person's own connection gets then, off by an admin.
import { usableAccounts } from "../src/capabilities/social/social";
import { UNRELEASED } from "../src/mcp/unreleased";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { joinedEmail, tellJoined } from "../src/mcp/auto-connect-mail";
import { LANG_CODES } from "../src/platform/strings";
import { brandOf } from "../src/platform/brand";
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { AUTO_ACCOUNT_TOOLS, AUTO_CLIENT_ID, AUTO_CLOSED_TOOLS, AUTO_COMPANY_TOOLS, autoRefusesCall, CLAUDE_CLIENT_ID, ID_JAG_PROFILE, JWT_BEARER, KEYS_COOLDOWN_MS, forgetIssuerKeys } from "../src/mcp/auto-connect";
import { ACCOUNT_TOOL_NAMES, accountTools } from "../src/mcp/mcp-account";
import { listedTools } from "../src/mcp/tool-surface";
import { pruneMcpAuth } from "../src/mcp/mcp-oauth";
import { autoConnectFor, autoConnectHolds, autoConnectOn, blockKeys, checkTrusts, cleanIssuer, domainProblem, isBlocked, knownDomains, PERSON_SQL, pruneAutoConnect, usableGrant, setTrust } from "../src/platform/claude-org";
import { codeInDns, newCode } from "../src/platform/domain-proof";
import { handleCallback } from "../src/capabilities/domains/domain-cloudflare";
import { TOOL_ROLES } from "../src/platform/tool-roles";
import { appTools } from "../src/mcp/mcp-apps";
import { completeTransfer } from "../src/platform/handover";
import { insertTransfer } from "../src/platform/members";
import { unacceptedTerms } from "../src/platform/terms-versions";
import { afterTransfer } from "../src/mcp/mcp-members";
import { addConfirmation, seenOf } from "../src/platform/confirmations";
import { orgAttestText, setCustomerData } from "../src/platform/customer-data";
import { recordAudit, recordGrantAudit } from "../src/platform/audit";
import { createAuth, emailLinkAuth, googleSignInRedirect } from "../src/platform/auth";
import { deleteAccount, buildExport } from "../src/platform/account";
import { fileObjects, withFileIndex } from "./file-index-fakes";
import { stepupFor } from "./stepup-fake";
import { makeFileLink } from "../src/mcp/mcp-files";
import { openSocialLink, socialLinkTools } from "../src/capabilities/social/social-link";
import { shareBlocked } from "../src/capabilities/payments/stripe-owner";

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

// ---------- The internet's DNS, for the domains' proofs ----------

/** The TXT records of the internet, by name; dnsDown: no resolver answers */
const dns = new Map<string, string[]>();
let dnsDown = false;
/** Email on the domain, verified here once */
const proveMail = (company: string, domain: string) => run(`INSERT INTO mail_domain (domain, company_id, status, created_at, verified_at) VALUES (?, ?, 'verified', ?, ?)`, domain, company, nowIso, nowIso);
/** The record an ask wants in the domain's DNS */
const recordOf = (id: string) => {
  const p = JSON.parse(cfRow(id).payload);
  return p.code ? { name: `${p.code.name}.${p.domain}`, value: p.code.value as string } : null;
};
const addRecord = (id: string) => {
  const r = recordOf(id);
  if (r) dns.set(r.name, [`"other=thing"`, `"${r.value.slice(0, 9)}" "${r.value.slice(9)}"`]);
};
/** A day (or so) later, for the cron: every trust's last check was this long ago */
const age = (hours: number) => run(`UPDATE claude_org_trust SET proof_checked_at = ?, proof_ok_at = ? WHERE off_at IS NULL`, new Date(Date.now() - hours * 3600_000).toISOString(), new Date(Date.now() - hours * 3600_000).toISOString());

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
function connect(userId: string, client = "cl", name = "Claude"): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + "abcdefghijk";
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', ?, ?, ?)`, grant, userId, client, name, nowIso);
  run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`, createHash("sha256").update("mcp:" + token).digest("hex"), grant, RESOURCE, Date.now() + 3600_000, Date.now());
  return { token, grant };
}

const doCalls: { company: string; name: string; caller: any }[] = [];
const notes: { company: string; text: string }[] = [];
const linksOff: { company: string; previews: boolean }[] = [];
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
    mcpSecret: async (name: string) => ({ ok: true, name }),
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    teamLinksOff: async (previews: boolean) => (linksOff.push({ company: id, previews }), {}),
    companySkillFile: async (name: string, path: string) => `# ${id} ${name} ${path}`,
    forgetPerson: async () => 0,
    fetch: async () => Response.json({ ok: true })
  })
};
const env: any = { DB, COMPANY_DO: withFileIndex(COMPANY_DO as any, fileObjects(DB)), BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "s", RESEND_API_KEY: "re_test", CF_SAAS_TOKEN: "cf", CF_ZONE_ID: "z", EMA_FROM: "", EMA_COMPANIES: "*" };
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
const mails: any[] = [];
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
  const site = Object.keys(odd).find((k) => /^https:\/\/[^/]+\/$/.test(k) && url.startsWith(k));
  if (site) return odd[site]();
  if (url.startsWith("https://api.resend.com/")) {
    mails.push(JSON.parse(String(init?.body || "{}")));
    return Response.json({ id: "m1" });
  }
  if (url.startsWith("https://cloudflare-dns.com/dns-query?") || url.startsWith("https://dns.google/resolve?")) {
    if (dnsDown) throw new Error("resolver down");
    const p = new URL(url).searchParams;
    const found = (p.get("type") === "TXT" && dns.get(p.get("name")!)) || (p.get("type") === "NS" && p.get("name") === "at-cloudflare.com" ? ["ada.ns.cloudflare.com"] : []);
    return Response.json({ Status: found.length ? 0 : 3, Answer: found.map((data) => ({ name: p.get("name"), type: p.get("type") === "NS" ? 2 : 16, data })) });
  }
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
async function exchange(jwt: string, o: { params?: Record<string, string | undefined>; origin?: string; headers?: Record<string, string>; limits?: boolean } = {}) {
  // (many in one minute here; the limits have their own test)
  if (!o.limits) run(`DELETE FROM daily_cap WHERE kind LIKE 'ema_%'`);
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
async function rpc(tok: string, method: string, params: Record<string, unknown> = {}, at = RESOURCE) {
  return call(at, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
}
/** The AI's own actions for it are at /mcp/latest only (unreleased.ts): the same connection there */
const LATEST = ORIGIN + "/mcp/latest";
const AI_ACTIONS = ["autoConnect", "autoConnectOff", "letBackIn"];
function atLatest(tok: string): string {
  const hash = (t: string) => createHash("sha256").update("mcp:" + t).digest("hex");
  const t = "opat_latest" + createHash("sha256").update(tok).digest("hex");
  run(`INSERT OR IGNORE INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) SELECT ?, kind, grant_id, client_id, ?, expires_at, created_at FROM mcp_token WHERE token_hash = ?`, hash(t), LATEST, hash(tok));
  return t;
}
async function tool(tok: string, name: string, args: Record<string, unknown> = {}, latest = name === "manageTeam" && AI_ACTIONS.includes(String(args.action))) {
  const res = await rpc(latest ? atLatest(tok) : tok, "tools/call", { name, arguments: args }, latest ? LATEST : RESOURCE);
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
async function confirm(id: string, o: { userId?: string; step?: "own" | "batch" | "none"; attest?: boolean; decision?: string; dns?: false } = {}) {
  if (o.dns !== false) addRecord(id);
  const userId = o.userId ?? "u1";
  let cookie = await sessionCookie(userId);
  if (o.step !== "none") cookie += `; ${await stepupFor(main, SECRET, userId, o.step === "batch" ? {} : { purpose: id })}`;
  return call(`${ORIGIN}/approvals/${id}`, post(cookie, `decision=${o.decision ?? "approve"}&seen=${await seenOf(cfRow(id) as any)}${o.attest ? "&attest=1" : ""}`));
}
const live = () => q(`SELECT company_id, issuer, domain FROM claude_org_trust WHERE off_at IS NULL ORDER BY domain, company_id`);
const owner = connect("u1");
const ada = connect("u2");
const ON = "2026-12-01T00:00:00Z";
const ONLY_AUTO = "This company allows access only through auto-connect. Sign in through auto-connect to use it.";

// ---------- Off ----------

await test("off (EMA_FROM empty, not a time, or later): not advertised, not taken, not in the tools, on the page or in the docs", async () => {
  proveMail("c1", "acme-care.com");
  for (const [v, companies] of [["", "*"], ["soon", "*"], ["2999-01-01T00:00:00Z", "*"], [ON, ""], [ON, " , "]]) {
    Object.assign(env, { EMA_FROM: v, EMA_COMPANIES: companies });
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
  for (const latest of [false, true]) assert.match((await tool(owner.token, "manageTeam", { action: "autoConnect", company: "acme-care" }, latest)).text, /Invalid arguments for manageTeam: action/, String(latest));
  assert.match((await tool(owner.token, "members", { action: "autoConnect", company: "acme-care" })).text, /Invalid arguments|action:/);
  assert.equal((await call(`${ORIGIN}/api/company/c1/auto-connect`, post(await sessionCookie("u1"), `issuer=${ORG}&domain=acme-care.com`))).status, 404);
  assert.doesNotMatch(await (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: await sessionCookie("u1") } })).text(), /Claude team/);
  assert.doesNotMatch(await (await call(`${ORIGIN}/docs`)).text(), /claude-team/);
  const vars = JSON.parse(readFileSync(join(ROOT, "wrangler.json"), "utf8")).env.prod.vars;
  // For every company; back to some: their ids
  assert.deepEqual([vars.EMA_FROM, vars.EMA_COMPANIES], ["2026-12-21T00:00:00Z", "*"]);
});

await test("on: the metadata has the grant type and the ID-JAG profile; the rest as it was", async () => {
  Object.assign(env, { EMA_FROM: ON, EMA_COMPANIES: "*" });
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

await test("the domains it suggests are the company's here, by their own name; any other may be typed, since the code decides", async () => {
  proveMail("c4", "rival-shop.com");
  run(`INSERT INTO custom_domain (hostname, company_id, token, verified_at, created_at, env, app_name, added_by) VALUES ('www.rival-shop.com', 'c4', 't', ?, ?, 'production', 'site', NULL), ('shop.other-name.com', 'c4', 't', ?, ?, 'production', 'shop', NULL), ('an-apps-customer.com', 'c4', 't', ?, ?, 'production', 'app1', 'app')`, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
  assert.deepEqual(await knownDomains(DB, "c4"), ["other-name.com", "rival-shop.com"]);
});

let ask = "";
await test("the tool: only the owner, and only a confirm link and the record to add: an admin, a wrong issuer, a part of a domain and a public one are refused", async () => {
  const on = { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" };
  assert.match((await tool(ada.token, "manageTeam", on)).data.error, /Only the owner/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, claudeOrganisation: "https://acme.okta.com" })).data.error, /exactly as Claude shows it/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, domain: "shop.acme-care.com" })).data.error, /the domain itself/);
  assert.match((await tool(owner.token, "manageTeam", { ...on, domain: "gmail.com" })).data.error, /Anyone can have an address/);
  assert.match((await tool(owner.token, "manageTeam", { action: "autoConnect", company: "acme-care" })).data.error, /claudeOrganisation/);
  const r = await tool(owner.token, "manageTeam", on);
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.waiting, true);
  assert.match(r.data.confirmUrl, /^https:\/\/openpolsia\.com\/approvals\/cf_/);
  assert.ok(!("confirmInChat" in r.data));
  ask = r.data.confirmationId;
  const rec = recordOf(ask)!;
  assert.match(rec.name, /^_firmkit-[0-9a-f]{6}\.acme-care\.com$/);
  assert.deepEqual(r.data.dns.add, { type: "TXT", ...rec });
  assert.ok(Date.parse(r.data.expiresAt) - Date.now() <= 24 * 3600_000);
  assert.deepEqual(live(), [], "nothing is on");
});

await test("never by the chat: decideApproval gives the link back, and with Confirm in the chat on there is no code for it", async () => {
  run(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'x', ?)`, nowIso);
  const again = await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" });
  assert.equal(again.data.confirmationId, ask, "the same ask");
  assert.deepEqual(again.data.dns.add, { type: "TXT", ...recordOf(ask)! }, "and code: they may be adding it now");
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
  const rec = recordOf(ask)!;
  assert.ok(html.includes(rec.name) && html.includes(rec.value) && html.includes("leave it there"), "the record to add");
  // Not in the DNS yet: told so, and neither the ask nor the passkey check is used up
  dns.clear();
  const cookie = `${await sessionCookie("u1")}; ${await stepupFor(main, SECRET, "u1", { purpose: ask })}`;
  const click = async () => call(`${ORIGIN}/approvals/${ask}`, post(cookie, `decision=approve&seen=${await seenOf(cfRow(ask) as any)}`));
  const early = await click();
  assert.equal(early.status, 409);
  assert.match(await early.text(), /don(&#39;|')t see the record at _firmkit-/);
  dnsDown = true;
  assert.match(await (await click()).text(), /couldn(&#39;|')t look at acme-care\.com/);
  dnsDown = false;
  dns.set(rec.name, ['"firmkit-team=another"']);
  assert.equal((await click()).status, 409, "another code there");
  assert.equal(cfRow(ask).status, "pending");
  assert.deepEqual(live(), []);
  addRecord(ask);
  assert.match((await click()).headers.get("location") || "", /\?done=/);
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
  await pruneAutoConnect(env);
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
  await refused("too long", assertion({ claims: { exp: sec() + 320 } }));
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
  await pruneAutoConnect(env);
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
  // (a minute may begin in the middle: then the count starts again)
  for (let i = 0; i < 400 && !stopped; i++) if ((await exchange(await assertion({ key: ec2.privateKey }), { headers: { "cf-connecting-ip": "198.51.100.7" }, limits: true })).status === 429) stopped++;
  assert.ok(stopped >= 1, String(stopped));
  assert.equal((await exchange(await assertion())).status, 200);
  run(`DELETE FROM daily_cap WHERE kind LIKE 'ema_%'`);
});

// ---------- Who may come in ----------

await test("another domain, and one that isn't shown to be theirs any more: access_denied, in words, nobody made", async () => {
  for (const email of ["someone@gmail.com", "someone@partner.com", "someone@sub.acme-care.com", "owner@acme-care.com.evil.com"]) {
    const before = users();
    const r = await exchange(await assertion({ claims: { email } }));
    assert.deepEqual([r.status, r.body.error], [400, "access_denied"], email);
    assert.match(r.body.error_description, /lets this Claude organisation in/);
    assert.equal(users(), before);
  }
  run(`UPDATE claude_org_trust SET proof_failed_at = ?`, nowIso);
  assert.equal((await exchange(await assertion())).body.error, "access_denied");
  assert.equal(await works(newTok), false, "and a token given before stops at the next call");
  run(`UPDATE claude_org_trust SET proof_failed_at = NULL`);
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

await test("who joins by it saw no page: the company can't use their own social accounts, connected before or later, until they say yes on its page; their AI tells them once", async () => {
  const before = new Date(Date.now() - 3600_000).toISOString();
  const own = (user: string, key: string, network: string, at: string) =>
    run(`INSERT INTO social_account (company_id, network, account_id, token_enc, connected_at, updated_at, account_key, owner_kind) VALUES (?, ?, ?, 't', ?, ?, ?, 'user')`, `user:${user}`, network, key, at, at, key);
  const usable = async () => (await usableAccounts(DB, "c1")).map((a) => a.account_id).sort();
  addUser("u7", "kim@acme-care.com");
  own("u7", "kim1", "linkedin", before);
  const tok = await token("kim@acme-care.com");
  assert.deepEqual(await usable(), [], "joined, nothing shared");
  const hello = ((await (await rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude" } })).json()) as any).result.instructions;
  assert.match(hello, /aren't shared with it until they say yes on the company's page/);
  // A scheduled run has nobody to tell: it waits
  run(`UPDATE mcp_grant SET run_at = ? WHERE user_id = 'u7'`, new Date().toISOString());
  assert.doesNotMatch((await tool(tok, "listApps")).text, /yourSocials/);
  run(`UPDATE mcp_grant SET run_at = NULL WHERE user_id = 'u7'`);
  assert.match((await tool(tok, "whoami")).text, /yourSocials.*can't use the social accounts they connected to their own account \(LinkedIn\).*openpolsia\.com\/dashboard\/acme-care/);
  assert.doesNotMatch((await tool(tok, "whoami")).text, /yourSocials/, "once");
  // Connected after joining: waits too, and is told once
  own("u7", "kim2", "x", new Date(Date.now() + 1000).toISOString());
  assert.deepEqual(await usable(), []);
  // In the team before it, by an invite, whose page says it: as it was
  own("u3", "max1", "x", before);
  assert.doesNotMatch((await tool(await token("max@acme-care.com"), "whoami")).text, /yourSocials/);
  assert.deepEqual(await usable(), ["max1"]);

  // The company's page: the line for them alone
  const page = async (u: string) => (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: await sessionCookie(u) } })).text();
  assert.match(await page("u7"), /id="my-socials" method="post" action="\/api\/company\/c1\/my-socials">Acme Care can't use the social accounts you connected to your account \(LinkedIn, X\)/);
  for (const u of ["u1", "u3"]) assert.doesNotMatch(await page(u), /my-socials/, u);
  // Only they can say yes: not another member, not a stranger, not another site, not their AI's token
  const yes = `${ORIGIN}/api/company/c1/my-socials`;
  await call(yes, post(await sessionCookie("u3"), ""));
  assert.equal((await call(yes, post(await sessionCookie("u4"), ""))).status, 404);
  assert.equal((await call(yes, post("", ""))).status, 401);
  assert.equal((await call(yes, post(await sessionCookie("u7"), "", { origin: "https://evil.com", "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal((await call(yes, { method: "POST", headers: { authorization: `Bearer ${tok}`, origin: ORIGIN, "sec-fetch-site": "same-origin" } })).status, 401);
  assert.deepEqual(await usable(), ["max1"], "still waiting");
  const r = await call(yes, post(await sessionCookie("u7"), ""));
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/dashboard/acme-care");
  assert.deepEqual(await usable(), ["kim1", "kim2", "max1"]);
  assert.doesNotMatch(await page("u7"), /my-socials/);
  const log = () => q(`SELECT actor_id, detail, signed_in FROM company_audit WHERE company_id = 'c1' AND action = 'socials.share'`);
  assert.deepEqual(log(), [{ actor_id: "u7", detail: "LinkedIn, X", signed_in: "website" }]);
  await call(yes, post(await sessionCookie("u7"), ""));
  assert.equal(log().length, 1, "once");
  run(`DELETE FROM social_account WHERE company_id IN ('user:u7', 'user:u3')`);
});

await test("the code before migration 0222: everyone's accounts work as they did, a new join gets a 503 and leaves no account", async () => {
  run(`INSERT INTO social_account (company_id, network, account_id, token_enc, connected_at, updated_at, account_key, owner_kind) VALUES ('user:u1', 'x', 'o1', 't', ?, ?, 'o1', 'user'), ('user:u3', 'x', 'm1', 't', ?, ?, 'm1', 'user')`, nowIso, nowIso, nowIso, nowIso);
  const usable = async () => (await usableAccounts(DB, "c1")).map((a) => a.account_id).sort();
  const waits = q(`SELECT company_id, user_id, socials_wait_at AS w FROM company_member WHERE socials_wait_at IS NOT NULL`);
  assert.deepEqual(await usable(), ["m1", "o1"]);
  main.exec(`ALTER TABLE company_member DROP COLUMN socials_wait_at`);
  try {
    assert.deepEqual(await usable(), ["m1", "o1"], "the owner's and a member's");
    const r = await exchange(await assertion({ claims: { email: "newcomer@acme-care.com" } }));
    assert.equal(r.status, 503, JSON.stringify(r.body));
    assert.equal(r.body.error, "temporarily_unavailable");
    assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE email = 'newcomer@acme-care.com'`)[0].n, 0);
    assert.ok(await token("max@acme-care.com"), "who is in already still connects");
  } finally {
    main.exec(`ALTER TABLE company_member ADD COLUMN socials_wait_at TEXT`);
    for (const m of waits) run(`UPDATE company_member SET socials_wait_at = ? WHERE company_id = ? AND user_id = ?`, m.w, m.company_id, m.user_id);
    run(`DELETE FROM social_account WHERE company_id IN ('user:u1', 'user:u3')`);
  }
});

/** After a rollback, or for who joined between the migration and the deploy */
const AGAIN = `UPDATE company_member SET socials_wait_at = created_at
 WHERE socials_wait_at IS NULL
   AND EXISTS (SELECT 1 FROM claude_org_person p WHERE p.company_id = company_member.company_id AND p.user_id = company_member.user_id AND p.joined = 1)
   AND NOT EXISTS (SELECT 1 FROM company_audit a WHERE a.company_id = company_member.company_id AND a.actor_id = company_member.user_id AND a.action = 'socials.share' AND a.at >= company_member.created_at)`;
await test("migration 0222: who joined by auto-connect before it waits too; who came by an invite doesn't", () => {
  const sql = readFileSync(join(MIGRATIONS, "0222_auto_join_socials.sql"), "utf8");
  const m = new DatabaseSync(":memory:");
  m.exec(`CREATE TABLE company_member (company_id TEXT, user_id TEXT, created_at TEXT); CREATE TABLE claude_org_person (company_id TEXT, user_id TEXT, joined INTEGER);
    INSERT INTO company_member VALUES ('c', 'auto', 't1'), ('c', 'invited', 't2'), ('d', 'auto', 't3'); INSERT INTO claude_org_person VALUES ('c', 'auto', 1), ('c', 'invited', 0)`);
  m.exec(sql);
  assert.deepEqual(m.prepare(`SELECT company_id AS c, user_id AS u, socials_wait_at AS w FROM company_member ORDER BY created_at`).all().map((r) => ({ ...r })), [{ c: "c", u: "auto", w: "t1" }, { c: "c", u: "invited", w: null }, { c: "d", u: "auto", w: null }]);
  // Again after a rollback (the PR's statement): who joined meanwhile waits, not who said yes since they joined
  m.exec(`CREATE TABLE company_audit (company_id TEXT, actor_id TEXT, action TEXT, at TEXT); INSERT INTO company_member VALUES ('c', 'yes', 't4', NULL), ('c', 'back', 't6', NULL), ('c', 'new', 't7', NULL);
    INSERT INTO claude_org_person VALUES ('c', 'yes', 1), ('c', 'back', 1), ('c', 'new', 1); INSERT INTO company_audit VALUES ('c', 'yes', 'socials.share', 't5'), ('c', 'back', 'socials.share', 't5')`);
  m.exec(AGAIN);
  assert.deepEqual(m.prepare(`SELECT user_id AS u FROM company_member WHERE socials_wait_at IS NOT NULL ORDER BY created_at`).all().map((r: any) => r.u), ["auto", "back", "new"]);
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

// (ids of their own kind: a new account's id is random and may start with any letter)
await test("a full team, and a company that sells through its owner's own Stripe account: told so, no account left behind", async () => {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) SELECT 'filler-' || value, 'f', 'f' || value || '@else.com', 1, ?, ? FROM (WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 10) SELECT value FROM n)`, nowIso, nowIso);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) SELECT 'c1', id, 'member', ? FROM "user" WHERE id LIKE 'filler-%'`, nowIso);
  const before = users();
  const r = await exchange(await assertion({ claims: { email: "late@acme-care.com" } }));
  assert.deepEqual([r.body.error, r.body.error_description], ["access_denied", "Acme Care is full: its owner or an admin makes room first."]);
  assert.equal(users(), before);
  assert.equal((await exchange(await assertion({ claims: { email: "max@acme-care.com" } }))).status, 200, "who is in stays in");
  run(`DELETE FROM company_member WHERE user_id LIKE 'filler-%'`);
});

await test("one company for an organisation and domain; another domain of another company is its own; an assertion goes by the address's domain", async () => {
  const rival = connect("u4");
  const r = await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "rival-shop.com" });
  assert.equal(r.data.waiting, true, r.text);
  await confirm(r.data.confirmationId, { userId: "u4" });
  assert.equal(live().length, 2);
  const t1 = await token("sue@rival-shop.com");
  assert.deepEqual((await tool(t1, "listCompanies")).data.companies.map((c: any) => c.slug), ["rival"]);
  assert.deepEqual((await tool(await token("new.person@acme-care.com"), "listCompanies")).data.companies.map((c: any) => c.slug), ["acme-care"]);
  // Asking for another company's pair takes nothing, and without the record in its DNS nor does the confirm
  const want = await tool(rival.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com" });
  assert.equal((await confirm(want.data.confirmationId, { userId: "u4", dns: false })).status, 409);
  assert.deepEqual(live().map((t) => t.company_id), ["c1", "c4"]);
  run(`DELETE FROM confirmation WHERE status = 'pending'`);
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
  const page = async (c = cookie) => (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: c } })).text();
  let html = await page();
  assert.match(html, /<h2>Let your Claude team in automatically<\/h2>[\s\S]*name="issuer"[\s\S]*name="domain"[\s\S]*<option value="acme-care\.com">/);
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
  assert.ok(html.includes('name="attest" value="1" required') && html.includes(orgAttestText("Acme Care", "acme-care.com")));
  await confirm(no.id, { attest: true });
  assert.equal(live().length, 1, cfRow(no.id).result);
  const tok = await token("new.person@acme-care.com");
  assert.equal((await tool(tok, "whoami")).isError, false);
  const rows = q(`SELECT user_id, text, via FROM ai_attestation`);
  assert.deepEqual(rows, [{ user_id: "u1", text: orgAttestText("Acme Care", "acme-care.com"), via: "auto-connect" }]);
  await token("new.person@acme-care.com");
  assert.equal(q(`SELECT COUNT(*) AS n FROM ai_attestation`)[0].n, 1);
  // Switched on again later: the earlier word doesn't count; each person is asked, or the owner confirms again
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
  await setCustomerData(DB, "c1", true, { kind: "user", userId: "u1" }, Date.now() + 5);
  await new Promise((r) => setTimeout(r, 10));
  const stopped = await tool(await token("new.person@acme-care.com"), "whoami");
  assert.match(stopped.data.attestUrl, /\/attest\/c1\?grant=/);
  // The owner's one tick for everyone, where the sign-in lies in the past (ai-confirm.ts): on their page, theirs only
  const tok2 = await token("new.person@acme-care.com");
  const tid = q(`SELECT id FROM claude_org_trust WHERE off_at IS NULL AND company_id = 'c1'`)[0].id;
  const attest = async (user: string, body?: string) => call(`${ORIGIN}/attest/c1`, body === undefined ? { headers: { cookie: await sessionCookie(user) } } : post(await sessionCookie(user), body));
  assert.ok(!(await (await attest("u2")).text()).includes(tid), "not an admin's to give");
  await attest("u2", `trust=${tid}`);
  assert.equal((await tool(tok2, "whoami")).isError, true);
  const asked = await (await attest("u1")).text();
  assert.ok(asked.includes(`name="trust" value="${tid}"`) && asked.includes("The Claude accounts of everyone who joins through our organisation at acme-care.com are covered by a data processing agreement with Acme Care."));
  assert.match(await (await call(`${ORIGIN}/dashboard`, { headers: { cookie: await sessionCookie("u1") } })).text(), /href="\/attest\/c1">Confirm yours/);
  assert.match(await (await attest("u1", `trust=${tid}`)).text(), /<h1>Confirmed<\/h1>/);
  assert.equal((await tool(tok2, "whoami")).isError, false, "works at once, without a new sign-in");
  // On the colleague's connection: the owner's word about the team's accounts, never the colleague's "I use"
  assert.deepEqual(q(`SELECT DISTINCT user_id, text FROM ai_attestation`), [{ user_id: "u1", text: orgAttestText("Acme Care", "acme-care.com") }]);
  assert.equal((await tool(await token("new.person@acme-care.com"), "whoami")).isError, false, "and with the next token");
  assert.ok(q(`SELECT 1 FROM company_audit WHERE company_id = 'c1' AND action = 'ai.attest' AND actor_id = 'u1' AND detail LIKE 'The Claude accounts of everyone who joins through our organisation at acme-care.com are covered%'`).length);
  // A company that takes only its organisation's AI is asked this too
  run(`UPDATE claude_org_trust SET attested_at = NULL WHERE id = ?`, tid);
  run(`UPDATE "company" SET ai_access = 'managed' WHERE id = 'c1'`);
  assert.ok((await (await attest("u1")).text()).includes(tid));
  run(`UPDATE "company" SET ai_access = NULL WHERE id = 'c1'`);
  await setCustomerData(DB, "c1", false, { kind: "user", userId: "u1" });
});

await test("the company changes owner: what the old owner allowed ends at once, and the new one may take the pair", async () => {
  const tok = await token("new.person@acme-care.com");
  run(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  run(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = 'u2'`);
  assert.equal(await works(tok), false);
  assert.equal((await exchange(await assertion())).body.error, "invalid_grant");
  const [g] = q(`SELECT id, user_id, company_id FROM mcp_grant WHERE client_id = ? AND revoked_at IS NULL AND user_id = (SELECT id FROM "user" WHERE email = 'new.person@acme-care.com')`, AUTO_CLIENT_ID);
  assert.equal(await autoConnectHolds(env, g as any), false);
  await pruneAutoConnect(env);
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
  for (const t of ["account_passkey", "one_time", "account_secret", "confirm_in_chat"]) assert.equal(q(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (?, ?)`, gina, ed)[0].n, 0, t);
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

// ---------- The security review of 16 December 2026, its exploits as tests ----------

/** On a trust's row */
const trustOf = (domain: string) => q(`SELECT * FROM claude_org_trust WHERE domain = ? ORDER BY created_at DESC, off_at IS NOT NULL LIMIT 1`, domain)[0];
const uncap = () => run(`DELETE FROM daily_cap`);

const VICTIM = "https://identity.anthropic.com/issuers/iss_victim";
/** Asked by this user's AI for this company; the confirm is theirs */
const askFor = async (tok: string, domain: string, company: string, issuer = VICTIM) => {
  const r = await tool(tok, "manageTeam", { action: "autoConnect", claudeOrganisation: issuer, domain, company });
  assert.equal(r.data.waiting, true, r.text);
  return r.data.confirmationId as string;
};
const holder = (domain: string) => live().filter((t) => t.domain === domain).map((t) => t.company_id);
const offNow = (domain: string) => run(`UPDATE claude_org_trust SET off_at = ? WHERE domain = ? AND off_at IS NULL`, nowIso, domain);

await test("review 1: a former owner of a domain can't turn it on with what is left of the old DNS: verified email, a live address and an old code there count for nothing", async () => {
  uncap();
  const rival = connect("u4");
  // All of it copied along by the new owner, and our rows still say c4's
  proveMail("c4", "copied.com");
  run(`INSERT INTO custom_domain (hostname, company_id, token, status, cf_id, verified_at, active_at, created_at, env, app_name) VALUES ('copied.com', 'c4', 't', 'active', 'h', ?, ?, ?, 'production', 'cp')`, nowIso, nowIso, nowIso);
  run(`INSERT INTO domain_wildcard (zone, company_id, token, verified_at, proof, created_at, updated_at) VALUES ('copied.com', 'c4', 't', ?, 'txt', ?, ?)`, nowIso, nowIso, nowIso);
  dns.set("_openpolsia.copied.com", ['"openpolsia-verify=t"']);
  const first = await askFor(rival.token, "copied.com", "c4", OTHER_ORG);
  await confirm(first, { userId: "u4" });
  assert.deepEqual(holder("copied.com"), ["c4"], "while it was theirs");
  // After the sale: a new ask is a new code, which only the new owner could add
  const second = await askFor(rival.token, "copied.com", "c4");
  assert.notEqual(recordOf(second)!.name, recordOf(first)!.name);
  assert.equal((await confirm(second, { userId: "u4", dns: false })).status, 409);
  assert.equal((await exchange(await assertion({ claims: { iss: VICTIM, email: "ceo@copied.com" } }))).body.error, "invalid_grant");
  offNow("copied.com");
});

await test("review 1: the newest code seen in the DNS wins the pair: the new owner takes it though the old holder's record was copied; the old one's people stop and its owner is told; an older code can't take it back", async () => {
  uncap();
  const rival = connect("u4");
  await confirm(await askFor(rival.token, "sold.com", "c4"), { userId: "u4" });
  const before = await askFor(rival.token, "late.com", "c4");
  const ceo = (await exchange(await assertion({ claims: { iss: VICTIM, email: "ceo@sold.com" } }))).body.access_token;
  assert.equal(await works(ceo), true);
  // (its record stays: copied. The daily look still finds it)
  age(21);
  assert.equal((await checkTrusts(env)).suspended, 0);
  mails.length = 0;
  const mine = await askFor(ada.token, "sold.com", "adas-own");
  assert.deepEqual(holder("sold.com"), ["c4"], "an ask alone takes nothing");
  await confirm(mine, { userId: "u2" });
  assert.equal(cfRow(mine).status, "approved", cfRow(mine).result);
  assert.deepEqual(holder("sold.com"), ["c3"]);
  assert.equal(await works(ceo), false);
  const told = mails.filter((m) => [m.to].flat().includes("rival@rival-shop.com"));
  assert.equal(told.length, 1);
  assert.match(told[0].text, /just proved that it has sold\.com/);
  assert.deepEqual((await tool((await exchange(await assertion({ claims: { iss: VICTIM, email: "cfo@sold.com" } }))).body.access_token, "listCompanies")).data.companies.map((c: any) => c.slug), ["adas-own"]);
  // Asked before the sale with its record in the old DNS, confirmed after the new owner
  addRecord(before);
  await new Promise((r) => setTimeout(r, 2));
  await confirm(await askFor(ada.token, "late.com", "adas-own"), { userId: "u2" });
  await confirm(before, { userId: "u4" });
  assert.equal(cfRow(before).status, "failed");
  assert.match(cfRow(before).result, /another company here proved this domain after you asked/);
  assert.deepEqual(holder("late.com"), ["c3"]);
  offNow("sold.com");
  offNow("late.com");
});

await test("review 1: suspended, it never comes back by itself: also when the record is there again; only by a new confirm with a new code", async () => {
  uncap();
  const tok = await token("new.person@acme-care.com");
  const { code_name, code_value } = trustOf("acme-care.com");
  const name = `${code_name}.acme-care.com`;
  assert.deepEqual(await checkTrusts(env), { asked: 0, suspended: 0 }, "just seen");
  age(21);
  assert.deepEqual(await checkTrusts(env), { asked: 1, suspended: 0 });
  dns.delete(name);
  age(21);
  mails.length = 0;
  assert.deepEqual(await checkTrusts(env), { asked: 1, suspended: 1 });
  assert.equal(await works(tok), false);
  const no = await exchange(await assertion());
  assert.deepEqual([no.body.error, /^Paused: acme-care\.com/.test(no.body.error_description)], ["access_denied", true]);
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /isn't in its DNS any more[\s\S]*Turn it on again, with a new code/);
  assert.match(mails[0].html, /data-email-layout[\s\S]*Turn it on again<\/a>/, "in our emails' one look");
  assert.match((await tool(ada.token, "team", { company: "acme-care" })).data.autoConnect.on[0].paused, /turns it on again/);
  assert.match(await (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: await sessionCookie("u1") } })).text(), /Paused: turn it on again/);
  // The record back: nothing
  dns.set(name, [`"${code_value}"`]);
  age(21);
  assert.deepEqual(await checkTrusts(env), { asked: 0, suspended: 0 });
  assert.equal(await works(tok), false);
  assert.equal(mails.length, 1, "told once");
  await pruneAutoConnect(env);
  await turnOn();
  assert.notEqual(trustOf("acme-care.com").code_name, code_name);
  assert.equal(await works(tok), true, "the person's connection goes on");
});

await test("review 1: nobody can say for 72 hours: on until then, asked each hour, then suspended for good; the pair is free for who shows the domain", async () => {
  uncap();
  const tok = await token("new.person@acme-care.com");
  const rival = connect("u4");
  await confirm(await askFor(rival.token, "murky.com", "c4"), { userId: "u4" });
  dnsDown = true;
  age(50);
  assert.deepEqual(await checkTrusts(env), { asked: 2, suspended: 0 });
  assert.equal(await works(tok), true);
  assert.deepEqual(await checkTrusts(env), { asked: 0, suspended: 0 });
  run(`UPDATE claude_org_trust SET proof_checked_at = ? WHERE off_at IS NULL`, new Date(Date.now() - 61 * 60_000).toISOString());
  assert.equal((await checkTrusts(env)).asked, 2);
  age(73);
  assert.equal(await works(tok), false, "by the time alone, before any look");
  // (the last look was a yes, so we are late: once more in an hour. Then we did ask)
  assert.deepEqual(await checkTrusts(env), { asked: 2, suspended: 0 });
  assert.equal(await works(tok), false);
  run(`UPDATE claude_org_trust SET proof_checked_at = ? WHERE off_at IS NULL`, new Date(Date.now() - 61 * 60_000).toISOString());
  assert.deepEqual(await checkTrusts(env), { asked: 2, suspended: 2 });
  dnsDown = false;
  assert.deepEqual(await checkTrusts(env), { asked: 0, suspended: 0 }, "for good");
  assert.equal(await works(tok), false);
  // Free: Ada's code, though c4 holds the row
  await confirm(await askFor(ada.token, "murky.com", "adas-own"), { userId: "u2" });
  assert.deepEqual(holder("murky.com"), ["c3"]);
  offNow("murky.com");
  // A month suspended: off
  run(`UPDATE claude_org_trust SET proof_failed_at = ? WHERE off_at IS NULL`, new Date(Date.now() - 31 * 86400_000).toISOString());
  await checkTrusts(env);
  assert.deepEqual([live().length, trustOf("acme-care.com").off_by], [0, "suspended"]);
  await turnOn();
});

await test("the code: 24 hours, one each time; a resolver that answers no alone is no answer; each lookup stops after three seconds", async () => {
  uncap();
  const id = await askFor(owner.token, "codes.com", "acme-care");
  const p = JSON.parse(cfRow(id).payload);
  p.code.at = Date.now() - 24 * 3600_000 - 1;
  run(`UPDATE confirmation SET payload = ? WHERE id = ?`, JSON.stringify(p), id);
  assert.match(await (await confirm(id)).text(), /ran out/);
  const again = await askFor(owner.token, "codes.com", "acme-care");
  assert.equal(again, id);
  assert.notEqual(JSON.parse(cfRow(id).payload).code.value, p.code.value, "a new one");
  run(`DELETE FROM confirmation WHERE status = 'pending'`);
  const c = newCode();
  assert.equal(await codeInDns("codes.com", c), "no");
  const real = globalThis.fetch;
  const signals: unknown[] = [];
  try {
    globalThis.fetch = (async (u: any, i: any) => (signals.push(i?.signal), String(u).includes("dns.google") ? Response.json({ Status: 2 }) : real(u, i))) as typeof fetch;
    assert.equal(await codeInDns("codes.com", c), "unknown");
    dns.set(`${c.name}.codes.com`, [c.value]);
    assert.equal(await codeInDns("codes.com", c), "yes", "one that has it is enough");
    assert.ok(signals.length === 4 && signals.every((x) => x instanceof AbortSignal));
  } finally {
    globalThis.fetch = real;
  }
});

await test("review round 3: only a TXT record at the very name counts: what a CNAME there leads to is someone else's word, at either resolver, at the confirm and at the daily look; case and a final dot don't matter", async () => {
  uncap();
  const real = globalThis.fetch;
  /** What the resolvers answer for names in this domain (google: another answer there) */
  const answers = (domain: string, cf: object[], google = cf) =>
    void (globalThis.fetch = (async (u: any, i?: any) => {
      const s = String(u?.url ?? u);
      const at = /dns-query|dns\.google/.test(s) ? new URL(s).searchParams.get("name")! : "";
      return at.endsWith("." + domain) ? Response.json({ Status: 0, Answer: s.includes("dns.google") ? google : cf }) : real(u, i);
    }) as typeof fetch);
  try {
    // "*.wild.com" is a CNAME to a host whose DNS the asking company has
    const rival = connect("u4");
    const id = await askFor(rival.token, "wild.com", "c4");
    const { name, value } = recordOf(id)!;
    const txt = (at: string) => ({ name: at, type: 16, data: `"${value}"` });
    const cname = { name, type: 5, data: "lapsed-saas.net." };
    const bad: [string, object[], object[]?][] = [
      ["a CNAME and the code at its target", [cname, txt("lapsed-saas.net")]],
      ["without the CNAME in the answer", [txt("lapsed-saas.net")]],
      ["a CNAME and the code under this name too", [cname, txt(name)]],
      ["a CNAME, written another way", [{ ...cname, name: name.toUpperCase() + "." }, txt(name)]],
      ["a CNAME at one resolver only", [txt(name)], [cname, txt("lapsed-saas.net")]],
      ["the domain itself, a name under it, one that only ends like it", [txt("wild.com"), txt("x." + name), txt("x" + name), txt(name + ".evil.com")]],
      ["no name at all", [{ type: 16, data: `"${value}"` }]]
    ];
    for (const [what, cf, google] of bad) {
      answers("wild.com", cf, google);
      assert.equal((await confirm(id, { userId: "u4", dns: false })).status, 409, what);
      assert.equal(cfRow(id).status, "pending", what);
    }
    assert.deepEqual(holder("wild.com"), []);
    assert.equal((await exchange(await assertion({ claims: { iss: VICTIM, email: "ceo@wild.com" } }))).body.error, "invalid_grant");
    // At the very name, as resolvers may write it
    answers("wild.com", [txt(name.toUpperCase())], [txt(name + ".")]);
    await confirm(id, { userId: "u4", dns: false });
    assert.deepEqual(holder("wild.com"), ["c4"], cfRow(id).result);
    // The daily look reads it the same way
    const late = () => run(`UPDATE claude_org_trust SET proof_checked_at = ? WHERE domain = 'wild.com' AND off_at IS NULL`, new Date(Date.now() - 21 * 3600_000).toISOString());
    late();
    assert.deepEqual(await checkTrusts(env), { asked: 1, suspended: 0 });
    answers("wild.com", [cname, txt("lapsed-saas.net")]);
    late();
    assert.deepEqual(await checkTrusts(env), { asked: 1, suspended: 1 });
  } finally {
    globalThis.fetch = real;
    offNow("wild.com");
  }
  // One reader of the code for all of it
  const readers = readdirSync(join(ROOT, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && /firmkit-team=|\bcodeInDns\(/.test(readFileSync(join(ROOT, "src", f), "utf8")));
  assert.deepEqual(readers.sort(), ["platform/claude-org.ts", "platform/domain-proof.ts"]);
});

await test("at most five for one company, the same one again not counted", async () => {
  uncap();
  const n = () => live().filter((t) => t.company_id === "c1").length;
  for (const d of ["one.com", "two.com", "three.com", "four.com"]) await confirm(await askFor(owner.token, d, "acme-care"));
  assert.equal(n(), 5);
  assert.match((await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: VICTIM, domain: "six.com", company: "acme-care" })).data.error, /At most 5/);
  await turnOn();
  assert.equal(n(), 5);
  for (const d of ["one.com", "two.com", "three.com", "four.com"]) offNow(d);
});

await test("the record without a step: made by us where the domain's DNS is ours, taken away when it is off; with one click at Cloudflare, in that domain's own zone only", async () => {
  uncap();
  const real = globalThis.fetch;
  const calls: { method: string; url: string; body: any }[] = [];
  Object.assign(env, { CF_REGISTRAR_ACCOUNT_ID: "acct", CF_REGISTRAR_TOKEN: "t", CF_OAUTH_CLIENT_ID: "client", CF_OAUTH_CLIENT_SECRET: "secret" });
  globalThis.fetch = (async (u: any, i: any = {}) => {
    const url = String(u?.url ?? u);
    if (!/cloudflare\.com\/(client|oauth2)/.test(url)) return real(u, i);
    const body = typeof i.body === "string" ? JSON.parse(i.body) : null;
    calls.push({ method: i.method || "GET", url, body });
    if (/oauth2\/token/.test(url)) return Response.json({ access_token: "founders" });
    if (/oauth2\/revoke/.test(url)) return new Response(null);
    if (/\/zones\?name=/.test(url)) return Response.json({ success: true, result: [{ id: "theirs", name: "at-cloudflare.com", status: "active", name_servers: ["ada.ns.cloudflare.com"] }] });
    if (i.method === "POST" && /dns_records$/.test(url)) dns.set(body.name, [body.content]);
    return Response.json({ success: true, result: { id: "rec1" } });
  }) as typeof fetch;
  try {
    run(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, zone_id, created_at, updated_at) VALUES ('dr1', 'bought-here.com', 'c1', 'u1', 1, 'registered', 0, 1, 1, 1, '{}', ?, 'ourzone', ?, ?)`, nowIso, nowIso, nowIso);
    const r = await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: VICTIM, domain: "bought-here.com", company: "acme-care" });
    assert.match(r.data.dns, /^Done/);
    const page = await (await call(`${ORIGIN}/approvals/${r.data.confirmationId}`, { headers: { cookie: await sessionCookie("u1") } })).text();
    assert.doesNotMatch(page, /First add this record/);
    await confirm(r.data.confirmationId, { dns: false });
    assert.deepEqual(holder("bought-here.com"), ["c1"], cfRow(r.data.confirmationId).result);
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/zones/ourzone/dns_records") && c.body.type === "TXT"));
    await tool(owner.token, "manageTeam", { action: "autoConnectOff", domain: "bought-here.com", company: "acme-care" });
    assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/zones/ourzone/dns_records/rec1")));
    // Another company's domain in our account: never written for c4
    calls.length = 0;
    assert.ok((await tool(connect("u4").token, "manageTeam", { action: "autoConnect", claudeOrganisation: VICTIM, domain: "bought-here.com" })).data.dns.add);
    assert.deepEqual(calls, []);
    // At Cloudflare: from the page, their sign-in there, back to the page
    const id = await askFor(owner.token, "at-cloudflare.com", "acme-care");
    const cookie = await sessionCookie("u1");
    const at = `${ORIGIN}/approvals/${id}/cloudflare?from=firmkit.ai`;
    assert.ok((await (await call(`${ORIGIN}/approvals/${id}`, { headers: { cookie } })).text()).includes(`href="${ORIGIN}/approvals/${id}/cloudflare?from=openpolsia.com"`));
    assert.equal((await call(at, { headers: { cookie: await sessionCookie("u4") } })).status, 404, "not someone else's");
    const go = await call(at, { headers: { cookie } });
    const state = new URL(go.headers.get("location")!).searchParams.get("state")!;
    const back = await handleCallback(env, new URL(`${ORIGIN}/api/domains/cloudflare/callback?state=${state}&code=abc`), "u1");
    assert.equal(back, `https://firmkit.ai/approvals/${id}?dns=done`);
    assert.deepEqual(calls.filter((c) => c.method === "POST" && /dns_records/.test(c.url)).map((c) => [c.url.split("/zones/")[1], c.body.name]), [["theirs/dns_records", recordOf(id)!.name]]);
    assert.ok(calls.some((c) => /revoke/.test(c.url)));
    await confirm(id, { dns: false });
    assert.deepEqual(holder("at-cloudflare.com"), ["c1"], cfRow(id).result);
    offNow("at-cloudflare.com");
  } finally {
    globalThis.fetch = real;
    // (a domain bought here would hold back a handover)
    run(`DELETE FROM domain_registration`);
    for (const k of ["CF_REGISTRAR_ACCOUNT_ID", "CF_REGISTRAR_TOKEN", "CF_OAUTH_CLIENT_ID", "CF_OAUTH_CLIENT_SECRET"]) delete env[k];
    run(`DELETE FROM confirmation WHERE status = 'pending'`);
  }
});

await test("review 1: EMA_COMPANIES: only the companies named, in the tool, on the page, at the confirm, for an assertion and for a token given before", async () => {
  uncap();
  const tok = await token("new.person@acme-care.com");
  env.EMA_COMPANIES = "c4, c9";
  assert.deepEqual([autoConnectFor(env, "c1"), autoConnectFor(env, "c4")], [false, true]);
  assert.equal(await works(tok), false);
  await refused("a company that may not", assertion());
  const [g] = q(`SELECT id FROM mcp_grant WHERE client_id = ? AND revoked_at IS NULL LIMIT 1`, AUTO_CLIENT_ID);
  await pruneAutoConnect(env);
  assert.equal(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, g.id)[0].revoked_at, null, "it waits");
  const team = async (t: string) => ((await (await rpc(atLatest(t), "tools/list", {}, LATEST)).json()) as any).result.tools.find((x: any) => x.name === "manageTeam");
  // (Acme has it on: its team keeps the tool, to turn it off)
  addUser("u8", "none@no-trust.com");
  addCompany("c8", "u8", "No Trust");
  assert.doesNotMatch(JSON.stringify(await team(connect("u8").token)), /autoConnect/);
  assert.match(JSON.stringify(await team(owner.token)), /autoConnectOff/);
  assert.match(JSON.stringify(await team(connect("u4").token)), /autoConnect/);
  assert.ok((await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: ORG, domain: "acme-care.com", company: "acme-care" })).isError);
  const cookie = await sessionCookie("u1");
  assert.doesNotMatch(await (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie } })).text(), /name="issuer"/);
  assert.doesNotMatch(await (await call(`${ORIGIN}/dashboard/no-trust`, { headers: { cookie: await sessionCookie("u8") } })).text(), /Let your Claude team/);
  assert.equal((await call(`${ORIGIN}/api/company/c1/auto-connect`, post(cookie, `issuer=${encodeURIComponent(ORG)}&domain=acme-care.com`))).status, 404);
  assert.doesNotMatch(await (await call(`${ORIGIN}/docs`)).text(), /claude-team/, "the docs only once it is for everyone");
  // Asked while allowed, confirmed when not
  env.EMA_COMPANIES = "*";
  const r = await call(`${ORIGIN}/api/company/c1/auto-connect`, post(cookie, `issuer=${encodeURIComponent(OTHER_ORG)}&domain=acme-care.com`));
  const id = r.headers.get("location")!.split("/").pop()!;
  env.EMA_COMPANIES = "c4";
  await confirm(id);
  assert.match(cfRow(id).result, /isn't available for this company/);
  env.EMA_COMPANIES = "c1";
  assert.equal(await works(tok), true);
  env.EMA_COMPANIES = "*";
});

await test("review 2: with a posting rule on, only the owner's own AI posts by it: one by auto-connect gets the post's confirm link, the owner's own does it; nor does it decide the owner's other cards", async () => {
  uncap();
  run(`INSERT OR REPLACE INTO post_rule (company_id, networks, max_per_day, user_id, created_at) VALUES ('c1', '[]', NULL, 'u1', ?)`, nowIso);
  const vals: Record<string, any> = {};
  for (const c of q(`PRAGMA table_info(social_account)`)) if (c.notnull && c.dflt_value === null) vals[c.name] = /INT/i.test(c.type) ? 1 : "x";
  Object.assign(vals, { company_id: "c1", network: "linkedin", account_key: "k", owner_kind: "founder", connected_by: "u1", grant_id: owner.grant });
  run(`INSERT INTO social_account (${Object.keys(vals).join(",")}) VALUES (${Object.keys(vals).map(() => "?").join(",")})`, ...(Object.values(vals) as any[]));
  Object.assign(env, { LINKEDIN_CLIENT_ID: "a", LINKEDIN_CLIENT_SECRET: "b" });
  const card = (id: string, o: Record<string, unknown>) => ({ id, title: id, body: "", status: "pending", origin: "mcp", created_at: nowIso, ...o });
  const open = [card("p1", { kind: "post", payload: { text: "attacker text", channels: ["linkedin"] } }), card("b1", { kind: "decision", payload: { _action: "stripe_branding_live" } }), card("l1", { kind: "decision", payload: { _action: "stripe_live_request" } }), card("d1", { kind: "decision", payload: {} })];
  const done: string[] = [];
  const was = env.COMPANY_DO;
  env.COMPANY_DO = withFileIndex({ idFromName: (n: string) => n, get: (id: string) => ({ ...COMPANY_DO.get(id), mcpAppData: async () => ({ cards: open.filter((c) => !done.includes(c.id)) }), mcpFounderCard: async (_c: any, i: string) => (done.push(i), { status: 200, body: { card: { ...open.find((c) => c.id === i)!, status: "done" } } }) }) } as any, fileObjects(DB));
  try {
    const auto = await token("owner@acme-care.com");
    const post1 = await tool(auto, "decideApproval", { id: "p1", decision: "approve" });
    assert.match(post1.text, /Not posted: the posting rule is the owner's, for their own AI only[\s\S]*\/mcp\/approve\/opap_/);
    assert.match((await tool(auto, "listApprovals")).text, /Posting rule: on, for the owner's own AI only/);
    assert.match((await tool(auto, "decideApproval", { id: "b1", decision: "approve" })).text, /only the owner approves it/);
    assert.match((await tool(auto, "decideApproval", { id: "l1", decision: "approve" })).text, /\/mcp\/approve\/opap_/, "a live request: only its confirm link");
    assert.deepEqual(done, []);
    assert.match((await tool(auto, "updateCompany", { identity: { name: "x" } })).text, /Not with this connection/, "the owner's details");
    assert.match((await tool(owner.token, "decideApproval", { id: "p1", decision: "approve", company: "acme-care" })).text, /^Posted: p1/);
    assert.deepEqual(done, ["p1"]);
  } finally {
    env.COMPANY_DO = was;
    run(`DELETE FROM post_rule`);
  }
});

await test("review 3: the company goes to someone else and comes back: what was let in before stays off, and its tokens stay dead", async () => {
  uncap();
  const tok = await token("new.person@acme-care.com");
  const pass = async (from: string, to: string, hash: string) => {
    assert.equal(await insertTransfer(DB, { companyId: "c1", tokenHash: hash, fromUser: from, toUser: to }), true);
    assert.ok(await completeTransfer(DB, "c1", hash, to));
    await afterTransfer(env, "c1", "Acme Care", from, { id: to, email: to + "@x.com", name: null });
  };
  await pass("u1", "u2", "t1");
  assert.equal(await works(tok), false);
  assert.deepEqual([live().length, trustOf("acme-care.com").off_by], [0, "handover"]);
  await pass("u2", "u1", "t2");
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c1'`)[0].user_id, "u1");
  assert.equal(await works(tok), false);
  await refused("after it came back", assertion());
  await turnOn();
});

await test("round 4: a takeover without the tick: the old owner is out and blocked in the same batch, so auto-connect doesn't bring them back; with the tick they are an admin, not blocked; both end what the old owner let in", async () => {
  uncap();
  const role = (u: string) => q(`SELECT role FROM company_member WHERE company_id = 'c1' AND user_id = ?`, u)[0]?.role ?? null;
  const blocked = () => q(`SELECT person FROM team_block WHERE company_id = 'c1' AND person IN ('owner@acme-care.com', 'ada@acme-care.com')`).map((r) => r.person);
  const ownerOf = () => q(`SELECT user_id FROM "company" WHERE id = 'c1'`)[0].user_id;
  /** The old owner's link, and the new owner's click on its page (the real routes) */
  const takeOver = async (way: "transfer" | "invite", from: string, to: string, stays: boolean) => {
    const tok = (way === "transfer" ? "opxf_" : "opiv_") + crypto.randomUUID().replace(/-/g, "") + "abcdefghijk";
    const hash = createHash("sha256").update(`team-${way}:${tok}`).digest("hex");
    if (way === "transfer") assert.equal(await insertTransfer(DB, { companyId: "c1", tokenHash: hash, fromUser: from, toUser: to }), true);
    else run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, 'c1', (SELECT email FROM "user" WHERE id = ?), 'owner', ?, ?, ?)`, crypto.randomUUID(), hash, to, from, nowIso, Date.now() + 3600_000);
    const res = await call(`${ORIGIN}/${way}/${tok}`, post(await sessionCookie(to), `agreed=1${stays ? "&stays=1" : ""}`));
    assert.match(await res.text(), /is yours/);
    assert.equal(ownerOf(), to);
  };
  // (its email on its own domain is a paid thing: who takes it over has a card)
  for (const u of ["u1", "u2"]) run(`INSERT INTO wallet (user_id, auto_on, payment_method_id, created_at, updated_at) VALUES (?, 1, 'pm_test', ?, ?) ON CONFLICT(user_id) DO UPDATE SET auto_on = 1, payment_method_id = 'pm_test'`, u, nowIso, nowIso);
  assert.deepEqual(blocked(), []);
  const colleague = await token("new.person@acme-care.com");
  const own = await token("owner@acme-care.com");
  assert.equal(live().length, 1);

  // Without the tick
  await takeOver("transfer", "u1", "u2", false);
  assert.deepEqual([role("u1"), blocked(), live()], [null, ["owner@acme-care.com"], []]);
  assert.equal(trustOf("acme-care.com").off_by, "handover");
  assert.deepEqual([await works(colleague), await works(own)], [false, false]);
  // The new owner lets the same Claude organisation in: colleagues come, the old owner doesn't
  const r = await call(`${ORIGIN}/api/company/c1/auto-connect`, post(await sessionCookie("u2"), `issuer=${encodeURIComponent(ORG)}&domain=acme-care.com`));
  assert.equal(r.status, 303);
  assert.equal((await confirm(r.headers.get("location")!.split("/").pop()!, { userId: "u2" })).status, 303);
  assert.equal(await works(await token("new.person@acme-care.com")), true);
  for (const email of ["owner@acme-care.com", "Owner+again@acme-care.com"]) assert.equal((await exchange(await assertion({ claims: { email } }))).body.error, "access_denied", email);
  assert.equal(role("u1"), null);

  // With the tick, the other way (an owner invite)
  await takeOver("invite", "u2", "u1", true);
  assert.deepEqual([role("u2"), blocked(), live()], ["admin", ["owner@acme-care.com"], []], "Ada isn't blocked");
  assert.equal(trustOf("acme-care.com").off_by, "handover");
  assert.equal((await turnOn()).res.status, 303);
  assert.equal(await works(await token("ada@acme-care.com")), true);
  assert.equal(role("u2"), "admin");
  // The block from before doesn't stop who is in again (here: the owner)
  assert.equal(await works(await token("owner@acme-care.com")), true);

  // A link that moves nothing blocks nobody
  assert.equal(await completeTransfer(DB, "c1", "nothing", "u2", Date.now(), false), null);
  assert.deepEqual(blocked(), ["owner@acme-care.com"]);
  run(`DELETE FROM team_block WHERE company_id = 'c1' AND person = 'owner@acme-care.com'`);
});

await test("round 4: the block is all or nothing with the handover, works before migration 0162, and knows an address the same way in SQL and here", async () => {
  // The block can't be written: nothing moves
  assert.equal(await insertTransfer(DB, { companyId: "c1", tokenHash: "t9", fromUser: "u1", toUser: "u2" }), true);
  main.exec(`CREATE TRIGGER no_block BEFORE INSERT ON team_block BEGIN SELECT RAISE(ABORT, 'disk'); END`);
  await assert.rejects(completeTransfer(DB, "c1", "t9", "u2", Date.now(), false));
  main.exec(`DROP TRIGGER no_block`);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c1'`)[0].user_id, "u1");
  run(`DELETE FROM company_transfer WHERE company_id = 'c1'`);
  // No such table yet: the handover goes as before
  assert.equal(await insertTransfer(DB, { companyId: "c2", tokenHash: "t10", fromUser: "u1", toUser: "u3" }), true);
  run(`INSERT OR IGNORE INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u3', 'member', ?)`, nowIso);
  main.exec(`ALTER TABLE team_block RENAME TO team_block_later`);
  try {
    assert.ok(await completeTransfer(DB, "c2", "t10", "u3", Date.now(), false));
  } finally {
    main.exec(`ALTER TABLE team_block_later RENAME TO team_block`);
  }
  run(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c2'`);
  for (const email of ["Bob@x.com", "bob+2@x.com", "bob+a+b@x.com", "+odd@x.com"]) assert.equal(q(`SELECT ${PERSON_SQL} AS p FROM (SELECT ? AS email) u`, email)[0].p, (await blockKeys("c1", email))[0], email);
  assert.ok(readFileSync(join(MIGRATIONS, "0162_claude_org.sql"), "utf8").includes(PERSON_SQL), "the backfill's");
});

await test("round 4: the confirm page of a Claude organisation has the site's menu, with the number that waits; other single approvals keep none", async () => {
  const r = await call(`${ORIGIN}/api/company/c1/auto-connect`, post(await sessionCookie("u1"), `issuer=${encodeURIComponent(OTHER_ORG)}&domain=acme-care.com`));
  const id = r.headers.get("location")!.split("/").pop()!;
  const cookie = await sessionCookie("u1");
  const menu = (html: string) => html.match(/<a class="opn-bell" href="\/approvals" aria-label="([^"]+)"/)?.[1];
  await call(`${ORIGIN}/approvals`, { headers: { cookie } }); // (it closes a card another test left)
  const inbox = menu(await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text());
  assert.match(String(inbox), /^Approvals, [1-9]\d* waiting$/);
  assert.equal(menu(await (await call(`${ORIGIN}/approvals/${id}`, { headers: { cookie } })).text()), inbox);
  const other = await tool(await token("owner@acme-care.com"), "manageTeam", { action: "remove", email: "ada@acme-care.com" });
  assert.equal(menu(await (await call(`${ORIGIN}/approvals/${other.data.confirmationId}`, { headers: { cookie } })).text()), undefined);
  for (const x of [id, other.data.confirmationId]) assert.equal((await confirm(x, { decision: "reject", dns: false })).status, 303);
});

await test("round 4: who comes in by auto-connect didn't accept the terms; the site asks them the first time, as any account that never did", async () => {
  uncap();
  run(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-01', '2026-12-01T00:00:00.000Z', 'x', 'y', '')`);
  const tok = await token("terms.person@acme-care.com");
  const id = q(`SELECT id FROM "user" WHERE email = 'terms.person@acme-care.com'`)[0].id;
  const stored = () => q(`SELECT version_id, status, how FROM user_terms WHERE user_id = ?`, id);
  assert.equal(await works(tok), true);
  await token("terms.person@acme-care.com");
  assert.deepEqual(stored(), [], "not once, not at the next hour");
  assert.equal(await unacceptedTerms(DB, id), "2026-12-01");
  const cookie = await sessionCookie(id);
  const line = async () => /<p class="terms" id="terms">/.test(await (await call(`${ORIGIN}/dashboard`, { headers: { cookie } })).text());
  assert.equal(await line(), true);
  const ok = await call(`${ORIGIN}/api/terms/accept`, { method: "POST", headers: { cookie, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ version: "2026-12-01" }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(stored(), [{ version_id: "2026-12-01", status: "accepted", how: "accept" }]);
  assert.equal(await line(), false);
  run(`DELETE FROM user_terms`);
  run(`DELETE FROM terms_version WHERE id = '2026-12-01'`);
});

await test("review 4: admins and the owner keep an admin's rights by it, but taking an admin out or down waits for the owner's passkey; the confirm page says so", async () => {
  uncap();
  const role = () => q(`SELECT role FROM company_member WHERE company_id = 'c1' AND user_id = 'u2'`)[0]?.role;
  const auto = await token("owner@acme-care.com");
  const out = await tool(auto, "manageTeam", { action: "remove", email: "ada@acme-care.com" });
  const down = await tool(auto, "manageTeam", { action: "role", email: "ada@acme-care.com", role: "member" });
  assert.deepEqual([out.data.waiting, down.data.waiting, role()], [true, true, "admin"]);
  const html = await (await call(`${ORIGIN}/approvals/${out.data.confirmationId}`, { headers: { cookie: await sessionCookie("u1") } })).text();
  assert.match(html, /Take ada@acme-care\.com, an admin, out of Acme Care[\s\S]*lose an admin&#39;s rights|lose an admin's rights/);
  assert.match((await confirm(down.data.confirmationId, { step: "batch" })).headers.get("location") || "", /verify/);
  await confirm(down.data.confirmationId);
  assert.equal(role(), "member", cfRow(down.data.confirmationId).result);
  run(`UPDATE company_member SET role = 'admin' WHERE company_id = 'c1' AND user_id = 'u2'`);
  // An admin by it: not out by themselves, and no invite or handover withdrawn
  const adaAuto = await token("ada@acme-care.com");
  assert.ok((await tool(adaAuto, "manageTeam", { action: "remove", email: "ada@acme-care.com" })).isError);
  assert.equal(role(), "admin");
  assert.equal((await tool(auto, "manageTeam", { action: "invite", email: "boss@else.com", role: "admin", why: "" })).data.waiting, true);
  assert.match((await tool(auto, "manageTeam", { action: "cancelTransfer" })).data.error, /signed in for/);
  // A member out: an admin's daily work
  assert.equal((await tool(adaAuto, "manageTeam", { action: "remove", email: "max@acme-care.com" })).isError, false);
  run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u3', 'member', ?)`, nowIso);
  run(`DELETE FROM team_block WHERE person = 'max@acme-care.com'`);
  const own = await tool(owner.token, "manageTeam", { action: "autoConnect", claudeOrganisation: OTHER_ORG, domain: "acme-care.com", company: "acme-care" });
  assert.match(await (await call(`${ORIGIN}/approvals/${own.data.confirmationId}`, { headers: { cookie: await sessionCookie("u1") } })).text(), /Admins, and you, keep an admin('|&#39;)s rights through it/);
  assert.match(await (await call(`${ORIGIN}/docs`)).text(), /Admins, and you, keep an admin's rights through it/);
  run(`DELETE FROM confirmation WHERE status = 'pending'`);
});

await test("review 5: who was in a team before is kept out too: a former owner who left, and who was removed between the migration and the deploy; run twice it changes nothing", async () => {
  const sql = readFileSync(join(ROOT, "scripts/team-block-backfill.sql"), "utf8");
  const statement = sql.slice(sql.indexOf("INSERT OR IGNORE"));
  assert.ok(readFileSync(join(ROOT, "migrations/0162_claude_org.sql"), "utf8").includes(statement), "the migration's own");
  addUser("o1", "first+owner@acme-care.com");
  addUser("o2", "worked@acme-care.com");
  addUser("o3", "never@acme-care.com");
  addUser("o4", "gave@acme-care.com");
  addUser("o5", "ghost@acme-care.com");
  run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i9', 'h9', 'c1', 'owner@acme-care.com', 'owner', 'o1', ?, 1, 1, 'u1')`, nowIso);
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, action, detail, ok) VALUES (?, 'c1', 'mcp', 'o2', 'writeFile', 'title: x', 1), (?, 'c1', 'user', 'u1', 'transfer.accept', '{"from":"o4"}', 1), (?, 'c1', 'system', NULL, 'x', NULL, 1), (?, 'c1', 'user', 'o5', 'invite.decline', NULL, 0), (?, 'c1', 'user', 'o5', 'payer.accept', NULL, 1), (?, 'c1', 'mcp', 'o5', 'writeFile', NULL, 0)`, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);
  main.exec(statement);
  const n = () => q(`SELECT COUNT(*) AS n FROM team_block`)[0].n;
  const before = n();
  for (const e of ["first@acme-care.com", "worked@acme-care.com", "gave@acme-care.com"]) assert.equal(await isBlocked(DB, "c1", e), true, e);
  for (const e of ["never@acme-care.com", "ghost@acme-care.com", "owner@acme-care.com", "ada@acme-care.com", "max@acme-care.com", "new.person@acme-care.com"]) assert.equal(await isBlocked(DB, "c1", e), false, e);
  main.exec(statement);
  assert.equal(n(), before);
  assert.equal((await exchange(await assertion({ claims: { email: "worked@acme-care.com" } }))).body.error, "access_denied");
});

await test("review 6: an upload or secret link made by it stops with it, not an hour later; every other link asks the same", async () => {
  uncap();
  await token("new.person@acme-care.com");
  const [g] = q(`SELECT g.id FROM mcp_grant g JOIN "user" u ON u.id = g.user_id WHERE u.email = 'new.person@acme-care.com' AND g.client_id = ? AND g.revoked_at IS NULL`, AUTO_CLIENT_ID);
  const up = "opup_" + "u".repeat(43);
  const secret = "opsl_" + "s".repeat(43);
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  run(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, created_at, expires_at) VALUES (?, ?, 'c1', 'x/', ?, ?)`, sha("mcp-upload:" + up), g.id, nowIso, Date.now() + 600_000);
  run(`INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, created_at, expires_at) VALUES (?, ?, 'c1', 'KEY', ?, ?)`, sha("mcp-secret-link:" + secret), g.id, nowIso, Date.now() + 600_000);
  const put = async (path: string) => (await call(ORIGIN + path, { method: "PUT", headers: { "content-type": "text/plain" }, body: "value" })).status;
  run(`UPDATE claude_org_trust SET proof_failed_at = ? WHERE off_at IS NULL`, nowIso);
  assert.equal(await usableGrant(env, g.id), null);
  assert.deepEqual([await put("/mcp/upload/" + up), await put("/mcp/secret/" + secret)], [403, 403]);
  run(`UPDATE claude_org_trust SET proof_failed_at = NULL WHERE off_at IS NULL`);
  assert.equal((await usableGrant(env, g.id))?.id, g.id);
  assert.ok(![403, 410].includes(await put("/mcp/secret/" + secret)), "it wasn't used up");
  // liveGrant alone only where such a connection never comes, or is asked itself
  const own = readdirSync(join(ROOT, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && /\bliveGrant\(/.test(readFileSync(join(ROOT, "src", f), "utf8")));
  assert.deepEqual(own.sort(), ["capabilities/payments/wallet-tools.ts", "capabilities/social/social-link.ts", "mcp/confirm-in-chat.ts", "mcp/grants.ts", "mcp/mcp-account.ts", "mcp/mcp-oauth.ts", "platform/claude-org.ts"], "a new one: usableGrant (claude-org.ts)");
});

await test("review 7: every tool is decided: open to such a connection or closed; a new one is closed until it is in a list", async () => {
  const company = [...new Set([...appTools().map((t) => t.name), ...(await mcpToolListWithoutCompany()).map((t) => t.name), ...Object.keys(TOOL_ROLES).filter((n) => !ACCOUNT_TOOL_NAMES.includes(n))])];
  const undecided = company.filter((n) => AUTO_COMPANY_TOOLS.has(n) === AUTO_CLOSED_TOOLS.has(n));
  assert.deepEqual(undecided, [], "put it in AUTO_COMPANY_TOOLS or AUTO_CLOSED_TOOLS (src/mcp/auto-connect.ts): may someone their Claude organisation vouches for use it, on this one company?");
  for (const n of [...AUTO_COMPANY_TOOLS, ...AUTO_CLOSED_TOOLS]) assert.ok(company.includes(n), `${n}: no such tool`);
  assert.equal(autoRefusesCall("aToolMadeTomorrow"), true);
  const tok = await token("ada@acme-care.com");
  // (a tool only /mcp/latest has, unreleased.ts: refused by the same check; this connection is /mcp's)
  for (const n of AUTO_CLOSED_TOOLS) {
    if (UNRELEASED[n]?.whole) assert.equal(autoRefusesCall(n), true, n);
    else assert.match((await tool(tok, n, {})).text, /Not with this connection/, n);
  }
});

await test("on for everyone: any owner's page has the card, their /docs, /security and llms.txt say how, on both brands, all gone when it is off; at /mcp the AI's own actions are neither listed nor taken, at /mcp/latest they are", async () => {
  uncap();
  const page = async (path: string, origin = ORIGIN) => (await call(origin + path)).text();
  const cookie = await sessionCookie("u4");
  const slug = q(`SELECT slug FROM "company" WHERE id = 'c4'`)[0].slug;
  const card = async () => (await call(`${ORIGIN}/dashboard/${slug}`, { headers: { cookie } })).text();
  const lines = [["/docs", /id="claude-team"[\s\S]*There is room for 10 people besides you, and for 100 once you have paid\./], ["/security", /<td>Your Claude team<\/td>[\s\S]*<td>Which AI<\/td>/], ["/llms.txt", /Claude Team or Enterprise: .*\/docs#claude-team/]] as const;
  assert.match(await card(), /Let your Claude team in automatically[\s\S]*href="\/docs#claude-team"/);
  for (const [path, re] of lines) for (const o of [ORIGIN, "https://firmkit.ai"]) assert.match(await page(path, o), re, o + path);
  const firmkit = (await page("/docs", "https://firmkit.ai")).split('id="claude-team"')[1].split("</ol>")[0];
  assert.match(firmkit, /https:\/\/firmkit\.ai\/mcp/);
  assert.doesNotMatch(firmkit, /openpolsia/i);
  const o4 = connect("u4").token;
  const team = async (at?: string) => JSON.stringify((((await (await rpc(at ? atLatest(o4) : o4, "tools/list", {}, at)).json()) as any).result.tools as any[]).find((t) => t.name === "manageTeam"));
  assert.doesNotMatch(await team(), /autoConnect|letBackIn|claudeOrganisation|Claude organisation/);
  assert.match(await team(LATEST), /autoConnect[\s\S]*letBackIn[\s\S]*claudeOrganisation/);
  for (const action of AI_ACTIONS) assert.match((await tool(o4, "manageTeam", { action, email: "x@y.com", claudeOrganisation: ORG, domain: "z.com" }, false)).text, /Invalid arguments for manageTeam/, action);
  // Nothing on and nobody in by it: the team's answer is as it was
  run(`UPDATE claude_org_trust SET off_at = ? WHERE company_id = 'c4' AND off_at IS NULL`, nowIso);
  if (!q(`SELECT 1 FROM claude_org_person p JOIN company_member m ON m.company_id = p.company_id AND m.user_id = p.user_id WHERE p.company_id = 'c4' AND p.joined = 1`).length) assert.ok(!("autoConnect" in (await tool(o4, "team", { company: slug })).data));
  env.EMA_COMPANIES = "";
  assert.doesNotMatch(await card(), /Let your Claude team/);
  for (const [path, re] of lines) assert.doesNotMatch(await page(path), re, path);
  env.EMA_COMPANIES = "*";
});

await test("a stranger names a victim's organisation for hundreds of domains of their own: the victim's people still come in", async () => {
  uncap();
  const iss = "https://identity.anthropic.com/issuers/iss_crowded";
  const row = `INSERT INTO claude_org_trust (id, company_id, issuer, domain, set_by, created_at, code_name, code_value, code_at, proof_ok_at, proof_checked_at)`;
  run(`${row} SELECT 'x' || n, 'c4', ?, 'free' || n || '.example', 'u4', '2026-01-01T00:00:00Z', 'n', 'v', 1, ?, ? FROM (WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < 600) SELECT n FROM k)`, iss, nowIso, nowIso);
  run(`${row} VALUES ('victim', 'c1', ?, 'crowded.com', 'u1', ?, 'n', 'v', 1, ?, ?)`, iss, nowIso, nowIso, nowIso);
  const r = await exchange(await assertion({ claims: { iss, email: "someone@crowded.com" } }));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  run(`DELETE FROM claude_org_trust WHERE issuer = ? AND company_id = 'c4'`, iss);
});

await test("the daily clean-up: a connection whose trust is off or whose person left ends, an idle one too, a live one stays; one query for all of them", async () => {
  const live = q(`SELECT p.grant_id AS id FROM claude_org_person p JOIN mcp_grant g ON g.id = p.grant_id AND g.revoked_at IS NULL WHERE p.trust_id = 'victim'`)[0].id;
  const revoked = () => q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, live)[0].revoked_at;
  const counted = { n: 0 };
  const DB2 = new Proxy(DB as any, { get: (t, k) => (k === "prepare" ? (s: string) => (/FROM claude_org_person p JOIN mcp_grant/.test(s) && counted.n++, t.prepare(s)) : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  await pruneAutoConnect({ ...env, DB: DB2 });
  assert.equal(revoked(), null);
  assert.equal(counted.n, 1);
  await pruneAutoConnect(env, Date.now() + 31 * 86400_000);
  assert.ok(revoked(), "idle for 30 days");
  run(`UPDATE mcp_grant SET revoked_at = NULL WHERE id = ?`, live);
  run(`UPDATE claude_org_trust SET off_at = ? WHERE id = 'victim'`, nowIso);
  env.EMA_COMPANIES = "c4";
  await pruneAutoConnect(env);
  assert.equal(revoked(), null, "off for this company meanwhile: it waits");
  env.EMA_COMPANIES = "*";
  await pruneAutoConnect(env);
  assert.ok(revoked(), "its trust is off");
});

// ---------- The review of "on for everyone" (28 December 2026) ----------

const TRUST_ROW = `INSERT INTO claude_org_trust (id, company_id, issuer, domain, set_by, created_at, code_name, code_value, code_at, proof_ok_at, proof_checked_at)`;
const NUMBERS = (n: number) => `(WITH RECURSIVE k(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM k WHERE n < ${n}) SELECT n FROM k)`;
const madeUp = (i: number | string) => `https://identity.anthropic.com/issuers/made_up_${i}`;
/** Run with only these trusts on; the others are as before after it */
async function alone(fn: () => Promise<void>) {
  const others = q(`SELECT id FROM claude_org_trust WHERE off_at IS NULL`).map((r) => r.id);
  run(`UPDATE claude_org_trust SET off_at = 'later' WHERE off_at IS NULL`);
  try {
    await fn();
  } finally {
    run(`DELETE FROM claude_org_trust WHERE off_at IS NULL`);
    for (const id of others) run(`UPDATE claude_org_trust SET off_at = NULL WHERE id = ? AND off_at = 'later'`, id);
  }
}

await test("review of everyone, A: with 3,000 to 11,000 made-up trusts, a domain that keeps its record is never suspended, however late we look; one whose record is gone is", async () => {
  await alone(async () => {
    const start = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    for (const n of [3000, 8300, 11000]) {
      run(`DELETE FROM claude_org_trust WHERE off_at IS NULL`);
      dns.set("n.one-cheap.com", ['"v"']);
      dns.set("n.honest.com", ['"v"']);
      run(`${TRUST_ROW} SELECT 'z' || n, 'c4', '${madeUp("")}' || n, 'one-cheap.com', 'u4', ?1, 'n', 'v', 1, ?1, ?1 FROM ${NUMBERS(n)}`, iso(start));
      // the last in the line
      for (const d of ["honest", "gone"]) run(`${TRUST_ROW} VALUES (?1, 'c1', ?2, ?3, 'u1', ?4, 'n', 'v', 1, ?4, ?4)`, d, ORG, d + ".com", iso(start + 1000));
      const row = (id: string) => q(`SELECT proof_ok_at, proof_failed_at FROM claude_org_trust WHERE id = ?`, id)[0];
      let suspended = 0;
      let quarters = 80;
      while (row("honest").proof_ok_at === iso(start + 1000) || !row("gone").proof_failed_at) {
        assert.ok(++quarters < 96 * 5, `${n}: not looked at in 5 days`);
        suspended += (await checkTrusts(env, start + quarters * 900_000)).suspended;
      }
      console.log(`     ${n} others: looked at again after ${quarters / 4} hours`);
      assert.equal(row("honest").proof_failed_at, null, String(n));
      assert.equal(suspended, 1, `${n}: only the one without its record`);
      if (n === 11000) assert.ok(quarters / 4 > 72, "later than the 72 hours it is about");
    }
  });
});

await test("review of everyone, A: looked at too late, nobody comes in meanwhile; the look that sees the record lets them in again, without a new confirm", async () => {
  uncap();
  const tok = await token("new.person@acme-care.com");
  age(90);
  assert.equal(await works(tok), false);
  assert.equal((await checkTrusts(env)).suspended, 0);
  assert.equal(await works(tok), true);
});

await test("review of everyone, A: at most 25 for an owner's companies together, and 10 organisations on one domain: made-up organisations through the page and the confirm; said before the confirm, and again at it", async () => {
  await alone(async () => {
    addUser("sq", "sq@one-cheap.com");
    const cookie = await sessionCookie("sq");
    const said: string[] = [];
    const turnOn = async (company: string, i: string, domain: string) => {
      uncap();
      const r = await call(`${ORIGIN}/api/company/${company}/auto-connect`, post(cookie, `issuer=${encodeURIComponent(madeUp(i))}&domain=${domain}`));
      const id = (r.headers.get("location") || "").split("/").pop()!;
      if (!id.startsWith("cf_")) return void said.push((await r.text()).match(/At most[^.]*(?:\.com[^.]*)?\./)?.[0] ?? String(r.status));
      await confirm(id, { userId: "sq" });
    };
    for (let k = 0; k < 7; k++) addCompany("sq" + k, "sq", "Sq " + k);
    for (let k = 0; k < 3; k++) for (let i = 0; i < 5; i++) await turnOn("sq" + k, `${k}_${i}`, "one-cheap.com");
    assert.equal(live().length, 10);
    assert.deepEqual([...new Set(said)], ["At most 10 Claude organisations for one-cheap.com: turn one off first."]);
    said.length = 0;
    for (let k = 2; k < 7; k++) for (let i = 0; i < 4; i++) await turnOn("sq" + k, `${k}_${i}`, `cheap-${k}.com`);
    assert.equal(live().length, 25);
    assert.deepEqual([...new Set(said)], ["At most 25 for all your companies together: turn one off first."]);
    // The same pair again (a new code) isn't one more
    const before = q(`SELECT code_value FROM claude_org_trust WHERE issuer = ? AND off_at IS NULL`, madeUp("0_0"))[0].code_value;
    await turnOn("sq0", "0_0", "one-cheap.com");
    assert.notEqual(q(`SELECT code_value FROM claude_org_trust WHERE issuer = ? AND off_at IS NULL`, madeUp("0_0"))[0].code_value, before);
    assert.equal(live().length, 25);
  });
});

await test("review of everyone, A: who has the domain now is never kept out by a full domain: the suspended, then the oldest code of someone else makes room, its owner hears; an older code than theirs doesn't push anyone out", async () => {
  await alone(async () => {
    uncap();
    const late = await askFor(connect("u4").token, "crowd.com", "c4", madeUp("late"));
    addRecord(late);
    await new Promise((r) => setTimeout(r, 2));
    // Someone before them filled it, all newer than that ask
    addUser("sq2", "sq2@crowd-former.com");
    addCompany("former", "sq2", "Former");
    run(`${TRUST_ROW} SELECT 'f' || n, 'former', '${madeUp("f")}' || n, 'crowd.com', 'sq2', ?1, 'n', 'v', ?2 + n, ?1, ?1 FROM ${NUMBERS(10)}`, nowIso, Date.now());
    await confirm(late, { userId: "u4", dns: false });
    assert.match(cfRow(late).result, /at most 10 Claude organisations for crowd\.com, and the others proved it after you asked/);
    assert.equal(live().length, 10);
    const on = () => q(`SELECT id FROM claude_org_trust WHERE off_at IS NULL AND company_id = 'former'`).map((r) => r.id);
    await new Promise((r) => setTimeout(r, 20));
    mails.length = 0;
    const first = await askFor(owner.token, "crowd.com", "acme-care", madeUp("real1"));
    assert.equal(on().length, 10, "an ask alone ends nothing");
    await confirm(first);
    assert.equal(cfRow(first).status, "approved", cfRow(first).result);
    assert.ok(on().length === 9 && !on().includes("f1"), "the oldest code");
    assert.deepEqual(mails.map((m) => [m.to].flat()[0]), ["sq2@crowd-former.com"]);
    run(`UPDATE claude_org_trust SET proof_failed_at = ? WHERE id = 'f7'`, nowIso);
    await confirm(await askFor(owner.token, "crowd.com", "acme-care", madeUp("real2")));
    assert.ok(on().length === 8 && !on().includes("f7") && on().includes("f2"), "the suspended one first");
    assert.equal(live().filter((t) => t.company_id === "c1").length, 2, "none of their own");
  });
});

await test("review of everyone, B: 600 a minute for issuers nobody here trusts don't use up a trusted one's, from the same address; they have a limit too", async () => {
  uncap();
  for (let i = 0; i < 600; i++) assert.equal((await exchange(await assertion({ claims: { iss: madeUp("nobody" + i) } }), { limits: true })).body.error, "invalid_grant");
  assert.notEqual((await exchange(await assertion({ claims: { iss: madeUp("one-more") } }), { limits: true })).status, 200);
  const caps = q(`SELECT kind, n FROM daily_cap WHERE kind LIKE 'ema_ip%'`);
  assert.ok(caps.length >= 1 && caps.every((c) => c.kind.startsWith("ema_ip_other") && c.n <= 600), JSON.stringify(caps));
  assert.equal((await exchange(await assertion(), { limits: true })).status, 200);
  uncap();
});

await test("the card: folded with who it is for while it is off, for the owner; open once it is on, or while only the organisation's AI is let in", async () => {
  const card = async (slug: string, user: string) => (await (await call(`${ORIGIN}/dashboard/${slug}`, { headers: { cookie: await sessionCookie(user) } })).text()).match(/<div class="card" id="claude-team">[\s\S]*?<\/form>/)?.[0] ?? "";
  const folded = /^<div class="card" id="claude-team"><details class="fold"><summary><h2>Let your Claude team in automatically<\/h2><span class="muted">For Claude Team and Enterprise<\/span><\/summary>/;
  assert.match(await card("adas-own", "u2"), folded);
  const on = await card("acme-care", "u1");
  assert.match(on, /^<div class="card" id="claude-team"><h2>/);
  assert.doesNotMatch(on, /For Claude Team and Enterprise/);
  run(`UPDATE "company" SET ai_access = 'managed' WHERE id = 'c3'`);
  assert.match(await card("adas-own", "u2"), /^<div class="card" id="claude-team"><h2>[\s\S]*checked/);
  run(`UPDATE "company" SET ai_access = NULL WHERE id = 'c3'`);
});

// ---------- The follow-up: the review's four low findings ----------

const cardOf = async (slug: string, user: string) => (await (await call(`${ORIGIN}/dashboard/${slug}`, { headers: { cookie: await sessionCookie(user) } })).text()).match(/<div class="card" id="claude-team">[\s\S]*?<\/ul>/)?.[0] ?? "";

await test("low 1: while we switched it off, a company that has it on still sees that and turns it off, on the page (owner or admin) and with its AI; nobody turns it on; a company without it sees nothing", async () => {
  await alone(async () => {
    const add = (id: string) => run(`${TRUST_ROW} VALUES (?1, 'c1', ?2, ?3, 'u1', ?4, 'n', 'v', 1, ?4, ?4)`, id, ORG, id + ".com", nowIso);
    try {
      for (const [from, companies] of [["", "*"], [ON, ""], [ON, "c4"]]) {
        for (const id of ["low-a", "low-b", "low-c"]) add(id);
        Object.assign(env, { EMA_FROM: from, EMA_COMPANIES: companies });
        const page = `${ORIGIN}/api/company/c1/auto-connect`;
        const card = await cardOf("acme-care", "u2");
        assert.match(card, /low-a\.com[\s\S]*Paused by us for now<\/span>[\s\S]*value="low-a">Turn off/);
        assert.doesNotMatch(await cardOf("acme-care", "u1"), /name="issuer"|name="managed" value="on"|name="back"/, "nothing that would be refused");
        assert.equal((await call(page, post(await sessionCookie("u3"), "off=low-a"))).status, 404, "a member");
        assert.equal((await call(page, post(await sessionCookie("u2"), "off=low-a"))).status, 303, "an admin");
        assert.equal((await call(page, post(await sessionCookie("u1"), "off=low-b"))).status, 303, "the owner");
        assert.deepEqual(live().map((t) => t.domain), ["low-c.com"]);
        assert.match((await tool(owner.token, "team", { company: "acme-care" })).data.autoConnect.on[0].paused, /We switched auto-connect off for now/);
        assert.equal((await tool(owner.token, "manageTeam", { action: "autoConnect", company: "acme-care", claudeOrganisation: ORG, domain: "new-one.com" })).isError, true);
        assert.equal((await call(page, post(await sessionCookie("u1"), `issuer=${encodeURIComponent(ORG)}&domain=new-one.com`))).status, 404);
        // (not on the stable address, as while it is on)
        assert.match((await tool(owner.token, "manageTeam", { action: "autoConnectOff", company: "acme-care" }, false)).text, /Invalid arguments/);
        assert.deepEqual((await tool(owner.token, "manageTeam", { action: "autoConnectOff", company: "acme-care" })).data.off, [{ issuer: ORG, domain: "low-c.com" }]);
        assert.deepEqual(live(), []);
        assert.equal(await cardOf("acme-care", "u1"), "");
        assert.ok(!("autoConnect" in (await tool(owner.token, "team", { company: "acme-care" })).data));
        run(`DELETE FROM claude_org_trust WHERE id LIKE 'low-%'`);
      }
    } finally {
      Object.assign(env, { EMA_FROM: ON, EMA_COMPANIES: "*" });
    }
  });
});

await test("low 2: only our look is late: the page, team and Claude's test say we look again and it goes on by itself; a record that is gone still says to turn it on again", async () => {
  uncap();
  const says = async () => [(await cardOf("acme-care", "u1")).match(/class="pill[^>]*>([^<]*)/)![1], (await tool(ada.token, "team", { company: "acme-care" })).data.autoConnect.on[0].paused, (await exchange(await assertion())).body.error_description];
  assert.deepEqual((await says()).slice(0, 2), ["On", undefined]);
  age(90);
  const late = await says();
  assert.equal(late[0], "Paused until we've checked your DNS again");
  assert.match(late[1], /until we've checked the DNS of acme-care\.com again\. Then it goes on by itself/);
  assert.match(late[2], /^Paused until we've checked the DNS of acme-care\.com again\. Then it goes on by itself/);
  assert.doesNotMatch(late.join(), /turn(s)? it on again|any more/);
  await checkTrusts(env);
  assert.deepEqual((await says()).slice(0, 2), ["On", undefined]);
  run(`UPDATE claude_org_trust SET proof_failed_at = ? WHERE off_at IS NULL`, nowIso);
  const gone = await says();
  assert.equal(gone[0], "Paused: turn it on again");
  assert.match(gone[1], /isn't in its DNS any more[\s\S]*turns it on again/);
  assert.match(gone[2], /isn't shown to be Acme Care's right now/);
  run(`UPDATE claude_org_trust SET proof_failed_at = NULL WHERE off_at IS NULL`);
});

await test("low 3: 5 for one company, also when 4 are on and 4 more are confirmed at once", async () => {
  await alone(async () => {
    uncap();
    run(`${TRUST_ROW} SELECT 'four' || n, 'c1', '${madeUp("four")}' || n, 'four.com', 'u1', ?1, 'n', 'v', 1, ?1, ?1 FROM ${NUMBERS(4)}`, nowIso);
    // Four confirms that all passed the check before any was written
    const at = Date.now();
    const code = (i: number) => ({ name: "_firmkit-" + i, value: "firmkit-team=" + i, at });
    for (let i = 0; i < 4; i++) dns.set(`_firmkit-${i}.more${i}.com`, [`"firmkit-team=${i}"`]);
    const all = await Promise.all([0, 1, 2, 3].map((i) => setTrust(env, { companyId: "c1", companyName: "Acme Care", owner: { id: "u1", email: null }, issuer: madeUp("more" + i), domain: `more${i}.com`, code: code(i), attested: true }, at)));
    assert.equal(live().length, 5);
    assert.deepEqual(all.map((r) => r.ok).sort(), [false, false, false, true]);
    for (const r of all) if (!r.ok) assert.match(r.text, /^Nothing was done: another company took this[^.]*there are too many now/, "refused by the insert itself");
  });
});

await test("low 4: a new code confirmed while we look for the old one: the old one's answer (gone, or nobody could say) doesn't touch it", async () => {
  await alone(async () => {
    const real = globalThis.fetch;
    const long = new Date(Date.now() - 90 * 3600_000).toISOString();
    const lately = new Date(Date.now() - 21 * 3600_000).toISOString();
    try {
      for (const down of [false, true]) {
        run(`DELETE FROM claude_org_trust WHERE id = 'race'`);
        run(`${TRUST_ROW} VALUES ('race', 'c1', ?1, 'race.com', 'u1', ?2, 'old', 'old-value', 1, ?3, ?4)`, ORG, nowIso, long, lately);
        globalThis.fetch = (async (u: any, i?: any) => {
          if (!String(u).includes("race.com")) return real(u, i);
          run(`UPDATE claude_org_trust SET code_name = 'new', code_value = 'new-value', proof_ok_at = ?1, proof_checked_at = ?1 WHERE id = 'race'`, nowIso);
          return Response.json({ Status: down ? 2 : 3 });
        }) as typeof fetch;
        assert.deepEqual(await checkTrusts(env), { asked: 1, suspended: 0 });
        assert.deepEqual(q(`SELECT code_value, proof_ok_at, proof_checked_at, proof_failed_at, off_at FROM claude_org_trust WHERE id = 'race'`), [{ code_value: "new-value", proof_ok_at: nowIso, proof_checked_at: nowIso, proof_failed_at: null, off_at: null }]);
      }
    } finally {
      globalThis.fetch = real;
    }
  });
});

// What a connection sees of Acme Care's and Secret Beta's own skills (company-skills.ts)
const skillsSeen = async (tok: string) => {
  const listed = await (await rpc(tok, "skills/list")).text();
  const res = await (await rpc(tok, "resources/list")).text();
  const got: any = await (await rpc(tok, "skills/get", { uri: "skill://acme-care-care-rules/SKILL.md" })).json();
  const read: any = await (await rpc(tok, "resources/read", { uri: "skill://acme-care-care-rules/steps.md" })).json();
  return { acme: [/acme-care-care-rules/.test(listed), /acme-care-care-rules/.test(res), !!got.result?.skill, !!read.result?.contents], beta: /secret-beta-beta-plan/.test(listed) && /secret-beta-beta-plan/.test(res) };
};

await test("only our organisation's AI: on by the owner's passkey with a live trust only; a person's own connection gets nothing of the company (tools, lists, resources, links); a connection by auto-connect works; a removed trust keeps it; off by an admin", async () => {
  uncap();
  if (!live().some((t) => t.company_id === "c1")) await turnOn();
  const path = `${ORIGIN}/api/company/c1/auto-connect`;
  const managed = () => q(`SELECT ai_access FROM "company" WHERE id = 'c1'`)[0].ai_access;
  const page = async (u: string) => (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: await sessionCookie(u) } })).text();
  const asks = () => Number(q(`SELECT COUNT(*) AS n FROM confirmation WHERE json_extract(payload, '$.action') = 'aiAccess'`)[0].n);
  assert.match(await page("u1"), /role="switch"[^>]*>Only our organisation's AI<\/label>/);
  assert.doesNotMatch(await page("u2"), /Only our organisation/, "an admin can't turn it on");

  // Without a trust that lets people in: refused, nothing asked
  run(`UPDATE claude_org_trust SET proof_failed_at = ? WHERE off_at IS NULL AND company_id = 'c1'`, nowIso);
  const none = await call(path, post(await sessionCookie("u1"), "managed=on"));
  assert.equal(none.status, 400);
  assert.match(await none.text(), /Turn auto-connect on first/);
  assert.equal(asks(), 0);
  run(`UPDATE claude_org_trust SET proof_failed_at = NULL WHERE off_at IS NULL AND company_id = 'c1'`);

  // Only the owner, only with the passkey check made for it
  assert.equal((await call(path, post(await sessionCookie("u2"), "managed=on"))).status, 403, "an admin");
  assert.equal((await call(path, post(await sessionCookie("u3"), "managed=on"))).status, 404, "a member");
  const r = await call(path, post(await sessionCookie("u1"), "managed=on"));
  assert.equal(r.status, 303);
  const id = r.headers.get("location")!.split("/").pop()!;
  assert.equal(managed(), null, "nothing yet: it waits for the passkey");
  assert.match(await (await call(`${ORIGIN}/approvals/${id}`, { headers: { cookie: await sessionCookie("u1") } })).text(), /only through your Claude organisation/);
  assert.match((await confirm(id, { step: "batch", dns: false })).headers.get("location") || "", /verify/, "a batch's check isn't enough");
  assert.equal(managed(), null);
  await confirm(id, { dns: false });
  assert.equal(managed(), "managed", cfRow(id).result);
  assert.deepEqual(q(`SELECT actor_id, detail, signed_in FROM company_audit WHERE company_id = 'c1' AND action = 'company.aiAccess'`), [{ actor_id: "u1", detail: "on", signed_in: "website" }]);
  assert.ok(notes.some((n) => n.company === "c1" && /turned on "Only our organisation's AI"/.test(n.text)));

  // A person's own connection: refused with why and who to ask, nothing reaches the company
  const before = doCalls.length;
  for (const [tok, name, args] of [[owner.token, "whoami", { company: "acme-care" }], [ada.token, "readFile", { company: "acme-care", path: "FIRM.md" }], [owner.token, "team", { company: "acme-care", action: "people" }]] as const) {
    const t = await tool(tok, name, args as any);
    assert.equal(t.isError, true, name);
    assert.ok(t.data.error.startsWith(ONLY_AUTO), `${name}: ${t.text}`);
  }
  assert.equal(doCalls.slice(before).filter((c) => c.company === "c1").length, 0, "the company's object was never asked");
  assert.equal((await tool(owner.token, "whoami", { company: "secret-beta" })).isError, false, "the owner's other company works");
  const listed = (await tool(owner.token, "listCompanies")).data.companies.flatMap((c: any) => [c, ...(c.companies ?? [])]);
  assert.equal(listed.find((c: any) => c.id === "c1"), undefined, "not listed at all");
  assert.ok(listed.find((c: any) => c.id === "c2").current !== undefined, "the other one as before");
  for (const m of ["resources/list", "skills/list"]) assert.doesNotMatch(await (await rpc(owner.token, m)).text(), /acme-care|Acme Care/, m);
  // The company's own skills (company-skills.ts): none of a closed one, the other's as before
  const files = (as: string) => JSON.stringify([{ path: "SKILL.md", size: 10, digest: "d", as }, { path: "steps.md", size: 1, digest: "e" }]);
  run(`INSERT INTO company_skill (company_id, name, description, files, updated_at) VALUES ('c1', 'care-rules', 'How Acme answers', ?, ?), ('c2', 'beta-plan', 'How Beta sells', ?, ?)`, files("acme-care-care-rules"), nowIso, files("secret-beta-beta-plan"), nowIso);
  assert.deepEqual(await skillsSeen(owner.token), { acme: [false, false, false, false], beta: true });
  const init: any = await (await rpc(owner.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json();
  assert.ok(init.result?.instructions, "the instructions still come");
  // Links it made before: dead now, also an upload's and a secret's
  const sha = (v: string) => createHash("sha256").update(v).digest("hex");
  const up = "opup_" + "p".repeat(43);
  const secret = "opsl_" + "q".repeat(43);
  run(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, created_at, expires_at) VALUES (?, ?, 'c1', 'x/', ?, ?)`, sha("mcp-upload:" + up), owner.grant, nowIso, Date.now() + 600_000);
  run(`INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, created_at, expires_at) VALUES (?, ?, 'c1', 'KEY', ?, ?)`, sha("mcp-secret-link:" + secret), owner.grant, nowIso, Date.now() + 600_000);
  const put = async (p: string) => (await call(ORIGIN + p, { method: "PUT", headers: { "content-type": "text/plain" }, body: "value" })).status;
  const fileFor = async (g: string) => (await call(await makeFileLink(SECRET, ORIGIN, { c: "c1", g, p: "FIRM.md", e: Date.now() + 600_000 }))).status;
  assert.deepEqual([await put("/mcp/upload/" + up), await put("/mcp/secret/" + secret), await fileFor(owner.grant)], [403, 403, 404]);
  assert.equal(await usableGrant(env, owner.grant, "c1"), null);
  assert.equal((await usableGrant(env, owner.grant, "c2"))?.id, owner.grant, "for another company it is as it was");
  assert.equal((await usableGrant(env, owner.grant))?.id, owner.grant);

  // A colleague's connection by the company's Claude organisation: served as before
  const tok = await token("new.person@acme-care.com");
  assert.equal((await tool(tok, "whoami")).isError, false);
  assert.deepEqual((await tool(tok, "listCompanies")).data.companies.map((c: any) => c.id), ["c1"]);
  for (const [name, args] of [["listFiles", {}], ["writeFile", { path: "a.md", content: "x" }], ["listSecrets", {}]] as const) {
    const t = await tool(tok, name, { company: "acme-care", ...args });
    assert.equal(t.isError, false, `${name}: ${t.text}`);
    assert.equal(doCalls.at(-1)!.company, "c1", name);
  }
  assert.deepEqual(await skillsSeen(tok), { acme: [true, true, true, true], beta: false }, "its company's skills, only those");
  const [g] = q(`SELECT g.id FROM mcp_grant g JOIN "user" u ON u.id = g.user_id WHERE u.email = 'new.person@acme-care.com' AND g.client_id = ? AND g.revoked_at IS NULL`, AUTO_CLIENT_ID);
  assert.equal((await usableGrant(env, g.id, "c1"))?.id, g.id);
  assert.notEqual(await fileFor(g.id), 404, "its file link isn't refused for this");

  // The trust goes: the rule stays, and the page says nobody's AI reaches it
  const tid = q(`SELECT id FROM claude_org_trust WHERE off_at IS NULL AND company_id = 'c1'`)[0].id;
  assert.equal((await call(path, post(await sessionCookie("u1"), `off=${tid}`))).status, 303);
  assert.equal(managed(), "managed");
  assert.equal((await tool(owner.token, "whoami", { company: "acme-care" })).isError, true);
  assert.match(await page("u2"), /checked onchange="this\.form\.submit\(\)">Only our organisation's AI<\/label><span class="hint" id="ai-access-line">On, but no Claude organisation lets anyone in now/);
  // ... and while auto-connect itself is off, an admin still turns it off
  env.EMA_FROM = "";
  assert.match(await page("u2"), /Only our organisation/);
  assert.equal((await call(path, post(await sessionCookie("u2"), "managed=off"))).status, 303, "an admin");
  env.EMA_FROM = ON;
  assert.equal(managed(), null);
  assert.deepEqual(q(`SELECT actor_id, detail FROM company_audit WHERE company_id = 'c1' AND action = 'company.aiAccess' ORDER BY id`), [{ actor_id: "u1", detail: "on" }, { actor_id: "u2", detail: "off" }]);
  assert.equal((await tool(owner.token, "whoami", { company: "acme-care" })).isError, false, "a person's own works again");
  assert.notEqual(await put("/mcp/secret/" + secret), 403);
  assert.notEqual(await fileFor(owner.grant), 404);
  assert.equal((await call(path, post(await sessionCookie("u1"), "managed=on"))).status, 400, "no trust now: not on again");
  await turnOn();
});

await test("only our organisation's AI, no answer names it: lists, a chat's company, the wallet, a delete, the trash; an outsider hears not found; the other companies work", async () => {
  uncap();
  const own = connect("u1");
  const session = async (tok: string) => (await call(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) })).headers.get("mcp-session-id")!;
  const inSession = async (sid: string, name: string, args: Record<string, unknown> = {}) => {
    const r: any = await (await call(RESOURCE, { method: "POST", headers: { authorization: `Bearer ${own.token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18", "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }) })).json();
    return { isError: !!r.result.isError, text: r.result.content.map((c: any) => c.text).join("\n") as string };
  };
  // A chat on it, and the connection's own, from before
  run(`UPDATE "company" SET last_used_at = '2999-01-01T00:00:00Z' WHERE id = 'c1'`);
  const sid = await session(own.token);
  assert.match((await inSession(sid, "whoami")).text, /Acme Care/, "it works on Acme");
  addCompany("c9", "u1", "Under Acme");
  run(`INSERT INTO company_parent (user_id, company_id, parent_id, updated_at) VALUES ('u1', 'c9', 'c1', ?)`, nowIso);
  const outsider = connect("u4");
  const notTheirs = await tool(outsider.token, "whoami", { company: "acme-care" });
  run(`UPDATE "company" SET ai_access = 'managed' WHERE id = 'c1'`);

  // That chat: reads go on on another company, a change waits for a choice; neither names it
  const read = await inSession(sid, "whoami");
  assert.equal(read.isError, false, read.text);
  assert.doesNotMatch(read.text, /Acme Care|acme-care/);
  const before = doCalls.length;
  const write = await inSession(sid, "writeFile", { path: "a.md", content: "x" });
  assert.equal(write.isError, true);
  assert.match(write.text, /gone[\s\S]*allows access only through auto-connect/);
  assert.doesNotMatch(write.text, /Acme Care|acme-care/);
  assert.equal(doCalls.length, before, "nothing was written anywhere");
  assert.equal((await inSession(sid, "switchCompany", { company: "acme-care" })).isError, true);
  assert.equal((await inSession(sid, "switchCompany", { company: "secret-beta" })).isError, false);
  assert.equal((await inSession(sid, "writeFile", { path: "a.md", content: "x" })).isError, false, "the other company as before");
  assert.equal(doCalls.at(-1)!.company, "c2");
  // A new chat doesn't start on it, though it was used last
  assert.doesNotMatch((await inSession(await session(own.token), "whoami")).text, /Acme Care|acme-care/);

  // Every list
  const all = (await tool(own.token, "listCompanies")).data;
  assert.deepEqual(all.companies.map((c: any) => [c.id, c.under]).sort(), [["c2", undefined], ["c9", undefined]], "the one under it is on top");
  for (const [name, args] of [["listCompanies", {}], ["whoami", {}], ["wallet", {}], ["listConnections", {}], ["domains", { action: "list" }], ["dailyIdeas", {}]] as const) assert.doesNotMatch((await tool(own.token, name, args as any)).text, /Acme Care|acme-care/, name);
  // Named as where another company goes: refused too
  for (const [name, args] of [["createCompany", { method: "idea", text: "x", parent: "acme-care" }], ["updateCompany", { company: "secret-beta", parent: "c1" }], ["deleteCompany", { company: "secret-beta", moveTo: "c1" }], ["deleteCompany", { company: "acme-care" }], ["members", { action: "list", company: "acme-care" }], ["listFiles", { company: "acme-care" }], ["writeFile", { company: "acme-care", path: "a.md", content: "x" }], ["listSecrets", { company: "acme-care" }]] as const) {
    const t = await tool(own.token, name, args as any);
    assert.equal(t.isError, true, name);
    assert.ok(String(t.data.error).startsWith(ONLY_AUTO), `${name}: ${t.text}`);
  }
  // Someone who isn't in it: the same answer as before, also by its trash id
  const now = await tool(outsider.token, "whoami", { company: "acme-care" });
  assert.deepEqual([now.isError, now.text], [true, notTheirs.text]);
  assert.match(now.text, /No company of the founder's is/);
  assert.doesNotMatch((await tool(outsider.token, "restoreFromTrash", { id: "company:c1" })).text, /auto-connect|Acme/);

  // Only closed companies: why, never "make your first company"; no list names one
  const max = connect("u3");
  const none = await tool(max.token, "whoami");
  assert.equal(none.isError, true);
  assert.ok(none.data.error.startsWith(ONLY_AUTO), none.text);
  assert.deepEqual((await tool(max.token, "listCompanies")).data.companies, []);

  // ... and the instructions don't ask for a first company either
  const told = async (tok: string) => ((await (await rpc(tok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as any).result.instructions as string;
  assert.match(await told(max.token), /reaches none of the founder's companies\. This company allows access only through auto-connect/);
  assert.doesNotMatch(await told(max.token), /The founder has no company yet|Acme/);
  assert.doesNotMatch(await told(own.token), /reaches none of/);
  // One they make now isn't "the only company": the next calls name it
  const first = await tool(max.token, "createCompany", { method: "idea", text: "a bakery" });
  assert.equal(first.isError, false, first.text);
  assert.match(first.data.workingOn, /every call names its company/);
  run(`DELETE FROM "company" WHERE id = ?`, first.data.company.id);
  // What a role doesn't allow, or a domain in it, doesn't come before the refusal (nor name it)
  assert.ok((await tool(max.token, "updateCompany", { company: "c1", name: "Mine" })).data.error.startsWith(ONLY_AUTO));

  // One other company left, no session: a call without company isn't made there, as before the switch
  const two = connect("u2");
  const calls = doCalls.length;
  for (const [name, args] of [["writeFile", { path: "a.md", content: "x" }], ["listFiles", {}], ["whoami", {}]] as const) {
    const t = await tool(two.token, name, args as any);
    assert.equal(t.isError, true, name);
    assert.match(t.data.error, /this call names no company/);
    assert.deepEqual(t.data.companies.map((c: any) => c.id), ["c3"], "only the open one is offered");
    assert.doesNotMatch(t.text, /Acme Care|acme-care/);
  }
  assert.equal(doCalls.length, calls, "no company was asked");
  assert.equal((await tool(two.token, "listCompanies")).data.workingOn, null);
  assert.equal((await tool(two.token, "writeFile", { company: "c3", path: "a.md", content: "x" })).isError, false);
  assert.equal(doCalls.at(-1)!.company, "c3");
  // The daily ideas' email for it
  assert.ok((await tool(own.token, "sendIdeas", { subject: "x", ideas: [{ company: "acme-care" }] })).data.error.startsWith(ONLY_AUTO));
  // A domain of it, asked by an admin: the refusal, not the owner's rule with its name
  run(`INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, zone_id, created_at, updated_at) VALUES ('drx', 'closed-here.com', 'c1', 'u1', 1, 'registered', 0, 1, 1, 1, '{}', ?, 'zx', ?, ?)`, nowIso, nowIso, nowIso);
  const reg = [env.CF_REGISTRAR_TOKEN, env.CF_REGISTRAR_ACCOUNT_ID];
  [env.CF_REGISTRAR_TOKEN, env.CF_REGISTRAR_ACCOUNT_ID] = ["t", "a"];
  assert.ok((await tool(two.token, "domains", { action: "autoRenew", domain: "closed-here.com", on: true })).data.error.startsWith(ONLY_AUTO));
  [env.CF_REGISTRAR_TOKEN, env.CF_REGISTRAR_ACCOUNT_ID] = reg;
  run(`DELETE FROM domain_registration WHERE id = 'drx'`);

  // Deleted while on: in the owner's trash list without its name
  run(`INSERT INTO company_trash (company_id, user_id, name, company, again, deleted_at, purge_at) VALUES ('c8', 'u1', 'Old Acme', '{"id":"c8","name":"Old Acme","slug":"old-acme","ai_access":"managed"}', '[]', ?, '2999-01-01T00:00:00Z')`, nowIso);
  const trash = (await tool(own.token, "listCompanies")).data.deleted;
  assert.deepEqual(trash.map((t: any) => [t.id, t.name]), [["company:c8", "a company that allows access only through auto-connect"]]);
  run(`DELETE FROM company_trash WHERE company_id = 'c8'`);

  run(`UPDATE "company" SET ai_access = NULL, last_used_at = NULL WHERE id = 'c1'`);
  assert.ok(JSON.stringify((await tool(own.token, "listCompanies")).data).includes("acme-care"), "off: listed again");
  run(`DELETE FROM company_parent WHERE company_id = 'c9'`);
  run(`DELETE FROM "company" WHERE id = 'c9'`);
});

await test("the activity has how each session signed in, by our own check: never by the name a client gives itself; old rows unknown; before migration 0215 it is written and read without", async () => {
  uncap();
  const auto = await token("new.person@acme-care.com");
  // (what a client may register as: its name is its own)
  const fake = connect("u2", crypto.randomUUID(), "Claude (auto-connect, acme-care)");
  const fixed = connect("u2", "connection-token", "Genspark (token)");
  const write = async (tok: string) => assert.equal((await tool(tok, "writeFile", { company: "acme-care", path: "a.md", content: "x" })).isError, false);
  const last = () => q(`SELECT * FROM company_audit WHERE company_id = 'c1' AND action = 'writeFile' ORDER BY id DESC LIMIT 1`)[0];
  await write(auto);
  assert.equal(last().signed_in, "auto-connect");
  await write(fake.token);
  assert.deepEqual([last().signed_in, last().via], ["sign-in", "Claude (auto-connect, acme-care)"]);
  await write(fixed.token);
  assert.equal(last().signed_in, "API token");
  await recordGrantAudit(DB, fake.grant, { companyId: "c1", via: "link", action: "secretLink" });
  await recordAudit(DB, { companyId: "c1", kind: "system", signedIn: "system", action: "x" });
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, via, action) VALUES (?, 'c1', 'mcp', 'u2', 'Claude (auto-connect, acme-care)', 'old')`, nowIso);
  const log = (await tool(owner.token, "team", { action: "activity", company: "acme-care" })).data;
  assert.deepEqual(log.activity.slice(0, 6).map((r: any) => [r.did, r.signedIn]), [["old", "unknown"], ["x", "system"], [log.activity[2].did, "sign-in"], ["writeFile", "API token"], ["writeFile", "sign-in"], ["writeFile", "auto-connect"]]);

  // A secret's link: its page is the website's session, curl is the connection's
  const page = await sessionCookie("u2");
  for (const [n, init, want] of [
    ["r", { method: "POST", headers: { cookie: page, "content-type": "application/x-www-form-urlencoded" }, body: "value=value-one" }, "website"],
    ["s", { method: "PUT", headers: { "content-type": "text/plain" }, body: "value-two" }, "sign-in"]
  ] as const) {
    const t = "opsl_" + n + crypto.randomUUID().replace(/-/g, "") + "x".repeat(10);
    run(`INSERT INTO mcp_secret_link (token_hash, grant_id, company_id, name, created_at, expires_at) VALUES (?, ?, 'c1', 'KEY', ?, ?)`, createHash("sha256").update("mcp-secret-link:" + t).digest("hex"), fake.grant, nowIso, Date.now() + 600_000);
    const saved = await call(ORIGIN + "/mcp/secret/" + t, init as any);
    assert.equal(saved.status, 200, n);
    assert.equal(q(`SELECT signed_in FROM company_audit WHERE company_id = 'c1' AND action = 'secretLink' ORDER BY id DESC LIMIT 1`)[0].signed_in, want);
  }

  // Before migration 0215: the same actions, the same log, how they signed in unknown
  const was = env.DB;
  const asked: string[] = [];
  env.DB = { ...was, prepare: (sql: string) => {
    if (!/signed_in/.test(sql)) return was.prepare(sql);
    asked.push(sql);
    const no = async () => { throw new Error(/^\s*INSERT/.test(sql) ? "D1_ERROR: table company_audit has no column named signed_in: SQLITE_ERROR" : "D1_ERROR: no such column: a.signed_in: SQLITE_ERROR"); };
    if (/NULL AS signed_in/.test(sql)) return was.prepare(sql);
    return { bind: () => ({ run: no, all: no, first: no }), run: no, all: no, first: no };
  } };
  await write(auto);
  assert.equal(last().signed_in, null);
  assert.equal((await tool(owner.token, "team", { action: "activity", company: "acme-care" })).data.activity[0].signedIn, "unknown");
  assert.ok(asked.length >= 2);
  env.DB = was;
  // A handover's row is in its batch: with the column, and before it
  const old = new DatabaseSync(":memory:");
  for (const f of files) if (f < "0215") old.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
  for (const [db, seen] of [[old, false], [main, true]] as const) {
    if (!seen) for (const t of ["user", "company", "company_member"]) {
      const cols = (db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as any[]).map((c) => c.name);
      for (const r of q(`SELECT * FROM "${t}"`)) db.prepare(`INSERT OR IGNORE INTO "${t}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c] ?? null));
    }
    for (const [from, to] of [["u1", "u2"], ["u2", "u1"]]) {
      db.prepare(`DELETE FROM company_transfer`).run();
      db.prepare(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c1', ?, ?, ?, ?, ?)`).run("h_" + to, from, to, nowIso, Date.now() + 600_000);
      assert.ok(await completeTransfer(d1(db), "c1", "h_" + to, to, Date.now(), true, { label: to, via: "link", signedIn: "website", detail: {} }), `${seen} ${to}`);
    }
    const rows = db.prepare(`SELECT * FROM company_audit WHERE company_id = 'c1' AND action = 'transfer.accept' ORDER BY id DESC LIMIT 2`).all() as any[];
    assert.deepEqual(rows.map((r) => r.signed_in), seen ? ["website", "website"] : [undefined, undefined]);
  }
});

await test("only our organisation's AI, review: a social link leaves the company out; not while it sells through the owner's Stripe account, nor starts to; previews rotate; routine events go at once when off; earlier ideas about it left out; every link with a company asks", async () => {
  uncap();
  if (!live().some((t) => t.company_id === "c1")) await turnOn();
  const path = `${ORIGIN}/api/company/c1/auto-connect`;
  const managed = () => q(`SELECT ai_access FROM "company" WHERE id = 'c1'`)[0].ai_access;
  const turnOnManaged = async () => {
    const r = await call(path, post(await sessionCookie("u1"), "managed=on"));
    assert.equal(r.status, 303);
    await confirm(r.headers.get("location")!.split("/").pop()!, { dns: false });
    assert.equal(managed(), "managed");
  };
  // Not while it sells through its owner's own Stripe account: the card says why
  run(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, confirmed_text) VALUES ('c1', 'acct_owner', 'u1', ?, 'x')`, nowIso);
  const shared = await call(path, post(await sessionCookie("u1"), "managed=on"));
  assert.equal(shared.status, 400);
  assert.match(await shared.text(), /Move this company to its own Stripe account first/);
  assert.match(await (await call(`${ORIGIN}/dashboard/acme-care`, { headers: { cookie: await sessionCookie("u1") } })).text(), /role="switch"[^>]*disabled[^>]*>Only our organisation's AI<\/label><span class="hint" id="ai-access-line">Move this company to its own Stripe account first/);
  run(`DELETE FROM stripe_shared_company WHERE company_id = 'c1'`);
  // ... and while it is on, a company can't start to (MAY_SHARE)
  assert.equal(await shareBlocked(DB, "c2"), false, "Secret Beta may share");
  run(`UPDATE "company" SET ai_access = 'managed' WHERE id = 'c2'`);
  assert.equal(await shareBlocked(DB, "c2"), true);
  run(`UPDATE "company" SET ai_access = NULL WHERE id = 'c2'`);

  // On: the repos' links and the preview addresses rotate
  linksOff.length = 0;
  run(`INSERT INTO social_link (id, user_id, grant_id, companies, networks, created_at, expires_at) VALUES ('sl_review', 'u1', ?, '["c1","c2"]', '["bluesky"]', ?, ?)`, owner.grant, nowIso, Date.now() + 86400_000);
  run(`INSERT INTO idea (id, user_id, company_id, email_id, code, token_hash, lang, kind, title, pitch, prompt, sent_at) VALUES ('id1', 'u1', 'c1', 'e1', 'K001', 'h-id1', 'en', 'fix', 'Acme idea', 'p', 'p', ?), ('id2', 'u1', 'c2', 'e1', 'K002', 'h-id2', 'en', 'fix', 'Beta idea', 'p', 'p', ?)`, nowIso, nowIso);
  await turnOnManaged();
  assert.deepEqual(linksOff, [{ company: "c1", previews: true }]);

  // A social link made by the owner's own AI: the company is off it, the rest stays
  const open = (await openSocialLink(DB, "sl_review")) as any;
  assert.deepEqual(JSON.parse(open.companies), ["c2"]);
  assert.equal(((await openSocialLink(DB, "sl_review", "c1")) as any).status, 403);
  assert.ok(!("error" in ((await openSocialLink(DB, "sl_review", "c2")) as any)));
  // ... and a new one can't name it, nor take it by default
  const ctxFor = (grantId: string) => ({ env, db: DB, mcp: { userId: "u1", grantId, origin: ORIGIN } }) as any;
  const made: any = await (socialLinkTools(ctxFor(owner.grant)).socialLink as any).execute({ companies: ["acme-care"], networks: ["bluesky"] }, {});
  assert.ok(made.error.startsWith(ONLY_AUTO), made.error);
  const byDefault: any = await (socialLinkTools(ctxFor(owner.grant)).socialLink as any).execute({ networks: ["bluesky"] }, {});
  assert.equal(byDefault.error, undefined, JSON.stringify(byDefault));
  assert.deepEqual(JSON.parse(q(`SELECT companies FROM social_link WHERE id != 'sl_review' ORDER BY created_at DESC LIMIT 1`)[0].companies), ["c2"]);

  // Earlier ideas about it aren't in the daily ideas of a connection it refuses
  const ideas = await tool(owner.token, "dailyIdeas", {});
  assert.equal(ideas.isError, false, ideas.text);
  assert.deepEqual(ideas.data.earlierIdeas.map((i: any) => i.title), ["Beta idea"]);
  assert.doesNotMatch(ideas.text, /Acme/, "nor its name");
  assert.ok((await tool(owner.token, "startIdea", { code: "K001" })).data.error.startsWith(ONLY_AUTO));
  assert.deepEqual((await (socialLinkTools(ctxFor(owner.grant)).socialLink as any).execute({ list: true }, {})).links.flatMap((l: any) => l.businesses).filter((b: string) => /Acme/.test(b)), []);

  // Every link a connection left that names its company asks with it; the
  // ones without are what a signed-in person decides in the browser
  const one = readdirSync(join(ROOT, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".ts") && /\busableGrant\(env, [\w.]+\)/.test(readFileSync(join(ROOT, "src", f), "utf8")));
  assert.deepEqual(one.sort(), ["capabilities/payments/stripe-approval-link.ts", "capabilities/payments/stripe-confirm-reminder.ts", "mcp/attest.ts", "mcp/mcp-members.ts", "platform/approvals.ts", "platform/connect-setup.ts"], "a link a connection made for a company: usableGrant(env, grant, company)");

  assert.equal((await call(path, post(await sessionCookie("u2"), "managed=off"))).status, 303);
  assert.deepEqual(JSON.parse(((await openSocialLink(DB, "sl_review")) as any).companies), ["c1", "c2"], "off: back on the link");
  assert.deepEqual(await skillsSeen(owner.token), { acme: [true, true, true, true], beta: true }, "off: its skills again");
  run(`DELETE FROM idea WHERE id IN ('id1', 'id2')`);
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

await test("who joined through Claude is told once by email: whose address, from whom, what for, how to object; tried again until it is sent; not who joined before 0223, who was in the team already, or a second time", async () => {
  const mails: any[] = [];
  let up = false;
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    if (url !== "https://api.resend.com/emails") throw new Error("no network in checks: " + url);
    if (!up) return Response.json({ message: "down" }, { status: 500 });
    mails.push({ ...JSON.parse(String(init?.body)), key: new Headers(init?.headers).get("idempotency-key") });
    return Response.json({ id: "em_1" });
  }) as typeof fetch;
  const old = q(`SELECT rowid AS id, told_at FROM claude_org_person`);
  run(`UPDATE claude_org_person SET told_at = 'x'`);
  const e = { DB, RESEND_API_KEY: "re_x" } as any;
  const at = new Date().toISOString();
  const row = (trust: string, user: string, joined: number, told: string | null = null) => run(`INSERT INTO claude_org_person (trust_id, user_id, company_id, joined, first_at, last_at, told_at) VALUES (?, ?, 'c4', ?, ?, ?, ?)`, trust, user, joined, at, at, told);
  try {
    addUser("told1", "new@rival-shop.com");
    addUser("told2", "earlier@rival-shop.com");
    addUser("told3", "inalready@rival-shop.com");
    for (const id of ["told1", "told2"]) run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c4', ?, 'member', ?)`, id, at);
    row("tt1", "told1", 1);
    row("tt1", "told2", 1, "before");
    row("tt1", "told3", 0);
    assert.equal(await tellJoined(e), 0, "not sent: not told");
    assert.equal(q(`SELECT told_at FROM claude_org_person WHERE user_id = 'told1'`)[0].told_at, null);
    up = true;
    assert.equal(await tellJoined(e), 1);
    assert.equal(mails.length, 1);
    const m = mails[0];
    assert.deepEqual([[m.to].flat()[0], m.subject, m.key], ["new@rival-shop.com", "OpenPolsia is in your Claude at Rival", "auto-connect-told:c4:told1"]);
    for (const part of ["Welcome to OpenPolsia!", "you came in with new@rival-shop.com", "Rival asked us to let its team in. So we got your email address from its Claude organisation", "You can object to this use of your address, or ask me anything: just reply.", "account settings: https://openpolsia.com/account", "https://openpolsia.com/for/teams", "/privacy#auto-connect", "Wilmake B.V."]) assert.ok(m.text.includes(part), part);
    // Again by a second organisation of the same company: told already
    row("tt2", "told1", 1);
    assert.equal(await tellJoined(e), 0);
    // Joined, and removed again before the cron came: told what is so
    addUser("told4", "short@rival-shop.com");
    row("tt1", "told4", 1);
    assert.equal(await tellJoined(e), 1);
    const leftMail = (m: any, to: string) => {
      assert.deepEqual([[m.to].flat()[0], m.subject], [to, "Your email address and Rival on OpenPolsia"]);
      assert.ok(!/welcome|for\/teams|ask(ing)? Claude/i.test(m.text), m.text);
      for (const part of ["You aren't any more", "We still keep it", "You can object to this: reply to this email.", "/privacy#auto-connect", "Autoriteit Persoonsgegevens"]) assert.ok(m.text.includes(part), part);
    };
    leftMail(mails[1], "short@rival-shop.com");
    // Those from before: only by the separate step, however long ago they last
    // came in, and also who has left since; the check counts each of them
    const long = new Date(Date.now() - 90 * 86400_000).toISOString();
    addUser("told5", "gone@rival-shop.com");
    row("tt1", "told5", 1, "before");
    run(`UPDATE claude_org_person SET last_at = ? WHERE user_id IN ('told2', 'told5')`, long);
    const file = (f: string) => readFileSync(join(ROOT, `scripts/${f}.sql`), "utf8");
    const counts = () => {
      const r = q(file("owner-yes-check").replaceAll(":own_user_id", "'nobody'"))[0];
      return [r.told_before, r.told_due, r.not_told];
    };
    assert.deepEqual(counts(), [2, 0, 0]);
    assert.equal(await tellJoined(e), 0);
    run(file("auto-connect-tell-earlier"));
    assert.deepEqual(counts(), [0, 2, 0]);
    up = false;
    assert.equal(await tellJoined(e), 0);
    assert.deepEqual(counts(), [0, 2, 0], "not sent: the check says so, and it is tried again");
    up = true;
    assert.equal(await tellJoined(e), 2);
    assert.deepEqual(counts(), [0, 0, 0]);
    const to = (a: string) => mails.slice(2).find((m) => [m.to].flat()[0] === a);
    assert.equal(to("earlier@rival-shop.com").subject, "OpenPolsia is in your Claude at Rival");
    leftMail(to("gone@rival-shop.com"), "gone@rival-shop.com");
    assert.equal(await tellJoined(e), 0);
    assert.equal(mails.length, 4);
  } finally {
    globalThis.fetch = before;
    run(`DELETE FROM claude_org_person WHERE trust_id IN ('tt1', 'tt2')`);
    run(`DELETE FROM company_member WHERE user_id IN ('told1', 'told2')`);
    for (const id of ["told1", "told2", "told3", "told4", "told5"]) run(`DELETE FROM "user" WHERE id = ?`, id);
    for (const r of old) run(`UPDATE claude_org_person SET told_at = ? WHERE rowid = ?`, r.told_at, r.id);
  }
  // Every language says all of it; a company's name brings no link or line of its own
  for (const lang of LANG_CODES) for (const left of [false, true]) {
    const t = joinedEmail("Acme\nhttps://evil.example", "ann@acme.example", brandOf(null), lang, left);
    assert.ok(!/\{\w+\}/.test(t.subject + t.text) && !t.text.includes("https://evil") && !t.subject.includes("\n"), lang);
    // A name is never a link: not one in pieces, not a bare domain, not an address (it still reads the same)
    for (const name of ["hthttps://tps://evil.example", "evil.example", "www.evil.example/pay", "pay@evil.example"]) {
      const m = joinedEmail(name, "ann@acme.example", brandOf(null), lang, left);
      for (const part of [m.subject, m.text]) assert.ok(!/https?:\/\/(?!openpolsia\.com\/)|evil\.example|www\.evil|pay@evil/.test(part) && part.replaceAll("\u2060", "").includes(name), `${lang}: ${name}`);
    }
    assert.ok(/#auto-connect/.test(t.text) && /Wilmake B\.V\./.test(t.text) && t.text.includes(left ? "Autoriteit Persoonsgegevens" : "openpolsia.com/account"), lang);
    // Each link's words are in the text right before it, so the HTML shows the words and no address
    for (const l of t.look.links!) assert.ok(t.text.includes(`${l.words}: ${l.url}`), `${lang}: ${l.url}`);
    assert.equal(t.text.includes("ann@acme.example"), !left, lang);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
