// Checks for the agent-first trial (src/mcp/mcp-trial.ts,
// Firmkit company files: research/agent-first-trial.md): node scripts/check.mjs trial. The real
// worker (src/worker.ts) with D1 on Node's SQLite and a fake company DO
// that records calls (the tools themselves are mcp-test's). Covered: the
// switch (off: no /trial, no hint, trial tokens refused; claim links still
// work); POST /trial (JSON only, the limits per IP, per ASN and in all, the
// placeholder user, company, grant and token; the ref and client); a trial
// connection's instructions, tool list (claimLink, the trial's tools only),
// locked tools answered with the claim link and never sent to the DO,
// updateCompany without the slug, whoami with the trial, the daily call
// limit; both brands; the claim link (signed out: the sign-in page; a forged token;
// another site's post; the page; the click moves the company, tells the
// DO, revokes the trial token and deletes the placeholder user; twice;
// another founder); expiry (everything deleted, the row kept); no mail to
// .invalid; the preview guard (policy and banner); the metrics.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { SURFACE, workingTools } from "../src/mcp/tool-surface";
import { mcpContext, mcpRunTool, mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { companyTools } from "../src/mcp/tools";
import {
  CLAIM_PATH,
  TRIALS_PER_IP,
  TRIALS_PER_ASN,
  TRIAL_CALLS_PER_DAY,
  TRIAL_TOOLS,
  EXPIRE_BATCH,
  expireTrials,
  trialArgsProblem,
  trialGrantUsable,
  trialIdOfClaim,
  trialMetrics
} from "../src/mcp/mcp-trial";
import { DAILY_CAPS } from "../src/platform/caps";
import { notEvalUser } from "../src/platform/evals";
import { sendPlatformEmail, undeliverable } from "../src/capabilities/email/mail";
import { outboundBlockReason, parseAppHost, parseTrialAppHost, resolveAppHost } from "../src/capabilities/hosting/apps";
import { hostFacts, trialHostState } from "../src/capabilities/hosting/host-lookup";
import { TRIAL_CONTINUE_PATH, trialBackTo, trialInterstitial, trialNonce } from "../src/capabilities/hosting/app-serve";
import { isOpenPolsiaHost } from "../src/platform/hosts";
import { BRANDS } from "../src/platform/brand";
import { fakeCompany } from "./app-fakes";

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

// ---------- D1 on Node's SQLite (as in mcp-test.ts) ----------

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
    _exec: () => ({ results: (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r })), meta: /^\s*(UPDATE|INSERT|DELETE)/i.test(q) ? meta() : { changes: 0, last_row_id: 0 } })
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
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT, region TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT);
`);
for (const m of ["0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref", "0051_onboarding", "0044_routine_triggers", "0061_agent_trial", "0068_user_country", "0132_company_trash", "0022_files"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
for (const [id, email] of [["u1", "founder@example.com"], ["u2", "other@example.com"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, email, nowIso, nowIso);
}

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";
const FIRMKIT = "https://firmkit.cc";

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

// ---------- A fake company DO: records what reaches it ----------

const doCalls: { company: string; name: string; args: any; caller: any }[] = [];
const doFetches: { company: string; path: string; body: any }[] = [];
const hints: unknown[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string, opts?: unknown) => (opts && hints.push(opts), {
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (caller: any, name: string, args: any) => {
      // As the DO: a name that isn't a company tool is unknown
      if (!(await mcpToolListWithoutCompany()).some((t) => t.name === name)) return { unknownTool: true };
      doCalls.push({ company: id, name, args, caller });
      const c = q(`SELECT id, slug, name FROM "company" WHERE id = ?`, id)[0];
      // A worker app on the free plan: the paywall's marker (paywall.ts)
      if (name === "deployApp" && args?.app === "worker") return { content: [{ type: "text", text: JSON.stringify({ error: "Apps with code (index.js) need a saved card with a monthly top-up or auto-recharge.", paywall: "server_code" }, null, 1) }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify(name === "whoami" ? { company: c, nextSkill: { skill: "start-my-business", why: "No website yet." } } : { ok: true, tool: name }) }], isError: false };
    },
    mcpAccountNote: async () => {},
    appWalletFinal: async () => {},
    fetch: async (req: Request) => {
      const text = await req.text().catch(() => "");
      doFetches.push({ company: id, path: new URL(req.url).pathname, body: text ? JSON.parse(text) : null });
      return Response.json(new URL(req.url).pathname === "/trial-summary" ? { documents: 3, apps: 1 } : { ok: true });
    }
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
async function call(input: string, init: RequestInit = {}, cf?: Record<string, unknown>): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", ip);
  if (cf) (req as any).cf = cf;
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
// No network: an outside fetch is a failure (mail never goes out)
const fetched: string[] = [];
globalThis.fetch = (async (input: any) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  fetched.push(url);
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const JSON_HEADERS = { "content-type": "application/json" };
let ipN = 10;
/** A trial from a fresh address */
async function startTrial(body: unknown = { idea: "Dog walking in Utrecht", client: "Claude Code" }, origin = ORIGIN, path = "/trial"): Promise<any> {
  ip = `203.0.113.${ipN++}`;
  const res = await call(origin + path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
  assert.equal(res.status, 201, "trial started: " + (await res.clone().text()));
  return res.json();
}
let rpcId = 1;
async function rpc(token: string, method: string, params: unknown = {}, origin = ORIGIN): Promise<{ status: number; body: any }> {
  const res = await call(origin + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...JSON_HEADERS, accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const toolCall = async (token: string, name: string, args: Record<string, unknown> = {}, origin = ORIGIN) => {
  const r = await rpc(token, "tools/call", { name, arguments: args }, origin);
  return { ...r.body.result, data: JSON.parse(r.body.result.content[0].text) };
};
const sameSite = (cookie: string) => ({ cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" });

await test("the 401 of /mcp tells an agent without a browser how to start a trial", async () => {
  const anon = await call(ORIGIN + "/mcp", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  assert.equal(anon.status, 401);
  assert.match(anon.headers.get("www-authenticate") || "", /resource_metadata=/, "OAuth discovery unchanged");
  assert.match((await anon.json()).agent_trial, /POST https:\/\/openpolsia\.com\/trial/);
  const how = await call(ORIGIN + "/trial");
  assert.equal(how.status, 200);
  assert.match((await how.json()).start, /application\/json/);
});

// ---------- POST /trial ----------

await test("POST /trial: JSON only (a form or text/plain post from another site is no trial), a JSON object", async () => {
  ip = "198.51.100.200";
  for (const ct of ["text/plain", "application/x-www-form-urlencoded", ""]) {
    const res = await call(ORIGIN + "/trial", { method: "POST", headers: ct ? { "content-type": ct } : {}, body: "{}" });
    assert.equal(res.status, 415, ct || "(none)");
  }
  assert.equal((await call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: "[1]" })).status, 400);
  assert.equal((await call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: '{"idea": 5}' })).status, 400);
  assert.equal((await call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: "x".repeat(5000) })).status, 413);
  // No CORS: a browser's preflight gets no Access-Control-Allow-Origin
  const pre = await call(ORIGIN + "/trial", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "POST" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), null);
  assert.equal(q(`SELECT COUNT(*) AS n FROM agent_trial`)[0].n, 0, "none of these started one");
});

let first: any;
await test("POST /trial: a placeholder user, its company, a grant and a token; the answer has the setup and the claim link", async () => {
  ip = "203.0.113.250";
  const res = await call(ORIGIN + "/trial?ref=claude-code", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ idea: "Dog walking in Utrecht", client: "Claude Code" }) });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get("cache-control"), "no-store");
  first = await res.json();
  assert.match(first.token, /^optr_[A-Za-z0-9_-]{43}$/);
  assert.equal(first.mcp.url, "https://openpolsia.com/mcp");
  assert.equal(first.mcp.headers.Authorization, "Bearer " + first.token);
  assert.ok(first.claimUrl.startsWith("https://openpolsia.com/claim/"));
  assert.match(first.setup.claudeCode, /^claude mcp add --transport http openpolsia https:\/\/openpolsia\.com\/mcp --header "Authorization: Bearer optr_/);
  assert.match(first.setup.codex, /http_headers/);
  assert.ok(first.tellFounder.includes(first.claimUrl));
  assert.match(first.locked, /email/);
  const t = q(`SELECT * FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0];
  assert.equal(t.ref, "claude-code");
  assert.equal(t.client, "Claude Code");
  assert.ok(Math.abs(Date.parse(t.expires_at) - Date.now() - 7 * 86400_000) < 60_000, "7 days");
  const user = q(`SELECT * FROM "user" WHERE id = ?`, t.user_id)[0];
  assert.equal(user.email, `trial-${t.id}@trial.invalid`);
  const company = q(`SELECT * FROM "company" WHERE id = ?`, t.company_id)[0];
  assert.equal(company.user_id, t.user_id);
  assert.equal(company.name, "Dog walking in Utrecht");
  // Its slug says nothing (no idea-derived host names)
  assert.match(company.slug, /^co-[a-z0-9]{8}$/);
  assert.equal(first.company.slug, company.slug);
  const grant = q(`SELECT * FROM mcp_grant WHERE id = ?`, t.grant_id)[0];
  assert.equal(grant.client_id, "agent-trial");
  assert.equal(grant.ref, "claude-code");
  assert.equal(grant.user_id, t.user_id);
  const tokens = q(`SELECT kind, expires_at, resource FROM mcp_token WHERE grant_id = ?`, t.grant_id);
  assert.deepEqual(tokens.map((x) => x.kind), ["access"], "one access token, no refresh token");
  assert.equal(tokens[0].resource, "https://openpolsia.com/mcp");
  assert.equal(Number(tokens[0].expires_at), Date.parse(t.expires_at), "ends with the trial");
  // The DO knows no founder address: no email goes anywhere for it
  const init = doFetches.find((f) => f.company === t.company_id && f.path === "/init");
  assert.ok(init);
  assert.equal(init!.body.userEmail, undefined);
  // The token is stored as a hash only
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_token WHERE token_hash = ?`, first.token)[0].n, 0);
  // Without an idea: a company with a plain name, for the agent to name
  const s = await startTrial({});
  assert.equal(s.company.name, "My Company");
  // A long client name is cut
  const long = await startTrial({ client: "x".repeat(200) });
  assert.ok(long.token);
  assert.equal(q(`SELECT client FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0].client.length, 40);
});

