// Checks for "my AI account is covered by a DPA with this company", asked at
// the sign-in (src/mcp/mcp-oauth.ts, pages/connect-pages.ts) and, where the
// sign-in lies in the past, by ai-confirm.ts and mcp/attest.ts: node
// scripts/check.mjs subprocessors.
// Covered: nobody with such a company: the Allow page to the byte as without
// any of it, and connecting as before; one and more: a choice each, nothing
// chosen beforehand, Allow without one asks again, Cancel never needs it;
// confirmed: works at the first call, stored with who, when, the sentence and
// the client; left out: connected, that company refused, the others work, the
// dashboard doesn't ask again; another's company, a company that takes only
// its organisation's AI; the switch turned on while the page is open, after
// connecting (the card, the dashboard, a member), and again (all anew); an
// API token; joining later (both kinds of invite) and only to safe addresses;
// the last 14 of 180 days (the dashboard, whoami) and after them; same origin,
// own connections only; no skills or stage of a company without the tick.
// Auto-connect's own cases: claude-auto-connect-test.ts.
// The real worker (src/worker.ts) with D1 on Node's SQLite, every migration
// applied, and a fake company DO.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { ATTEST_DAYS, ATTEST_NOTE, CUSTOMER_DATA_LABEL, attestText, recordAttestation, setCustomerData } from "../src/platform/customer-data";
import { STRICTER_PRIVACY } from "../src/platform/subprocessors";
import { defaultCompany, startSession } from "../src/mcp/mcp-account";
import { RENEW_DAYS, askAfterJoin, nextOf, toAsk, toConfirm } from "../src/platform/ai-confirm";
import { consentPageHTML, type ConsentView } from "../src/mcp/pages/connect-pages";
import { DEFAULT_BRAND } from "../src/platform/brand";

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
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const DAY = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const nowIso = ago(0);
// Everyone and everything here is a year old, unless a check says otherwise
const old = ago(365);
for (const [id, email] of [["u1", "owner@example.com"], ["u2", "admin@example.com"], ["u3", "member@example.com"], ["u4", "other@example.com"], ["u5", "joiner@example.com"], ["u6", "linked@example.com"]])
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, id, email, old, old);
for (const [id, name, slug, user] of [["c1", "Acme Care", "acme", "u1"], ["c2", "Beta", "beta", "u1"], ["c3", "Clinic", "clinic", "u1"], ["c4", "Other Co", "other", "u4"]])
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`, id, user, name, slug, old);
run(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', ?), ('c1', 'u3', 'member', ?)`, old, old);

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  main.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function connect(userId: string, client = "Claude"): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', ?, ?)`).run(grant, userId, client, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  main.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`).run(hash, grant, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return { token, grant };
}

const doCalls: { company: string; name: string }[] = [];
const doFetches: string[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (_caller: any, name: string) => {
      if (!(await mcpToolListWithoutCompany()).some((t) => t.name === name)) return { unknownTool: true };
      doCalls.push({ company: id, name });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], isError: false };
    },
    mcpAccountNote: async () => {},
    teamNote: async () => {},
    fetch: async (r: Request) => (doFetches.push(`${id} ${new URL(r.url).pathname}`), Response.json({ ok: true }))
  })
};
const env: any = { DB, COMPANY_DO, BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: SECRET, GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "s", RESEND_API_KEY: "re_test" };
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
globalThis.fetch = (async (input: any) => {
  throw new Error("no network in checks: " + (typeof input === "string" ? input : input?.url));
}) as typeof fetch;

let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await call(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, data: JSON.parse(r.result.content[0].text) };
}
const form = (cookie: string, body: string) => ({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body });
const jsonPost = (cookie: string, body: unknown) => ({ method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body) });


/** The switch, as long ago as said */
const switchOn = async (id: string, days = 0) => {
  await setCustomerData(DB, id, false, { kind: "user", userId: "u1", signedIn: "website" });
  await setCustomerData(DB, id, true, { kind: "user", userId: "u1", signedIn: "website" }, Date.now() - days * DAY);
};
const switchOff = (id: string) => setCustomerData(DB, id, false, { kind: "user", userId: "u1", signedIn: "website" });
/** This connection's sign-in, as long ago as said, used just now */
const signedInAt = (grant: string, days: number) => run(`UPDATE mcp_grant SET created_at = ?, last_used_at = ? WHERE id = ?`, ago(days), nowIso, grant);
const page = async (path: string, userId: string) => (await call(ORIGIN + path, { headers: { cookie: await sessionCookie(userId) } })).text();

