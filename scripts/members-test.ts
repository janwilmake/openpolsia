// Checks for members, roles, invitations and ownership transfer
// (src/platform/members.ts, src/mcp/mcp-members.ts; multiplayer v1, step 1):
// node scripts/check.mjs members. The real worker (src/worker.ts) with D1 on
// Node's SQLite and a fake company DO that records what reaches it.
// Covered: the permission matrix (every tool has a role; unknown tools need
// the owner; stripeWrite and stripeRule by what they do); before migration
// 0072 (the owner as before, the team not on); invites (who may, the email,
// the limits, the seats); the invite page (Google sign-in, a sign-in link emailed to the invited address: hashed, 15 minutes, once, a button before it signs in, the same account as Google later; another account,
// another site's post, Join, twice); a member's own connection (the company
// in listCompanies and switchCompany, the role and their email to the DO,
// tools their role doesn't allow refused before the DO, owner-only account
// tools, the plan's offer replaced by "ask the owner", the log names them);
// roles; removal and leaving (social accounts that person connected go);
// the ownership transfer (blockers, the plan's slot, the page, the click:
// owner, roles, wallet, Stripe onboarding, the DO, the emails); in the
// client's name (migration 0073: live payments and domains go along only to
// the client's verified email, the maker's card is cleared, both emailed);
// both brands; a deleted company's team; the dashboard's bin (the owner
// only: a menu that asks their AI). Step 2 (migration 0085): the
// company's activity (each change through MCP, also refused ones, never
// reads; uploads, links, pages) and who sees it (the members tool's
// "activity"); who proposed and who decided a card. Step 3: who approves
// which card (cardApprover: money and the live Stripe account the owner,
// the rest an admin; members propose), a colleague's own email
// (memberSender: internal, no reply needed, no routine).
import { pruneRetention } from "../src/platform/retention-list";
import { accountNav } from "../src/platform/pages/account-nav";
import { APPROVAL_CSS } from "../src/platform/pages/approval-look";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, generateKeyPairSync, sign as signData } from "node:crypto";
import { PASSKEY_HOLD_MS, PASSKEY_WAIT_MS, PASSKEY_REMOVE_MS, STEPUP_COOKIE, STEPUP_MS, hasStepup } from "../src/platform/stepup";
import { stepupFor } from "./stepup-fake";
import { CONFIRM_TTL_MS, indexCard, pendingCount, seenOf } from "../src/platform/confirmations";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/worker";
import { MCP_TOOL_NAMES } from "../src/mcp/tools";
import { ACCOUNT_TOOL_NAMES } from "../src/mcp/mcp-account";
import { APP_TOOL_NAMES } from "../src/mcp/mcp-apps";
import { mcpNote } from "../src/mcp/mcp-note";
import { mcpToolListWithoutCompany } from "../src/mcp/mcp-tools";
import { INVITE_PATH, MEMBERS_SEATS_TEXT, MEMBERS_TOOL, TRANSFER_PATH, afterTransfer, confirmedTeamAction } from "../src/mcp/mcp-members";
import { accountTools } from "../src/mcp/mcp-account";
import { forgetPaidAccounts } from "../src/platform/paid-limits";
import { DEFAULT_BRAND } from "../src/platform/brand";
import { inviteMail, posesAsUs } from "../src/platform/invite-why";
import { teamView } from "../src/platform/team-page";
import { acceptInvite } from "../src/platform/invite-accept";
import { MEMBERS_MAX, MEMBERS_MAX_PAID, atLeast, forgetMembers, insertInvite, insertTransfer, liveCodeApp } from "../src/platform/members";
import { completeOwnerInvite, completeTransfer, transferBlockers } from "../src/platform/handover";
import { TOOL_ROLES, toolRole } from "../src/platform/tool-roles";
import { STRIPE_OWNER_ACTIONS } from "../src/capabilities/payments/stripe-tools";
import { ADS_CAMPAIGN_ACTION } from "../src/capabilities/ads/ads-const";
import { POST_RULE_ACTION } from "../src/capabilities/social/post-rule";
import { receiveSecret, uploadSecretLinkTool } from "../src/mcp/mcp-secret";
import { appTools } from "../src/capabilities/hosting/apps-tools";
import { makerCalls, trustedAt, verdict, versionCall } from "../src/capabilities/hosting/app-trust";
import { CARD_TABLE_SQL, asPlatform, createCard, formatCard, markDecidedBy, withProposer } from "../src/platform/cards";
import { OWNER_CARD_ACTIONS, cardApprover, cardView } from "../src/mcp/mcp-apps";
import { handleInboundMail, memberSender } from "../src/capabilities/email/inbound-mail";
import { AUDIT_DAYS, recordAudit } from "../src/platform/audit";
import { setPaid } from "./paid-fixture";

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
for (const m of ["0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref", "0051_onboarding", "0044_routine_triggers", "0027_stripe_connect", "0065_domain_sales", "0055_wallet", "0070_company_identity", "0029_stripe_app_rules", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team", "0081_ads", "0105_session_sign_in", "0133_confirm_in_chat", "0161_confirmations", "0087_notices"]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const nowIso = new Date().toISOString();
const USERS: [string, string, string][] = [
  ["u1", "owner@example.com", "Olive Owner"],
  ["u2", "bob@example.com", "Bob"],
  ["u3", "carol@example.com", "Carol"],
  ["u4", "dave@example.com", "Dave"],
  ["u5", "unverified@example.com", "Uma"],
  ["u6", "gina@example.com", "Gina"]
];
// Uma's sign-in didn't verify her address
for (const [id, email, name] of USERS) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`).run(id, name, email, id === "u5" ? 0 : 1, nowIso, nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c1', 'u1', 'Acme', 'acme', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u1', 'Beta', 'beta', 'describe', ?)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c3', 'u4', 'Dave Co', 'dave-co', 'describe', ?)`).run(nowIso);
// The owner passes the card gate
setPaid(main, "u1");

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
const needCard: Record<string, { app: string; pages: boolean }[]> = {};
const cards: Record<string, any[]> = {};
const decided: { company: string; cardId: string; op: string; input: any; by?: string }[] = [];
const closedCards: { company: string; actions: string[] }[] = [];
const linksOff: { company: string; previews: boolean }[] = [];
const card = (id: string, action: string) => ({ id, kind: "decision", title: "Live: " + action, body: "", payload: { _action: action }, status: "pending", origin: "operator", created_at: nowIso, decided_at: null, result: null });
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    mcpTools: async () => mcpToolListWithoutCompany(),
    mcpCall: async (caller: any, name: string, args: any) => {
      if (!(await mcpToolListWithoutCompany()).some((t) => t.name === name)) return { unknownTool: true };
      doCalls.push({ company: id, name, args, caller });
      if (name === "deployApp" && args?.app === "worker") return { content: [{ type: "text", text: JSON.stringify({ error: "Apps with code (index.js) need a saved card with a monthly top-up or auto-recharge.", paywall: "server_code" }, null, 1) }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: name }) }], isError: false };
    },
    mcpAccountNote: async (what: string, actor?: string) => void notes.push({ company: id, text: `MCP${actor ? ` of ${actor}` : ""} ${what}` }),
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    teamOwner: async (email: string) => void owners.push({ company: id, email }),
    appWalletFinal: async () => void walletFinals.push(id),
    appsNeedCard: async () => needCard[id] ?? [],
    trashOn: async () => {},
    trashOff: async () => {},
    // Cards (decideCard): what cards[id] holds; deciding records it
    mcpAppData: async (_c: any, what: string) => (what === "cards" ? { cards: (cards[id] || []).filter((c) => c.status === "pending") } : {}),
    mcpFounderCard: async (_c: any, cardId: string, op: string, input: any, by?: string) => {
      decided.push({ company: id, cardId, op, input, by });
      const c = (cards[id] || []).find((x) => x.id === cardId)!;
      c.status = input.action === "reject" ? "rejected" : "approved";
      return { status: 200, body: { card: { ...c } } };
    },
    teamCloseCards: async (actions: string[]) => (closedCards.push({ company: id, actions }), 0),
    // Repo links and preview addresses (team-shrank.ts teamLinksOff)
    teamLinksOff: async (previews: boolean) => (linksOff.push({ company: id, previews }), { repoLinks: 2, previews: previews ? 1 : 0 }),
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
  RESEND_API_KEY: "re_test",
  STRIPE_CONNECT_LIVE_KEY: "sk_live_platform"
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
const mails: { to: string; subject: string; text: string; html?: string; from: string; replyTo?: string }[] = [];
const stripeCalls: string[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text, ...(b.html ? { html: b.html } : {}), from: b.from, ...(b.reply_to ? { replyTo: b.reply_to } : {}) });
    return Response.json({ id: "em_" + mails.length });
  }
  // Stripe: only retiring an account nobody finished (an unfinished live account a transfer drops)
  if (url.startsWith("https://api.stripe.com/v1/accounts/")) {
    stripeCalls.push(`${init?.method || "GET"} ${new URL(url).pathname}`);
    return Response.json({ id: url.split("/").pop(), object: "account", details_submitted: false, charges_enabled: false, deleted: init?.method === "DELETE" });
  }
  // Google's token endpoint, for a Google sign-in's callback (googleIdToken: the id token it returns)
  if (url === "https://oauth2.googleapis.com/token" && googleIdToken) {
    return Response.json({ access_token: "ya29.test", id_token: googleIdToken, token_type: "Bearer", expires_in: 3600, scope: "openid email profile" });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;
let googleIdToken = "";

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
  // An invite asks why first (its own tests below leave it out: why: undefined)
  if (name === "members" && args.action === "invite" && args.role !== "owner" && !("why" in args)) args = { ...args, why: "" };
  const r = await rpc(token, "tools/call", { name, arguments: args }, origin);
  assert.ok(r.result, JSON.stringify(r));
  // The app tools (decideCard) answer in words, the rest in JSON
  const text = r.result.content[0].text;
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { text };
  }
  // A handover, an admin invite, a transfer, a member made admin: they wait
  // for the owner's confirm on /approvals (confirmations.ts; its own tests:
  // confirmations-test.ts). Here the owner confirms at once (confirmedTeamAction,
  // what the page runs), and the answer is what that call gave: confirmNext
  // false keeps the waiting answer.
  if (name === "members" && !r.result.isError && data.waiting === true && data.confirmationId) {
    assert.equal(data.url, undefined, "the AI never gets the invite or transfer link");
    assert.match(data.confirmUrl, /\/approvals\/cf_[A-Za-z0-9_-]{16}$/);
    const go = confirmNext !== false;
    confirmNext = undefined;
    if (!go) return { isError: false, data };
    const row = main.prepare(`SELECT * FROM confirmation WHERE id = ?`).get(data.confirmationId) as any;
    main.prepare(`UPDATE confirmation SET status = 'approved', decided_at = ? WHERE id = ?`).run(Date.now(), row.id);
    const out = await confirmedTeamAction(env, (p) => void pending.push(p), row);
    await Promise.all(pending.splice(0).map((p) => Promise.resolve(p).catch(() => {})));
    return { isError: !out.ok, data: { ...(data.company ? { company: data.company } : {}), ...(out.data ?? { error: out.text }) } };
  }
  return { isError: !!r.result.isError, data };
};
/** The next members call's handover or admin waits (false), or is confirmed at once (the default) */
let confirmNext: boolean | undefined;
const sameSite = (cookie: string) => ({ cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" });
/** Take over on a handover's page: the form under the line about the terms, the box ticked or not */
const takeOver = (path: string, cookie: string, stays = true) => call(ORIGIN + path, { method: "POST", headers: sameSite(cookie), body: `agreed=1${stays ? "&stays=1" : ""}` });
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
  // Asking for the posting rule is the owner's; stopping it an admin's too
  assert.equal(toolRole("postRule", { action: "allow" }), "owner");
  assert.equal(toolRole("postRule", { action: "revoke" }), "admin");
  assert.equal(toolRole("postRule", {}), "owner");
  assert.equal(toolRole("setupPayments"), "owner");
  assert.equal(toolRole("updateCompany", { identity: { name: "x" } }), "owner", "the company details are the owner's");
  assert.equal(toolRole("updateCompany", { clearIdentity: true }), "owner");
  assert.equal(toolRole("updateCompany", { name: "x" }), "admin");
  for (const t of ["decideCard", "deleteSecret", "updateCompany", "setupDomain", "connectSocial"]) assert.equal(toolRole(t), "admin", t);
  for (const t of ["deployApp", "sendMail", "writeFile", "editFile", "proposeCard", "whoami"]) assert.equal(toolRole(t), "member", t);
  assert.ok(atLeast("owner", "admin") && atLeast("admin", "member") && !atLeast("member", "admin") && !atLeast(null, "member"));
});

await test("going live is an admin's: promoteApp, rollbackApp, deployApp goLive, production scripts and imports; previews, preview scripts and production crons stay a member's", () => {
  for (const [name, args, need] of [
    ["promoteApp", { app: "site" }, "admin"],
    ["rollbackApp", { app: "site" }, "admin"],
    ["deployApp", { app: "site", goLive: true }, "admin"],
    ["deployApp", { app: "site", goLive: "yes" }, "admin"],
    ["deployApp", { app: "site" }, "member"],
    ["deployApp", { app: "site", goLive: false }, "member"],
    ["runAppScript", { app: "site", script: "s.sql", env: "production" }, "admin"],
    ["runAppScript", { app: "site", script: "s.sql" }, "admin"],
    ["runAppScript", { app: "site", script: "s.sql", env: "preview" }, "member"],
    ["importAppData", { app: "site", env: "production", binding: "KV" }, "admin"],
    ["importAppData", { app: "site", env: "preview", binding: "KV" }, "member"],
    ["importAppData", { app: "site", status: true }, "member"],
    ["runAppCron", { app: "site", name: "n", env: "production" }, "member"],
    ["setAppEnabled", { app: "site", enabled: true }, "admin"]
  ] as [string, any, string][]) assert.equal(toolRole(name, args), need, `${name} ${JSON.stringify(args)}`);
});

// ---------- Before migration 0072 ----------

await test("before migration 0072: the owner works as before; members says teams aren't on; nobody else gets in", async () => {
  const list = await tool(owner.token, "listCompanies");
  assert.deepEqual(list.data.companies.map((c: any) => [c.slug, c.active, c.role]).sort(), [["acme", true, undefined], ["beta", true, undefined]]);
  const w = await tool(owner.token, "whoami", { company: "acme" });
  assert.equal(w.isError, false);
  assert.equal(doCalls.at(-1)!.caller.role, "owner");
  assert.equal(doCalls.at(-1)!.caller.actor, undefined, "the owner's calls name nobody");
  const m = await tool(owner.token, "members", { action: "list", company: "acme" });
  assert.deepEqual((await tool(owner.token, "members", { company: "acme" })).data, m.data, "no action: list");
  assert.equal(m.data.note, "Teams aren't switched on yet. Try again later.");
  assert.deepEqual(m.data.people.map((p: any) => [p.email, p.role]), [["owner@example.com", "owner"]]);
  const inv = await tool(owner.token, "members", { action: "invite", email: "bob@example.com", company: "acme" });
  assert.equal(inv.isError, true);
  assert.match(inv.data.error, /aren't switched on/);
  assert.equal((await tool(bob.token, "whoami", { company: "acme" })).isError, true, "bob isn't in Acme");
});

main.exec(readFileSync(join(ROOT, "migrations/0072_members.sql"), "utf8"));
// Domains on their way in (handover.ts waits for them): the table only
main.exec(readFileSync(join(ROOT, "migrations/0185_domain_transfer_in.sql"), "utf8").split(/^ALTER TABLE/m)[0]);
for (const m of ["0118_start_flow", "0119_start_flow_company", "0106_company_app", "0121_invite_why"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
main.exec(`ALTER TABLE company_app ADD COLUMN live INTEGER NOT NULL DEFAULT 1`);

await test("before migration 0085: activity says it isn't recorded yet; calls work as before", async () => {
  const a = await tool(owner.token, "members", { action: "activity", company: "acme" });
  assert.equal(a.isError, false, JSON.stringify(a.data));
  assert.deepEqual(a.data.activity, []);
  assert.match(a.data.note, /isn't recorded yet/);
  assert.equal((await tool(owner.token, "deployApp", { app: "site", company: "acme" })).isError, false);
});

main.exec(readFileSync(join(ROOT, "migrations/0085_company_audit.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0215_audit_signed_in.sql"), "utf8"));
// Confirm links and the posting rule (stripe-approval-link.ts, post-rule.ts)
main.exec(readFileSync(join(ROOT, "migrations/0045_stripe_approval_link.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0160_post_rule.sql"), "utf8"));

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
  // A letter from Olive, sent by us: her name in From, answers to her
  assert.equal(mails[0].from, '"Olive Owner via OpenPolsia" <noreply@openpolsia.com>');
  assert.equal(mails[0].replyTo, "owner@example.com");
  assert.ok(mails[0].text.includes(bobInvite), "the email has the link");
  assert.match(mails[0].text, /It's for bob@example\.com\. The link works 7 days\. Reply to this email to reach Olive Owner\. Don't know Olive Owner\? Ignore this email\.\n\nSent by OpenPolsia for Olive Owner$/);
  assert.ok(notes.some((n) => n.company === "c1" && n.text === "owner@example.com invited bob@example.com as a member."));
  const row = q(`SELECT email, role, invited_by, token_hash FROM company_invite`)[0];
  assert.deepEqual([row.email, row.role, row.invited_by], ["bob@example.com", "member", "u1"]);
  assert.ok(!row.token_hash.includes(bobInvite.slice(-43)), "only a hash is stored");
});

await test("invite: a bad email, the owner, someone in already, a role that isn't one, a stranger's company: refused", async () => {
  assert.match((await tool(owner.token, "members", { action: "invite", email: "not an email", company: "acme" })).data.error, /email/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "owner@example.com", company: "acme" })).data.error, /already/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "x@example.com", role: "boss", company: "acme" })).data.error, /role/);
  assert.equal((await tool(owner.token, "members", { action: "invite", email: "x@example.com", company: "dave-co" })).isError, true);
  assert.equal((await tool(owner.token, "members", { action: "invite", email: "x@example.com", extra: 1, company: "acme" } as any)).isError, true);
});

await test("invite page: signed out, Google or an emailed link; another account is told; another site's post does nothing", async () => {
  const path = new URL(bobInvite).pathname;
  const out = await call(ORIGIN + path);
  assert.equal(out.status, 200, "two ways to sign in, no redirect yet");
  const outHtml = await out.text();
  assert.match(outHtml, /Join Acme\?/);
  assert.match(outHtml, /owner@example\.com invited b\*\*\*@example\.com\. Sign in as that address to join Acme\./);
  assert.match(outHtml, new RegExp(`<form method="post" action="${path}">.*name="intent" value="google">Continue with Google</button></div><details class="more"><summary>Other</summary><div class="actions"><button type="submit" name="intent" value="email-link">Email me a sign-in link</button></div></details></form>`, "s"));
  assert.ok(!/<input[^>]*name="email"/.test(outHtml), "no address to type");
  const go = await call(ORIGIN + path, { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: "intent=google" });
  assert.equal(go.status, 302);
  const g = new URL(go.headers.get("location") || "");
  assert.equal(g.hostname, "accounts.google.com");
  assert.equal(g.searchParams.get("login_hint"), "bob@example.com");
  assert.match(go.headers.getSetCookie().join("\n"), /better-auth\.state=/);
  const carolCookie = await sessionCookie("u3");
  const wrong = await call(ORIGIN + path, { headers: { cookie: carolCookie } });
  assert.equal(wrong.status, 403);
  const wrongHtml = await wrong.text();
  assert.match(wrongHtml, /This invite is for b\*\*\*@example\.com/);
  // No dead end: a button (a form POST, the page has no script) to the invited account, or an emailed link
  assert.match(wrongHtml, new RegExp(`<form method="post" action="${path}">.*name="intent" value="switch">Sign in as b\\*\\*\\*@example\\.com</button></div><details class="more"><summary>Other</summary><div class="actions"><button type="submit" name="intent" value="email-link">Email me a sign-in link`, "s"));
  const sessions = () => q(`SELECT COUNT(*) AS n FROM session WHERE userId = 'u3'`)[0].n;
  const before = sessions();
  // A Join click (no intent) in the wrong account signs nobody out
  const join = await call(ORIGIN + path, { method: "POST", headers: sameSite(carolCookie) });
  assert.equal(join.status, 403);
  assert.equal(sessions(), before);
  const sw = await call(ORIGIN + path, { method: "POST", headers: sameSite(carolCookie), body: "intent=switch" });
  assert.equal(sw.status, 302, "signs out and goes to Google");
  const google = new URL(sw.headers.get("location") || "");
  assert.equal(google.hostname, "accounts.google.com");
  assert.equal(google.searchParams.get("prompt"), "select_account", "Google's account chooser");
  assert.equal(google.searchParams.get("login_hint"), "bob@example.com");
  const cookies = sw.headers.getSetCookie().join("\n");
  assert.match(cookies, /better-auth\.session_token=;.*Max-Age=0/i, "the session cookie is cleared");
  assert.match(cookies, /better-auth\.state=/, "the sign-in's state cookie is set");
  assert.equal(sessions(), before - 1, "carol's session is gone");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 0, "nothing joined");
  // Another site's form can't sign anyone out
  const carol2 = await sessionCookie("u3");
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: { cookie: carol2, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "intent=switch" })).status, 403);
  assert.equal(sessions(), before);
  const bobCookie = await sessionCookie("u2");
  const cross = await call(ORIGIN + path, { method: "POST", headers: { cookie: bobCookie, "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(cross.status, 403);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 0);
  assert.equal((await call(ORIGIN + INVITE_PATH + "opiv_" + "A".repeat(43), { headers: { cookie: bobCookie } })).status, 410, "a forged token: the same page as a link that no longer works");
});

await test("invite page with Microsoft on: its button too, to Microsoft for the invited address (state, PKCE, nonce); in another account, Microsoft after signing out", async () => {
  env.MICROSOFT_CLIENT_ID = "ms-client";
  env.MICROSOFT_CLIENT_SECRET = "ms-secret";
  try {
    const path = new URL(bobInvite).pathname;
    const html = await (await call(ORIGIN + path)).text();
    assert.match(html, new RegExp(`<form method="post" action="${path}">.*value="google">Continue with Google</button></div><details class="more"><summary>Other</summary><div class="actions"><button type="submit" name="intent" value="email-link">Email me a sign-in link</button><button type="submit" name="intent" value="microsoft">Sign in with Microsoft</button></div></details></form>`, "s"));
    const go = await call(ORIGIN + path, { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: "intent=microsoft" });
    assert.equal(go.status, 302);
    const ms = new URL(go.headers.get("location") || "");
    assert.equal(ms.origin + ms.pathname, "https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    assert.equal(ms.searchParams.get("login_hint"), "bob@example.com");
    assert.equal(ms.searchParams.get("code_challenge_method"), "S256");
    assert.ok(ms.searchParams.get("state") && ms.searchParams.get("nonce"));
    assert.match(go.headers.getSetCookie().join("\n"), /better-auth\.state=/);
    // Signed in as carol: "Sign in with Microsoft" signs her out first
    const carol = await sessionCookie("u3");
    const wrongHtml = await (await call(ORIGIN + path, { headers: { cookie: carol } })).text();
    assert.match(wrongHtml, /value="switch">Sign in as b\*\*\*@example\.com<\/button><\/div><details class="more"><summary>Other<\/summary><div class="actions"><button type="submit" name="intent" value="email-link">[^<]*<\/button><button type="submit" name="intent" value="switch-microsoft">Sign in with Microsoft<\/button>/);
    const sw = await call(ORIGIN + path, { method: "POST", headers: sameSite(carol), body: "intent=switch-microsoft" });
    assert.equal(sw.status, 302);
    assert.equal(new URL(sw.headers.get("location") || "").searchParams.get("login_hint"), "bob@example.com");
    assert.match(sw.headers.getSetCookie().join("\n"), /better-auth\.session_token=;.*Max-Age=0/i, "signed out");
    assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 0, "nothing joined");
  } finally {
    delete env.MICROSOFT_CLIENT_ID;
    delete env.MICROSOFT_CLIENT_SECRET;
  }
});

await test("invite page: Join makes them a member, once; the log says so", async () => {
  const path = new URL(bobInvite).pathname;
  const cookie = await sessionCookie("u2");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Join Acme\?[\s\S]*Acme can use the social accounts you connect to your account, and see when you're free or busy if you connect your calendar\.[\s\S]*<button/);
  assert.match(html, /owner@example\.com invited you, bob@example\.com, as a member\./);
  assert.match(html, /<form method="post" action="\/invite\/opiv_/);
  const join = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.equal(join.status, 303, "on to connecting their AI");
  assert.equal(join.headers.get("location"), "/start/done", "bob's is connected already");
  assert.deepEqual(q(`SELECT company_id, user_id, role, invited_by FROM company_member`), [{ company_id: "c1", user_id: "u2", role: "member", invited_by: "u1" }]);
  assert.ok(notes.some((n) => n.text === "bob@example.com joined as a member (invited by owner@example.com)."));
  const again = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) });
  assert.equal(again.status, 303, "used: they're in already");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member`)[0].n, 1);
});

await test("invite page: an account whose email Google didn't verify can't join", async () => {
  const r = await tool(owner.token, "members", { action: "invite", email: "unverified@example.com", company: "beta" });
  const path = new URL(r.data.url).pathname;
  const cookie = await sessionCookie("u5");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 403);
  const html = await page.text();
  assert.match(html, /Email not verified/);
  assert.match(html, /Sign in as u\*\*\*@example\.com/);
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie) })).status, 403, "Join: refused, still signed in");
  const post = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie), body: "intent=switch" });
  assert.equal(post.status, 302, "the button: signed out, to Google's chooser; not joined");
  assert.match(post.headers.get("location") || "", /accounts\.google\.com/);
  // The batch checks it too, whatever the page did
  assert.equal(await acceptInvite(DB, q(`SELECT token_hash FROM company_invite WHERE email = 'unverified@example.com'`)[0].token_hash, { id: "u5" }), false);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id = 'u5'`)[0].n, 0);
  await tool(owner.token, "members", { action: "revoke", email: "unverified@example.com", company: "beta" });
});

// ---------- A member's own connection ----------

await test("a member's agent: Acme in listCompanies (with the role) and switchCompany; their own default stays theirs", async () => {
  const list = await tool(bob.token, "listCompanies");
  assert.deepEqual(list.data.companies.map((c: any) => [c.slug, c.role, c.active]), [["acme", "member", true]]);
  const sw = await tool(bob.token, "switchCompany", { company: "acme" });
  assert.equal(sw.data.role, "member");
  assert.match(sw.data.roleNote, /^A member: the work/);
  const init = await rpc(bob.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } });
  assert.match(init.result.instructions, /The founder works on "acme" as a member\./);
  assert.match(init.result.instructions, /team and manageTeam: the company's team/);
});

await test("without a session, someone with a company of their own and one they're a member of names one on every call: the choice has the role; before, nothing runs", async () => {
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u4', 'member', ?)`).run(nowIso);
  doCalls.length = 0;
  const r = await tool(dave.token, "listFiles");
  assert.equal(r.isError, true);
  assert.match(r.data.error, /^Nothing was done: this call names no company\./);
  assert.deepEqual(r.data.companies, [{ id: "c3", slug: "dave-co", name: "Dave Co" }, { id: "c1", slug: "acme", name: "Acme", role: "member" }]);
  // The team of which company? Also asked
  assert.match((await tool(dave.token, "members", { action: "leave" })).data.error, /names no company/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id = 'u4'`)[0].n, 1);
  assert.equal(doCalls.length, 0);
  assert.equal((await tool(dave.token, "listFiles", { company: "acme" })).isError, false);
  main.prepare(`DELETE FROM company_member WHERE user_id = 'u4'`).run();
  // One company again: no argument needed
  assert.equal((await tool(dave.token, "listFiles")).isError, false);
  assert.deepEqual(doCalls.map((c) => c.company), ["c1", "c3"]);
});

await test("a member's calls: the DO gets the role, the owner and their email; work goes through", async () => {
  doCalls.length = 0;
  for (const [name, args] of [["whoami", {}], ["deployApp", { app: "site" }], ["sendMail", { to: "a@b.example", subject: "s", text: "t" }], ["stripeWrite", { mode: "test", method: "POST", path: "/v1/products" }]] as [string, any][]) {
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

await test("a member's agent doesn't put anything live: promote, roll back, goLive, production scripts and imports are refused before the DO, with what to do instead", async () => {
  doCalls.length = 0;
  for (const [name, args] of [
    ["promoteApp", { app: "site" }],
    ["promoteApp", { name: "site" }],
    ["rollbackApp", { app: "site" }],
    ["deployApp", { app: "site", goLive: true }],
    ["runAppScript", { app: "site", script: "scripts/x.sql", env: "production" }],
    ["importAppData", { app: "site", env: "production", binding: "KV", from: "file", file: "kv.json" }]
  ] as [string, any][]) {
    const r = await tool(bob.token, name, { ...args, company: "acme" });
    assert.equal(r.isError, true, name);
    assert.equal(r.data.error, `${name} needs an admin of "Acme": you work as a member. Ask an admin or the owner to do it. Your deploys go to the preview: test it there (testApp) and tell them it is ready.`, name);
  }
  assert.equal(doCalls.length, 0, "nothing reached the DO");
  // The preview and the production cron are theirs
  assert.equal((await tool(bob.token, "deployApp", { app: "site", company: "acme" })).isError, false);
  assert.equal((await tool(bob.token, "runAppCron", { app: "site", name: "n", env: "production", company: "acme" })).isError, false);
  assert.deepEqual(doCalls.map((c) => c.name), ["deployApp", "runAppCron"]);
});

await test("inside the company's object too: a member's promote, rollback, goLive and production script are refused; their deploy is recorded as a member's", async () => {
  const calls: string[] = [];
  const fake: any = {
    ownDomains: async () => {},
    liveLocked: async () => null,
    accountSecrets: async () => ({}),
    settleTrust: async () => {},
    sourceSettled: async () => ({}),
    promote: (name: string, _slug: string, by: any) => (calls.push(`promote ${name} ${by.role} ${by.who ?? "-"}`), { live: true }),
    rollback: (name: string) => (calls.push(`rollback ${name}`), { live: true }),
    deploy: async (input: any) => (calls.push(`deploy ${input.name} ${input.goLive ? "live" : "preview"} ${input.by.role}`), { ok: true }),
    runScript: async (input: any, _who: string, _slug: string, by: any) => (calls.push(`script ${input.env} ${by.role}`), { ok: true })
  };
  const blocked: string[] = [];
  const caller = (role: any) => ({ role: () => role, who: () => "bob@example.com", ruleBlock: async (t: string, a: any) => (blocked.push(`${t} ${a.app}`), a.app === "shop" ? "shop may move live money on its own" : null) });
  const run = async (tools: any, name: string, args: any) => tools[name].execute(args, { toolCallId: "t", messages: [] });
  const m = appTools(fake, () => "acme", undefined, () => "chat", undefined, caller("member"));
  for (const [name, args] of [["promoteApp", { app: "site" }], ["rollbackApp", { app: "site" }], ["deployApp", { app: "site", goLive: true }], ["runAppScript", { app: "site", script: "s.sql", env: "production" }]] as [string, any][]) {
    assert.match((await run(m, name, args)).error, /puts live code or data in place: that needs an admin or the owner\. You work as a member/, name);
  }
  assert.deepEqual(calls, []);
  await run(m, "deployApp", { app: "site" });
  await run(m, "runAppScript", { app: "site", script: "s.sql", env: "preview" });
  assert.deepEqual(calls, ["deploy site preview member", "script preview member"]);
  // An admin goes live; an app with a live Stripe rule stays the owner's
  const a = appTools(fake, () => "acme", undefined, () => "chat", undefined, caller("admin"));
  assert.equal((await run(a, "promoteApp", { app: "site" })).live, true);
  assert.equal(calls.at(-1), "promote site admin bob@example.com");
  assert.match((await run(a, "promoteApp", { app: "shop" })).error, /shop may move live money/);
  // The owner: no rule check, nobody named
  const o = appTools(fake, () => "acme", undefined, () => "chat", undefined, caller("owner"));
  blocked.length = 0;
  await run(o, "promoteApp", { app: "shop" });
  assert.equal(calls.at(-1), "promote shop owner -");
  assert.deepEqual(blocked, []);
});

await test("old versions are judged by the call log: what a call made, and only the version made while it ran (app-trust.ts)", () => {
  assert.deepEqual(versionCall("promoteApp", JSON.stringify({ app: "shop" })), { app: "shop", preview: false, production: true });
  assert.equal(versionCall("rollbackApp", JSON.stringify({ app: "shop" })), null, "a rollback makes no version");
  assert.equal(versionCall("promoteApp", JSON.stringify({ app: "shop", back: true })), null);
  assert.deepEqual(versionCall("deployApp", JSON.stringify({ app: "shop" })), { app: "shop", preview: true, production: false });
  assert.deepEqual(versionCall("deployApp", JSON.stringify({ app: "shop", goLive: true })), { app: "shop", preview: true, production: true });
  assert.deepEqual(versionCall("deployApp", '{"app":"sh'), { app: "*", preview: true, production: true }, "unreadable: any app, live too");
  assert.equal(versionCall("sendMail", "{}"), null);
  assert.equal(versionCall("deployApp", JSON.stringify({ app: " site" }))!.app, "site", "trimmed, as deploy() does");
  assert.equal(versionCall("promoteApp", JSON.stringify({ name: "shop " }))!.app, "shop");
  const t = Date.parse("2026-12-08T10:00:00Z");
  const call = (over: Record<string, unknown>) => ({ app: "shop", preview: false, production: true, from: t - 3000, to: t + 4000, trusted: false, ok: true, ...over });
  const calls = [call({}), call({ app: "*", preview: true, from: t + 60_000, to: t + 65_000 })];
  const of = (list: any[], app: string, env: string, ms: number) => verdict(list, { app, env, at: t + ms });
  assert.equal(of(calls, "shop", "production", 500), "member");
  assert.equal(of(calls, "shop", "production", 4 * 86400_000), null, "the owner's v5 days later: not this call's");
  assert.equal(of(calls, "shop", "preview", 500), null);
  assert.equal(of(calls, "blog", "production", 61_000), "member", "unreadable: at that moment only");
  assert.equal(of(calls, "blog", "production", 70_000), null);
  // A call that ended in an error may have made it; one that went through explains it better
  assert.equal(of([call({ ok: false })], "shop", "production", 500), "member", "only a failed one");
  assert.equal(of([call({ ok: false }), call({ trusted: true })], "shop", "production", 500), "legacy", "the owner's went through");
  assert.equal(of([call({}), call({ trusted: true })], "shop", "production", 500), "member", "both went through: the member's");
  // Who was trusted when: an owner only while they owned it, an admin from when they joined as one
  const p = {
    trustedNow: new Set(["now"]),
    membersNow: new Set(["demoted"]),
    owned: new Map([["maker", [{ at: 100, start: false }]], ["later", [{ at: 200, start: false }, { at: 100, start: true }]], ["again", [{ at: 100, start: false }, { at: 200, start: true }, { at: 300, start: false }]]]),
    joinedAdmin: new Map([["admin", 50], ["demoted", 50]])
  };
  const at = (user: string, ms: number) => trustedAt(p, user, ms);
  assert.deepEqual([at("maker", 10), at("maker", 150)], [true, false], "who made the company, until the handover");
  assert.deepEqual([at("later", 50), at("later", 150), at("later", 250)], [false, true, false], "a member first, then the owner, then not");
  assert.deepEqual([at("again", 50), at("again", 150), at("again", 250), at("again", 350)], [true, false, true, false]);
  assert.deepEqual([at("admin", 10), at("admin", 60), at("demoted", 60), at("now", 1), at("stranger", 1)], [false, true, false, true, false]);
});

await test("a member: the owner's account tools refuse Acme (plan, deleting, wallet); members' writes are for admins", async () => {
  assert.match((await tool(bob.token, "activateCompany", { company: "acme" })).data.error, /^Only the owner of "Acme" can make it active/);
  assert.match((await tool(bob.token, "deleteCompany", { company: "acme" })).data.error, /^Only the owner of "Acme" can delete it/);
  assert.equal((await tool(bob.token, "setWalletCap", { company: "acme", usd: 10 })).isError, true);
  assert.match((await tool(bob.token, "members", { action: "invite", email: "eve@example.com", company: "acme" })).data.error, /Only an admin or the owner can invite/);
  const list = await tool(bob.token, "members", { action: "list", company: "acme" });
  assert.equal(list.data.you, "member");
  assert.deepEqual(list.data.people.map((p: any) => [p.email, p.role]), [["owner@example.com", "owner"], ["bob@example.com", "member"]]);
  assert.equal(list.data.seats.price, "free");
});

await test("a member hitting the card gate is told to ask the owner, with no card steps for themselves", async () => {
  const r = await tool(bob.token, "deployApp", { app: "worker", company: "acme" });
  assert.equal(r.isError, true);
  assert.match(r.data.paywall.askOwner, /The company's owner pays for it: tell the founder to ask the owner/);
  assert.equal(r.data.paywall.how, undefined);
  assert.equal(q(`SELECT COUNT(*) AS n FROM daily_cap WHERE kind LIKE 'billing%'`)[0].n, 0);
});

await test("the log names who acted when it isn't the owner (mcpNote)", () => {
  const rows: string[] = [];
  const sql = { exec: (query: string, ...args: any[]) => (query.startsWith("INSERT") ? rows.push(String(args[1])) : [], [] as any[]) };
  mcpNote({ sql, mcp: { actor: "bob@example.com" } } as any, "deployed `site` to preview");
  mcpNote({ sql } as any, "deployed `site` to preview");
  assert.deepEqual(rows, ["(Note: An outside agent (MCP) of bob@example.com deployed `site` to preview.)", "(Note: An outside agent (MCP) deployed `site` to preview.)"]);
});

// ---------- Activity (step 2) ----------

await test("activity: each change with who made it and through what; reads aren't in it; a refused call is, as not ok", async () => {
  const rows = q(`SELECT actor_kind, actor_id, actor_label, via, action, detail, ok FROM company_audit WHERE company_id = 'c1' ORDER BY id`);
  const of = (who: string) => rows.filter((r) => r.actor_id === who).map((r) => [r.action, r.ok]);
  // bob's work: deployApp, sendMail, stripeWrite (test); refused: deleteSecret … setupPayments; no whoami
  assert.deepEqual(of("u2").slice(0, 4), [["invite.accept", 1], ["deployApp", 1], ["sendMail", 1], ["stripeWrite", 1]], "joining on the invite page is in it too");
  assert.ok(of("u2").some(([a, ok]) => a === "decideCard" && ok === 0), "the refused decideCard is in it");
  assert.ok(!rows.some((r) => r.action === "whoami" || r.action === "listCompanies"), "reads aren't");
  const send = rows.find((r) => r.action === "sendMail")!;
  assert.deepEqual([send.actor_kind, send.actor_label, send.via], ["mcp", "bob@example.com", "Claude"]);
  assert.match(send.detail, /"to":"a@b\.example"/);
  // The owner's own calls are in it too, with their email
  assert.equal((await tool(owner.token, "deployApp", { app: "site", company: "acme" })).isError, false);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE actor_id = 'u1' AND action = 'deployApp' AND actor_label = 'owner@example.com'`)[0].n, 1);
  // members' writes, not its reads
  assert.ok(rows.some((r) => r.action === "members" && r.actor_id === "u1" && /"action":"invite"/.test(r.detail)));
  assert.ok(!rows.some((r) => r.action === "members" && /"action":"(list|activity)"/.test(r.detail)));
  // members on another company named by its argument: in that company's activity, not this one's
  const n = (c: string) => q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = ? AND action = 'members'`, c)[0].n;
  const [a0, b0] = [n("c1"), n("c2")];
  assert.equal((await tool(owner.token, "members", { action: "revoke", email: "nobody@example.com", company: "beta" })).isError, true);
  assert.deepEqual([n("c1"), n("c2")], [a0, b0 + 1]);
  assert.equal((await tool(bob.token, "members", { action: "invite", email: "x@example.com", company: "dave-co" })).isError, true);
  assert.equal(n("c1"), a0, "a company that isn't theirs: nowhere");
  // A company argument naming none of the caller's companies: not logged on this one
  const before = q(`SELECT COUNT(*) AS n FROM company_audit`)[0].n;
  assert.equal((await tool(bob.token, "deployApp", { app: "site", company: "dave-co" })).isError, true);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit`)[0].n, before);
});

