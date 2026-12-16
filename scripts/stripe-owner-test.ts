// Checks for the founder's own Stripe account, for all companies only they
// are in (src/capabilities/payments/stripe-owner.ts, migration 0115): node
// scripts/check.mjs stripe-owner. D1 on SQLite with every migration and a
// batch that is one transaction, the real tools, confirm link and webhook,
// and a fake Stripe that keeps its own accounts, links and checkouts.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SHARED_LIMIT_CENTS, checkLink, createSharedLink, endIdleSharing, giveOwnAccounts, makeOwnerAccount, ownerAccountOf, removeCompanySharing, settleSharedLinks, sharedLinks, startSharing } from "../src/capabilities/payments/stripe-owner";
import { isSharing, refusedBySharing } from "../src/capabilities/payments/stripe-sharing";
import { handleApprovalLink, LINK_ONLY_ACTIONS, makeApprovalLink, mcpFounderDeps } from "../src/capabilities/payments/stripe-approval-link";
import { stripeCardActions, stripeReadTool, stripeTools, stripeWriteTool } from "../src/capabilities/payments/stripe-tools";
import { ensureLiveAccount, handleConnectWebhook, retryStripeDeliveries, stripeSignatureHeader } from "../src/capabilities/payments/stripe-connect";
import { STRIPE_LOCAL_SQL } from "../src/capabilities/payments/stripe-apps";
import { planMonth, rebateMonth, runFeeRebates } from "../src/capabilities/payments/stripe-fee-rebates";
import { bracketFee, monthOf, monthRange, previousMonth } from "../src/capabilities/payments/fee-tiers";
import { forgetChargeReads } from "../src/capabilities/payments/stripe-connect";
import { runMembersTool, sendHeldInvites } from "../src/mcp/mcp-members";
import { founderCard } from "../src/platform/founder-cards";
import { acceptInvite, insertInvite } from "../src/platform/members";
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

  const accounts: Record<string, FakeAccount> = { acct_owner: { id: "acct_owner", metadata: { openpolsia_company: "c0", openpolsia_mode: "live" }, profile: { name: "First", support_url: "https://first.example/help", support_phone: "+31600000000" }, objects: {} } };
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
      if (c.method === "GET" && !id) return Response.json({ object: "list", has_more: false, data: list.filter((x) => (!c.body.get("active") || String(x.active) === c.body.get("active")) && (!c.body.get("payment_link") || x.payment_link === c.body.get("payment_link")) && (p[0] !== "checkout" || !c.body.get("status") || x.status === c.body.get("status"))) });
      if (c.method === "GET") return list.find((x) => x.id === id) ? Response.json(list.find((x) => x.id === id)) : no(404, "No such object");
      if (kind === "payment_links" && !id) {
        if (c.key && byKey.get(c.key)) return Response.json(byKey.get(c.key));
        const l = { id: "plink_" + ++n, object: "payment_link", active: true, url: "https://buy.stripe.com/" + n, metadata: { openpolsia_company: c.body.get("metadata[openpolsia_company]"), openpolsia_ref: c.body.get("metadata[openpolsia_ref]") }, sent: c.body };
        list.push(l);
        if (c.key) byKey.set(c.key, l);
        return Response.json(l);
      }
      const it = list.find((x) => x.id === id);
      if (!it) return no(404, "No such object");
      if (c.body.get("active") === "false") it.active = false;
      if (c.body.get("inactive_message")) it.message = c.body.get("inactive_message");
      return Response.json(it);
    };
    const r = answer();
    return f === "lost" ? Response.json({ error: { type: "api_error", message: "lost" } }, { status: 500 }) : r;
  }) as typeof fetch;

  // Each company's own database, its tools and its cards
  const dos: Record<string, any> = {};
  const doOf = (id: string) => {
    if (dos[id]) return dos[id];
    const sql = sqlShim(new DatabaseSync(":memory:"));
    sql.exec(CARD_TABLE_SQL);
    sql.exec(SECRET_TABLE_SQL);
    sql.exec(STRIPE_LOCAL_SQL);
    return (dos[id] = { sql });
  };
  const env: any = {
    DB, BETTER_AUTH_SECRET: SECRET, RESEND_API_KEY: "re_test", STRIPE_CONNECT_LIVE_KEY: "sk_live_fake", SHARED_STRIPE: "on", FEE_RETURNS_FROM: "2026-01-01T00:00:00Z",
    COMPANY_DO: {
      idFromName: (id: string) => id,
      get: (id: string) => ({
        fetch: async () => Response.json({}),
        teamNote: async () => null,
        mcpAppData: async () => ({ cards: [...doOf(id).sql.exec("SELECT * FROM card")].map(formatCard) }),
        mcpLinkCardDecision: async (_c: unknown, cardId: string, decision: string) => founderCard(deps(id), cardId, "decide", { action: decision }),
        outreachContact: async () => null,
        outreachForgetPayments: async () => null
      })
    }
  };
  const deps = (id: string): any => ({ sender: { sql: doOf(id).sql }, site: async () => ({}), sql: doOf(id).sql, actions: () => stripeCardActions({ env, sql: doOf(id).sql, companyId: async () => id, stripe: { keyOf: async () => null } as any }) });
  const ctx = (id: string): any => ({
    sql: doOf(id).sql, env, companyId: id, slug: () => id, founderDriving: true, linkOrigin: "https://firmkit.cc",
    apps: { stripe: { available: () => true, aiKey: async () => null, aiLiveKey: async () => null }, stripeApps: () => [], settleTrust: async () => {}, liveWithheld: () => [] },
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
  const owner = async () => assert.deepEqual(await makeOwnerAccount(env, { companyId: "c0", userId: "u1", seller: "Ada Holding B.V.", supportEmail: "ada@owner.example" }), { ok: true, phone: "+31600000000" });
  return { main, DB, q, env, accounts, calls, emails, stripe, doOf, write, readIt, setup, status, members, ownAccount, page, event, owner, now };
}
type World = Awaited<ReturnType<typeof world>>;

const link = (cents: number, sales?: number, name = "Guide") => ({ line_items: [{ price_data: { currency: "eur", unit_amount: cents, product_data: { name } } }], ...(sales ? { restrictions: { completed_sessions: { limit: sales } } } : {}) });
/** Ask for a link and confirm it, with the box on a company's first one. */
async function made(w: World, company: string, body: any = link(1000, 10)) {
  const asked = await w.write(company, "/v1/payment_links", body);
  assert.ok(asked.approvalUrl, JSON.stringify(asked));
  const done = await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" });
  assert.equal(done.status, 200, done.html.slice(-300));
  return (await sharedLinks(w.DB, company)).at(-1)!;
}
const charge = (l: { company_id: string; ref: string }, id: string, cents = 1000, more: any = {}) => ({ id, object: "charge", amount: cents, amount_captured: cents, amount_refunded: 0, captured: true, paid: true, status: "succeeded", currency: "eur", created: Math.floor(Date.now() / 1000), payment_intent: "pi_" + id, metadata: { openpolsia_company: l.company_id, openpolsia_ref: l.ref }, ...more });

// ---------- The switch ----------

await test("off: nothing of it shows or works; a company without an account is told to set one up, as before", async () => {
  const w = await world();
  await w.owner();
  w.env.SHARED_STRIPE = "";
  assert.match((await w.write("c1", "/v1/payment_links", link(1000))).error, /Live payments aren't set up/);
  const t = stripeTools({ sql: w.doOf("c1").sql, env: w.env, companyId: "c1", slug: () => "c1" }) as any;
  assert.deepEqual(Object.keys(t.setupPayments.inputSchema.shape), ["country", "for"]);
  assert.ok((await w.setup("c1", {})).cardId, "its own verification, as before");
  w.env.SHARED_STRIPE = "true";
  assert.match((await w.write("c1", "/v1/payment_links", link(1000))).error, /aren't set up/, 'only "on" is on');
});

await test("on for a list of companies: only those; another company of the same founder, and one whose id is only part of a listed one, are as with the switch off", async () => {
  const w = await world();
  w.env.SHARED_STRIPE = " c1, c0,";
  await w.owner();
  const shape = (id: string) => Object.keys((stripeTools({ sql: w.doOf(id).sql, env: w.env, companyId: id, slug: () => id }) as any).setupPayments.inputSchema.shape);
  const l = await made(w, "c1");
  assert.ok(shape("c1").includes("seller"));
  // c2: the same founder, only them in it, and the founder's account exists
  const before = w.calls.length;
  assert.deepEqual(shape("c2"), ["country", "for"]);
  assert.match((await w.write("c2", "/v1/payment_links", link(1000))).error, /Live payments aren't set up/);
  assert.equal((await w.status("c2")).paymentLinksOnFoundersAccount, undefined);
  assert.ok((await w.setup("c2", {})).cardId, "its own verification, as before");
  // Sharing put in by hand still makes no link there
  w.main.exec(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c2', 'acct_owner', 'u1', 'x')`);
  assert.ok("error" in (await createSharedLink(w.env, { companyId: "c2", ref: "r2", form: new URLSearchParams({ "line_items[0][price_data][currency]": "eur", "line_items[0][price_data][unit_amount]": "1000", "line_items[0][price_data][product_data][name]": "X" }).toString() })));
  assert.equal(w.calls.slice(before).filter((c: any) => c.method === "POST").length, 0, "nothing made at Stripe");
  for (const v of ["c11", "xc1", "c", "true", ",", " "]) {
    w.env.SHARED_STRIPE = v;
    assert.match((await w.write("c1", "/v1/payment_links", link(1000))).error, /aren't set up/, JSON.stringify(v));
  }
  // Off the list: its link still counts and can be switched off
  assert.equal(await w.event("charge.succeeded", charge(l, "ch_1")), 200);
  assert.equal(w.q("SELECT company_id FROM stripe_charge")[0].company_id, "c1");
});

await test("the founder's account can't be made from a company that isn't on the list", async () => {
  const w = await world();
  w.env.SHARED_STRIPE = "c1";
  assert.deepEqual(await makeOwnerAccount(w.env, { companyId: "c0", userId: "u1", seller: "Ada Holding B.V.", supportEmail: "ada@owner.example" }), { error: "This isn't available yet." });
  assert.equal(w.calls.length, 0);
  assert.equal(w.q("SELECT * FROM stripe_owner_account").length, 0);
});

await test("switched off again: what runs goes on (events counted, links read and switched off), nothing new", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1");
  w.env.SHARED_STRIPE = "";
  assert.equal(await w.event("charge.succeeded", charge(l, "ch_1")), 200);
  assert.equal(w.q("SELECT company_id FROM stripe_charge")[0].company_id, "c1");
  assert.equal((await w.readIt("c1", `/v1/payment_links/${l.link_id}`)).body.active, true);
  assert.match((await w.write("c1", "/v1/payment_links", link(1000))).error, /aren't set up/);
  const off = await w.write("c1", `/v1/payment_links/${l.link_id}`, { active: false });
  assert.equal((await w.page(off.approvalUrl, { decision: "approve" })).status, 200);
  assert.equal(await isSharing(w.DB, "c1"), false);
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
  assert.match((await w.page(asked.approvalUrl, { decision: "approve" })).html, /Done: every company only you are in/);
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

// ---------- A company's confirm ----------

await test("per company: the first link's page asks whose it is; without the box nothing happens and the link still works; with it one link is made, tagged; the next link doesn't ask, another company does", async () => {
  const w = await world();
  await w.owner();
  const asked = await w.write("c1", "/v1/payment_links", link(1000, 10));
  const shown = await w.page(asked.approvalUrl);
  assert.match(shown.html, /Acme is mine: Ada Holding B\.V\. sells it, not a client\./);
  assert.ok(!/name="mine"[^>]*checked/.test(shown.html));
  const no = await w.page(asked.approvalUrl, { decision: "approve" });
  assert.equal(no.status, 400);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal((await sharedLinks(w.DB, "c1")).length, 0);
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" }, "u2")).status, 404, "nobody else's click");
  const yes = await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" });
  assert.equal(yes.status, 200, yes.html);
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" })).status, 410, "once");
  const [l] = await sharedLinks(w.DB, "c1");
  const sent = w.accounts.acct_owner.objects.payment_links[0].sent as URLSearchParams;
  assert.equal(w.accounts.acct_owner.objects.payment_links.length, 1);
  assert.equal(sent.get("payment_intent_data[metadata][openpolsia_company]"), "c1");
  assert.equal(sent.get("payment_intent_data[metadata][openpolsia_ref]"), l.ref);
  assert.equal(sent.get("payment_intent_data[statement_descriptor_suffix]"), "Acme");
  assert.equal(sent.get("custom_text[submit][message]"), "Ada Holding B.V. sells Acme.");
  assert.equal(sent.get("restrictions[completed_sessions][limit]"), "10");
  assert.match(w.q("SELECT detail FROM company_audit WHERE action = 'card.approve' ORDER BY rowid DESC")[0]?.detail ?? "", /"notForClient":true/);
  const second = await w.write("c1", "/v1/payment_links", link(2000, 1));
  assert.ok(!/name="mine"/.test((await w.page(second.approvalUrl)).html), "asked once per company");
  const other = await w.write("c2", "/v1/payment_links", link(2000, 1));
  assert.match((await w.page(other.approvalUrl)).html, /Beta is mine/);
});

await test("never: a client's company, one with someone in it or invited, one with its own rate, someone else's company", async () => {
  const cases: [string, (w: World) => void][] = [
    ["client link", (w) => w.main.exec(`INSERT INTO stripe_setup_link (token_hash, company_id, email, created_at, expires_at) SELECT 'h', 'c1', 'x@y.example', 'x', 1`)],
    ["open invite", (w) => w.main.exec(`INSERT INTO company_invite (id, token_hash, company_id, email, role, invited_by, created_at, expires_at) VALUES ('i', 'h', 'c1', 'bob@other.example', 'member', 'u1', 'x', ${Date.now() + 1e7})`)],
    ["own rate", (w) => w.main.exec(`UPDATE "company" SET fee_bps = 500 WHERE id = 'c1'`)]
  ];
  for (const [name, break_] of cases) {
    const w = await world();
    await w.owner();
    break_(w);
    const asked = await w.write("c1", "/v1/payment_links", link(1000, 1));
    const r = await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" });
    assert.equal(r.status, 409, name + r.html);
    assert.deepEqual(w.accounts.acct_owner.objects.payment_links, [], name);
    assert.equal(await isSharing(w.DB, "c1"), false, name);
  }
  const w = await world();
  await w.owner();
  w.main.exec(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'u2', 'member', 'x')`);
  assert.match((await w.write("c1", "/v1/payment_links", link(1000, 1))).error, /aren't set up/);
  w.main.exec(`DELETE FROM company_member`);
  assert.match((await w.write("c1", "/v1/payment_links", link(1000, 1))).error, /aren't set up/, "once someone was in it, never");
  assert.match((await w.write("c3", "/v1/payment_links", link(1000, 1))).error, /aren't set up/, "another founder's company");
});

await test("setupPayments and stripeStatus say where it stands: nothing to set up, then selling with what is left and the links; own still opens its own verification, a client's is refused while it sells", async () => {
  const w = await world();
  await w.owner();
  assert.match((await w.setup("c1", {})).note, /^Payments are ready, nothing to set up: .*Not for a client's company/);
  const l = await made(w, "c1", link(1000, 10));
  const s = await w.status("c1");
  assert.match(s.liveMode, /taking real payments through the founder's own Stripe account \(sold by Ada Holding B\.V\.\).*€900\.00 left/);
  assert.deepEqual(s.paymentLinksOnFoundersAccount.map((x: any) => [x.id, x.active, x.sold]), [[l.link_id, true, 0]]);
  assert.match((await w.setup("c1", { for: { email: "bob@other.example" } })).error, /only for companies nobody else is in/);
  assert.ok((await w.setup("c1", { own: true })).cardId);
});

await test("setupPayments with Stripe's form for the company's own account started and not finished: that form again, never \"nothing to set up\"", async () => {
  const w = await world();
  await w.owner();
  w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, created_at, updated_at) VALUES ('c1', 'live', 'acct_started', '2026-12-10', '2026-12-10')`);
  // Its country is the one Stripe has, not the guess
  w.stripe.fail = (c) => (c.path === "/v1/accounts/acct_started" && c.method === "GET" ? Response.json({ id: "acct_started", object: "account", country: "DE" }) : null);
  const r = await w.setup("c1", { country: undefined });
  assert.ok(r.cardId, JSON.stringify(r));
  assert.doesNotMatch(String(r.note), /nothing to set up|where they signed up from/);
  assert.equal(r.say, "Your Stripe account is in Germany: Stripe's form opens where you left off.");
});

// ---------- Nobody joins ----------

await test("invite and sharing at the same moment: one of them wins, either way; the database refuses a member or a new owner while it shares", async () => {
  const w = await world();
  await w.owner();
  const token = await sha256Hex("t1");
  await insertInvite(w.DB, { id: "i1", tokenHash: token, companyId: "c1", email: "bob@other.example", role: "member", invitedBy: "u1" });
  const start = () => startSharing(w.DB, { companyId: "c1", userId: "u1", accountId: "acct_owner" });
  assert.equal(await start(), false, "an open invite stops it");
  w.main.exec(`UPDATE company_invite SET revoked_at = 1`);
  assert.equal(await start(), true);
  w.main.exec(`UPDATE company_invite SET revoked_at = NULL`);
  assert.equal(await acceptInvite(w.DB, token, { id: "u2" }), false);
  assert.equal(w.q("SELECT accepted_at FROM company_invite")[0].accepted_at, null, "the whole acceptance is undone");
  assert.equal(w.q("SELECT * FROM company_member").length, 0);
  assert.throws(() => w.main.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`), (e) => refusedBySharing(e));
  w.main.exec(`UPDATE "company" SET name = 'Acme 2', user_id = 'u1' WHERE id = 'c1'`);
  assert.match((await transferBlockers(w.DB, "c1", "u2")).join(), /through its owner's own Stripe account/);
  assert.equal(await endIdleSharing(w.DB, "c1"), true);
  assert.equal(await acceptInvite(w.DB, token, { id: "u2" }), true);
  assert.equal(await start(), false, "and the other way round");
});

// ---------- Companies apart ----------

await test("two companies on one account: each reads and switches off only its own links; nothing else of the account is there for either", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1");
  const b = await made(w, "c2");
  assert.match((await w.readIt("c2", `/v1/payment_links/${a.link_id}`)).error, /No such payment link/);
  assert.match((await w.write("c2", `/v1/payment_links/${a.link_id}`, { active: false })).error, /No such payment link/);
  assert.deepEqual((await w.readIt("c2", "/v1/payment_links")).body.data.map((l: any) => l.id), [b.link_id]);
  const before = w.calls.length;
  for (const p of ["/v1/charges", "/v1/customers", "/v1/balance", `/v1/payment_links/${b.link_id}/line_items`, "/v1/payment_links?expand[]=data.line_items&limit=100"]) {
    const r = await w.readIt("c2", p);
    assert.ok(r.error || r.body.data.every((l: any) => l.id === b.link_id), p);
  }
  assert.match((await w.write("c2", "/v1/refunds", { charge: "ch_1" })).error, /refunded by the founder, in Stripe/);
  for (const p of ["/v1/products", "/v1/checkout/sessions", "/v1/payment_links?x=1"]) assert.match((await w.write("c2", p, link(100, 1))).error, /needs its own account/, p);
  for (const body of [{ active: true }, { active: false, metadata: { openpolsia_company: "c1" } }, { line_items: [{ id: "x" }] }]) assert.match((await w.write("c2", `/v1/payment_links/${b.link_id}`, body)).error, /can only be switched off/);
  assert.equal(w.calls.length, before, "Stripe isn't asked for any of it");
});

await test("a link takes only what is listed: no tag, fee, destination, saved price, other currency, quantity or subscription", () => {
  const p = (more: string) => checkLink(new URLSearchParams(`line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=1000&line_items[0][price_data][product_data][name]=Guide${more}`), 100000);
  assert.equal((p("") as any).maxSales, 100, "as many as fit");
  for (const bad of ["&metadata[openpolsia_company]=c2", "&payment_intent_data[metadata][openpolsia_ref]=x", "&payment_intent_data[on_behalf_of]=acct_1", "&transfer_data[destination]=acct_1", "&application_fee_amount=0", "&line_items[0][price]=price_1", "&line_items[1][quantity]=1", "&line_items[0][adjustable_quantity][enabled]=true", "&line_items[0][quantity]=2", "&line_items[0][price_data][recurring][interval]=month", "&line_items[0][price_data][currency]=usd", "&allow_promotion_codes=true", "&subscription_data[trial_period_days]=3", "&custom_text[submit][message]=x", "&restrictions[completed_sessions][limit]=0", "&restrictions[completed_sessions][limit]=101", "&line_items[0][price_data][unit_amount]=1", "&after_completion[redirect][url]=javascript:alert(1)", "&automatic_tax[enabled]=true"])
    assert.ok("error" in p(bad), bad);
  assert.ok("error" in checkLink(new URLSearchParams("line_items[][price_data][currency]=eur&line_items[][quantity]=1"), 1000));
});

// ---------- The limit ----------

await test("the limit: all links of a company together, sold and still to sell; a link that is off counts what it sold; another company has its own", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1", link(10000, 6));
  assert.match((await w.write("c1", "/v1/payment_links", link(10000, 5))).error, /€400\.00 is left/);
  // Two confirmed at once: only one fits
  const [x, y] = [await w.write("c1", "/v1/payment_links", link(10000, 3)), await w.write("c1", "/v1/payment_links", link(10000, 4))];
  await Promise.all([x, y].map((r) => w.page(r.approvalUrl, { decision: "approve" })));
  const links = await sharedLinks(w.DB, "c1");
  assert.equal(links.length, 2);
  assert.ok(links.reduce((s, l) => s + l.amount * l.max_sales, 0) <= SHARED_LIMIT_CENTS);
  for (const id of ["ch_1", "ch_2"]) await w.event("charge.succeeded", charge(a, id, 10000));
  for (const l of links) await w.page((await w.write("c1", `/v1/payment_links/${l.link_id}`, { active: false })).approvalUrl, { decision: "approve" });
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.match((await w.write("c1", "/v1/payment_links", link(90000, 1))).error, /€800\.00 is left/);
  assert.ok((await w.write("c2", "/v1/payment_links", link(90000, 1))).approvalUrl);
});

// ---------- Events ----------

await test("events: a payment, its refund and its dispute (no tag on them) are the right company's, also in the email; the other company sees nothing; apps and the fee month aren't touched", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1");
  const b = await made(w, "c2");
  w.main.exec(`INSERT INTO stripe_key (id, key_hash, company_id, mode, holder, created_at) VALUES ('k1', 'h1', 'c1', 'live', 'app:shop', 'x')`);
  await w.event("charge.succeeded", charge(a, "ch_a", 1000));
  await w.event("charge.succeeded", charge(b, "ch_b", 2000));
  // A dispute of a payment whose own event never came: read at Stripe
  w.accounts.acct_owner.objects.charges = [charge(b, "ch_late", 700)];
  await w.event("charge.refunded", charge(a, "ch_a", 1000, { amount_refunded: 1000, refunded: true }));
  await w.event("charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_late", amount: 700, currency: "eur", status: "needs_response" });
  const rows = w.q("SELECT charge_id, company_id, refunded FROM stripe_charge ORDER BY charge_id");
  assert.deepEqual(rows.filter((r) => r.charge_id !== "ch_late"), [{ charge_id: "ch_a", company_id: "c1", refunded: 1000 }, { charge_id: "ch_b", company_id: "c2", refunded: 0 }]);
  assert.deepEqual(w.q("SELECT type, company_id FROM stripe_event ORDER BY rowid").map((r) => `${r.type} ${r.company_id}`), ["charge.succeeded c1", "charge.succeeded c2", "charge.refunded c1", "charge.dispute.created c2"]);
  const told = w.emails.map((e) => `${e.to} ${e.subject} ${e.text}`);
  assert.equal(told.length, 2, JSON.stringify(told));
  assert.match(told[0], /ada@owner\.example[^]*Acme/);
  assert.match(told[1], /ada@owner\.example[^]*Beta/);
  assert.equal(w.q("SELECT * FROM stripe_delivery").length, 0);
  assert.equal(w.q("SELECT * FROM stripe_fee_month").length, 0);
});

await test("a tag that doesn't fit its link, or none, is no company's: the founder hears, nothing is stored; Stripe is asked again when a charge can't be read", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1");
  for (const metadata of [{ openpolsia_company: "c2", openpolsia_ref: a.ref }, { openpolsia_company: "c1", openpolsia_ref: "made-up" }, { openpolsia_company: "c1" }, {}]) assert.equal(await w.event("charge.succeeded", { ...charge(a, "ch_f" + ++n), metadata }), 200);
  assert.equal(w.q("SELECT * FROM stripe_charge").length + w.q("SELECT * FROM stripe_event").length, 0);
  assert.equal(w.emails.length, 4);
  assert.match(w.emails[0].subject, /belongs to no company/);
  w.stripe.fail = (c) => (c.path.startsWith("/v1/charges/") ? Response.json({ error: { message: "x" } }, { status: 500 }) : null);
  assert.equal(await w.event("charge.dispute.created", { id: "dp_2", object: "dispute", charge: "ch_unknown", amount: 1, currency: "eur" }), 500);
});

await test("the account's status is the founder's; paused by Stripe: no new links, stripeStatus says so", async () => {
  const w = await world();
  await w.owner();
  await w.event("account.updated", { id: "acct_owner", object: "account", charges_enabled: false, payouts_enabled: false, details_submitted: true, requirements: { currently_due: ["individual.id_number"], disabled_reason: "requirements.past_due" } });
  assert.equal((await ownerAccountOf(w.DB, "u1"))!.charges_enabled, 0);
  assert.match((await w.write("c1", "/v1/payment_links", link(1000, 1))).error, /paused payments/);
});

// ---------- Off ----------

await test("off: the link and its open checkouts at Stripe; sharing ends with the last link; a paid one still counts", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1");
  w.accounts.acct_owner.objects["checkout/sessions"] = [{ id: "cs_1", payment_link: a.link_id, status: "open" }, { id: "cs_2", payment_link: "plink_other", status: "open" }];
  await w.page((await w.write("c1", `/v1/payment_links/${a.link_id}`, { active: false })).approvalUrl, { decision: "approve" });
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  assert.deepEqual(w.accounts.acct_owner.objects["checkout/sessions"].map((s: any) => s.status), ["expired", "open"]);
  assert.equal(await isSharing(w.DB, "c1"), false);
  await w.event("charge.succeeded", charge(a, "ch_paid"));
  assert.equal(w.q("SELECT company_id FROM stripe_charge")[0].company_id, "c1");
});

await test("Stripe doesn't answer: a link that was made anyway is found and switched off, the company keeps nobody out for longer; a refused one leaves nothing", async () => {
  const w = await world();
  await w.owner();
  w.stripe.fail = (c) => (c.path === "/v1/payment_links" && c.method === "POST" ? "lost" : null);
  const asked = await w.write("c1", "/v1/payment_links", link(1000, 10));
  assert.equal((await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" })).status, 400);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, true, "it exists at Stripe");
  assert.equal(await isSharing(w.DB, "c1"), true, "so nobody joins yet");
  w.stripe.fail = null;
  await settleSharedLinks(w.env, Date.now() + 11 * 60_000);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  assert.equal(await isSharing(w.DB, "c1"), false);
  w.stripe.fail = (c) => (c.path === "/v1/payment_links" && c.method === "POST" ? Response.json({ error: { message: "bad image" } }, { status: 400 }) : null);
  const again = await w.write("c1", "/v1/payment_links", link(1000, 10));
  assert.match((await w.page(again.approvalUrl, { decision: "approve", mine: "yes" })).html, /bad image/);
  assert.equal((await sharedLinks(w.DB, "c1")).filter((l) => l.state !== "off").length, 0);
  assert.equal(await isSharing(w.DB, "c1"), false);
});

await test("a deleted company: its links stop, also when Stripe didn't answer then; a later refund goes to the founder", async () => {
  const w = await world();
  await w.owner();
  const a = await made(w, "c1");
  await w.event("charge.succeeded", charge(a, "ch_1"));
  w.stripe.fail = (c) => (c.path.startsWith("/v1/payment_links/") ? "lost" : null);
  w.accounts.acct_owner.objects.payment_links[0].active = true;
  await removeCompanySharing(w.env, "c1");
  w.main.exec(`DELETE FROM "company" WHERE id = 'c1'`);
  w.stripe.fail = null;
  w.accounts.acct_owner.objects.payment_links[0].active = true;
  await settleSharedLinks(w.env);
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  await w.event("charge.refunded", charge(a, "ch_1", 1000, { amount_refunded: 1000 }));
  assert.match(w.emails.at(-1).subject, /A refund on your Stripe account belongs to no company/);
});

// ---------- The way out ----------

await test("someone invited while it sells: the invite waits (no email, no link); once the company's own account is ready its links are made again there with what is left to sell, the old ones stop and say where, the founder gets old and new, and the invite goes out once; the new member joins", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1", link(1000, 10));
  const sold = await made(w, "c1", link(500, 1, "Last one"));
  await w.event("charge.succeeded", charge(l, "ch_1", 1000));
  await w.event("charge.succeeded", charge(sold, "ch_2", 500));
  const inv = await w.members("c1", { action: "invite", email: "bob@other.example", why: "" });
  assert.match(inv.text, /Not sent yet/);
  assert.ok(!/\/invite\//.test(inv.text), "no link to hand out");
  await giveOwnAccounts(w.env);
  assert.equal(await sendHeldInvites(w.env), 0);
  assert.equal(w.emails.length, 0);
  assert.match((await w.members("c1", { action: "invite", email: "eve@other.example", role: "owner" })).text, /through its owner's own Stripe account/, "a handover doesn't wait: it needs the links off");
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  const own = w.accounts.acct_c1.objects.payment_links;
  assert.equal(own.length, 1, "nothing left to sell on the other");
  const sent = own[0].sent as URLSearchParams;
  assert.equal(sent.get("restrictions[completed_sessions][limit]"), "9");
  assert.equal(sent.get("line_items[0][price_data][unit_amount]"), "1000");
  assert.ok(![...sent.keys()].some((k) => /openpolsia|custom_text|payment_intent_data/.test(k)), "nothing of the founder's account on it");
  const old = w.accounts.acct_owner.objects.payment_links;
  assert.deepEqual(old.map((x: any) => x.active), [false, false]);
  assert.equal(old[0].message, `You can pay here now: ${own[0].url}`);
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.equal(w.emails.length, 1);
  assert.ok(w.emails[0].text.includes(`old: ${l.url}`) && w.emails[0].text.includes(`new: ${own[0].url}`), w.emails[0].text);
  assert.equal(await sendHeldInvites(w.env), 1);
  assert.equal(await sendHeldInvites(w.env), 0);
  await giveOwnAccounts(w.env);
  assert.equal(w.emails.length, 2);
  const url = w.emails[1].text.match(/Join [^:]+: (\S+)/)[1];
  assert.equal(await acceptInvite(w.DB, w.q("SELECT token_hash FROM company_invite WHERE email = 'bob@other.example'")[0].token_hash, { id: "u2" }), true);
  assert.match(url, /^https:\/\/firmkit\.cc\/invite\/opiv_/);
  // What was sold before: still the founder's account, the company's numbers, the founder's email
  await w.event("charge.refunded", charge(l, "ch_1", 1000, { amount_refunded: 1000, refunded: true }));
  assert.equal(w.q("SELECT refunded FROM stripe_charge WHERE charge_id = 'ch_1'")[0].refunded, 1000);
  assert.equal(String(w.emails.at(-1).to), "ada@owner.example");
  assert.equal((await w.status("c1")).paymentLinksOnFoundersAccount[0].new_url, own[0].url);
});

await test("the other way out: payments off, the invite goes; a withdrawn one doesn't", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1");
  await w.members("c1", { action: "invite", email: "bob@other.example", why: "" });
  await w.members("c1", { action: "invite", email: "eve@other.example", why: "" });
  await w.members("c1", { action: "revoke", email: "eve@other.example" });
  await w.page((await w.write("c1", `/v1/payment_links/${l.link_id}`, { active: false })).approvalUrl, { decision: "approve" });
  assert.equal(await sendHeldInvites(w.env), 1);
  assert.deepEqual(w.emails.map((e) => String(e.to)), ["bob@other.example"]);
});

await test("a link its own account refuses: it keeps working where it is, nobody joins, the founder hears once; Stripe down: tried again, never two links", async () => {
  const w = await world();
  await w.owner();
  await made(w, "c1");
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
});

await test("handed over after its links are off: a dispute of an old payment goes to the founder whose account it is, not to the new owner", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1");
  await w.event("charge.succeeded", charge(l, "ch_1"));
  await w.page((await w.write("c1", `/v1/payment_links/${l.link_id}`, { active: false })).approvalUrl, { decision: "approve" });
  w.main.exec(`UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
  await w.event("charge.dispute.created", { id: "dp_1", object: "dispute", charge: "ch_1", amount: 1000, currency: "eur", status: "needs_response" });
  assert.deepEqual(w.emails.map((e) => String(e.to)), ["ada@owner.example"]);
  assert.equal(w.q("SELECT * FROM stripe_event WHERE type LIKE 'charge.dispute%'").length, 0);
});

await test("only the confirm link approves: decideCard over MCP can't, and a card approved without the box makes nothing", async () => {
  const w = await world();
  await w.owner();
  for (const a of ["stripe_owner_account", "stripe_shared_link"]) assert.ok(LINK_ONLY_ACTIONS.includes(a));
  const full: any = { actions: () => ({ stripe_shared_link: async () => ({ result: "" }), other: async () => ({ result: "" }) }) };
  assert.deepEqual(Object.keys(await mcpFounderDeps(full).actions()), ["other"]);
  assert.match(((await createSharedLink(w.env, { companyId: "c1", ref: "r1", form: new URLSearchParams("a=b").toString() })) as any).error, /can't sell through/);
});

await test("handed over or deleted: a refund of an old payment still returns OpenPolsia's fee on it and lowers the company's revenue; the new owner sees no event and gets no email, the founder does", async () => {
  for (const gone of [false, true]) {
    const w = await world();
    await w.owner();
    const l = await made(w, "c1");
    const paid = { application_fee: "fee_1", application_fee_amount: 100 };
    await w.event("charge.succeeded", charge(l, "ch_1", 1000, paid));
    await removeCompanySharing(w.env, "c1");
    w.main.exec(gone ? `DELETE FROM "company" WHERE id = 'c1'` : `UPDATE "company" SET user_id = 'u2' WHERE id = 'c1'`);
    const events = w.q("SELECT * FROM stripe_event").length;
    const fee = { id: "fee_1", object: "application_fee", amount: 100, amount_refunded: 0, currency: "eur", charge: "ch_1", account: "acct_owner" };
    const refund = { id: "re_1", object: "refund", charge: "ch_1", amount: 1000, currency: "eur", status: "succeeded", created: Math.floor(Date.now() / 1000), metadata: {} };
    const back: string[] = [];
    w.stripe.fail = (c) => {
      if (c.path === "/v1/application_fees/fee_1/refunds" && c.method === "POST") return back.push(c.body.get("amount")!), Response.json({ id: "fr_1", object: "fee_refund", amount: 100 });
      if (c.path === "/v1/application_fees/fee_1/refunds") return Response.json({ object: "list", data: [], has_more: false });
      if (c.path === "/v1/application_fees/fee_1") return Response.json(fee);
      if (c.path === "/v1/refunds") return Response.json({ object: "list", data: [refund], has_more: false });
      if (c.path === "/v1/charges/ch_1") return Response.json(charge(l, "ch_1", 1000, { ...paid, amount_refunded: 1000 }));
      return null;
    };
    assert.equal(await w.event("charge.refunded", charge(l, "ch_1", 1000, { ...paid, amount_refunded: 1000 })), 200);
    assert.deepEqual(back, ["100"], "the fee goes back");
    assert.deepEqual(w.q("SELECT refunded FROM stripe_charge WHERE charge_id = 'ch_1'"), gone ? [] : [{ refunded: 1000 }]);
    assert.equal(w.q("SELECT * FROM stripe_event").length, events);
    assert.deepEqual(w.emails.map((e) => String(e.to)), ["ada@owner.example"]);
  }
});

// ---------- The monthly fee check, and half the limit ----------

await test("the monthly check: each company's payments on the shared account are its own month with the brackets once, also over two accounts after it got its own; what comes back goes to the right payments; a deleted company's too; a company without sales nothing", async () => {
  const w = await world();
  const LAST = previousMonth(monthOf(Date.now() / 1000));
  w.env.FEE_TIERS_FROM = LAST;
  await w.owner();
  const [a, b, d] = [await made(w, "c1", link(50000, 2)), await made(w, "c2", link(50000, 2)), await made(w, "c0", link(50000, 2))];
  // As made and sold last month
  const then = monthRange(LAST).start + 86400;
  w.main.exec(`UPDATE stripe_shared_link SET created_at = '${new Date(then * 1000).toISOString()}'`);
  const fees: Record<string, any> = {};
  const sale = (l: any, id: string, cents: number, account: string) => {
    fees["fee_" + id] = { id: "fee_" + id, object: "application_fee", amount: cents / 5, amount_refunded: 0, currency: "eur", charge: "ch_" + id, account, refunds: { object: "list", data: [], has_more: false } };
    (w.accounts[account].objects.charges ||= []).push(charge(l, "ch_" + id, cents, { created: then, livemode: true, application_fee: fees["fee_" + id], balance_transaction: { currency: "eur", amount: cents }, refunds: { object: "list", data: [], has_more: false } }));
  };
  sale(a, "a", 50000, "acct_owner");
  sale(b, "b", 50000, "acct_owner");
  sale(d, "d", 50000, "acct_owner");
  // Someone's tag with another company's link: nobody's
  sale({ company_id: "c1", ref: b.ref }, "x", 90000, "acct_owner");
  w.ownAccount("c1");
  sale({ company_id: "", ref: "" }, "own", 30000, "acct_c1");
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
  await removeCompanySharing(w.env, "c0");
  w.main.exec(`DELETE FROM "company" WHERE id = 'c0'`);
  const r = await runFeeRebates(w.env, at);
  assert.equal(r.errors, 0, JSON.stringify(w.q("SELECT company_id, error FROM stripe_fee_month")));
  assert.deepEqual(w.q("SELECT company_id FROM stripe_fee_month WHERE mode = 'live' ORDER BY company_id").map((x) => x.company_id), ["c0", "c1", "c2"]);
  assert.equal((back.fee_a || 0) + (back.fee_own || 0), 16000 - bracketFee(80000));
  assert.equal(back.fee_b, 10000 - bracketFee(50000));
  assert.equal(back.fee_d, 10000 - bracketFee(50000), "the founder's, although the company is gone");
  assert.equal(back.fee_x, undefined);
  assert.equal(w.q("SELECT * FROM stripe_charge WHERE company_id = 'c0'").length, 0);
});

await test("a payment whose event never came: stripeStatus reads it from the shared account, only the company's own, and it counts for the limit", async () => {
  const w = await world();
  await w.owner();
  const [a, b] = [await made(w, "c1"), await made(w, "c2")];
  w.accounts.acct_owner.objects.charges = [charge(a, "ch_a"), charge(b, "ch_b", 1000), charge({ company_id: "c1", ref: "no" }, "ch_z")];
  forgetChargeReads();
  const s = await w.status("c1");
  assert.equal(s.recentPayments.length, 1);
  assert.equal(s.paymentLinksOnFoundersAccount[0].sold, 1000);
  assert.deepEqual(w.q("SELECT charge_id, company_id FROM stripe_shared_charge"), [{ charge_id: "ch_a", company_id: "c1" }]);
});

await test("half the limit sold: the founder hears once, per company", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1", link(25000, 4));
  await w.event("charge.succeeded", charge(l, "ch_1", 25000));
  assert.equal(w.emails.length, 0);
  await w.event("charge.succeeded", charge(l, "ch_2", 25000));
  await w.event("charge.succeeded", charge(l, "ch_3", 25000));
  assert.equal(w.emails.length, 1);
  assert.match(w.emails[0].text, /It sold €500\.00 of the €1,000\.00/);
});

// ---------- Review: what could go wrong ----------

await test("a company whose own account Stripe paused stays on it: its payments can still be read, it isn't told the founder's account takes over, and it can't start selling there", async () => {
  for (const reason of ["requirements.past_due", "rejected.fraud"]) {
    const w = await world();
    await w.owner();
    w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, details_submitted, disabled_reason, created_at, updated_at) VALUES ('c1', 'live', 'acct_own1', 0, 1, '${reason}', 'x', 'x')`);
    // (the test's own key is none: "not set up" is its own account's answer)
    assert.match((await w.readIt("c1", "/v1/charges")).error, /aren't set up/, reason);
    assert.match((await w.write("c1", "/v1/refunds", { charge: "ch_1" })).error, /aren't set up/, reason);
    assert.match((await w.write("c1", "/v1/payment_links", link(1000, 1))).error, /aren't set up/, reason);
    assert.ok(!/founder's own/.test(JSON.stringify(await w.status("c1"))), reason);
    assert.ok(!(await w.setup("c1", {})).done, reason);
    assert.equal(await startSharing(w.DB, { companyId: "c1", userId: "u1", accountId: "acct_owner" }), false, reason);
  }
});

await test("its own verification on the way while it sells: the founder's account goes on until Stripe is done", async () => {
  const w = await world();
  await w.owner();
  await made(w, "c1", link(1000, 10));
  w.main.exec(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, details_submitted, created_at, updated_at) VALUES ('c1', 'live', 'acct_own1', 0, 1, 'x', 'x')`);
  await made(w, "c1", link(2000, 1));
  assert.match((await w.status("c1")).liveMode, /taking real payments through the founder's own/);
  w.main.exec(`UPDATE stripe_account SET disabled_reason = 'rejected.other' WHERE company_id = 'c1' AND mode = 'live'`);
  assert.match((await w.write("c1", "/v1/payment_links", link(1000, 1))).error, /aren't set up/, "Stripe said no to this company: nothing new on the founder's account");
});

await test("apps get nothing from the founder's account, also not from the cron that sends events again", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1");
  await w.event("charge.succeeded", charge(l, "ch_1"));
  const asked: string[] = [];
  const get = w.env.COMPANY_DO.get;
  w.env.COMPANY_DO.get = (id: string) => ({ ...get(id), fetch: async (r: Request) => (asked.push(new URL(r.url).pathname), Response.json({ targets: [{ app: "shop", env: "production" }] })) });
  await retryStripeDeliveries(w.env, Date.now() + 10 * 60_000);
  assert.deepEqual(asked, []);
  assert.equal(w.q("SELECT * FROM stripe_delivery").length, 0);
});

await test("the confirm was cut off after the box (the company didn't answer): no link, and it isn't kept closed to people for ever", async () => {
  const w = await world();
  await w.owner();
  const asked = await w.write("c1", "/v1/payment_links", link(1000, 10));
  const get = w.env.COMPANY_DO.get;
  w.env.COMPANY_DO.get = (id: string) => ({ ...get(id), mcpLinkCardDecision: async () => { throw new Error("the company didn't answer"); } });
  await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" }).catch(() => null);
  w.env.COMPANY_DO.get = get;
  assert.equal(await isSharing(w.DB, "c1"), true);
  await settleSharedLinks(w.env);
  assert.equal(await isSharing(w.DB, "c1"), true, "a confirm may be running");
  await settleSharedLinks(w.env, Date.now() + 11 * 60_000);
  assert.equal(await isSharing(w.DB, "c1"), false);
});

await test("the page shows everything the link gets, and the sentence at the box is stored as it was shown", async () => {
  const w = await world();
  await w.owner();
  const asked = await w.write("c1", "/v1/payment_links", { ...link(1000, 10), after_completion: { type: "redirect", redirect: { url: "https://elsewhere.example/thanks" } }, inactive_message: "Sold out" });
  const shown = (await w.page(asked.approvalUrl)).html;
  assert.match(shown, /https:\/\/elsewhere\.example\/thanks/);
  assert.match(shown, /Sold out/);
  const box = shown.match(/value="yes"> ([^<]+)</)![1];
  await w.page(asked.approvalUrl, { decision: "approve", mine: "yes" });
  assert.equal(w.q("SELECT confirmed_text FROM stripe_shared_company")[0].confirmed_text, box);
});

await test("the limit when no event comes: a link switched off counts the checkouts that were paid at Stripe, also those still clearing (SEPA)", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1", link(10000, 10));
  w.accounts.acct_owner.objects["checkout/sessions"] = [...Array(7)].map((_, i) => ({ id: "cs_" + i, payment_link: l.link_id, status: "complete", payment_status: i ? "paid" : "unpaid" })).concat([{ id: "cs_open", payment_link: l.link_id, status: "open", payment_status: "unpaid" }]);
  await w.page((await w.write("c1", `/v1/payment_links/${l.link_id}`, { active: false })).approvalUrl, { decision: "approve" });
  assert.equal(await isSharing(w.DB, "c1"), false);
  assert.match((await w.write("c1", "/v1/payment_links", link(90000, 1))).error, /€300\.00 is left/);
});

await test("a link that sold its last one is switched off, with the checkouts other customers still have open; sharing ends by itself", async () => {
  const w = await world();
  await w.owner();
  const l = await made(w, "c1", link(50000, 2));
  w.accounts.acct_owner.objects["checkout/sessions"] = [{ id: "cs_1", payment_link: l.link_id, status: "open" }];
  await w.event("charge.succeeded", charge(l, "ch_1", 50000));
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, true);
  await w.event("charge.succeeded", charge(l, "ch_2", 50000));
  assert.equal(w.accounts.acct_owner.objects.payment_links[0].active, false);
  assert.equal(w.accounts.acct_owner.objects["checkout/sessions"][0].status, "expired");
  assert.equal(await isSharing(w.DB, "c1"), false);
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
    assert.equal(await startSharing(w.DB, { companyId: "c1", userId: "u1", accountId: "acct_owner" }), false, name);
    w.main.exec(`INSERT INTO stripe_shared_company (company_id, account_id, user_id, confirmed_at) VALUES ('c1', 'acct_owner', 'u1', 'x')`);
    assert.ok(!(await accept(w)), name);
    assert.deepEqual([w.q(`SELECT user_id FROM "company" WHERE id = 'c1'`), w.q("SELECT * FROM company_member")], before, name);
    w.main.exec(`UPDATE stripe_shared_company SET ended_at = 'x'`);
    assert.ok(await accept(w), name + " afterwards");
  }
});

await test("moved to its own account when events are missing or a payment is still clearing: what Stripe counts is sold, the new link sells only the rest; all sold: no new link", async () => {
  const w = await world();
  await w.owner();
  const [a, b] = [await made(w, "c1", link(1000, 10)), await made(w, "c1", link(500, 1, "Last one"))];
  const done = (l: any, i: number) => ({ id: `cs_${l.ref}_${i}`, payment_link: l.link_id, status: "complete", payment_status: i ? "paid" : "unpaid" });
  w.accounts.acct_owner.objects["checkout/sessions"] = [done(a, 0), done(a, 1), done(a, 2), done(b, 0)];
  w.ownAccount("c1");
  await giveOwnAccounts(w.env);
  assert.deepEqual(w.accounts.acct_c1.objects.payment_links.map((l: any) => l.sent.get("restrictions[completed_sessions][limit]")), ["7"]);
  assert.equal(await isSharing(w.DB, "c1"), false);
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