// ---------- The sign-in, as an app does it ----------

const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const CB = "http://localhost:3000/cb";
let clientId = "";
async function allowPage(userId: string) {
  if (!clientId) {
    const reg = await call(ORIGIN + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Agent", redirect_uris: [CB] }) });
    clientId = ((await reg.json()) as any).client_id;
  }
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: clientId, redirect_uri: CB, code_challenge: CHALLENGE, code_challenge_method: "S256" })) u.searchParams.set(k, v);
  const cookie = await sessionCookie(userId);
  const html = await (await call(String(u), { headers: { cookie } })).text();
  const fields = Object.fromEntries([...html.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const press = (more: Record<string, string>, headers: Record<string, string> = {}) =>
    call(ORIGIN + "/oauth/consent", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams({ ...fields, decision: "allow", ...more }).toString() });
  return { html, press };
}
/** Allow went through: the code for a token, and its connection */
async function connected(res: Response): Promise<{ token: string; grant: string }> {
  const code = new URL(res.headers.get("location") ?? "x:").searchParams.get("code");
  assert.ok(code, `${res.status} ${res.headers.get("location")}`);
  const t = await call(ORIGIN + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: code!, client_id: clientId, redirect_uri: CB, code_verifier: VERIFIER }).toString() });
  const token = ((await t.json()) as any).access_token;
  assert.ok(token);
  return { token, grant: q(`SELECT grant_id FROM mcp_token WHERE token_hash = ?`, createHash("sha256").update("mcp:" + token).digest("hex"))[0].grant_id };
}
const ticks = (grant: string) => q(`SELECT company_id, user_id, client_name, text, via FROM ai_attestation WHERE grant_id = ? ORDER BY id`, grant);
const works = async (token: string, company: string) => !(await tool(token, "whoami", { company })).isError;

const base: ConsentView = { clientName: "Claude", redirectHost: "claude.ai", hidden: { a: "b" }, account: { email: "kim@example.com", lang: "en", other: "/sign-in" } };

await test("nobody with such a company: the Allow page is the same to the byte, and connecting is one press", async () => {
  assert.equal(consentPageHTML({ ...base, attest: [], attestNote: ATTEST_NOTE }, DEFAULT_BRAND), consentPageHTML(base, DEFAULT_BRAND));
  assert.doesNotMatch(consentPageHTML(base, DEFAULT_BRAND), /dpa|radio|formnovalidate|data processing/i);
  const { html, press } = await allowPage("u1");
  assert.doesNotMatch(html, /class="dpa"|type="radio"|formnovalidate|data processing/);
  const c = await connected(await press({}));
  assert.ok(await works(c.token, "acme"));
  assert.deepEqual(ticks(c.grant), []);
});