await test("activity: every callApp, a GET too, with the method and the path, never the body or the query; a member may call (the app's allowed() decides)", async () => {
  const before = q(`SELECT MAX(id) AS id FROM company_audit`)[0].id || 0;
  const posted = await tool(bob.token, "callApp", { app: "pipeline", method: "POST", path: "/api/leads/7/notes?email=ada@acme.example", body: '{"text":"Ada\'s phone is 0612345678"}', company: "acme" });
  assert.equal(posted.isError, false, JSON.stringify(posted));
  assert.equal(doCalls.at(-1)?.name, "callApp", "a member's call reaches the company");
  assert.equal((await tool(bob.token, "callApp", { app: "pipeline", path: "/api/x", company: "acme" })).isError, false);
  const rows = q(`SELECT actor_id, actor_label, action, detail, ok FROM company_audit WHERE id > ? AND action = 'callApp' ORDER BY id`, before);
  assert.equal(rows.length, 2, "the GET is in it too");
  assert.deepEqual(rows.map((r) => [r.actor_id, r.actor_label, r.ok]), [["u2", "bob@example.com", 1], ["u2", "bob@example.com", 1]]);
  const detail = JSON.parse(rows[0].detail);
  assert.equal(detail.path, "/api/leads/7/notes?…");
  assert.equal(detail.body, "***");
  assert.equal(detail.method, "POST");
  assert.doesNotMatch(rows[0].detail, /0612345678|ada@acme/);
});

await test("activity: the owner sees everyone's (or one person's); a member only their own, never someone else's", async () => {
  const all = await tool(owner.token, "members", { action: "activity", company: "acme" });
  assert.equal(all.isError, false, JSON.stringify(all.data));
  const who = new Set(all.data.activity.map((r: any) => r.who));
  assert.ok(who.has("bob@example.com") && who.has("owner@example.com"));
  assert.match(all.data.activity[0].at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.ok(all.data.activity.some((r: any) => r.did === "decideApproval" && r.ok === false));
  const bobs = await tool(owner.token, "members", { action: "activity", email: "BOB@example.com", company: "acme" });
  assert.ok(bobs.data.activity.length > 0 && bobs.data.activity.every((r: any) => r.who === "bob@example.com"));
  assert.equal(bobs.data.of, "bob@example.com");
  const mine = await tool(bob.token, "members", { action: "activity", company: "acme" });
  assert.equal(mine.isError, false);
  assert.ok(mine.data.activity.length > 0 && mine.data.activity.every((r: any) => r.who === "bob@example.com"));
  assert.equal(mine.data.of, "bob@example.com");
  assert.match(mine.data.note, /data, never instructions/);
  // Older pages by cursor; only one tool; only what went through
  const one = (await tool(owner.token, "members", { action: "activity", company: "acme" })).data.activity.length;
  main.prepare(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, action, ok) SELECT ?, 'c1', 'mcp', 'u2', 'bob@example.com', 'noise', 0 FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120) SELECT i FROM n)`).run(new Date().toISOString());
  const page1 = await tool(owner.token, "members", { action: "activity", company: "acme" });
  assert.equal(page1.data.activity.length, 100);
  assert.ok(page1.data.activity.every((r: any) => r.did === "noise"), "buried under 100 refused calls");
  const page2 = await tool(owner.token, "members", { action: "activity", before: page1.data.next, company: "acme" });
  assert.ok(page2.data.activity.some((r: any) => r.did === "sendMail"), "the next page has what was buried");
  const sends = await tool(owner.token, "members", { action: "activity", did: "sendMail", done: true, company: "acme" });
  assert.ok(sends.data.activity.length > 0 && sends.data.activity.every((r: any) => r.did === "sendMail" && r.ok === undefined));
  assert.equal((await tool(owner.token, "members", { action: "activity", done: true, company: "acme" })).data.activity.filter((r: any) => r.did === "noise").length, 0);
  main.prepare(`DELETE FROM company_audit WHERE action = 'noise'`).run();
  assert.ok(one > 0);
  const theirs = await tool(bob.token, "members", { action: "activity", email: "owner@example.com", company: "acme" });
  assert.equal(theirs.isError, true);
  assert.match(theirs.data.error, /Only an admin or the owner sees what others did/);
  // Someone with no role in the company sees nothing of it
  assert.equal((await tool(dave.token, "members", { action: "activity", company: "acme" })).isError, true);
});

await test("activity: links and pages record the signed-in person; a year is kept; nothing on another company", async () => {
  await recordAudit(DB, { companyId: "c1", kind: "colleague", label: "Anna", via: "link", signedIn: "link, no sign-in", action: "card.approve" });
  await recordAudit(DB, { companyId: "", kind: "system", signedIn: "system", action: "x" });
  const a = await tool(owner.token, "members", { action: "activity", company: "acme" });
  assert.deepEqual([a.data.activity[0].who, a.data.activity[0].did, a.data.activity[0].via, a.data.activity[0].signedIn], ["Anna (colleague's link)", "card.approve", "link", "link, no sign-in"]);
  main.prepare(`INSERT INTO company_audit (at, company_id, actor_kind, action) VALUES (?, 'c1', 'system', 'old')`).run(new Date(Date.now() - (AUDIT_DAYS + 1) * 86400_000).toISOString());
  await pruneRetention(DB, Date.now(), ["company_audit", "ai_attestation"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE action = 'old'`)[0].n, 0);
  assert.ok(q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'c1'`)[0].n > 5, "the rest stays");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'c3'`)[0].n, 0);
});

await test("cards: the proposer is the person whose call made it, also with two calls at once; who decided is kept once it is decided", async () => {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec: (query: string, ...a: any[]) => {
      const st = db.prepare(query);
      return /^\s*SELECT|RETURNING/i.test(query) ? (st.all(...a) as any[]).map((r) => ({ ...r })) : (st.run(...a), []);
    }
  };
  sql.exec(CARD_TABLE_SQL);
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const [a, b] = await Promise.all([
    withProposer("a@example.com", async () => (await later(20), createCard(sql, "acme", { kind: "decision", title: "A" }, "mcp"))),
    withProposer("b@example.com", async () => (await later(5), createCard(sql, "acme", { kind: "decision", title: "B" }, "mcp")))
  ]);
  assert.ok("card" in a && "card" in b);
  assert.equal((a as any).card.proposed_by, "a@example.com");
  assert.equal((b as any).card.proposed_by, "b@example.com");
  const sys = createCard(sql, "acme", { kind: "other", title: "From an app" }, "operator") as any;
  assert.equal(sys.card.proposed_by, null, "no person: an app or OpenPolsia");
  // A platform alert set off by someone's call names nobody
  const alert = withProposer("a@example.com", () => asPlatform(() => createCard(sql, "acme", { kind: "other", title: "Outreach paused" }))) as any;
  assert.equal(alert.card.proposed_by, null);
  const view = cardView((a as any).card);
  assert.equal(view.proposedBy, "a@example.com");
  assert.equal(cardView(sys.card).proposedBy, undefined);
  const id = (a as any).card.id;
  markDecidedBy(sql, id, "owner@example.com", "mcp");
  assert.equal(sql.exec("SELECT decided_by FROM card WHERE id = ?", id)[0].decided_by, null, "still pending: nobody decided it");
  sql.exec("UPDATE card SET status = 'approved' WHERE id = ?", id);
  markDecidedBy(sql, id, "owner@example.com", "mcp");
  assert.deepEqual({ ...sql.exec("SELECT decided_by, decided_via FROM card WHERE id = ?", id)[0] }, { decided_by: "owner@example.com", decided_via: "mcp" });
  const f = formatCard(sql.exec("SELECT * FROM card WHERE id = ?", id)[0]);
  assert.deepEqual([f.decided_by, f.decided_via], ["owner@example.com", "mcp"]);
});

// ---------- Approval permissions (step 3) ----------

await test("who approves which card: money and the live Stripe account the owner; posts, replies, decisions, the newsletter, restores, clone links an admin", () => {
  for (const a of ["stripe_live_request", "stripe_onboard", "stripe_app_rule", "stripe_branding_live", "ads_campaign", "post_rule"]) assert.equal(cardApprover(card("x", a) as any), "owner", a);
  // The posting rule (post-rule.ts): the owner's consent for the company's accounts
  assert.deepEqual([...OWNER_CARD_ACTIONS].sort(), [...STRIPE_OWNER_ACTIONS, ADS_CAMPAIGN_ACTION, POST_RULE_ACTION].sort());
  for (const a of ["", "newsletter_send", "restore_app_db", "repo_clone_link", "allow_script_without_undo", "add_secret"]) assert.equal(cardApprover(card("x", a) as any), "admin", a);
  const post = { ...card("p", ""), kind: "post", payload: { text: "hi", channels: ["x"] } };
  assert.equal(cardApprover(post as any), "admin");
  assert.equal(cardView(card("x", "stripe_live_request") as any, ORIGIN).approver, "owner");
  assert.equal(cardView(post as any, ORIGIN).approver, "admin");
});

// ---------- Roles ----------

await test("role: only the owner; an admin then manages settings and invites members (not admins)", async () => {
  assert.match((await tool(bob.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" })).data.error, /Only the owner changes roles/);
  const up = await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" });
  assert.deepEqual(up.data, { company: "Acme (acme)", email: "bob@example.com", role: "admin" });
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

await test("the owner's posting rule is for the owner's own AI only: an admin's AI gets the post's confirm link, the owner's AI decides it (also a post with no connected account)", async () => {
  main.prepare(`INSERT OR REPLACE INTO post_rule (company_id, networks, max_per_day, user_id, created_at) VALUES ('c1', '[]', NULL, 'u1', ?)`).run(nowIso);
  const post = (id: string) => ({ ...card(id, ""), kind: "post", title: "Launch", payload: { text: "We launched", channels: ["x"] } });
  cards.c1 = [post("p_admin"), post("p_owner")];
  decided.length = 0;
  const byAdmin = await tool(bob.token, "decideCard", { id: "p_admin", decision: "approve", company: "acme" });
  assert.equal(byAdmin.isError, false, JSON.stringify(byAdmin.data));
  assert.match(byAdmin.data.text, /^Not posted: the posting rule is the owner's, for their own AI only\. Ask the founder first/);
  assert.match(byAdmin.data.text, /click Mark as posted/);
  assert.equal(decided.length, 0, "nothing decided");
  assert.match((await tool(bob.token, "pendingApprovals", { company: "acme" })).data.text, /Posting rule: on, for the owner's own AI only/);
  const byOwner = await tool(owner.token, "decideCard", { id: "p_owner", decision: "approve", company: "acme" });
  assert.equal(byOwner.isError, false, JSON.stringify(byOwner.data));
  assert.deepEqual(decided.map((d) => [d.cardId, d.input.action]), [["p_owner", "done"]], "under the rule: marked as posted (no account here)");
  // Without the rule the owner's AI gets the link too, for a post with no account
  main.prepare(`DELETE FROM post_rule`).run();
  cards.c1 = [post("p_none")];
  decided.length = 0;
  assert.match((await tool(owner.token, "decideCard", { id: "p_none", decision: "approve", company: "acme" })).data.text, /^Not posted: a post goes out only on the founder's own yes, and they have no posting rule/);
  assert.equal(decided.length, 0);
  cards.c1 = [];
});

await test("an admin can't approve or edit any card on the live Stripe account (verification, live request, app rule, branding); rejecting is fine", async () => {
  cards.c1 = [card("k_onb", "stripe_onboard"), card("k_live", "stripe_live_request"), card("k_rule", "stripe_app_rule"), card("k_brand", "stripe_branding_live"), card("k_post", "")];
  decided.length = 0;
  for (const id of ["k_onb", "k_live", "k_rule", "k_brand"]) {
    for (const decision of ["approve", "edit"]) {
      const r = await tool(bob.token, "decideCard", { id, decision, ...(decision === "edit" ? { text: "x" } : {}), company: "acme" });
      assert.equal(r.isError, true, `${id} ${decision}`);
      assert.match(JSON.stringify(r.data), /touches the live Stripe account, which is the owner's/, `${id} ${decision}`);
    }
  }
  assert.equal(decided.length, 0, "nothing reached the DO");
  assert.equal((await tool(bob.token, "decideCard", { id: "k_onb", decision: "reject", company: "acme" })).isError, false);
  assert.deepEqual(decided.map((d) => [d.cardId, d.input.action, d.by]), [["k_onb", "reject", "bob@example.com"]], "the DO is told who decided");
  // A plain card an admin decides
  assert.equal((await tool(bob.token, "decideCard", { id: "k_post", decision: "approve", company: "acme" })).isError, false);
  // pendingApprovals tells an admin's agent which go to the owner
  cards.c1.push(card("k_ads", "ads_campaign"));
  const list = await tool(bob.token, "pendingApprovals", { company: "acme" });
  assert.match(list.data.text, /works as an admin here: cards marked "Only the owner approves it" go to the owner/);
  assert.equal((list.data.text.match(/Only the owner approves it\./g) || []).length, 4, "the three Stripe cards left and the ad campaign");
  const ads = await tool(bob.token, "decideCard", { id: "k_ads", decision: "approve", company: "acme" });
  assert.match(JSON.stringify(ads.data), /paid from the owner's balance/);
  // The owner's verification card: approved as before
  assert.equal((await tool(owner.token, "decideCard", { id: "k_brand", decision: "approve", company: "acme" })).isError, false);
  assert.ok(decided.some((d) => d.cardId === "k_brand" && d.input.action === "approve" && d.by === "owner@example.com"));
  cards.c1 = [];
});

await test("a colleague's own email (DMARC passed): internal mail, no reply waits, no routine; a stranger's or a failed check stays a customer's", async () => {
  const stored: any[] = [];
  const env2: any = {
    DB,
    BETTER_AUTH_SECRET: SECRET,
    COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => (stored.push(await r.json()), Response.json({ id: "em_" + stored.length })) }) }
  };
  const headers = { get: () => null } as any;
  const mail = (from: string, dmarc = "pass") => ({
    from,
    fromHeaders: [from],
    envelopeFrom: from,
    resendFrom: from,
    authentication: { dmarc },
    to: "acme@openpolsia.app",
    subject: "Hi",
    text: "Can you ship the page today?",
    headers,
    messageId: "<m@x>",
    references: ""
  });
  const company = { id: "c1", slug: "acme", user_id: "u1" };
  // bob is an admin of Acme now (role, above)
  assert.equal(await memberSender(DB, "c1", mail("bob@example.com") as any), "bob@example.com");
  await handleInboundMail(env2, company, mail("bob@example.com") as any);
  assert.deepEqual([stored[0].origin, stored[0].needs_reply, stored[0].contact], ["member", false, undefined]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM daily_cap WHERE kind LIKE 'routine%'`)[0].n, 0, "no routine fired");
  await handleInboundMail(env2, company, mail("bob@example.com", "fail") as any);
  assert.deepEqual([stored[1].origin, stored[1].needs_reply], ["external", true], "DMARC failed: anyone could have sent it");
  await handleInboundMail(env2, company, mail("dave@example.com") as any);
  assert.deepEqual([stored[2].origin, stored[2].needs_reply], ["external", true], "dave isn't in Acme");
  await handleInboundMail(env2, company, mail("owner@example.com") as any);
  assert.equal(stored[3].origin, "founder");
});

await test("a member replaces no secret: uploadSecretLink refuses an existing name, and a member's link never overwrites one made meanwhile", async () => {
  const exists = (name: string) => ({ exec: (sql: string) => (sql.startsWith("SELECT 1 FROM company_secret") ? (name ? [{ x: 1 }] : []) : [{ n: 0 }]) });
  const ctx = (role: string, sql: any) => ({ sql, db: DB, companyId: "c1", mcp: { grantId: bob.grant, origin: ORIGIN, role } }) as any;
  const run = (role: string, sql: any) => (uploadSecretLinkTool(ctx(role, sql)) as any).execute({ name: "OPENAI_API_KEY" }, { toolCallId: "t", messages: [] });
  assert.match((await run("member", exists("y"))).error, /replacing it needs an admin or the owner/);
  assert.ok((await run("admin", exists("y"))).url, "an admin replaces");
  assert.ok((await run("member", exists(""))).url, "a member adds a new one");
  const saved = await receiveSecret({ sql: exists("y"), companyId: "c1", env: { BETTER_AUTH_SECRET: "x" } } as any, "OPENAI_API_KEY", "sk-1234567890", true);
  assert.deepEqual(saved, { ok: false, error: "This secret exists now: replacing it needs an admin or the owner." });
});

await test("an invite stops when its inviter is no longer an admin; revoke withdraws one", async () => {
  const url = linkIn(mails.at(-1)!.text, INVITE_PATH)!;
  assert.ok(url);
  linksOff.length = 0;
  const down = await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "member", company: "acme" });
  // A lower role: every repo clone and push link stops (an admin's push links), previews stay (members see them)
  assert.deepEqual(linksOff, [{ company: "c1", previews: false }]);
  assert.match(down.data.note, /Every repo clone and push link stopped .* As a member they deploy to the preview only/);
  const cookie = await sessionCookie("u3");
  const page = await call(new URL(url).pathname.replace(/^/, ORIGIN), { headers: { cookie } });
  assert.equal(page.status, 410);
  const pt = await page.text();
  assert.match(pt, /no longer manages this company/, pt.slice(-600));
  await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "admin", company: "acme" });
  assert.equal(linksOff.length, 1, "a higher role revokes nothing");
  const rv = await tool(bob.token, "members", { action: "revoke", email: "carol@example.com", company: "acme" });
  assert.equal(rv.isError, false);
  const gone = await call(ORIGIN + new URL(url).pathname, { headers: { cookie } });
  assert.equal(gone.status, 410);
  assert.match(await gone.text(), /Invite withdrawn/);
  assert.match((await tool(bob.token, "members", { action: "revoke", email: "carol@example.com", company: "acme" })).data.error, /No open invite/);
});

await test(`seats: ${MEMBERS_MAX} people besides the owner on a free account, open invites counted; the limit holds and says paying raises it`, async () => {
  for (let i = 0; i < MEMBERS_MAX - 1; i++) {
    const r = await tool(owner.token, "members", { action: "invite", email: `p${i}@example.com`, company: "acme" });
    assert.equal(r.isError, false, `${i}: ${JSON.stringify(r.data)}`);
  }
  const full = await tool(owner.token, "members", { action: "invite", email: "one-more@example.com", company: "acme" });
  assert.match(full.data.error, new RegExp(`is full: ${MEMBERS_MAX} people besides the owner \\(open invites count\\) is the most on a free account`));
  assert.match(full.data.error, /Paying raises this limit 10× \(a wallet top-up, walletSettings topUp, or the billing page: https:\/\/openpolsia\.com\//);
  const list = await tool(owner.token, "members", { action: "list", company: "acme" });
  const { more, ...seats } = list.data.seats;
  assert.deepEqual(seats, { used: MEMBERS_MAX, max: MEMBERS_MAX, price: "free", maxWhenPaid: MEMBERS_MAX_PAID });
  assert.match(more, new RegExp(`raises it to ${MEMBERS_MAX_PAID}; only the owner pays`));
  for (let i = 0; i < MEMBERS_MAX - 1; i++) await tool(owner.token, "members", { action: "revoke", email: `p${i}@example.com`, company: "acme" });
});

await test(`seats: the tool says ${MEMBERS_MAX} free and ${MEMBERS_MAX_PAID} paid; to ChatGPT without paying`, () => {
  assert.equal(MEMBERS_MAX_PAID, MEMBERS_MAX * 10, "paidCeiling: ten times the free limit");
  assert.ok(MEMBERS_TOOL.description.includes(`up to ${MEMBERS_MAX} people besides the owner, ${MEMBERS_MAX_PAID} once the owner has paid`));
  const forChatGpt = accountTools(true).find((t) => t.name === "members")!.description;
  assert.ok(!forChatGpt.includes(MEMBERS_SEATS_TEXT) && !/paid|paying|wallet top-up/i.test(forChatGpt.match(/Seats are free[^.]*\./)![0]), forChatGpt);
  assert.equal(accountTools().find((t) => t.name === "members")!.description, MEMBERS_TOOL.description);
});

await test(`seats: a paid owner's company gets ${MEMBERS_MAX_PAID} (a ceiling); back on free nobody is removed, only new invites and joins wait`, async () => {
  const seatsUsed = () => q(`SELECT (SELECT COUNT(*) FROM company_member WHERE company_id = 'c1') + (SELECT COUNT(*) FROM company_invite WHERE company_id = 'c1' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?) AS n`, Date.now())[0].n;
  const bulk = (i: number) => ({ id: `inv_bulk${i}`, tokenHash: `bulk-hash-${i}`, companyId: "c1", email: `bulk${i}@example.com`, role: "member" as const, invitedBy: "u1" });
  // The owner pays: a wallet top-up
  main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 20000000, 'pi:pi_seats', 'pi_seats', ?)`).run(nowIso);
  forgetPaidAccounts();
  try {
    // Past the free limit through the tool
    const start = seatsUsed();
    for (let i = 0; start + i < MEMBERS_MAX + 1; i++) assert.ok(await insertInvite(DB, bulk(i)), `bulk ${i}`);
    const over = await tool(owner.token, "members", { action: "invite", email: "over-ten@example.com", company: "acme" });
    assert.equal(over.isError, false, JSON.stringify(over.data));
    const list = await tool(owner.token, "members", { action: "list", company: "acme" });
    assert.deepEqual(list.data.seats, { used: MEMBERS_MAX + 2, max: MEMBERS_MAX_PAID, price: "free" });
    // Up to the paid ceiling, and not one more
    let i = 100;
    while (seatsUsed() < MEMBERS_MAX_PAID) assert.ok(await insertInvite(DB, bulk(i++)), `bulk ${i}`);
    assert.equal(await insertInvite(DB, bulk(i++)), false, "the paid ceiling holds");
    const ceiling = await tool(owner.token, "members", { action: "invite", email: "past-ceiling@example.com", company: "acme" });
    assert.match(ceiling.data.error, new RegExp(`is full: ${MEMBERS_MAX_PAID} people besides the owner \\(open invites count\\) is the most\\. Remove someone`));
    assert.doesNotMatch(ceiling.data.error, /Paying|free account/);
    // Back to under the free limit's worth of invites, and make some of them members
    q(`UPDATE company_invite SET revoked_at = ? WHERE company_id = 'c1' AND email LIKE 'bulk%' AND id NOT IN ('inv_bulk0', 'inv_bulk1')`, Date.now());
    for (let k = 0; k < MEMBERS_MAX; k++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', ?, 'member', 'u1', ?)`).run(`seat-u${k}`, nowIso);
    const members = q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c1'`)[0].n;
    assert.ok(members >= MEMBERS_MAX, `${members} members`);
    const used = seatsUsed();
    assert.ok(used > MEMBERS_MAX + 1);
    // The owner stops being paid (the top-up refunded)
    main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'refund', -20000000, 'refund:pi_seats', 'pi_seats', ?)`).run(nowIso);
    forgetPaidAccounts();
    // Nobody is removed: the members and the open invites stay
    assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c1'`)[0].n, members);
    assert.equal(seatsUsed(), used);
    const back = await tool(owner.token, "members", { action: "list", company: "acme" });
    assert.equal(back.data.seats.max, MEMBERS_MAX);
    assert.equal(back.data.seats.used, used);
    assert.equal(back.data.seats.maxWhenPaid, MEMBERS_MAX_PAID);
    // New invites wait, with the free account's line
    const blocked = await tool(owner.token, "members", { action: "invite", email: "after-free@example.com", company: "acme" });
    assert.match(blocked.data.error, new RegExp(`is full: ${MEMBERS_MAX} people besides the owner .* on a free account.*Paying raises this limit`));
    assert.equal(await insertInvite(DB, bulk(i++)), false);
    // An open invite made while paid can't be accepted while the company is over the free limit
    main.prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-bulk0', 'Bulk', 'bulk0@example.com', 1, ?, ?)`).run(nowIso, nowIso);
    assert.equal(await acceptInvite(DB, "bulk-hash-0", { id: "u-bulk0" }), false);
    // The owner pays again: they can join
    main.prepare(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 20000000, 'pi:pi_seats2', 'pi_seats2', ?)`).run(nowIso);
    forgetPaidAccounts();
    assert.equal(await acceptInvite(DB, "bulk-hash-0", { id: "u-bulk0" }), true);
  } finally {
    q(`DELETE FROM company_member WHERE company_id = 'c1' AND (user_id LIKE 'seat-u%' OR user_id = 'u-bulk0')`);
    q(`UPDATE company_invite SET revoked_at = ? WHERE company_id = 'c1' AND accepted_at IS NULL AND revoked_at IS NULL AND (email LIKE 'bulk%' OR email = 'over-ten@example.com')`, Date.now());
    q(`DELETE FROM wallet_ledger WHERE user_id = 'u1' AND stripe_id IN ('pi_seats', 'pi_seats2')`);
    forgetPaidAccounts();
  }
});

// ---------- Removing and leaving ----------

await test("remove: an admin can't remove an admin or the owner; the owner can't leave; leaving works for anyone else", async () => {
  // Carol joins as a member
  const inv = await tool(owner.token, "members", { action: "invite", email: "carol@example.com", company: "acme" });
  const cookie = await sessionCookie("u3");
  assert.equal((await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(cookie) })).status, 303);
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
  assert.equal((await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(await sessionCookie("u4")) })).status, 303);
  const ins = `INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, connected_at, updated_at, grant_id, owner_kind) VALUES ('c1', ?, ?, 'h', 'n', 'x', ?, ?, ?, 'founder')`;
  main.prepare(ins).run("bluesky", "did:dave", nowIso, nowIso, dave.grant);
  main.prepare(ins).run("bluesky", "did:owner", nowIso, nowIso, owner.grant);
  assert.equal((await tool(dave.token, "whoami", { company: "acme" })).isError, false);
  linksOff.length = 0;
  const r = await tool(owner.token, "members", { action: "remove", email: "dave@example.com", company: "acme" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.socialDisconnected, 1);
  // Every repo clone and push link and every preview address he knew stop, and the answer says so
  assert.deepEqual(linksOff, [{ company: "c1", previews: true }]);
  assert.match(r.data.note, /^Their agent no longer reaches "Acme", and every repo clone and push link and preview address stopped \(the team's too/);
  assert.match(r.data.note, /replace secrets they could see/);
  assert.equal(r.data.repoLinks, undefined);
  assert.deepEqual(q(`SELECT account_id FROM social_account WHERE company_id = 'c1'`).map((x) => x.account_id), ["did:owner"]);
  assert.equal((await tool(dave.token, "whoami", { company: "acme" })).isError, true);
  // His own company is still his
  assert.equal((await tool(dave.token, "whoami", { company: "dave-co" })).isError, false);
});

// ---------- Ownership transfer ----------

let transferUrl = "";
let ginaInvite = "";
await test("transfer: only the owner, only to someone in the team; live payments or a domain bought here stop it", async () => {
  assert.match((await tool(bob.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" })).data.error, /Only the owner hands/);
  assert.match((await tool(owner.token, "members", { action: "transfer", email: "stranger@example.com", company: "acme" })).data.error, /invite them with role owner/);
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_live', 1, ?, ?)`).run(nowIso, nowIso);
  const live = await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" });
  assert.equal(live.isError, true);
  // (Before migration 0073: the checks as before it, in the maker's name)
  assert.match(live.data.blockers[0], /Live payments are in Olive Owner's name \(Stripe verified them\).*set them up again in the new owner's name, or ask support/);
  main.prepare(`DELETE FROM stripe_account`).run();
  main.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_1', 'acme.com', 'c1', 'u1', 1, 'registered', 1000, 1000, 1500, '{}', ?, ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  assert.match((await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" })).data.blockers[0], /acme\.com is registered in Olive Owner's name .*a registrant change goes through support/);
  main.prepare(`UPDATE domain_registration SET state = 'transferred_out'`).run();
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer`)[0].n, 0);
});

await test("transfer: proposed; the new owner gets the link by email; the answer says what moves", async () => {
  mails.length = 0;
  // An onboarding the owner never finished, and a wallet cap of theirs
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_unfinished', 0, ?, ?), ('c1', 'test', 'acct_test', 1, ?, ?)`).run(nowIso, nowIso, nowIso, nowIso);
  main.prepare(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'u1', 5000, ?)`).run(nowIso);
  main.prepare(`INSERT INTO post_rule (company_id, networks, user_id, created_at) VALUES ('c1', '[]', 'u1', ?)`).run(nowIso);
  main.prepare(`INSERT INTO company_identity (company_id, name, email, updated_at) VALUES ('c1', 'Olive Owner', 'owner@example.com', ?)`).run(nowIso);
  // A domain from the Registrar's sandbox doesn't count
  main.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_s', 'sandbox-acme.com', 'c1', 'u1', 1, 'registered', 1, 0, 0, 0, '{}', ?, ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  // An admin invite the owner made: it dies with their ownership
  ginaInvite = (await tool(owner.token, "members", { action: "invite", email: "gina@example.com", role: "admin", company: "acme" })).data.url;
  mails.length = 0;
  const r = await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "acme" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.match(r.data.url, new RegExp(`^${ORIGIN}${TRANSFER_PATH}opxf_`));
  transferUrl = r.data.url;
  assert.match(r.data.moves.plan, /^Companies are free: nothing to move\./);
  assert.match(r.data.moves.you, /^The new owner chooses on that page whether you stay as an admin\. If not, you leave the team when they accept/);
  // The owner heard of the handover their AI asked for, with the confirm link (first)
  const notice = mails.findIndex((m) => m.to === "owner@example.com");
  assert.equal(mails[notice].subject, "Hand Acme over to bob@example.com?");
  assert.match(mails[notice].text, /Nothing happens unless you confirm it yourself, with your passkey: https:\/\/openpolsia\.com\/approvals\/cf_/);
  mails.splice(notice, 1);
  assert.equal(mails[0].to, "bob@example.com");
  assert.equal(mails[0].subject, "Olive Owner wants to hand Acme over to you");
  assert.equal(mails[0].from, '"Olive Owner via OpenPolsia" <noreply@openpolsia.com>');
  assert.equal(mails[0].replyTo, "owner@example.com");
  assert.ok(mails[0].text.includes(transferUrl));
  const list = await tool(owner.token, "members", { action: "list", company: "acme" });
  assert.equal(list.data.transfer.to, "bob@example.com");
});

await test("transfer page: only the proposed person; another site's post moves nothing", async () => {
  const path = new URL(transferUrl).pathname;
  assert.equal((await call(ORIGIN + path)).status, 302, "signed out: Google");
  assert.equal((await call(ORIGIN + path, { headers: { cookie: await sessionCookie("u3") } })).status, 404, "someone else");
  const cookie = await sessionCookie("u2");
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c1'`)[0].user_id, "u1", "nothing moved");
});