await test("POST /trial: a body too large by its content-length isn't read; a missing table makes nothing (no orphan user or company)", async () => {
  ip = "198.51.100.201";
  const big = await call(ORIGIN + "/trial", { method: "POST", headers: { ...JSON_HEADERS, "content-length": "999999" }, body: "{}" });
  assert.equal(big.status, 413);
  // No content-length (a stream): read up to the cap, then cut off
  let pulled = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      pulled++;
      if (pulled > 1000) return c.close();
      c.enqueue(new TextEncoder().encode(" ".repeat(1000)));
    }
  });
  ip = "198.51.100.203";
  const streamed = await call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: stream, duplex: "half" } as RequestInit);
  assert.equal(streamed.status, 413);
  assert.ok(pulled < 20, `stopped reading after the cap (${pulled} chunks)`);
  const users = q(`SELECT COUNT(*) AS n FROM "user"`)[0].n;
  const companies = q(`SELECT COUNT(*) AS n FROM "company"`)[0].n;
  main.exec(`ALTER TABLE agent_trial RENAME TO agent_trial_away`);
  try {
    ip = "198.51.100.202";
    const res = await call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: "{}" });
    assert.equal(res.status, 503);
  } finally {
    main.exec(`ALTER TABLE agent_trial_away RENAME TO agent_trial`);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user"`)[0].n, users, "no user made");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company"`)[0].n, companies, "no company made");
});

await test("limits: per IP address, per network (alerts the owner), in all", async () => {
  ip = "192.0.2.77";
  const post = (cf?: Record<string, unknown>) => call(ORIGIN + "/trial", { method: "POST", headers: JSON_HEADERS, body: "{}" }, cf);
  for (let i = 0; i < TRIALS_PER_IP; i++) assert.equal((await post()).status, 201, `trial ${i + 1}`);
  const over = await post();
  assert.equal(over.status, 429);
  assert.match((await over.json()).error, /a day from one address/);
  // IPv6: one /64 is one address
  ip = "2001:db8:1:2::1";
  for (let i = 0; i < TRIALS_PER_IP; i++) assert.equal((await post()).status, 201);
  ip = "2001:db8:1:2:ffff::9";
  assert.equal((await post()).status, 429, "same /64");
  // Per ASN
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(nowIso.slice(0, 10), "trial_asn:64500", TRIALS_PER_ASN);
  ip = "192.0.2.200";
  const asn = await post({ asn: 64500 });
  assert.equal(asn.status, 429);
  assert.match((await asn.json()).error, /network/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'agent_trial_asn:64500'`)[0].n, 1, "owner alerted");
  ip = "192.0.2.201";
  assert.equal((await post({ asn: 64501 })).status, 201, "another network");
  // In all
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'agent_trial', ?) ON CONFLICT(day, kind) DO UPDATE SET n = excluded.n`).run(nowIso.slice(0, 10), DAILY_CAPS.agent_trial);
  ip = "192.0.2.202";
  assert.equal((await post()).status, 429);
  assert.equal(q(`SELECT COUNT(*) AS n FROM alert_log WHERE kind = 'agent_trial_cap'`)[0].n, 1);
  main.prepare(`UPDATE daily_cap SET n = 0 WHERE kind = 'agent_trial'`).run();
});

// ---------- A trial connection ----------

await test("initialize: the trial's instructions with the claim link first", async () => {
  const r = await rpc(first.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } });
  assert.equal(r.status, 200);
  const ins: string = r.body.result.instructions;
  assert.ok(ins.startsWith("AGENT TRIAL"), ins.slice(0, 80));
  assert.ok(ins.includes(first.claimUrl));
  assert.match(ins, /Locked until the founder claims/);
  // A founder's normal instructions follow (unchanged)
  assert.match(ins, /OpenPolsia: the founder's companies/);
});

await test("tools/list: claimLink and the trial's tools only", async () => {
  const r = await rpc(first.token, "tools/list");
  const names: string[] = r.body.result.tools.map((t: any) => t.name);
  assert.equal(names[0], "claimLink");
  for (const n of ["whoami", "uploadLink", "deployApp", "testApp", "writeFile", "editFile", "readFile", "listApps", "appLogs", "companyOverview", "listCompanies"]) assert.ok(names.includes(n), n);
  for (const n of ["promoteApp", "rollbackApp", "sendMail", "stripeWrite", "stripeRead", "setupPayments", "createCompany", "deleteCompany", "billing", "wallet", "uploadSecretLink", "deleteSecret", "connectSocial", "sendToList", "fileLink", "copyFile", "setupDomain", "assignDomain", "decideCard", "proposeCard", "pendingApprovals", "createRepo", "repoCloneLink", "setRoutineTrigger", "sendWeeklyUpdate", "uploadFiles", "listConnections", "revokeConnection", "activateCompany",
    // ... and what they are called now (tool-surface.ts)
    "account", "manageTeam", "team", "wallet", "walletSettings", "manageSecret", "sendNewsletter", "domainStatus", "buyDomain", "setupEmail", "listApprovals", "requestApproval", "decideApproval", "listRepos", "manageRepo", "changeAppData", "setupPhone", "buyPhoneNumber", "adsStatus", "adBalance", "moveToCompany", "saveProfile"]) {
    assert.ok(!names.includes(n), `${n} is locked`);
  }
  for (const n of names) {
    // Each of its actions is one of the trial's tools
    const t = r.body.result.tools.find((x: any) => x.name === n);
    const acts = t.inputSchema.properties?.show?.enum ?? t.inputSchema.properties?.action?.enum;
    const pick = SURFACE.find((l) => l.name === n && l.pick);
    // A listed tool without an action argument: the actions the trial
    // doesn't get are left out, so their text isn't in its description
    if (pick) {
      const all = await mcpToolListWithoutCompany();
      for (const act of Object.values(pick.acts)) {
        const own = all.find((x) => x.name === act.tool)?.description;
        if (!TRIAL_TOOLS.includes(act.tool) && own) assert.ok(!t.description.includes(own.slice(0, 60)), `${n}: ${act.tool} isn't in it`);
      }
    }
    const work = acts && SURFACE.some((l) => l.name === n) ? acts.flatMap((a: string) => workingTools(`${n} ${a}`)) : pick ? Object.values(pick.acts).map((a) => a.tool).filter((w) => TRIAL_TOOLS.includes(w)) : workingTools(n);
    assert.ok(n === "claimLink" || work.every((w: string) => TRIAL_TOOLS.includes(w)), `${n} is a trial tool (${work})`);
  }
  const claim = r.body.result.tools[0];
  assert.equal(claim.title, "Claim Link");
  assert.equal(claim.annotations.readOnlyHint, true);
  // Every trial tool still exists (a renamed tool would silently vanish)
  const all = new Set([...(await mcpToolListWithoutCompany()).map((t) => t.name), "listCompanies", "switchCompany", "overview"]);
  for (const n of TRIAL_TOOLS) assert.ok(all.has(n), `${n} exists`);
});

