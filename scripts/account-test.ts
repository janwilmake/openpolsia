// Checks for the account's export and deletion (src/platform/account.ts,
// account-routes.ts; the tools exportAccount and deleteAccount):
// node scripts/check.mjs account. The real worker (src/worker.ts) with D1 on
// Node's SQLite, R2 and the company DO faked, Resend and Stripe faked.
// Covered: the export (the link only by email, never in the tool's answer;
// the file: the account, its own companies with the DO's part, memberships,
// the wallet, the tool-call log, no secrets or tokens; the download link's
// headers, its downloads cap, expiry, a wrong token; the daily limit; the
// dashboard's button: signed in, same-origin only); the deletion (the link
// only by email, opened signed in as that account; blockers on the page and refused on the click; a wrong
// address keeps the link; Stripe refusing on the first run deletes nothing
// and the link works again; the click: plan ended, own companies deleted,
// others' teams left with a note, invites to them gone, connections
// revoked, sessions and the user row gone, others' activity anonymised,
// exports gone, the log row without the address, cookies cleared, the last
// email, the link used once; another site's post refused); the wallet
// refund a day later (newest payment first, not credit we gave, VAT's
// share, one try only); a run cut off finished by the cron; eval and admin
// accounts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { companyStripe } from "../src/capabilities/payments/company-stripe";
import worker from "../src/worker";
import { ACCOUNT_TOOL_NAMES } from "../src/mcp/mcp-account";
import { TOOL_ROLES } from "../src/platform/tool-roles";
import { TOOL_META } from "../src/mcp/mcp-tool-meta";
import { EXPORT_DOWNLOADS, EXPORTS_PER_DAY, accountStripe, buildExport, deleteAccount, deletionPlan, exportPrefix, finishAccountDeletions, handleExportDownload, pruneAccountLinks, refundClosedWallets, requestExport, walletRefundPlan } from "../src/platform/account";
import { regionEnv } from "../src/platform/region-files";
import { WALLET_REFUND_DELAY_MS } from "../src/capabilities/payments/credit-lots";
import { fileObjects } from "./file-index-fakes";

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
main.exec("PRAGMA foreign_keys = ON");
main.exec(readFileSync(join(ROOT, "migrations/0001_auth.sql"), "utf8"));
main.exec(readFileSync(join(ROOT, "migrations/0105_session_sign_in.sql"), "utf8"));
main.exec(`
  CREATE TABLE "company" (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"("id"), name TEXT NOT NULL, slug TEXT, description TEXT, method TEXT, source_input TEXT, created_at TEXT, active INTEGER, activated_at TEXT);
  CREATE TABLE user_billing (user_id TEXT PRIMARY KEY, subscription_status TEXT DEFAULT 'none', stripe_customer_id TEXT, stripe_subscription_id TEXT,
    subscribed_company_count INTEGER, last_company_switch_at TEXT, preferred_activate_id TEXT, trial_ends_at TEXT);
  CREATE TABLE revenue_event (id TEXT PRIMARY KEY, created_at TEXT, user_id TEXT, stripe_customer_id TEXT, amount_usd REAL, kind TEXT);
`);
for (const m of [
  "0047_brand", "0013_daily_caps", "0038_mcp", "0039_mcp_upload", "0010_alert_log", "0041_mcp_secret_link", "0042_mcp_sessions", "0050_mcp_grant_ref",
  "0051_onboarding", "0044_routine_triggers", "0045_stripe_approval_link", "0046_signup_source", "0022_files", "0027_stripe_connect", "0065_domain_sales",
  "0055_wallet", "0070_company_identity", "0029_stripe_app_rules", "0054_social_accounts", "0057_social_meta", "0058_social_mastodon", "0060_social_team",
  "0067_founder_activity", "0072_members", "0121_invite_why", "0074_mcp_skill_use", "0076_mcp_token_link", "0080_phone", "0081_ads", "0082_ads_suspensions", "0083_ads_balance",
  "0084_ads_approval", "0085_company_audit", "0086_ads_kyc", "0087_notices", "0088_account", "0091_mcp_call_error", "0202_mcp_call_asked", "0127_founder_intro", "0133_confirm_in_chat", "0132_company_trash", "0161_confirmations", "0167_mail_steps", "0181_registrant_email", "0184_personal_socials", "0201_one_time", "0227_calendars"
]) {
  main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
}
const DB = d1(main);
const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));
const run = (sql: string, ...args: any[]) => main.prepare(sql).run(...args);
const nowIso = new Date().toISOString();

const SECRET = "test-better-auth-secret-0123456789abcdef";
const ORIGIN = "https://openpolsia.com";

