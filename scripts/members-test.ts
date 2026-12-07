// Checks for members, roles, invitations and ownership transfer
// (src/platform/members.ts, src/mcp/mcp-members.ts; multiplayer v1, step 1):
// node scripts/check.mjs members. The real worker (src/worker.ts) with D1 on
// Node's SQLite and a fake company DO that records what reaches it.
// Covered: the permission matrix (every tool has a role; unknown tools need
// the owner; stripeWrite and stripeRule by what they do); before migration
// 0072 (the owner as before, the team not on); invites (who may, the email,
// the limits, the seats); the invite page (Google sign-in, another account,
// another site's post, Join, twice); a member's own connection (the company
// in listCompanies and switchCompany, the role and their email to the DO,
// tools their role doesn't allow refused before the DO, owner-only account
// tools, the plan's offer replaced by "ask the owner", the log names them);
// roles; removal and leaving (social accounts that person connected go);
// the ownership transfer (blockers, the plan's slot, the page, the click:
// owner, roles, wallet, Stripe onboarding, the DO, the emails); both brands;
// a deleted company's team.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { MCP_TOOL_NAMES } from "../src/mcp/tools";
import { ACCOUNT_TOOL_NAMES } from "../src/mcp/mcp-account";
import { APP_TOOL_NAMES } from "../src/mcp/mcp-apps";
import { mcpToolListWithoutCompany, mcpNote } from "../src/mcp/mcp-tools";
import { INVITE_PATH, TRANSFER_PATH } from "../src/mcp/mcp-members";
import { MEMBERS_MAX, TOOL_ROLES, atLeast, forgetMembers, toolRole } from "../src/platform/members";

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
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT, trial_ends_at TEXT);
`);
for (const m of ["0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref", "0051_onboarding", "0044_routine_triggers", "0027_stripe_connect", "0065_domain_sales", "0055_wallet", "0070_company_identity", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
const USERS: [string, string, string][] = [
  ["u1", "owner@example.com", "Olive Owner"],
  ["u2", "bob@example.com", "Bob"],
  ["u3", "carol@example.com", "Carol"],
  ["u4", "dave@example.com", "Dave"]
];
for (const [id, email, name] of USERS) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, nowIso, nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u1', 'Beta', 'beta', 'describe', ?)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c3', 'u4', 'Dave Co', 'dave-co', 'describe', ?)`).run(nowIso);
// The owner's Company plan: two companies, Acme active
main.prepare(`INSERT INTO user_billing (user_id, subscription_status, subscribed_company_count) VALUES ('u1', 'active', 2)`).run();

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

/** A connection of this user's (a grant and an access token, as the OAuth
 *  flow makes them: mcp-test.ts checks that flow). */
function connect(userId: string, origin = ORIGIN): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  main.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`).run(grant, userId, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  main.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`).run(hash, grant, origin + "/mcp", Date.now() + 3600_000, Date.now());
  return { token, grant };
}

// ---------- A fake company DO: records what reaches it ----------

const doCalls: { company: string; name: string; args: any; caller: any }[] = [];
const notes: { company: string; text: string }[] = [];
const owners: { company: string; email: string }[] = [];
const walletFinals: string[] = [];
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (caller: any, name: string, args: any) => {
      if (!(await mcpToolListWithoutCompany()).some((t) => t.name === name)) return { unknownTool: true };
      doCalls.push({ company: id, name, args, caller });
      if (name === "deployApp" && args?.name === "worker") return { content: [{ type: "text", text: JSON.stringify({ error: "Apps with code (index.js) need the Company plan.", paywall: "server_code" }, null, 1) }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], isError: false };
    },
    mcpAccountNote: async (what: string, actor?: string) => void notes.push({ company: id, text: `MCP${actor ? ` of ${actor}` : ""} ${what}` }),
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    teamOwner: async (email: string) => void owners.push({ company: id, email }),
    appWalletFinal: async () => void walletFinals.push(id),
    fetch: async () => Response.json({ ok: true })
  })
};