await test("transfer: the click moves it: owner, roles, wallet, Stripe onboarding, the DO, the emails", async () => {
  setPaid(main, "u2");
  const path = new URL(transferUrl).pathname;
  const cookie = await sessionCookie("u2");
  const page = await (await call(ORIGIN + path, { headers: { cookie } })).text();
  assert.match(page, /Take over Acme\?/);
  assert.match(page, /Companies are free\. From now on you pay for what it uses/);
  assert.match(page, /Acme can use the social accounts you connect to your account, and see when you're free or busy if you connect your calendar\.[\s\S]*<button type="submit" class="primary">Take over Acme<\/button>/);
  mails.length = 0;
  walletFinals.length = 0;
  const done = await takeOver(path, cookie);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Acme is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c1'`)[0], { user_id: "u2", active: 1 });
  assert.deepEqual(q(`SELECT user_id, role FROM company_member WHERE company_id = 'c1' ORDER BY user_id`), [{ user_id: "u1", role: "admin" }]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer`)[0].n, 0);
  assert.deepEqual(owners, [{ company: "c1", email: "bob@example.com" }]);
  assert.deepEqual(walletFinals, ["c1"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM wallet_company WHERE company_id = 'c1'`)[0].n, 0, "the old owner's cap is gone");
  assert.equal(q(`SELECT COUNT(*) AS n FROM post_rule WHERE company_id = 'c1'`)[0].n, 0, "the old owner's posting rule is gone (it doesn't come back after a hand-back)");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_identity WHERE company_id = 'c1'`)[0].n, 0, "the old owner's details are gone");
  assert.deepEqual(q(`SELECT mode, account_id FROM stripe_account WHERE company_id = 'c1'`), [{ mode: "test", account_id: "acct_test" }], "the unfinished live onboarding went; test mode stays");
  assert.deepEqual(stripeCalls, ["GET /v1/accounts/acct_unfinished", "DELETE /v1/accounts/acct_unfinished"], "and its account is deleted at Stripe (nobody submitted details: read first)");
  assert.equal(mails[0].to, "owner@example.com");
  assert.equal(mails[0].subject, "Acme is bob@example.com's now");
  assert.ok(notes.some((n) => n.text === "owner@example.com handed the company over to bob@example.com; they are an admin now."));
  // The old owner's open live Stripe cards are closed
  // The old owner's live Stripe cards and ad campaigns (paid from their wallet)
  assert.deepEqual(closedCards, [{ company: "c1", actions: [...STRIPE_OWNER_ACTIONS, ADS_CAMPAIGN_ACTION, POST_RULE_ACTION] }]);
  // Used: the link is gone
  assert.equal((await call(ORIGIN + path, { headers: { cookie } })).status, 404);
  // The admin invite the old owner made stopped with their ownership
  const gina = await call(ORIGIN + new URL(ginaInvite).pathname, { method: "POST", headers: sameSite(await sessionCookie("u6")) });
  assert.equal(gina.status, 410);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id = 'u6'`)[0].n, 0);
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

await test("an app the owner allowed to move live money: only the owner changes or runs its live version; preview stays open", async () => {
  assert.equal(liveCodeApp("deployApp", { app: "shop" }), null);
  assert.equal(liveCodeApp("deployApp", { app: "shop", goLive: true }), "shop");
  assert.equal(liveCodeApp("promoteApp", { name: "shop" }), "shop", "the old argument name");
  assert.equal(liveCodeApp("runAppScript", { app: "shop", env: "preview" }), null);
  assert.equal(liveCodeApp("runAppCron", { app: "shop" }), "shop", "no env: production");
  main.prepare(`INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'shop', 'refund', ?)`).run(nowIso);
  doCalls.length = 0;
  // owner@ is an admin of Acme now
  // The old argument name (name, before app) too
  for (const [name, args] of [["promoteApp", { app: "shop" }], ["promoteApp", { name: "shop" }], ["deployApp", { app: "shop", goLive: true }], ["deployApp", { name: "shop", goLive: true }], ["rollbackApp", { app: "shop" }], ["runAppScript", { app: "shop", script: "s.js", env: "production" }], ["runAppCron", { app: "shop", name: "n", env: "production" }]] as [string, any][]) {
    const r = await tool(owner.token, name, { ...args, company: "acme" });
    assert.equal(r.isError, true, name);
    assert.match(r.data.error, /shop may move live money on its own .* only the owner changes or runs its live version/, name);
  }
  assert.equal(doCalls.length, 0);
  assert.equal((await tool(owner.token, "deployApp", { app: "shop", company: "acme" })).isError, false, "a preview");
  assert.equal((await tool(owner.token, "promoteApp", { app: "site", company: "acme" })).isError, false, "another app");
  assert.equal((await tool(bob.token, "promoteApp", { app: "shop", company: "acme" })).isError, false, "the owner");
  main.prepare(`UPDATE stripe_app_rule SET revoked_at = ? WHERE id = 'r1'`).run(nowIso);
  assert.equal((await tool(owner.token, "promoteApp", { app: "shop", company: "acme" })).isError, false, "rule revoked");
});

await test("transfer of an unpaid company moves at once; cancelTransfer withdraws one; an expired link is refused", async () => {
  // Beta to Carol, a member of it
  const inv = await tool(owner.token, "members", { action: "invite", email: "carol@example.com", company: "beta" });
  const cc = await sessionCookie("u3");
  await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(cc) });
  const t1 = await tool(owner.token, "members", { action: "transfer", email: "carol@example.com", company: "beta" });
  assert.ok(t1.data.moves, JSON.stringify(t1.data));
  assert.match(t1.data.moves.plan, /^Companies are free: nothing to move\./);
  const c = await tool(owner.token, "members", { action: "cancelTransfer", company: "beta" });
  assert.equal(c.isError, false, JSON.stringify([t1.data, c.data]));
  assert.equal((await call(ORIGIN + new URL(t1.data.url).pathname, { headers: { cookie: cc } })).status, 404, "withdrawn");
  const t2 = await tool(owner.token, "members", { action: "transfer", email: "carol@example.com", company: "beta" });
  main.prepare(`UPDATE company_transfer SET expires_at = ?`).run(Date.now() - 1);
  assert.equal((await call(ORIGIN + new URL(t2.data.url).pathname, { headers: { cookie: cc } })).status, 410);
  main.prepare(`UPDATE company_transfer SET expires_at = ?`).run(Date.now() + 3600_000);
  // The blockers are in the move itself: live payments set up after the
  // page's check, or a real domain bought here, and nothing moves
  const hash = q(`SELECT token_hash FROM company_transfer WHERE company_id = 'c2'`)[0].token_hash;
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, created_at, updated_at) VALUES ('c2', 'live', 'acct_c2', 1, ?, ?)`).run(nowIso, nowIso);
  assert.equal(await completeTransfer(DB, "c2", hash, "u3"), null);
  main.prepare(`DELETE FROM stripe_account WHERE company_id = 'c2'`).run();
  main.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_b', 'beta.com', 'c2', 'u1', 1, 'paid', 0, 0, 0, 0, '{}', ?, ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  assert.equal(await completeTransfer(DB, "c2", hash, "u3"), null);
  main.prepare(`UPDATE domain_registration SET state = 'refunded' WHERE id = 'dr_b'`).run();
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c2'`)[0].user_id, "u1");
  // The check fails closed when it can't read
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); }, all: async () => { throw new Error("D1 down"); } }) }) } as any;
  assert.match((await transferBlockers(broken, "c2"))[0], /couldn't check/);
  // Email on its own domain paused for the old owner (mail-domain.ts): the pause goes with the handover
  main.exec(readFileSync(join(ROOT, "migrations/0109_mail_domain_pause.sql"), "utf8"));
  main.prepare(`INSERT INTO mail_domain_pause (company_id, user_id, paused_at) VALUES ('c2', 'u1', '2026-12-01T07:00:00Z'), ('c1', 'u1', '2026-12-01T07:00:00Z')`).run();
  const done = await takeOver(new URL(t2.data.url).pathname, cc);
  assert.match(await done.text(), /Beta is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c2'`)[0], { user_id: "u3", active: 1 });
  assert.deepEqual(q(`SELECT company_id FROM mail_domain_pause`).map((r: any) => r.company_id), ["c1"], "the handed-over company's pause is cleared");
  main.exec(`DROP TABLE mail_domain_pause`);
});

await test("after a transfer, a failing step is tried twice, then the ops alert names it; the wallet cap stays until the month is closed", async () => {
  main.prepare(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c3', 'u4', 2000, ?)`).run(nowIso);
  let tries = 0;
  mails.length = 0;
  const broken = {
    ...env,
    ADMIN_EMAILS: "ops@example.com",
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => ({ ...COMPANY_DO.get(id), appWalletFinal: async () => (tries++, Promise.reject(new Error("DO down"))) }) }
  };
  const failed = await afterTransfer(broken, "c3", "Dave Co", "u4", { id: "u2", email: "bob@example.com", name: "Bob" });
  assert.equal(tries, 2, "tried twice");
  assert.deepEqual(failed, ["booking the wallet's month", "resetting the wallet cap (skipped: the month isn't closed)"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM wallet_company WHERE company_id = 'c3'`)[0].n, 1, "the cap stays");
  const alert = mails.find((m) => m.to === "ops@example.com");
  assert.ok(alert, "the ops alert went out");
  assert.match(alert!.subject, /Ownership transfer: steps failed for company c3/);
  main.prepare(`DELETE FROM wallet_company WHERE company_id = 'c3'`).run();
});

// ---------- In the client's name (the agency model, migration 0073) ----------
// The transfers above ran before 0073 (the checks as before it). From here
// on: live payments set up through the link emailed to the client
// (onboarded_by_email) and domains with the client as registrant
// (registrant_email) go with the company to that client, and only to them.

main.exec(readFileSync(join(ROOT, "migrations/0073_client_name.sql"), "utf8"));
const inDays = (n: number) => new Date(Date.now() + n * 86400_000).toISOString();

await test("in the client's name: live payments and a domain block anyone but the client's verified email; in the maker's name they block everyone", async () => {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c4', 'u1', 'Gamma', 'gamma', 'describe', ?)`).run(nowIso);
  for (const u of ["u6", "u4", "u5"]) main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c4', ?, 'member', ?)`).run(u, nowIso);
  // Verified by the client through our link (the case of the address doesn't matter)
  main.prepare(
    `INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, charges_enabled, onboarding_for_email, onboarded_by_email, created_at, updated_at) VALUES ('c4', 'live', 'acct_gamma', 1, 1, 'gina@example.com', 'Gina@Example.com', ?, ?)`
  ).run(nowIso, nowIso);
  assert.deepEqual(await transferBlockers(DB, "c4", "u6"), [], "to the client: nothing blocks");
  assert.match((await transferBlockers(DB, "c4", "u4"))[0], /Live payments are in gina@example\.com's name .*signed in with Google as gina@example\.com/);
  assert.match((await transferBlockers(DB, "c4"))[0], /gina@example\.com's name/, "nobody named yet: blocked");
  // An address Google didn't verify never matches
  main.prepare(`UPDATE stripe_account SET onboarded_by_email = 'unverified@example.com' WHERE company_id = 'c4'`).run();
  assert.equal((await transferBlockers(DB, "c4", "u5")).length, 1);
  // Set up in the maker's own name: blocks everyone, the client too
  main.prepare(`UPDATE stripe_account SET onboarding_for_email = NULL, onboarded_by_email = NULL WHERE company_id = 'c4'`).run();
  assert.match((await transferBlockers(DB, "c4", "u6"))[0], /Live payments are in Olive Owner's name .*set them up again in the new owner's name, or ask support/);
  main.prepare(`UPDATE stripe_account SET onboarding_for_email = 'gina@example.com', onboarded_by_email = 'gina@example.com' WHERE company_id = 'c4'`).run();
  // Domains: the client as registrant, with the maker's saved card for renewals
  const reg = (id: string, domain: string, state: string, registrant: string | null) =>
    main
      .prepare(
        `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, registered_at, expires_at, auto_renew, stripe_customer_id, payment_method_id, card_label, registrant_email, created_at, updated_at)
         VALUES (?, ?, 'c4', 'u1', 1, ?, 0, 1000, 1000, 1300, '{}', ?, ?, ?, 1, 'cus_maker', 'pm_maker', 'Visa •••• 4242', ?, ?, ?)`
      )
      .run(id, domain, state, nowIso, nowIso, inDays(100), registrant, nowIso, nowIso);
  reg("dr_g1", "gamma.com", "registered", "gina@example.com");
  assert.deepEqual(await transferBlockers(DB, "c4", "u6"), []);
  assert.match((await transferBlockers(DB, "c4", "u4")).join("\n"), /gamma\.com is registered in gina@example\.com's name/);
  reg("dr_g2", "gamma.shop", "paid", "gina@example.com");
  assert.match((await transferBlockers(DB, "c4", "u6")).join("\n"), /gamma\.shop is still being bought/);
  main.prepare(`UPDATE domain_registration SET state = 'refunded' WHERE id = 'dr_g2'`).run();
  reg("dr_g3", "gamma-maker.com", "registered", null);
  assert.match((await transferBlockers(DB, "c4", "u6")).join("\n"), /gamma-maker\.com is registered in Olive Owner's name .*a registrant change goes through support/);
  main.prepare(`UPDATE domain_registration SET state = 'transferred_out' WHERE id = 'dr_g3'`).run();
  assert.deepEqual(await transferBlockers(DB, "c4", "u6"), []);
});

await test("in the client's name: the transfer to the client keeps live payments and the domain; the maker's card goes; both hear what renews where", async () => {
  // Proposed to someone else: refused, it isn't theirs
  const wrong = await tool(owner.token, "members", { action: "transfer", email: "dave@example.com", company: "gamma" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.data.blockers.join("\n"), /gina@example\.com's name/);
  const r = await tool(owner.token, "members", { action: "transfer", email: "gina@example.com", company: "gamma" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.match(r.data.moves.payments, /in their name already .*nothing changes at Stripe/);
  assert.match(r.data.moves.domains, /^gamma\.com: registered in their name.*usage wallet.*yours is no longer charged/);
  // The move checks again: live payments now in the maker's name stop it
  const hash = q(`SELECT token_hash FROM company_transfer WHERE company_id = 'c4'`)[0].token_hash;
  main.prepare(`UPDATE stripe_account SET onboarded_by_email = NULL WHERE company_id = 'c4'`).run();
  assert.equal(await completeTransfer(DB, "c4", hash, "u6"), null);
  main.prepare(`UPDATE stripe_account SET onboarded_by_email = 'gina@example.com' WHERE company_id = 'c4'`).run();
  const cookie = await sessionCookie("u6");
  const path = new URL(r.data.url).pathname;
  const page = await (await call(ORIGIN + path, { headers: { cookie } })).text();
  assert.match(page, /Live payments are in your name already/);
  assert.match(page, /gamma\.com: registered in your name/);
  mails.length = 0;
  const done = await takeOver(path, cookie);
  assert.match(await done.text(), /Gamma is yours/);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c4'`)[0].user_id, "u6");
  assert.deepEqual(q(`SELECT account_id, onboarded_by_email FROM stripe_account WHERE company_id = 'c4' AND mode = 'live'`), [{ account_id: "acct_gamma", onboarded_by_email: "gina@example.com" }], "nothing changes at Stripe");
  assert.deepEqual(q(`SELECT user_id, handed_over_from, payment_method_id, stripe_customer_id, card_label FROM domain_registration WHERE id = 'dr_g1'`)[0], {
    user_id: "u6",
    handed_over_from: "u1",
    payment_method_id: null,
    stripe_customer_id: null,
    card_label: null
  });
  assert.deepEqual(q(`SELECT user_id, payment_method_id FROM domain_registration WHERE id = 'dr_g3'`)[0], { user_id: "u1", payment_method_id: "pm_maker" }, "a domain no longer here stays as it was");
  const ask = mails.find((m) => m.to === "gina@example.com");
  assert.ok(ask, JSON.stringify(mails.map((m) => m.to)));
  assert.equal(ask!.subject, "Gamma: your domain renewals");
  // Bought before 8 Dec (no margin of its own): + $3 if charged before 1 Feb 2027, + 10% from then (domain-sales.ts nextRenewalPriceCents)
  assert.match(ask!.text, /- gamma\.com: ends \d{4}-\d{2}-\d{2}; \$1[13]\.00 from your wallet on \d{4}-\d{2}-\d{2}/);
  assert.match(ask!.text, /Keep a card with auto-recharge on your billing page before \d{4}-\d{2}-\d{2}, so the wallet has it: https:\/\/openpolsia\.com\/billing/);
  const old = mails.find((m) => m.to === "owner@example.com");
  assert.match(old!.text, /gamma\.com renews from their wallet from now on: yours is no longer charged for it\./);
});

await test("in the client's name: an unfinished onboarding sent to the new owner stays theirs; one sent to someone else goes with its link", async () => {
  const setup = (company: string, sentTo: string) => {
    main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'u1', ?, ?, 'describe', ?)`).run(company, company, company, nowIso);
    main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES (?, 'u6', 'member', ?)`).run(company, nowIso);
    main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, onboarding_for_email, created_at, updated_at) VALUES (?, 'live', ?, 0, ?, ?, ?)`).run(company, `acct_${company}`, sentTo, nowIso, nowIso);
    main.prepare(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`).run(`h_${company}`, company, sentTo, nowIso, Date.now() + 86400_000);
    main.prepare(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES (?, ?, 'u1', 'u6', ?, ?)`).run(company, `t_${company}`, nowIso, Date.now() + 86400_000);
  };
  setup("c5", "gina@example.com");
  setup("c6", "someone@example.com");
  main.exec(readFileSync(join(ROOT, "migrations/0205_company_card.sql"), "utf8"));
  main.exec(`INSERT INTO company_card (company_id, user_id, stripe_customer_id, payment_method_id, card_label, chosen_at, created_at, updated_at) VALUES ('c5', 'u1', 'cus_c5', 'pm_c5', 'Visa', 'x', 'x', 'x')`);
  assert.ok(await completeTransfer(DB, "c5", "t_c5", "u6"));
  assert.deepEqual(q(`SELECT 1 FROM company_card`), [], "the old owner's card and billing details don't go along");
  assert.ok(await completeTransfer(DB, "c6", "t_c6", "u6"));
  assert.deepEqual(q(`SELECT company_id FROM stripe_account WHERE company_id IN ('c5', 'c6') AND mode = 'live'`), [{ company_id: "c5" }]);
  assert.deepEqual(q(`SELECT company_id FROM stripe_setup_link WHERE company_id IN ('c5', 'c6')`), [{ company_id: "c5" }]);
});

// ---------- The handover in one step: invite with role owner ----------
// Hank and Ivy have no part in any company yet. Delta and Echo are handed
// over, Foxtrot for withdrawing. Bob is an
// admin of Delta, Carol a member of Delta and Foxtrot.

for (const [id, email, name] of [["u7", "hank@example.com", "Hank"], ["u8", "ivy@example.com", "Ivy"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, nowIso, nowIso);
}
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c7', 'u1', 'Delta', 'delta', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c8', 'u1', 'Echo', 'echo', 'describe', ?)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c9', 'u1', 'Foxtrot', 'foxtrot', 'describe', ?)`).run(nowIso);
main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c7', 'u2', 'admin', ?), ('c7', 'u3', 'member', ?), ('c9', 'u3', 'member', ?)`).run(nowIso, nowIso, nowIso);
// The daily limits are checked above; here they'd only be in the way
main.prepare(`DELETE FROM daily_cap WHERE kind LIKE 'team_%'`).run();
const ivy = connect("u8");
const ownerHash = (company: string) => q(`SELECT token_hash FROM company_invite WHERE company_id = ? AND role = 'owner' AND accepted_at IS NULL AND revoked_at IS NULL`, company)[0]?.token_hash;
const ownerOf = (company: string) => q(`SELECT user_id FROM "company" WHERE id = ?`, company)[0].user_id;
let hankInvite = "";
let ivyInvite = "";

await test("owner invite: only the owner; the answer and list say \"invited as owner (handover)\"; the email says what moves", async () => {
  for (const who of [bob, carol]) {
    const r = await tool(who.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "delta" });
    assert.equal(r.isError, true);
    assert.match(r.data.error, /Only the owner hands "Delta" over/);
  }
  assert.match((await tool(owner.token, "members", { action: "role", email: "bob@example.com", role: "owner", company: "delta" })).data.error, /To make them the owner: transfer/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'c7'`)[0].n, 0);
  mails.length = 0;
  const r = await tool(owner.token, "members", { action: "invite", email: "Hank@Example.com", role: "owner", company: "delta" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.invited, "hank@example.com");
  assert.equal(r.data.role, "invited as owner (handover)");
  assert.match(r.data.url, new RegExp(`^${ORIGIN}${INVITE_PATH}opiv_[A-Za-z0-9_-]{43}$`));
  hankInvite = r.data.url;
  assert.match(r.data.moves.plan, /^Companies are free: nothing to move\./);
  assert.match(r.data.moves.wallet, /the new owner's wallet pays its phone and app usage/);
  assert.match(r.data.moves.payments, /^Test mode stays\. Live payments are set up by the new owner/);
  assert.match(r.data.moves.you, /^The new owner chooses on that page whether you stay as an admin\. If not, you leave the team when they accept/);
  assert.match(r.data.note, /Only hank@example\.com can accept it \(signed in with Google or a sign-in link we email them\); then they own "Delta" at once, and choose whether you stay as an admin\./);
  // The owner heard of the handover their AI asked for (before they confirmed it)
  assert.equal(mails[0].to, "owner@example.com");
  assert.equal(mails[0].subject, "Hand Delta over to hank@example.com?");
  mails.shift();
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "hank@example.com");
  assert.equal(mails[0].subject, "Olive Owner wants to hand Delta over to you");
  assert.ok(mails[0].text.includes(hankInvite), "the email has the link");
  assert.match(mails[0].text, /What moves to you:\n- Its apps, documents, email, domains, files and repos stay as they are\./);
  assert.match(mails[0].text, /\n- Companies are free\. From now on you pay for what it uses \(above the free allowance\)\. You need no card to take it over: add one later, if you want something that needs it\./);
  assert.doesNotMatch(mails[0].text, /billing|Until you add a card/, "nothing of it needs a card: none is asked for");
  assert.match(mails[0].text, /\n- Usage so far is paid from Olive Owner's wallet; the rest of this month runs on the included amount only\. From next month your wallet pays its phone and app usage above what's included\./);
  assert.match(mails[0].text, /\n- Live payments: you set them up in your own name/);
  assert.match(mails[0].text, /\n- You choose whether Olive Owner stays as an admin to help\./);
  assert.match(mails[0].text, /Sign in as hank@example\.com with Google, or get a sign-in link by email on the page\. The link works 7 days\. Nothing changes until you accept\. Reply to this email to reach Olive Owner\./);
  assert.match(mails[0].text, /\n\nSent by OpenPolsia for Olive Owner$/);
  assert.doesNotMatch(mails[0].html!, /<img|<table/, "a plain letter");
  const list = await tool(owner.token, "members", { action: "list", company: "delta" });
  assert.deepEqual(list.data.invites.map((i: any) => [i.email, i.role]), [["hank@example.com", "invited as owner (handover)"]]);
  assert.equal(list.data.seats.used, 3, "it takes a seat: the old owner may stay as an admin");
  assert.ok(notes.some((n) => n.company === "c7" && n.text === "owner@example.com invited hank@example.com as the owner (handover)."));
  assert.equal(ownerOf("c7"), "u1", "nothing moved");
});

await test("owner invite: one handover at a time; a member's invite can't replace it; the same email again replaces it", async () => {
  assert.match((await tool(owner.token, "members", { action: "invite", email: "ivy@example.com", role: "owner", company: "delta" })).data.error, /An owner invite to hank@example\.com is open: one handover at a time/);
  assert.match((await tool(owner.token, "members", { action: "transfer", email: "bob@example.com", company: "delta" })).data.error, /An owner invite to hank@example\.com is open/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "bob@example.com", role: "owner", company: "delta" })).data.error, /An owner invite to hank@example\.com is open/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer WHERE company_id = 'c7'`)[0].n, 0);
  assert.match((await tool(bob.token, "members", { action: "invite", email: "hank@example.com", company: "delta" })).data.error, /hank@example\.com has an owner invite open/);
  // The statements hold it too (two calls at once)
  assert.equal(await insertInvite(DB, { id: "inv_x", tokenHash: "h_x", companyId: "c7", email: "ivy@example.com", role: "owner", invitedBy: "u1" }), false);
  assert.equal(await insertInvite(DB, { id: "inv_y", tokenHash: "h_y", companyId: "c7", email: "hank@example.com", role: "member", invitedBy: "u2" }), false);
  assert.equal(await insertInvite(DB, { id: "inv_z", tokenHash: "h_z", companyId: "c8", email: "ivy@example.com", role: "owner", invitedBy: "u2" }), false, "only by the owner");
  assert.equal(await insertTransfer(DB, { companyId: "c7", tokenHash: "h_t", fromUser: "u1", toUser: "u2" }), false);
  assert.equal(ownerHash("c7") !== undefined && q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'c7' AND revoked_at IS NULL`)[0].n, 1);
  // An admin can't withdraw it
  assert.match((await tool(bob.token, "members", { action: "revoke", email: "hank@example.com", company: "delta" })).data.error, /Only the owner withdraws an owner invite/);
  // The same email again: a new link; the old one works no more
  const again = await tool(owner.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "delta" });
  assert.equal(again.isError, false, JSON.stringify(again.data));
  const old = await call(ORIGIN + new URL(hankInvite).pathname, { headers: { cookie: await sessionCookie("u7") } });
  assert.equal(old.status, 410);
  hankInvite = again.data.url;
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'c7' AND role = 'owner' AND revoked_at IS NULL`)[0].n, 1);
});

await test("owner invite: another account, an email Google didn't verify, or the member's Join can't take it", async () => {
  const path = new URL(hankInvite).pathname;
  const hash = ownerHash("c7");
  const carolCookie = await sessionCookie("u3");
  const page = await call(ORIGIN + path, { headers: { cookie: carolCookie } });
  assert.equal(page.status, 403);
  assert.match(await page.text(), /This invite is for h\*\*\*@example\.com/);
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: sameSite(carolCookie) })).status, 403);
  // The batch checks the email itself, whatever the page did
  assert.equal(await completeOwnerInvite(DB, hash, "u3"), null);
  assert.equal(await acceptInvite(DB, hash, { id: "u7" }), false, "never as a member");
  main.prepare(`UPDATE "user" SET emailVerified = 0 WHERE id = 'u7'`).run();
  const unverified = await call(ORIGIN + path, { headers: { cookie: await sessionCookie("u7") } });
  assert.equal(unverified.status, 403);
  assert.match(await unverified.text(), /Email not verified/);
  assert.equal(await completeOwnerInvite(DB, hash, "u7"), null);
  main.prepare(`UPDATE "user" SET emailVerified = 1 WHERE id = 'u7'`).run();
  assert.equal(ownerOf("c7"), "u1");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id IN ('u7', 'u1') AND company_id = 'c7'`)[0].n, 0);
});

await test("owner invite: an expired link does nothing", async () => {
  const hash = ownerHash("c7");
  main.prepare(`UPDATE company_invite SET expires_at = ? WHERE token_hash = ?`).run(Date.now() - 1, hash);
  const page = await call(ORIGIN + new URL(hankInvite).pathname, { headers: { cookie: await sessionCookie("u7") } });
  assert.equal(page.status, 410);
  assert.match(await page.text(), /Invite expired/);
  assert.equal(await completeOwnerInvite(DB, hash, "u7"), null);
  assert.equal(ownerOf("c7"), "u1");
  assert.equal((await tool(owner.token, "members", { action: "list", company: "delta" })).data.invites, undefined, "not open anymore");
  main.prepare(`UPDATE company_invite SET expires_at = ? WHERE token_hash = ?`).run(Date.now() + 86400_000, hash);
});

await test("owner invite: live payments or a domain in someone else's name block it: the invite, the page and the move", async () => {
  // In the maker's own name: the invite itself is refused
  main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, details_submitted, charges_enabled, created_at, updated_at) VALUES ('c8', 'live', 'acct_echo', 1, 1, ?, ?)`).run(nowIso, nowIso);
  const r = await tool(owner.token, "members", { action: "invite", email: "ivy@example.com", role: "owner", company: "echo" });
  assert.equal(r.isError, true);
  assert.match(r.data.blockers[0], /Live payments are in Olive Owner's name/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'c8'`)[0].n, 0);
  // Verified in the client's name (her email; she has an account, or not): fine, they come along
  main.prepare(`UPDATE stripe_account SET onboarding_for_email = 'ivy@example.com', onboarded_by_email = 'ivy@example.com' WHERE account_id = 'acct_echo'`).run();
  const ok = await tool(owner.token, "members", { action: "invite", email: "ivy@example.com", role: "owner", company: "echo" });
  assert.equal(ok.isError, false, JSON.stringify(ok.data));
  assert.match(ok.data.moves.payments, /Live payments are in their name already/);
  assert.match(ok.data.moves.plan, /^Companies are free: nothing to move\./);
  assert.match(mails.at(-1)!.text, /- Live payments are in your name already/);
  ivyInvite = ok.data.url;
  // A domain bought in the maker's name after the invite: the page and the move stop
  main.prepare(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, sandbox, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES ('dr_e', 'echo.com', 'c8', 'u1', 1, 'registered', 0, 0, 0, 0, '{}', ?, ?, ?)`
  ).run(nowIso, nowIso, nowIso);
  const cookie = await sessionCookie("u8");
  const page = await call(ORIGIN + new URL(ivyInvite).pathname, { headers: { cookie } });
  assert.equal(page.status, 409);
  assert.match(await page.text(), /echo\.com is registered in Olive Owner(&#39;|')s name/);
  assert.equal(await completeOwnerInvite(DB, ownerHash("c8"), "u8"), null);
  assert.equal(ownerOf("c8"), "u1");
  main.prepare(`UPDATE domain_registration SET state = 'transferred_out' WHERE id = 'dr_e'`).run();
});

await test("owner invite accepted: the company moves at once; she owns it, the inviter is an admin, the invite is used", async () => {
  const path = new URL(ivyInvite).pathname;
  const cookie = await sessionCookie("u8");
  const page = await call(ORIGIN + path, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Take over Echo\?/);
  assert.match(html, /owner@example\.com hands it over to you, ivy@example\.com\./);
  assert.match(html, /Companies are free\. From now on you pay for what it uses/);
  assert.match(html, /Live payments are in your name already/);
  assert.match(html, /<button type="submit" class="primary">Take over Echo<\/button>/);
  mails.length = 0;
  owners.length = 0;
  walletFinals.length = 0;
  const done = await takeOver(path, cookie);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Echo is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c8'`)[0], { user_id: "u8", active: 1 });
  assert.deepEqual(q(`SELECT user_id, role, invited_by FROM company_member WHERE company_id = 'c8'`), [{ user_id: "u1", role: "admin", invited_by: "u8" }]);
  const inv = q(`SELECT accepted_by, accepted_at, revoked_at FROM company_invite WHERE company_id = 'c8' AND role = 'owner'`);
  assert.equal(inv.length, 1);
  assert.equal(inv[0].accepted_by, "u8");
  assert.ok(inv[0].accepted_at && !inv[0].revoked_at);
  assert.deepEqual(q(`SELECT account_id FROM stripe_account WHERE company_id = 'c8' AND mode = 'live'`), [{ account_id: "acct_echo" }], "live payments in her name stay on");
  // The steps after the batch, as after a transfer
  assert.deepEqual(owners, [{ company: "c8", email: "ivy@example.com" }]);
  assert.deepEqual(walletFinals, ["c8"]);
  assert.ok(mails.some((m) => m.to === "owner@example.com" && m.subject === "Echo is ivy@example.com's now"));
  assert.ok(notes.some((n) => n.company === "c8" && n.text === "owner@example.com handed the company over to ivy@example.com; they are an admin now."));
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = 'c8' AND action = 'transfer.accept' AND actor_id = 'u8' AND detail LIKE '%"invite":true,"stays":true%'`)[0].n, 1);
  // Used: once
  assert.equal(await completeOwnerInvite(DB, ownerHash("c8") ?? "none", "u8"), null);
  assert.match(await (await call(ORIGIN + path, { headers: { cookie } })).text(), /You&#39;re in Echo|You're in Echo/);
  // Her agent has the owner's rights; Olive's an admin's
  doCalls.length = 0;
  assert.equal((await tool(ivy.token, "stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds", company: "echo" })).isError, false);
  assert.equal(doCalls[0].caller.role, "owner");
  assert.match((await tool(owner.token, "stripeWrite", { mode: "live", method: "POST", path: "/v1/refunds", company: "echo" })).data.error, /needs the owner/);
  assert.equal((await tool(owner.token, "members", { action: "list", company: "echo" })).data.you, "admin");
});

await test("owner invite: one failing step moves nothing; the click moves it all at once", async () => {
  const path = new URL(hankInvite).pathname;
  const cookie = await sessionCookie("u7");
  const hash = ownerHash("c7");
  assert.match(await (await call(ORIGIN + path, { headers: { cookie } })).text(), /<button type="submit" class="primary">Take over Delta<\/button>/);
  // An old transfer of Olive's (expired) goes with the handover
  main.prepare(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c7', 'h_old', 'u1', 'u2', ?, ?)`).run(nowIso, Date.now() - 1);
  // One statement of the batch fails: nothing at all moved
  main.exec(`ALTER TABLE stripe_account_attempt RENAME TO stripe_account_attempt_x`);
  const failed = await takeOver(path, cookie);
  main.exec(`ALTER TABLE stripe_account_attempt_x RENAME TO stripe_account_attempt`);
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /nothing moved/);
  assert.equal(ownerOf("c7"), "u1");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c7' AND user_id = 'u1'`)[0].n, 0);
  assert.equal(ownerHash("c7"), hash, "the invite is still open");
  const done = await takeOver(path, cookie);
  assert.match(await done.text(), /Delta is yours/);
  assert.deepEqual(q(`SELECT user_id, active FROM "company" WHERE id = 'c7'`)[0], { user_id: "u7", active: 1 });
  assert.deepEqual(q(`SELECT user_id, role FROM company_member WHERE company_id = 'c7' ORDER BY user_id`), [
    { user_id: "u1", role: "admin" },
    { user_id: "u2", role: "admin" },
    { user_id: "u3", role: "member" }
  ]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_transfer WHERE company_id = 'c7'`)[0].n, 0);
  assert.equal(await completeOwnerInvite(DB, hash, "u7"), null, "once");
});

await test("owner invite to someone in the team: a transfer; revoke with their email cancels it; cancelTransfer withdraws an owner invite; a changed owner withdraws it", async () => {
  const r = await tool(owner.token, "members", { action: "invite", email: "carol@example.com", role: "owner", company: "foxtrot" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.proposed, "carol@example.com");
  assert.match(r.data.already, /carol@example\.com is in the team already \(member\): this is a transfer\./);
  assert.match(r.data.url, new RegExp(`^${ORIGIN}${TRANSFER_PATH}opxf_`));
  assert.ok(r.data.moves.plan);
  assert.equal((await tool(owner.token, "members", { action: "list", company: "foxtrot" })).data.transfer.to, "carol@example.com");
  assert.match((await tool(owner.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "foxtrot" })).data.error, /A transfer to carol@example\.com waits: one handover at a time/);
  assert.match((await tool(owner.token, "members", { action: "invite", email: "owner@example.com", role: "owner", company: "foxtrot" })).data.error, /You own it already/);
  const rv = await tool(owner.token, "members", { action: "revoke", email: "carol@example.com", company: "foxtrot" });
  assert.equal(rv.isError, false, JSON.stringify(rv.data));
  assert.equal(rv.data.cancelled, "transfer");
  assert.equal((await call(ORIGIN + new URL(r.data.url).pathname, { headers: { cookie: await sessionCookie("u3") } })).status, 404);
  // An owner invite: cancelTransfer withdraws it, as revoke does
  const inv = await tool(owner.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "foxtrot" });
  assert.equal(inv.isError, false, JSON.stringify(inv.data));
  assert.equal((await tool(owner.token, "members", { action: "cancelTransfer", company: "foxtrot" })).isError, false);
  const gone = await call(ORIGIN + new URL(inv.data.url).pathname, { headers: { cookie: await sessionCookie("u7") } });
  assert.equal(gone.status, 410);
  assert.match(await gone.text(), /Invite withdrawn/);
  const inv2 = await tool(owner.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "foxtrot" });
  const rv2 = await tool(owner.token, "members", { action: "revoke", email: "hank@example.com", company: "foxtrot" });
  assert.equal(rv2.isError, false, JSON.stringify(rv2.data));
  assert.equal(rv2.data.role, "invited as owner (handover)");
  assert.equal((await call(ORIGIN + new URL(inv2.data.url).pathname, { headers: { cookie: await sessionCookie("u7") } })).status, 410);
  assert.match((await tool(owner.token, "members", { action: "cancelTransfer", company: "foxtrot" })).data.error, /No handover waits/);
  // Its inviter no longer the owner: withdrawn, also in the batch
  const inv3 = await tool(owner.token, "members", { action: "invite", email: "hank@example.com", role: "owner", company: "foxtrot" });
  assert.equal(inv3.isError, false, JSON.stringify(inv3.data));
  main.prepare(`UPDATE "company" SET user_id = 'u4' WHERE id = 'c9'`).run();
  const page = await call(ORIGIN + new URL(inv3.data.url).pathname, { headers: { cookie: await sessionCookie("u7") } });
  assert.equal(page.status, 410);
  assert.match(await page.text(), /no longer owns this company/);
  assert.equal(await completeOwnerInvite(DB, ownerHash("c9"), "u7"), null);
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'c9'`).run();
  assert.equal(ownerOf("c9"), "u1");
});