function addUser(id: string, email: string, name = id) {
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`, id, name, email, nowIso, nowIso);
  run(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES (?, ?, 'google', ?, ?, ?)`, "acc_" + id, "g" + id, id, nowIso, nowIso);
}
function addCompany(id: string, userId: string, name: string, slug: string) {
  run(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'describe', ?, 1)`, id, userId, name, slug, nowIso);
}

async function sessionCookie(userId: string): Promise<string> {
  const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
  const exp = new Date(Date.now() + 7 * 86400_000).toISOString();
  run(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId, ipAddress, userAgent) VALUES (?, ?, ?, ?, ?, ?, '203.0.113.9', 'Test')`, crypto.randomUUID(), exp, token, nowIso, nowIso, userId);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function connect(userId: string, client = "cl"): { token: string; grant: string } {
  const grant = "g_" + userId + "_" + crypto.randomUUID().slice(0, 8);
  const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
  run(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', ?, 'Claude', ?)`, grant, userId, client, nowIso);
  const hash = createHash("sha256").update("mcp:" + token).digest("hex");
  run(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, ?, ?, ?, ?)`, hash, grant, client, ORIGIN + "/mcp", Date.now() + 3600_000, Date.now());
  return { token, grant };
}

// ---------- Fakes: the company DO, R2, Resend, Stripe ----------

const destroyed: string[] = [];
const notes: { company: string; text: string }[] = [];
const forgotten: { company: string; email: string }[] = [];
// The companies' file index: in their objects (file-index.ts)
const fileIdx = fileObjects(DB);
const COMPANY_DO = {
  idFromName: (n: string) => n,
  get: (id: string) => ({
    ...fileIdx.door(id),
    accountExport: async (budget: number) => ({
      documents: [{ id: "d1", title: "Plan", chars: 5, created_at: nowIso, content: budget > 0 ? "hello" : null }],
      emails: [{ id: "e1", subject: "Hi", from_addr: "a@example.com", to_addr: "acme@openpolsia.app", origin: "external", created_at: nowIso }],
      cards: [],
      secretNames: ["STRIPE_KEY"],
      listSubscribers: 3
    }),
    teamNote: async (text: string) => void notes.push({ company: id, text }),
    forgetPerson: async (email: string) => (forgotten.push({ company: id, email }), 1),
    mcpAccountNote: async () => {},
    appWalletFinal: async () => ({ ok: true }),
    mcpTools: async () => [],
    fetch: async (req: Request) => {
      if (new URL(req.url).pathname === "/destroy") destroyed.push(id);
      return Response.json({ ok: true });
    }
  })
};

const r2 = new Map<string, string>();
const FILES = {
  put: async (key: string, value: string) => void r2.set(key, String(value)),
  get: async (key: string) => (r2.has(key) ? { body: r2.get(key)!, size: r2.get(key)!.length } : null),
  delete: async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) r2.delete(k);
  },
  list: async (o: { prefix?: string } = {}) => ({ objects: [...r2.keys()].filter((k) => k.startsWith(o.prefix || "")).map((key) => ({ key, size: r2.get(key)!.length })), truncated: false })
};

const mails: { to: string; subject: string; text: string }[] = [];
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0], subject: b.subject, text: b.text || b.html || "" });
    return Response.json({ id: "em_" + mails.length });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;

const stripe = { endPlan: [] as string[], endPlanFails: false, refunds: [] as { pi: string; cents: number; key: string }[], payments: {} as Record<string, { received: number; refunded: number }> };
accountStripe.endPlan = async (_env, customer) => {
  if (stripe.endPlanFails) throw new Error("Stripe: down");
  stripe.endPlan.push(customer);
  return "ends 2027-01-08";
};
accountStripe.invoices = async () => [{ number: "INV-1", total: 50, hostedInvoiceUrl: "https://invoice.stripe.com/i/x" }];
accountStripe.walletPayment = async (_env, pi) => stripe.payments[pi] ?? { received: 0, refunded: 0 };
accountStripe.refund = async (_env, pi, cents, key) => {
  stripe.refunds.push({ pi, cents, key });
  return "re_" + stripe.refunds.length;
};

const env: any = {
  DB,
  COMPANY_DO,
  FILES,
  BETTER_AUTH_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: "google-client",
  GOOGLE_CLIENT_SECRET: "google-secret",
  RESEND_API_KEY: "re_test",
  STRIPE_SECRET_KEY: "sk_test_platform",
  ADMIN_EMAILS: "boss@example.com"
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
let rpcId = 1;
async function tool(token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await call(ORIGIN + "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } })
  });
  const r: any = await res.json();
  assert.ok(r.result, JSON.stringify(r));
  return { isError: !!r.result.isError, text: r.result.content[0].text as string, data: JSON.parse(r.result.content[0].text) };
}
const form = (cookie: string | null, body: string, site = "same-origin") => ({
  method: "POST",
  headers: { ...(cookie ? { cookie } : {}), "sec-fetch-site": site, "content-type": "application/x-www-form-urlencoded" },
  body
});
const linkIn = (text: string, path: string) => (text.match(new RegExp(`https://[a-z.]+${path}op[a-z]{2}_[A-Za-z0-9_-]{43}`)) || [])[0];
const lastMailTo = (to: string) => [...mails].reverse().find((m) => m.to === to)!;

// ---------- The people ----------

addUser("u1", "olive@example.com", "Olive");
addUser("u2", "dave@example.com", "Dave");
addUser("u3", "boss@example.com", "Boss");
addCompany("c1", "u1", "Acme", "acme");
addCompany("c2", "u1", "Beta", "beta");
addCompany("c3", "u2", "Dave Co", "dave-co");
run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c3', 'u1', 'member', 'u2', ?)`, nowIso);
run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', 'u2', 'admin', 'u1', ?)`, nowIso);
run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('inv_1', 'h1', 'c3', 'olive@example.com', 'admin', 'u2', ?, ?)`, nowIso, Date.now() + 86400_000);
run(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at, accepted_at, accepted_by, why, task) VALUES ('inv_2', 'h2', 'c3', 'olive@example.com', 'admin', 'u2', ?, ?, ?, 'u1', 'Cover for her leave', 'Look at it')`, nowIso, Date.now(), Date.now());
run(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u1', 'cus_olive')`);
run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'c3', 'mcp', 'u1', 'olive@example.com', 'Claude', 'writeFile', 'x', 1)`, nowIso);
run(`INSERT INTO phone_account (company_id, user_id, account_sid, auth_token_sealed, key_secret_sealed, status, created_at, updated_at) VALUES ('c1', 'u1', 'ACx', 'SEALED-AUTH', 'SEALED-KEY', 'closed', ?, ?)`, nowIso, nowIso);
// The wallet: two top-ups ($20 and $30, the newest with VAT: $36.30 paid), a $5 credit we gave, $12 spent
run(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES ('u1', 1, 'pm_1', 'visa 4242', ?, ?)`, nowIso, nowIso);
run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 20000000, 'pi:pi_old', 'pi_old', ?)`, nowIso);
run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u1', 'topup', 30000000, 'pi:pi_new', 'pi_new', ?)`, nowIso);
run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, note, actor, created_at) VALUES ('u1', 'adjustment', 5000000, 'adj:1', 'goodwill', 'admin', ?)`, nowIso);
run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u1', 'spend', -12000000, 'c1', 'spend:c1:x', ?)`, nowIso);
stripe.payments.pi_new = { received: 3630, refunded: 0 };
stripe.payments.pi_old = { received: 2000, refunded: 0 };

