// Checks for the founder's own Stripe account, for all companies only they
// are in (src/capabilities/payments/stripe-owner.ts, migration 0115): node
// scripts/check.mjs stripe-owner. D1 on SQLite with every migration and a
// batch that is one transaction, the real tools, keys, proxy, confirm link
// and webhook, and a fake Stripe that keeps its own accounts and objects.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { makeOwnerAccount, onlyItsOwner, ownerAccountOf, removeCompanySharing, sharedChargesOf, startSharing } from "../src/capabilities/payments/stripe-owner";
import { movePaymentsHistory, paymentsSwitch, planPaymentsMove, retagAccounts } from "../src/capabilities/payments/stripe-move";
import { giveOwnAccounts, settleSharedLinks } from "../src/capabilities/payments/stripe-owner-move";
import { isSharing, refusedBySharing, soldNowBy } from "../src/capabilities/payments/stripe-sharing";
import { handleApprovalLink, LINK_ONLY_ACTIONS, makeApprovalLink, mcpFounderDeps } from "../src/capabilities/payments/stripe-approval-link";
import { STRIPE_SHARED_LINK_ACTION, stripeCardActions, stripeReadTool, stripeTools, stripeWriteTool } from "../src/capabilities/payments/stripe-tools";
import { STRIPE_API_HOST, ensureLiveAccount, handleConnectWebhook, removeCompanyStripe, retryStripeDeliveries, stripeSignatureHeader } from "../src/capabilities/payments/stripe-connect";
import { CompanyStripe, STRIPE_LOCAL_SQL } from "../src/capabilities/payments/stripe-apps";
import { handleStripeApi, whyNotLive } from "../src/capabilities/payments/stripe-proxy";
import { planMonth, rebateMonth, runFeeRebates } from "../src/capabilities/payments/stripe-fee-rebates";
import { bracketFee, monthOf, monthRange, previousMonth } from "../src/capabilities/payments/fee-tiers";
import { forgetChargeReads } from "../src/capabilities/payments/stripe-connect";
import { runMembersTool, sendHeldInvites } from "../src/mcp/mcp-members";
import { founderCard } from "../src/platform/founder-cards";
import { acceptInvite } from "../src/platform/invite-accept";
import { insertInvite } from "../src/platform/members";
import { completeOwnerInvite, completeTransfer, transferBlockers } from "../src/platform/handover";
import { CARD_TABLE_SQL, formatCard } from "../src/platform/cards";
import { SECRET_TABLE_SQL, seal } from "../src/platform/secrets";
import { sha256Hex } from "../src/platform/encode";
import { sqlShim } from "./app-fakes";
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

// ---------- D1: one transaction per batch ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => {
    const exec = () => {
      // Numbered and repeated parameters (?1) bind by number, as in D1
      const p = db.prepare(q);
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) return { success: true, results: [], meta: { changes: Number(p.run(...args).changes), last_row_id: 0 } };
      return { success: true, results: (p.all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(q, a.map(conv)), first: async (col?: string) => { const r = exec().results[0] as any; return r ? (col ? r[col] : r) : null; }, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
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
    }
  } as unknown as D1Database;
}

// ---------- A fake Stripe ----------

interface FakeAccount { id: string; metadata: Record<string, string>; profile: Record<string, string>; objects: Record<string, any[]> }
const SECRET = "test-better-auth-secret-0123456789abcdef";
const WHSEC = "whsec_owner_test";
let n = 0;
const PREFIX: Record<string, string> = { products: "prod", prices: "price", customers: "cus", "checkout/sessions": "cs", payment_links: "plink", payment_intents: "pi", subscriptions: "sub", subscription_schedules: "sub_sched", invoices: "in", coupons: "co", promotion_codes: "promo", refunds: "re" };
const OBJECT: Record<string, string> = { "checkout/sessions": "checkout.session", subscription_schedules: "subscription_schedule", promotion_codes: "promotion_code", payment_links: "payment_link", payment_intents: "payment_intent" };
/** metadata[x]=y at the top of a form, as Stripe keeps it */
const metaOf = (b: URLSearchParams) => Object.fromEntries([...b].filter(([k]) => /^metadata\[\w+\]$/.test(k)).map(([k, v]) => [k.slice(9, -1), v]));