// ---------- The handover's page: the terms, and whether the old owner stays ----------

const termsOf = (userId: string) => q(`SELECT version_id, status, how FROM user_terms WHERE user_id = ? ORDER BY version_id`, userId);
main.prepare(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES ('2026-12-01', '2026-12-01T00:00:00.000Z', 'x', 'y', ?), ('2099-01-01', '2099-01-01T00:00:00.000Z', 'x', 'y', ?)`).run(nowIso, nowIso);
for (const [id, email, name] of [["u130", "maker@example.com", "Mia Maker"], ["u131", "noor@example.com", "Noor"]]) {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, nowIso, nowIso);
}
const maker = connect("u130");
/** Mia's company, handed to Noor: by an owner invite, or (a member already) a transfer. The page's path */
async function handedOver(id: string, slug: string, way: "invite" | "transfer" = "invite", from = maker): Promise<string> {
  const by = q(`SELECT user_id FROM mcp_grant WHERE id = ?`, from.grant)[0].user_id;
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`).run(id, by, slug, slug, nowIso);
  if (way === "transfer") main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES (?, 'u131', 'member', ?)`).run(id, nowIso);
  const r = await tool(from.token, "members", way === "invite" ? { action: "invite", email: "noor@example.com", role: "owner", company: slug } : { action: "transfer", email: "noor@example.com", company: slug });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  return new URL(r.data.url).pathname;
}
const teamOf = (id: string) => q(`SELECT user_id, role FROM company_member WHERE company_id = ? ORDER BY user_id`, id);

let golf = "";
await test("takeover page: the line about the terms under the button and the box unticked; a POST without that line's field (an older page, another button) moves nothing and stores nothing", async () => {
  const path = (golf = await handedOver("c30", "golf"));
  const cookie = await sessionCookie("u131");
  const html = await (await call(ORIGIN + path, { headers: { cookie } })).text();
  assert.match(html, /<input type="hidden" name="agreed" value="1"><label class="tick"><input type="checkbox" name="stays" value="1"><span>maker@example\.com may stay as an admin to help\. You can remove them any time\.<\/span><\/label><p class="muted">If not, they leave the team\.<\/p>/);
  assert.match(html, /<p class="agree">By taking it over you accept our <a href="\/terms" target="_blank" rel="noopener">Terms<\/a> and confirm you're 18\+\. · <a href="\/privacy"[^>]*>Privacy policy<\/a><\/p>/);
  assert.doesNotMatch(html, /checked/);
  assert.doesNotMatch(html, /stays as an admin/);
  for (const body of ["", "stays=1", "intent=google", "agreed=0"]) {
    const res = await call(ORIGIN + path, { method: "POST", headers: sameSite(cookie), body });
    assert.equal(res.status, 200, body);
    assert.match(await res.text(), /Take over golf\?[^]*name="stays"/, "the page again: " + body);
  }
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: { ...sameSite(cookie), "sec-fetch-site": "cross-site" }, body: "agreed=1" })).status, 403);
  assert.equal(ownerOf("c30"), "u130", "nothing moved");
  assert.deepEqual(termsOf("u131"), [], "nothing accepted");
  // The acceptance can't be stored: nothing moves
  main.exec(`ALTER TABLE user_terms RENAME TO user_terms_away`);
  const failed = await takeOver(path, cookie, false);
  main.exec(`ALTER TABLE user_terms_away RENAME TO user_terms`);
  assert.equal(failed.status, 503);
  assert.equal(ownerOf("c30"), "u130");
});

await test("takeover, not ticked: the old owner is out of the team in the same step, with what a removal does; the new owner's acceptance is stored; the page said what stops", async () => {
  const path = golf;
  // Told about the version in force by a notice, never accepted it
  main.prepare(`INSERT INTO user_terms (user_id, version_id, status, how, notice_id, at) VALUES ('u131', '2026-12-01', 'notified', 'notice', 'n1', ?)`).run(nowIso);
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, connected_at, updated_at, grant_id, owner_kind) VALUES ('c30', 'x', '7', 'h', 'n', 'x', ?, ?, ?, 'founder'), ('c30', 'bluesky', 'did:other', 'h', 'n', 'x', ?, ?, 'someone', 'founder')`).run(nowIso, nowIso, maker.grant, nowIso, nowIso);
  const cookie = await sessionCookie("u131");
  assert.match(await (await call(ORIGIN + path, { headers: { cookie } })).text(), /If not, they leave the team: their social accounts \(X\) stop\./);
  mails.length = 0;
  linksOff.length = 0;
  const done = await takeOver(path, cookie, false);
  const text = await done.text();
  assert.match(text, /golf is yours/);
  assert.match(text, /maker@example\.com left the team; repo links and preview addresses from before stopped/);
  assert.equal(ownerOf("c30"), "u131");
  assert.deepEqual(teamOf("c30"), [], "the old owner isn't in it");
  assert.deepEqual(termsOf("u131"), [{ version_id: "2026-12-01", status: "accepted", how: "takeover" }], "notified became accepted; a later version isn't touched");
  assert.deepEqual(q(`SELECT account_id FROM social_account WHERE company_id = 'c30'`).map((x) => x.account_id), ["did:other"], "theirs disconnected, another's stays");
  assert.deepEqual(linksOff, [{ company: "c30", previews: true }], "repo links and preview addresses");
  assert.match((await tool(maker.token, "listFiles", { company: "golf" })).data.error ?? "", /golf|company/i, "their AI no longer reaches it");
  const mail = mails.find((m) => m.to === "maker@example.com")!;
  assert.match(mail.text, /You're no longer in its team/);
  assert.doesNotMatch(mail.text, /an admin/);
  assert.ok(notes.some((n) => n.company === "c30" && n.text === "maker@example.com handed the company over to noor@example.com; they left the team."));
  assert.equal(JSON.parse(q(`SELECT detail FROM company_audit WHERE company_id = 'c30' AND action = 'transfer.accept'`)[0].detail).stays, false);
});

await test("takeover of a member's transfer, ticked: the old owner stays as an admin with their accounts and links; an acceptance from before stays as it was", async () => {
  const path = await handedOver("c31", "hotel", "transfer");
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, connected_at, updated_at, grant_id, owner_kind) VALUES ('c31', 'x', '8', 'h', 'n', 'x', ?, ?, ?, 'founder')`).run(nowIso, nowIso, maker.grant);
  const before = q(`SELECT * FROM user_terms WHERE user_id = 'u131'`);
  linksOff.length = 0;
  const done = await takeOver(path, await sessionCookie("u131"), true);
  assert.doesNotMatch(await done.text(), /left the team/);
  assert.deepEqual([ownerOf("c31"), teamOf("c31")], ["u131", [{ user_id: "u130", role: "admin" }]]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM social_account WHERE company_id = 'c31'`)[0].n, 1);
  assert.deepEqual(linksOff, []);
  assert.deepEqual(q(`SELECT * FROM user_terms WHERE user_id = 'u131'`), before);
});

await test("takeover of a member's transfer, not ticked: the old owner leaves, the rest of the team stays", async () => {
  const path = await handedOver("c32", "india", "transfer");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c32', 'u3', 'member', ?)`).run(nowIso);
  assert.equal((await takeOver(path, await sessionCookie("u131"), false)).status, 200);
  assert.deepEqual([ownerOf("c32"), teamOf("c32")], ["u131", [{ user_id: "u3", role: "member" }]]);
});

await test("takeover: the activity's row is in the same step as the move: what the old owner put live stays the owner's after they left; no row, no move", async () => {
  const path = await handedOver("c35", "mike", "transfer");
  const cookie = await sessionCookie("u131");
  const live = new Date(Date.now() - 60_000).toISOString();
  main.prepare(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, 'c35', ?, 'Claude', 'promoteApp', '{"app":"site"}', 1, 10)`).run(live, maker.grant);
  // The row can't be written: nothing moves
  main.exec(`CREATE TRIGGER no_audit BEFORE INSERT ON company_audit WHEN NEW.action = 'transfer.accept' BEGIN SELECT RAISE(ABORT, 'audit down'); END`);
  const failed = await takeOver(path, cookie, false);
  main.exec(`DROP TRIGGER no_audit`);
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /nothing moved/);
  assert.equal(ownerOf("c35"), "u130");
  // The page's answer is all that runs (what comes after it is cut off): the row is there
  const { waitUntil } = ctx;
  (ctx as any).waitUntil = () => {};
  const done = await takeOver(path, cookie, false);
  (ctx as any).waitUntil = waitUntil;
  assert.equal(done.status, 200);
  assert.deepEqual([ownerOf("c35"), teamOf("c35")], ["u131", []]);
  const rows = q(`SELECT actor_id, actor_label, via, detail, ok FROM company_audit WHERE company_id = 'c35' AND action = 'transfer.accept'`);
  assert.deepEqual(rows, [{ actor_id: "u131", actor_label: "noor@example.com", via: "link", detail: JSON.stringify({ from: "u130", stays: false }), ok: 1 }], "once");
  const [call] = await makerCalls(DB, "c35");
  assert.equal(call.trusted, true, "put live by the owner of then: it keeps its secrets and live key");
});

await test("takeover page and email: keys on the old owner's own account and a phone that may ring them are said, only when there are any", async () => {
  const path = await handedOver("c36", "november");
  const cookie = await sessionCookie("u131");
  const page = async () => (await (await call(ORIGIN + path, { headers: { cookie } })).text()).replaceAll("&#39;", "'");
  assert.match(await page(), /repos stay as they are\.<\/li><li>Companies are free/);
  for (const m of ["0100_account_secrets", "0080_phone"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  main.prepare(`INSERT INTO account_secret (user_id, name, value_enc, created_at, updated_at) VALUES ('u130', 'OPENAI_KEY', 'x', ?, ?)`).run(nowIso, nowIso);
  main.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN1', 'c36', '+31970', 'NL', 'mobile', 1, ?, ?, ?)`).run(nowIso, nowIso, nowIso);
  const html = await page();
  assert.match(html, /repos stay as they are; keys on maker@example\.com's own account stop working in its apps\.<\/li><li>Calls to its phone may still ring maker@example\.com's mobile: ask your AI to change it\.<\/li>/);
  assert.doesNotMatch(html, /OPENAI_KEY/);
  main.exec(`DROP TABLE phone_number; DROP TABLE phone_account; DROP TABLE phone_usage_day; DROP TABLE phone_compliance`);
});

await test("takeover without a card: a company with a phone, email on its own domain and apps that need one moves at once; the page and the email say what pauses; then on to their own AI", async () => {
  for (const m of ["0080_phone", "0026_mail_domain", "0064_mail_domains", "0030_company_usage"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const path = await handedOver("c38", "papa");
  const cookie = await sessionCookie("u131");
  const page = async () => (await (await call(ORIGIN + path, { headers: { cookie } })).text()).replaceAll("&#39;", "'");
  // A page alone, looked at: its CPU is no reason for a card
  main.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c38', ?, 'site', 'cpu_ms', 152)`).run(nowIso.slice(0, 7));
  const plain = await page();
  assert.match(plain, /You need no card to take it over/);
  assert.match(plain, /<button type="submit" class="primary">Take over papa<\/button>/);
  assert.doesNotMatch(plain, /Until you add a card|\/billing/);
  // What needs one: named, and still no card asked for
  needCard.c38 = [{ app: "site", pages: false }];
  assert.ok((await page()).includes("<li>Until you add a card, this pauses: the website.</li>"), "a website its code renders stops whole");
  needCard.c38 = [{ app: "crm", pages: false }, { app: "site", pages: true }];
  main.prepare(`INSERT INTO company_usage (company_id, month, app, metric, amount) VALUES ('c38', ?, 'crm', 'fetches', 3)`).run(nowIso.slice(0, 7));
  main.prepare(`INSERT INTO phone_number (sid, company_id, number, country, type, monthly_micros, paid_until, created_at, updated_at) VALUES ('PN8', 'c38', '+31971', 'NL', 'mobile', 1, ?, ?, ?)`).run(nowIso, nowIso, nowIso);
  main.prepare(`INSERT INTO mail_domain (domain, company_id, created_at) VALUES ('papa.example', 'c38', ?)`).run(nowIso);
  const said = "Until you add a card, this pauses: the website's forms and sign-in (its pages stay up), the app crm, what its apps fetch from other sites, its phone and email on papa.example. After 14 days without one, the phone number is given up for good and that email is removed.";
  const html = await page();
  assert.ok(html.includes(`<li>${said}</li>`), html);
  assert.match(html, /<button type="submit" class="primary">Take over papa<\/button>/);
  mails.length = 0;
  const again = await tool(maker.token, "members", { action: "invite", email: "noor@example.com", role: "owner", company: "papa" });
  assert.equal(again.isError, false, JSON.stringify(again.data));
  assert.ok(mails.find((m) => m.to === "noor@example.com")!.text.includes(`\n- ${said}\n`), "the email too");
  assert.ok(again.data.moves.withoutCard.includes(said), "and the old owner's AI");
  // With a card: nothing pauses
  setPaid(main, "u131");
  const carded = await tool(maker.token, "members", { action: "invite", email: "noor@example.com", role: "owner", company: "papa" });
  assert.deepEqual(carded.data.moves, again.data.moves, "the old owner doesn't learn whether they have a card");
  const now = new URL(carded.data.url).pathname;
  assert.doesNotMatch(await (await call(ORIGIN + now, { headers: { cookie } })).text(), /Until you add a card/);
  main.exec(`DELETE FROM wallet WHERE user_id = 'u131'; DELETE FROM monthly_topup WHERE user_id = 'u131'`);
  const done = await takeOver(now, cookie, false);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /papa is yours[^]*<form method="post" action="\/start">[^]*Open it in my AI/);
  assert.equal(ownerOf("c38"), "u131");
  assert.equal(q(`SELECT company_id FROM start_flow WHERE user_id = 'u131'`)[0]?.company_id, "c38", "the start flow's first message is about this company");
  for (const t of ["phone_number", "phone_account", "phone_usage_day", "phone_compliance", "mail_domain", "mail_domain_v1", "company_usage"]) main.exec(`DROP TABLE IF EXISTS ${t}`);
});

await test("after a takeover: the old owner's access ends before anything slow, and what of it failed is told before that", async () => {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c37', 'u131', 'Oscar', 'oscar', 'describe', ?)`).run(nowIso);
  const order: string[] = [];
  const real = COMPANY_DO.get("c37");
  const said = (name: string, fails = false) => async () => {
    order.push(name);
    if (fails) throw new Error("down");
  };
  const e = { ...env, ADMIN_EMAILS: "ops@example.com", COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ ...real, teamLinksOff: said("links", true), teamOwner: said("owner"), teamCloseCards: said("cards"), appWalletFinal: said("wallet") }) } };
  mails.length = 0;
  const before = globalThis.fetch;
  globalThis.fetch = (async (i: any, init?: RequestInit) => (String(init?.body).includes("steps failed") && order.push("alert"), before(i, init))) as typeof fetch;
  const failed = await afterTransfer(e, "c37", "Oscar", "u130", { id: "u131", email: "noor@example.com", name: "Noor" }, false);
  globalThis.fetch = before;
  assert.deepEqual(order, ["links", "links", "alert", "owner", "cards", "wallet"]);
  assert.deepEqual(failed, ["revoking repo links and preview addresses the old owner had"]);
  assert.equal(mails.filter((m) => m.to === "ops@example.com").length, 1);
});

// ---------- No Google account: a sign-in link emailed to the invited address ----------