run(`INSERT INTO founder_intro (user_id, intro) VALUES ('u1', 'Olive grows olives'), ('u2', 'Dave')`);
run(`INSERT INTO mail_steps (user_id, choice, at, text, lang, via, asked_at) VALUES ('u1', 'no', ?, 'We email you ... [ ] No thanks', 'en', 'sign-up', ?)`, nowIso, nowIso);

run(`INSERT INTO confirm_in_chat (user_id, agreed, on_at) VALUES ('u1', 'the risk', ?)`, nowIso);
// Their passkey, and what waited for it (stepup.ts, confirmations.ts)
run(`INSERT INTO account_passkey (id, user_id, rp_id, public_key, created_at, ready_at) VALUES ('pk1', 'u1', 'openpolsia.com', 'x', ?, 0)`, nowIso);
run(`INSERT INTO account_passkey_challenge (id, user_id, challenge, kind, expires_at) VALUES ('pc1', 'u1', 'x', 'register', 0)`);
run(`INSERT INTO confirmation (id, user_id, company_id, kind, title, created_at, expires_at) VALUES ('cf_1', 'u1', 'c1', 'team', 'Invite pat@example.com', 0, 0)`);
run(`INSERT INTO confirm_chat_code (code_hash, grant_id, user_id, action, shown, created_at, expires_at) VALUES ('hh', 'g', 'u1', '{}', 'x', ?, 1)`, nowIso);

const olive = connect("u1");
const dave = connect("u2");
run(`INSERT INTO mcp_call (at, company_id, grant_id, client_name, tool, args, ok, ms) VALUES (?, 'c1', ?, 'Claude', 'writeFile', '{"path":"x"}', 1, 5)`, nowIso, olive.grant);

// ---------- The tools ----------

await test("the tools: account tools of the caller's own account, with titles and hints", () => {
  for (const n of ["exportAccount", "deleteAccount"]) {
    assert.ok(ACCOUNT_TOOL_NAMES.includes(n), n);
    assert.equal(TOOL_ROLES[n], "self");
    assert.ok(TOOL_META[n]?.title);
  }
  assert.equal(TOOL_META.deleteAccount.annotations.destructiveHint, true);
});

// ---------- The export ----------

let exportLink = "";
let oliveCookie = "";
// Olive's own X (social/personal.ts), and a post from Dave's LinkedIn she asked for and he approved
run(`INSERT INTO social_account (company_id, network, account_id, handle, token_enc, connected_at, updated_at, account_key, owner_kind) VALUES ('user:u1', 'x', '77', 'olive_x', 'SEALED-SOCIAL', ?, ?, 'k77', 'user')`, nowIso, nowIso);
for (const [id, user, asked, approved] of [["sp1", "u1", "u2", "u1"], ["sp2", "u2", "u1", "u2"]])
  run(`INSERT INTO social_personal_post (id, user_id, company_id, network, account_key, card_id, url, asked_by, approved_by, posted_at) VALUES (?, ?, 'c3', 'x', 'k77', 'card', 'https://x.com/i/status/1', ?, ?, ?)`, id, user, asked, approved, nowIso);
// Acme's own card and billing details (migration 0205), and Olive's main card
main.exec(readFileSync(join(ROOT, "migrations/0205_company_card.sql"), "utf8"));
run(`INSERT INTO company_card (company_id, user_id, stripe_customer_id, payment_method_id, card_label, chosen_at, created_at, updated_at) VALUES ('c1', 'u1', 'cus_acme', 'pm_acme', 'Visa •••• 7777', ?, ?, ?)`, nowIso, nowIso, nowIso);
const detached: string[] = [];
companyStripe.detach = async (_env, pm) => void detached.push(pm);