const env: any = {
  DB,
  COMPANY_DO,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test"
};
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
async function call(input: string, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, { redirect: "manual", ...init });
  if (!req.headers.has("cf-connecting-ip")) req.headers.set("cf-connecting-ip", "203.0.113.9");
  const res = await worker.fetch(req, env, ctx);
  await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
  return res;
}
// Email goes to a fake Resend; nothing else leaves
const mails: { to: string; subject: string; text: string }[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text });
    return Response.json({ id: "em_" + mails.length });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const JSON_HEADERS = { "content-type": "application/json" };
let rpcId = 1;
async function rpc(token: string, method: string, params: unknown = {}, origin = ORIGIN): Promise<any> {
  const res = await call(origin + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...JSON_HEADERS, accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params })
  });
  return res.json();
}
const tool = async (token: string, name: string, args: Record<string, unknown> = {}, origin = ORIGIN) => {
  const r = await rpc(token, "tools/call", { name, arguments: args }, origin);
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, data: JSON.parse(r.result.content[0].text) };
};
const sameSite = (cookie: string) => ({ cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" });
const linkIn = (text: string, path: string) => (text.match(new RegExp(`https://[a-z.]+${path}op[a-z]{2}_[A-Za-z0-9_-]{43}`)) || [])[0];

const owner = connect("u1");
const bob = connect("u2");
const carol = connect("u3");
const dave = connect("u4");

// ---------- The matrix ----------

await test("every tool has a role; an unknown one needs the owner; live money needs the owner, test mode and revoking a rule don't", () => {
  for (const name of [...MCP_TOOL_NAMES, ...ACCOUNT_TOOL_NAMES, ...APP_TOOL_NAMES]) assert.ok(Object.prototype.hasOwnProperty.call(TOOL_ROLES, name), `${name} has a role in TOOL_ROLES`);
  assert.equal(toolRole("someNewTool"), "owner", "fail closed");
  assert.equal(toolRole("stripeWrite", { mode: "test" }), "member");
  assert.equal(toolRole("stripeWrite", { mode: "live" }), "owner");
  assert.equal(toolRole("stripeWrite", {}), "owner");
  assert.equal(toolRole("stripeRule", { action: "revoke" }), "admin");
  assert.equal(toolRole("stripeRule", { action: "allow" }), "owner");
  assert.equal(toolRole("setupPayments"), "owner");
  assert.equal(toolRole("updateCompany", { identity: { name: "x" } }), "owner", "the company details are the owner's");
  assert.equal(toolRole("updateCompany", { clearIdentity: true }), "owner");
  assert.equal(toolRole("updateCompany", { name: "x" }), "admin");
  for (const t of ["decideCard", "deleteSecret", "updateCompany", "setupDomain", "connectSocial"]) assert.equal(toolRole(t), "admin", t);
  for (const t of ["deployApp", "sendMail", "writeFile", "proposeCard", "whoami"]) assert.equal(toolRole(t), "member", t);
  assert.ok(atLeast("owner", "admin") && atLeast("admin", "member") && !atLeast("member", "admin") && !atLeast(null, "member"));
});

// ---------- Before migration 0072 ----------

await test("before migration 0072: the owner works as before; members says teams aren't on; nobody else gets in", async () => {
  const list = await tool(owner.token, "listCompanies");
  assert.deepEqual(list.data.companies.map((c: any) => [c.slug, c.active, c.paid, c.role]).sort(), [["acme", true, true, undefined], ["beta", false, false, undefined]]);
  const w = await tool(owner.token, "whoami", { company: "acme" });
  assert.equal(w.isError, false);
  assert.equal(doCalls.at(-1)!.caller.role, "owner");
  assert.equal(doCalls.at(-1)!.caller.actor, undefined, "the owner's calls name nobody");
  const m = await tool(owner.token, "members", { action: "list", company: "acme" });
  assert.equal(m.data.note, "Teams aren't switched on yet. Try again later.");
  assert.deepEqual(m.data.people.map((p: any) => [p.email, p.role]), [["owner@example.com", "owner"]]);
  const inv = await tool(owner.token, "members", { action: "invite", email: "bob@example.com", company: "acme" });
  assert.equal(inv.isError, true);
  assert.match(inv.data.error, /aren't switched on/);
  assert.equal((await tool(bob.token, "whoami", { company: "acme" })).isError, true, "bob isn't in Acme");
});

main.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));

// ---------- Invites ----------

let bobInvite = "";
await test("invite: the owner invites by email; we email the link; the answer has it too; the log says who", async () => {
  mails.length = 0;
  const r = await tool(owner.token, "members", { action: "invite", email: " Bob@Example.com ", company: "acme" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.invited, "bob@example.com");
  assert.equal(r.data.role, "member");
  assert.equal(r.data.emailed, true);
  assert.match(r.data.url, new RegExp(`^${ORIGIN}${INVITE_PATH}opiv_[A-Za-z0-9_-]{43}$`));
  bobInvite = r.data.url;
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "bob@example.com");
  assert.equal(mails[0].subject, "Olive Owner invited you to Acme");
  assert.ok(mails[0].text.includes(bobInvite), "the email has the link");
  assert.match(mails[0].text, /Sign in with Google as bob@example\.com\. The link works 7 days\./);
  assert.ok(notes.some((n) => n.company === "c1" && n.text === "owner@example.com invited bob@example.com as a member."));
  const row = q(`SELECT email, role, invited_by, token_hash FROM company_invite`)[0];
  assert.deepEqual([row.email, row.role, row.invited_by], ["bob@example.com", "member", "u1"]);
  assert.ok(!row.token_hash.includes(bobInvite.slice(-43)), "only a hash is stored");
});

await test("invite: a bad email, the owner, someone in already, a role that isn't one, a stranger's company: refused", async () => {
  assert.match((await tool(owner.token, "members", { action: "invite", email: "not an email", company: "acme" })).data.error, /email/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "owner@example.com", company: "acme" })).data.error, /already/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "x@example.com", role: "owner", company: "acme" })).data.error, /role/);
  assert.equal((await tool(owner.token, "members", { action: "invite", email: "x@example.com", company: "dave-co" })).isError, true);
  assert.equal((await tool(owner.token, "members", { action: "invite", email: "x@example.com", extra: 1, company: "acme" } as any)).isError, true);
});