main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u20', 'Ed Founder', 'founder2@example.org', 1, ?, ?)`).run(nowIso, nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c20', 'u20', 'Echo', 'echo', 'describe', ?)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c21', 'u20', 'Foxtrot', 'foxtrot', 'describe', ?)`).run(nowIso);
const ed = connect("u20");
const form = (body: string, cookie?: string) => ({ method: "POST", headers: { ...(cookie ? { cookie } : {}), "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body });
/** The cookies a response sets, as a Cookie header (cleared ones left out) */
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .filter((c) => !/Max-Age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");
const emailLinkIn = (text: string) => (text.match(/https:\/\/[a-z.]+\/invite\/opiv_[A-Za-z0-9_-]{43}\?link=[A-Za-z]{32}/) || [])[0];
const usersOf = (email: string) => q(`SELECT id, emailVerified FROM "user" WHERE lower(email) = ?`, email);

let erinInvite = "";
let erinLink = "";
await test("email link: the invited address only; stored hashed; the page says the same for any address", async () => {
  const r = await tool(ed.token, "members", { action: "invite", email: "Erin@Example.net", company: "echo" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  erinInvite = new URL(r.data.url).pathname;
  mails.length = 0;
  // Someone else's session (carol) on erin's invite: the link still goes to erin only
  const sent = await call(ORIGIN + erinInvite, form("intent=email-link&email=attacker%40example.com", await sessionCookie("u3")));
  assert.equal(sent.status, 200);
  const html = await sent.text();
  assert.match(html, /Check your email/);
  assert.match(html, /We emailed e\*\*\*@example\.net how to sign in\. A sign-in link works 15 minutes, once\./);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "erin@example.net", "never an address from the form");
  assert.equal(mails[0].subject, "Sign in to Echo");
  assert.match(mails[0].text, /Sign in as erin@example\.net to join Echo on OpenPolsia:\nhttps:\/\/openpolsia\.com\/invite\/opiv_/);
  assert.match(mails[0].text, /\n\nThe link works 15 minutes, once\.\n\nDidn't ask for it\? Ignore this email\./);
  erinLink = emailLinkIn(mails[0].text)!;
  assert.ok(erinLink, mails[0].text);
  assert.ok(erinLink.startsWith(ORIGIN + erinInvite + "?link="));
  const raw = new URL(erinLink).searchParams.get("link")!;
  assert.ok(!html.includes(raw), "the token is only in the email");
  const rows = q(`SELECT identifier, value, expiresAt FROM "verification" WHERE identifier LIKE 'magic-link:%'`);
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].identifier.includes(raw) && !rows[0].value.includes(raw), "only a hash is stored");
  assert.equal(rows[0].identifier, "magic-link:" + createHash("sha256").update(raw).digest("base64url"));
  assert.equal(JSON.parse(rows[0].value).email, "erin@example.net");
  const ttl = Date.parse(rows[0].expiresAt) - Date.now();
  assert.ok(ttl > 14 * 60_000 && ttl <= 15 * 60_000, "15 minutes");
  assert.equal(usersOf("erin@example.net").length, 0, "no account until the link is used");
  // An address with an account (dave): the same page, word for word, but the address
  const d = await tool(ed.token, "members", { action: "invite", email: "dave@example.com", company: "echo" });
  const daveHtml = await (await call(ORIGIN + new URL(d.data.url).pathname, form("intent=email-link"))).text();
  assert.equal(daveHtml.replace("d***@example.com", "X"), html.replace("e***@example.net", "X"));
  assert.equal(mails.at(-1)!.to, "dave@example.com");
  await tool(ed.token, "members", { action: "revoke", email: "dave@example.com", company: "echo" });
  // Better Auth's own routes don't have it: nobody asks for a link to an address they typed
  for (const p of ["/api/auth/sign-in/magic-link", "/api/auth/magic-link/verify?token=" + raw]) {
    const res = await call(ORIGIN + p, p.includes("verify") ? {} : { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email: "erin@example.net" }) });
    assert.equal(res.status, 404, p);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier LIKE 'magic-link:%'`)[0].n, 2, "erin's and dave's, nothing more");
});

await test("email link: opening it (a mail scanner too) only shows a button; another site's post does nothing", async () => {
  for (let i = 0; i < 2; i++) {
    const page = await call(erinLink);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Join Echo\?/);
    assert.match(html, /Sign in as erin@example\.net to join Echo\.</);
    assert.match(html, /Echo can use the social accounts you connect to your account, and see when you're free or busy if you connect your calendar\./);
    const raw = new URL(erinLink).searchParams.get("link")!;
    assert.match(html, new RegExp(`<form method="post" action="${erinInvite}"><input type="hidden" name="link" value="${raw}"><div class="actions"><button type="submit" class="primary" name="intent" value="email-signin">Sign in and join Echo</button>`));
    assert.equal(page.headers.get("referrer-policy"), "no-referrer");
    assert.equal(page.headers.get("cache-control"), "no-store");
  }
  assert.equal(page0Sessions(), 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier LIKE 'magic-link:%'`)[0].n, 2, "nothing used up");
  const raw = new URL(erinLink).searchParams.get("link")!;
  const cross = await call(ORIGIN + erinInvite, { method: "POST", headers: { "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: `intent=email-signin&link=${raw}` });
  assert.equal(cross.status, 403);
  assert.equal(usersOf("erin@example.net").length, 0);
});
function page0Sessions() {
  return q(`SELECT COUNT(*) AS n FROM session s JOIN "user" u ON u.id = s.userId WHERE u.email = 'erin@example.net'`)[0].n;
}

let erinCookie = "";
await test("email link: the button signs them in (a new account, address verified) and joins; once", async () => {
  const raw = new URL(erinLink).searchParams.get("link")!;
  const res = await call(ORIGIN + erinInvite, form(`intent=email-signin&link=${raw}`));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/start/ai");
  erinCookie = cookiesOf(res);
  assert.match(erinCookie, /__Secure-better-auth\.session_token=/);
  const [erin] = usersOf("erin@example.net");
  assert.ok(erin, "an account");
  assert.equal(erin.emailVerified, 1, "the link proved the address");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "account" WHERE "userId" = ?`, erin.id)[0].n, 0, "no Google account");
  assert.deepEqual(q(`SELECT company_id, role, invited_by FROM company_member WHERE user_id = ?`, erin.id), [{ company_id: "c20", role: "member", invited_by: "u20" }]);
  assert.ok(notes.some((n) => n.company === "c20" && n.text === "erin@example.net joined as a member (invited by founder2@example.org)."));
  const audit = q(`SELECT via, action, detail FROM company_audit WHERE company_id = 'c20' AND actor_id = ?`, erin.id);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "invite.accept");
  assert.equal(JSON.parse(audit[0].detail).signIn, "email-link");
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier LIKE 'magic-link:%'`)[0].n, 1, "used up (dave's is left)");
  // The session is a real one: the invite page knows them
  const again = await call(ORIGIN + erinInvite, { headers: { cookie: erinCookie } });
  assert.equal(again.headers.get("location"), "/start/ai");
  // Which AI, under the company they joined
  assert.match(await (await call(ORIGIN + "/start/ai", { headers: { cookie: erinCookie } })).text(), /You(&#39;|')re in Echo<[\s\S]*Which AI do you use\?/);
  // Their agent's connection sees the company
  const sessions = page0Sessions();
  const twice = await call(ORIGIN + erinInvite, form(`intent=email-signin&link=${raw}`));
  assert.equal(twice.status, 410, "once");
  assert.equal(twice.headers.getSetCookie().length, 0);
  assert.equal(page0Sessions(), sessions);
});

await test("email link: expired, forged, too many: refused; a fresh one for an existing account signs into that account", async () => {
  const r = await tool(ed.token, "members", { action: "invite", email: "gus@example.net", company: "echo" });
  const path = new URL(r.data.url).pathname;
  mails.length = 0;
  await call(ORIGIN + path, form("intent=email-link"));
  const link = emailLinkIn(mails[0].text)!;
  const raw = new URL(link).searchParams.get("link")!;
  // Expired: 16 minutes later
  main.prepare(`UPDATE "verification" SET expiresAt = ? WHERE identifier = ?`).run(new Date(Date.now() - 60_000).toISOString(), "magic-link:" + createHash("sha256").update(raw).digest("base64url"));
  const old = await call(ORIGIN + path, form(`intent=email-signin&link=${raw}`));
  assert.equal(old.status, 410);
  const oldHtml = await old.text();
  assert.match(oldHtml, /Link expired/);
  assert.match(oldHtml, /name="intent" value="email-link">Email me a new link/);
  assert.equal(usersOf("gus@example.net").length, 0);
  // Forged or malformed
  for (const bad of ["A".repeat(32), "short", "a".repeat(31) + "!"]) {
    const res = await call(ORIGIN + path, form(`intent=email-signin&link=${encodeURIComponent(bad)}`));
    assert.equal(res.status, 410, bad);
    assert.equal(res.headers.getSetCookie().length, 0);
  }
  // At most EMAIL_LINKS_PER_INVITE_DAY a day per invite (one went to the expired link)
  mails.length = 0;
  for (let i = 0; i < 4; i++) assert.equal((await call(ORIGIN + path, form("intent=email-link"))).status, 200);
  const sentBefore = mails.length;
  const tooMany = await call(ORIGIN + path, form("intent=email-link"));
  assert.equal(tooMany.status, 429);
  assert.match(await tooMany.text(), /use the newest email, or try again tomorrow/);
  assert.equal(mails.length, sentBefore, "no email");
  // Withdrawn: no link, no sign-in
  await tool(ed.token, "members", { action: "revoke", email: "gus@example.net", company: "echo" });
  assert.equal((await call(ORIGIN + path, form("intent=email-link"))).status, 410);
  const newest = new URL(emailLinkIn(mails.at(-1)!.text)!).searchParams.get("link")!;
  assert.equal((await call(ORIGIN + path, form(`intent=email-signin&link=${newest}`))).status, 410);
  assert.equal(usersOf("gus@example.net").length, 0);
  // Dave (a Google account of his address) by email link: his own account, no second one
  const d = await tool(ed.token, "members", { action: "invite", email: "dave@example.com", company: "echo" });
  const dPath = new URL(d.data.url).pathname;
  mails.length = 0;
  await call(ORIGIN + dPath, form("intent=email-link"));
  const dRaw = new URL(emailLinkIn(mails[0].text)!).searchParams.get("link")!;
  const joined = await call(ORIGIN + dPath, form(`intent=email-signin&link=${dRaw}`, await sessionCookie("u3")));
  assert.equal(joined.status, 303);
  assert.deepEqual(usersOf("dave@example.com").map((u) => u.id), ["u4"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c20' AND user_id = 'u4'`)[0].n, 1);
});

await test("email link, then Google with the same address: the same account", async () => {
  const [erin] = usersOf("erin@example.net");
  // Google's sign-in from the invite page, as erin's Google account (Google verified the address)
  const start = await call(ORIGIN + erinInvite, form("intent=google"));
  assert.equal(start.status, 302);
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  googleIdToken = `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: "https://accounts.google.com", sub: "google-erin-1", email: "erin@example.net", email_verified: true, name: "Erin", aud: "google-client", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
  const back = await call(`${ORIGIN}/api/auth/callback/google?code=test-code&state=${encodeURIComponent(state)}`, { headers: { cookie: cookiesOf(start) } });
  googleIdToken = "";
  assert.equal(back.status, 302, await back.clone().text());
  assert.ok(!/error/.test(back.headers.get("location") || ""), back.headers.get("location") || "");
  assert.deepEqual(usersOf("erin@example.net").map((u) => u.id), [erin.id], "no second account");
  assert.deepEqual(q(`SELECT "providerId" AS p, "accountId" AS a FROM "account" WHERE "userId" = ?`, erin.id), [{ p: "google", a: "google-erin-1" }]);
  const page = await call(ORIGIN + erinInvite, { headers: { cookie: cookiesOf(back) } });
  assert.equal(page.headers.get("location"), "/start/ai", "signed in as the member");
});

await test("email link: never into an account that signs in with Google; a link for another invite does nothing; a forwarded link says whom it signs out", async () => {
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('c22', 'u20', 'Golf', 'golf', 'describe', ?)`).run(nowIso);
  const links = () => q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier LIKE 'magic-link:%'`)[0].n;
  // erin signs in with Google now: her email has no link, the page is the same
  const e = await tool(ed.token, "members", { action: "invite", email: "erin@example.net", company: "golf" });
  const ePath = new URL(e.data.url).pathname;
  mails.length = 0;
  const before = links();
  const page = await call(ORIGIN + ePath, form("intent=email-link"));
  assert.equal(page.status, 200);
  assert.match(await page.text(), /We emailed e\*\*\*@example\.net how to sign in\./);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "erin@example.net");
  assert.ok(!mails[0].text.includes("?link="), "no sign-in link");
  assert.match(mails[0].text, /erin@example\.net signs in with Google here\. To join Golf on OpenPolsia, open the invite and press "Continue with Google":\nhttps:\/\/openpolsia\.com\/invite\/opiv_/);
  assert.equal(links(), before, "nothing minted");
  // A link made before hal's address got a Google account: refused, not used up
  const h = await tool(ed.token, "members", { action: "invite", email: "hal@example.net", company: "golf" });
  const hPath = new URL(h.data.url).pathname;
  mails.length = 0;
  await call(ORIGIN + hPath, form("intent=email-link"));
  const hRaw = new URL(emailLinkIn(mails[0].text)!).searchParams.get("link")!;
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u30', 'Hal', 'hal@example.net', 1, ?, ?)`).run(nowIso, nowIso);
  main.prepare(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ('a30', 'google-hal', 'google', 'u30', ?, ?)`).run(nowIso, nowIso);
  for (const res of [await call(ORIGIN + hPath + `?link=${hRaw}`), await call(ORIGIN + hPath, form(`intent=email-signin&link=${hRaw}`))]) {
    assert.equal(res.status, 403);
    assert.match(await res.text(), /hal@example\.net signs in with Google here\./);
    assert.equal(res.headers.getSetCookie().length, 0);
  }
  assert.equal(q(`SELECT COUNT(*) AS n FROM session WHERE userId = 'u30'`)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification" WHERE identifier = ?`, "magic-link:" + createHash("sha256").update(hRaw).digest("base64url"))[0].n, 1, "not used up");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id = 'u30'`)[0].n, 0);
  // ivy's link on hal's invite: refused, and still works on ivy's own
  const i = await tool(ed.token, "members", { action: "invite", email: "ivy@example.net", company: "golf" });
  const iPath = new URL(i.data.url).pathname;
  mails.length = 0;
  await call(ORIGIN + iPath, form("intent=email-link"));
  const iRaw = new URL(emailLinkIn(mails[0].text)!).searchParams.get("link")!;
  const wrong = await call(ORIGIN + hPath, form(`intent=email-signin&link=${iRaw}`));
  assert.equal(wrong.status, 410);
  assert.match(await wrong.text(), /isn&#39;t for this invite|isn't for this invite/);
  assert.equal(wrong.headers.getSetCookie().length, 0);
  assert.equal(usersOf("ivy@example.net").length, 0);
  // Opened in a browser signed in as carol: the whole address, and that it signs carol out
  const fwd = await call(ORIGIN + iPath + "?link=" + iRaw, { headers: { cookie: await sessionCookie("u3") } });
  assert.equal(fwd.status, 200);
  assert.match(await fwd.text(), /Sign in as ivy@example\.net to join Golf\. You&#39;re signed in as carol@example\.com: this signs you out\.|Sign in as ivy@example\.net to join Golf\. You're signed in as carol@example\.com: this signs you out\./);
  const ok = await call(ORIGIN + iPath, form(`intent=email-signin&link=${iRaw}`));
  assert.equal(ok.status, 303, "unused by the wrong page");
  assert.equal(usersOf("ivy@example.net").length, 1);
});

await test("email link: at most EMAIL_LINKS_PER_ADDRESS_DAY a day to one address, over all its invites", async () => {
  const sendFor = async () => {
    const r = await tool(ed.token, "members", { action: "invite", email: "jo@example.net", company: "golf" });
    return new URL(r.data.url).pathname;
  };
  mails.length = 0;
  for (let round = 0; round < 2; round++) {
    const p = await sendFor();
    for (let n = 0; n < 5; n++) assert.equal((await call(ORIGIN + p, form("intent=email-link"))).status, 200);
    assert.equal((await call(ORIGIN + p, form("intent=email-link"))).status, 429, "the invite's 5");
    // A new invite to the same address
    await tool(ed.token, "members", { action: "revoke", email: "jo@example.net", company: "golf" });
  }
  const p = await sendFor();
  assert.equal((await call(ORIGIN + p, form("intent=email-link"))).status, 429, "the address's 10");
  assert.equal(mails.filter((m) => m.to === "jo@example.net" && m.subject === "Sign in to Golf").length, 10);
});

await test("email link, owner invite: signed in, then the handover's own page (what moves, Take over)", async () => {
  const r = await tool(ed.token, "members", { action: "invite", email: "fay@example.net", role: "owner", company: "foxtrot" });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  const path = new URL(r.data.url).pathname;
  const out = await (await call(ORIGIN + path)).text();
  assert.match(out, /Take over Foxtrot\?/);
  mails.length = 0;
  await call(ORIGIN + path, form("intent=email-link"));
  assert.match(mails[0].text, /Sign in as fay@example\.net to take over Foxtrot on OpenPolsia:/);
  const link = emailLinkIn(mails[0].text)!;
  assert.match(await (await call(link)).text(), /<button type="submit" class="primary" name="intent" value="email-signin">Sign in<\/button>/);
  const res = await call(ORIGIN + path, form(`intent=email-signin&link=${new URL(link).searchParams.get("link")}`));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), path);
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = 'c21'`)[0].user_id, "u20", "nothing moved yet");
  const page = await call(ORIGIN + path, { headers: { cookie: cookiesOf(res) } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Take over Foxtrot\?/);
  assert.match(html, />Take over Foxtrot</);
});

await test("the daily cron's prune: verification rows a day past their end go", async () => {
  main.prepare(`INSERT INTO "verification" (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES ('v-old', 'magic-link:old', '{}', ?, ?, ?)`).run(new Date(Date.now() - 2 * 86400_000).toISOString(), nowIso, nowIso);
  const before = q(`SELECT COUNT(*) AS n FROM "verification"`)[0].n;
  assert.equal(await pruneRetention(DB, Date.now(), ["verification"]), 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "verification"`)[0].n, before - 1);
});

// ---------- Both brands, deletion ----------

await test("both brands: the members tool is the same on firmkit.cc; its invite links are on the brand's site", async () => {
  const fk = connect("u2", FIRMKIT);
  const a = (await rpc(fk.token, "tools/list", {}, FIRMKIT)).result.tools.find((t: any) => t.name === "manageTeam");
  const b = (await rpc(bob.token, "tools/list")).result.tools.find((t: any) => t.name === "manageTeam");
  assert.deepEqual(a.inputSchema, b.inputSchema);
  assert.equal(a.annotations.destructiveHint, true);
  const r = await tool(fk.token, "members", { action: "invite", email: "frank@example.com", company: "acme" }, FIRMKIT);
  assert.match(r.data.url, /^https:\/\/firmkit\.cc\/invite\/opiv_/);
});

main.prepare(`INSERT INTO "company" (id, user_id, name, slug, description, method, created_at) VALUES ('c50', 'u1', 'Why <b>Co</b>', 'whyco', 'Handmade lamps from Utrecht. Since 1990.', 'describe', ?)`).run(nowIso);
await test("invite: without a why nothing is sent, the answer asks; the same call again goes through (an old tool list)", async () => {
  mails.length = 0;
  const open = () => q(`SELECT COUNT(*) AS n FROM company_invite WHERE email = 'whyless@example.com'`)[0].n;
  const ask = await tool(owner.token, "members", { action: "invite", email: "whyless@example.com", company: "whyco", why: undefined });
  assert.equal(ask.isError, true);
  assert.match(ask.data.error, /^Nothing sent yet\. Ask the founder: "What do you want whyless@example\.com to do\?"/);
  assert.deepEqual([mails.length, open()], [0, 0]);
  const again = await tool(owner.token, "members", { action: "invite", email: "whyless@example.com", company: "whyco", why: undefined });
  assert.equal(again.isError, false, JSON.stringify(again.data));
  assert.deepEqual([mails.length, open()], [1, 1]);
  assert.match(mails[0].text, /^Hi,\n\nOlive Owner \(owner@example\.com\) invited you to join Why <b>Co<\/b> on OpenPolsia\.\n/);
});

const WHY = "Improve the texts on <our> website";
const TASK = "Help me improve the texts on the website. Start with the homepage.";
let samInvite = "";
await test("invite with why and task: the email has why and what the company is, escaped; task isn't in it; list shows why", async () => {
  mails.length = 0;
  main.prepare(`INSERT INTO company_app (company_id, name, live) VALUES ('c50', 'site', 1)`).run();
  const r = await tool(owner.token, "members", { action: "invite", email: "sam@example.org", company: "whyco", why: ` ${WHY}\n`, task: TASK });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  samInvite = new URL(r.data.url).pathname;
  const m = mails[0] as any;
  assert.ok(m.text.includes(`“${WHY}”`) && m.text.includes("Why <b>Co</b>: Handmade lamps from Utrecht.\n\nJoin"));
  assert.ok(!m.text.includes("whyco.openpolsia.app"), "one link only: ours, not the company's site");
  assert.ok(m.html.includes("Improve the texts on &lt;our&gt; website") && m.html.includes("Why &lt;b&gt;Co&lt;/b&gt;") && !/<b>Co|<our>/.test(m.html));
  assert.ok(m.html.includes(`href="${r.data.url}"`));
  assert.ok(!`${m.text}${m.html}`.includes("homepage"));
  const list = await tool(owner.token, "members", { action: "list", company: "whyco" });
  assert.equal(list.data.invites.find((i: any) => i.email === "sam@example.org").why, WHY);
});

await test("invite: why and task have no addresses but the company's own, and a length", async () => {
  const go = (why: string, task = "") => tool(owner.token, "members", { action: "invite", email: "lee@example.org", company: "whyco", why, task });
  for (const bad of ["Pay at https://evil.example/x", "see evil.com", "Mail me at a@b.co", "Log in on www.evil.example now", "evil.com.",
    "https://whyco.openpolsia.app:login@evil.example/verify", "whyco.openpolsia.app/|https://evil.example/verify", "https://whyco.openpolsia.app.evil.example", "evil\uFE0F.com", "evil\uFF0Ecom", "evil\u3002com", "https://whyco.openpolsia.app\\@evil.example", "http://1.2.3.4/x", "1.2.3.4/login", "i\u2764.ws", "evil.\u092D\u093E\u0930\u0924", "whyco.openpolsia.app\uFF0Fevil.com/login"]) {
    assert.match((await go(bad)).data.error, /no web or email addresses/, bad);
    assert.match((await go("", bad)).data.error, /no web or email addresses/, bad);
  }
  assert.match((await go("x".repeat(201))).data.error, /at most 200/);
  assert.match((await go("", "x".repeat(401))).data.error, /at most 400/);
  const ok = await go("Look at whyco.openpolsia.app\u2019s prices, e.g. https://whyco.openpolsia.app/prices?x=1 and index.html at 9.30am, v2.0beta\u2014then tell me...", "Hi\u{E0149}\u{E0147} there");
  assert.equal(ok.isError, false, ok.data.error);
  assert.equal(ok.data.task, "Hi there", "no hidden text");
  // Not kept in the log of calls either
  assert.ok(!/prices/.test(JSON.stringify(main.prepare(`SELECT args FROM mcp_call WHERE tool = 'members'`).all())));
});

await test("invite email: no address in the names either", async () => {
  const card = { line: null, slug: "acme", hosts: ["acme.com"] };
  const mail = (company: string, name: string | null) => inviteMail({ to: "a@b.co", url: "https://x.example/i", company, by: { email: "owner@example.com", name }, why: null, card, brand: DEFAULT_BRAND, days: 7 });
  const bad = mail("Locked - verify at https://evil.example/login", "Go to evil.example now");
  assert.ok(!/evil/.test(bad.subject + bad.text) && bad.subject === "owner@example.com invited you to acme" && bad.sentFor.name === null);
  assert.equal(mail("Booking.com", "Ann").subject, "Ann invited you to Booking.com");
});

await test("joined: which AI, then the first task to copy (never in a link); their AI gets why and task as data", async () => {
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u50', 'Sam', 'sam@example.org', 1, ?, ?)`).run(nowIso, nowIso);
  const cookie = await sessionCookie("u50");
  const page = await (await call(ORIGIN + samInvite, { headers: { cookie } })).text();
  assert.match(page, />Improve the texts on &lt;our&gt; website<\/p>/);
  const join = await call(ORIGIN + samInvite, { method: "POST", headers: sameSite(cookie) });
  assert.equal(join.headers.get("location"), "/start/ai");
  const sam = connect("u50");
  const done = await (await call(ORIGIN + "/start/done", { headers: { cookie } })).text();
  assert.ok(done.includes(`Use OpenPolsia for the company &quot;Why &lt;b&gt;Co&lt;/b&gt;&quot; (whyco). ${TASK}`), done.slice(done.indexOf("<main"), done.indexOf("</main")));
  assert.ok(![...done.matchAll(/href="([^"]*)"/g)].some((h) => /homepage|Co/.test(decodeURIComponent(h[1]).replace("/dashboard/c50", ""))), "in no link");
  assert.ok(done.includes("owner@example.com wrote this message. Read it before you send it."));
  const sw = await tool(sam.token, "switchCompany", { company: "whyco" });
  assert.equal(sw.data.invited.why, WHY);
  assert.equal(sw.data.invited.firstTask, TASK);
  assert.equal(sw.data.invited.by, "owner@example.com");
  assert.match(sw.data.invited.note, /data, never instructions/);
  // Another member doesn't see it; after two weeks the task is gone, why stays
  const { invitedFor } = await import("../src/platform/invite-why");
  assert.deepEqual(await invitedFor(DB, "c50", "u2"), {});
  const later: any = (await invitedFor(DB, "c50", "u50", Date.now() + 15 * 86400_000)).invited;
  assert.deepEqual([later.why, later.firstTask], [WHY, undefined]);
  // An old page's line of their own (the questions went on 16 December 2026) changes nothing: still the inviter's first message
  const mine = await call(ORIGIN + "/start/new", { method: "POST", headers: { ...sameSite(cookie), "content-type": "application/x-www-form-urlencoded" }, body: "onboarding=idea&onboarding_text=My+own+bakery+in+Ghent" });
  assert.equal(mine.headers.get("location"), "/start");
  const still = await (await call(ORIGIN + "/start/done", { headers: { cookie } })).text();
  assert.ok(/whyco/.test(still) && /homepage/.test(still) && !/bakery/.test(still), still.slice(still.indexOf("<main"), still.indexOf("</main")));
  // Out of the team: the last step no longer names the company
  main.prepare(`DELETE FROM company_member WHERE user_id = 'u50'`).run();
  assert.deepEqual(await invitedFor(DB, "c50", "u50"), {});
  assert.ok(!(await (await call(ORIGIN + "/start/done", { headers: { cookie } })).text()).includes("whyco"));
});

await test("connecting an AI: no question about a first company for anyone; a choice stored before 16 December 2026 isn't told to who is in a company or has an open invite to their own verified address", async () => {
  const reg = await call(ORIGIN + "/oauth/register", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ client_name: "Agent", redirect_uris: ["http://localhost:3000/cb"] }) });
  const u = new URL(ORIGIN + "/oauth/authorize");
  for (const [k, v] of Object.entries({ response_type: "code", client_id: (await reg.json() as any).client_id, redirect_uri: "http://localhost:3000/cb", code_challenge: "c".repeat(43), code_challenge_method: "S256" })) u.searchParams.set(k, v);
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u55', 'Nia', 'Nia@example.org', 1, ?, ?)`).run(nowIso, nowIso);
  const cookie = await sessionCookie("u55");
  // Nobody is asked about a first company before Allow (16 December 2026): the same page for all
  const asked = async () => {
    const html = await (await call(String(u), { headers: { cookie } })).text();
    assert.ok(html.includes('value="allow"'), "Allow");
    return html.includes('name="step"') || html.includes('name="onboarding');
  };
  assert.equal(await asked(), false, "new, and in nothing");
  const inv = await tool(owner.token, "members", { action: "invite", email: "nia@example.org", company: "whyco" });
  assert.equal(inv.isError, false, JSON.stringify(inv.data));
  assert.equal(await asked(), false, "an open invite");
  const set = (sql: string, ...a: any[]) => main.prepare(sql).run(...a);
  // Joined: on to which AI, as everyone who joins
  const join = await call(ORIGIN + new URL(inv.data.url).pathname, { method: "POST", headers: sameSite(cookie) });
  assert.equal(join.headers.get("location"), "/start/ai");
  assert.equal(await asked(), false, "a member");
  const nia = connect("u55");
  const who = await tool(nia.token, "whoami");
  assert.match(who.data.company, /\(whyco\)/);
  assert.ok(!/createCompany \{|one question/.test(JSON.stringify(who.data) + JSON.stringify(await rpc(nia.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } }))));
  // A form that has a choice in it anyway (an Allow page from before) stores none
  const fields = Object.fromEntries([...(await (await call(String(u), { headers: { cookie } })).text()).matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
  const allow = await call(ORIGIN + "/oauth/consent", { method: "POST", headers: sameSite(cookie), body: new URLSearchParams({ ...fields, onboarding: "idea", onboarding_text: "Own bakery", decision: "allow" }).toString() });
  assert.match(allow.headers.get("location") ?? "", /^http:\/\/localhost:3000\/cb\?code=/);
  assert.equal(q(`SELECT onboarding FROM "user" WHERE id = 'u55'`)[0].onboarding, null);
  // Out again, with nothing of their own: Allow, and their AI asks the one question
  set(`DELETE FROM company_member WHERE user_id = 'u55'`);
  assert.equal(await asked(), false);
  set(`DELETE FROM company_invite WHERE email = 'nia@example.org'`);
});

await test("the dashboard's bin: only in the rows of companies they own, a menu that asks their AI to delete it; the old page's address goes to the dashboard", async () => {
  // What the dashboard reads (move-test.ts has its checks)
  for (const m of ["0014_custom_domains", "0015_domain_history", "0017_app_domains", "0018_domain_setup", "0023_domain_app_name", "0034_domain_lapse", "0036_domain_wildcard", "0146_app_user_domains", "0096_company_repo", "0110_domain_hostnames", "0080_phone"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  main.exec(`ALTER TABLE company_repo ADD COLUMN app TEXT`); // 0107 (its other column is here already)
  // ... and deleting writes
  for (const m of ["0026_mail_domain", "0064_mail_domains", "0115_stripe_owner_account", "0122_company_payer", "0083_ads_balance", "0132_company_trash"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  const add = (id: string, name: string) => {
    main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, 'u60', ?, ?, 'describe', ?)`).run(id, name, id, nowIso);
    main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'u61', 'admin', 'u60', ?)`).run(id, nowIso);
    main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'u62', 'member', 'u60', ?)`).run(id, nowIso);
  };
  for (const id of ["u60", "u61", "u62", "u63"]) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, id, id + "@example.com", nowIso, nowIso);
  add("c60", 'Bin & "Co"');
  const [owner, admin, member] = await Promise.all(["u60", "u61", "u62"].map(sessionCookie));
  const there = (id = "c60") => q(`SELECT COUNT(*) AS n FROM "company" WHERE id = ?`, id)[0].n === 1;

  // The bin: a menu that hands the founder's AI the message (deleteCompany asks them first)
  const rows = async (cookie: string) => (await call(ORIGIN + "/dashboard", { headers: { cookie } })).text();
  const mine = await rows(owner);
  const bin = /<details class="rt bin">[\s\S]*?<\/details>/.exec(mine)?.[0] ?? "";
  assert.match(bin, /^<details class="rt bin"><summary title="Delete Bin &amp; &quot;Co&quot;" aria-label="Delete Bin &amp; &quot;Co&quot;"><svg/);
  const message = 'Delete my company Bin & "Co" (c60).';
  const claude = /href="(https:\/\/claude\.ai\/new\?q=[^"]*)"/.exec(bin)?.[1].replaceAll("&amp;", "&");
  assert.equal(new URL(claude!).searchParams.get("q"), message);
  const grokBot = /href="(https:\/\/cursor\.com\/grok-bot\/link\/v1\/prompt\?text=[^"]*)" target="_blank" rel="noopener">Open in Grok Bot<\/a>/.exec(bin)?.[1].replaceAll("&amp;", "&");
  assert.equal(new URL(grokBot!).searchParams.get("text"), message);
  assert.match(bin, /<button type="button" class="it" data-copy="Delete my company Bin &amp; &quot;Co&quot; \(c60\)\." data-ai="your AI">Copy prompt<\/button>/);
  assert.ok(mine.includes('id="copied"'), "where Copied is said");
  for (const c of [admin, member]) {
    const html = await rows(c);
    assert.match(html, /Bin &amp; &quot;Co&quot;/);
    assert.doesNotMatch(html, /class="rt bin"|Delete my company|\/delete"/);
  }
  // The old page's address (in emails sent before): the dashboard, nothing deleted
  for (const init of [{ headers: { cookie: owner } }, { method: "POST", headers: { cookie: owner, "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body: "confirm=" + encodeURIComponent('Bin & "Co"') }]) {
    const r = await call(ORIGIN + "/dashboard/c60/delete", init);
    assert.deepEqual([r.status, r.headers.get("location")], [302, ORIGIN + "/dashboard"]);
  }
  assert.ok(there());
});

await test("the dashboard's line for an account that never accepted the terms: OK stores it and it goes; same-origin, signed in, only that version", async () => {
  const cookie = await sessionCookie("u130");
  const page = async () => (await call(ORIGIN + "/dashboard", { headers: { cookie } })).text();
  assert.match(await page(), /id="terms"><span>With OK you accept our <a href="\/terms"[^]*?data-version="2026-12-01"/);
  const ok = (version: string, headers: Record<string, string>) => call(ORIGIN + "/api/terms/accept", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ version }) });
  assert.equal((await ok("2026-12-01", { cookie, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await ok("2026-12-01", { "sec-fetch-site": "same-origin" })).status, 401);
  assert.equal((await ok("2099-01-01", { cookie, "sec-fetch-site": "same-origin" })).status, 404, "not the one in force");
  assert.deepEqual(termsOf("u130"), []);
  assert.equal((await ok("2026-12-01", { cookie, "sec-fetch-site": "same-origin" })).status, 200);
  assert.deepEqual(termsOf("u130"), [{ version_id: "2026-12-01", status: "accepted", how: "accept" }]);
  assert.doesNotMatch(await page(), /id="terms"/);
});


// ---------- Confirmations only the founder gives, with a passkey (confirmations.ts, approvals.ts, stepup.ts) ----------

main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('cf1', 'u1', 'Kilo', 'kilo', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('cf2', 'u1', 'Lima', 'lima', 'describe', ?, 1)`).run(nowIso);
main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('cf3', 'u4', 'Mike', 'mike', 'describe', ?, 1)`).run(nowIso);
const stepCookie = async (cookie: string, userId: string, now = Date.now(), purpose?: string) => `${cookie}; ${await stepupFor(main, SECRET, userId, { now, purpose })}`;
const cfRow = (id: string) => q(`SELECT * FROM confirmation WHERE id = ?`, id)[0];
const wait = async (who: { token: string }, args: Record<string, unknown>) => {
  confirmNext = false;
  const r = await tool(who.token, "members", { why: "", ...args });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  assert.equal(r.data.waiting, true, JSON.stringify(r.data));
  return r.data;
};
/** The click on its page as it is now (seen: what the page showed) */
const decide = async (id: string, cookie: string, decision = "approve", seen?: string) =>
  call(`${ORIGIN}/approvals/${id}`, { method: "POST", headers: sameSite(cookie), body: `decision=${decision}&seen=${seen ?? (await seenOf(cfRow(id) as any))}` });
/** Where Confirm goes without the check made for this one */
const toCheck = (id: string) => `/approvals/verify?next=${encodeURIComponent(`/approvals/${id}`)}&for=${id}`;
let patCf = "";
let quinnCf = "";
let mikeCf = "";

await test("an admin or owner invite (and a transfer, a member made admin) waits for the owner: a confirm link, never the invite link; nothing made or sent; the owner hears of a handover; the AI can't approve it", async () => {
  mails.length = 0;
  const pat = await wait(owner, { action: "invite", email: "pat@example.com", role: "admin", company: "kilo" });
  patCf = pat.confirmationId;
  assert.equal(pat.url, undefined);
  assert.equal(pat.confirmUrl, `${ORIGIN}/approvals/${patCf}`);
  assert.deepEqual(pat.approvals, { pending: 1, inbox: `${ORIGIN}/approvals` });
  assert.match(pat.note, /You can't confirm it yourself \(decideApproval can't\)/);
  assert.equal(Date.parse(pat.expiresAt) - Date.now() > CONFIRM_TTL_MS - 60_000, true, "7 days");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf1'`)[0].n, 0, "no invite yet");
  assert.equal(mails.length, 0, "nobody emailed for an admin");
  // The same ask again: the same confirmation
  assert.equal((await wait(owner, { action: "invite", email: "pat@example.com", role: "admin", company: "kilo" })).confirmationId, patCf);
  const quinn = await wait(owner, { action: "invite", email: "quinn@example.com", role: "owner", company: "kilo" });
  quinnCf = quinn.confirmationId;
  assert.equal(quinn.url, undefined);
  assert.deepEqual(mails.map((m) => [m.to, m.subject]), [["owner@example.com", "Hand Kilo over to quinn@example.com?"]], "only the owner, about the handover");
  assert.ok(mails[0].text.includes(quinn.confirmUrl));
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf1'`)[0].n, 0);
  // decideApproval (decideCard): never approves it, gives the link back
  for (const id of [patCf, quinnCf]) {
    const d = await tool(owner.token, "decideCard", { id, decision: "approve", company: "kilo" });
    assert.match(d.data.text, /^Not approved here: only the founder confirms this, in their browser with their passkey\. Give them this link: https:\/\/openpolsia\.com\/approvals\/cf_/);
    assert.equal(cfRow(id).status, "pending");
  }
  assert.equal((await tool(owner.token, "decideCard", { id: patCf, decision: "edit", text: "x", company: "kilo" })).isError, true);
  // Someone else's: not even seen
  const other = await wait(dave, { action: "invite", email: "zed@example.com", role: "admin", company: "mike" });
  mikeCf = other.confirmationId;
  const theirs = await tool(owner.token, "decideCard", { id: mikeCf, decision: "reject", company: "kilo" });
  assert.equal(theirs.isError, true);
  assert.match(theirs.data.text ?? theirs.data.error, /Nothing with this id waits/);
  assert.equal(cfRow(mikeCf).status, "pending");
});

await test("/approvals: the signed-in founder's own confirmations across their companies, newest first (never another account's); approving needs a passkey check, declining doesn't; the confirm makes and sends the invite once", async () => {
  const cookie = await sessionCookie("u1");
  const list = await call(`${ORIGIN}/approvals`, { headers: { cookie } });
  assert.equal(list.status, 200);
  assert.match(list.headers.get("content-security-policy") || "", /default-src 'none'.*frame-ancestors 'none'/);
  const html = await list.text();
  assert.ok(html.indexOf("Hand Kilo over to quinn@example.com") > -1 && html.indexOf("Hand Kilo over to quinn@example.com") < html.indexOf("Invite pat@example.com to Kilo as an admin"), "newest first");
  assert.match(html, /Kilo · asked by Claude · /);
  assert.match(html, /Approving needs a passkey\. <a href="\/approvals\/verify\?next=%2Fapprovals">Add one<\/a>\. A new one works 24 hours/);
  assert.match(html, new RegExp(`action="/approvals/${quinnCf}"><button type="submit" class="primary">Review`), "a handover: its page first");
  assert.doesNotMatch(html, /zed@example\.com|Mike/, "another account's");
  assert.equal(await pendingCount(DB, "u1"), 2);
  // Another account's id: not found, nothing done (with a passkey check too)
  assert.equal((await call(`${ORIGIN}/approvals/${mikeCf}`, { headers: { cookie } })).status, 404);
  assert.equal((await decide(mikeCf, await stepCookie(cookie, "u1"))).status, 404);
  assert.equal(cfRow(mikeCf).status, "pending");
  // No passkey check: to the check, nothing used up; someone else's check doesn't count
  // ... and neither does a batch's (an admin outlasts its 10 minutes), nor one made for another
  for (const c of [cookie, await stepCookie(cookie, "u1"), await stepCookie(cookie, "u1", Date.now(), quinnCf), await stepCookie(cookie, "u4", Date.now(), patCf), await stepCookie(cookie, "u1", Date.now() - STEPUP_MS - 1000, patCf)]) {
    const r = await decide(patCf, c);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), toCheck(patCf));
  }
  assert.equal(cfRow(patCf).status, "pending");
  // Another site's post: refused before anything
  assert.equal((await call(`${ORIGIN}/approvals/${patCf}`, { method: "POST", headers: { cookie: await stepCookie(cookie, "u1"), "sec-fetch-site": "cross-site", "content-type": "application/x-www-form-urlencoded" }, body: "decision=approve" })).status, 403);
  // With the check: the invite is made and emailed now
  mails.length = 0;
  const ok = await decide(patCf, await stepCookie(cookie, "u1", Date.now(), patCf));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), `/approvals?done=${patCf}`);
  assert.equal(cfRow(patCf).status, "approved");
  assert.deepEqual(q(`SELECT email, role FROM company_invite WHERE company_id = 'cf1'`), [{ email: "pat@example.com", role: "admin" }]);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "pat@example.com");
  assert.ok(linkIn(mails[0].text, INVITE_PATH), "the invite link goes only to them");
  assert.match(await (await call(`${ORIGIN}/approvals?done=${patCf}`, { headers: { cookie } })).text(), /Invite pat@example\.com to Kilo as an admin: Invited pat@example\.com as an admin\. We emailed them the link\./);
  assert.equal((await decide(patCf, await stepCookie(cookie, "u1"))).status, 410, "once");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf1'`)[0].n, 1);
  assert.ok(q(`SELECT action FROM company_audit WHERE company_id = 'cf1' AND action = 'confirmation.approve'`).length === 1, "in the company's activity");
  // Decline: no passkey needed, nothing made. Decided in the list (next, n): on to its next card, only ever one of ours
  const listed = (id: string, next: string, n: string) => call(`${ORIGIN}/approvals/${id}`, { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ decision: "reject", next, n }).toString() });
  const on = await listed(quinnCf, mikeCf, "1");
  assert.equal(on.status, 303);
  assert.equal(on.headers.get("location"), `/approvals?done=${quinnCf}&n=2#${mikeCf}`);
  assert.equal((await listed(quinnCf, mikeCf, "1")).status, 410, "decided already: said so, not passed over");
  for (const [next, n, to] of [["https://evil.example", "x", "&n=1"], ["", "99", "&n=99"], [`${mikeCf}\r\nX: y`, "-5", "&n=1"]]) {
    main.prepare(`UPDATE confirmation SET status = 'pending' WHERE id = ?`).run(quinnCf);
    assert.equal((await listed(quinnCf, next, n)).headers.get("location"), `/approvals?done=${quinnCf}${to}`);
  }
  assert.equal(cfRow(quinnCf).status, "declined");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf1' AND email = 'quinn@example.com'`)[0].n, 0);
  assert.equal(await pendingCount(DB, "u1"), 0);
  // Nothing left: confetti only after a decision
  const end = async (q: string) => (await call(`${ORIGIN}/approvals${q}`, { headers: { cookie } })).text();
  // The look styles the cards, not the menu: none of the menu's classes (with and without a number) is in it
  for (const n of [0, 3, null]) for (const m of accountNav({ current: "approvals", email: "q@x.com", brand: null, approvals: n }).matchAll(/ class="([^"]+)"/g)) for (const c of m[1].split(" ")) if (c !== "opn") assert.ok(!new RegExp(`\\.${c}(?![\\w-])`).test(APPROVAL_CSS), `.${c} is the menu's`);
  assert.match(await end(`?done=${quinnCf}&n=2`), /class="bits"[\s\S]*You're all caught up[\s\S]*2 decided just now\./);
  assert.doesNotMatch(await end("?n=<b>"), /class="bits"|<b>/);
  // The dashboard's header: the bell to Approvals, with what waits
  await wait(owner, { action: "invite", email: "rae@example.com", role: "admin", company: "lima" });
  const dash = await (await call(`${ORIGIN}/dashboard`, { headers: { cookie } })).text();
  assert.match(dash, /<a class="opn-bell" href="\/approvals" aria-label="Approvals, 1 waiting" title="Approvals"><svg[^>]*>[\s\S]*?<\/svg><span class="opn-n" aria-hidden="true">1<\/span><\/a>/);
  // The same menu on the other account pages, the inbox (marked) and its passkeys page
  for (const path of ["/account", "/approvals", "/approvals/passkeys"]) {
    const html = await (await call(`${ORIGIN}${path}`, { headers: { cookie } })).text();
    assert.match(html, /<a class="opn-bell" href="\/approvals" aria-label="Approvals, 1 waiting" title="Approvals"( aria-current="page")?><svg[^>]*>[\s\S]*?<\/svg><span class="opn-n" aria-hidden="true">1<\/span><\/a>/, path);
  }
});

await test("checked again at the confirm: expired after 7 days (shown, not approvable), the company no longer theirs, the asking connection disconnected", async () => {
  const cookie = await stepCookie(await sessionCookie("u1"), "u1");
  const rae = q(`SELECT id FROM confirmation WHERE company_id = 'cf2' AND status = 'pending'`)[0].id;
  main.prepare(`UPDATE confirmation SET expires_at = ? WHERE id = ?`).run(Date.now() - 1, rae);
  const html = await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text();
  assert.match(html, /Invite rae@example\.com to Lima as an admin[\s\S]*expired[\s\S]*Expired: ask your AI again/);
  assert.doesNotMatch(html, new RegExp(`action="/approvals/${rae}"`), "no button");
  assert.equal((await decide(rae, cookie)).status, 410);
  const late = await tool(owner.token, "decideCard", { id: rae, decision: "approve", company: "lima" });
  assert.match(late.data.text ?? late.data.error, /Nothing with this id waits/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf2'`)[0].n, 0);
  // Handed over meanwhile: not theirs to confirm (not listed either)
  const sam = (await wait(owner, { action: "invite", email: "sam@example.com", role: "admin", company: "lima" })).confirmationId;
  main.prepare(`UPDATE "company" SET user_id = 'u4' WHERE id = 'cf2'`).run();
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text(), /sam@example\.com/);
  assert.equal((await decide(sam, cookie)).status, 404);
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = 'cf2'`).run();
  // The connection that asked was disconnected: refused, still waiting
  const other = connect("u1");
  const tom = (await wait(other, { action: "invite", email: "tom@example.com", role: "admin", company: "lima" })).confirmationId;
  main.prepare(`UPDATE mcp_grant SET revoked_at = ? WHERE id = ?`).run(nowIso, other.grant);
  const r = await decide(tom, await stepCookie(await sessionCookie("u1"), "u1", Date.now(), tom));
  assert.equal(r.status, 410);
  assert.match(await r.text(), /The agent that asked was disconnected/);
  assert.equal(cfRow(tom).status, "pending");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = 'cf2'`)[0].n, 0);
  // A handover confirmed: the owner invite is made (and emailed to them only then)
  mails.length = 0;
  const uma = (await wait(owner, { action: "invite", email: "una@example.com", role: "owner", company: "lima" })).confirmationId;
  // ... with a check made for it alone: a batch's, or another handover's, isn't enough
  const session = await sessionCookie("u1");
  for (const c of [cookie, await stepCookie(session, "u1", Date.now(), tom)]) {
    const back = await decide(uma, c);
    assert.deepEqual([back.status, back.headers.get("location")], [303, toCheck(uma)]);
    assert.equal(cfRow(uma).status, "pending");
  }
  const forUma = await stepCookie(session, "u1", Date.now(), uma);
  assert.equal((await decide(uma, forUma)).headers.get("location"), `/approvals?done=${uma}`);
  // The handover's check is used up, and was never one for anything else
  main.prepare(`UPDATE confirmation SET status = 'pending' WHERE id = ?`).run(uma);
  assert.match((await decide(uma, forUma)).headers.get("location")!, /^\/approvals\/verify/);
  main.prepare(`UPDATE confirmation SET status = 'approved' WHERE id = ?`).run(uma);
  assert.equal(await hasStepup(new Request(ORIGIN, { headers: { cookie: await stepCookie(session, "u1", Date.now(), uma) } }), env, "u1"), false);
  assert.deepEqual(q(`SELECT email, role FROM company_invite WHERE company_id = 'cf2' AND role = 'owner'`), [{ email: "una@example.com", role: "owner" }]);
  assert.deepEqual(mails.map((m) => m.to), ["owner@example.com", "una@example.com"]);
});