await test("exportAccount: the link goes only to the founder's own email, never in the answer", async () => {
  const r = await tool(olive.token, "exportAccount");
  assert.equal(r.isError, false, r.text);
  assert.equal(r.data.emailed, "olive@example.com");
  assert.doesNotMatch(r.text, /opex_|\/account\/export\//, "no link for the agent");
  const m = lastMailTo("olive@example.com");
  assert.match(m.subject, /data export/);
  exportLink = linkIn(m.text, "/account/export/");
  assert.ok(exportLink, m.text);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_export WHERE user_id = 'u1'`)[0].n, 1);
  assert.equal(q(`SELECT token_hash FROM account_export`)[0].token_hash.includes("opex_"), false, "only the hash is stored");
});

await test("the file: only signed in as that account; the account, own companies with their data, memberships, wallet, calls; no secrets", async () => {
  const out = await call(exportLink);
  assert.equal(out.status, 302, "signed out: on to the sign-in page, the link alone isn't enough");
  assert.match(out.headers.get("location") || "", /^https:\/\/openpolsia\.com\/sign-in\?next=%2Faccount%2Fexport%2Fopex_/);
  const daves = await call(exportLink, { headers: { cookie: await sessionCookie("u2") } });
  assert.equal(daves.status, 410, "another account");
  assert.equal(q(`SELECT downloads FROM account_export`)[0].downloads, 0, "not counted");
  oliveCookie = await sessionCookie("u1");
  const res = await call(exportLink, { headers: { cookie: oliveCookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition") || "", /^attachment; filename="account-export-\d{4}-\d{2}-\d{2}\.json"$/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const text = await res.text();
  const f = JSON.parse(text);
  assert.equal(f.format, "openpolsia-account-export");
  assert.equal(f.account.user.email, "olive@example.com");
  assert.deepEqual(f.companies.map((c: any) => c.company.name).sort(), ["Acme", "Beta"]);
  const acme = f.companies.find((c: any) => c.company.id === "c1");
  assert.equal(acme.documents[0].content, "hello");
  assert.match(JSON.stringify(acme), /Visa •••• 7777/);
  assert.doesNotMatch(text, /pm_acme/, "the card's name, never its id at Stripe");
  assert.equal(acme.emails[0].subject, "Hi");
  assert.equal(acme.emails[0].body, undefined, "no email bodies");
  assert.deepEqual(acme.members.map((m: any) => m.email), ["dave@example.com"]);
  assert.equal(acme.phone.account[0].account_sid, "ACx");
  assert.deepEqual(f.memberships.map((m: any) => m.company), ["Dave Co"]);
  assert.equal(f.companies.some((c: any) => c.company.id === "c3"), false, "not others' companies' data");
  assert.equal(f.wallet.ledger.length, 4);
  assert.equal(f.wallet.settings[0].payment_method_id, undefined);
  assert.equal(f.toolCalls[0].tool, "writeFile");
  assert.ok("error" in f.toolCalls[0], "a failed call's error text too");
  assert.ok("asked" in f.toolCalls[0], "the name the AI sent too (migration 0202)");
  assert.equal(f.invoices[0].number, "INV-1");
  assert.equal(f.account.sessions.length, 0);
  assert.deepEqual(f.account.mailSteps.map((m: any) => [m.choice, m.text, m.lang, m.via]), [["no", "We email you ... [ ] No thanks", "en", "sign-up"]], "the choice about emails, with what they saw");
  assert.deepEqual(f.account.socials.map((s: any) => [s.network, s.handle]), [["x", "olive_x"]]);
  assert.deepEqual(f.account.socialPosts.map((p: any) => [p.network, p.url]), [["x", "https://x.com/i/status/1"]], "from her own account only");
  for (const s of ["SEALED-SOCIAL", "SEALED-AUTH", "SEALED-KEY", "token_hash", "token_enc", "opat_", "accessToken"]) assert.ok(!text.includes(s), `no ${s}`);
});

await test("the download link: a wrong or expired token, and at most a few downloads", async () => {
  assert.equal((await call(ORIGIN + "/account/export/opex_" + "A".repeat(43), { headers: { cookie: oliveCookie } })).status, 410);
  assert.equal((await call(ORIGIN + "/account/export/nope", { headers: { cookie: oliveCookie } })).status, 404);
  assert.equal((await call(exportLink, { method: "POST" })).status, 405, "GET only");
  const mine = { headers: { cookie: oliveCookie } };
  for (let i = 1; i < EXPORT_DOWNLOADS; i++) assert.equal((await call(exportLink, mine)).status, 200);
  assert.equal((await call(exportLink, mine)).status, 410, "used too often");
  run(`UPDATE account_export SET downloads = 0, expires_at = ?`, Date.now() - 1);
  assert.equal((await call(exportLink, mine)).status, 410, "expired");
  run(`UPDATE account_export SET expires_at = ?`, Date.now() + 86400_000);
});

await test("with an EU bucket: every export is in it (not only an EU company's); one from before in the default is still downloaded, and pruned in both", async () => {
  const bucketOf = (m: Map<string, string>) => ({
    put: async (k: string, v: string) => void m.set(k, String(v)),
    get: async (k: string) => (m.has(k) ? { body: m.get(k)!, size: m.get(k)!.length } : null),
    delete: async (ks: string | string[]) => void [ks].flat().forEach((k) => m.delete(k))
  });
  const def = new Map<string, string>(), eu = new Map<string, string>();
  const routed = regionEnv({ ...env, FILES: bucketOf(def), FILES_EU: bucketOf(eu) });
  assert.equal((await requestExport(routed, "u2", ORIGIN)).ok, true);
  const key = [...eu.keys()][0];
  assert.ok(key?.startsWith(await exportPrefix("u2")), "in the EU bucket");
  assert.equal(def.size, 0);
  const link = linkIn(lastMailTo("dave@example.com").text, "/account/export/")!;
  const download = () => handleExportDownload(new Request(link), routed, new URL(link), "u2");
  assert.equal((await download()).status, 200);
  // One from before: in the default bucket
  def.set(key, eu.get(key)!);
  eu.delete(key);
  assert.equal(await (await download()).text(), def.get(key));
  eu.set(key, "copy");
  run(`UPDATE account_export SET expires_at = 0 WHERE user_id = 'u2'`);
  await pruneAccountLinks(routed);
  assert.deepEqual([def.size, eu.size, q(`SELECT COUNT(*) AS n FROM account_export WHERE user_id = 'u2'`)[0].n], [0, 0, 0]);
});

await test("exports a day: limited", async () => {
  for (let i = 1; i < EXPORTS_PER_DAY; i++) assert.equal((await tool(olive.token, "exportAccount")).isError, false);
  const r = await tool(olive.token, "exportAccount");
  assert.equal(r.isError, true);
  assert.match(r.data.error, /exports a day/);
});

await test("the dashboard's buttons: signed in, same-origin only", async () => {
  assert.equal((await call(ORIGIN + "/api/account/export", { method: "POST", headers: { "sec-fetch-site": "same-origin" } })).status, 401);
  const cookie = await sessionCookie("u2");
  assert.equal((await call(ORIGIN + "/api/account/export", { method: "POST", headers: { cookie, "sec-fetch-site": "cross-site" } })).status, 403);
  const res = await call(ORIGIN + "/api/account/export", { method: "POST", headers: { cookie, "sec-fetch-site": "same-origin" } });
  assert.equal(res.status, 200);
  const j: any = await res.json();
  assert.deepEqual(j, { ok: true, email: "dave@example.com" });
  assert.ok(linkIn(lastMailTo("dave@example.com").text, "/account/export/"));
});

await test("no switch for emails with the next step on /account (nothing sends them, 24 Dec); its old API is gone", async () => {
  const cookie = await sessionCookie("u2");
  assert.doesNotMatch(await (await call(ORIGIN + "/account", { headers: { cookie } })).text(), /mail-steps|Emails with your next step/);
  assert.notEqual((await call(ORIGIN + "/api/account/mail-steps", { method: "POST", headers: { "content-type": "application/json", cookie, "sec-fetch-site": "same-origin" }, body: '{"on":true}' })).status, 200);
  assert.equal(q(`SELECT COUNT(*) AS n FROM mail_steps WHERE user_id = 'u2'`)[0].n, 0);
});

// ---------- The deletion ----------

await test("deleteAccount: the confirm link only by email; blockers in the answer and on the page", async () => {
  run(`INSERT INTO ad_campaign (id, company_id, user_id, network, name, status, spec, spec_hash, daily_budget_cents, total_cap_cents, fee_bps, created_at, updated_at) VALUES ('ac1', 'c1', 'u1', 'google', 'Spring', 'active', '{}', 'h', 1000, 10000, 1000, ?, ?)`, nowIso, nowIso);
  const r = await tool(olive.token, "deleteAccount");
  assert.equal(r.isError, false, r.text);
  assert.doesNotMatch(r.text, /opad_|\/account\/delete\//, "no link for the agent");
  assert.equal(r.data.blockers.length, 1);
  assert.match(r.data.blockers[0], /Acme: 1 ad campaign is still running/);
  const link = linkIn(lastMailTo("olive@example.com").text, "/account/delete/");
  assert.ok(link);
  oliveCookie = await sessionCookie("u1");
  const page = await (await call(link, { headers: { cookie: oliveCookie } })).text();
  assert.match(page, /Not yet:/);
  assert.doesNotMatch(page, /<form/, "no Delete while blocked");
  const post = await call(link, form(oliveCookie, "confirm=olive%40example.com"));
  assert.equal(post.status, 409);
  assert.ok(q(`SELECT id FROM "user" WHERE id = 'u1'`).length, "nothing deleted");
  run(`UPDATE ad_campaign SET status = 'closed'`);
});

let deleteLink = "";
await test("the page: signed in as that account only; what goes; a wrong address keeps the link; another site's post is refused", async () => {
  await tool(olive.token, "deleteAccount");
  deleteLink = linkIn(lastMailTo("olive@example.com").text, "/account/delete/");
  const out = await call(deleteLink);
  assert.equal(out.status, 302, "signed out: on to the sign-in page");
  assert.match(out.headers.get("location") || "", /^https:\/\/openpolsia\.com\/sign-in\?next=%2Faccount%2Fdelete%2F/);
  assert.equal((await call(deleteLink, form(null, "confirm=olive%40example.com"))).status, 401, "the link alone deletes nothing");
  const other = await call(deleteLink, { headers: { cookie: await sessionCookie("u2") } });
  assert.equal(other.status, 410, "another account's session");
  assert.doesNotMatch(await other.text(), /olive/);
  assert.equal((await call(deleteLink, form(await sessionCookie("u2"), "confirm=olive%40example.com"))).status, 410);
  const page = await (await call(deleteLink, { headers: { cookie: oliveCookie } })).text();
  assert.match(page, /Your 2 companies and everything in them: Acme, Beta/);
  assert.match(page, /Your place in Dave Co/);
  assert.match(page, /Unused wallet credit you bought \(now \$38\.00\) goes back to your card/, "the $5 we gave (unspent: the newest credit) isn't paid out");
  assert.match(page, /<form method="post"/);
  const wrong = await call(deleteLink, form(oliveCookie, "confirm=dave%40example.com"));
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /That isn't your email address/);
  assert.equal((await call(deleteLink, form(oliveCookie, "confirm=olive%40example.com", "cross-site"))).status, 403);
  assert.equal((await call(deleteLink, { headers: { cookie: oliveCookie } })).status, 200, "still usable");
  assert.ok(q(`SELECT id FROM "user" WHERE id = 'u1'`).length, "nothing deleted");
});

await test("Stripe refusing on the first run: nothing deleted, the link works again", async () => {
  stripe.endPlanFails = true;
  const res = await call(deleteLink, form(oliveCookie, "confirm=Olive%40Example.com"));
  stripe.endPlanFails = false;
  assert.equal(res.status, 409);
  assert.match(await res.text(), /nothing was deleted/i);
  assert.equal(q(`SELECT COUNT(*) AS n FROM account_deletion`)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE user_id = 'u1'`)[0].n, 2);
  assert.equal((await call(deleteLink, { headers: { cookie: oliveCookie } })).status, 200);
});