await test("invite page: signed out goes to Google; another account is told; another site's post does nothing", async () => {
  const path = new URL(bobInvite).pathname;
  const out = await call(ORIGIN + path);
  assert.equal(out.status, 302);
  assert.match(out.headers.get("location") || "", /accounts\.google\.com/);
  const carolCookie = await sessionCookie("u3");
  const wrong = await call(ORIGIN + path, { headers: { cookie: carolCookie } });
  assert.equal(wrong.status, 403);
  assert.match(await wrong.text(), /This invite is for b\*\*\*@example\.com/);
  const bobCookie = await sessionCookie("u2");
  const cross = await call(ORIGIN + path, { method: "POST", headers: { cookie: bobCookie, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(cross.status, 403);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 0);
  assert.equal((await call(ORIGIN + INVITE_PATH + "opiv_" + "A".repeat(43), { headers: { cookie: bobCookie } })).status, 404, "a forged token");
});

await test("invite page: Join makes them a member, once; the log says so", async () => {
  const path = new URL(bobInvite).pathname;
  const cookie = await sessionCookie("u2");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Join Acme\?/);
  assert.match(html, /owner@example\.com invited you, bob@example\.com, as a member\./);
  assert.match(html, /<form method="post" action="\/invite\/opiv_/);
  const join = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.equal(join.status, 200);
  assert.match(await join.text(), /You&#39;re in Acme|You're in Acme/);
  assert.deepEqual(q(`SELECT company_id, user_id, role, invited_by FROM company_member`), [{ company_id: "c1", user_id: "u2", role: "member", invited_by: "u1" }]);
  assert.ok(notes.some((n) => n.text === "bob@example.com joined as a member (invited by owner@example.com)."));
  const again = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.equal(again.status, 200, "used: they're in already");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 1);
});

// ---------- A member's own connection ----------

await test("a member's agent: Acme in listCompanies (with the role, on the owner's plan) and switchCompany; their own default stays theirs", async () => {
  const list = await tool(bob.token, "listCompanies");
  assert.deepEqual(list.data.companies.map((c: any) => [c.slug, c.role, c.paid, c.active]), [["acme", "member", true, true]]);
  const sw = await tool(bob.token, "switchCompany", { company: "acme" });
  assert.equal(sw.data.role, "member");
  assert.match(sw.data.roleNote, /^A member: the work/);
  const init = await rpc(bob.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } });
  assert.match(init.result.instructions, /The founder works on "Acme" as a member\./);
  assert.match(init.result.instructions, /members: the company's team/);
});

await test("a member's calls: the DO gets the role, the owner and their email; work goes through", async () => {
  doCalls.length = 0;
  for (const [name, args] of [["whoami", {}], ["deployApp", { name: "site" }], ["sendMail", { to: "a@b.example", subject: "s", text: "t" }], ["stripeWrite", { mode: "test", method: "POST", path: "/v1/products" }]] as [string, any][]) {
    const r = await tool(bob.token, name, { ...args, company: "acme" });
    assert.equal(r.isError, false, `${name}: ${JSON.stringify(r.data)}`);
  }
  assert.deepEqual(doCalls.map((c) => c.name), ["whoami", "deployApp", "sendMail", "stripeWrite"]);
  for (const c of doCalls) assert.deepEqual([c.company, c.caller.role, c.caller.ownerId, c.caller.actor, c.caller.userId], ["c1", "member", "u1", "bob@example.com", "u2"]);
  // The call log: its grant is bob's (a grant is one person's)
  const logged = q(`SELECT grant_id, tool FROM mcp_call WHERE company_id = 'c1' AND tool = 'sendMail'`);
  assert.deepEqual(logged.map((r) => r.grant_id), [bob.grant]);
});

await test("a member's calls their role doesn't allow are refused before the DO: settings, deciding cards, live money, payments set-up", async () => {
  doCalls.length = 0;
  for (const [name, args, need] of [
    ["deleteSecret", { name: "X" }, "an admin"],
    ["updateCompany", { name: "Evil" }, "an admin"],
    ["decideCard", { id: "x", decision: "approve" }, "an admin"],
    ["setupDomain", { domain: "x.com" }, "an admin"],
    ["stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds" }, "the owner"],
    ["stripeRule", { kind: "k", action: "allow" }, "the owner"],
    ["setupPayments", {}, "the owner"]
  ] as [string, any, string][]) {
    const r = await tool(bob.token, name, { ...args, company: "acme" });
    assert.equal(r.isError, true, name);
    assert.equal(r.data.error, `${name} needs ${need} of "Acme": you work as a member. Ask ${need === "the owner" ? "the owner" : "an admin or the owner"} to do it.`);
  }
  assert.equal(doCalls.length, 0, "nothing reached the DO");
});