await test("one such company: a choice with nothing chosen, both required, the sentence and that it is their word; without an answer the page comes again and nothing is stored; Cancel needs none", async () => {
  await switchOn("c1");
  const { html, press } = await allowPage("u1");
  assert.ok(html.includes("Use this app with Acme Care?"));
  assert.equal(html.match(/type="radio" name="dpa:c1" value="(yes|no)" required/g)?.length, 2);
  assert.doesNotMatch(html, /<input[^>]*\bchecked\b/);
  assert.ok(html.includes(attestText("Acme Care")) && html.includes("this is your word"));
  assert.match(html, /value="deny"[^>]* formnovalidate/);
  const codes = q(`SELECT COUNT(*) AS n FROM mcp_code`)[0].n;
  for (const more of [{}, { "dpa:c1": "" }, { "dpa:c1": "maybe" }, { "dpa:c2": "yes" }]) {
    const none = await press(more as Record<string, string>);
    assert.equal(none.status, 400, JSON.stringify(more));
    assert.match(await none.text(), /role="alert">Choose for each company/);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_code`)[0].n, codes);
  assert.match((await press({ decision: "deny" })).headers.get("location") ?? "", /error=access_denied/);
  assert.equal((await press({ "dpa:c1": "yes" }, { "sec-fetch-site": "cross-site" })).status, 403, "same origin only");
});

await test("confirmed at the sign-in: the first call works; stored for that connection, with who, the sentence and the app, and in the company's activity", async () => {
  const { press } = await allowPage("u1");
  const c = await connected(await press({ "dpa:c1": "yes" }));
  assert.ok(await works(c.token, "acme"));
  assert.deepEqual(ticks(c.grant), [{ company_id: "c1", user_id: "u1", client_name: "Agent", text: attestText("Acme Care"), via: "consent" }]);
  assert.ok(q(`SELECT 1 FROM company_audit WHERE company_id = 'c1' AND action = 'ai.attest' AND actor_id = 'u1'`).length);
  // Another connection of theirs has nothing from it
  assert.ok(!(await works(connect("u1").token, "acme")));
});

await test("left out: it connects and works everywhere else, that company is refused in one sentence with the link; the dashboard doesn't ask again, the company's page still offers it", async () => {
  run(`DELETE FROM mcp_grant`);
  const { press } = await allowPage("u1");
  const c = await connected(await press({ "dpa:c1": "no" }));
  assert.deepEqual(ticks(c.grant), []);
  assert.ok(await works(c.token, "beta"));
  const r = await tool(c.token, "whoami", { company: "acme" });
  assert.equal(r.isError, true);
  const link = `${ORIGIN}/attest/c1?grant=${c.grant}`;
  assert.deepEqual(r.data, { error: `Nothing was done: Acme Care has "${CUSTOMER_DATA_LABEL}" on (on its page, under ${STRICTER_PRIVACY}), so the person whose connection this is first confirms, signed in, that their AI account is covered by one: ${link}`, attestUrl: link, company: "Acme Care (acme)" });
  assert.ok(!(await page("/dashboard", "u1")).includes("/attest/c1"));
  assert.ok((await page("/dashboard/acme", "u1")).includes(`name="grant" value="${c.grant}"`));
});

await test("three such companies: an answer for each; only the confirmed ones work; one that isn't theirs is never asked nor taken", async () => {
  await switchOn("c2");
  await switchOn("c3");
  await switchOn("c4");
  const { html, press } = await allowPage("u1");
  assert.deepEqual([...html.matchAll(/<legend>([^<]*)<\/legend>/g)].map((m) => m[1]), ["Acme Care", "Beta", "Clinic"]);
  assert.equal((await press({ "dpa:c1": "yes", "dpa:c2": "no" })).status, 400, "one without an answer");
  const c = await connected(await press({ "dpa:c1": "yes", "dpa:c2": "no", "dpa:c3": "yes", "dpa:c4": "yes" }));
  assert.deepEqual(ticks(c.grant).map((t) => t.company_id), ["c1", "c3"]);
  assert.deepEqual([await works(c.token, "acme"), await works(c.token, "beta"), await works(c.token, "clinic")], [true, false, true]);
  for (const id of ["c2", "c3", "c4"]) await switchOff(id);
});

await test("a company that takes only its organisation's AI: not asked at the sign-in, nor later (a sign-in never reaches it)", async () => {
  run(`UPDATE "company" SET ai_access = 'managed' WHERE id = 'c1'`);
  const { html, press } = await allowPage("u1");
  assert.ok(!html.includes('class="dpa"'));
  const c = await connected(await press({}));
  signedInAt(c.grant, 300);
  assert.deepEqual(await toConfirm(env, "u1"), []);
  run(`UPDATE "company" SET ai_access = NULL WHERE id = 'c1'`);
});

await test("the switch goes on while the Allow page is open: Allow shows the page again, with the question", async () => {
  await switchOff("c1");
  const { press } = await allowPage("u1");
  await switchOn("c1");
  const again = await press({});
  assert.equal(again.status, 400);
  assert.match(await again.text(), /name="dpa:c1"/);
});

await test("confirmed, then the switch off and on before the app picked up its code: the tick has the time of the click, so it doesn't count", async () => {
  await switchOn("c1", 1);
  const { press } = await allowPage("u1");
  const res = await press({ "dpa:c1": "yes" });
  await switchOff("c1");
  await new Promise((r) => setTimeout(r, 5));
  await switchOn("c1");
  assert.ok(!(await works((await connected(res)).token, "acme")));
});

await test("left out and used last: a new chat, and a call without company, start on the other company; it is only a name in listCompanies, wallet and the domains; when it is the only one, the refusal", async () => {
  run(`DELETE FROM mcp_grant`);
  run(`DELETE FROM ai_attestation`);
  run(`UPDATE "company" SET last_used_at = ? WHERE id = 'c1'`, new Date(Date.now() + 1000).toISOString());
  run(`UPDATE "company" SET last_used_at = ? WHERE id = 'c2'`, new Date().toISOString());
  run(`UPDATE "company" SET last_used_at = NULL WHERE id = 'c3'`);
  const c = await connected(await (await allowPage("u1")).press({ "dpa:c1": "no" }));
  assert.equal((await startSession(DB, { id: c.grant, user_id: "u1" } as any)).company?.id, "c2");
  assert.equal((await defaultCompany(DB, { id: c.grant, user_id: "u1" }))?.id, "c2");
  // (with the tick: the one used last)
  const yes = await connected(await (await allowPage("u1")).press({ "dpa:c1": "yes" }));
  assert.equal((await defaultCompany(DB, { id: yes.grant, user_id: "u1" }))?.id, "c1");
  const listed = (await tool(c.token, "listCompanies")).data.companies;
  const acme = listed.find((x: any) => x.id === "c1");
  assert.deepEqual(Object.keys(acme).sort(), ["active", "aiConfirmation", "current", "id", "name", "slug"]);
  assert.ok(acme.aiConfirmation.includes(`/attest/c1?grant=${c.grant}`));
  assert.equal((await tool(yes.token, "listCompanies")).data.companies.find((x: any) => x.id === "c1").aiConfirmation, undefined);
  assert.deepEqual((await tool(c.token, "wallet")).data.companies.find((x: any) => x.company === "acme"), { company: "acme" });
  assert.ok(Object.keys((await tool(yes.token, "wallet")).data.companies.find((x: any) => x.company === "acme")).length > 1);
  // The only one: nowhere else to start, so the refusal with the link
  assert.equal((await defaultCompany(DB, { id: connect("u3").grant, user_id: "u3" }))?.id, "c1");
});

await test("the list of companies can't be read: the Allow page says try again, never a page without the question; a yes that can't be stored gives no connection, so it is asked again", async () => {
  const real = env.DB;
  const failing = (match: RegExp) => ({ ...real, prepare: (sql: string) => { if (match.test(sql)) throw new Error("D1_ERROR: the database is down"); return real.prepare(sql); }, batch: real.batch }) as any;
  const { press } = await allowPage("u1");
  const codes = () => q(`SELECT COUNT(*) AS n FROM mcp_code`)[0].n;
  const before = codes();
  env.DB = failing(/^SELECT c\.id, c\.name FROM "company" c WHERE c\.customer_data_at IS NOT NULL/);
  try {
    const res = await press({ "dpa:c1": "yes" });
    assert.equal(res.status, 503);
    assert.match(await res.text(), /couldn(&#39;|')t be read just now/);
    assert.equal(codes(), before, "no code");
    assert.match((await allowPage("u1")).html, /couldn(&#39;|')t be read just now/);
  } finally {
    env.DB = real;
  }
  const ok = await press({ "dpa:c1": "yes" });
  env.DB = failing(/INSERT INTO ai_attestation/);
  const grants = () => q(`SELECT COUNT(*) AS n FROM mcp_grant WHERE revoked_at IS NULL AND user_id = 'u1'`)[0].n;
  const had = grants();
  try {
    const code = new URL(ok.headers.get("location")!).searchParams.get("code")!;
    const t = await call(ORIGIN + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CB, code_verifier: VERIFIER }).toString() });
    assert.equal(t.status, 503);
    assert.equal(((await t.json()) as any).access_token, undefined);
  } finally {
    env.DB = real;
  }
  assert.equal(grants(), had);
});

await test("more than 50 such companies: each is asked, and each yes counts", async () => {
  const many = Array.from({ length: 55 }, (_, i) => `m${String(i).padStart(2, "0")}`);
  for (const id of many) run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active, customer_data_at) VALUES (?, 'u6', ?, ?, 'describe', ?, 1, ?)`, id, id, id, old, old);
  const { html, press } = await allowPage("u6");
  assert.equal(html.match(/<fieldset/g)?.length, 55);
  const c = await connected(await press(Object.fromEntries(many.map((id) => ["dpa:" + id, "yes"]))));
  assert.equal(ticks(c.grant).length, 55);
  for (const id of many) run(`DELETE FROM "company" WHERE id = ?`, id);
});