await test("the click: plan ended, companies deleted, teams left, connections and the user gone, a log without the address", async () => {
  const cookie = oliveCookie;
  const exportKeys = q(`SELECT r2_key FROM account_export WHERE user_id = 'u1'`).map((r) => r.r2_key);
  assert.ok(exportKeys.length && exportKeys.every((k) => r2.has(k)));
  // A file whose row is gone (an earlier R2 failure) goes too: the whole prefix
  const orphan = (await exportPrefix("u1")) + "orphan.json";
  r2.set(orphan, "{}");
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'c3', 'mcp', 'u2', 'dave@example.com', 'Claude', 'members', '{"action":"invite","email":"olive@example.com"}', 1)`, nowIso);
  // Another address that ends in hers, another case, and a company she wasn't in
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'c3', 'mcp', 'u2', 'dave@example.com', 'Claude', 'sendMail', 'to jolive@example.com, cc OLIVE@example.com', 1)`, nowIso);
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'cz', 'mcp', 'u9', 'zed@example.com', 'Claude', 'sendMail', 'to olive@example.com', 1)`, nowIso);
  // One she was in before and left: its notes and entries name her no more either (a card's too: forgetPerson)
  addUser("u8", "pim@example.com");
  addCompany("cy", "u8", "Left Before", "left-before");
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'cy', 'user', 'u1', 'olive@example.com', 'page', 'members.leave', '', 1)`, nowIso);
  run(`INSERT INTO company_audit (at, company_id, actor_kind, actor_id, actor_label, via, action, detail, ok) VALUES (?, 'cy', 'user', 'u8', 'pim@example.com', 'page', 'autoConnect.letBackIn', '{"email":"olive@example.com"}', 1)`, nowIso);
  run(`INSERT INTO notice_send (notice_id, user_id, email, brand, variant, status, at, updated_at) VALUES ('n1', 'u1', 'olive@example.com', 'openpolsia', 'a', 'delivered', ?, ?)`, nowIso, nowIso);
  run(`INSERT INTO user_terms (user_id, version_id, status, how, at) VALUES ('u1', 'tv1', 'accepted', 'consent', ?)`, nowIso);
  // Rows the code before one_time wrote (the deploy window): cleared too, until the drop migration
  run(`INSERT INTO wallet_confirm_link (token_hash, grant_id, user_id, kind, cents, created_at, expires_at) VALUES ('wh', 'g', 'u1', 'cap', 1, ?, 1)`, nowIso);
  run(`INSERT INTO account_delete_link (token_hash, user_id, created_at, expires_at) VALUES ('dh', 'u1', ?, 1)`, nowIso);
  run(`INSERT INTO mcp_token_link (token_hash, grant_id, user_id, label, created_at, expires_at) VALUES ('th', 'g', 'u1', 'x', ?, 1)`, nowIso);
  run(`INSERT INTO ad_oauth_state (state_hash, network, user_id, redirect_uri, expires_at) VALUES ('ah', 'snapchat', 'u1', 'r', 1)`);
  const q0 = { main: q(`SELECT payment_method_id AS pm FROM wallet WHERE user_id = 'u1'`)[0]?.pm };
  const res = await call(deleteLink, form(cookie, "confirm=+olive%40example.com+"));
  const html = await res.text();
  assert.equal(res.status, 200, html);
  assert.match(html, /Account deleted/);
  assert.ok(res.headers.getSetCookie().some((c) => /^__Secure-better-auth\.session_token=;.*Max-Age=0/.test(c)), "signed out");
  assert.deepEqual(stripe.endPlan, ["cus_olive"]);
  assert.ok(detached.includes("pm_acme"), "Acme's own card can't be charged any more");
  assert.equal(detached.length, q0.main ? 2 : 1, detached.join());
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_card WHERE user_id = 'u1'`)[0].n, 0);
  assert.deepEqual(destroyed.sort(), ["c1", "c2"]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "company" WHERE user_id = 'u1'`)[0].n, 0);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE user_id = 'u1'`)[0].n, 0, "left Dave Co");
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c1'`)[0].n, 0, "Acme's team gone with it");
  assert.ok(notes.some((n) => n.company === "c3" && n.text === "Someone left the company: they deleted their account."));
  assert.deepEqual(forgotten, ["c3", "cy"].map((company) => ({ company, email: "olive@example.com" })), "cards and notes name them no more, also where they had left");
  assert.deepEqual(q(`SELECT actor_label, detail FROM company_audit WHERE company_id = 'cy' ORDER BY id`), [{ actor_label: "deleted account", detail: "" }, { actor_label: "pim@example.com", detail: '{"email":"deleted account"}' }]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_invite WHERE email = 'olive@example.com'`)[0].n, 0);
  assert.deepEqual({ ...q(`SELECT email, why, task FROM company_invite WHERE id = 'inv_2'`)[0] }, { email: "", why: null, task: null });
  for (const t of [`"user" WHERE id = 'u1'`, `"session" WHERE "userId" = 'u1'`, `"account" WHERE "userId" = 'u1'`, `mcp_grant WHERE user_id = 'u1'`, `confirm_in_chat WHERE user_id = 'u1'`, `account_passkey WHERE user_id = 'u1'`, `account_passkey_challenge WHERE user_id = 'u1'`, `confirmation WHERE user_id = 'u1'`, `confirm_chat_code WHERE user_id = 'u1'`, `mcp_call WHERE grant_id = '${olive.grant}'`, `wallet WHERE user_id = 'u1'`, `founder_intro WHERE user_id = 'u1'`, `mail_steps WHERE user_id = 'u1'`, `account_export WHERE user_id = 'u1'`, `one_time WHERE user_id = 'u1'`, ...["wallet_confirm_link", "account_delete_link", "mcp_token_link", "ad_oauth_state"].map((t) => `${t} WHERE user_id = 'u1'`)]) {
    assert.equal(q(`SELECT COUNT(*) AS n FROM ${t}`)[0].n, 0, t);
  }
  assert.deepEqual(q(`SELECT id, asked_by, approved_by FROM social_personal_post`).map((r) => ({ ...r })), [{ id: "sp2", asked_by: null, approved_by: "u2" }], "her posts' record gone; Dave's keeps his, without her");
  assert.equal(q(`SELECT COUNT(*) AS n FROM social_account WHERE company_id = 'user:u1'`)[0].n, 0, "her own social accounts disconnected");
  assert.ok(exportKeys.every((k) => !r2.has(k)), "the export files gone");
  assert.equal(r2.has(orphan), false, "and any other file under their prefix");
  assert.equal(q(`SELECT actor_label FROM company_audit WHERE company_id = 'c3' AND actor_id = 'u1'`)[0].actor_label, "deleted account");
  assert.deepEqual(
    q(`SELECT detail FROM company_audit WHERE company_id = 'c3' AND actor_id = 'u2' ORDER BY id`).map((r) => r.detail),
    ['{"action":"invite","email":"deleted account"}', "to jolive@example.com, cc deleted account"],
    "named in that company's entries no more; another address left as it is"
  );
  assert.equal(q(`SELECT detail FROM company_audit WHERE company_id = 'cz'`)[0].detail, "to olive@example.com", "a company she wasn't in: untouched");
  assert.equal(q(`SELECT COUNT(*) AS n FROM wallet_ledger WHERE user_id = 'u1'`)[0].n, 4, "bookkeeping kept");
  assert.equal(q(`SELECT COUNT(*) AS n FROM user_billing WHERE user_id = 'u1'`)[0].n, 1);
  assert.equal(q(`SELECT email FROM notice_send WHERE user_id = 'u1'`)[0].email, "deleted account", "the notice's record stays, without the address");
  assert.equal(q(`SELECT COUNT(*) AS n FROM user_terms WHERE user_id = 'u1'`)[0].n, 1, "which terms they accepted stays");
  const log = q(`SELECT * FROM account_deletion WHERE user_id = 'u1'`)[0];
  assert.ok(log.done_at);
  assert.equal(log.companies, 2);
  assert.equal(log.teams, 1);
  assert.equal(log.plan, "ends 2027-01-08");
  assert.ok(Date.parse(log.wallet_refund_after) > Date.now() + WALLET_REFUND_DELAY_MS - 60_000);
  assert.ok(!JSON.stringify(log).includes("olive"), "no address in the log");
  const bye = lastMailTo("olive@example.com");
  assert.match(bye.subject, /account was deleted/);
  assert.match(bye.text, /\(\$38\.00\) goes back to your card/);
  assert.doesNotMatch(bye.text, /ad balance/i, "no ad balance: not mentioned");
  assert.equal((await tool(olive.token, "whoami").catch(() => ({ isError: true }))).isError, true, "the agent is out");
  assert.equal((await call(deleteLink, form(cookie, "confirm=olive%40example.com"))).status, 401, "signed out: the session went with the account");
  assert.equal(q(`SELECT used_at FROM one_time WHERE kind = 'account-delete'`).length, 0, "the link's row went too");
});

await test("the wallet refund two days later: newest payment first, not credit we gave, VAT's share, once", async () => {
  assert.equal(await refundClosedWallets(env), 0, "not due yet");
  const later = Date.now() + WALLET_REFUND_DELAY_MS + 60_000;
  assert.equal(await refundClosedWallets(env, later), 1);
  // Balance $43, of which $5 given: $38 back. $30 credit of pi_new (paid $36.30 with VAT), then $8 of pi_old
  assert.deepEqual(
    stripe.refunds.map((r) => [r.pi, r.cents]),
    [
      ["pi_new", 3630],
      ["pi_old", 800]
    ]
  );
  assert.ok(stripe.refunds.every((r) => r.key.startsWith("wallet-close:u1:")));
  assert.equal(q(`SELECT wallet_refund_cents FROM account_deletion WHERE user_id = 'u1'`)[0].wallet_refund_cents, 4430);
  assert.equal(await refundClosedWallets(env, later + 3600_000), 0, "one try only");
  assert.equal(stripe.refunds.length, 2);
});

await test("the refund: credit we gave that was spent doesn't reduce it; a refunded top-up counts less; never past the balance", async () => {
  // A $10 gift (oldest), spent; then a $50 top-up, $5 of it refunded at Stripe already; $12 spent
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, note, actor, created_at) VALUES ('u5', 'adjustment', 10000000, 'adj:u5', 'goodwill', 'admin', ?)`, nowIso);
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u5', 'spend', -10000000, 'cx', 'spend:u5:1', ?)`, nowIso);
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u5', 'topup', 50000000, 'pi:pi_u5', 'pi_u5', ?)`, nowIso);
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, stripe_id, created_at) VALUES ('u5', 'refund', -5000000, 'refund:ch_u5:500', 'pi_u5', ?)`, nowIso);
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, company_id, ref, created_at) VALUES ('u5', 'spend', -12000000, 'cx', 'spend:u5:2', ?)`, nowIso);
  const plan = await walletRefundPlan(DB, "u5");
  assert.equal(plan.micros, 33_000_000, "$33: the balance, all of it bought");
  assert.deepEqual(plan.payments.map((p) => [p.stripe_id, p.micros]), [["pi_u5", 33_000_000]]);
  // A gift after the top-up is the newest credit: it isn't paid out
  run(`INSERT INTO wallet_ledger (user_id, kind, amount_micros, ref, note, actor, created_at) VALUES ('u5', 'adjustment', 4000000, 'adj:u5b', 'sorry', 'admin', ?)`, nowIso);
  assert.equal((await walletRefundPlan(DB, "u5")).micros, 33_000_000, "$37 balance, $4 of it given");
});