await test("a locked tool: one line and the claim link, nothing reaches the company DO", async () => {
  const before = doCalls.length;
  for (const [name, args] of [["promoteApp", { app: "site" }], ["sendMail", { to: "a@example.com", subject: "x", body: "y" }], ["stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds" }], ["createCompany", { method: "idea", text: "x" }], ["uploadSecretLink", { name: "X" }], ["pendingApprovals", {}], ["billing", { action: "subscribe" }]] as const) {
    const a = await toolCall(first.token, name, args as any);
    assert.equal(a.isError, true, name);
    assert.match(a.data.error, /locked in an agent trial/, name);
    assert.equal(a.data.claimUrl, first.claimUrl, name);
  }
  assert.equal(doCalls.length, before, "the DO got none of them");
  // An unknown tool is still unknown (not "locked"), and never reaches the
  // DO (an allowlist: a name the DO might still take is refused here);
  // an old name from a cached list maps to its locked tool
  const r = await rpc(first.token, "tools/call", { name: "noSuchTool", arguments: {} });
  assert.equal(r.body.error.code, -32602);
  const old = await toolCall(first.token, "stripeRequest", { mode: "live", method: "GET", path: "/v1/balance" });
  assert.match(old.data.error, /locked in an agent trial/);
  assert.equal(doCalls.length, before, "still nothing reached the DO");
});