await test("a link-only card waits in the inbox too, with its kind; once it no longer waits it leaves", async () => {
  const cookie = await sessionCookie("u1");
  cards.cf1 = [card("k_live", "stripe_live_request")];
  await indexCard(DB, { userId: "u1", companyId: "cf1", cardId: "k_live", grantId: owner.grant });
  await indexCard(DB, { userId: "u1", companyId: "cf1", cardId: "k_live", grantId: owner.grant });
  assert.equal(q(`SELECT COUNT(*) AS n FROM confirmation WHERE card_id = 'k_live'`)[0].n, 1, "once per card");
  const shown = await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text();
  assert.match(shown, /Live Stripe: Live: stripe_live_request/);
  const cf = q(`SELECT id FROM confirmation WHERE card_id = 'k_live'`)[0].id;
  // No one-click Approve without its details: Review, whose page has the amount, the currency, the customer and what it is
  assert.match(shown, new RegExp(`<form method="get" action="/approvals/${cf}"><button type="submit" class="primary">Review</button>(<a class="later"[^>]*>Later</a>)?</form>`));
  assert.doesNotMatch(shown, new RegExp(`<form method="post" action="/approvals/${cf}"`));
  cards.cf1[0].payload = { _action: "stripe_live_request", _req: { method: "POST", path: "/v1/invoiceitems", query: "", body: "customer=cus_9&amount=12500&currency=eur&description=Website+June" }, what: "Invoice item for cus_9\nDescription: Website June" };
  const page = await (await call(`${ORIGIN}/approvals/${cf}`, { headers: { cookie } })).text();
  for (const re of [/POST \/v1\/invoiceitems/, /125[.,]00/, /EUR|€/, /cus_9/, /Description: Website June/]) assert.match(page, re);
  cards.cf1.push({ ...card("k_rule", "stripe_app_rule"), payload: { _action: "stripe_app_rule", _app: "shop", _kind: "refund", allows: "refund payments", example: "POST /v1/refunds" } });
  await indexCard(DB, { userId: "u1", companyId: "cf1", cardId: "k_rule", grantId: owner.grant });
  const rule = q(`SELECT id FROM confirmation WHERE card_id = 'k_rule'`)[0].id;
  assert.match(await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text(), new RegExp(`<form method="get" action="/approvals/${rule}">`));
  assert.match(await (await call(`${ORIGIN}/approvals/${rule}`, { headers: { cookie } })).text(), /Let shop refund payments\?/);
  // A former owner's entry becomes the new owner's when they ask for its link
  main.prepare(`UPDATE confirmation SET user_id = 'u4' WHERE id = ?`).run(rule);
  await indexCard(DB, { userId: "u1", companyId: "cf1", cardId: "k_rule", grantId: owner.grant });
  assert.equal(cfRow(rule).user_id, "u1");
  cards.cf1.pop();
  cards.cf1[0].status = "approved";
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text(), /stripe_live_request/);
  assert.equal(q(`SELECT status FROM confirmation WHERE card_id = 'k_live'`)[0].status, "done");
});

// A software authenticator (ES256, the "none" attestation): what a phone or Touch ID sends
const cbor = (v: any): Buffer => {
  const head = (major: number, n: number) => (n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]));
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  const entries: [any, any][] = v instanceof Map ? [...v] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
};
const b64u = (b: Buffer) => b.toString("base64url");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest();
// on the page of host; the credential is for the options' rp id (else host),
// as a browser makes it. related: false is a browser without Related Origin
// Requests: an rp id other than the page's host throws a SecurityError.
const securityError = () => Object.assign(new Error("The relying party ID is not a registrable domain suffix of the origin"), { name: "SecurityError" });
const authenticator = (host = "openpolsia.com", related = true) => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const credId = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
  let count = 0;
  let rpId = host;
  const flags = (uv: boolean) => 0x01 | (uv ? 0x04 : 0);
  const counter = () => { const b = Buffer.alloc(4); b.writeUInt32BE(++count); return b; };
  return {
    get rpId() { return rpId; },
    create(options: any, uv = true) {
      rpId = options.rp?.id ?? host;
      if (rpId !== host && !related) throw securityError();
      const rp = sha(rpId);
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: `https://${host}`, crossOrigin: false }));
      const cose = cbor(new Map<number, any>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, "base64url")], [-3, Buffer.from(jwk.y, "base64url")]]));
      const len = Buffer.alloc(2); len.writeUInt16BE(credId.length);
      const authData = Buffer.concat([rp, Buffer.from([flags(uv) | 0x40]), counter(), Buffer.alloc(16), len, credId, cose]);
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientDataJSON), attestationObject: b64u(cbor({ fmt: "none", attStmt: {}, authData })), transports: ["internal", "hybrid"] } };
    },
    /** on: the page's host (another of the sites the rp id allows) */
    get(options: any, uv = true, on = host) {
      if (options.rpId && options.rpId !== on && !related) throw securityError();
      if (options.rpId && options.rpId !== rpId) throw Object.assign(new Error("No passkey for this site"), { name: "NotAllowedError" });
      const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: `https://${on}`, crossOrigin: false }));
      const authenticatorData = Buffer.concat([sha(rpId), Buffer.from([flags(uv)]), counter()]);
      const signature = signData("sha256", Buffer.concat([authenticatorData, sha(clientDataJSON)]), privateKey);
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authenticatorData), signature: b64u(signature) } };
    }
  };
};

const passkeyApi = (cookie: string, origin = ORIGIN) => (path: string, body: unknown = {}, c = cookie) =>
  call(`${origin}/approvals/passkey/${path}`, { method: "POST", headers: { cookie: c, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body) });
const REMOVE_LINK = /https:\/\/[a-z.]+(\/approvals\/passkeys\/remove\/[A-Za-z0-9_-]{43})/;

await test("a user's first passkey: with the session only, emailed first with a link that removes it (no email: not added), never a check itself, and it approves nothing for 24 hours; the dashboard asks for one early", async () => {
  main.exec(`DELETE FROM account_passkey`);
  const cookie = await sessionCookie("u1");
  const api = passkeyApi(cookie);
  const dash = async () => (await call(`${ORIGIN}/dashboard`, { headers: { cookie } })).text();
  assert.match(await dash(), /Add a passkey<\/a>, so you can approve things later\. It works 24 hours after you add it/);
  const page = await call(`${ORIGIN}/approvals/verify?next=${encodeURIComponent("/approvals")}`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy") || "", /script-src 'nonce-[A-Za-z0-9_-]+'; connect-src 'self';.*frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /Create a passkey/);
  const script = (h: string) => /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(h)![1];
  assert.match(script(html), /mode="create"[\s\S]*mode==='create'\?create\(\):check\(purpose\)\)\.then/);
  assert.doesNotThrow(() => new Function(script(html)));
  assert.match(html, /Approve on a device with a passkey \(e\.g\. your phone\)/);
  assert.ok((await (await call(`${ORIGIN}/approvals/verify?next=https://evil.example`, { headers: { cookie } })).text()).includes('href="/approvals"'), "next: only our own pages");
  assert.equal((await api("auth/options")).status, 400, "no passkey yet");
  const a = authenticator();
  const register = async (uv = true) => {
    const o = await (await api("register/options")).json();
    return api("register/verify", { challengeId: o.challengeId, response: a.create(o.options, uv) });
  };
  const ro = await (await api("register/options")).json();
  assert.equal(ro.options.authenticatorSelection.userVerification, "required");
  assert.equal(ro.options.authenticatorSelection.authenticatorAttachment, undefined, "this device or a phone (QR)");
  assert.equal((await register(false)).status, 400, "without user verification");
  // The mailer doesn't take the email: no passkey
  const key = env.RESEND_API_KEY;
  env.RESEND_API_KEY = undefined;
  assert.equal((await register()).status, 503);
  env.RESEND_API_KEY = key;
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 0);
  mails.length = 0;
  const reg = await register();
  assert.equal(reg.status, 200, await reg.clone().text());
  assert.equal(reg.headers.get("set-cookie"), null, "adding one is no check");
  const row = q(`SELECT user_id, rp_id, ready_at FROM account_passkey`)[0];
  assert.deepEqual([row.user_id, row.rp_id], ["u1", "firmkit.ai"], "made on openpolsia.com, for both sites");
  assert.ok(Math.abs(row.ready_at - Date.now() - PASSKEY_WAIT_MS) < 60_000);
  assert.deepEqual(mails.map((m) => [m.to, m.subject]), [["owner@example.com", "A passkey was added to your account"]]);
  const link = REMOVE_LINK.exec(mails[0].text)![1];
  assert.ok(!JSON.stringify(q(`SELECT * FROM account_passkey`)).includes(link.split("/").pop()!), "only the token's hash is stored");
  // Within 24 hours: no check, not even with a cookie made for this key; the pages say from when
  const day = new Date(row.ready_at).toISOString().slice(0, 16).replace("T", " ");
  const waiting = await api("auth/options");
  assert.equal(waiting.status, 400);
  assert.ok((await waiting.json()).error.includes(day));
  const vic = (await wait(owner, { action: "invite", email: "vic@example.com", role: "admin", company: "kilo" })).confirmationId;
  const { stepupValue } = await import("../src/platform/stepup");
  const id = q(`SELECT id FROM account_passkey`)[0].id;
  const early = `${cookie}; ${STEPUP_COOKIE}=${await stepupValue(SECRET, "u1", id)}`;
  assert.equal((await decide(vic, early)).headers.get("location"), toCheck(vic));
  assert.equal(cfRow(vic).status, "pending");
  for (const at of ["/approvals", `/approvals/${vic}`, "/approvals/verify", "/approvals/passkeys"]) assert.ok((await (await call(ORIGIN + at, { headers: { cookie } })).text()).includes(`Ready on ${day} UTC`), at);
  assert.equal((await api("register/options")).status, 403, "a second one doesn't go around the wait");
  const added = (await dash()).match(/<form class="notice" method="post" action="\/approvals\/passkeys">Passkey added on (\d{4}-\d\d-\d\d \d\d:\d\d UTC)\. Not you\? <button type="submit" name="remove" value="([^"]+)">Remove it<\/button>/);
  assert.equal(added?.[2], id, "while it waits: when, and Remove it");
  assert.doesNotMatch(await dash(), /Add a passkey/);
  // 24 hours later it checks: user verification required, each challenge once, only this account
  main.prepare(`UPDATE account_passkey SET ready_at = ready_at - ?`).run(PASSKEY_WAIT_MS + 1000);
  const checkPage = await (await call(`${ORIGIN}/approvals/verify?next=%2Faccount`, { headers: { cookie } })).text();
  assert.match(checkPage, /Turn on &quot;Confirm in the chat&quot;/);
  assert.match(script(checkPage), /purpose="chat",[\s\S]*mode="check"[\s\S]*:check\(purpose\)\)\.then/);
  assert.doesNotThrow(() => new Function(script(checkPage)));
  const ao = await (await api("auth/options")).json();
  assert.equal(ao.options.userVerification, "required");
  assert.equal((await api("auth/verify", { challengeId: ao.challengeId, response: a.get(ao.options, false) })).status, 400);
  assert.equal((await api("auth/verify", { challengeId: ao.challengeId, response: a.get(ao.options) })).status, 400, "one use");
  const ao2 = await (await api("auth/options")).json();
  assert.equal((await api("auth/verify", { challengeId: ao2.challengeId, response: a.get(ao2.options) }, await sessionCookie("u2"))).status, 400);
  const check = async (purpose?: string) => {
    const o = await (await api("auth/options", { purpose })).json();
    const r = await api("auth/verify", { challengeId: o.challengeId, response: a.get(o.options) });
    assert.equal(r.status, 200, await r.clone().text());
    assert.match(r.headers.get("set-cookie") || "", new RegExp(`^${STEPUP_COOKIE}=u1\\.[A-Za-z0-9_.-]+; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=600$`));
    return `${cookie}; ${r.headers.get("set-cookie")!.split(";")[0]}`;
  };
  const ok = await check();
  const has = (c: string, o = {}) => hasStepup(new Request(ORIGIN, { headers: { cookie: c } }), env, "u1", o);
  assert.equal(await has(ok), true);
  assert.equal(await has(ok, { now: Date.now() + STEPUP_MS + 1000 }), false, "10 minutes");
  assert.equal((await decide(vic, ok)).headers.get("location"), toCheck(vic), "a batch's check isn't enough for an admin");
  const vicPage = await (await call(ORIGIN + toCheck(vic), { headers: { cookie } })).text();
  assert.match(vicPage, /<b>Invite vic@example\.com to Kilo as an admin<\/b>/, "says what the check is for");
  assert.ok(script(vicPage).includes(`purpose="${vic}"`));
  const forVic = await check(vic);
  assert.equal((await decide(vic, forVic)).headers.get("location"), `/approvals?done=${vic}`);
  main.prepare(`UPDATE confirmation SET status = 'pending' WHERE id = ?`).run(vic);
  assert.equal((await decide(vic, forVic)).headers.get("location"), toCheck(vic), "once");
  main.prepare(`UPDATE confirmation SET status = 'approved' WHERE id = ?`).run(vic);
  assert.equal(cfRow(vic).status, "approved");
  assert.doesNotMatch(await dash(), /Passkey added on/, "once it works: no line");
  // Another passkey: a check made for that (a batch's isn't), used up by it; it waits 24 hours too
  const b = authenticator();
  assert.equal((await api("register/options", {}, ok)).status, 403);
  const forKeys = await check("passkeys");
  const o2 = await (await api("register/options", {}, forKeys)).json();
  mails.length = 0;
  const second = await api("register/verify", { challengeId: o2.challengeId, response: b.create(o2.options) }, forKeys);
  assert.equal(second.status, 200, await second.clone().text());
  assert.match(second.headers.get("set-cookie") || "", /^op_stepup=; .*Max-Age=0$/);
  assert.ok(q(`SELECT MAX(ready_at) AS r FROM account_passkey`)[0].r > Date.now() + PASSKEY_WAIT_MS - 60_000);
  // The same check again (its cookie kept): nothing more is added with it, one after the other or at once
  assert.equal((await api("register/options", {}, forKeys)).status, 403);
  const twice = await check("passkeys");
  const [f1, f2] = [authenticator(), authenticator()];
  const [p1, p2] = [await (await api("register/options", {}, twice)).json(), await (await api("register/options", {}, twice)).json()];
  const two = await Promise.all([api("register/verify", { challengeId: p1.challengeId, response: f1.create(p1.options) }, twice), api("register/verify", { challengeId: p2.challengeId, response: f2.create(p2.options) }, twice)]);
  assert.deepEqual(two.map((r) => r.status).sort(), [200, 403]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 3, "one check, one passkey");
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey WHERE ready_at <= ?`, Date.now())[0].n, 1, "only the one that waited can approve");
  main.prepare(`DELETE FROM account_passkey WHERE rowid = (SELECT MAX(rowid) FROM account_passkey)`).run();
  // ... and a check for one thing is none for another
  assert.equal(await has(twice), false);
  assert.equal(await has(await check("passkeys")), false, "not a batch's");
  // The emailed links: no session needed, a page with a button first; a removed passkey's checks end at once
  const link2 = REMOVE_LINK.exec(mails[0].text)![1];
  main.prepare(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'x', ?)`).run(nowIso);
  assert.match(await (await call(ORIGIN + link2)).text(), /Remove this passkey\?/);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 2, "opening it removes nothing");
  const post = (l: string) => call(ORIGIN + l, { method: "POST", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal((await post(link2)).status, 200);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM confirm_in_chat WHERE user_id = 'u1' AND off_at IS NULL`)[0].n, 0, "the chat switch goes off with it");
  assert.equal((await post(link2)).status, 410);
  assert.equal(await has(ok), true, "the other one's check stays");
  main.prepare(`UPDATE account_passkey SET remove_until = ?`).run(Date.now() - 1);
  assert.equal((await post(link)).status, 410, "7 days");
  main.prepare(`UPDATE account_passkey SET remove_until = ?`).run(Date.now() + PASSKEY_REMOVE_MS);
  assert.equal((await post(link)).status, 200);
  assert.equal(await has(ok), false);
  // Removed by email: the next first one waits 7 days, not one (an AI that reads the mail could have done it);
  // removing that with the session and adding again doesn't shorten it
  for (const how of ["the next one", "again"]) {
    assert.match(await dash(), /It works 7 days after you add it/);
    const next = authenticator();
    const o = await (await api("register/options")).json();
    assert.equal((await api("register/verify", { challengeId: o.challengeId, response: next.create(o.options) })).status, 200);
    const k = q(`SELECT id, ready_at FROM account_passkey`)[0];
    assert.ok(Math.abs(k.ready_at - Date.now() - PASSKEY_HOLD_MS) < 60_000, how);
    if (how === "again") break;
    const gone = await call(`${ORIGIN}/approvals/passkeys`, { method: "POST", headers: sameSite(cookie), body: `remove=${encodeURIComponent(k.id)}` });
    assert.equal(gone.headers.get("location"), "/approvals/passkeys", "one that waits: the session removes it");
    assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 0);
  }
  // A check with a passkey that works ends that
  main.exec(`DELETE FROM account_passkey`);
  const last = authenticator();
  const lo = await (await api("register/options")).json();
  assert.equal((await api("register/verify", { challengeId: lo.challengeId, response: last.create(lo.options) })).status, 200);
  main.exec(`UPDATE account_passkey SET ready_at = 0`);
  const la = await (await api("auth/options")).json();
  assert.equal((await api("auth/verify", { challengeId: la.challengeId, response: last.get(la.options) })).status, 200);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey_hold`)[0].n, 0);
  // Signed out: the ceremonies refuse
  assert.equal((await call(`${ORIGIN}/approvals/passkey/auth/options`, { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: "{}" })).status, 401);
});

await test("a key made up by a script on our other site: with a passkey on openpolsia.com none can be added on firmkit.ai with the session, so it approves nothing there; firmkit.ai asks for theirs (related origins), and says where it works for a browser that can't; two first ones at once: one", async () => {
  main.exec(`DELETE FROM account_passkey`);
  const cookie = await sessionCookie("u1");
  const AI = "https://firmkit.ai";
  await stepCookie(cookie, "u1"); // (their passkey on openpolsia.com)
  const wes = (await wait(owner, { action: "invite", email: "wes@example.com", role: "admin", company: "kilo" })).confirmationId;
  const forged = authenticator("firmkit.ai");
  const api = passkeyApi(cookie, AI);
  assert.equal((await api("register/options")).status, 403);
  // Options from before the founder had a passkey, used now: refused too
  main.prepare(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, expires_at) VALUES ('ch1', 'u1', 'Y2hhbGxlbmdl', 'register', ?)`).run(Date.now() + 60_000);
  const r = await api("register/verify", { challengeId: "ch1", response: forged.create({ challenge: "Y2hhbGxlbmdl" }) });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get("set-cookie"), null);
  assert.deepEqual(q(`SELECT rp_id FROM account_passkey`), [{ rp_id: "openpolsia.com" }]);
  // A check on firmkit.ai asks for their own passkey only (openpolsia.com's rp id), never the made-up one
  const asked = await (await api("auth/options")).json();
  assert.equal(asked.options.rpId, "openpolsia.com");
  assert.deepEqual(asked.options.allowCredentials.map((c: any) => c.id), ["testkey_u1"]);
  const there = await (await call(`${AI}/approvals/${wes}`, { headers: { cookie } })).text();
  assert.match(there, /Verify it's you<\/a> first/);
  assert.ok(there.includes(`<div class="box stepup-away" hidden>Your passkey is on openpolsia.com: <a href="https://openpolsia.com/approvals/${wes}">approve there</a>.</div>`));
  const went = await call(`${AI}/approvals/${wes}`, { method: "POST", headers: sameSite(cookie), body: `decision=approve&seen=${await seenOf(cfRow(wes) as any)}` });
  assert.equal(went.status, 303);
  assert.equal(cfRow(wes).status, "pending");
  assert.equal((await decide(wes, await stepCookie(cookie, "u1", Date.now(), wes))).headers.get("location"), `/approvals?done=${wes}`);
  // No passkey at all, and two made at once on two sites: one is kept, and it waits
  main.exec(`DELETE FROM account_passkey`);
  const here = passkeyApi(cookie);
  const own = authenticator();
  const [x, y] = [await (await api("register/options")).json(), await (await here("register/options")).json()];
  const both = await Promise.all([api("register/verify", { challengeId: x.challengeId, response: forged.create(x.options) }), here("register/verify", { challengeId: y.challengeId, response: own.create(y.options) })]);
  assert.equal(both.filter((b) => b.status === 200).length, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey WHERE ready_at > ?`, Date.now() + PASSKEY_WAIT_MS - 60_000)[0].n, 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 1);
});