await test("a domain checkout still open blocks; one that ran out doesn't", async () => {
  addUser("u6", "dom@example.com");
  addCompany("c6", "u6", "Dom Co", "dom-co");
  const reg = (id: string, at: string) =>
    run(
      `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at) VALUES (?, ?, 'c6', 'u6', 1, 'checkout', 1000, 1000, 1300, '{}', ?, ?, ?)`,
      id, id + ".com", at, at, at
    );
  reg("old", new Date(Date.now() - 3 * 3600_000).toISOString());
  assert.deepEqual((await deletionPlan(env, "u6"))!.blockers, []);
  reg("fresh", nowIso);
  assert.match((await deletionPlan(env, "u6"))!.blockers.join(" "), /A checkout for fresh\.com is open/);
});

await test("an order that isn't settled, or callers' credit, in an own company's apps blocks, as it does the company's own delete", async () => {
  addUser("u7", "shop@example.com");
  addCompany("c7", "u7", "Shop Co", "shop-co");
  const blockers = async (e = { ...env, APP_OPEN: {} } as any) => (await deletionPlan(e, "u7"))!.blockers;
  assert.deepEqual(await blockers(), [], "before the tables too");
  for (const m of ["0189_open_autopay", "0203_agent_mandate"]) main.exec(readFileSync(join(ROOT, `migrations/${m}.sql`), "utf8"));
  assert.deepEqual(await blockers(), []);
  run(`INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, reason, created_at) VALUES ('fkor_1', 'cx', 'ux', 'c7', 'shop', 'o_x', 2495, 'eur', 2495, 'succeeded', 'person', ?)`, nowIso);
  const [b, ...more] = await blockers();
  assert.equal(more.length, 0);
  assert.match(b, /^Shop Co: in its apps, an order isn't settled yet, .*€24\.95 in shop.*Reply to any email from us: we close it/);
  run(`UPDATE open_autopay_charge SET reason = 'placed'`);
  assert.deepEqual(await blockers(), []);
  // The credit can't be read: it blocks too (it is the callers' money)
  run(`INSERT INTO open_pi (company_id, pi, app_key, env, inc, region, object, cents, refunded) VALUES ('c7', 'pi_1', 'shop', 'production', '', '', 'o_x', 500, 0)`);
  run(`INSERT INTO open_object (company_id, app_key, env, inc, region, object, credited, created_at) VALUES ('c7', 'shop', 'production', '', '', 'o_x', 1, ?)`, nowIso);
  assert.match((await blockers())[0], /^Shop Co: The prepaid credit of its apps' callers couldn't be checked/);
});

await test("a run cut off: the hourly cron finishes it", async () => {
  addUser("u4", "cut@example.com");
  addCompany("c4", "u4", "Cut Co", "cut-co");
  // Deleted yesterday: listed, and gone for good with the account (company-trash.ts)
  const trash = (id: string, user: string, name: string) =>
    run(`INSERT INTO company_trash (company_id, user_id, name, company, deleted_at, purge_at, ended_at) VALUES (?, ?, ?, '{}', ?, '2999-01-01', ?)`, id, user, name, nowIso, nowIso);
  trash("c4t", "u4", "Binned Co");
  // ... and one of someone else's in the trash where they were in the team: theirs stays, without them
  trash("c5t", "u2", "Dave's old one");
  run(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c5t', 'u4', 'member', 'u2', ?)`, nowIso);
  assert.deepEqual((await deletionPlan(env, "u4"))!.companies.map((c: any) => c.name).sort(), ["Binned Co", "Cut Co"]);
  run(`INSERT INTO account_deletion (user_id, brand, started_at) VALUES ('u4', 'openpolsia', ?)`, new Date(Date.now() - 3600_000).toISOString());
  const again = await deleteAccount(env, "u4", () => {});
  assert.equal(again.ok, false, "a second click while it runs");
  assert.equal(again.partial, true);
  assert.equal(await finishAccountDeletions(env, () => {}), 1);
  assert.equal(q(`SELECT COUNT(*) AS n FROM "user" WHERE id = 'u4'`)[0].n, 0);
  assert.ok(destroyed.includes("c4") && destroyed.includes("c4t") && !destroyed.includes("c5t"));
  assert.deepEqual(q(`SELECT company_id FROM company_trash`), [{ company_id: "c5t" }]);
  assert.equal(q(`SELECT COUNT(*) AS n FROM company_member WHERE company_id = 'c5t'`)[0].n, 0);
  assert.ok(forgotten.some((f) => f.company === "c5t" && f.email === "cut@example.com"));
  assert.ok(q(`SELECT done_at FROM account_deletion WHERE user_id = 'u4'`)[0].done_at);
});

await test("an admin account is blocked; an eval connection can't use the tools", async () => {
  const boss = connect("u3");
  const r = await tool(boss.token, "deleteAccount");
  assert.match(r.data.blockers[0], /admin account/);
  run(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('openpolsia_eval_free', 'Eval', 'eval-free@evals.openpolsia.invalid', 1, ?, ?)`, nowIso, nowIso);
  addCompany("ce", "openpolsia_eval_free", "Eval Co", "eval-co");
  const ev = connect("openpolsia_eval_free", "eval-runner");
  run(`UPDATE mcp_grant SET company_id = 'ce' WHERE id = ?`, ev.grant);
  for (const n of ["exportAccount", "deleteAccount"]) {
    const e = await tool(ev.token, n);
    assert.equal(e.isError, true, n);
  }
});

await test("links to confirm a registrant's address: in the export without the address, gone with the account; the registration keeps its proof", async () => {
  addUser("u9", "nine@example.com");
  addCompany("c9x", "u9", "Nine Co", "nine-co");
  run(`INSERT INTO registrant_email_link (token_hash, email, user_id, company_id, domain, created_at, expires_at, sent_at, confirmed_at) VALUES ('h9', 'third@party.example', 'u9', 'c9x', 'nine.example', ?, 1, ?, ?)`, nowIso, nowIso, nowIso);
  run(`INSERT INTO registrant_email_link (token_hash, email, user_id, company_id, domain, created_at, expires_at) VALUES ('h2', 'other@party.example', 'u2', 'c3', 'two.example', ?, 1)`, nowIso);
  run(
    `INSERT INTO domain_registration (id, domain, company_id, user_id, years, state, cost_cents, renewal_cost_cents, price_cents, contact, agreed_at, created_at, updated_at, registrant_confirmed_email, registrant_confirmed_at, registrant_confirmed_by)
     VALUES ('r9', 'nine.example', 'c9x', 'u9', 1, 'lapsed', 1000, 1000, 1300, '{}', ?, ?, ?, 'third@party.example', ?, 'link')`,
    nowIso, nowIso, nowIso, nowIso
  );
  // The setup plan (setup-plan.ts, migration 0208): on the company's row, so in the export with it
  main.exec(readFileSync(join(ROOT, "migrations/0208_setup_plan.sql"), "utf8"));
  run(`UPDATE "company" SET setup_plan = '[{"item":"booking","why":"by phone"}]', setup_hidden = '{"ads":"x"}' WHERE id = 'c9x'`);
  const out = (await buildExport(env, "u9")) as any;
  const text = JSON.stringify(out);
  assert.match(text, /"domainConfirms":\[\{"domain":"nine\.example"/);
  const exported = out.companies.find((c: any) => c.company.id === "c9x").company;
  assert.deepEqual([exported.setup_plan, exported.setup_hidden], ['[{"item":"booking","why":"by phone"}]', '{"ads":"x"}'], "the setup plan in the export");
  // The activity: how each session signed in, unknown for a row from before migration 0215
  main.exec(readFileSync(join(ROOT, "migrations/0215_audit_signed_in.sql"), "utf8"));
  run(`INSERT INTO company_audit (at, company_id, actor_kind, action, signed_in) VALUES (?, 'c9x', 'mcp', 'writeFile', 'auto-connect'), (?, 'c9x', 'mcp', 'writeFile', NULL)`, nowIso, nowIso);
  assert.deepEqual(((await buildExport(env, "u9")) as any).companies.find((c: any) => c.company.id === "c9x").activity.map((r: any) => r.signed_in), ["auto-connect", "unknown"]);
  assert.ok(!text.includes("third@party") && !text.includes("two.example") && !text.includes("h9"), text);
  const r = await deleteAccount(env, "u9", () => {});
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(q(`SELECT token_hash FROM registrant_email_link`).map((x) => x.token_hash), ["h2"], "only this account's");
  assert.deepEqual(q(`SELECT registrant_confirmed_email AS email, registrant_confirmed_by AS by FROM domain_registration WHERE id = 'r9'`), [{ email: "third@party.example", by: "link" }]);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