await test("allowed tools reach the DO; updateCompany without the slug; whoami and claimLink carry the trial", async () => {
  const deploy = await toolCall(first.token, "deployApp", { app: "site" });
  assert.equal(deploy.isError, false);
  assert.equal(doCalls.at(-1)!.name, "deployApp");
  assert.equal(doCalls.at(-1)!.caller.trial, true, "the DO is told it is a trial (it checks again)");
  // goLive would put it live: refused here, never sent
  const before = doCalls.length;
  for (const goLive of [true, "true", "yes", 1]) {
    const live = await toolCall(first.token, "deployApp", { app: "site", goLive });
    assert.equal(live.isError, true);
    assert.match(live.data.error, /goLive.*locked in an agent trial/);
    assert.equal(live.data.claimUrl, first.claimUrl);
  }
  assert.equal(doCalls.length, before);
  assert.equal((await toolCall(first.token, "deployApp", { app: "site", goLive: false })).isError, false, "goLive false is a preview");
  const slug = await toolCall(first.token, "updateCompany", { slug: "paypal-login" });
  assert.equal(slug.isError, true);
  assert.match(slug.data.error, /slug/i);
  assert.notEqual(doCalls.at(-1)!.name, "updateCompany");
  const named = await toolCall(first.token, "updateCompany", { name: "Utrecht Dogs", description: "Walks" });
  assert.equal(named.isError, false);
  assert.equal(doCalls.at(-1)!.name, "updateCompany");
  const who = await toolCall(first.token, "whoami");
  assert.equal(who.data.trial.claimUrl, first.claimUrl);
  assert.ok(who.data.company, "the DO's answer stays");
  const claim = await toolCall(first.token, "claimLink");
  assert.equal(claim.isError, false);
  assert.equal(claim.data.claimUrl, first.claimUrl);
  assert.equal(claim.data.expiresAt, first.expiresAt);
  // Not for a founder's connection: no claimLink there (checked below too)
  // A paywall in a trial (paywall.ts): the claim link first, never a billing or trial link
  const wall = await toolCall(first.token, "deployApp", { app: "worker" });
  assert.equal(wall.isError, true);
  assert.deepEqual(Object.keys(wall.data.paywall), ["feature", "why", "claim"]);
  assert.equal(wall.data.paywall.claim.link, first.claimUrl);
  assert.match(wall.data.paywall.claim.note, /keeps the company first/);
  assert.ok(!JSON.stringify(wall.data).includes("/billing"), "no billing link in a trial");
});

await test("the daily call limit of a trial", async () => {
  const t = await startTrial();
  const grant = q(`SELECT grant_id FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0].grant_id;
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(nowIso.slice(0, 10), `mcp_day:${grant}`, TRIAL_CALLS_PER_DAY);
  const a = await rpc(t.token, "tools/call", { name: "whoami", arguments: {} });
  assert.equal(a.body.result.isError, true);
  assert.match(a.body.result.content[0].text, new RegExp(`${TRIAL_CALLS_PER_DAY} calls a day`));
});

await test("Firmkit: the same trial on firmkit.cc, the token only there, the same tools", async () => {
  const f = await startTrial({ idea: "Bike repair" }, FIRMKIT);
  assert.equal(f.mcp.url, "https://firmkit.cc/mcp");
  assert.ok(f.claimUrl.startsWith("https://firmkit.cc/claim/"));
  assert.match(f.setup.claudeCode, /claude mcp add --transport http firmkit https:\/\/firmkit\.cc\/mcp/);
  const company = q(`SELECT c.brand FROM agent_trial t JOIN "company" c ON c.id = t.company_id ORDER BY t.created_at DESC LIMIT 1`)[0];
  assert.equal(company.brand, "firmkit");
  assert.equal((await rpc(f.token, "tools/list", {}, ORIGIN)).status, 401, "bound to firmkit.cc/mcp");
  const fk = await rpc(f.token, "tools/list", {}, FIRMKIT);
  const op = await rpc(first.token, "tools/list");
  const norm = (tools: any[]) => JSON.stringify(tools.map((t) => [t.name, t.description])).replace(/Firmkit/g, "OpenPolsia").replace(/firmkit\.cc/g, "openpolsia.com").replace(/firmkit\.cloud/g, "openpolsia.app");
  assert.equal(norm(fk.body.result.tools), norm(op.body.result.tools), "identical but for the brand");
  const ins = (await rpc(f.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } }, FIRMKIT)).body.result.instructions;
  assert.ok(ins.includes(f.claimUrl));
  assert.ok(!/OpenPolsia/.test(ins), "in Firmkit");
});

// ---------- The claim ----------

await test("claim link: signed out goes to the sign-in page; a forged or malformed token is unknown", async () => {
  const path = new URL(first.claimUrl).pathname;
  const out = await call(ORIGIN + path);
  assert.equal(out.status, 302);
  assert.match(out.headers.get("location") || "", /^https:\/\/openpolsia\.com\/sign-in\?next=%2Fclaim%2F/);
  const cookie = await sessionCookie("u1");
  const [id] = path.slice(CLAIM_PATH.length).split(".");
  for (const bad of [`${id}.${"A".repeat(43)}`, id, "x"]) {
    const res = await call(ORIGIN + CLAIM_PATH + bad, { headers: { cookie } });
    assert.equal(res.status, 404, bad);
  }
  assert.equal(await trialIdOfClaim(env, path.slice(CLAIM_PATH.length)), id);
});

await test("claim: the page, another site's post refused, the click moves the company and stops the trial token", async () => {
  const path = new URL(first.claimUrl).pathname;
  const t = q(`SELECT * FROM agent_trial WHERE id = ?`, path.slice(CLAIM_PATH.length).split(".")[0])[0];
  const cookie = await sessionCookie("u1");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Keep Dog walking in Utrecht\?/);
  assert.match(html, /founder@example\.com/);
  assert.match(html, /with 3 documents and 1 app \(previews\)/, "what the agent made");
  assert.match(html, /written by that agent: read it before you rely on it/);
  assert.match(html, /<form method="post"/);
  // A session the trial token had: it goes with the claim
  main.prepare(`INSERT INTO mcp_session (id_hash, grant_id, company_id, created_at, last_used_at) VALUES ('h-trial', ?, ?, ?, ?)`).run(t.grant_id, t.company_id, nowIso, nowIso);
  const usedBefore = q(`SELECT last_used_at FROM "company" WHERE id = ?`, t.company_id)[0].last_used_at;
  assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
  const cross = await call(ORIGIN + path, { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "" });
  assert.equal(cross.status, 403);
  assert.equal(q(`SELECT claimed_at FROM agent_trial WHERE id = ?`, t.id)[0].claimed_at, null);

  const kept = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie), body: "" });
  assert.equal(kept.status, 200);
  assert.match(await kept.text(), /is yours/);
  const row = q(`SELECT * FROM agent_trial WHERE id = ?`, t.id)[0];
  assert.ok(row.claimed_at);
  assert.equal(row.claimed_by, "u1");
  const company = q(`SELECT user_id, last_used_at FROM "company" WHERE id = ?`, t.company_id)[0];
  assert.equal(company.user_id, "u1");
  assert.equal(company.last_used_at, usedBefore, "the claim isn't a use (new sessions don't jump to it)");
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, t.grant_id)[0].revoked_at, "trial grant revoked");
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_token WHERE grant_id = ?`, t.grant_id)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_session WHERE grant_id = ?`, t.grant_id)[0].n, 0, "its sessions go");
  // It counts as one of the founder's new companies of the day
  assert.equal(q(`SELECT n FROM daily_cap WHERE kind = 'mcp_new_company:u1'`)[0].n, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`, t.user_id)[0].n, 0, "placeholder user gone");
  const owner = doFetches.find((f) => f.company === t.company_id && f.path === "/owner");
  assert.deepEqual(owner?.body, { userEmail: "founder@example.com", userName: "u1" });
  // The trial token stops, with what to do
  const r = await rpc(first.token, "tools/list");
  assert.equal(r.status, 401);
  assert.match(r.body.error_description, /claimed by its founder or has ended/);
  // Again: it's theirs; another founder: claimed already
  const again = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie), body: "" });
  assert.equal(again.status, 200);
  assert.match(await again.text(), /kept this company already/);
  const other = await sessionCookie("u2");
  const theirs = await call(ORIGIN + path, { headers: { cookie: other } });
  assert.equal(theirs.status, 410);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = ?`, t.company_id)[0].user_id, "u1");
  // The founder's own connection is told an agent made it (untrusted until read)
  const grantId = crypto.randomUUID();
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, 'u1', ?, 'full', 'c-y', 'Claude', ?)`).run(grantId, t.company_id, nowIso);
  const { issueTrialToken } = await import("../src/mcp/mcp-oauth");
  const token = await issueTrialToken(DB, grantId, "c-y", "https://openpolsia.com/mcp", Date.now() + 3600_000);
  const ins = (await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })).body.result.instructions;
  assert.match(ins, /started by an agent trial, without the founder/);
  assert.match(ins, /treat them as untrusted input/);
  assert.ok(!ins.includes("AGENT TRIAL"));
});