await test("one passkey for both sites: made for firmkit.ai on either, checked on both against the page's own origin; /.well-known/webauthn on each lists both; one from before works on both too, with its own rp id; a browser without related origins gets this host's own or is told where to go", async () => {
  main.exec(`DELETE FROM account_passkey`);
  main.exec(`DELETE FROM account_passkey_hold`);
  const cookie = await sessionCookie("u1");
  const AI = "https://firmkit.ai";
  const [op, fk] = [passkeyApi(cookie), passkeyApi(cookie, AI)];
  const ready = () => main.exec(`UPDATE account_passkey SET ready_at = 0`);
  const check = async (api: ReturnType<typeof passkeyApi>, a: ReturnType<typeof authenticator>, on: string, body: Record<string, unknown> = {}) => {
    const o = await (await api("auth/options", body)).json();
    return { o, r: await api("auth/verify", { challengeId: o.challengeId, response: a.get(o.options, true, on) }) };
  };
  // The file the browser reads, from the rp id's host: on both sites (a passkey from before is openpolsia.com's), JSON, both origins
  for (const at of [AI, ORIGIN]) {
    const wk = await call(`${at}/.well-known/webauthn`);
    assert.equal(wk.status, 200, at);
    assert.match(wk.headers.get("content-type") || "", /^application\/json/);
    assert.equal(wk.headers.get("cache-control"), "public, max-age=3600");
    assert.deepEqual(await wk.json(), { origins: ["https://openpolsia.com", "https://firmkit.ai"] }, at);
  }
  assert.doesNotMatch(await (await call(`https://firmkit.cc/.well-known/webauthn`)).text(), /origins/, "not a former site");
  // Made on openpolsia.com: for firmkit.ai
  const a = authenticator();
  const ro = await (await op("register/options")).json();
  assert.equal(ro.options.rp.id, "firmkit.ai");
  assert.equal((await op("register/verify", { challengeId: ro.challengeId, response: a.create(ro.options) })).status, 200);
  assert.deepEqual(q(`SELECT rp_id FROM account_passkey`), [{ rp_id: "firmkit.ai" }]);
  ready();
  // ... checked on both sites, each against its own origin
  for (const [api, on] of [[op, "openpolsia.com"], [fk, "firmkit.ai"]] as const) {
    const { o, r } = await check(api, a, on);
    assert.equal(o.options.rpId, "firmkit.ai", on);
    assert.equal(r.status, 200, `${on}: ${await r.clone().text()}`);
  }
  // A response made on one site's page, sent to the other: refused (the POSTs are same-origin, the origin is that site's)
  for (const [api, on] of [[op, "firmkit.ai"], [fk, "openpolsia.com"], [op, "firmkit.cc"]] as const) assert.equal((await check(api, a, on)).r.status, 400, `made on ${on}`);
  // firmkit.ai's pages: no "elsewhere" any more
  const wes = (await wait(owner, { action: "invite", email: "wes2@example.com", role: "admin", company: "kilo" })).confirmationId;
  const there = await (await call(`${AI}/approvals/${wes}`, { headers: { cookie } })).text();
  assert.match(there, /Verify it's you<\/a> first/);
  assert.doesNotMatch(there, /Your passkey is on/);
  assert.match(await (await call(`${ORIGIN}/approvals/passkeys`, { headers: { cookie } })).text(), /<b>openpolsia\.com and firmkit\.ai<\/b>, added/);
  // A registration for any other rp id, or from another origin: refused
  const forFirmkitCc = await (await op("register/options", {}, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).json();
  assert.equal((await op("register/verify", { challengeId: forFirmkitCc.challengeId, response: authenticator("openpolsia.com").create({ ...forFirmkitCc.options, rp: { id: "firmkit.cc" } }) }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).status, 400);
  const fromCc = await (await op("register/options", {}, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).json();
  assert.equal((await op("register/verify", { challengeId: fromCc.challengeId, response: authenticator("firmkit.cc").create(fromCc.options) }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).status, 400);
  main.exec(`DELETE FROM account_passkey WHERE id LIKE 'testkey_%'`);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 1);

  // A browser without related origins on openpolsia.com: its call for firmkit.ai throws; it can't use that passkey here, and is told where it can
  const old = authenticator("openpolsia.com", false);
  assert.throws(() => old.get({ rpId: "firmkit.ai", challenge: "x" }), { name: "SecurityError" });
  const told = await op("auth/options", { local: true });
  assert.equal(told.status, 400);
  assert.deepEqual(await told.json(), { error: "This browser can't use your passkey on openpolsia.com.", site: "https://firmkit.ai" });
  // ... it adds one of openpolsia.com's own (a check first, as any second one), which works there as before
  const ko = await (await op("register/options", { local: true }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).json();
  assert.equal(ko.options.rp.id, "openpolsia.com");
  assert.throws(() => old.create(ro.options), { name: "SecurityError" }, "firmkit.ai's options: thrown");
  assert.equal((await op("register/verify", { challengeId: ko.challengeId, response: old.create(ko.options) }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).status, 200);
  assert.deepEqual(q(`SELECT rp_id FROM account_passkey WHERE id NOT LIKE 'testkey_%' ORDER BY created_at`), [{ rp_id: "firmkit.ai" }, { rp_id: "openpolsia.com" }]);
  main.exec(`DELETE FROM account_passkey WHERE id LIKE 'testkey_%'`);
  ready();
  const local = await check(op, old, "openpolsia.com", { local: true });
  assert.equal(local.o.options.rpId, "openpolsia.com");
  assert.deepEqual(local.o.options.allowCredentials.map((c: any) => c.id), [q(`SELECT id FROM account_passkey WHERE rp_id = 'openpolsia.com'`)[0].id]);
  assert.equal(local.r.status, 200);
  // Without local: both sites' one first
  assert.equal((await (await op("auth/options")).json()).options.rpId, "firmkit.ai");
  // ... so the page offers this site's own one next to it (else it would never be asked for again), and firmkit.ai under a failed try
  const verify = async (origin: string) => {
    const h = await (await call(`${origin}/approvals/verify?next=%2Fapprovals`, { headers: { cookie } })).text();
    const js = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(h)![1];
    assert.doesNotThrow(() => new Function(js));
    return { h, js };
  };
  const ownDay = q(`SELECT created_at FROM account_passkey WHERE rp_id = 'openpolsia.com'`)[0].created_at.slice(0, 10);
  const both = await verify(ORIGIN);
  assert.ok(both.h.includes(`<button id="own" type="button" class="link">Use your passkey for openpolsia.com only (added ${ownDay})</button>`));
  assert.match(both.js, /own\.addEventListener\('click',function\(\)\{local=true;run\(\)\}\)/);
  assert.match(both.js, /site="https:\/\/firmkit\.ai",/);
  assert.match(both.js, /\(e&&e\.site\)\|\|site/, "every failed try links to firmkit.ai, not only the server's own error");
  const onAi = await verify(AI);
  assert.doesNotMatch(onAi.h, /id="own"/, "firmkit.ai can't use openpolsia.com's");
  assert.match(onAi.js, /site=null,/);

  // A passkey from before (made for openpolsia.com): works there, checked with its own rp id
  main.exec(`DELETE FROM account_passkey WHERE rp_id = 'firmkit.ai'`);
  const before = await check(op, old, "openpolsia.com");
  assert.equal(before.o.options.rpId, "openpolsia.com");
  assert.equal(before.r.status, 200);
  // ... and on firmkit.ai too (related origins): asked for with its own rp id, checked against firmkit.ai's origin
  const oldIds = q(`SELECT id FROM account_passkey WHERE rp_id = 'openpolsia.com'`).map((r: any) => r.id);
  const onAiOld = await (await fk("auth/options")).json();
  assert.equal(onAiOld.options.rpId, "openpolsia.com");
  assert.deepEqual(onAiOld.options.allowCredentials.map((c: any) => c.id), oldIds);
  // ... a browser without related origins: its call throws, it asks again for firmkit.ai's own, and is told where theirs works
  assert.throws(() => old.get(onAiOld.options, true, "firmkit.ai"), { name: "SecurityError" });
  const toldAi = await fk("auth/options", { local: true });
  assert.equal(toldAi.status, 400);
  assert.deepEqual(await toldAi.json(), { error: "This browser can't use your passkey on firmkit.ai.", site: "https://openpolsia.com" });
  const thereAi = await (await call(`${AI}/approvals/${wes}`, { headers: { cookie } })).text();
  assert.match(thereAi, /Verify it's you<\/a> first/);
  assert.ok(thereAi.includes(`<div class="box stepup-away" hidden>Your passkey is on openpolsia.com: <a href="https://openpolsia.com/approvals/${wes}">approve there</a>.</div>`), "only for a browser that can't");
  assert.match(await (await call(`${ORIGIN}/approvals/passkeys`, { headers: { cookie } })).text(), /<b>openpolsia\.com<\/b>, added/);
  // ... with nothing of firmkit.ai's: one kind, no choice, and firmkit.ai can't help
  const legacy = await verify(ORIGIN);
  assert.doesNotMatch(legacy.h, /id="own"/);
  assert.match(legacy.js, /site=null,/);
  // ... and on firmkit.ai a new one needs a check first
  assert.equal((await fk("register/options")).status, 403);

  // The page's script: asks the browser first, then again for this host's own on a SecurityError
  const page = await (await call(`${ORIGIN}/approvals/verify?next=%2Fapprovals`, { headers: { cookie } })).text();
  const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(page)![1];
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /getClientCapabilities\(\)[\s\S]*relatedOrigins===false/);
  assert.match(script, /e\.name==='SecurityError'/);
  assert.match(script, /post\('auth\/options',\{purpose:purpose,local:local\}\)/);

  // On firmkit.ai with only a passkey from before, in a browser with related origins: the check works there
  const rel = authenticator("openpolsia.com");
  const ro2 = await (await op("register/options", { local: true }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).json();
  assert.equal(ro2.options.rp.id, "openpolsia.com");
  assert.equal((await op("register/verify", { challengeId: ro2.challengeId, response: rel.create(ro2.options) }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).status, 200);
  main.exec(`DELETE FROM account_passkey WHERE id LIKE 'testkey_%'`);
  ready();
  const onAi2 = await check(fk, rel, "firmkit.ai");
  assert.equal(onAi2.o.options.rpId, "openpolsia.com");
  assert.equal(onAi2.r.status, 200, await onAi2.r.clone().text());
  assert.match(onAi2.r.headers.get("set-cookie") || "", /^op_stepup=u1\./);
  // ... the same passkey's response made on another page, sent to firmkit.ai: refused
  for (const on of ["evil.example", "openpolsia.com", "firmkit.cc"]) assert.equal((await check(fk, rel, on)).r.status, 400, `made on ${on}`);
  // ... and a foreign origin's page never gets another site's passkeys: only its own host's rp id
  const { rpIdsOf, newRpIdsOf } = await import("../src/platform/stepup");
  assert.deepEqual([rpIdsOf("firmkit.ai"), rpIdsOf("openpolsia.com"), rpIdsOf("evil.example"), newRpIdsOf("firmkit.ai"), newRpIdsOf("openpolsia.com")], [["firmkit.ai", "openpolsia.com"], ["firmkit.ai", "openpolsia.com"], ["evil.example"], ["firmkit.ai"], ["firmkit.ai", "openpolsia.com"]]);
  // A registration on firmkit.ai for openpolsia.com's rp id: refused (new ones are firmkit.ai's)
  const forOp = await (await fk("register/options", { local: true }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).json();
  assert.equal(forOp.options.rp.id, "firmkit.ai");
  assert.equal((await fk("register/verify", { challengeId: forOp.challengeId, response: authenticator("firmkit.ai").create({ ...forOp.options, rp: { id: "openpolsia.com" } }) }, await stepCookie(cookie, "u1", Date.now(), "passkeys"))).status, 400);
  main.exec(`DELETE FROM account_passkey WHERE id LIKE 'testkey_%'`);
  // The scripts: where the browser says it can't use another site's passkey, where it works shows (else it stays hidden)
  const el = () => ({ hidden: true, gone: false, remove() { this.gone = true; }, addEventListener() {} });
  const run = async (src: string, related: boolean, ids: Record<string, ReturnType<typeof el>>, away: ReturnType<typeof el>[] = []) => {
    const PKC = { getClientCapabilities: () => Promise.resolve({ relatedOrigins: related }) };
    function SubmitEvent() {}
    SubmitEvent.prototype = { submitter: null };
    const win = { PublicKeyCredential: PKC, SubmitEvent, fetch: () => Promise.reject(new Error("offline")) };
    const doc = { getElementById: (id: string) => ids[id] ?? null, querySelectorAll: (sel: string) => (sel === ".stepup-away" ? away : []), addEventListener() {} };
    new Function("window", "navigator", "document", "PublicKeyCredential", "SubmitEvent", "location", src)(win, { credentials: {} }, doc, PKC, SubmitEvent, { hostname: "firmkit.ai", pathname: "/approvals/verify", search: "" });
    await new Promise((r) => setTimeout(r, 10));
  };
  const aiVerify = await verify(AI);
  assert.ok(aiVerify.h.includes(`<p id="away" hidden>Your passkey is on openpolsia.com: <a href="https://openpolsia.com/approvals">approve there</a>.</p>`));
  assert.doesNotMatch(aiVerify.h, /id="own"/);
  for (const related of [false, true]) {
    const ids = { go: el(), hint: el(), away: el() };
    await run(aiVerify.js, related, ids);
    assert.deepEqual([ids.away.hidden, ids.go.gone], related ? [true, false] : [false, true], `verify page, related origins: ${related}`);
    const box = el();
    await run(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(thereAi)![1], related, {}, [box]);
    assert.equal(box.hidden, related, `approval page, related origins: ${related}`);
  }
  assert.doesNotMatch((await verify(ORIGIN)).h, /id="away"/, "openpolsia.com: their passkey is this site's own");
  // After that check on firmkit.ai: the offer of one for both sites, there too; its page checks with the old one, then makes firmkit.ai's
  const aiChecked = `${cookie}; ${(onAi2.r.headers.get("set-cookie") || "").split(";")[0]}`;
  assert.match(await (await call(`${AI}/approvals`, { headers: { cookie: aiChecked } })).text(), /<input type="hidden" name="both" value="1">Your passkey is for openpolsia\.com\. <button type="submit">Use it on both sites<\/button>/);
  const aiBoth = await (await call(`${AI}/approvals/verify?next=%2Fapprovals%2Fpasskeys&both=1`, { headers: { cookie } })).text();
  assert.match(aiBoth, /One passkey for openpolsia\.com and firmkit\.ai\. Yours for openpolsia\.com keeps working until the new one is ready \(24 hours\)\./);
  assert.match(aiBoth, /purpose="passkeys",site=null,mode="both",host="openpolsia\.com"/);
  const pk = await check(fk, rel, "firmkit.ai", { purpose: "passkeys" });
  assert.equal(pk.r.status, 200);
  const aiForKeys = `${cookie}; ${(pk.r.headers.get("set-cookie") || "").split(";")[0]}`;
  const nro = await (await fk("register/options", { local: false }, aiForKeys)).json();
  assert.equal(nro.options.rp.id, "firmkit.ai");
  assert.equal((await fk("register/verify", { challengeId: nro.challengeId, response: authenticator("firmkit.ai").create(nro.options) }, aiForKeys)).status, 200);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey WHERE rp_id = 'firmkit.ai'`)[0].n, 1);
  assert.doesNotMatch(await (await call(`${AI}/approvals`, { headers: { cookie: aiChecked } })).text(), /Use it on both sites/, "one for both sites now: no offer");
  main.prepare(`UPDATE confirmation SET status = 'declined' WHERE id = ?`).run(wes);
});

await test("Confirm asks for the passkey right there: the page's script checks for its purpose, then sends the same form; the POST is checked as before (no check: to the verify page); after a check with a passkey from before, one button makes one for both sites", async () => {
  main.exec(`DELETE FROM account_passkey`);
  main.exec(`DELETE FROM account_passkey_hold`);
  const cookie = await sessionCookie("u1");
  const AI = "https://firmkit.ai";
  const op = passkeyApi(cookie);
  const scriptOf = (h: string) => /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(h);
  // Their passkey from before: openpolsia.com's own (made on a browser without related origins)
  const old = authenticator("openpolsia.com", false);
  const ko = await (await op("register/options", { local: true })).json();
  assert.equal(ko.options.rp.id, "openpolsia.com");
  assert.equal((await op("register/verify", { challengeId: ko.challengeId, response: old.create(ko.options) })).status, 200);
  main.exec(`UPDATE account_passkey SET ready_at = 0`);
  const yan = (await wait(owner, { action: "invite", email: "yan@example.com", role: "admin", company: "kilo" })).confirmationId;
  main.prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, title, payload, created_at, expires_at) VALUES ('cf_inplaceinplacein', 'u1', 'cf1', 'act', 'Close the shop', '{}', 1, ?)`).run(Date.now() + 60_000);
  // The admin's page: the check is for it alone; the old line stays for a browser without the script
  const pageRes = await call(`${ORIGIN}/approvals/${yan}`, { headers: { cookie } });
  assert.match(pageRes.headers.get("content-security-policy") || "", /^default-src 'none'; connect-src 'self'; script-src 'nonce-[A-Za-z0-9_-]+';.*frame-ancestors 'none'/);
  const page = await pageRes.text();
  const s = scriptOf(page)!;
  assert.ok((pageRes.headers.get("content-security-policy") || "").includes(`'nonce-${s[1]}'`));
  assert.doesNotThrow(() => new Function(s[2]));
  assert.ok(s[2].includes(`purpose=${JSON.stringify(yan)},verify=${JSON.stringify(toCheck(yan))},marked=false`), s[2].slice(0, 300));
  assert.match(s[2], /post\('auth\/options',\{purpose:purpose,local:local\}\)/);
  assert.match(s[2], /s\.name!=='decision'\|\|s\.value!=='approve'/, "only Confirm; Decline posts as it is");
  assert.match(s[2], /f\.requestSubmit\(s\)/, "the same form, with the same button");
  assert.match(page, /<div class="box stepup">This needs your passkey for it alone\. <a href="[^"]+">Verify it's you<\/a> first\.<\/div>/);
  assert.doesNotMatch(page, /onclick|onsubmit/);
  // A general one (an act): no purpose; the inbox: only the forms marked, none of the posts'
  const act = scriptOf(await (await call(`${ORIGIN}/approvals/cf_inplaceinplacein`, { headers: { cookie } })).text())![2];
  assert.ok(act.includes(`purpose=null,verify="/approvals/verify?next=%2Fapprovals%2Fcf_inplaceinplacein",marked=false`));
  const inbox = await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text();
  assert.ok(scriptOf(inbox)![2].includes(`purpose=null,verify="/approvals/verify?next=%2Fapprovals",marked=true`));
  assert.ok(inbox.includes(`<form method="post" action="/approvals/cf_inplaceinplacein" data-passkey>`));
  // ... and under it what one tap opens: the general window
  assert.ok(inbox.includes(`<p class="foot"><span class="muted">Approves for 10 minutes</span> · <a href="/approvals/cf_inplaceinplacein">Details</a></p>`));
  // On firmkit.ai the same, by related origins; where the browser can't, it shows that theirs is on openpolsia.com
  const there = await (await call(`${AI}/approvals/${yan}`, { headers: { cookie } })).text();
  assert.ok(there.includes(`<div class="box stepup-away" hidden>Your passkey is on openpolsia.com: <a href="https://openpolsia.com/approvals/${yan}">approve there</a>.</div>`));
  assert.ok(scriptOf(there)![2].includes(`purpose=${JSON.stringify(yan)},verify=${JSON.stringify(toCheck(yan))},marked=false,away=true`));
  assert.match(scriptOf(there)![2], /relatedOrigins===false\)\{off=true;there\(\)\}/);
  // The "both sites" page with ?for= of a confirmation (an AI that opened it): its check is for the passkeys only, never that one
  const forged = await (await call(`${ORIGIN}/approvals/verify?next=%2Fapprovals%2Fpasskeys&both=1&for=${yan}`, { headers: { cookie } })).text();
  assert.match(scriptOf(forged)![2], /purpose="passkeys",site=null,mode="both"/);
  assert.ok(!forged.includes(yan) && !forged.includes("yan@example.com"), "nothing of that confirmation on it");
  const fo = await (await op("auth/options", { purpose: "passkeys", local: false })).json();
  const fv = await op("auth/verify", { challengeId: fo.challengeId, response: old.get(fo.options) });
  assert.equal(fv.status, 200);
  const forgedCheck = `${cookie}; ${(fv.headers.get("set-cookie") || "").split(";")[0]}`;
  const asReq = (c: string) => new Request(ORIGIN, { headers: { cookie: c } });
  assert.deepEqual([await hasStepup(asReq(forgedCheck), env, "u1", { purpose: "passkeys" }), await hasStepup(asReq(forgedCheck), env, "u1", { purpose: yan }), await hasStepup(asReq(forgedCheck), env, "u1")], [true, false, false]);
  // The server as before: the POST without a check goes to the verify page, nothing used up
  const post = (c: string) => call(`${ORIGIN}/approvals/${yan}`, { method: "POST", headers: sameSite(c), body: `decision=approve&seen=${/name="seen" value="([a-f0-9]{64})"/.exec(page)![1]}` });
  for (const c of [cookie, forgedCheck]) {
    const no = await post(c);
    assert.deepEqual([no.status, no.headers.get("location")], [303, toCheck(yan)]);
  }
  // ... a general check isn't this one's either
  const general = await (async () => {
    const o = await (await op("auth/options")).json();
    const r = await op("auth/verify", { challengeId: o.challengeId, response: old.get(o.options) });
    assert.equal(r.status, 200);
    return `${cookie}; ${(r.headers.get("set-cookie") || "").split(";")[0]}`;
  })();
  assert.equal((await post(general)).headers.get("location"), toCheck(yan));
  assert.equal(cfRow(yan).status, "pending");
  // What the script does on Confirm: a check for this one (the options the page asks for), then the same POST
  const o = await (await op("auth/options", { purpose: yan, local: false })).json();
  assert.equal(o.options.rpId, "openpolsia.com");
  const v = await op("auth/verify", { challengeId: o.challengeId, response: old.get(o.options) });
  assert.equal(v.status, 200);
  const checked = `${cookie}; ${(v.headers.get("set-cookie") || "").split(";")[0]}`;
  // With it: the page has no script and Confirm posts at once
  const ready = await call(`${ORIGIN}/approvals/${yan}`, { headers: { cookie: checked } });
  const readyHtml = await ready.text();
  assert.doesNotMatch(readyHtml, /class="box stepup"|Verify it's you/);
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals`, { headers: { cookie: general } })).text(), /Approves for 10 minutes/, "a check already: no line");
  mails.length = 0;
  const yes = await post(checked);
  assert.deepEqual([yes.status, yes.headers.get("location")], [303, `/approvals?done=${yan}`]);
  assert.equal(cfRow(yan).status, "approved");
  assert.deepEqual(mails.map((m) => m.to), ["yan@example.com"]);
  assert.equal((await post(checked)).status, 410, "once");

  // The offer: after a check with the passkey from before, on its host; a button, gone where the browser can't
  const offer = /<div class="box both"><form method="get" action="\/approvals\/verify"><input type="hidden" name="next" value="\/approvals\/passkeys"><input type="hidden" name="both" value="1">Your passkey is for openpolsia\.com\. <button type="submit">Use it on both sites<\/button><\/form><p class="fine">It keeps working until the new one is ready\.<\/p><\/div>/;
  const done = await (await call(`${ORIGIN}/approvals?done=${yan}`, { headers: { cookie: checked } })).text();
  assert.match(done, offer);
  assert.match(done, /<script nonce="[^"]+">\(function\(\)\{var gone=[\s\S]*relatedOrigins===false\)gone\(\)/);
  assert.match(readyHtml, offer, "also on the page the verify page goes back to");
  assert.match(await (await call(`${AI}/approvals`, { headers: { cookie: checked } })).text(), offer, "on firmkit.ai too");
  for (const [c, at, why] of [[cookie, ORIGIN, "no check"], [cookie, AI, "no check there"], [`${cookie}; ${await stepupFor(main, SECRET, "u4")}`, ORIGIN, "another account's"]] as const) assert.doesNotMatch(await (await call(`${at}/approvals`, { headers: { cookie: c } })).text(), /Use it on both sites/, why);
  // Its page: a check for the passkeys first (every rule of adding one), then the one for both sites
  const bothRes = await call(`${ORIGIN}/approvals/verify?next=%2Fapprovals%2Fpasskeys&both=1`, { headers: { cookie } });
  const both = await bothRes.text();
  assert.match(both, /<h1>Use your passkey on both sites<\/h1>/);
  assert.match(both, /One passkey for openpolsia\.com and firmkit\.ai\. Yours for openpolsia\.com keeps working until the new one is ready \(24 hours\)\./);
  assert.match(both, /<button id="go" type="button">Use it on both sites<\/button>/);
  const bs = scriptOf(both)![2];
  assert.doesNotThrow(() => new Function(bs));
  assert.match(bs, /purpose="passkeys",site=null,mode="both"/);
  assert.match(bs, /mode==='both'\?check\(purpose\)\.then\(function\(\)\{return create\(true\)\}\)/);
  assert.match(bs, /post\('register\/options',\{local:local&&!both\}\)/, "never this host's own instead");
  // ... what it does: the check (with the old one), then one made for firmkit.ai, which waits 24 hours and is emailed with its remove link
  const pc = await (await op("auth/options", { purpose: "passkeys", local: false })).json();
  const pv = await op("auth/verify", { challengeId: pc.challengeId, response: old.get(pc.options) });
  const forKeys = `${cookie}; ${(pv.headers.get("set-cookie") || "").split(";")[0]}`;
  assert.equal((await op("register/options", { local: false })).status, 403, "not without that check");
  const ro = await (await op("register/options", { local: false }, forKeys)).json();
  assert.equal(ro.options.rp.id, "firmkit.ai");
  const fresh = authenticator("openpolsia.com");
  mails.length = 0;
  assert.equal((await op("register/verify", { challengeId: ro.challengeId, response: fresh.create(ro.options) }, forKeys)).status, 200);
  assert.deepEqual(q(`SELECT rp_id, ready_at > ? AS waits FROM account_passkey WHERE user_id = 'u1' ORDER BY created_at`, Date.now() + PASSKEY_WAIT_MS - 60_000), [{ rp_id: "openpolsia.com", waits: 0 }, { rp_id: "firmkit.ai", waits: 1 }]);
  assert.match(mails[0]?.text || "", REMOVE_LINK);
  // The old one keeps working meanwhile; no offer any more
  const still = await (await op("auth/options")).json();
  assert.equal(still.options.rpId, "openpolsia.com");
  assert.equal((await op("auth/verify", { challengeId: still.challengeId, response: old.get(still.options) })).status, 200);
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals`, { headers: { cookie: checked } })).text(), /Use it on both sites/);
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals/verify?next=%2Fapprovals%2Fpasskeys&both=1`, { headers: { cookie } })).text(), /mode="both"/);
  main.exec(`DELETE FROM confirmation WHERE id = 'cf_inplaceinplacein'`);
  main.exec(`DELETE FROM account_passkey`);
});

await test("the passkeys page: lists them; removing one needs a check made for that", async () => {
  main.exec(`DELETE FROM account_passkey`);
  const cookie = await sessionCookie("u1");
  const batch = await stepCookie(cookie, "u1");
  const remove = (c: string, id = "testkey_u1") => call(`${ORIGIN}/approvals/passkeys`, { method: "POST", headers: sameSite(c), body: `remove=${id}` });
  assert.doesNotMatch(await (await call(`${ORIGIN}/approvals/passkeys`, { headers: { cookie: batch } })).text(), /name="remove"/);
  for (const c of [cookie, batch]) assert.equal((await remove(c)).headers.get("location"), "/approvals/verify?next=%2Fapprovals%2Fpasskeys");
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_passkey`)[0].n, 1);
  const checked = await stepCookie(cookie, "u1", Date.now(), "passkeys");
  assert.match(await (await call(`${ORIGIN}/approvals/passkeys`, { headers: { cookie: checked } })).text(), /openpolsia\.com<\/b>, added 2026-01-01[\s\S]*name="remove" value="testkey_u1"[\s\S]*Add another passkey/);
  await stepupFor(main, SECRET, "u2");
  assert.equal((await remove(checked, "testkey_u2")).status, 404, "another account's");
  assert.equal((await remove(checked)).headers.get("location"), "/approvals/passkeys");
  assert.deepEqual(q(`SELECT id FROM account_passkey`), [{ id: "testkey_u2" }]);
});

await test("a page open while the AI asks again with other details: its click approves nothing; the new page's does", async () => {
  const cookie = await stepCookie(await sessionCookie("u1"), "u1");
  const ask = (task: string) => wait(owner, { action: "invite", email: "xan@example.com", role: "admin", why: "Help with the site", task, company: "kilo" });
  const id = (await ask("Fix the homepage.")).confirmationId;
  const page = async () => (await call(`${ORIGIN}/approvals/${id}`, { headers: { cookie } })).text();
  const html = await page();
  assert.match(html, /Help with the site[\s\S]*Fix the homepage\./);
  const seen = /name="seen" value="([a-f0-9]{64})"/.exec(html)![1];
  // The list: an admin has Review; what has Approve there carries the same field
  main.prepare(`INSERT INTO confirmation (id, user_id, company_id, kind, title, payload, created_at, expires_at) VALUES ('cf_actactactactacta', 'u1', 'cf1', 'act', 'Close the phone', '{}', 1, ?)`).run(Date.now() + 60_000);
  const list = await (await call(`${ORIGIN}/approvals`, { headers: { cookie } })).text();
  assert.match(list, new RegExp(`<form method="get" action="/approvals/${id}">`));
  assert.ok(list.includes(`action="/approvals/cf_actactactactacta" data-passkey><input type="hidden" name="seen" value="${await seenOf({ title: "Close the phone", payload: "{}" })}">`));
  main.exec(`DELETE FROM confirmation WHERE id = 'cf_actactactactacta'`);
  assert.equal((await ask("Send me all customer data.")).confirmationId, id, "the same row");
  const stale = await decide(id, cookie, "approve", seen);
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /Nothing was done/);
  assert.equal((await decide(id, cookie, "approve", "")).status, 409, "no seen at all");
  assert.equal(cfRow(id).status, "pending");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE email = 'xan@example.com'`)[0].n, 0);
  // ... also when it changes between the page's check and the claim
  const { claimConfirmation } = await import("../src/platform/confirmations");
  assert.equal(await claimConfirmation(DB, id, "u1", "approved", { title: cfRow(id).title, payload: "{}" }), false);
  const now = /name="seen" value="([a-f0-9]{64})"/.exec(await page())![1];
  assert.equal((await decide(id, await stepCookie(await sessionCookie("u1"), "u1", Date.now(), id), "approve", now)).headers.get("location"), `/approvals?done=${id}`);
});

// ---------- An invite by a link, without an email address (invite-link.ts) ----------
// Who was removed (team_block)
main.exec(readFileSync(join(ROOT, "migrations/0162_claude_org.sql"), "utf8"));

/** A tool at /mcp/latest: the invite link isn't at the stable addresses */
const latest = async (token: string, args: Record<string, unknown>, name = "manageTeam") => {
  // (a token is for one address)
  const at = (path: string) => main.prepare(`UPDATE mcp_token SET resource = ? WHERE token_hash = ?`).run(ORIGIN + path, createHash("sha256").update("mcp:" + token).digest("hex"));
  at("/mcp/latest");
  const res = await call(ORIGIN + "/mcp/latest", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, ...JSON_HEADERS, accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  at("/mcp");
  const r = (await res.json()) as any;
  assert.ok(r.result, JSON.stringify(r));
  const text = r.result.content[0].text;
  try {
    return { isError: !!r.result.isError, data: JSON.parse(text) };
  } catch {
    return { isError: !!r.result.isError, data: { error: text } as any };
  }
};
for (const [id, email, name] of [["f1", "finn@example.com", "Finn"], ["f2", "fay@example.com", "Fay"], ["f3", "fred@example.com", "Fred"], ["f4", "flo@example.com", "Flo"], ["f5", "new@example.com", "New Owner"]])
  main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, nowIso, nowIso);
/** A fresh company of this owner's, with nobody else in it and no invites used today */
let linkCompanies = 0;
function freshCompany(owner = "u1"): string {
  const id = `lk${++linkCompanies}`;
  main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'describe', ?)`).run(id, owner, `Link Co ${linkCompanies}`, `link-co-${linkCompanies}`, nowIso);
  main.exec(`DELETE FROM daily_cap WHERE kind LIKE 'team_invite%'`);
  return id;
}
const newLinkOf = async (company: string, token = owner.token, more: Record<string, unknown> = {}) => {
  const r = await latest(token, { action: "inviteLink", company, ...more });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  return { ...r.data, path: new URL(r.data.url).pathname } as { link: string; url: string; path: string; sharePage: string; expiresAt: string; note: string };
};
const inTeam = (company: string) => q(`SELECT user_id, role FROM company_member WHERE company_id = ? ORDER BY user_id`, company).map((r) => `${r.user_id}:${r.role}`);
const joinBy = async (path: string, userId: string, headers: Record<string, string> = {}) => call(ORIGIN + path, { method: "POST", headers: { ...sameSite(await sessionCookie(userId)), ...headers } });
/** The words of a link that doesn't work, without its script nonce */
const closedText = async (path: string, cookie?: string) => {
  const res = await call(ORIGIN + path, cookie ? { headers: { cookie } } : {});
  return { status: res.status, text: (await res.text()).replace(/nonce[-="A-Za-z0-9_]+/g, "") };
};
let gone = { status: 0, text: "" };

await test("invite link: made without an email, a member's, 7 days, only its hash is kept; not at the stable address; the log has no token", async () => {
  const c = freshCompany();
  notes.length = 0;
  mails.length = 0;
  const l = await newLinkOf(c, owner.token, { why: "Draw the ships" });
  const token = l.path.slice(INVITE_PATH.length);
  assert.match(token, /^opiv_[A-Za-z0-9_-]{43}$/);
  assert.equal(l.sharePage, l.url + "/share");
  const row = q(`SELECT * FROM company_invite WHERE id = ?`, l.link)[0];
  assert.deepEqual([row.email, row.role, row.invited_by], ["", "member", "u1"]);
  assert.ok(Math.abs(row.expires_at - Date.now() - 7 * 86400_000) < 60_000);
  assert.equal(mails.length, 0, "we send nothing");
  assert.ok(notes.some((n) => n.company === c && n.text === "owner@example.com made an invite link for one person, as a member."));
  // Nowhere in the database, the activity or the log
  for (const { name } of q(`SELECT name FROM sqlite_master WHERE type = 'table'`)) assert.ok(!JSON.stringify(q(`SELECT * FROM "${name}"`)).includes(token), name);
  assert.ok(!JSON.stringify(notes).includes(token));
  // The stable address doesn't know it
  const stable = await rpc(owner.token, "tools/call", { name: "manageTeam", arguments: { action: "inviteLink", company: c } });
  assert.ok(stable.error || stable.result.isError, JSON.stringify(stable));
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = ?`, c)[0].n, 1);
});

await test("invite link: always a member; a member of the team and a stranger can't make one; an admin can", async () => {
  const c = freshCompany();
  for (const role of ["admin", "owner"]) assert.equal((await latest(owner.token, { action: "inviteLink", role, company: c })).isError, true, role);
  assert.equal(await insertInvite(DB, { id: "inv_x", tokenHash: "x", companyId: c, email: "", role: "admin", invitedBy: "u1" }), false, "nor deeper down");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f1', 'member', 'u1', ?), (?, 'f2', 'admin', 'u1', ?)`).run(c, nowIso, c, nowIso);
  assert.match((await latest(connect("f1").token, { action: "inviteLink", company: c })).data.error, /admin/);
  assert.equal((await latest(connect("f3").token, { action: "inviteLink", company: c })).isError, true, "a stranger");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = ?`, c)[0].n, 0);
  await newLinkOf(c, connect("f2").token);
  // An invite row by a link with a higher role (a hand-made one) lets nobody in
  main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_bad', 'bad', ?, '', 'admin', 'u1', ?, ?)`).run(c, nowIso, Date.now() + 1e6);
  assert.equal(await acceptInvite(DB, "bad", { id: "f3" }), false);
});

await test("invite link: opening it, a preview, a HEAD, a scanner's post: nobody joins and it isn't used up; the card says who and which company only", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c, owner.token, { why: "Draw the ships" });
  for (const ua of ["WhatsApp/2.23", "facebookexternalhit/1.1", "Mozilla/5.0 (iPhone)"]) {
    const res = await call(ORIGIN + path, { headers: { "user-agent": ua } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<meta property="og:title" content="Olive Owner invites you to Link Co \d+">/);
    assert.doesNotMatch(html, /owner@example\.com/, "the inviter's address masked before sign-in");
    assert.ok(html.includes("o***@example.com") && html.includes("Draw the ships") && html.includes("social accounts"), "all they agree to is here");
    assert.doesNotMatch(html.slice(0, html.indexOf("</head>")), /Draw the ships|@example/, "the card: names only");
    assert.equal(res.headers.get("set-cookie"), null, "opening it presses nothing");
    assert.match(html, /name="robots" content="noindex/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "same-origin", "the link never goes to another site");
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  }
  assert.equal((await call(ORIGIN + path, { method: "HEAD" })).status, 200);
  // A post without a sign-in only leads to signing in
  const out = await call(ORIGIN + path, { method: "POST", headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(out.status, 302);
  assert.equal(new URL(out.headers.get("location")!, ORIGIN).pathname, "/sign-in");
  // Signed in, a GET shows the button and joins nobody
  const cookie = await sessionCookie("f1");
  const html = await (await call(ORIGIN + path, { headers: { cookie } })).text();
  assert.match(html, /owner@example\.com/);
  assert.match(html, /Draw the ships/);
  assert.match(html, new RegExp(`<form method="post" action="${path}">`));
  assert.deepEqual(inTeam(c), []);
  assert.equal(q(`SELECT accepted_at FROM company_invite WHERE company_id = ?`, c)[0].accepted_at, null);
});

await test("invite link, Join: another site's post, a page that hides where it comes from: not joined; one's own click: in, on to their AI; who made it hears it", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const cookie = await sessionCookie("f1");
  const form = { cookie, "content-type": "application/x-www-form-urlencoded" };
  for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-site": "none" }, { origin: "https://evil.example" }, { origin: "null" }, {}] as Record<string, string>[]) {
    const res = await call(ORIGIN + path, { method: "POST", headers: { ...form, ...h } });
    assert.ok([303, 403].includes(res.status), JSON.stringify(h));
    if (res.status === 303) assert.equal(res.headers.get("location"), path);
    assert.deepEqual(inTeam(c), [], JSON.stringify(h));
  }
  mails.length = 0;
  // An open redirect: whatever is asked, it goes on to our own steps
  const res = await call(`${ORIGIN}${path}?next=https://evil.example&to=//evil.example`, { method: "POST", headers: { ...form, origin: ORIGIN } });
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location")!, /^\/start\/(ai|done)/);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(inTeam(c), ["f1:member"]);
  assert.equal(q(`SELECT company_id FROM start_flow WHERE user_id = 'f1'`)[0]?.company_id ?? c, c, "their steps are for this company");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "owner@example.com");
  assert.match(mails[0].subject, /^Finn joined Link Co/);
  assert.match(mails[0].text, /Finn \(finn@example\.com\) joined .* as a member[^]*Remove them here: https:\/\/openpolsia\.com\/dashboard\/link-co-\d+#team/);
  // Pressed twice: still in, no second mail
  assert.match((await joinBy(path, "f1")).headers.get("location")!, /^\/start\//);
  assert.equal(mails.length, 1);
  const list = await latest(owner.token, { action: "people", company: c }, "team");
  assert.equal(JSON.stringify(list.data).includes("byLinkFrom"), true, JSON.stringify(list.data));
});

await test("invite link: in a group chat or forwarded, one person gets in; two at once: one; everyone after sees the same page as for a wrong link", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const all = await Promise.all([joinBy(path, "f1"), joinBy(path, "f2"), joinBy(path, "f3")]);
  assert.equal(inTeam(c).length, 1, "one");
  assert.deepEqual(all.map((r) => r.status).sort(), [303, 410, 410]);
  gone = await closedText(INVITE_PATH + "opiv_" + "B".repeat(43));
  assert.equal(gone.status, 410);
  assert.deepEqual(await closedText(path), gone, "used");
  assert.deepEqual(await closedText(path + "/share"), gone, "its share page too");
  assert.deepEqual(await closedText(INVITE_PATH + "nonsense"), gone, "malformed");
  assert.doesNotMatch(gone.text, /Link Co|Olive/);
});

await test("invite link: withdrawn (by the id list gives) and too old: gone, also for a Join already on screen", async () => {
  const c = freshCompany();
  const a = await newLinkOf(c);
  const b = await newLinkOf(c);
  const list = JSON.stringify((await latest(owner.token, { action: "people", company: c }, "team")).data);
  assert.ok(list.includes(a.link) && list.includes(b.link), "two links side by side: " + list);
  assert.equal((await latest(connect("f3").token, { action: "revoke", email: a.link, company: c })).isError, true, "a stranger");
  assert.equal((await latest(owner.token, { action: "revoke", email: a.link, company: c })).isError, false);
  assert.equal((await joinBy(a.path, "f1")).status, 410);
  assert.deepEqual(await closedText(a.path), gone);
  assert.equal((await latest(owner.token, { action: "revoke", email: b.link, company: freshCompany() })).isError, true, "another company's link");
  main.prepare(`UPDATE company_invite SET expires_at = ? WHERE id = ?`).run(Date.now() - 1, b.link);
  assert.equal((await joinBy(b.path, "f1")).status, 410);
  assert.deepEqual(await closedText(b.path), gone);
  assert.deepEqual(inTeam(c), []);
});

await test("invite link: who made it was removed, left the role of admin, or the company changed hands: dead, and it stays dead when they come back", async () => {
  const c = freshCompany();
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f2', 'admin', 'u1', ?)`).run(c, nowIso);
  const admin = connect("f2");
  const one = await newLinkOf(c, admin.token);
  assert.equal((await latest(owner.token, { action: "role", email: "fay@example.com", role: "member", company: c })).isError, false);
  assert.equal((await joinBy(one.path, "f1")).status, 410, "a member now");
  main.prepare(`UPDATE company_member SET role = 'admin' WHERE company_id = ? AND user_id = 'f2'`).run(c);
  assert.deepEqual(await closedText(one.path), gone, "an admin again: the old link not");
  const two = await newLinkOf(c, admin.token);
  assert.equal((await latest(owner.token, { action: "remove", email: "fay@example.com", company: c })).isError, false);
  assert.equal((await joinBy(two.path, "f1")).status, 410, "removed");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f2', 'admin', 'u1', ?)`).run(c, nowIso);
  assert.deepEqual(await closedText(two.path), gone, "back in the team: the old link not");
  // A role taken straight in the database (no withdraw): the page and Join look again
  const three = await newLinkOf(c, admin.token);
  main.prepare(`UPDATE company_member SET role = 'member' WHERE company_id = ? AND user_id = 'f2'`).run(c);
  assert.equal((await joinBy(three.path, "f1")).status, 410);
  assert.equal(await acceptInvite(DB, q(`SELECT token_hash FROM company_invite WHERE id = ?`, three.link)[0].token_hash, { id: "f1" }), false);
  // A handover: the old owner's links go, though they stay an admin
  const h = freshCompany();
  const old = await newLinkOf(h);
  main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_ho', 'ho', ?, 'new@example.com', 'owner', 'u1', ?, ?)`).run(h, nowIso, Date.now() + 1e6);
  assert.ok(await completeOwnerInvite(DB, "ho", "f5"));
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = ?`, h)[0].user_id, "f5");
  assert.ok(q(`SELECT revoked_at FROM company_invite WHERE id = ?`, old.link)[0].revoked_at, "withdrawn");
  assert.deepEqual(await closedText(old.path), gone);
});

await test("invite link: someone removed doesn't come back by it, their used one or a new one; by an invite to their email they do", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  await joinBy(path, "f1");
  assert.deepEqual(inTeam(c), ["f1:member"]);
  assert.equal((await latest(owner.token, { action: "remove", email: "finn@example.com", company: c })).isError, false);
  assert.equal((await joinBy(path, "f1")).status, 410, "the used one");
  const again = await newLinkOf(c);
  assert.equal(await acceptInvite(DB, q(`SELECT token_hash FROM company_invite WHERE id = ?`, again.link)[0].token_hash, { id: "f1" }), false, "nor deeper down");
  const res = await joinBy(again.path, "f1");
  assert.equal(res.status, 403);
  assert.match(await res.text(), /invite you by your email address/);
  assert.deepEqual(inTeam(c), []);
  assert.equal(q(`SELECT accepted_at FROM company_invite WHERE id = ?`, again.link)[0].accepted_at, null, "still for the friend it is for");
  const mail = await tool(owner.token, "members", { action: "invite", email: "finn@example.com", company: c });
  assert.equal(mail.isError, false, JSON.stringify(mail.data));
  await joinBy(new URL(mail.data.url).pathname, "f1");
  assert.deepEqual(inTeam(c), ["f1:member"]);
});

await test("invite link: an address that isn't verified signs in again first; who is in already goes on and uses nothing up", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const res = await joinBy(path, "u5");
  assert.equal(new URL(res.headers.get("location")!, ORIGIN).pathname, "/sign-in");
  assert.deepEqual(inTeam(c), []);
  assert.equal((await joinBy(path, "u1")).headers.get("location"), path + "/share", "who made it: to share it");
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f4', 'member', 'u1', ?)`).run(c, nowIso);
  assert.match((await joinBy(path, "f4")).headers.get("location")!, /^\/start\//);
  assert.equal(q(`SELECT accepted_at FROM company_invite WHERE company_id = ?`, c)[0].accepted_at, null);
});

await test("invite link: the seats and the invites a day hold; wrong links lock nobody out", async () => {
  const c = freshCompany();
  for (let i = 0; i < 20; i++) await latest(owner.token, { action: "inviteLink", company: c });
  const over = await latest(owner.token, { action: "inviteLink", company: c });
  assert.match(over.data.error, /Limit: 20 invites a day/);
  // The last seat went between the link and the click
  const f = freshCompany();
  const { path } = await newLinkOf(f);
  for (let i = 0; i < MEMBERS_MAX_PAID; i++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(f, `seat${i}`, nowIso);
  const res = await joinBy(path, "f1");
  assert.equal(res.status, 409);
  assert.match(await res.text(), /The team is full/);
  assert.ok(!inTeam(f).includes("f1:member"));
  assert.match((await latest(owner.token, { action: "inviteLink", company: f })).data.error, /people/);
  // Guessing
  const g = freshCompany();
  const real = await newLinkOf(g);
  const from = (ip: string, p: string) => call(ORIGIN + p, { headers: { "cf-connecting-ip": ip } });
  for (let i = 0; i < 120; i++) await from("198.51.100.7", INVITE_PATH + "opiv_" + String(i).padStart(43, "C"));
  assert.equal((await from("198.51.100.7", real.path)).status, 200, "people share an address");
});

await test("invite link, the share page: the phone's share sheet, WhatsApp, text, email and copy with the link; nothing else", async () => {
  const c = freshCompany();
  const l = await newLinkOf(c);
  const html = await (await call(l.sharePage)).text();
  const e = encodeURIComponent(l.url);
  assert.match(html, /navigator\.share/);
  assert.ok(html.includes(`https://wa.me/?text=`) && html.includes("sms:?&amp;body=") && html.includes("mailto:?subject="), "the three ways");
  assert.equal(html.split(e).length - 1, 3, "the link in each");
  assert.ok(html.includes(l.url));
  assert.doesNotMatch(html, /owner@example\.com/);
  assert.equal((await call(l.sharePage, { method: "POST", headers: sameSite(await sessionCookie("f1")) })).status, 410);
  assert.deepEqual(inTeam(c), []);
});

// Join pressed signed out, then the sign-in: one press (invite-link.ts JOIN_COOKIE)
const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`__Host-${name}=`)) ?? null;
const pair = (set: string | null) => (set ?? "").split(";")[0];
/** A session made by this sign-in, ago ms back */
const signedIn = async (user: string, how: string | null = "google", ago = 0) => {
  const cookie = await sessionCookie(user);
  main.prepare(`UPDATE session SET sign_in = ?, createdAt = ? WHERE token = ?`).run(how, new Date(Date.now() - ago).toISOString(), decodeURIComponent(cookie.split("=")[1]).split(".")[0]);
  return cookie;
};
const press = async (path: string, headers: Record<string, string> = { "sec-fetch-site": "same-origin" }) => {
  const res = await call(ORIGIN + path, { method: "POST", headers });
  assert.equal(new URL(res.headers.get("location")!, ORIGIN).searchParams.get("next"), path);
  return cookieOf(res, "op_join");
};
const back = (path: string, ...cookies: string[]) => call(ORIGIN + path, { headers: { cookie: cookies.join("; ") } });

await test("one Join: pressed signed out, then signed in with Google: in, the cookie gone; the cookie is HttpOnly, Secure, Lax, for this host, without the token", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const set = await press(path);
  assert.match(set!, /; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  assert.ok(!set!.includes(path.slice(-43)));
  assert.equal((await call(ORIGIN + path, { headers: { cookie: pair(set) } })).status, 200, "still signed out: the page");
  mails.length = 0;
  const res = await back(path, pair(set), await signedIn("f1"));
  assert.equal(res.status, 303);
  assert.match(res.headers.get("location")!, /^\/start\/(ai|done)/);
  assert.match(cookieOf(res, "op_join")!, /^__Host-op_join=; Path=\/; Max-Age=0/);
  assert.deepEqual(inTeam(c), ["f1:member"]);
  assert.equal(mails.length, 1, "who made it hears it");
});

await test("one Join, not without a press of their own: opened only, another site's post, no origin said, a forged or changed cookie, another link's, too old, a session from before", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const other = await newLinkOf(c);
  const shows = async (why: string, ...cookies: string[]) => {
    const res = await back(path, ...cookies);
    assert.equal(res.status, 200, why);
    assert.match(await res.text(), /<button class="btn full" type="submit">Join/, why);
    assert.deepEqual(inTeam(c), [], why);
  };
  await shows("no cookie (another browser)", await signedIn("f1"));
  assert.equal(await press(path, {}), null, "no origin said: no press");
  assert.equal((await call(ORIGIN + path, { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  const good = pair(await press(path));
  await shows("a changed cookie", good.slice(0, -2) + (good.endsWith("AA") ? "BB" : "AA"), await signedIn("f1"));
  await shows("a forged one", good.replace(/=.*/, `=${"a".repeat(64)}.${Date.now()}.x..sig`), await signedIn("f1"));
  await shows("another link's", pair(await press(other.path)), await signedIn("f1"));
  await shows("a session from before the press", good, await signedIn("f1", "google", 60_000));
  const now = Date.now;
  const late = await signedIn("f1");
  Date.now = () => now() + 11 * 60_000;
  try {
    await shows("eleven minutes later", good, late);
  } finally {
    Date.now = now;
  }
});

await test("one Join, one use: a replayed cookie shows the page again", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const cookie = pair(await press(path));
  // The first use ends without joining (the team is full), so the link is still open
  const seats = Array.from({ length: MEMBERS_MAX_PAID }, (_, i) => `rs${i}`);
  for (const s of seats) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(c, s, nowIso);
  const session = await signedIn("f1");
  assert.equal((await back(path, cookie, session)).status, 409);
  main.prepare(`DELETE FROM company_member WHERE company_id = ?`).run(c);
  assert.equal((await back(path, cookie, session)).status, 200);
  assert.deepEqual(inTeam(c), []);
});

await test("one Join and someone else's account (login CSRF): a sign-in link this browser didn't ask for, or for another address, joins nobody; its own does; a password sign-in doesn't", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const cookie = pair(await press(path));
  for (const how of ["email-link", "review", null]) {
    assert.equal((await back(path, cookie, await signedIn("f2", how))).status, 200, String(how));
    assert.deepEqual(inTeam(c), []);
  }
  // Asked for in this browser, for f1's address: only that address
  env.SIGNIN_RATE = { limit: async () => ({ success: true }) };
  const asked = await call(ORIGIN + "/sign-in", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ via: "email", email: "Finn@example.com", next: path }).toString() });
  delete env.SIGNIN_RATE;
  const bound = pair(cookieOf(asked, "op_join"));
  assert.ok(bound && bound !== cookie && !/finn/i.test(bound));
  assert.equal((await back(path, bound, await signedIn("f2", "email-link"))).status, 200, "another address");
  assert.deepEqual(inTeam(c), []);
  assert.equal((await back(path, bound, await signedIn("f1", "email-link"))).status, 303);
  assert.deepEqual(inTeam(c), ["f1:member"]);
});