await test("a member: the owner's account tools refuse Acme (plan, deleting, wallet); members' writes are for admins", async () => {
  assert.match((await tool(bob.token, "activateCompany", { company: "acme" })).data.error, /^Only the owner of "Acme" can make it active/);
  assert.match((await tool(bob.token, "deleteCompany", { company: "acme" })).data.error, /^Only the owner of "Acme" can delete it/);
  assert.equal((await tool(bob.token, "setWalletCap", { company: "acme", usd: 10 })).isError, true);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mcp_delete_link`)[0].n, 0);
  assert.match((await tool(bob.token, "members", { action: "invite", email: "eve@example.com", company: "acme" })).data.error, /Only an admin or the owner can invite/);
  const list = await tool(bob.token, "members", { action: "list", company: "acme" });
  assert.equal(list.data.you, "member");
  assert.deepEqual(list.data.people.map((p: any) => [p.email, p.role]), [["owner@example.com", "owner"], ["bob@example.com", "member"]]);
  assert.equal(list.data.seats.price, "free");
});

await test("a member hitting the plan's paywall is told to ask the owner, with no trial or checkout for themselves", async () => {
  const r = await tool(bob.token, "deployApp", { name: "worker", company: "acme" });
  assert.equal(r.isError, true);
  assert.match(r.data.paywall.askOwner, /the company's owner holds/);
  assert.equal(r.data.paywall.trial, undefined);
  assert.equal(r.data.paywall.subscribe, undefined);
  assert.equal(q(`SELECT COUNT(*) AS n FROM daily_cap WHERE kind LIKE 'billing%'`)[0].n, 0);
});

await test("the log names who acted when it isn't the owner (mcpNote)", () => {
  const rows: string[] = [];
  const sql = { exec: (query: string, ...args: any[]) => (query.startsWith("INSERT") ? rows.push(String(args[1])) : [], [] as any[]) };
  mcpNote({ sql, mcp: { actor: "bob@example.com" } } as any, "deployed `site` to preview");
  mcpNote({ sql } as any, "deployed `site` to preview");
  assert.deepEqual(rows, ["(Note: An outside agent (MCP) of bob@example.com deployed `site` to preview.)", "(Note: An outside agent (MCP) deployed `site` to preview.)"]);
});

// ---------- Roles ----------

await test("role: only the owner; an admin then manages settings and invites members (not admins)", async () => {
  assert.match((await tool(bob.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" })).data.error, /Only the owner changes roles/);
  const up = await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" });
  assert.deepEqual(up.data, { email: "bob@example.com", role: "admin" });
  doCalls.length = 0;
  assert.equal((await tool(bob.token, "deleteSecret", { name: "X", company: "acme" })).isError, false);
  assert.equal(doCalls[0].caller.role, "admin");
  assert.match((await tool(bob.token, "stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds", company: "acme" })).data.error, /needs the owner/);
  assert.match((await tool(bob.token, "members", { action: "invite", email: "eve@example.com", role: "admin", company: "acme" })).data.error, /Only the owner invites admins/);
  const inv = await tool(bob.token, "members", { action: "invite", email: "carol@example.com", company: "acme" });
  assert.equal(inv.isError, false);
  assert.ok(notes.some((n) => n.text === "bob@example.com invited carol@example.com as a member."));
  // The owner's own role can't change
  assert.match((await tool(owner.token, "members", { action: "role", email: "owner@example.com", role: "member", company: "acme" })).data.error, /That's the owner/);
});

await test("an invite stops when its inviter is no longer an admin; revoke withdraws one", async () => {
  const url = linkIn(mails.at(-1)!.text, INVITE_PATH)!;
  assert.ok(url);
  await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "member", company: "acme" });
  const cookie = await sessionCookie("u3");
  const page = await call(new URL(url).pathname.replace(/^/, ORIGIN), { headers: { cookie } });
  assert.equal(page.status, 410);
  assert.match(await page.text(), /no longer manages this company/);
  await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" });
  const rv = await tool(bob.token, "members", { action: "revoke", email: "carol@example.com", company: "acme" });
  assert.equal(rv.isError, false);
  const gone = await call(ORIGIN + new URL(url).pathname, { headers: { cookie } });
  assert.equal(gone.status, 410);
  assert.match(await gone.text(), /Invite withdrawn/);
  assert.match((await tool(bob.token, "members", { action: "revoke", email: "carol@example.com", company: "acme" })).data.error, /No open invite/);
});

await test(`seats: ${MEMBERS_MAX} people besides the owner, open invites counted; the limit holds`, async () => {
  for (let i = 0; i < MEMBERS_MAX - 1; i++) {
    const r = await tool(owner.token, "members", { action: "invite", email: `p${i}@example.com`, company: "acme" });
    assert.equal(r.isError, false, `${i}: ${JSON.stringify(r.data)}`);
  }
  const full = await tool(owner.token, "members", { action: "invite", email: "one-more@example.com", company: "acme" });
  assert.match(full.data.error, new RegExp(`has ${MEMBERS_MAX} people besides the owner`));
  const list = await tool(owner.token, "members", { action: "list", company: "acme" });
  assert.deepEqual(list.data.seats, { used: MEMBERS_MAX, max: MEMBERS_MAX, price: "free" });
  for (let i = 0; i < MEMBERS_MAX - 1; i++) await tool(owner.token, "members", { action: "revoke", email: `p${i}@example.com`, company: "acme" });
});

// ---------- Removing and leaving ----------

await test("remove: an admin can't remove an admin or the owner; the owner can't leave; leaving works for anyone else", async () => {
  // Carol joins as a member
  const inv = await tool(owner.token, "members", { action: "invite", email: "carol@example.com", company: "acme" });
  const cookie = await sessionCookie("u3");
  assert.equal((await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(cookie) })).status, 200);
  assert.match((await tool(carol.token, "members", { action: "remove", email: "bob@example.com", company: "acme" })).data.error, /Only an admin or the owner can remove/);
  assert.match((await tool(bob.token, "members", { action: "remove", email: "owner@example.com", company: "acme" })).data.error, /can't be removed/);
  assert.match((await tool(owner.token, "members", { action: "remove", email: "owner@example.com", company: "acme" })).data.error, /The owner can't leave/);
  const leave = await tool(carol.token, "members", { action: "remove", email: "carol@example.com", company: "acme" });
  assert.equal(leave.isError, false);
  assert.match(leave.data.note, /You left "Acme"/);
  assert.equal((await tool(carol.token, "whoami", { company: "acme" })).isError, true, "no longer reaches it");
  assert.ok(notes.some((n) => n.text === "carol@example.com left the company."));
});

await test("remove: their agent stops at once; the social accounts they connected go, others' stay", async () => {
  // Dave joins; he connected a LinkedIn profile (his connection), the owner an X account
  const inv = await tool(owner.token, "members", { action: "invite", email: "dave@example.com", company: "acme" });
  assert.equal((await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(await sessionCookie("u4")) })).status, 200);
  const ins = `INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, connected_at, updated_at, grant_id, owner_kind) VALUES ('c1', ?, ?, 'h', 'n', 'x', ?, ?, ?, 'founder')`;
  main.prepare(ins).run("bluesky", "did:dave", nowIso, nowIso, dave.grant);
  main.prepare(ins).run("bluesky", "did:owner", nowIso, nowIso, owner.grant);
  assert.equal((await tool(dave.token, "whoami", { company: "acme" })).isError, false);
  const r = await tool(owner.token, "members", { action: "remove", email: "dave@example.com", company: "acme" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.socialDisconnected, 1);
  assert.deepEqual(q(`SELECT account_id FROM social_account WHERE company_id = 'c1'`).map((x) => x.account_id), ["did:owner"]);
  assert.equal((await tool(dave.token, "whoami", { company: "acme" })).isError, true);
  // His own company is still his
  assert.equal((await tool(dave.token, "whoami", { company: "dave-co" })).isError, false);
});

// ---------- Ownership transfer ----------

let transferUrl = "";
await test("transfer: only the owner, only to someone in the team; live payments or a domain bought here stop it", async () => {
  assert.match((await tool(bob.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" })).data.error, /Only the owner hands/);
  assert.match((await tool(owner.token, "members", { action: "transfer", email: "stranger@example.com", company: "acme" })).data.error, /invite them first/);
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_live', 1, ?, ?)`).run(nowIso, nowIso);
  const live = await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" });
  assert.equal(live.isError, true);
  assert.match(live.data.blockers[0], /Live payments are set up in the owner's name/);
  main.prepare(`DELETE FROM stripe_account`).run();
  main.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_1', 'acme.com', 'c1', 'u1', 1, 'registered', 1000, 1000, 1500, '{}', ?, ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  assert.match((await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" })).data.blockers[0], /acme\.com was bought here/);
  main.prepare(`UPDATE domain_registration SET state = 'transferred_out'`).run();
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer`)[0].n, 0);
});

await test("transfer: proposed; the new owner gets the link by email; the answer says what moves", async () => {
  mails.length = 0;
  // An onboarding the owner never finished, and a wallet cap of theirs
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_unfinished', 0, ?, ?), ('c1', 'test', 'acct_test', 1, ?, ?)`).run(nowIso, nowIso, nowIso, nowIso);
  main.prepare(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'u1', 5000, ?)`).run(nowIso);
  main.prepare(`INSERT INTO company_identity (company_id, name, email, updated_at) VALUES ('c1', 'Olive Owner', 'owner@example.com', ?)`).run(nowIso);
  const r = await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.match(r.data.url, new RegExp(`^${ORIGIN}${TRANSFER_PATH}opxf_`));
  transferUrl = r.data.url;
  assert.match(r.data.moves.plan, /needs a free slot on their own plan first/);
  assert.match(r.data.moves.you, /You stay in the team as an admin/);
  assert.equal(mails[0].to, "bob@example.com");
  assert.equal(mails[0].subject, "Take over Acme?");
  assert.ok(mails[0].text.includes(transferUrl));
  const list = await tool(owner.token, "members", { action: "list", company: "acme" });
  assert.equal(list.data.transfer.to, "bob@example.com");
});

await test("transfer page: only the proposed person; a paid company waits for a free slot of theirs (no button, nothing moves)", async () => {
  const path = new URL(transferUrl).pathname;
  assert.equal((await call(ORIGIN + path)).status, 302, "signed out: Google");
  assert.equal((await call(ORIGIN + path, { headers: { cookie: await sessionCookie("u3") } })).status, 404, "someone else");
  const cookie = await sessionCookie("u2");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  const html = await page.text();
  assert.match(html, /on owner@example\.com&#39;s Company plan|on owner@example\.com's Company plan/);
  assert.match(html, /Subscribe at https:\/\/openpolsia\.com\/billing/);
  assert.doesNotMatch(html, /<form/);
  const post = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.doesNotMatch(await post.text(), /is yours/);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c1'`)[0].user_id, "u1", "nothing moved");
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } })).status, 403);
});