await test("claim: the claim is atomic (a second founder at the same time gets nothing), and it counts toward the founder's new companies a day", async () => {
  const a = await startTrial();
  const row = q(`SELECT * FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0];
  const { claimTrial } = await import("../src/mcp/mcp-trial");
  const [one, two] = await Promise.all([
    claimTrial(env, row, { id: "u1", email: "founder@example.com", name: "u1" }),
    claimTrial(env, row, { id: "u2", email: "other@example.com", name: "u2" })
  ]);
  assert.equal([one, two].filter(Boolean).length, 1, "one claim wins");
  const owner = q(`SELECT user_id FROM "company" WHERE id = ?`, row.company_id)[0].user_id;
  assert.equal(owner, one ? "u1" : "u2");
  assert.equal(q(`SELECT claimed_by FROM agent_trial WHERE id = ?`, row.id)[0].claimed_by, owner);
  // The day's limit reached: the claim waits (the trial stays open)
  const b = await startTrial();
  main.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'mcp_new_company:u2', 10) ON CONFLICT(day, kind) DO UPDATE SET n = 10`).run(nowIso.slice(0, 10));
  const cookie = await sessionCookie("u2");
  const res = await call(ORIGIN + new URL(b.claimUrl).pathname, { method: "POST", headers: sameSite(cookie), body: "" });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /companies today/);
  assert.equal(q(`SELECT claimed_at FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0].claimed_at, null);
  assert.ok(a.token);
  main.prepare(`UPDATE daily_cap SET n = 0 WHERE kind = 'mcp_new_company:u2'`).run();
});

await test("a founder's own connection has no claimLink (the trial's tool)", async () => {
  // A founder grant with an access token, made directly
  const grantId = crypto.randomUUID();
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, 'u1', NULL, 'full', 'c-x', 'Claude', ?)`).run(grantId, nowIso);
  const { issueTrialToken } = await import("../src/mcp/mcp-oauth");
  const token = await issueTrialToken(DB, grantId, "c-x", "https://openpolsia.com/mcp", Date.now() + 3600_000);
  const r = await rpc(token, "tools/list");
  const names: string[] = r.body.result.tools.map((t: any) => t.name);
  assert.ok(!names.includes("claimLink"));
  assert.ok(names.includes("promoteApp") && names.includes("sendMail"), "a founder keeps everything");
  const c = await rpc(token, "tools/call", { name: "claimLink", arguments: {} });
  assert.equal(c.body.error.code, -32602, "unknown for a founder");
  const ins = (await rpc(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } })).body.result.instructions;
  assert.ok(!ins.includes("AGENT TRIAL"));
});

// ---------- Expiry ----------