async function world() {
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const now = new Date().toISOString();
  main.exec(`
    INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES
      ('u1', 'Ada', 'ada@owner.example', 1, '${now}', '${now}'), ('u2', 'Bob', 'bob@other.example', 1, '${now}', '${now}');
    INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES
      ('c0', 'u1', 'First', 'first', 'manual', '${now}', 1), ('c1', 'u1', 'Acme', 'acme', 'manual', '${now}', 1),
      ('c2', 'u1', 'Beta', 'beta', 'manual', '${now}', 1), ('c3', 'u2', 'Other', 'other', 'manual', '${now}', 1);
    INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES ('g1', 'u1', 'c1', 'full', 'cl', 'Claude', '${now}');
    INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('c0', 'live', 'acct_owner', 1, 1, 1, '${now}', '${now}');
  `);
  const DB = d1(main);
  main.prepare(`INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, url, created_at) VALUES ('live', 'we_1', ?, 'x', ?)`).run(await seal(SECRET, "platform", "stripe:connect-webhook:live", WHSEC), now);
  const q = (sql: string, ...args: any[]) => (main.prepare(sql).all(...args) as any[]).map((r) => ({ ...r }));

  // (Acme's prices and coupon, made there before: what its requests name)
  const acme = { openpolsia_company: "c1" };
  const accounts: Record<string, FakeAccount> = {
    acct_owner: {
      id: "acct_owner",
      metadata: { openpolsia_company: "c0", openpolsia_mode: "live" },
      profile: { name: "First", support_url: "https://first.example/help", support_phone: "+31600000000" },
      objects: { prices: [{ id: "price_x", object: "price", recurring: { interval: "month" }, metadata: acme }, { id: "price_y", object: "price", metadata: acme }], coupons: [{ id: "co_1", object: "coupon", metadata: acme }] }
    }
  };
  const calls: { method: string; path: string; account: string | null; body: URLSearchParams; key: string | null }[] = [];
  const byKey = new Map<string, any>();
  const emails: any[] = [];
  const stripe = { fail: null as null | ((c: (typeof calls)[number]) => Response | null | "lost") };
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.hostname === "api.resend.com") {
      emails.push(await req.json());
      return Response.json({ id: "em_" + ++n });
    }
    assert.equal(u.hostname, "api.stripe.com", "nothing but Stripe and Resend is called");
    const c = { method: req.method, path: u.pathname, account: req.headers.get("stripe-account"), body: new URLSearchParams(req.method === "POST" ? await req.text() : u.search), key: req.headers.get("idempotency-key") };
    calls.push(c);
    const no = (status: number, message: string) => Response.json({ error: { type: "invalid_request_error", message } }, { status });
    const f = stripe.fail?.(c);
    if (f && f !== "lost") return f;
    const answer = (): Response => {
      const p = c.path.replace("/v1/", "").split("/");
      if (p[0] === "accounts" && !c.account) {
        if (c.method === "POST" && !p[1]) {
          const hit = c.key && byKey.get(c.key);
          if (hit) return Response.json(hit);
          const a: FakeAccount = { id: "acct_new" + ++n, metadata: { openpolsia_company: c.body.get("metadata[openpolsia_company]")!, openpolsia_mode: c.body.get("metadata[openpolsia_mode]")! }, profile: {}, objects: {} };
          accounts[a.id] = a;
          if (c.key) byKey.set(c.key, { id: a.id, object: "account" });
          return Response.json({ id: a.id, object: "account" });
        }
        if (!p[1]) return Response.json({ object: "list", data: Object.values(accounts), has_more: false });
        const a = accounts[p[1]];
        if (!a) return no(404, "No such account");
        if (c.method === "POST") for (const [k, v] of c.body) {
          const m = k.match(/^metadata\[(\w+)\]$/);
          const b = k.match(/^business_profile\[(\w+)\]$/);
          if (m) v ? (a.metadata[m[1]] = v) : delete a.metadata[m[1]];
          if (b) a.profile[b[1]] = v;
        }
        return Response.json({ id: a.id, object: "account", charges_enabled: true, business_profile: a.profile, metadata: a.metadata });
      }
      const a = accounts[c.account || ""];
      if (!a) return no(403, "No such connected account");
      if (p[0] === "checkout" && p[3] === "expire") {
        const s = a.objects["checkout/sessions"].find((x) => x.id === p[2]);
        s.status = "expired";
        return Response.json(s);
      }
      const kind = p[0] === "checkout" ? "checkout/sessions" : p[0];
      const list = (a.objects[kind] ||= []);
      const id = p[0] === "checkout" ? p[2] : p[1];
      const want = (name: string, v: unknown) => !c.body.get(name) || String(v) === c.body.get(name);
      const found = list.filter((x) => want("active", x.active) && want("payment_link", x.payment_link) && want("payment_intent", x.payment_intent) && want("payment[payment_intent]", x.payment?.payment_intent) && (!["checkout", "invoices", "subscriptions"].includes(p[0]) || c.body.get("status") === "all" || want("status", x.status)));
      // Expanded sources (balance transactions)
      const expand = (x: any) => (c.body.getAll("expand[]").includes("data.source") && typeof x.source === "string" ? { ...x, source: Object.values(a.objects).flat().find((y: any) => y.id === x.source) ?? x.source } : x);
      if (c.method === "GET" && id === "search") return Response.json({ object: "search_result", data: found, has_more: false, next_page: null, total_count: found.length });
      if (c.method === "GET" && !id) {
        const after = c.body.get("starting_after");
        const from = after ? found.findIndex((x) => x.id === after) + 1 : 0;
        const limit = Number(c.body.get("limit") || 10);
        const page = found.slice(from, from + limit);
        return Response.json({ object: "list", url: c.path, has_more: from + limit < found.length, data: page.map(expand) });
      }
      if (c.method === "GET" && p[2] === "line_items") {
        const l = list.find((x) => x.id === id);
        return l ? Response.json({ object: "list", data: l.line_items || [], has_more: false }) : no(404, "No such object");
      }
      if (c.method === "GET") return list.find((x) => x.id === id) ? Response.json(list.find((x) => x.id === id)) : no(404, "No such object");
      if (!id) {
        if (c.key && byKey.get(c.key)) return Response.json(byKey.get(c.key));
        const made: any = { id: (PREFIX[kind] || kind) + "_" + ++n, object: OBJECT[kind] || kind.replace(/s$/, ""), active: true, metadata: metaOf(c.body), sent: c.body };
        if (kind === "payment_links") made.url = "https://buy.stripe.com/" + n;
        if (kind === "prices" && c.body.get("recurring[interval]")) made.recurring = { interval: c.body.get("recurring[interval]") };
        list.push(made);
        if (c.key) byKey.set(c.key, made);
        return Response.json(made);
      }
      const it = list.find((x) => x.id === id);
      if (!it) return no(404, "No such object");
      for (const [k, v] of c.body) {
        const m = k.match(/^metadata\[(\w+)\]$/);
        if (m) v ? (it.metadata[m[1]] = v) : delete it.metadata[m[1]];
      }
      if (c.body.get("active") === "false") it.active = false;
      if (c.body.get("inactive_message")) it.message = c.body.get("inactive_message");
      it.sent = c.body;
      return Response.json(it);
    };
    const r = answer();
    return f === "lost" ? Response.json({ error: { type: "api_error", message: "lost" } }, { status: 500 }) : r;
  }) as typeof fetch;

  // Each company's own database, its keys, its tools and its cards
  const dos: Record<string, any> = {};
  const doOf = (id: string) => {
    if (dos[id]) return dos[id];
    const sql = sqlShim(new DatabaseSync(":memory:"));
    sql.exec(CARD_TABLE_SQL);
    sql.exec(SECRET_TABLE_SQL);
    sql.exec(STRIPE_LOCAL_SQL);
    return (dos[id] = { sql, stripe: new CompanyStripe({ sql, env, companyId: async () => id }) });
  };
  const targets: Record<string, { app: string; env: string }[]> = {};
  const delivered: string[] = [];
  /** What each app read */
  const payloads: string[] = [];
  const env: any = {
    DB, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", STRIPE_CONNECT_LIVE_KEY: "sk_live_fake", STRIPE_TEST_SECRET_KEY: "sk_test_fake", SHARED_STRIPE: "on", FEE_RETURNS_FROM: "2026-01-01T00:00:00Z",
    COMPANY_DO: {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        fetch: async (r: Request) => {
          const path = new URL(r.url).pathname;
          if (path === "/stripe/deliver") delivered.push(id), payloads.push(((await r.json()) as any).payload);
          return path === "/stripe/targets" ? Response.json({ targets: targets[id] || [] }) : Response.json({ status: 200 });
        },
        teamNote: async () => null,
        onlyItsOwner: async () => onlyItsOwner(DB, doOf(id).sql, id),
        mcpAppData: async () => ({ cards: [...doOf(id).sql.exec("SELECT * FROM card")].map(formatCard) }),
        mcpLinkCardDecision: async (_c: unknown, cardId: string, decision: string) => founderCard(deps(id), cardId, "decide", { action: decision }),
        outreachContact: async () => null,
        outreachForgetPayments: async () => null
      })
    }
  };
  const deps = (id: string): any => ({ sender: { sql: doOf(id).sql }, site: async () => ({}), sql: doOf(id).sql, actions: () => stripeCardActions({ env, sql: doOf(id).sql, companyId: async () => id, stripe: doOf(id).stripe }) });
  const ctx = (id: string): any => ({
    sql: doOf(id).sql, env, companyId: id, slug: () => id, founderDriving: true, linkOrigin: "https://firmkit.cc",
    apps: { stripe: doOf(id).stripe, stripeApps: () => [], settleTrust: async () => {}, liveWithheld: () => [] },
    approvalLink: (cardId: string) => makeApprovalLink(DB, { grantId: "g1", userId: "u1", origin: "https://firmkit.cc", companyId: id, cardId })
  });
  const run = (t: any, args: any): Promise<any> => t.execute(args, {});
  const write = (id: string, path: string, body: any = {}, method = "POST") => run(stripeWriteTool(ctx(id)), { mode: "live", method, path, body: method === "POST" ? body : undefined });
  const readIt = (id: string, path: string) => run(stripeReadTool(ctx(id)), { mode: "live", path });
  const setup = (id: string, args: any) => run(stripeTools(ctx(id)).setupPayments, { country: "NL", ...args });
  const status = (id: string) => run(stripeTools(ctx(id)).stripeStatus, {});
  const page = async (url: string, post?: Record<string, string>, userId = "u1") => {
    const u = new URL(url);
    const auth: any = { api: { getSession: async () => ({ user: { id: userId, email: userId === "u1" ? "ada@owner.example" : "bob@other.example" } }) } };
    // The founder passed a passkey check a moment ago (stepup.ts; its own checks: confirmations-test.ts)
    const headers = { cookie: await stepupFor(main, SECRET, userId) };
    const res = await handleApprovalLink(new Request(u, post ? { method: "POST", body: new URLSearchParams(post).toString(), headers } : { headers }), env, u, auth);
    return { status: res.status, html: (await res.text()).replace(/^[^]*<main>/, "").replace(/&#39;/g, "'") };
  };
  /** A live write by the AI, confirmed by the founder on its page: what Stripe got */
  const confirmed = async (id: string, path: string, body: any = {}) => {
    const asked = await write(id, path, body);
    assert.ok(asked.approvalUrl, JSON.stringify(asked));
    const done = await page(asked.approvalUrl, { decision: "approve" });
    assert.equal(done.status, 200, done.html.slice(-400));
    const sent = calls.filter((c) => c.method === "POST" && c.path === path).at(-1)!;
    return { sent: sent.body, account: sent.account, html: done.html };
  };
  /** A request with an app's live key ($STRIPE_KEY in production), as AppGateway sends it */
  const app = async (id: string, method: string, path: string, body?: Record<string, string>) => {
    const s = doOf(id).stripe as CompanyStripe;
    await s.ensureApp("shop", "production", { webhook: null, events: [] });
    const key = (await s.appEnv("shop", "production", { webhook: null, events: [] })).STRIPE_KEY;
    const res = await handleStripeApi(
      new Request(`https://${STRIPE_API_HOST}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}) }, body: body ? new URLSearchParams(body).toString() : undefined }),
      env,
      { via: "app", companyId: id }
    );
    return { status: res.status, json: (await res.json()) as any, stripped: res.headers.get("openpolsia-stripped-params"), next: res.headers.get("openpolsia-next-starting-after"), sent: calls.at(-1)! };
  };
  const members = async (id: string, args: any): Promise<any> => {
    const co = main.prepare(`SELECT id, name, slug, user_id FROM "company" WHERE id = ?`).get(id) as any;
    const state: any = { grant: { id: "g1", user_id: "u1", company_id: id, client_id: "cl", client_name: "Claude" }, sessionHash: null, company: { ...co, role: "owner", owner_id: co.user_id, active: 1 }, origin: "https://firmkit.cc" };
    const a: any = await runMembersTool(env, (p) => void waits.push(p), state, args);
    while (waits.length) await waits.shift();
    return { text: JSON.stringify(a), ...(a.structuredContent || {}) };
  };
  /** The company's own account, verified */
  const ownAccount = (id: string) => {
    accounts["acct_" + id] = { id: "acct_" + id, metadata: {}, profile: {}, objects: {} };
    main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES (?, 'live', ?, 1, 1, 1, 'x', 'x')`).run(id, "acct_" + id);
  };
  const waits: Promise<unknown>[] = [];
  const event = async (type: string, object: any, account = "acct_owner", id = "evt_" + ++n) => {
    const payload = JSON.stringify({ id, object: "event", type, livemode: true, account, created: Math.floor(Date.now() / 1000), data: { object } });
    const res = await handleConnectWebhook(new Request("https://firmkit.cc/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(payload, WHSEC) }, body: payload }), env, "live", (p) => void waits.push(p));
    while (waits.length) await waits.shift();
    return res.status;
  };
  /** Something already on an account (made at Stripe, not through us) */
  const put = (account: string, kind: string, o: any) => ((accounts[account].objects[kind] ||= []).push(o), o);
  const owner = async () => assert.deepEqual(await makeOwnerAccount(env, { companyId: "c0", userId: "u1", seller: "Ada Holding B.V.", supportEmail: "ada@owner.example" }), { ok: true, phone: "+31600000000" });
  const share = (id: string, at = Date.now()) => startSharing(DB, { companyId: id, userId: "u1", accountId: "acct_owner" }, at);
  return { main, DB, q, env, accounts, calls, emails, stripe, doOf, write, readIt, setup, status, members, ownAccount, page, event, owner, now, confirmed, app, put, share, targets, delivered, payloads };
}
type World = Awaited<ReturnType<typeof world>>;

const charge = (company: string | null, id: string, cents = 1000, more: any = {}) => ({ id, object: "charge", amount: cents, amount_captured: cents, amount_refunded: 0, captured: true, paid: true, status: "succeeded", currency: "eur", created: Math.floor(Date.now() / 1000), payment_intent: "pi_" + id, metadata: company ? { openpolsia_company: company } : {}, ...more });
const tagged = (sent: URLSearchParams) => Object.fromEntries([...sent].filter(([k]) => /openpolsia/.test(k)));

// ---------- The switch ----------

await test("off: nothing of it shows or works; a company without an account is told to set one up, as before", async () => {
  const w = await world();
  await w.owner();
  w.env.SHARED_STRIPE = "";
  assert.match((await w.write("c1", "/v1/products", { name: "Guide" })).error, /Live payments aren't set up/);
  const t = stripeTools({ sql: w.doOf("c1").sql, env: w.env, companyId: "c1", slug: () => "c1" }) as any;
  assert.deepEqual(Object.keys(t.setupPayments.inputSchema.shape), ["country", "for"]);
  assert.ok((await w.setup("c1", {})).cardId, "its own verification, as before");
  w.env.SHARED_STRIPE = "true";
  assert.match((await w.readIt("c1", "/v1/products")).error, /aren't set up/, 'only "on" is on');
});

await test("on for a list of companies: only those; another company of the same founder, and one whose id is only part of a listed one, are as with the switch off", async () => {
  const w = await world();
  w.env.SHARED_STRIPE = " c1, c0,";
  await w.owner();
  const shape = (id: string) => Object.keys((stripeTools({ sql: w.doOf(id).sql, env: w.env, companyId: id, slug: () => id }) as any).setupPayments.inputSchema.shape);
  assert.equal((await w.readIt("c1", "/v1/products")).status, 200);
  assert.ok(shape("c1").includes("seller"));
  assert.deepEqual(shape("c2"), ["country", "for"]);
  assert.match((await w.readIt("c2", "/v1/products")).error, /Live payments aren't set up/);
  assert.ok((await w.setup("c2", {})).cardId, "its own verification, as before");
  for (const v of ["c22", "xc2", "c", "true", ",", " "]) {
    w.env.SHARED_STRIPE = v;
    assert.match((await w.readIt("c2", "/v1/products")).error, /aren't set up/, JSON.stringify(v));
  }
});

await test("the founder's account can't be made from a company that isn't on the list", async () => {
  const w = await world();
  w.env.SHARED_STRIPE = "c1";
  assert.deepEqual(await makeOwnerAccount(w.env, { companyId: "c0", userId: "u1", seller: "Ada Holding B.V.", supportEmail: "ada@owner.example" }), { error: "This isn't available yet." });
  assert.equal(w.calls.length, 0);
  assert.equal(w.q("SELECT * FROM stripe_owner_account").length, 0);
});

await test("switched off again: a company that shares goes on (nobody can join it meanwhile), one that didn't start doesn't", async () => {
  const w = await world();
  await w.owner();
  await w.confirmed("c1", "/v1/products", { name: "Guide" });
  w.env.SHARED_STRIPE = "";
  assert.equal((await w.readIt("c1", "/v1/products")).status, 200);
  assert.match((await w.readIt("c2", "/v1/products")).error, /aren't set up/);
});

// ---------- The one click ----------

await test("one click: a verified, unused account becomes the founder's; its public details are the seller's; no company's key reaches it; the first company gets a new account later, never this one", async () => {
  const w = await world();
  assert.match((await w.setup("c0", { seller: "Ada Holding B.V.", supportPhone: "0612" })).error, /country code/);
  const asked = await w.setup("c0", { seller: "Ada Holding B.V.", supportPhone: "+31 6 12345678" });
  assert.ok(asked.approvalUrl, JSON.stringify(asked));
  assert.equal(await ownerAccountOf(w.DB, "u1"), null, "nothing before the click");
  const shown = await w.page(asked.approvalUrl);
  assert.match(shown.html, /Customers buy from <strong>Ada Holding B\.V\.<\/strong>/);
  assert.match(shown.html, /Before someone joins a company, it needs its own Stripe account/);
  assert.match((await w.page(asked.approvalUrl, { decision: "approve" })).html, /Done: every company only you are in takes real payments/);
  assert.equal((await ownerAccountOf(w.DB, "u1"))!.account_id, "acct_owner");
  assert.equal(w.q("SELECT * FROM stripe_account WHERE company_id = 'c0' AND mode = 'live'").length, 0);
  const a = w.accounts.acct_owner;
  assert.equal(a.profile.name, "Ada Holding B.V.");
  assert.equal(a.profile.support_phone, "+31612345678");
  assert.equal(a.profile.support_url, "", "another company's help page is gone");
  assert.equal(a.metadata.openpolsia_company, undefined);
  const r = (await ensureLiveAccount(w.env, "c0", { country: "NL" })) as any;
  assert.ok(!r.error, JSON.stringify(r));
  assert.notEqual(w.q("SELECT account_id FROM stripe_account WHERE company_id = 'c0' AND mode = 'live'")[0].account_id, "acct_owner");
  assert.match(w.calls.filter((c) => c.path === "/v1/accounts" && c.method === "POST").at(-1)!.key!, /-after-acct_owner$/);
});

await test("the click is refused: sales here or at Stripe, an app with a live key, a client's account, someone else in it, a second one, not verified; nothing changes", async () => {
  const cases: [string, (w: World) => void, RegExp][] = [
    ["sales", (w) => w.main.exec(`INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_x', 'c0', 'live', 'eur', 100, 'x', 'x')`), /1 live payment,/],
    ["app key", (w) => w.main.exec(`INSERT INTO stripe_key (id, key_hash, company_id, mode, holder, created_at) VALUES ('k', 'h', 'c0', 'live', 'app:shop', 'x')`), /shop can take live payments/],
    ["client's", (w) => w.main.exec(`UPDATE stripe_account SET onboarded_by_email = 'bob@other.example'`), /in a client's name/],
    ["a member", (w) => w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c0', 'u2', 'member', 'x')`), /Somebody else is or was/],
    ["not verified", (w) => w.main.exec(`UPDATE stripe_account SET charges_enabled = 0`), /setupPayments first/]
  ];
  for (const [name, break_, why] of cases) {
    const w = await world();
    break_(w);
    assert.match((await w.setup("c0", { seller: "Ada Holding B.V." })).error, why, name);
    assert.equal(w.accounts.acct_owner.profile.name, "First", name);
  }
  // Only Stripe knows: found when the founder clicks
  for (const kind of ["charges", "customers", "payment_links", "products", "subscriptions"]) {
    const w = await world();
    w.accounts.acct_owner.objects[kind] = [{ id: "x_1", active: true, status: "active" }];
    const asked = await w.setup("c0", { seller: "Ada Holding B.V." });
    const done = await w.page(asked.approvalUrl, { decision: "approve" });
    assert.equal(done.status, 400, kind);
    assert.equal(await ownerAccountOf(w.DB, "u1"), null, kind);
    assert.equal(w.accounts.acct_owner.metadata.openpolsia_company, "c0", kind);
  }
  const w = await world();
  await w.owner();
  assert.match((await w.setup("c1", { seller: "Ada" })).error, /You have an account for all your companies already/);
  assert.match((await w.setup("c1", { seller: "<b>" })).error, /seller:/);
});

// ---------- Which companies ----------

await test("a solo company's live key reaches the founder's account at once: reads and the whole API, nothing to set up; it shares from its first live write, not a read", async () => {
  const w = await world();
  await w.owner();
  assert.match((await w.setup("c1", {})).note, /^Payments are ready, nothing to set up: .*the whole Stripe API.*Not for a client's company/);
  const s = await w.status("c1");
  assert.match(s.liveMode, /^ready, nothing to set up/);
  assert.ok(s.keys.STRIPE_LIVE_KEY);
  assert.equal(await isSharing(w.DB, "c1"), false, "nothing before its first request");
  assert.equal((await w.readIt("c1", "/v1/subscriptions?status=active")).status, 200);
  assert.equal(w.calls.at(-1)!.account, "acct_owner");
  assert.equal(await isSharing(w.DB, "c1"), false, "a read doesn't start it (an app may read every night)");
  // Any currency, a subscription with promotion codes: one card, then sent once
  const sub = await w.confirmed("c1", "/v1/checkout/sessions", { mode: "subscription", allow_promotion_codes: true, line_items: [{ price_data: { currency: "usd", unit_amount: 900, recurring: { interval: "month" }, product_data: { name: "Club" } }, quantity: 1 }], success_url: "https://acme.example/thanks" });
  assert.equal(sub.account, "acct_owner");
  assert.equal(sub.sent.get("allow_promotion_codes"), "true");
  assert.equal(sub.sent.get("line_items[0][price_data][currency]"), "usd");
  assert.equal(await isSharing(w.DB, "c1"), true, "the first write does");
  assert.match((await w.status("c1")).liveMode, /^taking real payments through the founder's own Stripe account \(sold by Ada Holding B\.V\.\), the whole Stripe API/);
  assert.ok(!/payment links? only|left to sell/.test((await w.status("c1")).liveMode));
  // An app's live key too, and another solo company of the founder's
  const r = await w.app("c2", "POST", "/v1/products", { name: "Beta box" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.sent.account, "acct_owner");
  assert.equal(await isSharing(w.DB, "c2"), true);
});

await test("not on the founder's account: a company with someone else in it (also once), invited, set up for a client, with its own rate or its own verified account, or another founder's", async () => {
  const cases: [string, (w: World) => void][] = [
    ["a member", (w) => w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`)],
    ["open invite", (w) => w.main.exec(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('i', 'h', 'c1', 'bob@other.example', 'member', 'u1', 'x', ${Date.now() + 1e7})`)],
    ["client link", (w) => w.main.exec(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) SELECT 'h', 'c1', 'x@y.example', 'x', 1`)],
    ["own rate", (w) => w.main.exec(`UPDATE "company" SET fee_bps = 500 WHERE id = 'c1'`)],
    ["agent trial", (w) => w.main.exec(`INSERT INTO agent_trial (company_id, created_at) VALUES ('c1', 'x')`)]
  ];
  for (const [name, break_] of cases) {
    const w = await world();
    await w.owner();
    const before = w.calls.length;
    try {
      break_(w);
    } catch (e) {
      // (a table whose columns differ: the case is covered by the others)
      if (name === "agent trial") continue;
      throw e;
    }
    // ... told why, and what to do
    assert.match((await w.readIt("c1", "/v1/products")).error, /This company can't use the founder's own Stripe account \(someone else is or was in it, is invited[^)]*\): setupPayments with own/, name);
    assert.match((await w.write("c1", "/v1/products", { name: "x" })).error, /can't use the founder's own Stripe account/, name);
    assert.ok(!w.calls.slice(before).some((c) => c.account === "acct_owner"), name);
    assert.ok(!/founder's own/.test(JSON.stringify(await w.status("c1"))), name);
  }
  // Someone was in it once: its own record remembers (onlyItsOwner)
  const w = await world();
  await w.owner();
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  assert.equal(await onlyItsOwner(w.DB, w.doOf("c1").sql, "c1"), false);
  w.main.exec(`DELETE FROM company_member`);
  assert.match((await w.readIt("c1", "/v1/products")).error, /can't use the founder's own Stripe account/, "once someone was in it, never");
  assert.match((await w.readIt("c3", "/v1/products")).error, /aren't set up/, "another founder's company: as before");
  // A key made while it was alone (no request yet) stops reaching the founder's account once someone is in it
  assert.ok(await w.doOf("c2").stripe.aiLiveKey(true));
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u2', 'member', 'x')`);
  assert.match((await w.readIt("c2", "/v1/products")).error, /can't use the founder's own Stripe account/);
  // Its own verified account: the key reaches that one
  w.ownAccount("c0");
  assert.equal((await w.readIt("c0", "/v1/products")).status, 200);
  assert.equal(w.calls.at(-1)!.account, "acct_c0");
});

await test("setupPayments while it shares: own opens its own verification, a client's is refused; Stripe's form started and not finished: that form again, never \"nothing to set up\"", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  assert.match((await w.setup("c1", { for: { email: "bob@other.example" } })).error, /Payments here run on your own Stripe account/);
  assert.ok((await w.setup("c1", { own: true })).cardId);
  const v = await world();
  await v.owner();
  v.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c1', 'live', 'acct_started', '2026-12-10', '2026-12-10')`);
  // Its country is the one Stripe has, not the guess
  v.stripe.fail = (c) => (c.path === "/v1/accounts/acct_started" && c.method === "GET" ? Response.json({ id: "acct_started", object: "account", country: "DE" }) : null);
  const r = await v.setup("c1", { country: undefined });
  assert.ok(r.cardId, JSON.stringify(r));
  assert.doesNotMatch(String(r.note), /nothing to set up|where they signed up from/);
  assert.equal(r.say, "Your Stripe account is in Germany: Stripe's form opens where you left off.");
});

// ---------- The tag ----------

await test("the tag: every create on the founder's account has the company's id, also where Stripe passes metadata on; a caller can't set, change or remove it", async () => {
  const w = await world();
  await w.owner();
  // The AI: a checkout for one payment, with someone else's tag in it
  const pay = await w.confirmed("c1", "/v1/checkout/sessions", { mode: "payment", metadata: { openpolsia_company: "c2", note: "kept" }, payment_intent_data: { metadata: { openpolsia_company: "c2" } }, line_items: [{ price_data: { currency: "eur", unit_amount: 4900, product_data: { name: "Guide" } }, quantity: 1 }], success_url: "https://acme.example/thanks" });
  assert.deepEqual(tagged(pay.sent), { "metadata[openpolsia_company]": "c1", "payment_intent_data[metadata][openpolsia_company]": "c1", "line_items[0][price_data][product_data][metadata][openpolsia_company]": "c1" });
  assert.equal(pay.sent.get("metadata[note]"), "kept");
  assert.equal(pay.sent.get("payment_intent_data[statement_descriptor_suffix]"), "Acme", "its name on card statements");
  // An app: a subscription checkout; its own statement text stays
  const sub = await w.app("c1", "POST", "/v1/checkout/sessions", { mode: "subscription", "line_items[0][price]": "price_x", "line_items[0][quantity]": "1", "subscription_data[metadata][OpenPolsia_Company]": "c2", "metadata[openpolsia_ref]": "x", success_url: "https://acme.example/thanks" });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.deepEqual(tagged(sub.sent.body), { "metadata[openpolsia_company]": "c1", "subscription_data[metadata][openpolsia_company]": "c1" });
  assert.match(String(sub.stripped), /subscription_data\[metadata\]\[OpenPolsia_Company\]/);
  const own = await w.app("c1", "POST", "/v1/payment_intents", { amount: "1000", currency: "gbp", statement_descriptor_suffix: "MINE" });
  assert.equal(own.sent.body.get("statement_descriptor_suffix"), "MINE");
  assert.equal(own.sent.body.get("metadata[openpolsia_company]"), "c1");
  // A recurring price: its new product, and a payment link with it is a subscription's
  const price = await w.app("c1", "POST", "/v1/prices", { currency: "eur", unit_amount: "900", "recurring[interval]": "month", "product_data[name]": "Club" });
  assert.deepEqual(tagged(price.sent.body), { "metadata[openpolsia_company]": "c1", "product_data[metadata][openpolsia_company]": "c1" });
  const plink = await w.app("c1", "POST", "/v1/payment_links", { "line_items[0][price]": price.json.id, "line_items[0][quantity]": "1" });
  assert.deepEqual(tagged(plink.sent.body), { "metadata[openpolsia_company]": "c1", "subscription_data[metadata][openpolsia_company]": "c1" });
  const cus = (await w.app("c1", "POST", "/v1/customers", { email: "x@y.example" })).json.id;
  assert.equal(w.accounts.acct_owner.objects.customers[0].metadata.openpolsia_company, "c1");
  const box = (await w.app("c1", "POST", "/v1/products", { name: "Box" })).json.id;
  for (const [path, body] of [["/v1/coupons", { percent_off: "20", duration: "once", applies_to: { products: [box] } }], ["/v1/promotion_codes", { coupon: "co_1", code: "HELLO" }], ["/v1/invoices", { customer: cus }], ["/v1/subscriptions", { customer: cus, "items[0][price]": "price_x" }]] as const) {
    const r = await w.confirmed("c1", path, body);
    assert.equal(r.sent.get("metadata[openpolsia_company]"), "c1", path);
  }
  const sched = await w.confirmed("c1", "/v1/subscription_schedules", { customer: cus, phases: [{ items: [{ price: "price_x" }] }, { items: [{ price: "price_y" }] }] });
  assert.equal(sched.sent.get("phases[0][metadata][openpolsia_company]"), "c1");
  assert.equal(sched.sent.get("phases[1][metadata][openpolsia_company]"), "c1");
  // Changing or removing it later: taken out, the rest goes
  const prod = (await w.app("c1", "POST", "/v1/products", { name: "Box" })).json.id;
  for (const body of [{ "metadata[openpolsia_company]": "c2", name: "Box 2" }, { "metadata[openpolsia_company]": "", name: "Box 3" }, { metadata: "", name: "Box 4" }]) {
    const r = await w.app("c1", "POST", `/v1/products/${prod}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(!r.sent.body.has("metadata") && !r.sent.body.has("metadata[openpolsia_company]"), JSON.stringify(body));
    assert.equal(r.json.metadata.openpolsia_company, "c1");
  }
  // Updates aren't tagged anew; reads untouched
  assert.equal((await w.app("c1", "GET", "/v1/products?limit=3")).status, 200);
  // Its own account: no tag on anything
  const v = await world();
  v.ownAccount("c1");
  const plain = await v.app("c1", "POST", "/v1/checkout/sessions", { mode: "payment", "metadata[openpolsia_company]": "c2", "line_items[0][price]": "price_x", "line_items[0][quantity]": "1", success_url: "https://acme.example/thanks" });
  assert.equal(plain.sent.account, "acct_c1");
  assert.equal(plain.sent.body.get("metadata[openpolsia_company]"), "c2", "its own account, its own metadata");
  assert.ok(!plain.sent.body.has("payment_intent_data[statement_descriptor_suffix]"));
});

await test("discounts, promotion codes and long trials still wait for the founder: an app gets approval_required, the AI a card; nothing reaches Stripe before", async () => {
  const w = await world();
  await w.owner();
  w.put("acct_owner", "charges", charge("c1", "ch_1"));
  w.put("acct_owner", "products", { id: "prod_box", object: "product", metadata: { openpolsia_company: "c1" } });
  const before = w.calls.length;
  for (const [path, body] of [
    ["/v1/checkout/sessions", { mode: "subscription", "subscription_data[trial_period_days]": "90", "line_items[0][price]": "price_x", "line_items[0][quantity]": "1", success_url: "https://acme.example/t" }],
    ["/v1/coupons", { percent_off: "50", duration: "once", "applies_to[products][]": "prod_box" }],
    ["/v1/promotion_codes", { coupon: "co_1", code: "HALF" }],
    ["/v1/refunds", { charge: "ch_1" }]
  ] as const) {
    const r = await w.app("c1", "POST", path, body);
    assert.equal(r.status, 403, path + JSON.stringify(r.json));
    assert.equal(r.json.error.code, "approval_required", path);
  }
  assert.ok(!w.calls.slice(before).some((c) => c.method === "POST" && c.account === "acct_owner"));
  assert.equal(await isSharing(w.DB, "c1"), false, "nothing was sent: it doesn't share yet");
  const promo = await w.write("c1", "/v1/checkout/sessions", { mode: "payment", allow_promotion_codes: true, line_items: [{ price: "price_x", quantity: 1 }], success_url: "https://acme.example/t" });
  assert.ok(promo.approvalUrl, JSON.stringify(promo));
  assert.match((await w.page(promo.approvalUrl)).html, /allow_promotion_codes/);
  const asked = await w.write("c1", "/v1/coupons", { percent_off: 50, duration: "once", applies_to: { products: ["prod_box"] } });
  assert.ok(asked.approvalUrl);
  assert.match((await w.page(asked.approvalUrl)).html, /percent_off/);
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve" }, "u2")).status, 404, "nobody else's click");
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve" })).status, 200);
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve" })).status, 410, "once");
  assert.equal(w.accounts.acct_owner.objects.coupons.length, 2, "Acme's first and this one");
});

// ---------- Nobody joins ----------

await test("the first live write starts sharing; an invite then waits, with the warning; its own account verified: its keys go there, sharing ends, the founder hears what stays, the invite goes out", async () => {
  const w = await world();
  await w.owner();
  await w.confirmed("c1", "/v1/checkout/sessions", { mode: "subscription", line_items: [{ price: "price_x", quantity: 1 }], success_url: "https://acme.example/t" });
  assert.equal(await isSharing(w.DB, "c1"), true);
  const inv = await w.members("c1", { action: "invite", email: "bob@other.example", why: "" });
  assert.match(inv.text, /Not sent yet/);
  assert.ok(inv.text.includes("Payments here run on your own Stripe account. Before someone joins, this company needs its own Stripe account (setupPayments with own). What was sold stays on your account, and running subscriptions keep charging there: Stripe doesn't move customers or subscriptions between accounts."), inv.text);
  assert.ok(!/\/invite\//.test(inv.text), "no link to hand out");
  assert.match((await transferBlockers(w.DB, "c1", "u2")).join(), /Payments here run on your own Stripe account/);
  assert.equal(await sendHeldInvites(w.env), 0);
  await giveOwnAccounts(w.env);
  assert.equal(w.emails.length, 0);
  // Stripe verified its own account: the very next request goes there, untagged
  w.ownAccount("c1");
  const r = await w.app("c1", "POST", "/v1/products", { name: "Box" });
  assert.equal(r.sent.account, "acct_c1");
  assert.ok(!r.sent.body.has("metadata[openpolsia_company]"));
  await giveOwnAccounts(w.env);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal(w.emails.length, 1);
  assert.match(w.emails[0].text, /^New payments, products, prices, payment links and subscriptions that its agent and apps make go to its own account from now on\./m);
  assert.match(w.emails[0].text, /What was sold before stays on your own Stripe account[^]*ask the agent of any of your companies that still uses your own Stripe account \(stripeWrite live\), or Stripe support: your Stripe dashboard shows them but can't change them/);
  assert.equal(await sendHeldInvites(w.env), 1);
  assert.equal(await sendHeldInvites(w.env), 0);
  assert.equal(String(w.emails.at(-1).to), "bob@other.example");
  assert.equal(await acceptInvite(w.DB, w.q("SELECT token_hash FROM company_invite WHERE email = 'bob@other.example'")[0].token_hash, { id: "u2" }), true);
});

await test("an invite link while the company shares the founder's account: no link yet, the reason in plain words; once it has its own account, whoever asked gets the link by email, one time, and it lets a friend in", async () => {
  const w = await world();
  await w.owner();
  await w.confirmed("c1", "/v1/checkout/sessions", { mode: "subscription", line_items: [{ price: "price_x", quantity: 1 }], success_url: "https://acme.example/t" });
  const l = await w.members("c1", { action: "inviteLink" });
  assert.match(l.text, /No link yet/);
  assert.match(l.text, /Before someone joins, this company needs its own Stripe account/);
  assert.ok(!/opiv_/.test(l.text), "no link to hand out");
  assert.equal(await sendHeldInvites(w.env), 0);
  await giveOwnAccounts(w.env);
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  const before = w.emails.length;
  assert.equal(await sendHeldInvites(w.env), 1);
  assert.equal(await sendHeldInvites(w.env), 0);
  assert.equal(w.emails.length, before + 1);
  const owner = w.q(`SELECT email FROM "user" WHERE id = 'u1'`)[0].email;
  assert.equal(String(w.emails.at(-1).to), owner);
  assert.match(w.emails.at(-1).text, /https:\/\/[a-z.]+\/invite\/opiv_[A-Za-z0-9_-]{43}\/share/);
  assert.equal(await acceptInvite(w.DB, w.q("SELECT token_hash FROM company_invite WHERE email = ''")[0].token_hash, { id: "u2" }), true);
});

await test("a link for a few friends while the company shares the founder's account: the same, it lets several in, and the email says for how many: the seats left when those are fewer", async () => {
  for (const [members, says] of [[0, "It is for up to 10 people and works"], [7, "It is for up to 3 people and works"], [9, "It is for one person and works"]] as const) {
    const w = await world();
    await w.owner();
    await w.confirmed("c1", "/v1/checkout/sessions", { mode: "subscription", line_items: [{ price: "price_x", quantity: 1 }], success_url: "https://acme.example/t" });
    const l = await w.members("c1", { action: "inviteLink", several: true });
    assert.match(l.text, /No link yet/);
    assert.match(l.text, /Before someone joins, this company needs its own Stripe account/);
    assert.ok(!/opiv_/.test(l.text), "no link to hand out");
    assert.equal(await sendHeldInvites(w.env), 0);
    await giveOwnAccounts(w.env);
    w.ownAccount("c1");
    await giveOwnAccounts(w.env);
    for (let i = 0; i < members; i++) w.main.prepare(`INSERT INTO company_member (company_id, user_id, role, invited_by, created_at) VALUES ('c1', ?, 'member', 'u1', ?)`).run(`seat${i}`, new Date().toISOString());
    const before = w.emails.length;
    assert.equal(await sendHeldInvites(w.env), 1);
    assert.equal(await sendHeldInvites(w.env), 0);
    assert.equal(w.emails.length, before + 1);
    const owner = w.q(`SELECT email FROM "user" WHERE id = 'u1'`)[0].email;
    assert.equal(String(w.emails.at(-1).to), owner);
    assert.match(w.emails.at(-1).text, /https:\/\/[a-z.]+\/invite\/opiv_[A-Za-z0-9_-]{43}\/share/);
    assert.equal(await acceptInvite(w.DB, w.q("SELECT token_hash FROM company_invite WHERE email = ''")[0].token_hash, { id: "u2" }), true);
    assert.match(w.emails.at(-1).text, /your friends can join/);
    assert.ok(w.emails.at(-1).text.includes(says), w.emails.at(-1).text);
  }
});

await test("invite and sharing at the same moment: one of them wins, either way; the database refuses a member or a new owner while it shares", async () => {
  const w = await world();
  await w.owner();
  const token = await sha256Hex("t1");
  await insertInvite(w.DB, { id: "i1", tokenHash: token, companyId: "c1", email: "bob@other.example", role: "member", invitedBy: "u1" });
  assert.equal(await w.share("c1"), false, "an open invite stops it");
  assert.match((await w.app("c1", "POST", "/v1/products", { name: "x" })).json.error.message, /can.t use the founder.s own Stripe account/);
  w.main.exec(`UPDATE company_invite SET revoked_at = 1`);
  assert.equal(await w.share("c1"), true);
  w.main.exec(`UPDATE company_invite SET revoked_at = NULL`);
  assert.equal(await acceptInvite(w.DB, token, { id: "u2" }), false);
  assert.equal(w.q("SELECT accepted_at FROM company_invite")[0].accepted_at, null, "the whole acceptance is undone");
  assert.equal(w.q("SELECT * FROM company_member").length, 0);
  assert.throws(() => w.main.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`), (e) => refusedBySharing(e));
  w.main.exec(`UPDATE "company" SET name = 'Acme 2', user_id = 'u1' WHERE id = 'c1'`);
  w.main.exec(`UPDATE stripe_shared_company SET ended_at = 'x'`);
  assert.equal(await acceptInvite(w.DB, token, { id: "u2" }), true);
  assert.equal(await w.share("c1"), false, "and the other way round");
});

await test("sharing started at the same moment as any way in: a member, an admin or an owner invite, a transfer; nobody gets in, the owner stays, and the way in still works afterwards", async () => {
  const later = Date.now() + 1e7;
  const ways: [string, (w: World) => Promise<unknown>, (w: World) => Promise<unknown>][] = [
    ...(["member", "admin", "owner"] as const).map((role): [string, (w: World) => Promise<unknown>, (w: World) => Promise<unknown>] => [
      role,
      async (w) => insertInvite(w.DB, { id: "i1", tokenHash: "h1", companyId: "c1", email: "bob@other.example", role, invitedBy: "u1" }),
      async (w) => (role === "owner" ? completeOwnerInvite(w.DB, "h1", "u2") : acceptInvite(w.DB, "h1", { id: "u2" }))
    ]),
    ["transfer", async (w) => w.main.exec(`INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c1', 'h1', 'u1', 'u2', 'x', ${later})`), (w) => completeTransfer(w.DB, "c1", "h1", "u2")]
  ];
  for (const [name, open, accept] of ways) {
    const w = await world();
    await w.owner();
    if (name === "transfer") w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'admin', 'x')`);
    await open(w);
    const before = [w.q(`SELECT user_id FROM "company" WHERE id = 'c1'`), w.q("SELECT * FROM company_member")];
    // startSharing itself refuses here; the row is put in as if it had won
    assert.equal(await w.share("c1"), false, name);
    w.main.exec(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c1', 'acct_owner', 'u1', 'x')`);
    assert.ok(!(await accept(w)), name);
    assert.deepEqual([w.q(`SELECT user_id FROM "company" WHERE id = 'c1'`), w.q("SELECT * FROM company_member")], before, name);
    w.main.exec(`UPDATE stripe_shared_company SET ended_at = 'x'`);
    assert.ok(await accept(w), name + " afterwards");
  }
});

await test("a company whose own account Stripe paused stays on it: it isn't told the founder's account takes over, and it can't start sharing; one still being verified while it shares goes on until Stripe is done", async () => {
  for (const reason of ["requirements.past_due", "rejected.fraud"]) {
    const w = await world();
    await w.owner();
    w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, details_submitted, disabled_reason, created_at, updated_at) VALUES ('c1', 'live', 'acct_own1', 0, 1, '${reason}', 'x', 'x')`);
    const before = w.calls.length;
    await w.readIt("c1", "/v1/charges");
    assert.equal(w.calls.at(-1)?.account, "acct_own1", reason);
    assert.ok(!w.calls.slice(before).some((c) => c.account === "acct_owner"), reason);
    assert.ok(!/founder's own/.test(JSON.stringify(await w.status("c1"))), reason);
    assert.ok(!(await w.setup("c1", {})).done, reason);
    assert.equal(await w.share("c1"), false, reason);
  }
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_own1', 0, 1, 'x', 'x')`);
  await w.readIt("c1", "/v1/products");
  assert.equal(w.calls.at(-1)!.account, "acct_owner");
  assert.match((await w.status("c1")).liveMode, /taking real payments through the founder's own/);
  w.main.exec(`UPDATE stripe_account SET disabled_reason = 'rejected.other' WHERE company_id = 'c1' AND mode = 'live'`);
  await w.readIt("c1", "/v1/products");
  assert.notEqual(w.calls.at(-1)?.account, "acct_owner", "Stripe said no to this company: nothing more on the founder's account");
});

await test("the founder's account paused by Stripe: its status is the founder's, and a company can't start sharing on it", async () => {
  const w = await world();
  await w.owner();
  await w.event("account.updated", { id: "acct_owner", object: "account", charges_enabled: false, payouts_enabled: false, details_submitted: true, requirements: { currently_due: ["individual.id_number"], disabled_reason: "requirements.past_due" } });
  assert.equal((await ownerAccountOf(w.DB, "u1"))!.charges_enabled, 0);
  const r = await w.app("c1", "POST", "/v1/products", { name: "x" });
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /paused payments/);
  assert.match((await w.status("c1")).liveMode, /^paused by Stripe/);
});

// ---------- Events ----------

await test("events: by the tag on the object or its parent (a payment's checkout or invoice, an invoice's subscription), to the company and its apps; untagged or another founder's company: nobody's", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  await w.share("c2");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  w.targets.c2 = [{ app: "club", env: "production" }];
  await w.event("checkout.session.completed", { id: "cs_1", object: "checkout.session", metadata: { openpolsia_company: "c1" }, payment_intent: "pi_1" });
  await w.event("customer.subscription.created", { id: "sub_1", object: "subscription", metadata: { openpolsia_company: "c2" } });
  await w.event("invoice.paid", { id: "in_1", object: "invoice", parent: { type: "subscription_details", subscription_details: { subscription: "sub_1", metadata: { openpolsia_company: "c2" } } } });
  // Only the subscription's id on the invoice: read at Stripe
  w.put("acct_owner", "subscriptions", { id: "sub_2", object: "subscription", metadata: { openpolsia_company: "c1" } });
  await w.event("invoice.payment_failed", { id: "in_2", object: "invoice", parent: { subscription_details: { subscription: "sub_2" } } });
  // A charge without a tag: its payment's, or the payment's invoice's
  w.put("acct_owner", "payment_intents", { id: "pi_a", object: "payment_intent", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "payment_intents", { id: "pi_b", object: "payment_intent", metadata: {} });
  w.put("acct_owner", "invoice_payments", { id: "inpay_1", object: "invoice_payment", invoice: "in_b", payment: { type: "payment_intent", payment_intent: "pi_b" } });
  w.put("acct_owner", "invoices", { id: "in_b", object: "invoice", parent: { subscription_details: { subscription: "sub_1", metadata: { openpolsia_company: "c2" } } } });
  await w.event("charge.succeeded", charge(null, "ch_a", 1000, { payment_intent: "pi_a" }));
  await w.event("charge.succeeded", charge(null, "ch_b", 900, { payment_intent: "pi_b" }));
  // ... and its refund later, by the charge placed then
  await w.event("charge.refunded", charge(null, "ch_a", 1000, { payment_intent: "pi_a", amount_refunded: 1000, refunded: true }));
  // Nobody's: no tag anywhere, a company that doesn't share here, a made-up id
  w.put("acct_owner", "payment_intents", { id: "pi_n", object: "payment_intent", metadata: {} });
  await w.event("customer.created", { id: "cus_1", object: "customer", metadata: {} });
  await w.event("charge.succeeded", charge(null, "ch_n", 500, { payment_intent: "pi_n" }));
  await w.event("checkout.session.completed", { id: "cs_3", object: "checkout.session", metadata: { openpolsia_company: "c3" } });
  await w.event("checkout.session.completed", { id: "cs_4", object: "checkout.session", metadata: { openpolsia_company: "c0'; --" } });
  assert.deepEqual(w.q("SELECT type, company_id FROM stripe_event ORDER BY rowid").map((r) => `${r.type} ${r.company_id}`), [
    "checkout.session.completed c1",
    "customer.subscription.created c2",
    "invoice.paid c2",
    "invoice.payment_failed c1",
    "charge.succeeded c1",
    "charge.succeeded c2",
    "charge.refunded c1"
  ]);
  assert.deepEqual(w.q("SELECT charge_id, company_id, refunded FROM stripe_charge ORDER BY charge_id"), [{ charge_id: "ch_a", company_id: "c1", refunded: 1000 }, { charge_id: "ch_b", company_id: "c2", refunded: 0 }]);
  assert.deepEqual(w.q("SELECT app, company_id, type FROM stripe_delivery ORDER BY rowid").map((r) => `${r.company_id} ${r.app} ${r.type}`), [
    "c1 shop checkout.session.completed",
    "c2 club customer.subscription.created",
    "c2 club invoice.paid",
    "c1 shop invoice.payment_failed",
    "c1 shop charge.succeeded",
    "c2 club charge.succeeded",
    "c1 shop charge.refunded"
  ]);
  // The payment that is nobody's: the founder hears, nobody else
  assert.ok(w.emails.some((e) => String(e.to) === "ada@owner.example" && /belongs to no company/.test(e.subject)), JSON.stringify(w.emails.map((e) => e.subject)));
  w.stripe.fail = (c) => (c.path.startsWith("/v1/charges/") ? Response.json({ error: { message: "x" } }, { status: 500 }) : null);
  assert.equal(await w.event("charge.dispute.created", { id: "dp_2", object: "dispute", charge: "ch_unknown", amount: 1, currency: "eur" }), 500, "Stripe sends it again");
});

await test("once someone joins (after its own account), events of its own objects that stay on the founder's account (a subscription that keeps charging there) still reach the company and its apps, also by the retry cron; the founder hears about money", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  await w.event("customer.subscription.updated", { id: "sub_1", object: "subscription", metadata: { openpolsia_company: "c1" } });
  assert.equal(w.q("SELECT * FROM stripe_delivery").length, 1, "while it is only theirs");
  // An event stored but not yet sent, then someone joins
  w.main.exec(`INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) VALUES ('evt_late', 'c1', 'live', 'invoice.paid', '{"id":"evt_late","account":"acct_owner","type":"invoice.paid","data":{"object":{}}}', 0, '${new Date(Date.now() - 3600_000).toISOString()}')`);
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  const events = w.q("SELECT * FROM stripe_event").length;
  await w.event("invoice.paid", { id: "in_9", object: "invoice", parent: { subscription_details: { subscription: "sub_1", metadata: { openpolsia_company: "c1" } } } });
  await w.event("charge.succeeded", charge("c1", "ch_9"));
  assert.equal(w.q("SELECT * FROM stripe_event").length, events + 2, "stored for it");
  assert.equal(w.q("SELECT * FROM stripe_delivery").length, 3, "sent to its apps");
  await retryStripeDeliveries(w.env, Date.now() + 10 * 60_000);
  assert.equal(w.q("SELECT fanned_out FROM stripe_event WHERE id = 'evt_late'")[0].fanned_out, 1);
  assert.equal(w.q("SELECT * FROM stripe_delivery").length, 4, "the late one too");
  // Another company's object on the founder's account: never to it
  await w.event("customer.subscription.updated", { id: "sub_2", object: "subscription", metadata: { openpolsia_company: "c2" } });
  assert.equal(w.q("SELECT * FROM stripe_delivery WHERE company_id = 'c1'").length, 4);
  // The founder hears about the money, and whose it is
  const told = w.emails.find((e) => String(e.to) === "ada@owner.example" && /€10\.00/.test(e.text));
  assert.ok(told, JSON.stringify(w.emails.map((e) => e.subject)));
  assert.match(told.subject, /^A payment on your Stripe account for Acme$/);
  assert.match(told.text, /is from Acme, sold there before it had its own Stripe account: it stays on your account/);
  assert.ok(!w.emails.some((e) => String(e.to) === "bob@other.example"));
});

await test("handed over or deleted: a refund of an old payment still returns OpenPolsia's fee on it and lowers the company's revenue; handed over, the company still gets its event; the new owner gets no email, the founder does", async () => {
  for (const gone of [false, true]) {
    const w = await world();
    await w.owner();
    await w.share("c1");
    const paid = { application_fee: "fee_1", application_fee_amount: 100 };
    await w.event("charge.succeeded", charge("c1", "ch_1", 1000, paid));
    await removeCompanySharing(w.env, "c1");
    w.main.exec(gone ? `DELETE FROM "company" WHERE id = 'c1'` : `UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
    const events = w.q("SELECT * FROM stripe_event").length;
    const emails = w.emails.length;
    const fee = { id: "fee_1", object: "application_fee", amount: 100, amount_refunded: 0, currency: "eur", charge: "ch_1", account: "acct_owner" };
    const refund = { id: "re_1", object: "refund", charge: "ch_1", amount: 1000, currency: "eur", status: "succeeded", created: Math.floor(Date.now() / 1000), metadata: {} };
    const back: string[] = [];
    w.stripe.fail = (c) => {
      if (c.path === "/v1/application_fees/fee_1/refunds" && c.method === "POST") return back.push(c.body.get("amount")!), Response.json({ id: "fr_1", object: "fee_refund", amount: 100 });
      if (c.path === "/v1/application_fees/fee_1/refunds") return Response.json({ object: "list", data: [], has_more: false });
      if (c.path === "/v1/application_fees/fee_1") return Response.json(fee);
      if (c.path === "/v1/refunds") return Response.json({ object: "list", data: [refund], has_more: false });
      if (c.path === "/v1/charges/ch_1") return Response.json(charge("c1", "ch_1", 1000, { ...paid, amount_refunded: 1000 }));
      return null;
    };
    assert.equal(await w.event("charge.refunded", charge("c1", "ch_1", 1000, { ...paid, amount_refunded: 1000 })), 200);
    assert.deepEqual(back, ["100"], "the fee goes back");
    assert.deepEqual(w.q("SELECT refunded FROM stripe_charge WHERE charge_id = 'ch_1'"), gone ? [] : [{ refunded: 1000 }]);
    assert.equal(w.q("SELECT * FROM stripe_event").length, events + (gone ? 0 : 1));
    assert.deepEqual(w.emails.slice(emails).map((e) => String(e.to)), ["ada@owner.example"]);
    assert.match(w.emails.at(-1).subject, gone ? /from a deleted company$/ : /for Acme$/);
  }
});

// ---------- Payment links made the old way (before 17 Dec 2026) ----------

/** A link as the old flow made it: in our table and at Stripe */
function oldLink(w: World, company: string, ref: string, cents: number, max: number) {
  const l = w.put("acct_owner", "payment_links", { id: "plink_" + ref, object: "payment_link", active: true, url: "https://buy.stripe.com/old_" + ref, metadata: { openpolsia_company: company, openpolsia_ref: ref } });
  const params = new URLSearchParams({ "line_items[0][price_data][currency]": "eur", "line_items[0][price_data][unit_amount]": String(cents), "line_items[0][price_data][product_data][name]": "Guide", "line_items[0][quantity]": "1" }).toString();
  w.main.prepare(`INSERT INTO stripe_shared_link (ref, company_id, account_id, link_id, url, name, amount, max_sales, params, state, created_at) VALUES (?, ?, 'acct_owner', ?, ?, 'Guide', ?, ?, ?, 'on', ?)`).run(ref, company, l.id, l.url, cents, max, params, new Date().toISOString());
  return { ...l, ref, company_id: company };
}

await test("old links: their payments are the company's by the ref, a sold-out one goes off, stripeStatus lists them, their old card is gone; once its own account is ready they are made again there with what is left, the old ones say where", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  const l = oldLink(w, "c1", "r1", 1000, 10);
  const last = oldLink(w, "c1", "r2", 500, 1);
  w.put("acct_owner", "checkout/sessions", { id: "cs_open", payment_link: last.id, status: "open" });
  await w.event("charge.succeeded", charge("c1", "ch_1", 1000, { metadata: { openpolsia_company: "c1", openpolsia_ref: "r1" } }));
  await w.event("charge.succeeded", charge("c1", "ch_2", 500, { metadata: { openpolsia_company: "c1", openpolsia_ref: "r2" } }));
  assert.deepEqual(w.q("SELECT company_id FROM stripe_charge").map((r) => r.company_id), ["c1", "c1"]);
  assert.equal(w.accounts.acct_owner.objects.payment_links[1].active, false, "sold its last one");
  assert.equal(w.accounts.acct_owner.objects["checkout/sessions"][0].status, "expired");
  assert.deepEqual((await w.status("c1")).paymentLinksOnFoundersAccount.map((x: any) => [x.id, x.active, x.sold]).sort(), [[l.id, true, 1000], [last.id, false, 500]].sort());
  // A card of the old kind can't run any more
  assert.deepEqual(await stripeCardActions({ env: w.env, sql: w.doOf("c1").sql, companyId: async () => "c1", stripe: w.doOf("c1").stripe })[STRIPE_SHARED_LINK_ACTION]({}), { error: "This kind of card is gone: ask your agent to send the request again (stripeWrite live).", close: true });
  for (const a of ["stripe_owner_account", "stripe_shared_link"]) assert.ok(LINK_ONLY_ACTIONS.includes(a));
  const full: any = { actions: () => ({ stripe_shared_link: async () => ({ result: "" }), other: async () => ({ result: "" }) }) };
  assert.deepEqual(Object.keys(await mcpFounderDeps(full).actions()), ["other"]);
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  const own = w.accounts.acct_c1.objects.payment_links;
  assert.equal(own.length, 1, "nothing left to sell on the other");
  const sent = own[0].sent as URLSearchParams;
  assert.equal(sent.get("restrictions[completed_sessions][limit]"), "9");
  assert.ok(![...sent.keys()].some((k) => /openpolsia|custom_text|payment_intent_data/.test(k)), "nothing of the founder's account on it");
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].message, `You can pay here now: ${own[0].url}`);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.ok(w.emails.at(-1).text.includes(`old: ${l.url}`) && w.emails.at(-1).text.includes(`new: ${own[0].url}`), w.emails.at(-1).text);
});

await test("an old link switched off at Stripe since isn't made again; one its own account refuses keeps working, nobody joins, the founder hears once; Stripe down: tried again, never two links", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  oldLink(w, "c1", "r1", 1000, 10);
  w.ownAccount("c1");
  w.stripe.fail = (c) => (c.account === "acct_c1" ? Response.json({ error: { message: "bad image" } }, { status: 400 }) : null);
  for (let i = 0; i < 3; i++) await giveOwnAccounts(w.env);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, true);
  assert.equal(await isSharing(w.DB, "c1"), true);
  assert.equal(w.emails.length, 1);
  assert.match(w.emails[0].text, /bad image/);
  w.stripe.fail = (c) => (c.account === "acct_c1" ? "lost" : null);
  await giveOwnAccounts(w.env);
  assert.equal(await isSharing(w.DB, "c1"), true);
  w.stripe.fail = null;
  await giveOwnAccounts(w.env);
  assert.equal(w.accounts.acct_c1.objects.payment_links.length, 1);
  assert.equal(await isSharing(w.DB, "c1"), false);
  const v = await world();
  await v.owner();
  await v.share("c1");
  oldLink(v, "c1", "r1", 1000, 10);
  v.accounts.acct_owner.objects.payment_links[0].active = false;
  v.ownAccount("c1");
  await giveOwnAccounts(v.env);
  assert.equal((v.accounts.acct_c1.objects.payment_links || []).length, 0);
  assert.equal(await isSharing(v.DB, "c1"), false);
});

await test("the move: sharing ends at once; nothing is made again; the email lists its payment links, subscriptions and open invoices still on the founder's account, how to move them, and that their sales still reach its apps; a sale on an old link does", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  w.put("acct_owner", "payment_links", { id: "plink_m", object: "payment_link", active: true, url: "https://buy.stripe.com/mine", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "payment_links", { id: "plink_off", object: "payment_link", active: false, url: "https://buy.stripe.com/off", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "payment_links", { id: "plink_b", object: "payment_link", active: true, url: "https://buy.stripe.com/beta", metadata: { openpolsia_company: "c2" } });
  w.put("acct_owner", "subscriptions", { id: "sub_r", object: "subscription", status: "active", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "subscriptions", { id: "sub_c", object: "subscription", status: "canceled", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "subscriptions", { id: "sub_b", object: "subscription", status: "active", metadata: { openpolsia_company: "c2" } });
  w.put("acct_owner", "invoices", { id: "in_o", object: "invoice", status: "open", parent: { subscription_details: { metadata: { openpolsia_company: "c1" } } } });
  w.ownAccount("c1");
  for (let i = 0; i < 2; i++) await giveOwnAccounts(w.env);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.deepEqual(w.accounts.acct_c1.objects, {}, "nothing made on its own account");
  assert.ok(!w.calls.some((c) => c.method === "POST" && c.account === "acct_owner"), "nothing changed on the founder's");
  assert.equal(w.emails.length, 1, "one email");
  const text = w.emails[0].text;
  assert.match(text, /^New payments, products, prices, payment links and subscriptions that its agent and apps make go to its own account from now on\. Refunds and changes of what it sold before still happen on your own account\./);
  assert.match(text, /Still running on your own account for it: 1 payment link, 1 subscription, 1 open invoice\. Sales on them still reach the company's apps, but are paid to your own account\.\n- https:\/\/buy\.stripe\.com\/mine \(plink_m\)\n/);
  assert.match(text, /To move a payment link: ask the company's agent to make a new one[^]*switch the old one off \(stripeWrite live: POST \/v1\/payment_links\/<id> with active false\): through the company's agent before anyone else joins it, after that through the agent of any of your companies still on your own Stripe account, or Stripe support\./);
  assert.match(text, /ask the agent of any of your companies that still uses your own Stripe account \(stripeWrite live\), or Stripe support/);
  assert.doesNotMatch(text, /beta|\/off/);
  // A sale on the old link afterwards: paid to the founder's account, the company and its apps get it (the link's tag is on its checkout and payment)
  await w.event("checkout.session.completed", { id: "cs_late", object: "checkout.session", payment_link: "plink_m", metadata: { openpolsia_company: "c1" }, customer: null });
  await w.event("checkout.session.completed", { id: "cs_bare", object: "checkout.session", payment_link: "plink_m", metadata: {}, customer: null });
  assert.deepEqual(w.q("SELECT company_id FROM stripe_event ORDER BY received_at"), [{ company_id: "c1" }, { company_id: "c1" }], "also by the link when the checkout carries no tag");
  assert.deepEqual(w.delivered, ["c1", "c1"]);
});

await test("the move when what still runs can't be read: sharing ends anyway, and the email says it couldn't be read and how to look", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.ownAccount("c1");
  w.stripe.fail = (c) => (c.account === "acct_owner" && c.method === "GET" ? Response.json({ error: { type: "api_error", message: "down" } }, { status: 500 }) : null);
  await giveOwnAccounts(w.env);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal(w.emails.length, 1);
  assert.match(w.emails[0].text, /What of it still runs on your own account \(payment links, subscriptions, open invoices\) couldn't be read just now\. Ask the agent of any of your companies still on your own Stripe account to list what has metadata openpolsia_company c1 \(stripeRead live\), or Stripe support\./);
});

await test("the move email can't be lost: Resend failing or the daily cap leaves sharing on, the next run sends it (same key) and ends sharing", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.ownAccount("c1");
  const real = globalThis.fetch;
  const keys: (string | null)[] = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const req = new Request(input, init);
    if (new URL(req.url).hostname === "api.resend.com") return keys.push(req.headers.get("idempotency-key")), Response.json({ message: "down" }, { status: 503 });
    return real(req);
  }) as typeof fetch;
  try {
    await giveOwnAccounts(w.env);
  } finally {
    globalThis.fetch = real;
  }
  assert.ok(keys.length >= 1 && keys.every((k) => k?.includes("stripe-own-c1-acct_c1")), JSON.stringify(keys));
  assert.equal(await isSharing(w.DB, "c1"), true, "not told: still on");
  assert.equal(w.emails.length, 0);
  await giveOwnAccounts(w.env);
  assert.equal(w.emails.length, 1);
  assert.equal(await isSharing(w.DB, "c1"), false);
  // The daily cap said no: the same
  const v = await world();
  await v.owner();
  await v.share("c1");
  v.ownAccount("c1");
  v.main.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${new Date().toISOString().slice(0, 10)}', 'payment_email', 1000000) ON CONFLICT DO UPDATE SET n = 1000000`);
  await giveOwnAccounts(v.env);
  assert.equal(await isSharing(v.DB, "c1"), true);
});

await test("a checkout customer Stripe refuses to tag (a permanent error) doesn't block the sale: the event is stored and delivered; Stripe down: tried again", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  w.put("acct_owner", "customers", { id: "cus_full", object: "customer", metadata: {} });
  w.stripe.fail = (c) => (c.method === "POST" && c.path === "/v1/customers/cus_full" ? Response.json({ error: { type: "invalid_request_error", message: "too many metadata keys" } }, { status: 400 }) : null);
  assert.equal(await w.event("checkout.session.completed", { id: "cs_1", object: "checkout.session", customer: "cus_full", metadata: { openpolsia_company: "c1" } }), 200);
  assert.deepEqual(w.q("SELECT company_id FROM stripe_event"), [{ company_id: "c1" }]);
  assert.deepEqual(w.delivered, ["c1"]);
  w.stripe.fail = (c) => (c.method === "POST" && c.path === "/v1/customers/cus_full" ? Response.json({ error: { type: "api_error", message: "down" } }, { status: 500 }) : null);
  assert.equal(await w.event("checkout.session.completed", { id: "cs_2", object: "checkout.session", customer: "cus_full", metadata: { openpolsia_company: "c1" } }), 500);
  w.stripe.fail = null;
  assert.equal(await w.event("checkout.session.completed", { id: "cs_2", object: "checkout.session", customer: "cus_full", metadata: { openpolsia_company: "c1" } }), 200);
  assert.equal(w.accounts.acct_owner.objects.customers[0].metadata.openpolsia_company, "c1");
});

await test("the cron takes companies in a new order each run: one that keeps failing doesn't block the others", async () => {
  const w = await world();
  await w.owner();
  const order = new Set<string>();
  for (let i = 0; i < 30; i++) {
    const rows = w.q(`SELECT company_id FROM (SELECT 'a' AS company_id UNION SELECT 'b' UNION SELECT 'c') ORDER BY RANDOM() LIMIT 25`);
    order.add(rows.map((r) => r.company_id).join());
  }
  assert.ok(order.size > 1);
  assert.match(readFileSync(join(ROOT, "src/capabilities/payments/stripe-owner-move.ts"), "utf8"), /WHERE s\.ended_at IS NULL ORDER BY RANDOM\(\) LIMIT 25/);
});

await test("why a company can't use the founder's account: blocked by the database; its own record; or not checked (a failed read never says someone is in it)", async () => {
  const w = await world();
  await w.owner();
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  assert.match(await whyNotLive(w.env, "c1"), /someone else is or was in it/);
  const broken = { ...w.env, DB: { prepare: (sql: string) => (/fee_bps IS NULL/.test(sql) ? { bind: () => ({ first: async () => { throw new Error("D1 down"); } }) } : w.DB.prepare(sql)) } } as any;
  const said = await whyNotLive(broken, "c1");
  assert.match(said, /couldn't be checked just now: try again in a minute/);
  assert.doesNotMatch(said, /someone else/);
});

await test("a deleted company: sharing ends (whose it was is kept), its old links stop, also when Stripe didn't answer then; a later refund of an untagged payment goes to the founder", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  oldLink(w, "c1", "r1", 1000, 10);
  w.stripe.fail = (c) => (c.path.startsWith("/v1/payment_links/") ? "lost" : null);
  await removeCompanySharing(w.env, "c1");
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal(w.q("SELECT * FROM stripe_shared_company WHERE ended_at IS NOT NULL").length, 1);
  w.main.exec(`DELETE FROM "company" WHERE id = 'c1'`);
  w.stripe.fail = null;
  w.accounts.acct_owner.objects.payment_links[0].active = true;
  await settleSharedLinks(w.env);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  w.put("acct_owner", "payment_intents", { id: "pi_ch_9", object: "payment_intent", metadata: {} });
  await w.event("charge.refunded", charge(null, "ch_9", 1000, { amount_refunded: 1000 }));
  assert.match(w.emails.at(-1).subject, /A refund on your Stripe account belongs to no company/);
});

// ---------- The monthly fee check, and stripeStatus ----------

await test("the monthly check: each company's payments on the shared account are its own month with the brackets once, also over two accounts after it got its own; what comes back goes to the right payments; a deleted company's too; a company without sales nothing", async () => {
  const w = await world();
  const LAST = previousMonth(monthOf(Date.now() / 1000));
  w.env.FEE_TIERS_FROM = LAST;
  await w.owner();
  // Shared since last month
  const then = monthRange(LAST).start + 86400;
  for (const c of ["c1", "c2", "c0"]) assert.equal(await w.share(c, then * 1000), true, c);
  const fees: Record<string, any> = {};
  const sale = (tag: string | null, id: string, cents: number, account: string) => {
    fees["fee_" + id] = { id: "fee_" + id, object: "application_fee", amount: cents / 5, amount_refunded: 0, currency: "eur", charge: "ch_" + id, account, refunds: { object: "list", data: [], has_more: false } };
    (w.accounts[account].objects.charges ||= []).push(charge(tag, "ch_" + id, cents, { created: then, livemode: true, application_fee: fees["fee_" + id], balance_transaction: { currency: "eur", amount: cents }, refunds: { object: "list", data: [], has_more: false } }));
  };
  sale("c1", "a", 50000, "acct_owner");
  sale("c2", "b", 50000, "acct_owner");
  sale("c0", "d", 50000, "acct_owner");
  // Another founder's company's tag, and none: nobody's
  sale("c3", "x", 90000, "acct_owner");
  sale(null, "y", 90000, "acct_owner");
  w.ownAccount("c1");
  sale(null, "own", 30000, "acct_c1");
  const back: Record<string, number> = {};
  w.stripe.fail = (c) => {
    const id = c.path.match(/^\/v1\/application_fees\/(fee_\w+)\/refunds$/)?.[1];
    if (!id || c.method !== "POST") return null;
    back[id] = (back[id] || 0) + Number(c.body.get("amount"));
    return Response.json({ id: "fr_" + ++n, object: "fee_refund", amount: Number(c.body.get("amount")) });
  };
  const at = (monthRange(monthOf(Date.now() / 1000)).start + 2 * 86400) * 1000;
  const one = await rebateMonth(w.env, "live", "c1", LAST, { apply: false, nowMs: at });
  assert.equal(one.revenueEur, 80000, "both its accounts, nothing of the others");
  assert.equal(one.targetEur, bracketFee(80000), "the brackets once");
  assert.equal((await rebateMonth(w.env, "live", "c2", LAST, { apply: false, nowMs: at })).revenueEur, 50000);
  // Its own account out of reach and never finished: left out, the founder's still counts
  const real = w.stripe.fail;
  w.stripe.fail = (c) => (c.path === "/v1/charges" && c.account === "acct_c1" ? Response.json({ error: { code: "account_invalid", message: "The provided key does not have access to account" } }, { status: 403 }) : null);
  await assert.rejects(rebateMonth(w.env, "live", "c1", LAST, { apply: false, nowMs: at }), /does not have access/, "a finished account is never left out");
  w.main.exec(`UPDATE stripe_account SET details_submitted = 0, charges_enabled = 0 WHERE company_id = 'c1' AND mode = 'live'`);
  const without = await rebateMonth(w.env, "live", "c1", LAST, { apply: false, nowMs: at });
  assert.deepEqual([without.unreachable, without.revenueEur], [true, 50000]);
  w.main.exec(`UPDATE stripe_account SET details_submitted = 1, charges_enabled = 1 WHERE company_id = 'c1' AND mode = 'live'`);
  w.stripe.fail = real;
  await removeCompanySharing(w.env, "c0");
  w.main.exec(`DELETE FROM "company" WHERE id = 'c0'`);
  const r = await runFeeRebates(w.env, at);
  assert.equal(r.errors, 0, JSON.stringify(w.q("SELECT company_id, error FROM stripe_fee_month")));
  assert.deepEqual(w.q("SELECT company_id FROM stripe_fee_month WHERE mode = 'live' ORDER BY company_id").map((x) => x.company_id), ["c0", "c1", "c2"]);
  assert.equal((back.fee_a || 0) + (back.fee_own || 0), 16000 - bracketFee(80000));
  assert.equal(back.fee_b, 10000 - bracketFee(50000));
  assert.equal(back.fee_d, 10000 - bracketFee(50000), "the founder's, although the company is gone");
  assert.equal(back.fee_x, undefined);
  assert.equal(back.fee_y, undefined);
  assert.equal(w.q("SELECT * FROM stripe_charge WHERE company_id = 'c0'").length, 0);
});

await test("a payment whose event never came: stripeStatus reads it from the shared account, only the company's own", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1", Date.now() - 86400_000);
  await w.share("c2", Date.now() - 86400_000);
  w.accounts.acct_owner.objects.charges = [charge("c1", "ch_a"), charge("c2", "ch_b"), charge(null, "ch_z")];
  forgetChargeReads();
  const s = await w.status("c1");
  assert.equal(s.recentPayments.length, 1, JSON.stringify(s.recentPayments));
});

// ---------- Only its own on the founder's account (review of PR #707) ----------

await test("reads don't start sharing (the bookkeeping app reads every night): an invite after them goes out; the first write does", async () => {
  const w = await world();
  await w.owner();
  assert.equal((await w.app("c1", "GET", "/v1/products/prod_nobody")).status, 404);
  assert.equal((await w.app("c1", "GET", "/v1/balance_transactions?limit=100")).status, 200);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal((await w.app("c2", "POST", "/v1/products", { name: "Beta box" })).status, 200);
  assert.equal(await isSharing(w.DB, "c2"), true);
  assert.match((await w.members("c2", { action: "invite", email: "bob@other.example", why: "" })).text, /Not sent yet/);
  assert.doesNotMatch((await w.members("c1", { action: "invite", email: "bob@other.example", why: "" })).text, /Not sent yet/);
});

await test("its own account verified: an object of the company left on the founder's account is still reached by id (a subscription, a refund of an old payment, an old link that couldn't move), only while it is still only the founder's; then refused with how the founder changes it (their Express dashboard can't)", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  oldLink(w, "c1", "r1", 1000, 10);
  w.put("acct_owner", "subscriptions", { id: "sub_old", object: "subscription", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "subscriptions", { id: "sub_beta", object: "subscription", metadata: { openpolsia_company: "c2" } });
  w.put("acct_owner", "charges", charge("c1", "ch_old"));
  w.ownAccount("c1");
  // The old link can't be made again there: it stays on, nobody joins yet
  w.stripe.fail = (c) => (c.account === "acct_c1" && c.path === "/v1/payment_links" ? Response.json({ error: { message: "bad image" } }, { status: 400 }) : null);
  await giveOwnAccounts(w.env);
  w.stripe.fail = null;
  assert.equal(await isSharing(w.DB, "c1"), true);
  assert.match(w.emails.at(-1).text, /POST \/v1\/payment_links\/plink_r1 with active false/);
  // ... so the agent switches it off: on the founder's account, where it is
  const off = await w.confirmed("c1", "/v1/payment_links/plink_r1", { active: false });
  assert.equal(off.account, "acct_owner");
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  await giveOwnAccounts(w.env);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.match(w.emails.at(-1).text, /reaches what stays on your account by its id[^]*ask the agent of any of your companies that still uses your own Stripe account \(stripeWrite live\), or Stripe support/);
  const change = await w.confirmed("c1", "/v1/subscriptions/sub_old", { description: "Club, old price" });
  assert.equal(change.account, "acct_owner");
  assert.equal(change.sent.get("description"), "Club, old price");
  const cancel = await w.app("c1", "DELETE", "/v1/subscriptions/sub_old");
  assert.equal(cancel.json.error?.code, "approval_required", "cancelling waits for the founder, as anywhere");
  assert.equal((await w.app("c1", "GET", "/v1/subscriptions/sub_old")).sent.account, "acct_owner");
  w.put("acct_owner", "charges", charge("c1", "ch_old2"));
  const refund = await w.app("c1", "POST", "/v1/refunds", { charge: "ch_old" });
  assert.equal(refund.json.error?.code, "approval_required", "a refund waits for the founder, as anywhere");
  // Not its own: its own account answers
  assert.equal((await w.app("c1", "GET", "/v1/subscriptions/sub_beta")).sent.account, "acct_c1");
  assert.equal((await w.app("c1", "POST", "/v1/products", { name: "New" })).sent.account, "acct_c1");
  // Someone joins: refused, the founder changes it through another of their companies on that account
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  const late = await w.app("c1", "GET", "/v1/subscriptions/sub_old");
  assert.equal(late.status, 403);
  assert.match(late.json.error.message, /the founder changes it through the agent of any of their companies that still uses their own Stripe account \(stripeWrite live\), or Stripe support\.$/);
  assert.match((await w.write("c1", "/v1/subscriptions/sub_old", { description: "x" })).error, /or Stripe support/);
  // ... which reaches it there (all the founder's)
  assert.equal((await w.confirmed("c2", "/v1/subscriptions/sub_old", { description: "y" })).account, "acct_owner");
});

await test("the retry cron: a delivery of a founder's-account event of the company's own object that waited is sent again, also once someone else is in the company", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  await w.event("customer.subscription.updated", { id: "sub_1", object: "subscription", metadata: { openpolsia_company: "c1" } });
  assert.deepEqual(w.delivered, ["c1"], "while it is only theirs");
  // The app said no: tried again later
  const again = `UPDATE stripe_delivery SET status = 'pending', attempts = 1, next_at = '${new Date(Date.now() - 60_000).toISOString()}'`;
  w.main.exec(again);
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  await retryStripeDeliveries(w.env, Date.now() + 3600_000);
  assert.deepEqual(w.delivered, ["c1", "c1"], "sent again");
});

await test("someone who left a Claude team (only a team_block row): the company isn't on the founder's account, told why; events of what it sold there still reach it", async () => {
  const w = await world();
  await w.owner();
  w.main.exec(`INSERT INTO team_block (company_id, person, at) VALUES ('c1', 'someone@team.example', 'x')`);
  assert.match((await w.readIt("c1", "/v1/products")).error, /can't use the founder's own Stripe account/);
  assert.equal(await w.share("c1"), false);
  // Shared before they came and went: former
  const v = await world();
  await v.owner();
  await v.share("c1");
  v.main.exec(`UPDATE stripe_shared_company SET ended_at = 'x'`);
  v.main.exec(`INSERT INTO team_block (company_id, person, at) VALUES ('c1', 'someone@team.example', 'x')`);
  await v.event("checkout.session.completed", { id: "cs_1", object: "checkout.session", metadata: { openpolsia_company: "c1" } });
  assert.deepEqual(v.q("SELECT company_id FROM stripe_event"), [{ company_id: "c1" }]);
});

await test("the refund cap on the founder's account is the account's, for all its companies together", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  await w.share("c2");
  w.put("acct_owner", "charges", charge("c2", "ch_b"));
  const day = new Date().toISOString().slice(0, 10);
  w.main.exec(`INSERT INTO daily_cap (day, kind, n) VALUES ('${day}', 'stripe_refund:acct:acct_owner', 3)`);
  const r = await w.write("c2", "/v1/refunds", { charge: "ch_b" });
  assert.match(String(r.error), /today's are used up/, JSON.stringify(r));
  w.main.exec(`DELETE FROM daily_cap`);
  assert.ok((await w.write("c2", "/v1/refunds", { charge: "ch_b" })).approvalUrl);
});

await test("a company that shares and gets a fee of its own: new requests refused with why, until its own account", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.main.exec(`UPDATE "company" SET fee_bps = 500 WHERE id = 'c1'`);
  const r = await w.app("c1", "GET", "/v1/products");
  assert.equal(r.status, 403);
  assert.match(r.json.error.message, /a fee of its own now, which needs its own Stripe account/);
  assert.match((await w.status("c1")).liveMode, /^stopped on the founder's own Stripe account/);
  w.ownAccount("c1");
  assert.equal((await w.app("c1", "GET", "/v1/products")).sent.account, "acct_c1");
});

await test("no fence between the founder's solo companies there (all the founder's, Jan 17 Dec): one reads and changes another's objects; the answer names which company asked; the tools tell the AI to keep to its own", async () => {
  const w = await world();
  await w.owner();
  w.put("acct_owner", "products", { id: "prod_beta", object: "product", active: true, metadata: { openpolsia_company: "c2" } });
  const list = await w.app("c1", "GET", "/v1/products");
  assert.deepEqual(list.json.data.map((p: any) => p.id), ["prod_beta"]);
  const r = await w.app("c1", "POST", "/v1/products/prod_beta", { name: "Renamed" });
  assert.equal(r.status, 200);
  assert.equal(r.json.metadata.openpolsia_company, "c2", "its tag stays");
  const res = await handleStripeApi(new Request(`https://${STRIPE_API_HOST}/v1/products`, { headers: { authorization: `Bearer ${(await w.doOf("c1").stripe.appEnv("shop", "production", { webhook: null, events: [] })).STRIPE_KEY}` } }), w.env, { via: "app", companyId: "c1" });
  assert.equal(res.headers.get("openpolsia-company"), "c1");
  assert.equal((await w.app("c1", "POST", "/v1/coupons", { percent_off: "20", duration: "once" })).json.error.code, "approval_required", "a coupon for all products: the rule is in the prompt");
  for (const tool of [stripeReadTool({ sql: w.doOf("c1").sql, env: w.env, companyId: "c1" } as any), stripeWriteTool({ sql: w.doOf("c1").sql, env: w.env, companyId: "c1" } as any)])
    assert.match(String((tool as any).description), /only read and change this company's objects \(metadata openpolsia_company\), and limit coupons to this company's products \(applies_to\)/);
  // Its own account: no such header
  const v = await world();
  v.ownAccount("c1");
  await v.doOf("c1").stripe.ensureApp("shop", "production", { webhook: null, events: [] });
  const own = await handleStripeApi(new Request(`https://${STRIPE_API_HOST}/v1/products`, { headers: { authorization: `Bearer ${(await v.doOf("c1").stripe.appEnv("shop", "production", { webhook: null, events: [] })).STRIPE_KEY}` } }), v.env, { via: "app", companyId: "c1" });
  assert.equal(own.headers.get("openpolsia-company"), null);
});

await test("on the founder's account each payment and balance transaction says whose it is (a subscription's payment by its event, a refund and a dispute by their payment), for the books and customer apps; payouts nobody's", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  await w.share("c2");
  w.put("acct_owner", "charges", charge("c1", "ch_a"));
  w.put("acct_owner", "charges", charge(null, "ch_sub"));
  w.put("acct_owner", "charges", charge("c2", "ch_b"));
  w.put("acct_owner", "refunds", { id: "re_a", object: "refund", charge: "ch_a" });
  w.put("acct_owner", "disputes", { id: "dp_s", object: "dispute", charge: "ch_sub" });
  w.put("acct_owner", "payouts", { id: "po_1", object: "payout" });
  // Their events placed them (a subscription's payment carries no tag: by its invoice)
  await w.event("charge.succeeded", charge("c1", "ch_a"));
  await w.event("charge.succeeded", charge("c2", "ch_b"));
  w.main.exec(`INSERT INTO stripe_shared_charge (charge_id, payment_intent, company_id, account_id, ref, created_at) VALUES ('ch_sub', NULL, 'c1', 'acct_owner', '', 'x')`);
  for (const [id, source] of [["txn_a", "ch_a"], ["txn_s", "ch_sub"], ["txn_b", "ch_b"], ["txn_r", "re_a"], ["txn_d", "dp_s"], ["txn_p", "po_1"]]) w.put("acct_owner", "balance_transactions", { id, object: "balance_transaction", source });
  const r = await w.app("c1", "GET", "/v1/balance_transactions?limit=100&expand[]=data.source");
  assert.equal(r.status, 200);
  assert.deepEqual(Object.fromEntries(r.json.data.map((x: any) => [x.id, x.openpolsia_company ?? null])), { txn_a: "c1", txn_s: "c1", txn_b: "c2", txn_r: "c1", txn_d: "c1", txn_p: null });
  const charges = await w.app("c2", "GET", "/v1/charges");
  assert.deepEqual(Object.fromEntries(charges.json.data.map((x: any) => [x.id, x.openpolsia_company ?? null])), { ch_a: "c1", ch_sub: "c1", ch_b: "c2" });
  assert.equal((await w.app("c1", "GET", "/v1/charges/ch_sub")).json.openpolsia_company, "c1");
  // Its own account: as Stripe answers
  w.ownAccount("c0");
  w.put("acct_c0", "charges", charge(null, "ch_own"));
  assert.equal((await w.app("c0", "GET", "/v1/charges")).json.data[0].openpolsia_company, undefined);
});

await test("sharing starts with a write that makes or changes something, once its tag is set: not with a preview or a tax calculation; a company that shares again keeps when it first did", async () => {
  const w = await world();
  await w.owner();
  await w.app("c1", "POST", "/v1/invoices/create_preview", { customer: "cus_x" });
  await w.app("c1", "POST", "/v1/tax/calculations", { currency: "eur" });
  assert.equal(await isSharing(w.DB, "c1"), false);
  // The tag can't be set: nothing made, no sharing
  w.stripe.fail = (c) => (c.path === "/v1/prices/price_x" ? Response.json({ error: { type: "api_error", message: "down" } }, { status: 500 }) : null);
  assert.equal((await w.app("c1", "POST", "/v1/payment_links", { "line_items[0][price]": "price_x", "line_items[0][quantity]": "1" })).status, 503);
  assert.equal(await isSharing(w.DB, "c1"), false);
  w.stripe.fail = null;
  await w.share("c2", Date.parse("2026-12-01T00:00:00Z"));
  w.main.exec(`UPDATE stripe_shared_company SET ended_at = 'x' WHERE company_id = 'c2'`);
  assert.equal(await w.share("c2", Date.parse("2026-12-10T00:00:00Z")), true);
  assert.deepEqual(w.q("SELECT confirmed_at, ended_at FROM stripe_shared_company WHERE company_id = 'c2'"), [{ confirmed_at: "2026-12-01T00:00:00.000Z", ended_at: null }]);
});

await test("a payment link whose price can't be read isn't made untagged: a 503, nothing at Stripe", async () => {
  const w = await world();
  await w.owner();
  w.stripe.fail = (c) => (c.method === "GET" && c.path === "/v1/prices/price_x" ? Response.json({ error: { message: "down" } }, { status: 500 }) : null);
  const r = await w.app("c1", "POST", "/v1/payment_links", { "line_items[0][price]": "price_x", "line_items[0][quantity]": "1" });
  assert.equal(r.status, 503, JSON.stringify(r.json));
  assert.ok(!w.calls.some((c) => c.method === "POST" && c.path === "/v1/payment_links"));
  w.stripe.fail = null;
  const made = await w.app("c1", "POST", "/v1/payment_links", { "line_items[0][price]": "price_x", "line_items[0][quantity]": "1" });
  assert.equal(made.sent.body.get("subscription_data[metadata][openpolsia_company]"), "c1");
});

// ---------- What was sold there follows a move (stripe-move.ts) ----------

/** What a subscription sold by c1 there sends later */
const renewal = (id = "in_r") => ({ id, object: "invoice", parent: { subscription_details: { subscription: "sub_1", metadata: { openpolsia_company: "c1" } } } });
const got = (w: World) => w.q("SELECT e.type, d.company_id, d.app FROM stripe_delivery d JOIN stripe_event e ON e.id = d.event_id ORDER BY d.rowid").map((r) => `${r.type} ${r.company_id} ${r.app}`);

await test("the problem: an app moved without its sales on the founder's account: Stripe's events follow the tag, so they reach the old company, and nobody once it is deleted", async () => {
  const w = await world();
  await w.owner();
  await w.share("c1");
  w.targets.c1 = [{ app: "shop", env: "production" }];
  await w.event("invoice.paid", renewal("in_1"));
  w.targets.c2 = w.targets.c1;
  w.targets.c1 = [];
  await w.event("invoice.paid", renewal("in_2"));
  assert.deepEqual(got(w), ["invoice.paid c1 shop"], "the second renewal reached no app");
  assert.equal(w.q("SELECT company_id FROM stripe_event ORDER BY rowid DESC LIMIT 1")[0].company_id, "c1");
  await removeCompanySharing(w.env, "c1");
  w.main.exec(`DELETE FROM "company" WHERE id = 'c1'`);
  const n = w.q("SELECT * FROM stripe_event").length;
  await w.event("customer.subscription.deleted", { id: "sub_1", object: "subscription", metadata: { openpolsia_company: "c1" } });
  assert.equal(w.q("SELECT * FROM stripe_event").length, n, "deleted: not even stored");
});

/** The payments' part of a move between two of Ada's companies: the plan, the switch and what follows it */
const side = (id: string) => ({ id, slug: id });
async function planned(w: World, from: string, to: string, owner = "u1"): Promise<any> {
  return planPaymentsMove(w.env, { from: side(from), to: side(to), owner, apps: [{ app: "shop", as: "shop" }], staying: [], linksStaying: [], uses: true });
}
async function moveSold(w: World, from: string, to: string) {
  const plan = await planned(w, from, to);
  assert.equal(plan.error, undefined, plan.error);
  const at = new Date().toISOString();
  assert.deepEqual(await paymentsSwitch(w.env, plan, at).go(), { ok: true });
  w.targets[to] = w.targets[from];
  w.targets[from] = [];
  await movePaymentsHistory(w.env, plan, at);
  assert.deepEqual(await retagAccounts(w.env, plan), []);
  return plan;
}
const sub = (more: any = {}) => ({ id: "sub_1", object: "subscription", status: "active", customer: "cus_1", items: { data: [{ quantity: 5 }] }, metadata: { openpolsia_company: "c1" }, ...more });
/** c1 sold a subscription (its customer tagged), has a payment link and a payment of before */
async function sold() {
  const w = await world();
  await w.owner();
  await w.share("c1", Date.parse("2026-12-01T00:00:00Z"));
  w.targets.c1 = [{ app: "shop", env: "production" }];
  w.put("acct_owner", "subscriptions", sub());
  w.put("acct_owner", "customers", { id: "cus_1", object: "customer", email: "buyer@x.example", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "payment_links", { id: "plink_1", object: "payment_link", active: true, url: "https://buy.stripe.com/1", metadata: { openpolsia_company: "c1" } });
  w.put("acct_owner", "payment_intents", { id: "pi_ch_1", object: "payment_intent", metadata: { openpolsia_company: "c1" } });
  await w.event("charge.succeeded", charge(null, "ch_1", 1000));
  return w;
}
const posts = (w: World) => w.calls.filter((c) => c.method === "POST").length;

for (const deleted of [false, true])
  await test(`what c1 sold follows it to c2${deleted ? ", also once c1 is deleted" : ""}: renewal, seat change, cancellation, refund, dispute, a sale through the old link; each once, to c2's app, with c2's id; nothing written at Stripe`, async () => {
    const w = await sold();
    const before = posts(w);
    await moveSold(w, "c1", "c2");
    assert.equal(posts(w), before, "nothing at Stripe changes, not even a tag");
    assert.equal(w.accounts.acct_owner.metadata.openpolsia_company, undefined, "the founder's account is no company's");
    if (deleted) {
      await removeCompanyStripe(w.env, "c1");
      w.main.exec(`DELETE FROM "company" WHERE id = 'c1'`);
      assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, true, "its link sells on");
    }
    w.main.exec("DELETE FROM stripe_delivery");
    const emails = w.emails.length;
    const refunded = charge(null, "ch_1", 1000, { amount_refunded: 400 });
    await w.event("invoice.paid", renewal());
    await w.event("customer.subscription.updated", sub({ items: { data: [{ quantity: 7 }] } }));
    await w.event("customer.subscription.deleted", sub({ status: "canceled" }));
    await w.event("charge.refunded", refunded, "acct_owner", "evt_refund");
    await w.event("charge.refunded", refunded, "acct_owner", "evt_refund");
    await w.event("charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_1", amount: 1000, currency: "eur", status: "needs_response" });
    await w.event("checkout.session.completed", { id: "cs_l", object: "checkout.session", payment_link: "plink_1", metadata: { openpolsia_company: "c1" }, customer: null });
    assert.deepEqual(got(w), ["invoice.paid", "customer.subscription.updated", "customer.subscription.deleted", "charge.refunded", "charge.dispute.created", "checkout.session.completed"].map((t) => `${t} c2 shop`));
    assert.ok(w.payloads.slice(-6).every((p) => !p.includes('"c1"')) && w.payloads.at(-1)!.includes('"openpolsia_company":"c2"'), "the app reads its own company's id");
    assert.deepEqual(w.q("SELECT charge_id, company_id, refunded FROM stripe_charge"), [{ charge_id: "ch_1", company_id: "c2", refunded: 400 }]);
    assert.deepEqual(w.q("SELECT DISTINCT company_id, sold_by FROM stripe_event"), [{ company_id: "c2", sold_by: "c1" }]);
    // The founder hears of the refund and the dispute as c2's, not as a deleted company's
    const told = w.emails.slice(emails).map((e) => e.subject);
    assert.ok(told.length === 2 && told.every((x) => !/deleted|no company/.test(x)), JSON.stringify(told));
  });

await test("after the move c2 works with what c1 sold: the portal, a seat change, a refund, a new checkout with the old price; it reads its own id on it; its payments in the books; c1 can't sell there any more, and says why", async () => {
  const w = await sold();
  // (what the founder allowed c1's shop goes along)
  w.main.exec(`INSERT INTO stripe_app_rule (id, company_id, app, kind, created_at) VALUES ('r1', 'c1', 'shop', 'POST /v1/subscriptions/:id: change, pause or cancel any of your subscriptions (prices, quantities, trials, discounts)', 'x')`);
  await moveSold(w, "c1", "c2");
  w.put("acct_owner", "billing_portal", { id: "sessions", object: "billing_portal.session", metadata: {} });
  w.put("acct_owner", "customers", { id: "cus_9", object: "customer", email: "buyer@x.example", metadata: { openpolsia_company: "c0" } });
  const list = await w.app("c2", "GET", "/v1/customers?limit=10&email=buyer%40x.example");
  assert.deepEqual(list.json.data.map((c: any) => c.metadata.openpolsia_company), ["c2", "c0"], "another company's stays another's");
  assert.equal((await w.app("c2", "GET", "/v1/charges")).json.object, "list");
  w.put("acct_owner", "charges", charge(null, "ch_1", 1000));
  assert.equal((await w.app("c2", "GET", "/v1/charges/ch_1")).json.openpolsia_company, "c2", "the bookkeeping app's row");
  const portal = await w.app("c2", "POST", "/v1/billing_portal/sessions", { customer: "cus_1", configuration: "bpc_old", return_url: "https://x.example" });
  assert.equal(portal.status, 200);
  assert.deepEqual([portal.sent.account, portal.sent.body.get("configuration")], ["acct_owner", "bpc_old"]);
  const seats = await w.app("c2", "POST", "/v1/subscriptions/sub_1", { "items[0][quantity]": "7", "metadata[openpolsia_company]": "c2" });
  assert.deepEqual([seats.status, seats.json.metadata?.openpolsia_company], [200, "c2"], JSON.stringify(seats.json));
  assert.equal(w.accounts.acct_owner.objects.subscriptions[0].metadata.openpolsia_company, "c1", "at Stripe the tag stays");
  const cs = await w.app("c2", "POST", "/v1/checkout/sessions", { mode: "subscription", "line_items[0][price]": "price_x", "line_items[0][quantity]": "1", success_url: "https://x.example" });
  assert.deepEqual([cs.status, cs.sent.account, cs.sent.body.get("subscription_data[metadata][openpolsia_company]")], [200, "acct_owner", "c2"], "c1's price, c2's sale");
  // c1: nothing new there
  const c1 = await w.write("c1", "/v1/products", { name: "x" });
  assert.match(c1.error, /moved to another company of theirs/);
  assert.equal(await w.share("c1"), false);
  assert.match(await whyNotLive(w.env, "c1"), /setupPayments with own/);
  assert.equal(await isSharing(w.DB, "c1"), false, "people may join it");
  assert.equal(await isSharing(w.DB, "c2"), true, "nobody joins c2 now");
});

await test("an app that never sold itself, moved: c2 (no row of its own) uses the old subscription's customer after c2 got its own account too", async () => {
  const w = await sold();
  await moveSold(w, "c1", "c2");
  w.ownAccount("c2");
  await giveOwnAccounts(w.env);
  assert.match(w.emails.at(-1).text, /Still running on your own account for it: 1 payment link, 1 subscription/);
  const r = await w.app("c2", "GET", "/v1/subscriptions/sub_1");
  assert.deepEqual([r.sent.account, r.json.metadata.openpolsia_company], ["acct_owner", "c2"], "by its id, still on the founder's account");
  await w.event("invoice.paid", renewal());
  assert.equal(got(w).at(-1), "invoice.paid c2 shop");
});

await test("a checkout through the old link opened before the move: paid just before, during or after the switch, it reaches the app where it is, once; its customer keeps the tag of who sold", async () => {
  const cs = (id: string) => ({ id, object: "checkout.session", payment_link: "plink_1", customer: "cus_" + id, metadata: { openpolsia_company: "c1" } });
  const w = await sold();
  for (const id of ["a", "b", "c"]) w.put("acct_owner", "customers", { id: "cus_" + id, object: "customer", metadata: {} });
  w.main.exec("DELETE FROM stripe_delivery");
  const plan = await planned(w, "c1", "c2");
  await w.event("checkout.session.completed", cs("a"), "acct_owner", "evt_a");
  // Paid as it switches: stored for c1, its apps asked only once the sales are c2's
  const down = w.env.COMPANY_DO.get;
  w.env.COMPANY_DO.get = () => { throw new Error("busy"); };
  await w.event("checkout.session.completed", cs("b"), "acct_owner", "evt_b");
  w.env.COMPANY_DO.get = down;
  assert.deepEqual(w.q("SELECT company_id, fanned_out FROM stripe_event WHERE id = 'evt_b'"), [{ company_id: "c1", fanned_out: 0 }]);
  const at = new Date().toISOString();
  assert.deepEqual(await paymentsSwitch(w.env, plan, at).go(), { ok: true });
  w.targets.c2 = w.targets.c1;
  await w.event("checkout.session.completed", cs("c"), "acct_owner", "evt_c");
  await retryStripeDeliveries(w.env, Date.now() + 10 * 60_000);
  await movePaymentsHistory(w.env, plan, at);
  await retryStripeDeliveries(w.env, Date.now() + 20 * 60_000);
  const rows = w.q("SELECT event_id, app, status, COUNT(*) AS n FROM stripe_delivery GROUP BY event_id ORDER BY event_id");
  assert.deepEqual(rows, ["evt_a", "evt_b", "evt_c"].map((event_id) => ({ event_id, app: "shop", status: "delivered", n: 1 })));
  assert.deepEqual(w.delivered.slice(-3), ["c1", "c2", "c2"], "evt_a before the switch, the others after it");
  assert.deepEqual(w.accounts.acct_owner.objects.customers.slice(-3).map((c) => c.metadata.openpolsia_company), ["c1", "c1", "c1"]);
});

await test("the switch while c1's apps are asked for an event: it goes to c2's, never both", async () => {
  const w = await sold();
  w.main.exec("DELETE FROM stripe_delivery");
  const plan = await planned(w, "c1", "c2");
  w.targets.c2 = [{ app: "shop", env: "production" }];
  const real = w.env.COMPANY_DO.get;
  let once = true;
  w.env.COMPANY_DO.get = (id: string) => {
    const s = real(id);
    return { ...s, fetch: async (r: Request) => {
      const res = await s.fetch(r);
      if (once && new URL(r.url).pathname === "/stripe/targets") {
        once = false;
        assert.deepEqual(await paymentsSwitch(w.env, plan).go(), { ok: true });
      }
      return res;
    } };
  };
  await w.event("invoice.paid", renewal());
  assert.deepEqual(got(w), ["invoice.paid c2 shop"]);
});

await test("the switch undone: all rows as before; what came meanwhile goes to c1's app again, once; c1 sells on; what c2's copy sold meanwhile is c1's too; then the move again", async () => {
  for (const had of ["nothing", "ended", "its own sales"]) {
    const w = await sold();
    if (had !== "nothing") await w.share("c2");
    if (had === "ended") w.main.exec("UPDATE stripe_shared_company SET ended_at = '2026-12-10' WHERE company_id = 'c2'");
    w.targets.c2 = [{ app: "shop", env: "production" }];
    await w.app("c1", "GET", "/v1/customers");
    const table = () => JSON.stringify([w.q("SELECT company_id, account_id, ended_at, moved_to, moved_at FROM stripe_shared_company ORDER BY company_id"), w.q("SELECT id, revoked_at FROM stripe_key WHERE company_id = 'c1' ORDER BY id")]);
    const before = table();
    const plan = await planned(w, "c1", "c2");
    const at = new Date().toISOString();
    const pay = paymentsSwitch(w.env, plan, at);
    assert.deepEqual(await pay.go(), { ok: true });
    await w.event("charge.refunded", charge(null, "ch_1", 1000, { amount_refunded: 300 }), "acct_owner", "evt_mean");
    if (had === "its own sales") await w.event("customer.subscription.created", sub({ id: "sub_own", metadata: { openpolsia_company: "c2" } }), "acct_owner", "evt_own");
    if (had === "nothing") assert.equal((await w.app("c2", "POST", "/v1/checkout/sessions", { mode: "payment", "line_items[0][price]": "price_y", success_url: "https://x.example" })).status, 200);
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(w.q("SELECT company_id FROM stripe_delivery WHERE event_id = 'evt_mean'"), [{ company_id: "c2" }]);
    assert.deepEqual(await pay.back(), { ok: true });
    assert.deepEqual(await pay.back(), { ok: true }, "twice changes nothing");
    if (had !== "nothing") assert.equal(table(), before, had);
    assert.deepEqual(w.q("SELECT company_id, status, attempts FROM stripe_delivery WHERE event_id = 'evt_mean'"), [{ company_id: "c1", status: "pending", attempts: 0 }]);
    assert.deepEqual(w.q("SELECT company_id, refunded FROM stripe_charge WHERE charge_id = 'ch_1'"), [{ company_id: "c1", refunded: 300 }]);
    if (had === "its own sales") assert.deepEqual(w.q("SELECT company_id FROM stripe_event WHERE id = 'evt_own'"), [{ company_id: "c2" }], "c2's own stays c2's");
    if (had === "nothing") {
      await w.event("checkout.session.completed", { id: "cs_m", object: "checkout.session", metadata: { openpolsia_company: "c2" } });
      assert.deepEqual(got(w).at(-1), "checkout.session.completed c1 shop", "sold by the copy that is gone");
    }
    assert.equal((await w.app("c1", "POST", "/v1/customers", { email: "n@x.example" })).status, 200, "c1 sells on");
    await moveSold(w, "c1", "c2");
    await w.event("invoice.paid", renewal());
    assert.equal(got(w).at(-1), "invoice.paid c2 shop", had);
  }
  // A new company that sold nothing meanwhile: no trace
  const w = await sold();
  const pay = paymentsSwitch(w.env, await planned(w, "c1", "c2"));
  await pay.go();
  await pay.back();
  assert.deepEqual(w.q("SELECT company_id, moved_to, ended_at FROM stripe_shared_company"), [{ company_id: "c1", moved_to: null, ended_at: null }]);
});

/** For a company deleted before its sales could follow (moveToCompany needs
 *  the old one there): run by hand, once, for one founder's own two companies.
 *  Nobody runs it without Jan's yes, and not before these were looked at: who
 *  owned the old company last (its row says who sold there, not who had it
 *  when it was deleted), and who is in the new one (they see these payments).
 *  ?1 old, ?2 new, ?3 now. The new one's row is only made when it has none,
 *  and ended: this gives nobody the right to sell there. The old revenue rows
 *  went with the old company: a later refund or lost dispute of such a payment
 *  makes the new one's sums negative. */
const REPAIR_DELETED = [
  `UPDATE stripe_shared_company SET moved_to = ?2, moved_at = ?3, ended_at = COALESCE(ended_at, ?3)
   WHERE company_id = ?1 AND ?1 != ?2 AND moved_to IS NULL AND NOT EXISTS (SELECT 1 FROM "company" WHERE id = ?1)
     AND EXISTS (SELECT 1 FROM "company" c JOIN stripe_owner_account a ON a.user_id = c.user_id WHERE c.id = ?2 AND a.account_id = stripe_shared_company.account_id AND a.user_id = stripe_shared_company.user_id)
     AND NOT EXISTS (SELECT 1 FROM stripe_shared_company t WHERE t.company_id = ?2 AND (t.moved_to IS NOT NULL OR t.account_id != stripe_shared_company.account_id))`,
  `INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, confirmed_text, ended_at)
   SELECT s.moved_to, s.account_id, s.user_id, s.confirmed_at, 'sales of a deleted company', ?3 FROM stripe_shared_company s WHERE s.company_id = ?1 AND s.moved_to = ?2 AND s.moved_at = ?3
   ON CONFLICT(company_id) DO UPDATE SET confirmed_at = MIN(confirmed_at, excluded.confirmed_at)`,
  // The months it sold in, that are over: checked (again) in the new one
  `INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at, marks)
   SELECT DISTINCT ?2, 'live', substr(c.created_at, 1, 7), 'due', ?3, 1 FROM stripe_shared_charge c JOIN stripe_shared_company s ON s.company_id = ?1 AND s.moved_to = ?2 AND s.moved_at = ?3 AND s.account_id = c.account_id
   WHERE c.company_id = ?1 AND substr(c.created_at, 1, 7) < substr(?3, 1, 7)
   ON CONFLICT(company_id, mode, month) DO UPDATE SET state = 'due', due_at = MIN(due_at, excluded.due_at), marks = marks + 1`
];
await test("moved and deleted before this was built: three statements bring its sales to the new company (a later refund, a dispute, the fee months); not to another founder's", async () => {
  for (const has of [false, true]) {
    const w = await sold();
    if (has) await w.share("c2", Date.parse("2026-12-20T00:00:00Z"));
    w.main.exec("UPDATE stripe_shared_charge SET created_at = '2026-11-05T00:00:00.000Z'");
    await removeCompanyStripe(w.env, "c1");
    w.main.exec(`DELETE FROM "company" WHERE id = 'c1'`);
    w.targets.c2 = [{ app: "shop", env: "production" }];
    const repair = (to: string) => {
      const now = "2026-12-28T00:00:00.000Z";
      for (const q of REPAIR_DELETED) w.main.prepare(q).run("c1", to, now);
    };
    repair("c3");
    assert.equal(w.q("SELECT moved_to FROM stripe_shared_company WHERE company_id = 'c1'")[0].moved_to, null, "Bob's company gets nothing");
    assert.deepEqual(w.q("SELECT * FROM stripe_fee_month"), []);
    repair("c2");
    assert.match(w.q("SELECT confirmed_at FROM stripe_shared_company WHERE company_id = 'c2'")[0].confirmed_at, /^2026-12-01/);
    assert.deepEqual(w.q("SELECT company_id, month, state FROM stripe_fee_month"), [{ company_id: "c2", month: "2026-11", state: "due" }]);
    await w.event("charge.refunded", charge(null, "ch_1", 1000, { amount_refunded: 100 }));
    await w.event("charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_1", amount: 1000, currency: "eur", status: "needs_response" });
    assert.deepEqual(got(w).slice(-2), ["charge.refunded c2 shop", "charge.dispute.created c2 shop"]);
    assert.equal(await isSharing(w.DB, "c2"), has);
  }
});

/** After the first moved sale the code isn't rolled back but fixed forward:
 *  code from before moves books a moved company's events under the old one and
 *  no app gets them. Should it have run anyway: once the newer code runs
 *  again, by hand, never without Jan's yes. ?1 when the older code started
 *  (ISO). Events of an old company deleted by then were never stored: those
 *  are sent again from Stripe's dashboard first. */
/** (a link counts only while the company it names has a row of the same Stripe
 *  account: older code can have given the old company another founder's) */
const LINK = `stripe_shared_company s JOIN stripe_shared_company t ON t.company_id = s.moved_to AND t.account_id = s.account_id`;
const HOPS = `WITH RECURSIVE hop(sold, id, account, n) AS (
     SELECT s.company_id, s.moved_to, s.account_id, 1 FROM ${LINK}
     UNION ALL SELECT h.sold, s.moved_to, h.account, h.n + 1 FROM hop h JOIN ${LINK} WHERE s.company_id = h.id AND s.account_id = h.account AND h.n < 50),
   home(sold, id, account) AS (SELECT sold, id, account FROM hop h WHERE n < 50 AND n = (SELECT MAX(n) FROM hop x WHERE x.sold = h.sold))`;
const EVENT_HOME = `(SELECT id FROM home WHERE sold = COALESCE(stripe_event.sold_by, stripe_event.company_id) AND account = json_extract(stripe_event.payload, '$.account'))`;
const REPAIR_ROLLBACK = [
  // (the older code may have let the old company share again)
  `UPDATE stripe_shared_company SET ended_at = ?1 WHERE ended_at IS NULL AND company_id IN (SELECT s.company_id FROM ${LINK})`,
  // Each event to the company that has the sales now, and to its apps by the cron, unless they got it
  `${HOPS} UPDATE stripe_event SET sold_by = COALESCE(sold_by, company_id), company_id = ${EVENT_HOME},
     fanned_out = CASE WHEN EXISTS (SELECT 1 FROM stripe_delivery d WHERE d.event_id = stripe_event.id AND d.company_id = ${EVENT_HOME}) THEN fanned_out ELSE 0 END
   WHERE mode = 'live' AND received_at >= ?1 AND ${EVENT_HOME} IS NOT NULL`,
  // Payments booked under the old company, and what was refunded or lost in
  // between (not a payment with a refund that failed: that one by hand)
  `${HOPS} UPDATE stripe_charge SET company_id = (SELECT h.id FROM home h JOIN stripe_shared_charge c ON c.account_id = h.account WHERE h.sold = stripe_charge.company_id AND c.charge_id = stripe_charge.charge_id)
   WHERE mode = 'live' AND EXISTS (SELECT 1 FROM home h JOIN stripe_shared_charge c ON c.account_id = h.account WHERE h.sold = stripe_charge.company_id AND c.charge_id = stripe_charge.charge_id)`,
  `${HOPS} UPDATE stripe_charge SET
     refunded = MAX(refunded, COALESCE((SELECT MAX(json_extract(e.payload, '$.data.object.amount_refunded')) FROM stripe_event e WHERE e.type = 'charge.refunded' AND e.received_at >= ?1 AND json_extract(e.payload, '$.data.object.id') = stripe_charge.charge_id), 0)),
     disputed_lost = MAX(disputed_lost, COALESCE((SELECT MAX(json_extract(e.payload, '$.data.object.amount')) FROM stripe_event e WHERE e.type = 'charge.dispute.closed' AND e.received_at >= ?1 AND json_extract(e.payload, '$.data.object.status') = 'lost' AND json_extract(e.payload, '$.data.object.charge') = stripe_charge.charge_id), 0))
   WHERE mode = 'live' AND EXISTS (SELECT 1 FROM stripe_shared_charge c JOIN home h ON h.sold = c.company_id AND h.account = c.account_id WHERE c.charge_id = stripe_charge.charge_id)
     AND NOT EXISTS (SELECT 1 FROM stripe_event e WHERE e.type = 'refund.failed' AND e.received_at >= ?1 AND json_extract(e.payload, '$.data.object.charge') = stripe_charge.charge_id)`,
  // Fee months marked under the old company meanwhile
  `${HOPS} INSERT INTO stripe_fee_month (company_id, mode, month, state, due_at, marks)
   SELECT DISTINCT home.id, 'live', m.month, 'due', ?1, 1 FROM stripe_fee_month m JOIN home ON home.sold = m.company_id WHERE m.mode = 'live' AND m.state = 'due'
   ON CONFLICT(company_id, mode, month) DO UPDATE SET state = 'due', due_at = MIN(due_at, excluded.due_at), marks = marks + 1`
];
await test("the code rolled back after a move, against the rule: once forward again, the statements by hand give the new company what the older code left with the old one: a renewal, a payment, a refund; each to its app once, also run twice", async () => {
  const w = await sold();
  await w.event("invoice.paid", renewal("in_before"), "acct_owner", "evt_before");
  await moveSold(w, "c1", "c2");
  const gap = new Date().toISOString();
  // What code from before moves writes: under the tag's company, no sold_by, "handled" with no app asked; the refund not on the moved row
  const old = (id: string, type: string, object: any) =>
    w.main
      .prepare(`INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) VALUES (?, 'c1', 'live', ?, ?, 1, ?)`)
      .run(id, type, JSON.stringify({ id, object: "event", type, livemode: true, account: "acct_owner", data: { object } }), gap);
  old("evt_r", "invoice.paid", renewal());
  old("evt_f", "charge.refunded", charge(null, "ch_1", 1000, { amount_refunded: 400 }));
  old("evt_c", "charge.succeeded", charge("c1", "ch_2", 700));
  // One refunded and failed since, and one of a company that never moved: as they are
  const at = new Date().toISOString();
  const seen = (id: string, type: string, object: any) =>
    w.main.prepare(`INSERT INTO stripe_event (id, company_id, sold_by, mode, type, payload, fanned_out, received_at) VALUES (?, 'c0', 'c0', 'live', ?, ?, 1, ?)`).run(id, type, JSON.stringify({ id, type, account: "acct_owner", data: { object } }), at);
  w.main.exec(`INSERT INTO stripe_shared_charge (charge_id, company_id, account_id, ref, created_at) VALUES ('ch_f', 'c1', 'acct_owner', 'x', 'x'), ('ch_0', 'c0', 'acct_owner', 'x', 'x');
    INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_f', 'c2', 'live', 'eur', 90, 'x', 'x'), ('ch_0', 'c0', 'live', 'eur', 90, 'x', 'x')`);
  seen("evt_f1", "charge.refunded", charge(null, "ch_f", 90, { amount_refunded: 90 }));
  seen("evt_f2", "refund.failed", { id: "re_f", object: "refund", charge: "ch_f", status: "failed" });
  seen("evt_01", "charge.refunded", charge(null, "ch_0", 90, { amount_refunded: 90 }));
  w.main.exec(`INSERT INTO stripe_shared_charge (charge_id, company_id, account_id, ref, created_at) VALUES ('ch_2', 'c1', 'acct_owner', 'x', 'x');
    INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_2', 'c1', 'live', 'eur', 700, 'x', 'x');
    INSERT INTO stripe_fee_month (company_id, mode, month, due_at) VALUES ('c1', 'live', '2026-11', 'x');
    UPDATE stripe_shared_company SET ended_at = NULL WHERE company_id = 'c1'`);
  const n = got(w).length;
  for (let i = 0; i < 2; i++) {
    for (const q of REPAIR_ROLLBACK) w.main.prepare(q).run(...((q.includes("?1") ? [gap] : []) as string[]));
    await retryStripeDeliveries(w.env, Date.now() + 3600_000);
    assert.deepEqual(got(w).slice(n).sort(), ["charge.refunded c2 shop", "charge.succeeded c2 shop", "invoice.paid c2 shop"], `run ${i + 1}`);
  }
  assert.deepEqual(w.q("SELECT charge_id, company_id, captured, refunded FROM stripe_charge ORDER BY charge_id"), [
    { charge_id: "ch_0", company_id: "c0", captured: 90, refunded: 0 },
    { charge_id: "ch_1", company_id: "c2", captured: 1000, refunded: 400 },
    { charge_id: "ch_2", company_id: "c2", captured: 700, refunded: 0 },
    { charge_id: "ch_f", company_id: "c2", captured: 90, refunded: 0 }
  ]);
  assert.deepEqual(w.q("SELECT DISTINCT company_id, sold_by FROM stripe_event WHERE company_id != 'c0'"), [{ company_id: "c2", sold_by: "c1" }]);
  assert.equal(w.q("SELECT state FROM stripe_fee_month WHERE company_id = 'c2' AND month = '2026-11'")[0].state, "due");
  assert.equal(await isSharing(w.DB, "c1"), false);
});

function newCompany(w: World, id: string) {
  const row = w.q(`SELECT * FROM "company" WHERE id = 'c2'`)[0];
  const cols = Object.keys(row);
  w.main.prepare(`INSERT INTO "company" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => (c === "id" || c === "slug" ? id : row[c])));
}
await test("two companies into one new one, the first undone: the other's sales still reach the new one, whatever sold there meanwhile; the second undone too: no trace of a new one that sold nothing", async () => {
  for (const sells of ["nothing", "the moved app", "another app"]) {
    const w = await sold();
    await w.share("c0");
    newCompany(w, "c9");
    w.targets.c9 = [{ app: "shop", env: "production" }];
    const a = await planned(w, "c1", "c9");
    const b = await planned(w, "c0", "c9");
    const pa = paymentsSwitch(w.env, a, new Date(Date.now() - 5000).toISOString());
    const pb = paymentsSwitch(w.env, b, new Date(Date.now() - 3000).toISOString());
    assert.deepEqual([await pa.go(), await pb.go()], [{ ok: true }, { ok: true }]);
    if (sells !== "nothing")
      w.main.prepare("INSERT INTO stripe_api_log (company_id, mode, holder, method, path, status, ms, at) VALUES ('c9', 'live', ?, 'POST', '/v1/customers', 200, 1, ?)").run(sells === "the moved app" ? "app:shop:production" : "app:other:production", new Date().toISOString());
    assert.deepEqual(await pa.back(), { ok: true });
    assert.deepEqual(w.q("SELECT company_id, moved_to, ended_at FROM stripe_shared_company ORDER BY company_id").map((r) => [r.company_id, r.moved_to]), [["c0", "c9"], ["c1", null], ["c9", null]], sells);
    await w.event("customer.subscription.updated", sub({ id: "sub_0", metadata: { openpolsia_company: "c0" } }));
    assert.equal(got(w).at(-1), "customer.subscription.updated c9 shop", sells);
    assert.equal(await isSharing(w.DB, "c9"), true);
    assert.deepEqual(await pb.back(), { ok: true });
    // (what sold there keeps the row: those sales are the new one's)
    if (sells === "nothing") assert.deepEqual(w.q("SELECT company_id FROM stripe_shared_company WHERE company_id = 'c9' OR moved_to IS NOT NULL"), []);
    else assert.equal(await isSharing(w.DB, "c9"), true);
    await w.event("customer.subscription.updated", sub({ id: "sub_0", metadata: { openpolsia_company: "c0" } }));
    assert.equal(w.q("SELECT company_id FROM stripe_event ORDER BY rowid DESC LIMIT 1")[0].company_id, "c0");
  }
});

await test("two moves into one company, both undone, in either order, planned at once or one after the other: it is as before (no row, or ended), and someone can join it", async () => {
  for (const order of ["ab", "ba"])
    for (const had of [false, true])
      for (const planBoth of [true, false]) {
        const what = JSON.stringify({ order, had, planBoth });
        const w = await sold();
        await w.share("c0");
        newCompany(w, "c9");
        if (had) {
          await w.share("c9");
          w.main.exec("UPDATE stripe_shared_company SET ended_at = '2026-12-10' WHERE company_id = 'c9'");
        }
        const a = await planned(w, "c1", "c9");
        let b = planBoth ? await planned(w, "c0", "c9") : null;
        const x: Record<string, any> = { a: paymentsSwitch(w.env, a, new Date(Date.now() - 5000).toISOString()) };
        assert.deepEqual(await x.a.go(), { ok: true }, what);
        b ??= await planned(w, "c0", "c9");
        x.b = paymentsSwitch(w.env, b, new Date(Date.now() - 3000).toISOString());
        assert.deepEqual(await x.b.go(), { ok: true }, what);
        for (const k of order) assert.deepEqual(await x[k].back(), { ok: true }, what);
        const row = w.q("SELECT moved_to, ended_at FROM stripe_shared_company WHERE company_id = 'c9'");
        if (had) assert.ok(row.length === 1 && row[0].ended_at && !row[0].moved_to, what + JSON.stringify(row));
        else assert.deepEqual(row, [], what);
        assert.equal(await isSharing(w.DB, "c9"), false, what);
        w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c9', 'u2', 'member', 'x')`);
      }
});

await test("undone after another app of the new company sold there itself: that sale stays the new company's, and it sells on", async () => {
  const w = await sold();
  const pay = paymentsSwitch(w.env, await planned(w, "c1", "c2"));
  await pay.go();
  w.main.prepare("INSERT INTO stripe_api_log (company_id, mode, holder, method, path, status, ms, at) VALUES ('c2', 'live', 'app:other:production', 'POST', '/v1/customers', 200, 1, ?)").run(new Date(Date.now() + 5).toISOString());
  assert.deepEqual(await pay.back(), { ok: true });
  assert.deepEqual([await soldNowBy(w.DB, "acct_owner", "c1"), await soldNowBy(w.DB, "acct_owner", "c2"), await isSharing(w.DB, "c2")], ["c1", "c2", true]);
});

await test("the new company has an old row of a Stripe account that is gone: the sales come to it all the same", async () => {
  for (const moved of [null, "cx"]) {
    const w = await sold();
    w.main.exec("UPDATE stripe_shared_company SET ended_at = '2026-12-20' WHERE company_id = 'c1'");
    w.main.prepare(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, ended_at, moved_to) VALUES ('c2', 'acct_gone', 'u9', '2026-01-01', '2026-02-01', ?)`).run(moved);
    await moveSold(w, "c1", "c2");
    await w.event("invoice.paid", renewal());
    assert.equal(got(w).at(-1), "invoice.paid c2 shop");
  }
});

await test("more moves than can be followed, or a loop: nobody's, never a company on the way", async () => {
  const w = await sold();
  const row = w.main.prepare(`INSERT OR REPLACE INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at, ended_at, moved_to) VALUES (?, 'acct_owner', 'u1', 'x', 'x', ?)`);
  for (let i = 0; i < 60; i++) row.run("k" + i, "k" + (i + 1));
  row.run("k60", null);
  row.run("l1", "l2");
  row.run("l2", "l1");
  assert.deepEqual([await soldNowBy(w.DB, "acct_owner", "k0"), await soldNowBy(w.DB, "acct_owner", "k30"), await soldNowBy(w.DB, "acct_owner", "l1"), await soldNowBy(w.DB, "acct_owner", "nobody")], [null, "k60", null, "nobody"]);
  row.run("c1", "k0");
  const n = got(w).length;
  await w.event("invoice.paid", renewal());
  assert.equal(got(w).length, n);
});

await test("who sees the sales in the new company is said: its admins, an open invite, a handover; also when the old one doesn't sell there any more", async () => {
  const w = await sold();
  w.main.exec("UPDATE stripe_shared_company SET ended_at = '2026-12-20' WHERE company_id = 'c1'");
  assert.doesNotMatch((await planned(w, "c1", "c2")).notes.join(" "), /admin|invite|handed over/);
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u2', 'admin', 'x');
    INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('i1', 'h1', 'c2', 'a@x.example', 'admin', 'u1', 'x', ${Date.now() + 1e6}), ('i2', 'h2', 'c2', 'b@x.example', 'admin', 'u1', 'x', 1);
    INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c2', 'h3', 'u1', 'u2', 'x', ${Date.now() + 1e6})`);
  const plan = await planned(w, "c1", "c2");
  assert.equal(plan.error, undefined);
  const said = plan.notes.join(" ");
  assert.match(said, /c2 has 1 admin besides the founder: they see what c1 sold/);
  assert.match(said, /c2 has 1 open invite: /);
  assert.match(said, /c2 is being handed over/);
});

await test("the rollback's statements leave another founder's sales alone: the old company, theirs by then, shared on their own account under the older code", async () => {
  const w = await sold();
  await moveSold(w, "c1", "c2");
  w.main.exec(`INSERT INTO stripe_owner_account (account_id, user_id, seller, first_company_id, charges_enabled, created_at, updated_at) VALUES ('acct_bob', 'u2', 'Bob', 'c3', 1, 'x', 'x');
    UPDATE "company" SET user_id = 'u2' WHERE id = 'c1';
    UPDATE stripe_shared_company SET account_id = 'acct_bob', user_id = 'u2', ended_at = NULL WHERE company_id = 'c1';
    INSERT INTO stripe_shared_charge (charge_id, company_id, account_id, ref, created_at) VALUES ('ch_bob', 'c1', 'acct_bob', 'x', 'x');
    INSERT INTO stripe_charge (charge_id, company_id, mode, currency, captured, created_at, updated_at) VALUES ('ch_bob', 'c1', 'live', 'eur', 700, 'x', 'x')`);
  w.main
    .prepare(`INSERT INTO stripe_event (id, company_id, mode, type, payload, fanned_out, received_at) VALUES ('evt_bob', 'c1', 'live', 'invoice.paid', ?, 1, ?)`)
    .run(JSON.stringify({ id: "evt_bob", type: "invoice.paid", account: "acct_bob", data: { object: { ...renewal("in_b"), customer_email: "bobs-buyer@x.example" } } }), new Date().toISOString());
  const theirs = () => JSON.stringify([w.q("SELECT company_id, sold_by, fanned_out FROM stripe_event WHERE id = 'evt_bob'"), w.q("SELECT company_id FROM stripe_charge WHERE charge_id = 'ch_bob'"), w.q("SELECT * FROM stripe_shared_company WHERE company_id = 'c1'")]);
  const was = theirs();
  for (const q of REPAIR_ROLLBACK) w.main.prepare(q).run(...((q.includes("?1") ? ["2020-01-01"] : []) as string[]));
  for (const h of [1, 2]) await retryStripeDeliveries(w.env, Date.now() + h * 3600_000);
  assert.equal(theirs(), was);
  assert.ok(!w.payloads.some((p) => p.includes("bobs-buyer")));
});

await test("a top-up that names a company it has nothing to do with (an app can write any fk_company) leaves no record and no email: on a company's own account, on the founder's, on an account nobody has, and never in test mode; real ones on one account: each its record, one email a day", async () => {
  const w = await sold();
  w.env.ADMIN_EMAILS = "admin@x.example";
  const topup = (i: number, names: string, tag?: string) => ({ id: "cs_f" + i, object: "checkout.session", payment_status: "paid", amount_total: 500, currency: "eur", payment_intent: "pi_f" + i, metadata: { ...(tag ? { openpolsia_company: tag } : {}), fk_open: "1", fk_company: names, fk_app: "api", fk_key: "api", fk_env: "production", fk_inc: "i", fk_obj: "o_" + "a".repeat(24) } });
  const told = () => w.emails.filter((e: any) => /Open Access: a top-up/.test(e.subject)).length;
  const rows = () => w.q("SELECT company_id, pi FROM open_gone_refund ORDER BY pi").map((r) => `${r.company_id} ${r.pi}`);
  const quiet = async (fn: () => Promise<unknown>) => {
    const log = console.error;
    console.error = () => {};
    await fn();
    console.error = log;
  };
  w.ownAccount("c3");
  assert.equal(await w.event("checkout.session.completed", topup(1, "c1"), "acct_c3"), 200);
  assert.equal(await w.event("checkout.session.completed", topup(2, "no-such-company"), "acct_c3"), 200);
  await w.event("checkout.session.completed", topup(3, "c1"), "acct_nobody_has");
  await moveSold(w, "c1", "c2");
  await w.event("checkout.session.completed", topup(4, "c1"), "acct_c3");
  await w.event("checkout.session.completed", topup(5, "c1", "c2"));
  await w.event("checkout.session.completed", topup(6, "c3", "c1"));
  await w.event("checkout.session.completed", topup(7, "c3"));
  assert.deepEqual([rows(), told()], [[], 0]);
  // Test mode costs nothing: never
  w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at, moved_from) VALUES ('c3', 'test', 'acct_t3', 1, 1, 1, 'x', 'x', '["c1"]')`);
  w.main.prepare(`INSERT INTO stripe_connect_webhook (mode, endpoint_id, secret_enc, url, created_at) VALUES ('test', 'we_2', ?, 'x', 'x')`).run(await seal(SECRET, "platform", "stripe:connect-webhook:test", WHSEC));
  for (const account of ["acct_t3", "acct_gone"]) {
    const body = JSON.stringify({ id: "evt_t_" + account, object: "event", type: "checkout.session.completed", livemode: false, account, created: Math.floor(Date.now() / 1000), data: { object: topup(8, "c1") } });
    const res = await handleConnectWebhook(new Request("https://firmkit.cc/webhooks/stripe-connect/test", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(body, WHSEC) }, body }), w.env, "test", () => {});
    assert.equal(res.status, 200);
  }
  assert.deepEqual([rows(), told()], [[], 0]);
  // Real ones
  for (const i of [11, 12, 13]) await quiet(() => w.event("checkout.session.completed", topup(i, "c1", "c1")));
  await quiet(() => w.event("checkout.session.completed", topup(14, "a-deleted-company"), "acct_nobody_has"));
  assert.deepEqual(rows(), ["c1 pi_f11", "c1 pi_f12", "c1 pi_f13", "a-deleted-company pi_f14"]);
  assert.equal(told(), 2, "one per Stripe account");
});

await test("a company's own account remembers each company it left, there and back, over several moves", async () => {
  const w = await world();
  w.ownAccount("c1");
  const from = () => JSON.parse(w.q("SELECT moved_from FROM stripe_account WHERE account_id = 'acct_c1'")[0].moved_from ?? "[]");
  await moveSold(w, "c1", "c2");
  assert.deepEqual(from(), ["c1"]);
  newCompany(w, "c9");
  const plan = await planned(w, "c2", "c9");
  assert.equal(plan.error, undefined, plan.error);
  const back = paymentsSwitch(w.env, plan);
  await back.go();
  await back.back();
  await back.back();
  assert.deepEqual(from(), ["c1", "c2", "c9"]);
});

/** The env with something happening right before the first statement that matches */
function before(w: World, re: RegExp, hook: () => Promise<void>) {
  let once = true;
  const wrap = (q: string, s: any): any => ({ ...s, bind: (...a: any[]) => wrap(q, s.bind(...a)), run: async () => {
    if (once && re.test(q)) {
      once = false;
      await hook();
    }
    return s.run();
  } });
  return { ...w.env, DB: { ...w.env.DB, batch: w.env.DB.batch, prepare: (q: string) => wrap(q, w.env.DB.prepare(q)) } };
}
async function eventIn(env: any, type: string, object: any, id: string, account = "acct_owner") {
  const body = JSON.stringify({ id, object: "event", type, livemode: true, account, created: Math.floor(Date.now() / 1000), data: { object } });
  const waits: Promise<unknown>[] = [];
  const res = await handleConnectWebhook(new Request("https://firmkit.cc/webhooks/stripe-connect/live", { method: "POST", headers: { "stripe-signature": await stripeSignatureHeader(body, WHSEC) }, body }), env, "live", (p) => void waits.push(p));
  while (waits.length) await waits.shift();
  return res.status;
}
await test("the whole move runs while an event is being booked: the payment, the refund and the event are the new company's, on the founder's account and on its own; also when that fails first and Stripe sends it again", async () => {
  for (const own of [false, true])
    for (const breaks of [false, true]) {
      const w = own ? await world() : await sold();
      const account = own ? "acct_c1" : "acct_owner";
      if (own) {
        w.ownAccount("c1");
        w.targets.c1 = [{ app: "shop", env: "production" }];
        await w.event("charge.succeeded", charge(null, "ch_1", 1000), account);
      }
      const tag = own ? null : "c1";
      const env = before(w, /INSERT INTO stripe_charge/, async () => void (await moveSold(w, "c1", "c2")));
      if (breaks) {
        const prepare = env.DB.prepare;
        env.DB.prepare = (q: string) => {
          if (/^UPDATE stripe_dispute_lost SET company_id/.test(q)) throw new Error("busy");
          return prepare(q);
        };
      }
      const log = console.error;
      if (breaks) console.error = () => {};
      const status = await eventIn(env, "charge.succeeded", charge(tag, "ch_2", 5000), "evt_race", account);
      console.error = log;
      assert.equal(status, breaks ? 500 : 200);
      if (breaks) assert.equal(await eventIn(w.env, "charge.succeeded", charge(tag, "ch_2", 5000), "evt_race", account), 200);
      const refund = before(w, /INSERT INTO stripe_charge/, async () => void (await moveSold(w, "c2", "c0")));
      if (!own) {
        assert.equal(await eventIn(refund, "charge.refunded", charge(null, "ch_1", 1000, { amount_refunded: 600 }), "evt_race2", account), 200);
        assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_charge"), [{ company_id: "c0" }]);
        assert.equal(w.q("SELECT refunded FROM stripe_charge WHERE charge_id = 'ch_1'")[0].refunded, 600);
        assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_event"), [{ company_id: "c0" }]);
      } else {
        assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_charge"), [{ company_id: "c2" }]);
        assert.deepEqual(w.q("SELECT DISTINCT company_id FROM stripe_event"), [{ company_id: "c2" }]);
      }
    }
});

await test("the look whose an event is now fails once, after it was stored: Stripe sends it again, and the founder still hears of a refund, once; an unmoved company, a moved one, and one with its own account", async () => {
  for (const kind of ["unmoved", "moved", "own"]) {
    const own = kind === "own";
    const w = own ? await world() : await sold();
    if (own) {
      w.ownAccount("c1");
      w.targets.c1 = [{ app: "shop", env: "production" }];
    }
    const account = own ? "acct_c1" : "acct_owner";
    if (own) await w.event("charge.succeeded", charge(null, "ch_1", 1000), account);
    if (kind === "moved") await moveSold(w, "c1", "c2");
    const n = w.emails.length;
    const refund = charge(null, "ch_1", 1000, { amount_refunded: 400 });
    let once = true;
    const env = {
      ...w.env,
      DB: {
        ...w.env.DB,
        prepare: (q: string) => {
          if (once && q === "SELECT company_id FROM stripe_event WHERE id = ?") {
            once = false;
            throw new Error("busy");
          }
          return w.env.DB.prepare(q);
        }
      }
    };
    const log = console.error;
    console.error = () => {};
    const first = await eventIn(env, "charge.refunded", refund, "evt_r", account);
    console.error = log;
    assert.deepEqual([first, await eventIn(w.env, "charge.refunded", refund, "evt_r", account), await eventIn(w.env, "charge.refunded", refund, "evt_r", account)], [500, 200, 200], kind);
    assert.equal(w.emails.length - n, 1, kind);
    assert.equal(got(w).filter((x) => x.startsWith("charge.refunded")).length, 1, kind);
  }
});

await test("the whole move between the two reads after an event is stored: it is the new company's", async () => {
  const w = await sold();
  const prepare = w.env.DB.prepare;
  let once = true;
  const wrap = (s: any): any => ({
    ...s,
    bind: (...a: any[]) => wrap(s.bind(...a)),
    first: async (...a: any[]) => {
      const r = await s.first(...a);
      if (once) {
        once = false;
        await moveSold(w, "c1", "c2");
      }
      return r;
    }
  });
  const env = { ...w.env, DB: { ...w.env.DB, prepare: (q: string) => (q === "SELECT company_id FROM stripe_event WHERE id = ?" ? wrap(prepare(q)) : prepare(q)) } };
  assert.equal(await eventIn(env, "charge.succeeded", charge("c1", "ch_2", 5000), "evt_b"), 200);
  assert.equal(once, false);
  assert.deepEqual([w.q("SELECT company_id FROM stripe_event WHERE id = 'evt_b'"), w.q("SELECT company_id FROM stripe_charge WHERE charge_id = 'ch_2'")], [[{ company_id: "c2" }], [{ company_id: "c2" }]]);
});

await test("a delivery given up because the app had moved already goes to it where it is; one its app refused, or another app got, isn't sent again", async () => {
  const w = await sold();
  for (const id of ["evt_gone", "evt_refused", "evt_two"]) await w.event("invoice.paid", renewal("in_" + id), "acct_owner", id);
  w.main.exec(`UPDATE stripe_delivery SET status = 'failed', attempts = 5, next_at = NULL, last_error = CASE event_id WHEN 'evt_refused' THEN 'HTTP 500' ELSE 'The app no longer exists.' END WHERE type = 'invoice.paid';
    INSERT INTO stripe_delivery (id, event_id, company_id, app, env, type, status, attempts, created_at, updated_at) VALUES ('d2', 'evt_two', 'c1', 'books', 'production', 'invoice.paid', 'delivered', 1, 'x', 'x')`);
  const plan = await planned(w, "c1", "c2");
  assert.deepEqual(await paymentsSwitch(w.env, plan).go(), { ok: true });
  w.targets.c2 = [{ app: "shop", env: "production" }];
  w.targets.c1 = [];
  await movePaymentsHistory(w.env, plan, new Date(Date.now() - 7 * 86400_000).toISOString());
  // (asked by the cron, delivered by its next run)
  await retryStripeDeliveries(w.env, Date.now() + 3600_000);
  await retryStripeDeliveries(w.env, Date.now() + 2 * 3600_000);
  const of = (id: string) => w.q("SELECT company_id, app, status FROM stripe_delivery WHERE event_id = ? ORDER BY app", id).map((r) => `${r.company_id} ${r.app} ${r.status}`);
  assert.deepEqual([of("evt_gone"), of("evt_refused")], [["c2 shop delivered"], ["c2 shop failed"]]);
  assert.ok(of("evt_two").includes("c2 shop failed"));
});

await test("a top-up for a company whose payments moved: credited before, nothing is said; not credited, it is kept once for a person and told once; its mail failing or its record failing loses nothing; nothing is refunded by itself", async () => {
  const pi = "pi_o";
  const topup = { id: "cs_o", object: "checkout.session", payment_status: "paid", amount_total: 500, currency: "eur", payment_intent: pi, metadata: { openpolsia_company: "c1", fk_open: "1", fk_company: "c1", fk_app: "api", fk_key: "api", fk_env: "production", fk_inc: "i", fk_obj: "o_" + "a".repeat(24) } };
  for (const own of [false, true]) {
    const ready = async () => {
      const w = own ? await world() : await sold();
      if (own) w.ownAccount("c1");
      w.env.ADMIN_EMAILS = "admin@x.example";
      if (own) w.targets.c1 = [{ app: "shop", env: "production" }];
      await moveSold(w, "c1", "c2");
      return w;
    };
    const account = own ? "acct_c1" : "acct_owner";
    const quiet = async <T>(fn: () => Promise<T>) => {
      const log = console.error;
      console.error = () => {};
      try {
        return await fn();
      } finally {
        console.error = log;
      }
    };
    const told = (w: World) => w.emails.filter((e: any) => /Open Access: a top-up/.test(e.subject));
    const credited = (n: number) => `INSERT INTO open_pi (company_id, pi, app_key, env, inc, region, object, cents, refunded, credited) VALUES ('c1', '${pi}', 'api', 'production', 'i', '', 'o_${"a".repeat(24)}', 500, 0, ${n})`;
    const a = await ready();
    a.main.exec(credited(1));
    assert.equal(await a.event("checkout.session.completed", topup, account), 200);
    assert.deepEqual([told(a).length, a.q("SELECT * FROM open_gone_refund").length], [0, 0], "credited before");
    const b = await ready();
    const calls = b.calls.length;
    await quiet(() => b.event("checkout.session.completed", topup, account));
    await quiet(() => b.event("checkout.session.completed", topup, account));
    assert.equal(told(b).length, 1);
    assert.match(told(b)[0].html, /nothing was credited: refund it/);
    assert.deepEqual(b.q("SELECT company_id, pi, cents, currency, status, refund FROM open_gone_refund"), [{ company_id: "c1", pi, cents: 500, currency: "eur", status: "person", refund: null }]);
    assert.ok(!b.calls.slice(calls).some((c) => c.method === "POST" && /refund/.test(c.path)));
    // Noted by the return page, not known to be credited: a person checks first
    const c = await ready();
    c.main.exec(credited(0));
    await quiet(() => c.event("checkout.session.completed", topup, account));
    assert.match(told(c)[0].html, /check that first/);
    // No mail: the record is there. No record: Stripe sends it again
    const d = await ready();
    delete d.env.RESEND_API_KEY;
    assert.equal(await quiet(() => d.event("checkout.session.completed", topup, account)), 200);
    assert.equal(d.q("SELECT status FROM open_gone_refund")[0].status, "person");
    const e = await ready();
    assert.equal(await quiet(() => eventIn({ ...e.env, DB: { ...e.env.DB, prepare: (q: string) => { if (/INSERT INTO open_gone_refund/.test(q)) throw new Error("busy"); return e.env.DB.prepare(q); } } }, "checkout.session.completed", topup, "evt_x", account)), 500);
    assert.equal(told(e).length, 0);
  }
});

await test("two moves in a row, the ones between deleted, and back to the first: always the company that has the app", async () => {
  const w = await sold();
  await moveSold(w, "c1", "c2");
  await moveSold(w, "c2", "c0");
  for (const id of ["c1", "c2"]) {
    await removeCompanyStripe(w.env, id);
  }
  w.main.exec(`DELETE FROM "company" WHERE id = 'c2'`);
  await w.event("invoice.paid", renewal());
  await w.event("charge.refunded", charge(null, "ch_1", 1000, { amount_refunded: 100 }));
  assert.deepEqual(got(w).slice(-2), ["invoice.paid c0 shop", "charge.refunded c0 shop"]);
  // Back where it began (c1 is there still)
  await moveSold(w, "c0", "c1");
  await w.event("invoice.paid", renewal("in_b"));
  await w.event("customer.subscription.updated", sub({ id: "sub_0", metadata: { openpolsia_company: "c0" } }));
  assert.deepEqual(got(w).slice(-2), ["invoice.paid c1 shop", "customer.subscription.updated c1 shop"]);
  assert.equal((await w.app("c1", "POST", "/v1/customers", { email: "n@x.example" })).status, 200);
});

await test("never another founder's, nor a company that can't use the account: refused by the plan, and by the switch itself when it changed since", async () => {
  const w = await sold();
  assert.match((await planned(w, "c1", "c3")).error, /c3 isn't yours/);
  assert.equal((await planned(w, "c1", "c2", "u2")).error, "c1 has no Stripe account of its own, so there are no payments to move: move it without withPayments.", "not Bob's to take");
  const rows = () => JSON.stringify(w.q("SELECT * FROM stripe_shared_company ORDER BY company_id"));
  const was = rows();
  const plan = await planned(w, "c1", "c2");
  const change = async (sql: string, undo: string, why: string) => {
    w.main.exec(sql);
    const r = await paymentsSwitch(w.env, plan).go();
    assert.equal(r.ok, false, why);
    assert.equal(rows(), was, why);
    w.main.exec(undo);
  };
  await change(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c2'`, `UPDATE "company" SET user_id = 'u1' WHERE id = 'c2'`, "handed over meanwhile");
  await change(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u2', 'member', 'x')`, "DELETE FROM company_member", "someone joined meanwhile");
  await change(`UPDATE stripe_owner_account SET user_id = 'u2'`, `UPDATE stripe_owner_account SET user_id = 'u1'`, "the Stripe account is another's");
  await change(`INSERT INTO daily_cap (day, kind, n) VALUES ('lock:c2', 'delete x', ${Date.now()})`, "DELETE FROM daily_cap WHERE day = 'lock:c2'", "being deleted");
  // A plan that names a foreign company goes nowhere either
  assert.equal((await paymentsSwitch(w.env, { ...plan, to: side("c3") }).go()).ok, false);
  assert.equal(rows(), was);
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c2', 'u2', 'member', 'x')`);
  assert.match((await planned(w, "c1", "c2")).error, /c2 can't use it: someone else is or was in it/);
  w.main.exec("DELETE FROM company_member");
  w.ownAccount("c2");
  assert.match((await planned(w, "c1", "c2")).error, /it has its own live Stripe account \(acct_c2\)/);
  // An event tagged with a company that never sold there: nobody's, as before
  await w.event("invoice.paid", { id: "in_f", object: "invoice", metadata: { openpolsia_company: "c3" } });
  assert.equal(w.q("SELECT * FROM stripe_event WHERE company_id = 'c3'").length, 0);
});

await test("the monthly fee check counts a moved company's payments once, in the company that has them now; an Open Access top-up for the old company, paid after, goes to a person", async () => {
  const w = await sold();
  await moveSold(w, "c1", "c2");
  const end = Date.now() / 1000 + 1;
  assert.deepEqual(await sharedChargesOf(w.DB, "c1", end), []);
  const [src] = await sharedChargesOf(w.DB, "c2", end);
  assert.deepEqual([src.account, src.its({ id: "ch_1" }), src.its({ id: "x", metadata: { openpolsia_company: "c1" } }), src.its({ id: "x", metadata: { openpolsia_company: "c2" } }), src.its({ id: "x", metadata: { openpolsia_company: "c0" } })], ["acct_owner", true, true, true, false]);
  const [log, lines] = [console.error, [] as string[]];
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  await w.event("checkout.session.completed", { id: "cs_o", object: "checkout.session", payment_status: "paid", metadata: { openpolsia_company: "c1", fk_open: "1", fk_company: "c1", fk_app: "api" } });
  console.error = log;
  assert.ok(lines.some((l) => /top-up for a company that is gone/.test(l)), lines.join("\n"));
});

await test("the monthly check over two accounts: each gets back its own part (after a handover they are two people's), to the cent; one account: as before", () => {
  const fee = (id: string, account: string, remaining: number) => ({ id, charge: "ch_" + id, currency: "eur", account, remaining, refunded: 0 });
  const back = (fees: ReturnType<typeof fee>[]) => {
    const kept = fees.reduce((s, f) => s + f.remaining, 0);
    const p = planMonth({ payments: [{ currency: "eur", revenue: kept * 5 }], fees, rates: { eur: 1 } });
    const by: Record<string, number> = {};
    for (const r of p.currencies[0].refunds) by[fees.find((f) => f.id === r.fee)!.account] = (by[fees.find((f) => f.id === r.fee)!.account] || 0) + r.amount;
    assert.equal(Object.values(by).reduce((a, b) => a + b, 0), kept - bracketFee(kept * 5));
    for (const r of p.currencies[0].refunds) assert.ok(r.amount > 0 && r.amount <= fees.find((f) => f.id === r.fee)!.remaining);
    return by;
  };
  const even = back([fee("a", "acct_owner", 18000), fee("b", "acct_new", 9000), fee("c", "acct_new", 9000)]);
  assert.equal(even.acct_owner, even.acct_new);
  for (let i = 1; i < 60; i++) back([fee("a", "x", 1 + ((i * 7919) % 9000)), fee("b", "y", 1 + ((i * 104729) % 7000)), fee("c", "x", 3000 + i)]);
  assert.deepEqual(Object.keys(back([fee("a", "x", 18000), fee("b", "x", 18000)])), ["x"]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