await test("transfer: with a free slot, the click moves it: owner, plan slot, roles, wallet, Stripe onboarding, the DO, the emails", async () => {
  main.prepare(`INSERT INTO user_billing (user_id, subscription_status, subscribed_company_count) VALUES ('u2', 'active', 1)`).run();
  const path = new URL(transferUrl).pathname;
  const cookie = await sessionCookie("u2");
  const page = await (await call(ORIGIN + path, { headers: { cookie } })).text();
  assert.match(page, /Take over Acme\?/);
  assert.match(page, /It takes a slot of your Company plan; theirs frees\./);
  assert.match(page, /<button type="submit" class="primary">Take over Acme<\/button>/);
  mails.length = 0;
  walletFinals.length = 0;
  const done = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Acme is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c1'`)[0], { user_id: "u2", active: 1 });
  assert.deepEqual(q(`SELECT user_id, role FROM company_member WHERE company_id = 'c1' ORDER BY user_id`), [{ user_id: "u1", role: "admin" }]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer`)[0].n, 0);
  assert.deepEqual(owners, [{ company: "c1", email: "bob@example.com" }]);
  assert.deepEqual(walletFinals, ["c1"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM wallet_company WHERE company_id = 'c1'`)[0].n, 0, "the old owner's cap is gone");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c1'`)[0].n, 0, "the old owner's details are gone");
  assert.deepEqual(q(`SELECT mode, account_id FROM stripe_account WHERE company_id = 'c1'`), [{ mode: "test", account_id: "acct_test" }], "the unfinished live onboarding went; test mode stays");
  assert.equal(mails[0].to, "owner@example.com");
  assert.equal(mails[0].subject, "Acme is bob@example.com's now");
  assert.ok(notes.some((n) => n.text === "owner@example.com handed the company over to bob@example.com; they are an admin now."));
  // Used: the link is gone
  assert.equal((await call(ORIGIN + path, { headers: { cookie } })).status, 404);
});