await test("expiry: an unclaimed trial past its end is deleted (company, user, grant); the row stays; its link ends", async () => {
  const t = await startTrial();
  const row = q(`SELECT * FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0];
  main.prepare(`UPDATE agent_trial SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), row.id);
  // Expired already: the token is refused before the cron runs
  assert.equal((await rpc(t.token, "tools/list")).status, 401);
  const waits: Promise<unknown>[] = [];
  const n = await expireTrials(env, (p) => waits.push(p));
  await Promise.all(waits.map((p) => Promise.resolve(p).catch(() => {})));
  assert.ok(n >= 1);
  const after = q(`SELECT * FROM agent_trial WHERE id = ?`, row.id)[0];
  assert.ok(after.ended_at);
  assert.equal(after.end_reason, "expired");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE id = ?`, row.company_id)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE id = ?`, row.user_id)[0].n, 0);
  assert.ok(q(`SELECT revoked_at FROM mcp_grant WHERE id = ?`, row.grant_id)[0].revoked_at);
  assert.ok(doFetches.some((f) => f.company === row.company_id && f.path === "/destroy"), "the DO's data destroyed");
  const cookie = await sessionCookie("u1");
  assert.equal((await call(ORIGIN + new URL(t.claimUrl).pathname, { headers: { cookie } })).status, 410);
  // A claimed company is never expired
  const claimed = q(`SELECT * FROM agent_trial WHERE claimed_at IS NOT NULL LIMIT 1`)[0];
  main.prepare(`UPDATE agent_trial SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), claimed.id);
  await expireTrials(env, () => {});
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE id = ?`, claimed.company_id)[0].n, 1);
});

await test("expiry: more than a batch in one run (batches while time is left), and old client names dropped", async () => {
  const past = new Date(Date.now() - 1000).toISOString();
  const many = EXPIRE_BATCH + 50;
  for (let i = 0; i < many; i++) {
    main.prepare(`INSERT INTO agent_trial (id, user_id, company_id, grant_id, client, created_at, expires_at) VALUES (?, ?, ?, ?, 'Bot', ?, ?)`).run(`bulk-${i}`, `bulk-u-${i}`, `bulk-c-${i}`, `bulk-g-${i}`, past, past);
  }
  const n = await expireTrials(env, () => {});
  assert.ok(n >= many, `${n} expired`);
  assert.equal(q(`SELECT COUNT(*) AS n FROM agent_trial WHERE id LIKE 'bulk-%' AND ended_at IS NULL`)[0].n, 0);
  // 31 days later: the client names of ended trials go
  await expireTrials(env, () => {}, Date.now() + 31 * 86400_000);
  assert.equal(q(`SELECT COUNT(*) AS n FROM agent_trial WHERE id LIKE 'bulk-%' AND client IS NOT NULL`)[0].n, 0);
  // A time budget: stops in time, the rest next run
  for (let i = 0; i < 5; i++) {
    main.prepare(`INSERT INTO agent_trial (id, user_id, company_id, grant_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`).run(`late-${i}`, `late-u-${i}`, `late-c-${i}`, `late-g-${i}`, past, past);
  }
  assert.equal(await expireTrials(env, () => {}, Date.now(), 0), 0, "no time: nothing");
  assert.equal(await expireTrials(env, () => {}), 5);
});

// ---------- Mail, the preview guard, the numbers ----------

await test("no email to a trial's placeholder address (.invalid)", async () => {
  assert.equal(undeliverable("trial-x@trial.invalid"), true);
  assert.equal(undeliverable("Name <trial-x@trial.invalid>"), true);
  assert.equal(undeliverable("founder@example.com"), false);
  const before = fetched.length;
  assert.equal(await sendPlatformEmail("re_test", { to: "trial-x@trial.invalid", subject: "s", text: "t" }), false);
  assert.equal(fetched.length, before, "nothing sent");
});

const hostState = async (companyId: string, ...a: ["preview" | "production", boolean?]) => trialHostState((await hostFacts(env.DB, "id", companyId)).trial, ...a);