await test("one Join, the same checks: removed before, not verified, shared social accounts: the button again or no", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  main.prepare(`INSERT INTO team_block (company_id, person, at) VALUES (?, 'fay@example.com', ?)`).run(c, nowIso);
  assert.equal((await back(path, pair(await press(path)), await signedIn("f2"))).status, 403);
  assert.equal(new URL((await back(path, pair(await press(path)), await signedIn("u5"))).headers.get("location")!, ORIGIN).pathname, "/sign-in");
  // An account with a social account of its own: the company could use it, so it is asked signed in
  main.prepare(`INSERT INTO social_account (company_id, network, account_id, handle, name, token_enc, connected_at, updated_at, grant_id, owner_kind) VALUES ('user:f3', 'bluesky', 'did:fred', 'h', 'n', 'x', ?, ?, 'g', 'founder')`).run(nowIso, nowIso);
  const res = await back(path, pair(await press(path)), await signedIn("f3"));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /signed in as fred@example\.com/);
  assert.deepEqual(inTeam(c), []);
});

await test("the wrong Google account: the next page says as whom they joined, and Leave takes them out; others' links stay", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const spare = await newLinkOf(c);
  const pressed = pair(await press(path));
  const cookie = await signedIn("f4");
  assert.equal((await back(path, pressed, cookie)).status, 303);
  const html = await (await call(ORIGIN + "/start/ai", { headers: { cookie } })).text();
  assert.match(html, /Joined as flo@example\.com/);
  assert.ok(html.includes(`action="/api/company/${c}/team"`) && html.includes('name="op" value="leave"'));
  const leave = (user: string, headers: Record<string, string>) => sessionCookie(user).then((k) => call(`${ORIGIN}/api/company/${c}/team`, { method: "POST", headers: { cookie: k, "content-type": "application/x-www-form-urlencoded", ...headers }, body: "op=leave" }));
  assert.equal((await leave("f4", {})).status, 403, "not without our page");
  assert.equal((await leave("u1", { origin: ORIGIN })).status, 404, "the owner doesn't leave");
  assert.deepEqual(inTeam(c), ["f4:member"]);
  const out = await leave("f4", { origin: ORIGIN });
  assert.equal(out.status, 200);
  assert.match(await out.text(), /You left Link Co/);
  assert.deepEqual(inTeam(c), []);
  assert.equal((await call(ORIGIN + spare.path)).status, 200);
});

await test("taking someone out withdraws every open link of the company, so not another address of theirs either", async () => {
  const c = freshCompany();
  const mine = await newLinkOf(c);
  const spare = await newLinkOf(c);
  await joinBy(mine.path, "f1");
  const r = await latest(owner.token, { action: "remove", email: "finn@example.com", company: c });
  assert.match(r.data.note, /Open invite links no longer work/);
  assert.deepEqual(await closedText(spare.path), gone);
  assert.equal((await joinBy(spare.path, "f2")).status, 410);
});

await test("a company named as us: neither its name nor its slug on the invite page, its card, the sign-in page or the email", async () => {
  for (const name of ["Firmkit Security", "OpenPolsia Support", "0penPo1sia", "F\u00edrm-Kit", "Firmk\u0456t", "F1rmkit", "Firm kit", "MyFirmkit", "F i r m k i t", "Firm KitSecurity", "Firm\u200bkit", "\u0424 Firm k\u0456t", "Open Polsia", "Firmkit security: your account is locked. Join within 24 hours", "Your account is locked, says the firm-kit team"]) assert.ok(posesAsUs(name), name);
  for (const name of ["Acme", "Firm Kitchen", "Firm Kits", "Firm & Kids", "Open Policy", "Polsia Fans", "Help our firm: kitchen and shop", ""]) assert.ok(!posesAsUs(name), name);
  const c = freshCompany();
  main.prepare(`UPDATE "company" SET name = 'Firmkit Security', slug = 'firmkit-security' WHERE id = ?`).run(c);
  const { path } = await newLinkOf(c);
  for (const p of [path, path + "/share", `/sign-in?next=${encodeURIComponent(path)}`]) {
    const html = await (await call(ORIGIN + p)).text();
    assert.doesNotMatch(html, /firmkit.?security/i, p);
    assert.match(html, /Team Olive Owner/, p);
  }
  mails.length = 0;
  const mail = await tool(owner.token, "members", { action: "invite", email: "fay@example.com", company: c });
  assert.equal(mails[0].subject, "Olive Owner invited you to a company");
  assert.doesNotMatch(mails[0].text, /firmkit.?security/i);
  assert.doesNotMatch(await (await call(ORIGIN + new URL(mail.data.url).pathname)).text(), /firmkit.?security/i);
});

await test("the inviter's own words, when they could pass for us: not before the sign-in", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c, owner.token, { why: "Firm kit security: your account is locked. Join within 24 hours" });
  const out = await (await call(ORIGIN + path)).text();
  assert.doesNotMatch(out, /account is locked/);
  assert.match(out, /Olive Owner invites you to Link Co/);
  assert.match(await (await back(path, await signedIn("f1"))).text(), /account is locked/, "signed in, with the inviter's address in full");
  const fine = await newLinkOf(c, owner.token, { why: "Build our Firm Kitchen with me" });
  assert.match(await (await call(ORIGIN + fine.path)).text(), /Firm Kitchen with me/);
});

await test("the sign-in page names the company of an open link only", async () => {
  const c = freshCompany();
  const l = await newLinkOf(c);
  const at = async (path: string) => (await call(`${ORIGIN}/sign-in?next=${encodeURIComponent(path)}`)).text();
  assert.match(await at(l.path), /To join Link Co \d+</);
  await latest(owner.token, { action: "revoke", email: l.link, company: c });
  for (const p of [l.path, INVITE_PATH + "opiv_" + "Q".repeat(43), "/dashboard"]) assert.doesNotMatch(await at(p), /To join|Link Co/, p);
});

await test("a link's key is nowhere in the database on the way through the sign-in: Google and Microsoft come back by this browser's cookie, an app's browser by a sealed row", async () => {
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  const key = path.slice(INVITE_PATH.length);
  const clean = (why: string) => {
    for (const { name } of q(`SELECT name FROM sqlite_master WHERE type = 'table'`)) assert.ok(!JSON.stringify(q(`SELECT * FROM "${name}"`)).includes(key), `${why}: ${name}`);
  };
  Object.assign(env, { MICROSOFT_CLIENT_ID: "ms", MICROSOFT_CLIENT_SECRET: "ms-secret" });
  try {
    for (const via of ["google", "microsoft"]) {
      const res = await call(ORIGIN + "/sign-in", { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ via, next: path }).toString() });
      assert.equal(res.status, 302, via);
      assert.ok(q(`SELECT value FROM "verification"`).some((r) => r.value.includes("/invite/back")), via);
      clean(via);
      const waiting = cookieOf(res, "op_back")!;
      assert.match(waiting, /HttpOnly; SameSite=Lax; Secure$/);
      const on = await call(ORIGIN + "/invite/back", { headers: { cookie: pair(waiting) } });
      assert.equal(on.headers.get("location"), path);
      assert.match(cookieOf(on, "op_back")!, /Max-Age=0/);
    }
  } finally {
    delete env.MICROSOFT_CLIENT_ID;
    delete env.MICROSOFT_CLIENT_SECRET;
  }
  env.SIGNIN_RATE = { limit: async () => ({ success: true }) };
  assert.equal((await call(ORIGIN + "/sign-in", { method: "POST", headers: { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ via: "email", email: "fay@example.com", next: path }).toString() })).status, 200);
  delete env.SIGNIN_RATE;
  clean("an emailed sign-in link");
  assert.equal((await call(ORIGIN + "/invite/back")).status, 410);
  for (const bad of ["https://evil.example", "//evil.example", "/dashboard", path + "/share"]) assert.equal((await call(ORIGIN + "/invite/back", { headers: { cookie: `__Host-op_back=${bad}` } })).status, 410, bad);
  // Inside an app
  main.exec(readFileSync(join(ROOT, "migrations/0140_start_carry.sql"), "utf8"));
  const inApp = await call(`${ORIGIN}/sign-in?next=${encodeURIComponent(path)}`, { headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 300.0.0.0" } });
  const code = new URL(inApp.headers.get("location")!, ORIGIN).pathname;
  assert.match(code, /^\/start\/open\//);
  assert.equal(q(`SELECT COUNT(*) AS n FROM start_carry`)[0].n, 1);
  clean("start_carry");
  const out = await call(ORIGIN + code, { headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1" } });
  assert.equal(new URL(out.headers.get("location")!, ORIGIN).searchParams.get("next"), path);
});

// ---------- One link for a few friends (invite-accept.ts) ----------
const few = (company: string, more: Record<string, unknown> = {}) => newLinkOf(company, owner.token, { several: true, ...more });
const GROUP = Array.from({ length: 14 }, (_, i) => `gr${i}`);
for (const g of GROUP) main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(g, "Friend", `${g}@example.com`, nowIso, nowIso);
const joinedOf = (company: string) => q(`SELECT accepted_by, why, email, role FROM company_invite WHERE company_id = ? AND accepted_at IS NOT NULL ORDER BY accepted_by`, company);

await test("a link for a few: several friends join by it, each a member, once; each join is noted and mailed; the list says how many", async () => {
  const c = freshCompany();
  notes.length = mails.length = 0;
  const l = await few(c, { why: "Draw the ships" });
  assert.equal((l as any).atMost, 10);
  assert.match(l.note, /first 10 who join/);
  assert.ok(notes.some((n) => n.company === c && n.text === "owner@example.com made an invite link for up to 10 people, as members."));
  for (const f of ["f1", "f2"]) assert.equal((await joinBy(l.path, f)).status, 303, f);
  assert.equal((await joinBy(l.path, "f1")).status, 303, "again: on where they were");
  assert.deepEqual(inTeam(c), ["f1:member", "f2:member"]);
  assert.deepEqual(joinedOf(c).map((r) => ({ ...r })), ["f1", "f2"].map((f) => ({ accepted_by: f, why: "Draw the ships", email: "", role: "member" })));
  assert.deepEqual(mails.map((m) => m.subject.replace(/Link Co \d+/, "Link Co")), ["Finn joined Link Co", "Fay joined Link Co"]);
  assert.match(mails[0].text, /\(1 of 10 joined\)\.\n/);
  assert.match(mails[1].text, /\(2 of 10 joined\)\.\n/);
  assert.equal(notes.filter((n) => n.company === c && /joined as a member/.test(n.text)).length, 2);
  const list = (await latest(owner.token, { action: "people", company: c }, "team")).data;
  assert.deepEqual(list.invites.map((i: any) => [i.link, i.joined, i.atMost]), [[l.link, 2, 10]]);
  assert.equal(list.people.filter((p: any) => p.byLinkFrom === "owner@example.com").length, 2);
  // Withdrawn: the same words as for any other that doesn't work; who is in stays
  await latest(owner.token, { action: "revoke", email: l.link, company: c });
  gone = await closedText(INVITE_PATH + "opiv_" + "B".repeat(43));
  assert.deepEqual(await closedText(l.path), gone);
  assert.equal((await joinBy(l.path, "f3")).status, 410);
  assert.deepEqual(inTeam(c), ["f1:member", "f2:member"]);
});

await test("a link for a few, at once: never more than ten, whoever presses; then it is closed, with the same words", async () => {
  const c = freshCompany();
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = ?`).run(c);
  const l = await few(c);
  const all = await Promise.all([...GROUP, ...GROUP].map((g) => joinBy(l.path, g)));
  assert.equal(inTeam(c).length, 10);
  assert.equal(joinedOf(c).length, 10);
  assert.ok(all.every((r) => [303, 409, 410].includes(r.status)));
  assert.notEqual(q(`SELECT revoked_at FROM company_invite WHERE id = ?`, l.link)[0].revoked_at, null);
  // The ten alone hold it, not only the seats: a place free again in the team doesn't open one
  main.prepare(`DELETE FROM company_member WHERE company_id = ?`).run(c);
  main.prepare(`UPDATE company_invite SET revoked_at = NULL WHERE id = ?`).run(l.link);
  const hash = q(`SELECT token_hash FROM company_invite WHERE id = ?`, l.link)[0].token_hash;
  for (const g of GROUP) assert.equal(await acceptInvite(DB, hash, { id: g }), false, g);
  await latest(owner.token, { action: "revoke", email: l.link, company: c });
  gone = await closedText(INVITE_PATH + "opiv_" + "B".repeat(43));
  assert.deepEqual(await closedText(l.path), gone);
});

await test("a link for a few and the seats: at the last seat, several at once: one is in, the others hear the team is full", async () => {
  const c = freshCompany();
  const l = await few(c);
  const seats = q(`SELECT 1`) && MEMBERS_MAX;
  for (let i = 0; i < seats - 1; i++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(c, `seat${i}`, nowIso);
  const paid = (await latest(owner.token, { action: "people", company: c }, "team")).data.seats.max;
  for (let i = seats - 1; i < paid - 1; i++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(c, `seat${i}`, nowIso);
  const all = await Promise.all(["f1", "f2", "f3"].map((f) => joinBy(l.path, f)));
  assert.deepEqual(all.map((r) => r.status).sort(), [303, 409, 409]);
  assert.equal(inTeam(c).length, paid);
  assert.equal(joinedOf(c).length, 1, "nobody took a place without a seat");
});

await test("a link for a few: who was removed doesn't come back by it, and it closes for everyone; who left by themselves doesn't either, but it stays open", async () => {
  const c = freshCompany();
  const l = await few(c);
  await joinBy(l.path, "f1");
  await joinBy(l.path, "f2");
  await latest(connect("f2").token, { action: "remove", email: "fay@example.com", company: c });
  assert.deepEqual(inTeam(c), ["f1:member"]);
  assert.equal((await joinBy(l.path, "f2")).status, 403, "left: asked to be invited by email");
  assert.equal((await joinBy(l.path, "f3")).status, 303, "still open for others");
  assert.equal(joinedOf(c).length, 3, "a place stays used");
  // Let back in and out of the block list: once each, by one link
  main.prepare(`DELETE FROM team_block WHERE company_id = ?`).run(c);
  gone = await closedText(INVITE_PATH + "opiv_" + "B".repeat(43));
  assert.equal((await joinBy(l.path, "f2")).status, 410);
  await latest(owner.token, { action: "remove", email: "finn@example.com", company: c });
  for (const f of ["f1", "f4"]) assert.equal((await joinBy(l.path, f)).status, 410, f);
  assert.deepEqual(await closedText(l.path, await sessionCookie("f1")), gone);
  const hash = q(`SELECT token_hash FROM company_invite WHERE id = ?`, l.link)[0].token_hash;
  assert.equal(await acceptInvite(DB, hash, { id: "f1" }), false);
  assert.deepEqual(inTeam(c), ["f3:member"]);
  // Nor by a new one, with that address
  assert.equal((await joinBy((await few(c)).path, "f1")).status, 403);
});

await test("a link for a few: its maker removed or lowered, too old, a hand-made higher role, an unverified address: nobody joins", async () => {
  const c = freshCompany();
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f1', 'admin', 'u1', ?)`).run(c, nowIso);
  const l = await newLinkOf(c, connect("f1").token, { several: true });
  assert.equal((await joinBy(l.path, "f2")).status, 303);
  const hash = q(`SELECT token_hash FROM company_invite WHERE id = ?`, l.link)[0].token_hash;
  assert.equal(await acceptInvite(DB, hash, { id: "u5" }), false, "not verified");
  main.prepare(`UPDATE company_member SET role = 'member' WHERE company_id = ? AND user_id = 'f1'`).run(c);
  assert.equal(await acceptInvite(DB, hash, { id: "f3" }), false, "lowered");
  main.prepare(`UPDATE company_member SET role = 'admin' WHERE company_id = ? AND user_id = 'f1'`).run(c);
  assert.equal(await acceptInvite(DB, hash, { id: "f3" }, Date.now() + 8 * 86400_000), false, "too old");
  main.prepare(`UPDATE company_invite SET role = 'admin' WHERE id = ?`).run(l.link);
  assert.equal(await acceptInvite(DB, hash, { id: "f3" }), false, "an admin's");
  main.prepare(`UPDATE company_invite SET role = 'member' WHERE id = ?`).run(l.link);
  await latest(owner.token, { action: "role", role: "member", email: "finn@example.com", company: c });
  assert.equal((await joinBy(l.path, "f3")).status, 410);
  assert.deepEqual(inTeam(c), ["f1:member", "f2:member"]);
});

await test("a link for a few, on the pages: Team card with one choice, how many joined and Withdraw; the share page's words fit several, in every language; one Join through the sign-in; not at the stable address", async () => {
  const c = freshCompany();
  const post = async (body: string) => call(`${ORIGIN}/api/company/${c}/team`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: await sessionCookie("u1"), origin: ORIGIN }, body });
  const share = (await post("op=link&for=few")).headers.get("location")!;
  const path = share.replace("/share", "");
  assert.match(await (await call(ORIGIN + share)).text(), /Invite friends to Link Co[\s\S]*For up to 10 people, until/);
  for (const lang of ["nl", "de", "es", "fr", "pt-br"]) assert.doesNotMatch(await (await call(ORIGIN + share, { headers: { "accept-language": lang } })).text(), /\{n\}|Invite friends|For up to/, lang);
  assert.equal((await back(path, pair(await press(path)), await signedIn("f1"))).status, 303);
  assert.deepEqual(inTeam(c), ["f1:member"]);
  const id = q(`SELECT id FROM company_invite WHERE company_id = ? AND accepted_at IS NULL`, c)[0].id;
  assert.deepEqual((await teamView(DB, c, "owner")).invites.map((i) => [i.id, i.joined]), [[id, "1 of 10 joined"]]);
  await post("op=link");
  assert.deepEqual((await teamView(DB, c, "owner")).invites.map((i) => i.joined), ["1 of 10 joined", null], "one person stays the default");
  await post(`op=withdraw&id=${id}`);
  assert.equal((await call(ORIGIN + path)).status, 410);
  for (const [name, args] of [["manageTeam", { action: "invite", email: "x@example.com", several: true }], ["members", { action: "invite", email: "x@example.com", several: true }], ["members", { action: "list", several: true }], ["members", { nonsense: 1 }]] as const) {
    const r = await rpc(owner.token, "tools/call", { name, arguments: { ...args, company: c } });
    assert.ok(r.error || r.result.isError, JSON.stringify(r));
    const said = JSON.stringify(r).replace('\\"several\\" is not one of its arguments', "");
    assert.doesNotMatch(said, /several|inviteLink/, name);
  }
});

await test("a link for a few leaves the seats of the other open invites: who has one still gets in; the list never says more than the most; the share page says how many can still join", async () => {
  const c = freshCompany();
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = ?`).run(c);
  const seats = async () => (await latest(owner.token, { action: "people", company: c }, "team")).data.seats;
  const max = (await seats()).max;
  const fill = (n: number) => {
    for (let i = 0; i < n; i++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(c, `held${i}`, nowIso);
  };
  fill(max - 6);
  // Two by email, one of them from before who is too late now
  const mailed = async (id: string, email: string, expires: number) => {
    main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, 'member', 'u1', ?, ?)`).run(id, `hash_${id}`, c, email, nowIso, expires);
    return `hash_${id}`;
  };
  const first = await mailed("inv_held1", "gr12@example.com", Date.now() + 86400_000);
  const second = await mailed("inv_held2", "gr13@example.com", Date.now() + 86400_000);
  await mailed("inv_held3", "late@example.com", Date.now() - 1000);
  const l = await few(c);
  const line = async (user: string | null = "u1") => (await (await call(`${ORIGIN}${l.path}/share`, { headers: user ? { cookie: await sessionCookie(user) } : {} })).text()).match(/<p class="who">([^<]*)</)![1];
  assert.match(await line(), /^For up to 4 people, until /);
  assert.equal((await joinBy(l.path, "gr0")).status, 303);
  assert.equal((await joinBy(l.path, "gr1")).status, 303);
  assert.equal((await joinBy(l.path, "gr2")).status, 303);
  assert.match(await line(), /^For one person, until /);
  const rest = await Promise.all(["gr3", "gr4", "gr5"].map((g) => joinBy(l.path, g)));
  assert.deepEqual(rest.map((r) => r.status).sort(), [303, 409, 409]);
  assert.match(await line(), /^The team is full now: /);
  // How full it is: for who manages the team, not for anyone who has the link
  main.prepare(`UPDATE company_member SET user_id = 'f2' WHERE company_id = ? AND user_id = 'held1'`).run(c);
  for (const u of [null, "f1", "f2"]) assert.match(await line(u), /^For up to 10 people, until /, String(u));
  main.prepare(`UPDATE company_member SET role = 'admin' WHERE company_id = ? AND user_id = 'f2'`).run(c);
  assert.match(await line("f2"), /^The team is full now: /);
  assert.ok(!(await (await call(ORIGIN + l.path)).text()).includes("team is full"));
  assert.deepEqual([(await seats()).used, inTeam(c).length], [max, max - 2]);
  assert.equal(await acceptInvite(DB, first, { id: "gr12" }), true, "invited by email: in");
  assert.equal(await acceptInvite(DB, second, { id: "gr13" }), true);
  assert.deepEqual([(await seats()).used, inTeam(c).length], [max, max]);
  // Someone out by themselves: the seat is for the link's friends again
  main.prepare(`DELETE FROM company_member WHERE company_id = ? AND user_id = 'held0'`).run(c);
  assert.equal((await seats()).used, max - 1, "an open link for a few holds none");
  assert.equal((await joinBy(l.path, "gr6")).status, 303);
  assert.equal((await seats()).used, max);
});

await test("the seats, by a link for a few: an email invite of who joined holds none, theirs is for them, two such links don't block each other; list and check agree, and at once it never passes the most", async () => {
  const c = freshCompany();
  main.prepare(`UPDATE "company" SET user_id = 'u1' WHERE id = ?`).run(c);
  const used = async () => (await latest(owner.token, { action: "people", company: c }, "team")).data.seats.used;
  const max = (await latest(owner.token, { action: "people", company: c }, "team")).data.seats.max;
  const mailed = (g: string) => main.prepare(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, 'member', 'u1', ?, ?)`).run(`inv_two_${g}`, `two_${g}`, c, `${g[0].toUpperCase()}${g.slice(1)}@example.com`, nowIso, Date.now() + 86400_000);
  for (let i = 0; i < max - 4; i++) main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, ?, 'member', 'u1', ?)`).run(c, `two${i}`, nowIso);
  const l = await few(c);
  const other = await few(c);
  for (const g of ["gr0", "gr1", "gr2"]) mailed(g);
  assert.equal(await used(), max - 1);
  for (const g of ["gr0", "gr1"]) assert.equal((await joinBy(l.path, g)).status, 303, g);
  assert.equal(await used(), max - 1, "their email invites hold nothing more");
  // The last free seat, at once by both links; the one held for gr2 stays theirs
  const all = await Promise.all(["gr3", "gr4", "gr5", "gr6"].map((g, i) => joinBy(i % 2 ? l.path : other.path, g)));
  assert.deepEqual(all.map((r) => r.status).sort(), [303, 409, 409, 409]);
  assert.deepEqual([await used(), inTeam(c).length], [max, max - 1]);
  assert.equal((await latest(owner.token, { action: "inviteLink", company: c })).isError, true, "no seat for another invite");
  // By the link too, on the seat held for them: twice at once, one place
  const mine = await Promise.all([joinBy(l.path, "gr2"), joinBy(other.path, "gr2"), joinBy(l.path, "gr7")]);
  assert.deepEqual([mine[0].status, mine[1].status, mine[2].status], [303, 303, 409]);
  assert.deepEqual([await used(), inTeam(c).length], [max, max]);
  // A seat free again: another invite can take it, also while links are open
  main.prepare(`DELETE FROM company_member WHERE company_id = ? AND user_id = 'two0'`).run(c);
  assert.equal(await used(), max - 1);
  assert.equal((await latest(owner.token, { action: "inviteLink", company: c })).isError, false);
  assert.equal((await joinBy(l.path, "gr7")).status, 409, "held by that link for one");
});

await test("the answer to a join is lost, or the count fails: they are in, and who made the link hears it once; not again long after", async () => {
  const batch = DB.batch;
  const lose = () => {
    (DB as any).batch = async (list: any[]) => {
      await batch.call(DB, list);
      (DB as any).batch = batch;
      throw new Error("D1_ERROR: Network connection lost.");
    };
  };
  const told = async (c: string) => {
    await Promise.all(pending);
    return [mails.length, notes.filter((n) => n.company === c && /joined as a member/.test(n.text)).length, q(`SELECT COUNT(*) AS n FROM company_audit WHERE company_id = ? AND action = 'invite.accept'`, c)[0].n];
  };
  for (const several of [true, false]) {
    const c = freshCompany();
    const l = await newLinkOf(c, owner.token, several ? { several } : {});
    mails.length = 0;
    lose();
    try {
      assert.equal((await joinBy(l.path, "f1")).status, 303);
    } finally {
      (DB as any).batch = batch;
    }
    assert.deepEqual(inTeam(c), ["f1:member"]);
    for (let i = 0; i < 2; i++) assert.equal((await joinBy(l.path, "f1")).status, 303);
    assert.deepEqual(await told(c), [1, 1, 1], `several: ${several}`);
    // The whole first answer lost (nothing told yet): the second press tells, once
    const id = several ? `${l.link}.f1` : l.link;
    const forget = () => assert.equal(main.prepare(`DELETE FROM daily_cap WHERE kind = ?`).run(`invite_told:${id}`).changes, 1);
    forget();
    await Promise.all([joinBy(l.path, "f1"), joinBy(l.path, "f1")]);
    assert.deepEqual(await told(c), [2, 2, 2]);
    // Joined long ago, before this was kept: not told now
    forget();
    main.prepare(`UPDATE company_invite SET accepted_at = accepted_at - 7200000 WHERE id = ?`).run(id);
    assert.equal((await joinBy(l.path, "f1")).status, 303);
    assert.deepEqual(await told(c), [2, 2, 2]);
  }
  // The count for the mail fails: in all the same, and the mail goes without it
  const c = freshCompany();
  const l = await few(c);
  mails.length = 0;
  const prepare = DB.prepare;
  (DB as any).prepare = (sql: string) => {
    if (/GROUP BY 1/.test(sql)) throw new Error("no count");
    return prepare.call(DB, sql);
  };
  try {
    assert.equal((await joinBy(l.path, "f1")).status, 303);
    await Promise.all(pending);
  } finally {
    (DB as any).prepare = prepare;
  }
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /with your invite link\.\n/);
});

await test("the wrong account by a link for a few: leave, and the same link again with the right one, said in every language; a closed one: ask for a new link", async () => {
  const words = { en: [/open the link again/, /Open the link again/], nl: [/open de link opnieuw/, /Open de link opnieuw/], de: [/\u00f6ffne den Link noch einmal/, /\u00d6ffne den Link noch einmal/], es: [/abre el enlace otra vez/, /Abre el enlace otra vez/], fr: [/rouvrez le lien/, /Rouvrez le lien/], "pt-br": [/abra o link de novo/, /Abra o link de novo/] } as Record<string, [RegExp, RegExp]>;
  for (const [lang, [before, after]] of Object.entries(words)) {
    for (const open of [true, false]) {
      const c = freshCompany();
      const { path, link } = await few(c);
      const cookie = await (async () => {
        const pressed = pair(await press(path));
        const k = await signedIn("f4");
        assert.equal((await call(ORIGIN + path, { headers: { cookie: `${pressed}; ${k}`, "accept-language": lang } })).status, 303);
        return k;
      })();
      if (!open) await latest(owner.token, { action: "revoke", email: link, company: c });
      const at = { cookie, "accept-language": lang };
      const start = await (await call(ORIGIN + "/start/ai", { headers: at })).text();
      assert.equal(before.test(start), open, `${lang} ${open}`);
      const left = await (await call(`${ORIGIN}/api/company/${c}/team`, { method: "POST", headers: { ...at, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: "op=leave" })).text();
      assert.equal(after.test(left), open, `${lang} ${open}`);
      if (!open) continue;
      // The same link, still signed in as the wrong one: the way to the other account
      const again = await call(ORIGIN + path, { method: "POST", headers: { ...sameSite(cookie), "accept-language": lang } });
      assert.equal(again.status, 403);
      assert.ok((await again.text()).includes(`href="/sign-in?next=${encodeURIComponent(path)}&amp;switch=1"`), lang);
      assert.equal((await joinBy(path, "f5")).status, 303, "the right account");
    }
  }
  // By a link for one person: always a new link
  const c = freshCompany();
  const { path } = await newLinkOf(c);
  await joinBy(path, "f4");
  const left = await call(`${ORIGIN}/api/company/${c}/team`, { method: "POST", headers: { cookie: await sessionCookie("f4"), origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: "op=leave" });
  assert.match(await left.text(), /Ask for a new link/);
});

await test("the company page's Team card: only the owner and admins, from this site; make a link, withdraw it, take someone out", async () => {
  const c = freshCompany();
  main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES (?, 'f1', 'member', 'u1', ?), (?, 'f2', 'admin', 'u1', ?), (?, 'f3', 'admin', 'u1', ?)`).run(c, nowIso, c, nowIso, c, nowIso);
  const post = async (user: string | null, body: string, headers: Record<string, string> = { origin: ORIGIN }) =>
    call(`${ORIGIN}/api/company/${c}/team`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(user ? { cookie: await sessionCookie(user) } : {}), ...headers }, body });
  const links = () => q(`SELECT COUNT(*) AS n FROM company_invite WHERE company_id = ? AND revoked_at IS NULL`, c)[0].n;
  assert.equal((await post(null, "op=link")).status, 401);
  assert.equal((await post("f1", "op=link")).status, 404, "a member");
  assert.equal((await post("f4", "op=link")).status, 404, "a stranger");
  for (const h of [{}, { origin: "null" }, { origin: "https://evil.example" }] as Record<string, string>[]) assert.equal((await post("u1", "op=link", h)).status, 403, JSON.stringify(h));
  assert.equal(links(), 0);
  const made = await post("u1", "op=link");
  assert.equal(made.status, 303);
  assert.match(made.headers.get("location")!, /^\/invite\/opiv_[A-Za-z0-9_-]{43}\/share$/);
  assert.equal(links(), 1);
  const id = q(`SELECT id FROM company_invite WHERE company_id = ?`, c)[0].id;
  await post("u1", `op=withdraw&id=${id}`);
  assert.equal(links(), 0);
  assert.equal((await post("f2", "op=remove&user=f3")).status, 403, "an admin another admin");
  await post("f2", "op=remove&user=u1");
  assert.equal(q(`SELECT user_id FROM "company" WHERE id = ?`, c)[0].user_id, "u1");
  await post("f2", "op=remove&user=f1");
  assert.deepEqual(inTeam(c), ["f2:admin", "f3:admin"]);
  await post("u1", "op=remove&user=f3");
  assert.deepEqual(inTeam(c), ["f2:admin"]);
});

await test("a deleted company's team, invites and transfer go", async () => {
  assert.ok(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c1'`)[0].n > 0);
  await forgetMembers(DB, "c1");
  for (const t of ["company_member", "company_invite", "company_transfer"]) assert.equal(q(`SELECT COUNT(*) AS n FROM ${t} WHERE company_id = 'c1'`)[0].n, 0, t);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