await test("after the transfer: the new owner has the owner's rights, the old one an admin's", async () => {
  doCalls.length = 0;
  const live = await tool(bob.token, "stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds", company: "acme" });
  assert.equal(live.isError, false, "reaches the DO (which asks for the confirm link)");
  assert.equal(doCalls[0].caller.role, "owner");
  assert.equal(doCalls[0].caller.actor, undefined);
  const old = await tool(owner.token, "listCompanies");
  assert.deepEqual(old.data.companies.map((c: any) => [c.slug, c.role ?? "owner"]).sort(), [["acme", "admin"], ["beta", "owner"]]);
  assert.match((await tool(owner.token, "stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds", company: "acme" })).data.error, /needs the owner/);
  assert.match((await tool(owner.token, "deleteCompany", { company: "acme" })).data.error, /Only the owner/);
  assert.equal((await tool(owner.token, "deleteSecret", { name: "X", company: "acme" })).isError, false, "an admin's");
});

await test("transfer of an unpaid company moves at once; cancelTransfer withdraws one; an expired link is refused", async () => {
  // Beta (inactive on u1's plan) to Carol, a member of it
  const inv = await tool(owner.token, "members", { action: "invite", email: "carol@example.com", company: "beta" });
  const cc = await sessionCookie("u3");
  await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(cc) });
  const t1 = await tool(owner.token, "members", { action: "transfer", email: "carol@example.com", company: "beta" });
  assert.match(t1.data.moves.plan, /takes the new owner's plan \(free plan: its limits\)/);
  const c = await tool(owner.token, "members", { action: "cancelTransfer", company: "beta" });
  assert.equal(c.isError, false);
  assert.equal((await call(ORIGIN + new URL(t1.data.url).pathname, { headers: { cookie: cc } })).status, 404, "withdrawn");
  const t2 = await tool(owner.token, "members", { action: "transfer", email: "carol@example.com", company: "beta" });
  main.prepare(`UPDATE company_transfer SET expires_at = ?`).run(Date.now() - 1);
  assert.equal((await call(ORIGIN + new URL(t2.data.url).pathname, { headers: { cookie: cc } })).status, 410);
  main.prepare(`UPDATE company_transfer SET expires_at = ?`).run(Date.now() + 3600_000);
  const done = await call(ORIGIN + new URL(t2.data.url).pathname, { method: "POST", headers: sameSite(cc) });
  assert.match(await done.text(), /Beta is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c2'`)[0], { user_id: "u3", active: null });
});

// ---------- Both brands, deletion ----------

await test("both brands: the members tool is the same on firmkit.cc; its invite links are on the brand's site", async () => {
  const fk = connect("u2", FIRMKIT);
  const a = (await rpc(fk.token, "tools/list", {}, FIRMKIT)).result.tools.find((t: any) => t.name === "members");
  const b = (await rpc(bob.token, "tools/list")).result.tools.find((t: any) => t.name === "members");
  assert.deepEqual(a.inputSchema, b.inputSchema);
  assert.equal(a.annotations.destructiveHint, true);
  const r = await tool(fk.token, "members", { action: "invite", email: "frank@example.com", company: "acme" }, FIRMKIT);
  assert.match(r.data.url, /^https:\/\/firmkit\.cc\/invite\/opiv_/);
});

await test("a deleted company's team, invites and transfer go", async () => {
  assert.ok(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c1'`)[0].n > 0);
  await forgetMembers(DB, "c1");
  for (const t of ["company_member", "company_invite", "company_transfer"]) assert.equal(q(`SELECT COUNT(*) AS n FROM ${t} WHERE company_id = 'c1'`)[0].n, 0, t);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