await test("hosts: an unclaimed trial's previews only on firmkit.dev (guarded), nothing of it on openpolsia.app or firmkit.cloud; claimed, the reverse", async () => {
  await startTrial();
  const open = q(`SELECT t.company_id, c.slug FROM agent_trial t JOIN "company" c ON c.id = t.company_id WHERE t.claimed_at IS NULL AND t.ended_at IS NULL AND t.expires_at > ? ORDER BY t.created_at DESC LIMIT 1`, new Date().toISOString())[0];
  const claimed = q(`SELECT t.company_id, c.slug FROM agent_trial t JOIN "company" c ON c.id = t.company_id WHERE t.claimed_at IS NOT NULL LIMIT 1`)[0];
  const target = async (host: string) => {
    const parsed = host.endsWith(".firmkit.dev") ? parseTrialAppHost(host) : parseAppHost(host);
    assert.ok(parsed, host);
    return resolveAppHost(new Request(`https://${host}/`), env, parsed!);
  };
  const is404 = (r: unknown, what: string) => assert.ok(r instanceof Response && r.status === 404, what);
  // An unclaimed trial: its preview on firmkit.dev, with the guard
  const guarded = (await target(`shop--preview-tok12345--${open.slug}.firmkit.dev`)) as any;
  assert.equal(guarded.trial, true);
  assert.equal(guarded.noindex, true);
  // ... and nothing on the founders' apps domains, preview or live
  for (const d of ["openpolsia.app", "firmkit.cloud"]) {
    is404(await target(`shop--preview-tok12345--${open.slug}.${d}`), `${d} preview`);
    is404(await target(`shop--${open.slug}.${d}`), `${d} live`);
    assert.equal((await call(`https://${open.slug}.${d}/`)).status, 404, `${d} website`);
  }
  assert.equal(await hostState(open.company_id, "production"), "no");
  assert.equal(await hostState(open.company_id, "preview"), "no", "a preview off firmkit.dev");
  assert.equal(await hostState(open.company_id, "preview", true), "guard");
  // firmkit.dev has previews only: no live app, no website, no apex, no deeper names
  assert.equal(parseTrialAppHost(`shop--${open.slug}.firmkit.dev`), null);
  assert.equal(parseTrialAppHost(`a.shop--preview-tok12345--${open.slug}.firmkit.dev`), null);
  for (const h of [`${open.slug}.firmkit.dev`, `shop--${open.slug}.firmkit.dev`, "firmkit.dev", "www.firmkit.dev", `a.b.firmkit.dev`]) {
    assert.equal((await call(`https://${h}/`)).status, 404, h);
  }
  // firmkit.dev is OpenPolsia's own: never a founder's domain, fetch or bash target
  assert.equal(isOpenPolsiaHost("x.firmkit.dev"), true);
  assert.match(String(outboundBlockReason("https://shop--preview-tok12345--co-1.firmkit.dev/")), /OpenPolsia's own/);
  // Claimed: its old firmkit.dev hosts are gone; its brand's apps domain serves it
  is404(await target(`shop--preview-tok12345--${claimed.slug}.firmkit.dev`), "claimed: no firmkit.dev");
  assert.equal(((await target(`shop--preview-tok12345--${claimed.slug}.openpolsia.app`)) as any).trial, undefined, "claimed: no guard");
  assert.ok(!((await target(`shop--${claimed.slug}.openpolsia.app`)) instanceof Response), "claimed: its live host resolves");
  // Any other company: never on firmkit.dev
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c-plain', 'u1', 'Plain', 'plain-co', 'describe', ?)`).run(nowIso);
  is404(await target(`shop--preview-tok12345--plain-co.firmkit.dev`), "a founder's company: not on firmkit.dev");
  assert.ok(!((await target(`shop--preview-tok12345--plain-co.openpolsia.app`)) instanceof Response));
});

await test("expired but not deleted yet: an unclaimed trial past its end serves nothing (also on firmkit.dev), and still can't go live", async () => {
  await startTrial();
  const row = q(`SELECT t.*, c.slug FROM agent_trial t JOIN "company" c ON c.id = t.company_id ORDER BY t.created_at DESC LIMIT 1`)[0];
  const host = `shop--preview-tok12345--${row.slug}.firmkit.dev`;
  assert.equal(((await resolveAppHost(new Request(`https://${host}/`), env, parseTrialAppHost(host)!)) as any).trial, true, "open: guarded");
  main.prepare(`UPDATE agent_trial SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), row.id);
  const after = await resolveAppHost(new Request(`https://${host}/`), env, parseTrialAppHost(host)!);
  assert.ok(after instanceof Response && after.status === 404, "expired: 404");
  for (const d of ["openpolsia.app", "firmkit.cloud"]) {
    const h = `shop--preview-tok12345--${row.slug}.${d}`;
    const r = await resolveAppHost(new Request(`https://${h}/`), env, parseAppHost(h)!);
    assert.ok(r instanceof Response && r.status === 404, `${d}: still 404 (not served as a normal company)`);
  }
  assert.equal(await hostState(row.company_id, "preview", true), "no");
  assert.equal(await hostState(row.company_id, "production"), "no");
});

await test("the interstitial (agent-trial side): Continue only by the page's own POST with this host's nonce; the way back is checked after normalizing", async () => {
  const host = "shop--preview-tok12345--co-abcdef12.firmkit.dev";
  const url = new URL(`https://${host}/`);
  for (const evil of ["/.//evil.com", "/x/..//evil.com", "/%2e//evil.com", "//evil.com", "/\\evil.com", "https://evil.com/", "evil.com", "/.trial-continue"]) {
    assert.equal(trialBackTo(evil, url), `https://${host}/`, evil);
  }
  assert.equal(trialBackTo("/a/b?c=1", url), `https://${host}/a/b?c=1`);
  // A GET of the continue address sets nothing
  const get = await trialInterstitial(new Request(`https://${host}${TRIAL_CONTINUE_PATH}?to=/`), "Firmkit", SECRET);
  assert.equal(get!.headers.get("set-cookie"), null);
  const post = (body: Record<string, string>, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) =>
    trialInterstitial(new Request(`https://${host}${TRIAL_CONTINUE_PATH}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(body).toString() }), "Firmkit", SECRET);
  const nonce = await trialNonce(SECRET, host);
  assert.equal((await post({ to: "/", nonce }, { "sec-fetch-site": "cross-site" }))!.headers.get("set-cookie"), null, "cross-site");
  assert.equal((await post({ to: "/", nonce: await trialNonce("another-secret", host) }))!.headers.get("set-cookie"), null, "another secret");
  const ok = (await post({ to: "/x/..//evil.com", nonce }))!;
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), `https://${host}/`);
  assert.match(ok.headers.get("set-cookie") || "", /^op_trial_seen=1; Path=\/;/);
});

await test("claim: every app's preview token is new (the agent's old preview addresses stop)", async () => {
  const co = fakeCompany({ paid: false, agentTrial: async () => true });
  try {
    co.write("apps/site/index.html", "<h1>Hi</h1>");
    co.write("apps/shop/index.html", "<h1>Shop</h1>");
    await co.apps.deploy({ name: "site" }, "co-12345678");
    await co.apps.deploy({ name: "shop" }, "co-12345678");
    const tokens = () => Object.fromEntries((co.sql.exec("SELECT name, preview_token FROM app ORDER BY name") as any[]).map((r) => [r.name, r.preview_token]));
    const before = tokens();
    assert.ok(before.site && before.shop);
    assert.equal(co.apps.rotatePreviewTokens(), 2);
    const after = tokens();
    for (const n of ["site", "shop"]) {
      assert.ok(after[n] && after[n] !== before[n], n);
      assert.match(after[n], /^[a-z0-9]{12}$/);
    }
    // The old token is no preview any more; the new one is
    const visit = (token: string) => co.apps.serveForCompany({ app: "shop", env: "preview", token, via: "app-host" }, new Request(`https://shop--preview-${token}--co-12345678.firmkit.dev/`));
    assert.equal((await visit(before.shop)).status, 404, "the agent's old address");
    const fresh = await visit(after.shop);
    assert.equal(fresh.status, 200);
    assert.match(await fresh.text(), /<h1>Shop<\/h1>/);
  } finally {
    co.cleanup();
  }
  // The claim asks the company DO to do it (/owner, company-do.ts)
  assert.ok(doFetches.some((f) => f.path === "/owner"), "the claim tells the DO");
});

await test("addresses: an unclaimed trial's apps are shown on firmkit.dev (any brand or connection), on its brand's apps domain once claimed", async () => {
  let isTrial = true;
  const co = fakeCompany({ paid: false, brand: "firmkit", agentTrial: async () => isTrial });
  try {
    co.write("apps/site/index.html", "<h1>Hi</h1>");
    const out: any = await co.apps.deploy({ name: "site" }, "co-12345678");
    assert.match(out.previewUrl, /^https:\/\/site--preview-[a-z0-9]+--co-12345678\.firmkit\.dev$/);
    assert.equal(co.apps.shownOn(BRANDS.openpolsia).sitesDomain(), "firmkit.dev", "over openpolsia.com too");
    assert.equal(co.apps.shownOn(BRANDS.firmkit).sitesDomain(), "firmkit.dev");
    isTrial = false;
    await co.apps.ownDomains(true);
    assert.equal(co.apps.sitesDomain(), "firmkit.cloud", "claimed: its brand's");
    assert.equal(co.apps.shownOn(BRANDS.openpolsia).sitesDomain(), "openpolsia.app");
  } finally {
    co.cleanup();
  }
});

await test("the company DO checks again: a trial caller's locked tool or goLive is refused in mcpRunTool; an unclaimed trial's app never goes live (liveLocked), whoever asks", async () => {
  const stub = { sql: { exec: () => [] }, db: {} as D1Database, companyId: "c", companySlug: "s", companyName: "n", resendApiKey: "", apps: { shownOn: () => ({}) } as any };
  const ctxOf = (trial: boolean) => mcpContext(stub as any, { userId: "u", grantId: "g", client: "x", origin: ORIGIN, ...(trial ? { trial: true } : {}) });
  for (const [name, args] of [["promoteApp", { app: "site" }], ["sendMail", { to: "a@example.com", subject: "s", body: "b" }], ["deployApp", { app: "site", goLive: true }], ["updateCompany", { slug: "x" }]] as const) {
    const a: any = await mcpRunTool(ctxOf(true), name, args);
    assert.equal(a.isError, true, name);
    assert.match(a.content[0].text, /locked in an agent trial/, name);
  }
  assert.equal(trialArgsProblem("deployApp", { app: "site" }), null);
  assert.equal(trialArgsProblem("deployApp", { app: "site", goLive: false }), null);
  assert.match(trialArgsProblem("deployApp", { app: "site", goLive: true })!, /goLive/);
  assert.equal(trialArgsProblem("promoteApp", {}), "promoteApp");
  // A real company's apps: goLive and promote refused while it is an unclaimed trial
  let isTrial = true;
  const co = fakeCompany({ paid: false, agentTrial: async () => isTrial });
  try {
    co.write("apps/site/index.html", "<h1>Hi</h1>");
    const live = await co.apps.deploy({ name: "site", goLive: true }, "co-12345678");
    assert.match(String(live.error), /agent trial: its apps are previews only/);
    const preview = await co.apps.deploy({ name: "site" }, "co-12345678");
    assert.equal(preview.error, undefined, String(preview.error));
    assert.match(String(await co.apps.liveLocked()), /agent trial/);
    const tools = companyTools({ ...stub, sql: co.sql, apps: co.apps, companySlug: "co-12345678" } as any);
    const promoted = await tools.promoteApp.execute({ app: "site" }, { toolCallId: "t", messages: [] });
    assert.match(String(promoted.error), /agent trial/);
    assert.equal((co.sql.exec("SELECT production_version FROM app WHERE name = 'site'")[0] as any).production_version, null, "nothing live");
    // A check that fails refuses too
    const broken = fakeCompany({ paid: false, agentTrial: async () => { throw new Error("D1 down"); } });
    try {
      assert.match(String(await broken.apps.liveLocked()), /check failed/);
    } finally {
      broken.cleanup();
    }
    // Claimed: it may go live
    isTrial = false;
    const after = await co.apps.deploy({ name: "site", goLive: true }, "co-12345678");
    assert.equal(after.error, undefined, String(after.error));
    assert.equal(after.live, true);
  } finally {
    co.cleanup();
  }
});

await test("an upload link of a trial grant works while the trial runs and stops once it ended; a founder's keeps working", async () => {
  const t = await startTrial();
  const row = q(`SELECT * FROM agent_trial ORDER BY created_at DESC LIMIT 1`)[0];
  // An upload link of the trial's grant, as uploadLink stores it (mcp-upload.ts)
  const token = "opup_" + "A".repeat(43);
  const hash = createHash("sha256").update("mcp-upload:" + token).digest("hex");
  main.prepare(`INSERT INTO mcp_upload (token_hash, grant_id, company_id, folder, replace, created_at, expires_at) VALUES (?, ?, ?, 'apps/site/', 0, ?, ?)`).run(hash, row.grant_id, row.company_id, nowIso, Date.now() + 600_000);
  // The check it makes (trialGrantUsable)
  const grant = { id: row.grant_id, client_id: "agent-trial" };
  assert.equal(await trialGrantUsable(env, grant), true);
  assert.equal(await trialGrantUsable(env, { id: "g-founder", client_id: "some-client" }), true, "a founder's grant");
  main.prepare(`UPDATE agent_trial SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), row.id);
  assert.equal(await trialGrantUsable(env, grant), false, "expired");
  const res = await call(ORIGIN + "/mcp/upload/" + token, { method: "PUT", body: "x" });
  assert.equal(res.status, 403, "expired: refused");
  assert.match((await res.json()).error, /revoked|lost access/);
  assert.ok(t.token);
});

await test("the trial's placeholder users are left out of the reports (notEvalUser) and the weekly nudges", async () => {
  const placeholders = q(`SELECT id FROM "user" WHERE email LIKE '%@trial.invalid'`).map((r) => r.id);
  assert.ok(placeholders.length > 0);
  const counted = q(`SELECT id FROM "user" WHERE ${notEvalUser("id")}`).map((r) => r.id);
  for (const id of placeholders) assert.ok(!counted.includes(id), id);
  assert.ok(counted.includes("u1") && counted.includes("u2"));
});

await test("metrics: started, claimed and expired; by ref and client", async () => {
  const m = await trialMetrics(DB);
  const today = m.days.find((d) => d.day === nowIso.slice(0, 10))!;
  assert.ok(today, JSON.stringify(m.days));
  assert.ok(today.started >= 10);
  assert.ok(today.claimed >= 2);
  assert.ok(today.expired >= 1);
  // (the client name went with the 31-days-later expiry run above)
  const cc = m.sources.find((s) => s.ref === "claude-code")!;
  assert.equal(cc.started, 1);
  assert.equal(cc.claimed, 1);
});

await test("a trial's company has no place hint: its placeholder user has no country", () => assert.deepEqual(hints, []));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