// ---------- The sign-in lies in the past ----------

await test("the switch goes on after connecting: the owner confirms on the card itself; an admin and a member by the dashboard's line and their page; each only their own", async () => {
  run(`DELETE FROM mcp_grant`);
  run(`DELETE FROM ai_attestation`);
  await switchOff("c1");
  const [claude, cursor, mine] = [connect("u1", "Claude"), connect("u1", "Cursor"), connect("u3", "ChatGPT")];
  const stale = connect("u1", "Old app");
  for (const c of [claude, cursor, mine]) signedInAt(c.grant, 40);
  run(`UPDATE mcp_grant SET created_at = ?, last_used_at = ? WHERE id = ?`, ago(90), ago(60), stale.grant);
  const on = await call(`${ORIGIN}/api/company/c1/customer-data`, jsonPost(await sessionCookie("u1"), { on: true }));
  assert.equal(on.status, 200);
  const html = await page("/dashboard/acme", "u1");
  const card = html.slice(html.indexOf('id="customer-data"'));
  assert.ok(card.includes('action="/attest/c1"') && card.includes(`value="${claude.grant}"`) && card.includes(`value="${cursor.grant}"`), "both, on the card");
  assert.ok(!html.includes(stale.grant), "not one unused for a month");
  assert.doesNotMatch(card.slice(0, card.indexOf("</form>")), /name="grant"[^>]*checked/);
  // Its repos' links made before stay: named, with the way to stop them (only with a repo)
  assert.ok(!card.includes("Revoke all links"));
  run(`INSERT INTO company_repo (company_id, name) VALUES ('c1', 'site')`);
  assert.match(await page("/dashboard/acme", "u1"), /Clone links to its repos made earlier work until they end[^<]*Revoke all links/);
  run(`DELETE FROM company_repo`);
  assert.match(await page("/dashboard", "u1"), /Acme Care only works with AI accounts[^<]*<a href="\/attest\/c1">Confirm yours<\/a>/);
  // Nothing ticked, another's connection, another site
  const cookie = await sessionCookie("u1");
  assert.equal((await call(`${ORIGIN}/attest/c1`, form(cookie, "back=company"))).status, 400);
  assert.equal((await call(`${ORIGIN}/attest/c1`, form(cookie, `grant=${mine.grant}`))).status, 400);
  assert.equal((await call(`${ORIGIN}/attest/c1`, { ...form(cookie, `grant=${claude.grant}`), headers: { cookie, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" } })).status, 403);
  assert.equal(q(`SELECT COUNT(*) AS n FROM ai_attestation`)[0].n, 0);
  const ok = await call(`${ORIGIN}/attest/c1`, form(cookie, `back=company&grant=${claude.grant}`));
  assert.equal(ok.headers.get("location"), "/dashboard/acme#customer-data");
  assert.deepEqual([await works(claude.token, "acme"), await works(cursor.token, "acme"), await works(mine.token, "acme")], [true, false, false]);
  assert.deepEqual(ticks(claude.grant), [{ company_id: "c1", user_id: "u1", client_name: "Claude", text: attestText("Acme Care"), via: "link" }]);
  // The member: a line on their dashboard, a card on the company's page, no switch
  assert.ok((await page("/dashboard", "u3")).includes('href="/attest/c1"'));
  const theirs = await page("/dashboard/acme", "u3");
  assert.ok(theirs.includes('id="confirm-ai"') && theirs.includes(mine.grant) && !theirs.includes(cursor.grant) && !theirs.includes('id="customer-data"'));
  const done = await call(`${ORIGIN}/attest/c1`, form(await sessionCookie("u3"), `grant=${mine.grant}`));
  assert.match(await done.text(), /<h1>Confirmed<\/h1>/);
  assert.ok(await works(mine.token, "acme"));
  assert.ok(!(await page("/dashboard", "u3")).includes("/attest/"));
  // A stranger, and signed out
  assert.equal((await call(`${ORIGIN}/attest/c1`, { headers: { cookie: await sessionCookie("u4") } })).status, 400);
  assert.match((await call(`${ORIGIN}/attest/c1`)).headers.get("location") ?? "", /\/sign-in\?next=/);
});

await test("the switch off and on again: every tick starts anew, and the dashboard asks", async () => {
  await switchOff("c1");
  await new Promise((r) => setTimeout(r, 5));
  await switchOn("c1");
  const asks = toAsk(await toConfirm(env, "u1"));
  assert.deepEqual(asks.map((c) => [c.id, c.apps.map((a) => a.client).sort()]), [["c1", ["Claude", "Cursor"]]]);
});

await test("a connection token (no Allow page): the dashboard asks for it, also when it was made with the switch on", async () => {
  run(`DELETE FROM mcp_grant`);
  await switchOn("c1", 5);
  const t = connect("u1", "Script");
  signedInAt(t.grant, 1);
  assert.deepEqual(toAsk(await toConfirm(env, "u1")), []);
  run(`UPDATE mcp_grant SET client_id = 'connection-token' WHERE id = ?`, t.grant);
  assert.equal(toAsk(await toConfirm(env, "u1"))[0].apps[0].client, "Script");
});

await test("taking a company over later: the new owner's dashboard asks", async () => {
  const c = connect("u4", "Claude");
  signedInAt(c.grant, 3);
  run(`UPDATE "company" SET user_id = 'u4' WHERE id = 'c1'`);
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, action, ok) VALUES (?, 'c1', 'user', 'u4', 'transfer.accept', 1)`, ago(1));
  assert.equal(toAsk(await toConfirm(env, "u4"))[0]?.id, "c1");
  run(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c1'`);
  run(`DELETE FROM company_audit WHERE action = 'transfer.accept'`);
});

await test("joining such a company: with an AI connected, the question comes right after Join, then the steps go on; by an invite to them and by a link; without an AI, or a company without the switch, nothing", async () => {
  const invite = (id: string, token: string, company: string, email: string) =>
    run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, 'member', 'u1', ?, ?)`, id, createHash("sha256").update("team-invite:" + token).digest("hex"), company, email, nowIso, Date.now() + 5 * DAY);
  const joinBy = async (token: string, userId: string) => call(`${ORIGIN}/invite/${token}`, { method: "POST", headers: { cookie: await sessionCookie(userId), "sec-fetch-site": "same-origin", origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: "" });
  const [a, b, c, d] = ["a", "b", "c", "d"].map((x) => "opiv_" + x.repeat(43));
  const ai = connect("u5", "Claude");
  signedInAt(ai.grant, 2);
  invite("inv_a", a, "c1", "joiner@example.com");
  const to = (await joinBy(a, "u5")).headers.get("location") ?? "";
  assert.match(to, /^\/attest\/c1\?next=%2Fstart/);
  const html = await page(to, "u5");
  assert.ok(html.includes(ai.grant) && html.includes("Not now"));
  const next = new URL(ORIGIN + to).searchParams.get("next")!;
  const done = await (await call(`${ORIGIN}/attest/c1`, form(await sessionCookie("u5"), `grant=${ai.grant}&next=${encodeURIComponent(next)}`))).text();
  assert.ok(done.includes(`href="${next}">Go on`));
  assert.ok(await works(ai.token, "acme"));
  assert.equal(await askAfterJoin(env, "u5", "c1", "/start/ai"), "/start/ai", "nothing left to ask");
  // Without the switch
  invite("inv_b", b, "c2", "joiner@example.com");
  assert.match((await joinBy(b, "u5")).headers.get("location") ?? "", /^\/start/);
  // By a link for anyone; first without an AI, then a colleague with one
  invite("inv_c", c, "c1", "");
  assert.match((await joinBy(c, "u6")).headers.get("location") ?? "", /^\/start/);
  const other = connect("u4", "Cursor");
  signedInAt(other.grant, 2);
  invite("inv_d", d, "c1", "");
  assert.match((await joinBy(d, "u4")).headers.get("location") ?? "", /^\/attest\/c1\?next=%2Fstart/);
  // Skipped: their dashboard has it
  assert.equal(toAsk(await toConfirm(env, "u4"))[0]?.id, "c1");
});

await test("where the page goes on to: only the steps after joining", () => {
  for (const ok of ["/start", "/start/ai", "/pay/c1?joined=1"]) assert.equal(nextOf(ok), ok);
  for (const no of ["https://evil.example", "//evil.example", "/start//evil.example", "/start/../dashboard", "/startx", "/start\\evil", "/start/ai#x", "/dashboard", "javascript:alert(1)", "", null]) assert.equal(nextOf(no), null, String(no));
});

await test(`the 180 days: in the last ${RENEW_DAYS} the dashboard and whoami say it, with the link, and calls go on; confirmed again: quiet; over: refused, and the dashboard asks`, async () => {
  run(`DELETE FROM mcp_grant`);
  run(`DELETE FROM ai_attestation`);
  await switchOn("c1", 300);
  const c = connect("u1");
  signedInAt(c.grant, 200);
  const tick = (days: number) => (run(`DELETE FROM ai_attestation`), recordAttestation(DB, { companyId: "c1", grantId: c.grant, userId: "u1", clientName: "Claude", text: attestText("Acme Care"), via: "consent" }, Date.now() - days * DAY));
  await tick(ATTEST_DAYS - RENEW_DAYS - 1);
  assert.ok(!(await page("/dashboard", "u1")).includes("/attest/c1"));
  assert.equal((await tool(c.token, "whoami", { company: "acme" })).data.aiConfirmation, undefined);
  await tick(ATTEST_DAYS - 5);
  assert.match(await page("/dashboard", "u1"), /Your AI confirmation for Acme Care ends on [^<]*<a href="\/attest\/c1">Confirm again<\/a>/);
  const renew = await page("/attest/c1", "u1");
  assert.ok(renew.includes("One that is confirmed keeps working until its date.") && !renew.includes("gets nothing of"));
  const who = await tool(c.token, "whoami", { company: "acme" });
  assert.equal(who.isError, false);
  assert.ok(who.data.aiConfirmation.includes(`${ORIGIN}/attest/c1`) && who.data.aiConfirmation.includes(new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10)), who.data.aiConfirmation);
  assert.equal((await tool(c.token, "listFiles", { company: "acme" })).data.aiConfirmation, undefined, "only whoami");
  assert.equal((await tool(c.token, "whoami", { company: "beta" })).data.aiConfirmation, undefined);
  await call(`${ORIGIN}/attest/c1`, form(await sessionCookie("u1"), `grant=${c.grant}`));
  assert.ok(!(await page("/dashboard", "u1")).includes("/attest/c1"));
  await tick(ATTEST_DAYS + 1);
  assert.ok(!(await works(c.token, "acme")));
  assert.match(await page("/dashboard", "u1"), /Confirm yours/);
});

await test("without the tick nothing of the company comes along at the start: not its own skills, in any list; with it they do", async () => {
  run(`DELETE FROM mcp_grant`);
  run(`DELETE FROM ai_attestation`);
  const c = connect("u1");
  // as: the name it is served by (skill-index.ts); without it a skill isn't listed at all
  const files = (as: string) => JSON.stringify([{ path: "SKILL.md", size: 10, digest: "sha256:" + "a".repeat(64), as }]);
  run(`INSERT INTO company_skill (company_id, name, description, files, updated_at) VALUES ('c1', 'care-rules', 'How Acme answers', ?, ?), ('c2', 'beta-plan', 'How Beta sells', ?, ?)`, files("acme-care-rules"), nowIso, files("beta-beta-plan"), nowIso);
  const rpc = async (method: string, params: Record<string, unknown> = {}) =>
    (await call(ORIGIN + "/mcp", { method: "POST", headers: { authorization: `Bearer ${c.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).text();
  const seen = async () => {
    const all = (await rpc("skills/list")) + (await rpc("resources/list"));
    return [/care-rules/.test(all), /beta-plan/.test(all)];
  };
  assert.deepEqual(await seen(), [false, true]);
  await recordAttestation(DB, { companyId: "c1", grantId: c.grant, userId: "u1", clientName: "Claude", text: attestText("Acme Care"), via: "link" });
  assert.deepEqual(await seen(), [true, true]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
