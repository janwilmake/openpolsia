// Checks for a person in the team who pays for a company (TEAM_PAYER;
// src/capabilities/payments/payer.ts, payer-of.ts, payer-routes.ts,
// wallet.ts settle): node scripts/check.mjs payer. The real worker and the
// real CompanyDO with its apps on Node's SQLite, every migration applied;
// Stripe and Resend faked (no network).
// Covered: off and before migration 0122 nothing differs; who may give and
// take the right, and that it charges nobody; accepting only by the person
// themselves (session, CSRF, no tool); the right taken back while the page
// is open; two at once; the switch in the middle of a month, at a booking
// and at a month's end, cut off halfway and tried again: no usage twice, to
// nobody or backwards; their limit and the owner's apart; the owner's 7
// days, the pause after, a payer who comes back; a declined card, an empty
// wallet, an owner without a card; a payer with companies of their own;
// removed and invited again; handover, a company's and either account's
// deletion; nothing of the one's money in what the other sees (pages, tool
// answers, export, emails).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeStorage } from "./app-fakes";
import { companyStripe } from "../src/capabilities/payments/company-stripe";
import worker from "../src/worker";
import { CompanyDO } from "../src/platform/company-do";
import { reached } from "./no-network";
import { accountStripe, buildExport, deleteAccount } from "../src/platform/account";
import { deleteCompanyEverything } from "../src/platform/companies";
import { accountTools } from "../src/mcp/mcp-account";
import { afterTransfer } from "../src/mcp/mcp-members";
import { completeTransfer } from "../src/platform/handover";
import { forgetPaidAccounts, isPaidCompany } from "../src/platform/paid-limits";
import { monthOf } from "../src/platform/usage";
import { creditPayment, drawHold, walletNumbers } from "../src/capabilities/payments/wallet";
import { rechargeFailed, walletStripe } from "../src/capabilities/payments/wallet-stripe";
import { forgetPayerTables, payerOf } from "../src/capabilities/payments/payer-of";
import { acceptPayer, payerSweep, priceWords } from "../src/capabilities/payments/payer";

const ROOT = process.env.OP_ROOT || process.cwd();
const ORIGIN = "https://openpolsia.com";
const SECRET = "test-better-auth-secret-0123456789abcdef";
const DAY = 86_400_000;
const M = 1_000_000;
let passed = 0;
let failed = 0;
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n  " + String((e as Error)?.stack || e).split("\n").slice(0, 9).join("\n  "));
  } finally {
    shift = 0;
  }
}

// ---------- D1 on Node's SQLite ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a instanceof Date ? a.toISOString() : a);
function d1(db: DatabaseSync, fail: { when: RegExp | null }): D1Database {
  const stmt = (q: string, args: any[] = []): any => {
    const run = () => {
      if (fail.when?.test(q)) throw new Error("D1_ERROR: D1 DB is overloaded.");
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) {
        const r = db.prepare(q).run(...args);
        return { results: [] as any[], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      }
      const results = (db.prepare(q).all(...args) as any[]).map((r) => ({ ...r }));
      return { results, success: true, meta: { changes: results.length, last_row_id: 0 } };
    };
    return {
      bind: (...a: unknown[]) => stmt(q, a.map(conv)),
      first: async (col?: string) => {
        const r = run().results[0];
        return !r ? null : col ? r[col] : r;
      },
      all: async () => run(),
      run: async () => run(),
      _run: run
    };
  };
  return {
    prepare: (q: string) => stmt(q),
    batch: async (list: any[]) => {
      db.exec("BEGIN");
      try {
        const out = list.map((s) => s._run());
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

// ---------- The outside, faked ----------

const mails: { to: string; subject: string; text: string }[] = [];
let mailDown = false;
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url === "https://api.resend.com/emails") {
    if (mailDown) return Response.json({ message: "down" }, { status: 500 });
    const b = JSON.parse(String(init?.body));
    mails.push({ to: b.to[0] ?? b.to, subject: b.subject, text: b.text });
    return Response.json({ id: "em_" + mails.length });
  }
  throw new Error("no network in checks: " + url);
}) as typeof fetch;
accountStripe.endPlan = async () => "none";
accountStripe.invoices = async () => [];
/** The emails about who pays (not the budget's own: usage, the wallet) */
const about = () => mails.filter((m) => !/free usage is used up|wallet credit now pays|apps are paused|[Aa]uto-recharge|card was declined|wallet is low/.test(m.subject));
const topUps: any[] = [];
walletStripe.customer = async (_e, userId) => "cus_" + userId;
walletStripe.topUpSession = async (_e, o) => (topUps.push(o), "https://checkout.stripe.com/c/pay/test");
let declined = new Set<string>();
walletStripe.recharge = async (_e, o) => {
  if (declined.has(o.userId)) throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", code: "card_declined" });
  return { id: "pi_" + crypto.randomUUID(), status: "succeeded", amount_received: o.cents, currency: "usd", customer: o.customer, payment_method: o.paymentMethod, metadata: { op_kind: "wallet_recharge", user_id: o.userId, credit_cents: String(o.cents), claim: o.key } } as any;
};

// ---------- One world: people, companies, the real DOs ----------

const USERS: [string, string, string][] = [
  ["olive", "olive@owner.example", "Olive"],
  ["pete", "pete@payer.example", "Pete"],
  ["mia", "mia@member.example", "Mia"],
  ["zed", "zed@else.example", "Zed"],
  ["nora", "nora@new.example", "Nora"]
];
const OWNER_SECRETS = ["OWNERCARD", "Ownerside", "ownerside"];
const PAYER_SECRETS = ["PAYERCARD", "Petes Own", "petes-own"];

async function world(o: { on?: boolean; migrated?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  const dir = join(ROOT, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) if (o.migrated !== false || f !== "0122_company_payer.sql") db.exec(readFileSync(join(dir, f), "utf8"));
  const at = new Date(realNow() - 40 * DAY).toISOString();
  for (const [id, email, name] of USERS) db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).run(id, name, email, at, at);
  const co = (id: string, user: string, name: string, slug: string) => db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, ?, ?, ?, 'manual', ?, 1)`).run(id, user, name, slug, at);
  co("c1", "olive", "Acme", "acme");
  co("c2", "olive", "Ownerside Co", "ownerside");
  co("c3", "pete", "Petes Own", "petes-own");
  for (const [u, r] of [["pete", "member"], ["mia", "admin"]]) db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', ?, ?, ?)`).run(u, r, at);
  db.prepare(`INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok) VALUES ('r1', 'cron', ?, ?, 1)`).run(new Date(realNow() + 400 * DAY).toISOString(), new Date(realNow() + 400 * DAY).toISOString());
  const fail = { when: null as RegExp | null };
  const DB = d1(db, fail);
  const dos = new Map<string, any>();
  const down = new Set<string>();
  const waits: Promise<unknown>[] = [];
  const env: any = {
    DB,
    COMPANY_DO: { idFromName: (n: string) => n, get: (id: string) => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async (...a: any[]) => (down.has(id) ? Promise.reject(new Error("DO away")) : company(id)[k as string](...a))) }) },
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    RESEND_API_KEY: "re_test",
    STRIPE_SECRET_KEY: "sk_test_x",
    RECONCILE_OK: "true",
    TEAM_PAYER: o.on === false ? "" : "true"
  };
  const storages = new Map<string, any>();
  /** The company's real DO (again after a restart: nothing in memory) */
  const company = (id: string): any => {
    if (dos.has(id)) return dos.get(id);
    const d: any = new (class extends (CompanyDO as any) {} as any)();
    let st = storages.get(id);
    if (!st) {
      storages.set(id, (st = fakeStorage()));
      const row = db.prepare(`SELECT c.slug, u.email FROM "company" c JOIN "user" u ON u.id = c.user_id WHERE c.id = ?`).get(id) as any;
      st.kv.set("companyId", id);
      st.kv.set("slug", row?.slug);
      st.kv.set("userEmail", row?.email);
    }
    d.ctx = { storage: st, waitUntil: (p: Promise<unknown>) => void waits.push(p), id: { toString: () => id }, facets: {} };
    d.env = env;
    d.hasApps = () => true;
    d.stopObjects = () => {};
    void d.apps;
    d.apps.stopObjects = async () => {};
    dos.set(id, d);
    return d;
  };
  for (const id of ["c1", "c2", "c3"]) await company(id).ensureInit?.();
  const settle = async () => {
    for (let i = 0; i < 10 && waits.length; i++) await Promise.all(waits.splice(0).map((p) => p.catch(() => {})));
  };
  const card = (user: string, usd: number, label: string) => {
    db.prepare(`INSERT INTO wallet (user_id, auto_on, payment_method_id, card_label, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET auto_on = 1, payment_method_id = excluded.payment_method_id, card_label = excluded.card_label, recharge_failed_at = NULL`).run(user, "pm_" + user, label, at, at);
    db.prepare(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET stripe_customer_id = excluded.stripe_customer_id`).run(user, "cus_" + user);
    return usd ? creditPayment(DB, { userId: user, kind: "topup", cents: usd * 100, paymentIntent: "pi_" + crypto.randomUUID() }) : null;
  };
  const q = (sql: string, ...a: any[]) => (db.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
  /** The company's apps used this much more (rows written: $1 a million) and its budget was looked at */
  const use = async (id: string, usd: number) => {
    const apps = company(id).apps;
    // (in steps, as requests come: each looks at the budget first)
    for (let left = usd; left > 1e-9; left -= 0.25) {
      apps.usage.add("shop", { rows_written: Math.round(Math.min(left, 0.25) * 1e6) }, Date.now());
      await apps.usageStatus(true);
      await settle();
    }
    return apps.usageStatus(true);
  };
  const book = async (id: string) => {
    const apps = company(id).apps;
    await apps.wallet.book(Date.now(), (m: string, inc: number) => apps.usage.costOf(m, false, Date.now(), inc), 0, false);
  };
  const spent = (user: string, id = "c1") => Number(q(`SELECT COALESCE(-SUM(amount_micros), 0) AS n FROM wallet_ledger WHERE user_id = ? AND company_id = ? AND kind = 'spend'`, user, id)[0].n) / M;
  const free = (user: string) => Number(q(`SELECT COALESCE(SUM(used_micros), 0) AS n FROM allowance_month WHERE user_id = ?`, user)[0]?.n) / M;

  // --- Signed-in pages and connections ---
  const cookies = new Map<string, string>();
  const cookie = async (userId: string) => {
    if (cookies.has(userId)) return cookies.get(userId)!;
    const token = "sess_" + userId + "_" + crypto.randomUUID().replace(/-/g, "");
    db.prepare(`INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES (?, ?, ?, ?, ?, ?)`).run(crypto.randomUUID(), new Date(realNow() + 60 * DAY).toISOString(), token, new Date().toISOString(), new Date().toISOString(), userId);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)))));
    const c = `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
    cookies.set(userId, c);
    return c;
  };
  const raw = async (path: string, init: RequestInit = {}) => {
    const req = new Request(path.startsWith("http") ? path : ORIGIN + path, { redirect: "manual", ...init });
    req.headers.set("cf-connecting-ip", "203.0.113.9");
    const res = await worker.fetch(req, env, { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as any);
    await settle();
    return res;
  };
  const get = async (user: string, path: string) => {
    const res = await raw(path, { headers: { cookie: await cookie(user) } });
    return { status: res.status, location: res.headers.get("location") || "", html: await res.text() };
  };
  const post = async (user: string | null, path: string, form: Record<string, string>, site = "same-origin") => {
    const res = await raw(path, { method: "POST", headers: { ...(user ? { cookie: await cookie(user) } : {}), "sec-fetch-site": site, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
    return { status: res.status, location: res.headers.get("location") || "", html: await res.text() };
  };
  const tokens = new Map<string, string>();
  const tool = async (user: string, name: string, args: Record<string, unknown> = {}) => {
    if (!tokens.has(user)) {
      const token = "opat_" + crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "").slice(0, 11);
      db.prepare(`INSERT INTO mcp_grant (id, user_id, company_id, preset, client_id, client_name, created_at) VALUES (?, ?, NULL, 'full', 'cl', 'Claude', ?)`).run("g_" + user, user, at);
      db.prepare(`INSERT INTO mcp_token (token_hash, kind, grant_id, client_id, resource, expires_at, created_at) VALUES (?, 'access', ?, 'cl', ?, ?, ?)`).run(createHash("sha256").update("mcp:" + token).digest("hex"), "g_" + user, ORIGIN + "/mcp", realNow() + 400 * DAY, realNow());
      tokens.set(user, token);
    }
    const res = await raw("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${tokens.get(user)}`, "content-type": "application/json", accept: "application/json", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })
    });
    const r = (await res.json()) as any;
    assert.ok(r.result, JSON.stringify(r));
    const text = r.result.content[0].text;
    let data: any;
    try {
      data = JSON.parse(text);
    } catch {
      data = { text };
    }
    return { isError: !!r.result.isError, data, text };
  };
  const rightOf = (user: string) => q(`SELECT billing_right AS r FROM company_member WHERE company_id = 'c1' AND user_id = ?`, user)[0]?.r as string;
  const give = (user: string) => post("olive", "/pay/c1", { op: "give", user });
  const accept = (user: string, limit = "20", right = rightOf(user)) => post(user, "/pay/c1", { op: "accept", right, limit });
  const restart = (id: string) => dos.delete(id);
  const payer = async () => (await payerOf(env, "c1"))!;
  return { db, DB, env, fail, down, company, restart, settle, card, q, use, book, spent, free, raw, get, post, tool, rightOf, give, accept, payer, at };
}
type World = Awaited<ReturnType<typeof world>>;
async function fresh(o: { on?: boolean; migrated?: boolean } = {}): Promise<World> {
  forgetPayerTables();
  forgetPaidAccounts();
  mails.length = 0;
  topUps.length = 0;
  declined = new Set();
  mailDown = false;
  const w = await world(o);
  w.env.x = 1;
  return w;
}
/** Olive and Pete have cards; Pete pays for Acme ($20 a month) */
async function paying(limit = "20") {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  await w.give("pete");
  assert.equal((await w.accept("pete", limit)).location, "/pay/c1?done=on");
  mails.length = 0;
  return w;
}
const near = (a: number, b: number, what: string, by = 0.011) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} is not ${b}`);
const none = (text: string, words: string[], what: string) => {
  for (const w of words) assert.ok(!text.includes(w), `${what} shows ${w}`);
};

// ---------- Off, and before the migration ----------

for (const [name, o] of [["off", { on: false }], ["on, before migration 0122", { migrated: false }], ["off, before migration 0122", { on: false, migrated: false }]] as const) {
  // A deleted account's card is taken off its customer
companyStripe.detach = async () => undefined;
await test(`${name}: the owner pays as now; no page, no Team card, no tool field; the sweep does nothing`, async () => {
    const w = await fresh(o);
    await w.card("olive", 50, "visa OWNERCARD");
    const s = await w.use("c1", 5);
    assert.deepEqual([s.reached, s.stop], [false, null]);
    await w.book("c1");
    near(w.spent("olive"), 3, "above the free $2");
    near(w.free("olive"), 2, "the free $2");
    assert.equal((await w.get("pete", "/pay/c1")).status, 404);
    assert.equal((await w.get("olive", "/pay/c1")).status, 404);
    assert.equal((await w.post("olive", "/pay/c1", { op: "give", user: "pete" })).status, 404);
    const page = await w.get("olive", "/dashboard/acme");
    assert.equal(page.status, 200);
    assert.ok(!page.html.includes("Let them pay"));
    assert.deepEqual(await payerSweep(w.env), { ended: 0, paused: 0 });
    const r = await w.tool("olive", "members", { action: "role", email: "pete@payer.example", billing: true, company: "acme" });
    assert.equal(r.isError, true, r.text);
    assert.equal((await w.tool("olive", "members", { company: "acme" })).data.paidBy, undefined);
    assert.equal(about().length, 0);
  });
}
await test("the members tool: the same text while off; on: a billing field; never for ChatGPT", () => {
  const of = (...a: [boolean?, boolean?]) => accountTools(...a).find((t) => t.name === "members")!;
  assert.deepEqual(of(false), of(false, false));
  assert.ok(!JSON.stringify(of(false, false)).includes("billing true"));
  assert.match(of(false, true).description!, /Nobody can accept for them, you neither/);
  assert.ok((of(false, true).inputSchema as any).properties.billing);
  assert.ok(!JSON.stringify(of(true, true)).includes("billing true"));
});

// ---------- The right ----------

await test("the right: only the owner gives it, on the page or by their AI; an email with the page; it charges nobody and changes nobody's bill", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  // An admin, a member, a stranger: no
  assert.equal((await w.post("mia", "/pay/c1", { op: "give", user: "mia" })).status, 403);
  assert.equal((await w.post("zed", "/pay/c1", { op: "give", user: "zed" })).status, 404);
  assert.equal((await w.post(null, "/pay/c1", { op: "give", user: "pete" })).status, 401);
  assert.equal((await w.post("olive", "/pay/c1", { op: "give", user: "pete" }, "cross-site")).status, 403, "another site's form");
  const mia = await w.tool("mia", "members", { action: "role", email: "pete@payer.example", billing: true, company: "acme" });
  assert.match(mia.data.error, /Only the owner/);
  assert.match((await w.tool("mia", "members", { action: "invite", email: "x@new.example", billing: true, company: "acme" })).data.error, /Only the owner/);
  assert.ok(!w.rightOf("pete") && !w.rightOf("mia"));
  // Someone who isn't in the team
  await w.post("olive", "/pay/c1", { op: "give", user: "zed" });
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_member WHERE billing_right IS NOT NULL`)[0].n, 0);
  assert.equal(mails.length, 0);
  const page = await w.get("olive", "/dashboard/acme");
  assert.match(page.html, /id="team"/);
  assert.equal(page.html.split("Let them pay").length - 1, 2, "one button per person");
  const g = await w.give("pete");
  assert.equal(g.location, "/dashboard/acme#team");
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, "pete@payer.example");
  assert.match(mails[0].text, /https:\/\/openpolsia\.com\/pay\/c1\b/);
  assert.match(mails[0].text, /Nothing is charged before you accept/);
  assert.match((await w.get("olive", "/dashboard/acme")).html, /may pay<form[^>]*>.*?Take back/);
  assert.match((await w.get("pete", "/dashboard/acme")).html, /href="\/pay\/c1">Pay for it</);
  assert.ok(!(await w.get("mia", "/dashboard/acme")).html.includes("/pay/c1"));
  await w.use("c1", 3);
  await w.book("c1");
  assert.equal((await w.payer()).userId, "olive");
  assert.equal(w.spent("pete") + w.free("pete"), 0);
  near(w.spent("olive") + w.free("olive"), 3, "the owner paid");
  // By the AI: the same, and taken back
  const r = await w.tool("olive", "members", { action: "role", email: "mia@member.example", billing: true, company: "acme" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.data.note, /You pay until they accept there themselves/);
  assert.equal(mails.at(-1)!.to, "mia@member.example");
  const list = await w.tool("olive", "members", { company: "acme" });
  assert.equal(list.data.paidBy, "olive@owner.example");
  assert.deepEqual([...list.data.billing].sort(), ["mia@member.example", "pete@payer.example"]);
  // (As text: an AI client with a tool list from before billing)
  assert.match((await w.tool("olive", "members", { action: "role", email: "mia@member.example", billing: "no", company: "acme" })).data.error, /billing: true or false/);
  assert.equal((await w.tool("olive", "members", { action: "role", email: "mia@member.example", billing: "false", company: "acme" })).isError, false);
  assert.equal(w.rightOf("mia"), null);
  assert.equal(w.q(`SELECT role FROM company_member WHERE user_id = 'mia'`)[0].role, "admin", "the role as it was");
  assert.match((await w.tool("olive", "members", { action: "role", email: "olive@owner.example", billing: true, company: "acme" })).data.error, /owner/);
});

// ---------- Accepting ----------

await test("accepting: only the person themselves, signed in, on this site, with the right and a card that charges by itself", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  const out = await w.raw("/pay/c1");
  assert.equal(out.status, 302);
  assert.match(out.headers.get("location")!, /next=%2Fpay%2Fc1/);
  assert.equal((await w.get("zed", "/pay/c1")).status, 404);
  assert.equal((await w.get("zed", "/pay/nothing")).status, 404);
  const no = await w.get("pete", "/pay/c1");
  assert.equal(no.status, 403);
  await w.give("pete");
  // The card first: Stripe's page, the card saved, back here
  const first = await w.get("pete", "/pay/c1");
  assert.equal(first.status, 200);
  assert.match(first.html, /1\. Your card/);
  assert.ok(!first.html.includes('value="accept"'));
  assert.equal((await w.accept("pete")).location, "/pay/c1?problem=card");
  const pay = await w.post("pete", "/pay/c1", { op: "card", amount: "10" });
  assert.match(pay.location, /^https:\/\/checkout\.stripe\.com\//);
  assert.deepEqual([topUps[0].userId, topUps[0].saveCard, topUps[0].returnUrl, topUps[0].cents], ["pete", true, "https://openpolsia.com/pay/c1", 1000]);
  const wait = await w.get("pete", "/pay/c1?wallet=topped-up");
  assert.match(wait.html, /http-equiv="refresh"/);
  await w.card("pete", 10, "visa PAYERCARD");
  // A card without auto-recharge: one click
  w.db.exec(`UPDATE wallet SET auto_on = 0 WHERE user_id = 'pete'`);
  assert.match((await w.get("pete", "/pay/c1")).html, /value="auto"/);
  assert.equal((await w.accept("pete")).location, "/pay/c1?problem=card");
  await w.post("pete", "/pay/c1", { op: "auto" });
  const ready = await w.get("pete", "/pay/c1");
  assert.match(ready.html, /I'll pay for Acme/);
  assert.match(ready.html, new RegExp(`name="right" value="${w.rightOf("pete")}"`));
  // Not by another: the owner, an admin without the right, with Pete's right id, another site, nobody signed in
  const right = w.rightOf("pete");
  await w.post("olive", "/pay/c1", { op: "accept", right, limit: "20", user: "pete" });
  await w.accept("mia", "20", right);
  assert.equal((await w.post("pete", "/pay/c1", { op: "accept", right, limit: "20" }, "cross-site")).status, 403);
  assert.equal((await w.post(null, "/pay/c1", { op: "accept", right, limit: "20" })).status, 401);
  assert.equal((await w.get("pete", `/pay/c1?op=accept&right=${right}&limit=20`)).status, 200, "a link only shows the page");
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer`)[0].n, 0);
  for (const bad of ["", "0", "0.5", "-5", "abc", "100000"]) assert.equal((await w.accept("pete", bad)).location, "/pay/c1?problem=limit", bad);
  assert.equal((await w.accept("pete", "25", "made-up")).location, "/pay/c1?problem=right");
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer`)[0].n, 0);
  mails.length = 0;
  assert.equal((await w.accept("pete", "25")).location, "/pay/c1?done=on");
  const row = w.q(`SELECT * FROM company_payer`)[0];
  assert.deepEqual([row.user_id, row.owner_id, row.limit_cents, row.ended_at], ["pete", "olive", 2500, null]);
  assert.ok(row.told_at, "the company knows");
  assert.match(row.accepted_text, /Not domains, phone numbers, ads/);
  assert.match(row.accepted_text, /Price: at cost, \+ 10% from 21 December 2026\. The first \$2 a month is free, once for this and your own companies together/);
  for (const t of [ready.html, mails.find((m) => m.to === "pete@payer.example")!.text]) assert.match(t, /at cost, \+ 10% from 21 December 2026/);
  assert.equal(priceWords({ USAGE_MARKUP_FROM: "2026-01-01T00:00:00Z" }), "cost + 10%");
  assert.equal((await w.payer()).userId, "pete");
  assert.deepEqual(mails.map((m) => m.to).sort(), ["olive@owner.example", "pete@payer.example"]);
  await w.accept("pete", "900");
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer`)[0].n, 1, "clicked twice: once");
  assert.equal((await w.payer()).limitCents, 2500);
});

await test("no other way in: acceptPayer is called by the page only, and no tool names it", () => {
  const files = readdirSync(join(ROOT, "src"), { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
  const calls = files.filter((f) => /\bacceptPayer\(/.test(readFileSync(join(ROOT, "src", f), "utf8")));
  assert.deepEqual(calls.sort(), ["capabilities/payments/payer-routes.ts", "capabilities/payments/payer.ts"]);
});

await test("the right taken back (and given again) while the page is open: the old page's click charges nobody", async () => {
  const w = await fresh();
  await w.card("pete", 50, "visa PAYERCARD");
  await w.give("pete");
  const old = w.rightOf("pete");
  await w.post("olive", "/pay/c1", { op: "take", user: "pete" });
  assert.equal((await w.accept("pete", "20", old)).status, 403);
  await w.give("pete");
  assert.notEqual(w.rightOf("pete"), old);
  assert.equal((await w.accept("pete", "20", old)).location, "/pay/c1?problem=right");
  assert.equal((await w.payer()).userId, "olive");
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer`)[0].n, 0);
});

await test("two accept at once: one of them pays, the other is told; the team's list says who", async () => {
  const w = await fresh();
  await w.card("pete", 50, "visa PAYERCARD");
  await w.card("mia", 50, "visa MIACARD");
  await w.give("pete");
  await w.give("mia");
  const of = (id: string, email: string) => acceptPayer(w.env, { companyId: "c1", user: { id, email }, rightId: w.rightOf(id), limitCents: 2000 });
  const r = await Promise.all([of("pete", "pete@payer.example"), of("mia", "mia@member.example")]);
  assert.deepEqual([...r].sort(), ["ok", "taken"]);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer WHERE ended_at IS NULL`)[0].n, 1);
  const who = r[0] === "ok" ? "pete" : "mia";
  const other = who === "pete" ? "mia" : "pete";
  assert.equal((await w.payer()).userId, who);
  assert.equal((await w.accept(other)).location, "/pay/c1?problem=taken");
  const page = await w.get(other, "/pay/c1");
  assert.match(page.html, /Someone else in the team pays/);
  none(page.html, ["PAYERCARD", "MIACARD"], "the other's page");
  assert.match((await w.tool("mia", "members", { company: "acme" })).data.paidBy, new RegExp("^" + who));
});

// ---------- The money ----------

await test("the switch in the middle of a month: what was used before is the owner's, from then on the payer's; nothing twice, to nobody or backwards", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  await w.use("c1", 7); // $2 free, $5 of the wallet, not booked yet
  await w.give("pete");
  await w.accept("pete", "20");
  near(w.spent("olive"), 5, "booked to the owner when Pete took over");
  assert.equal(w.spent("pete"), 0, "nothing backwards");
  assert.equal((await walletNumbers(w.DB, "olive")).reserved, 0, "the owner's hold is back");
  const s = await w.use("c1", 6);
  assert.equal(s.reached, false);
  await w.book("c1");
  near(w.free("pete"), 2, "Pete's own free $2 first");
  near(w.spent("pete"), 4, "then his wallet");
  near(w.spent("olive"), 5, "the owner no more");
  near(w.spent("olive") + w.free("olive") + w.spent("pete") + w.free("pete"), 13, "all of it, once");
  // A restart, the hourly mirror and more bookings change nothing
  w.restart("c1");
  for (let i = 0; i < 3; i++) {
    await w.company("c1").appPayerChanged();
    await w.book("c1");
  }
  near(w.spent("olive") + w.spent("pete"), 9, "still once");
  assert.equal((await w.company("c1").apps.usageStatus(true)).reached, false);
});

await test("back and forth in one month: each pays their own part; what the payer spent before counts against their limit", async () => {
  const w = await paying("5");
  await w.use("c1", 6); // $2 free, $4
  await w.post("pete", "/pay/c1", { op: "stop" });
  near(w.spent("pete"), 4, "Pete's part");
  await w.use("c1", 5); // Olive: $2 free, $3
  await w.accept("pete", "5");
  near(w.spent("olive"), 3, "Olive's part");
  const s = await w.use("c1", 3); // Pete has $1 of his $5 left
  assert.deepEqual([s.reached, s.stop], [true, "cap"]);
  await w.book("c1");
  near(w.spent("pete"), 5, "never above his limit");
  near(w.spent("olive"), 3, "Olive as before");
});

await test("a reached limit is no failure: the apps wait, the payer stays; raising it goes on at once; the owner's own limit stays apart", async () => {
  const w = await paying("3");
  const s = await w.use("c1", 8);
  assert.deepEqual([s.reached, s.stop], [true, "cap"]);
  await payerSweep(w.env);
  assert.equal((await w.payer()).userId, "pete");
  const owner = mails.filter((m) => m.to === "olive@owner.example").at(-1)!;
  const payer = mails.filter((m) => m.to === "pete@payer.example").at(-1)!;
  assert.match(owner.subject, /paused/);
  assert.match(owner.text, /pete@payer\.example pays for it and knows/);
  none(owner.text, ["limit", "wallet", "credit"], "the owner's email");
  assert.match(payer.text, /Your limit for it is reached \(\$3\.00 a month\)\. *\n\nRaise it: https:\/\/openpolsia\.com\/pay\/c1/);
  assert.equal((await w.post("pete", "/pay/c1", { op: "limit", limit: "30" })).location, "/pay/c1?done=limit");
  assert.equal((await w.company("c1").apps.usageStatus()).reached, false);
  assert.equal((await w.post("mia", "/pay/c1", { op: "limit", limit: "900" })).status, 403);
  assert.equal((await w.payer()).limitCents, 3000);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM wallet_company WHERE company_id = 'c1'`)[0].n, 0, "the owner's limit untouched");
});

await test("the switch cut off halfway (D1 fails after the booking; the company unreachable): tried again, all of it once", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  await w.use("c1", 7);
  await w.give("pete");
  w.fail.when = /SET user_id = \?4, held_micros = booked_micros/;
  await w.accept("pete", "20");
  near(w.spent("olive"), 5, "booked before it failed");
  assert.equal(w.q(`SELECT user_id FROM wallet_month WHERE company_id = 'c1'`)[0].user_id, "olive");
  w.fail.when = null;
  await w.use("c1", 4);
  await w.book("c1");
  near(w.spent("olive"), 5, "the owner once", 0.3);
  near(w.spent("olive") + w.free("olive") + w.spent("pete") + w.free("pete"), 11, "all of it once");
  // The company couldn't be told: the sweep does
  const x = await fresh();
  await x.card("olive", 50, "visa OWNERCARD");
  await x.card("pete", 50, "visa PAYERCARD");
  await x.use("c1", 4);
  await x.give("pete");
  x.down.add("c1");
  assert.equal((await x.accept("pete", "20")).location, "/pay/c1?done=on");
  assert.equal(x.q(`SELECT told_at FROM company_payer`)[0].told_at, null);
  x.down.clear();
  await payerSweep(x.env);
  assert.ok(x.q(`SELECT told_at FROM company_payer`)[0].told_at);
  near(x.spent("olive"), 2, "the owner's part");
  await x.use("c1", 3);
  await x.book("c1");
  near(x.spent("pete") + x.free("pete"), 3, "Pete's part");
});

await test("a booking that fails halfway and runs again, and two at once: booked once", async () => {
  const w = await paying();
  await w.use("c1", 6);
  w.fail.when = /SET booked_micros/;
  await w.book("c1");
  assert.equal(w.spent("pete"), 0, "the batch is all or nothing");
  w.fail.when = null;
  await Promise.all([w.book("c1"), w.book("c1")]);
  await w.book("c1");
  near(w.spent("pete"), 4, "once");
});

/** The old plans went on 18 Dec 2026. Acme used `usd` this month under
 *  Olive's, $50 included, as the company noted it then; not looked at since */
function underPlan(w: World, usd: number, month = monthOf(Date.now())) {
  const { usage } = w.company("c1").apps;
  if (usd) usage.add("shop", { rows_written: Math.round(usd * 1e6) }, Date.now());
  usage.setWalletValue(`included:${month}`, "50");
  usage.setWalletValue(`included_plan:${month}`, "1");
}

await test("the owner's old plan ended in the month: what was used under it costs the payer nothing, nor their free $2; after that they pay as usual", async () => {
  for (const when of ["after the first look", "before it"]) {
    const w = await fresh();
    await w.card("olive", 50, "visa OWNERCARD");
    await w.card("pete", 50, "visa PAYERCARD");
    underPlan(w, 40);
    if (when === "after the first look") await w.company("c1").apps.usageStatus(true);
    await w.give("pete");
    await w.accept("pete", "50");
    let s = await w.use("c1", 0.25);
    assert.equal(s.included < 3, true, "no plan");
    assert.equal(s.reached, false);
    await w.book("c1");
    near(w.spent("pete"), 0, "the payer's wallet");
    assert.ok(w.free("pete") <= 1, "their free $2 is kept: " + w.free("pete"));
    assert.equal(w.spent("olive"), 0, "nor the owner's");
    s = await w.use("c1", 5);
    w.company("c1").apps.usage.setWalletValue("booked_day", null);
    await w.book("c1");
    near(w.spent("pete") + w.free("pete"), 5, "from then on", 0.26);
    const paid = w.spent("pete") + w.free("pete");
    w.restart("c1");
    await w.company("c1").appPayerChanged();
    w.company("c1").apps.usage.setWalletValue("booked_day", null);
    await w.book("c1");
    near(w.spent("pete") + w.free("pete"), paid, "once");
  }
});

await test("what was used under a plan is set aside once, only where one was noted", async () => {
  const w = await paying();
  const { wallet, usage } = w.company("c1").apps;
  let cost = 50;
  const look = (included: number) => {
    wallet.keepIncluded(m, included, () => cost);
    wallet.noteIncluded(m, included);
    return wallet.skipUsd(m);
  };
  let m = "2020-01";
  underPlan(w, 0, m);
  usage.setWalletValue(`included:${m}`, "60");
  assert.equal(look(0), 50, "it ended");
  cost = 51;
  assert.equal(look(1), 50, "a draw of the free amount");
  assert.equal(look(0), 50, "no plan to end");
  m = "2020-02";
  look(60);
  assert.equal(look(0), 0, "never had one");
});

await test("under a cent when someone else takes over: the owner pays nothing for it, also with a hold; nor does the new payer once the month passes a cent", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  for (const who of ["olive", "pete"]) w.db.prepare("INSERT OR REPLACE INTO allowance_month (user_id, month, used_micros, updated_at) VALUES (?, ?, 2000000, '')").run(who, monthOf(Date.now()));
  await w.use("c1", 0.006);
  // (a hold from before a cent a month was free)
  await drawHold(w.env.DB, "c1", monthOf(Date.now()), 200_000);
  await w.company("c1").apps.walletChanged();
  await w.give("pete");
  await w.accept("pete", "20");
  const s = await w.use("c1", 0.5);
  assert.equal(s.reached, false);
  w.company("c1").apps.usage.setWalletValue("booked_day", null);
  await w.book("c1");
  assert.equal(w.spent("olive"), 0);
  near(w.spent("pete"), 0.5, "only what was used after they took over", 0.001);
});

// ---------- The owner's own old plan ended; nobody else pays (TEAM_PAYER off) ----------

/** Acme used `usd` under Olive's old plan (underPlan), then is looked at */
async function planEnded(usd: number, o: { card?: boolean; before?: (w: World) => unknown } = {}) {
  const w = await fresh({ on: false });
  if (o.card !== false) await w.card("olive", 50, "visa OWNERCARD");
  else w.db.exec(`INSERT INTO v3_grandfather (company_id, at) VALUES ('c1', '${w.at}')`);
  await o.before?.(w);
  underPlan(w, usd);
  const book = async () => {
    w.company("c1").apps.usage.setWalletValue("booked_day", null);
    await w.book("c1");
  };
  return { ...w, book, first: (await w.company("c1").apps.usageStatus(true)) as any };
}

await test("the owner's plan ends mid-month: charged only for use after it, the free $2 first; the numbers say so", async () => {
  const w = await planEnded(40);
  let s = w.first;
  assert.equal(s.reached, false);
  await w.book();
  assert.equal(w.spent("olive"), 0, "nothing more is charged");
  assert.ok(w.free("olive") <= 0.25, "nor taken off the free $2 (a first small draw ahead)");
  s = await w.use("c1", 1);
  await w.book();
  assert.equal(w.spent("olive"), 0, "the free $2 pays it");
  s = await w.use("c1", 4);
  await w.book();
  near(w.free("olive"), 2, "the free $2");
  near(w.spent("olive"), 3, "above it");
  near(s.wallet!.used, 3, "the wallet's part as shown");
  assert.equal(s.wallet!.cap, 50, "the limit as set");
  const r = await w.company("c1").apps.usageReport();
  assert.deepEqual([r.cost, r.included, r.notCharged, r.wallet.used, r.wallet.cap], ["$45.00", "$2.00", "$40.00", "$3.00", "$50.00"]);
  assert.deepEqual([r.budget, r.used], ["$92.00", "10%"], "the real limit; what nobody is charged for uses none of it");
  // Again, after a restart: the same
  w.restart("c1");
  await w.company("c1").apps.usageStatus(true);
  await w.book();
  near(w.spent("olive"), 3, "once");
});

await test("... above what the plan included: that part was the wallet's and stays so, once", async () => {
  const w = await planEnded(53);
  await w.book();
  near(w.spent("olive") + w.free("olive"), 3, "above the $50", 0.26);
  await w.use("c1", 6);
  await w.book();
  near(w.spent("olive"), 7, "the $3, and $6 less the free $2");
  // The wallet's limit counts what the wallet paid, not the plan's use
  w.db.exec(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'olive', 1000, '${w.at}')`);
  w.restart("c1");
  const s = await w.use("c1", 8);
  assert.deepEqual([s.reached, s.stop], [true, "cap"]);
  await w.book();
  near(w.spent("olive"), 10, "the $10 limit");
});

await test("... without a card: the free $2 stays too", async () => {
  const w = await planEnded(40, { card: false });
  assert.equal(w.first.reached, false);
  assert.equal((await w.use("c1", 1.5)).reached, false);
  assert.equal((await w.use("c1", 1)).reached, true, "then it stops: no wallet");
  near(w.free("olive"), 2, "the free $2");
  assert.equal(w.spent("olive"), 0);
});

await test("... exactly at the month's change: the old month all under the plan, the new one charged from its first cent above the free $2", async () => {
  const n = new Date(realNow());
  const first = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
  const w = await planEnded(40, { before: () => void (shift = first - 60_000 - realNow()) });
  shift = first + 1000 - realNow();
  const s = await w.use("c1", 5);
  await w.book();
  near(w.free("olive"), 2, "the new month's free $2 (and a first small draw in the old one)", 0.26);
  near(w.spent("olive"), 3, "the new month above it");
  assert.equal(s.free, undefined, "nothing carried over");
  shift = first + 10 * DAY - realNow();
  await w.use("c1", 1);
  await w.book();
  near(w.spent("olive"), 4, "the old month closed without a charge");
});

await test("... billed before the plan began, then it ends: that is no credit for later use", async () => {
  const w = await planEnded(10, {
    before: async (b) => {
      await b.use("c1", 30); // $2 free, $28
      await b.book("c1");
      near(b.spent("olive"), 28, "before the plan");
      b.company("c1").apps.usage.setWalletValue(`billed:${monthOf(Date.now())}`, String(28 * M));
    }
  });
  await w.use("c1", 5);
  await w.book();
  near(w.spent("olive"), 33, "and after it, not the $10 in between");
});

await test("... with the 10%: on what is charged only; the email and the share used leave the rest out", async () => {
  const w = await planEnded(40, { before: (b) => void (b.env.USAGE_MARKUP_FROM = "2026-01-01T00:00:00Z") });
  const s = await w.use("c1", 5);
  await w.book();
  near(w.spent("olive"), 3.3, "$3 + 10%");
  near(s.markup, 0.3, "the mark-up shown");
  near(s.cost, 45.3, "the cost shown");
  near(s.free!, 40, "not charged");
  near(s.ratio, 5.3 / (2 + s.wallet!.limit), "the share of what can be charged");
  w.db.exec(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'olive', 500, '${w.at}')`);
  w.restart("c1");
  mails.length = 0;
  assert.equal((await w.use("c1", 4)).stop, "cap");
  await w.settle();
  assert.match(mails.find((m) => /apps are paused/.test(m.subject))!.text, /Your apps cost \$4\d\.\d\d this month\. \$40\.00 of it isn't charged\./);
});

// ---------- No plan: nothing is set aside ----------

/** Every look reads the account again */
const again = (w: World) => (w.restart("c1"), w.company("c1").apps.usageStatus(true));
const auto = (w: World, user: string, on: boolean) => w.db.prepare(`UPDATE wallet SET auto_on = ? WHERE user_id = ?`).run(on ? 1 : 0, user);
const bookNow = async (w: World) => {
  w.company("c1").apps.usage.setWalletValue("booked_day", null);
  await w.book("c1");
};

await test("no plan, auto-recharge off and on again and again: everything above the free $2 is charged", async () => {
  const w = await fresh({ on: false });
  await w.card("olive", 50, "visa OWNERCARD");
  await w.use("c1", 4);
  for (let i = 0; i < 6; i++) {
    auto(w, "olive", false);
    await again(w);
    auto(w, "olive", true);
    await again(w);
    await w.use("c1", 2);
  }
  await bookNow(w);
  near(w.spent("olive"), 14, "$16 used");
  assert.equal(w.company("c1").apps.wallet.skipUsd(monthOf(Date.now())), 0);
});

await test("no plan, the card seen while the allowance can't be read: what is used meanwhile is charged after all", async () => {
  const w = await fresh({ on: false });
  await w.card("olive", 100, "visa OWNERCARD");
  for (let i = 0; i < 4; i++) {
    auto(w, "olive", false);
    await again(w);
    auto(w, "olive", true);
    w.fail.when = /AS ready/;
    await again(w);
    await w.use("c1", 13);
    w.fail.when = null;
    await again(w);
  }
  await bookNow(w);
  near(w.spent("olive"), 50, "$52 used");
  // The first card ever, at such a moment
  const x = await fresh({ on: false });
  await again(x);
  await x.card("olive", 50, "visa OWNERCARD");
  x.fail.when = /AS ready/;
  await again(x);
  await x.use("c1", 30);
  x.fail.when = null;
  await again(x);
  await x.use("c1", 5);
  await bookNow(x);
  near(x.spent("olive"), 33, "$35 used");
});

await test("no plan, someone in the team pays and turns auto-recharge off and on: nothing free for it, ended in between or not", async () => {
  for (const swept of [false, true]) {
    const w = await paying("100");
    await w.use("c1", 4);
    for (let i = 0; i < 5; i++) {
      auto(w, "pete", false);
      if (swept) assert.equal((await payerSweep(w.env)).ended, 1);
      w.fail.when = i % 2 ? /AS ready/ : null;
      await again(w);
      auto(w, "pete", true);
      if (swept) assert.equal((await w.accept("pete", "100")).location, "/pay/c1?done=on");
      await again(w);
      await w.use("c1", 2);
      w.fail.when = null;
      await again(w);
    }
    await bookNow(w);
    near(w.spent("pete") + w.free("pete") + w.spent("olive") + w.free("olive"), 14, `all of it paid (${swept})`, 0.26);
    // (in her days between, Olive's own free $2 draws a little ahead)
    assert.equal(w.spent("olive"), 0);
    if (!swept) near(w.spent("pete") + w.free("pete"), 14, "by Pete", 0.26);
  }
});

await test("no plan, the owner pays again after someone in the team did, and turns auto-recharge off and on: all of it is charged", async () => {
  const w = await paying("100");
  await w.use("c1", 4);
  await w.post("olive", "/pay/c1", { op: "own" });
  await w.use("c1", 2);
  for (let i = 0; i < 5; i++) {
    auto(w, "olive", false);
    await again(w);
    auto(w, "olive", true);
    await again(w);
    await w.use("c1", 2);
  }
  await bookNow(w);
  near(w.spent("pete") + w.free("pete"), 4, "Pete's part", 0.26);
  near(w.spent("olive") + w.free("olive"), 12, "Olive's", 0.26);
});

await test("a budget an admin lowers below what was used stops the apps: no plan ended", async () => {
  const w = await fresh({ on: false });
  await w.card("olive", 50, "visa OWNERCARD");
  await w.use("c1", 20);
  const { apps } = w.company("c1");
  const s = (await apps.setBudget(10)).status;
  assert.equal(s.free, undefined);
  w.db.exec(`UPDATE wallet_ledger SET amount_micros = 0; UPDATE wallet SET auto_on = 0`);
  await w.use("c1", 45);
  assert.equal((await apps.usageStatus(true)).reached, true);
});

await test("the old plan's end met while D1 is down: nothing is given away or charged on a guess; settled when D1 answers", async () => {
  for (const broken of [/./, /AS ready/]) {
    const w = await fresh({ on: false });
    await w.card("olive", 50, "visa OWNERCARD");
    underPlan(w, 52); // $2 above the $50
    w.fail.when = broken;
    for (let i = 0; i < 2; i++) {
      await w.company("c1").apps.usageStatus(true);
      assert.equal(w.company("c1").apps.wallet.skipUsd(monthOf(Date.now())), 0, String(broken));
      w.restart("c1");
    }
    w.fail.when = null;
    await w.use("c1", 5);
    w.company("c1").apps.usage.setWalletValue("booked_day", null);
    await w.book("c1");
    near(w.spent("olive") + w.free("olive"), 7, `the $2, and the $5 (${broken})`, 0.26);
  }
});

await test("at a month's end: last month is closed on whoever paid then, the new month on who pays now", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  await w.card("pete", 50, "visa PAYERCARD");
  const n = new Date(realNow());
  const first = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
  shift = first - 6 * 3600_000 - realNow();
  await w.use("c1", 7);
  const month = monthOf(Date.now());
  // Pete accepts in the first minutes of the next month, before last month was booked
  shift = first + 10 * 60_000 - realNow();
  await w.give("pete");
  await w.accept("pete", "20");
  await w.use("c1", 5);
  await w.book("c1");
  shift = first + 8 * DAY - realNow();
  await w.use("c1", 1);
  await w.book("c1");
  const rows = w.q(`SELECT month, user_id, closed FROM wallet_month WHERE company_id = 'c1' ORDER BY month`);
  assert.deepEqual(rows.map((r) => [r.month === month, r.user_id]), [[true, "olive"], [false, "pete"]]);
  near(w.spent("olive"), 5, "last month the owner's");
  near(w.spent("pete"), 4, "this month Pete's, above his free $2");
});

await test("a payer with companies of their own: one wallet and one free amount for all, each company its own limit", async () => {
  const w = await paying("4");
  await w.use("c3", 5); // Pete's own company: $2 free, $3
  const s = await w.use("c1", 5); // nothing free left: $4 and then his limit
  assert.deepEqual([s.reached, s.stop], [true, "cap"]);
  await w.book("c1");
  await w.book("c3");
  near(w.free("pete"), 2, "the free $2 once");
  near(w.spent("pete", "c3"), 3, "his own company");
  near(w.spent("pete", "c1"), 4, "Acme up to his limit");
  assert.equal((await w.company("c3").apps.usageStatus(true)).reached, false, "his own company goes on");
  assert.equal(w.spent("olive") + w.free("olive"), 0);
});

// ---------- It ends ----------

await test("the payer stops: 7 days on the owner's wallet up to the owner's limit, both emailed; then paused, one email; the owner pays: at once on", async () => {
  const w = await paying();
  w.db.exec(`INSERT INTO wallet_company (company_id, user_id, cap_cents, updated_at) VALUES ('c1', 'olive', 300, '${w.at}')`);
  await w.use("c1", 4);
  assert.equal((await w.post("pete", "/pay/c1", { op: "stop" })).status, 200);
  assert.deepEqual(about().map((m) => m.to).sort(), ["olive@owner.example", "pete@payer.example"]);
  const p = await w.payer();
  assert.equal(p.userId, "olive");
  assert.equal(p.grace!.paused, false);
  assert.ok(Math.abs(Date.parse(p.grace!.endsAt) - Date.now() - 7 * DAY) < 60_000);
  near(w.spent("pete"), 2, "Pete's part");
  let s = await w.use("c1", 3);
  assert.equal(s.reached, false, "it runs");
  s = await w.use("c1", 4);
  assert.deepEqual([s.reached, s.stop], [true, "cap"], "the owner's $3 limit");
  await w.book("c1");
  near(w.spent("olive"), 3, "up to it");
  near(w.spent("pete"), 2, "Pete no more");
  assert.match((await w.get("olive", "/dashboard/acme")).html, /On your wallet until/);
  // The days are over
  w.db.exec(`UPDATE wallet_company SET cap_cents = 5000 WHERE company_id = 'c1'`);
  shift = 7 * DAY + 60_000;
  mails.length = 0;
  assert.deepEqual((await payerSweep(w.env)).paused, 1);
  assert.deepEqual((await payerSweep(w.env)).paused, 0, "said once");
  assert.equal(mails.filter((m) => /nobody pays/.test(m.subject)).length, 1);
  assert.equal((await w.payer()).grace!.paused, true);
  const before = w.spent("olive");
  s = await w.use("c1", 4);
  assert.equal(s.reached, true, "paused");
  assert.match((await w.tool("olive", "members", { company: "acme" })).data.nobodyAccepted, /^Paused/);
  assert.equal((await w.post("olive", "/pay/c1", { op: "own" })).location, "/dashboard/acme#team");
  assert.equal((await w.payer()).grace, null);
  s = await w.use("c1", 1);
  assert.equal(s.reached, false, "on again");
  assert.ok(w.spent("olive") >= before);
  assert.equal(w.spent("pete"), 2 + 0, "Pete never again");
});

await test("the owner takes over at once: no days, no pause; the right stays until taken back", async () => {
  const w = await paying();
  await w.use("c1", 4);
  await w.post("olive", "/pay/c1", { op: "own" });
  assert.deepEqual([(await w.payer()).userId, (await w.payer()).grace], ["olive", null]);
  assert.match(about().find((m) => m.to === "pete@payer.example")!.text, /you no longer do/);
  assert.ok(w.rightOf("pete"));
  shift = 30 * DAY;
  assert.equal((await payerSweep(w.env)).paused, 0);
  // Without a card: on to adding one
  const x = await fresh();
  await x.card("pete", 50, "visa PAYERCARD");
  await x.give("pete");
  await x.accept("pete");
  assert.equal((await x.post("olive", "/pay/c1", { op: "own" })).location, "/billing");
});

await test("a payer who comes back in the days, or after the pause: accepts again, from then on", async () => {
  const w = await paying();
  await w.post("pete", "/pay/c1", { op: "stop" });
  await w.use("c1", 4);
  assert.equal((await w.accept("pete", "10")).location, "/pay/c1?done=on");
  assert.equal((await w.payer()).grace, null);
  near(w.spent("olive") + w.free("olive"), 4, "the days were the owner's");
  await w.post("pete", "/pay/c1", { op: "stop" });
  shift = 8 * DAY;
  await payerSweep(w.env);
  assert.equal((await w.payer()).grace!.paused, true);
  assert.equal((await w.accept("pete", "10")).location, "/pay/c1?done=on");
  assert.equal((await w.use("c1", 2)).reached, false);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer`)[0].n, 3);
});

await test("the right taken back, leaving, being removed: it ends at once; invited again they pay nothing until they accept again", async () => {
  for (const how of ["right", "remove", "leave"] as const) {
    const w = await paying();
    await w.use("c1", 4);
    if (how === "right") await w.post("olive", "/pay/c1", { op: "take", user: "pete" });
    else if (how === "remove") assert.equal((await w.tool("olive", "members", { action: "remove", email: "pete@payer.example", company: "acme" })).isError, false);
    else assert.equal((await w.tool("pete", "members", { action: "remove", email: "pete@payer.example", company: "acme" })).isError, false);
    assert.equal((await w.payer()).userId, "olive", how);
    assert.ok((await w.payer()).grace, how);
    assert.equal(w.q(`SELECT end_reason AS r FROM company_payer`)[0].r, how === "right" ? "right" : "left");
    assert.ok(mails.some((m) => m.to === "olive@owner.example") && mails.some((m) => m.to === "pete@payer.example"), how);
    near(w.spent("pete"), 2, how);
    if (how === "right") continue;
    assert.equal((await w.get("pete", "/pay/c1")).status, 404);
    w.db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'pete', 'member', ?)`).run(w.at);
    assert.equal((await w.payer()).userId, "olive", "back in the team: not the payer");
    assert.equal((await w.get("pete", "/pay/c1")).status, 403, "nor may they");
    await w.give("pete");
    assert.equal((await w.payer()).userId, "olive");
    await w.use("c1", 1);
    await w.book("c1");
    near(w.spent("pete"), 2, "nothing more");
  }
});

await test("a declined card: ended, the owner's 7 days, both told what they need to know; nobody is asked twice", async () => {
  const w = await paying("100");
  w.db.exec(`UPDATE wallet_ledger SET amount_micros = 6000000 WHERE user_id = 'pete' AND kind = 'topup'`);
  declined.add("pete");
  await w.use("c1", 6);
  const row = w.q(`SELECT end_reason AS r, ended_at FROM company_payer`)[0];
  assert.equal(row.r, "failed");
  assert.equal((await w.payer()).userId, "olive");
  assert.ok((await w.payer()).grace);
  assert.equal((await w.use("c1", 3)).reached, false, "it keeps running");
  await w.book("c1");
  near(w.spent("olive") + w.free("olive") + w.spent("pete") + w.free("pete"), 9, "all of it once");
  assert.ok(w.spent("pete") <= 6, "never more than he had");
  const owner = about().filter((m) => m.to === "olive@owner.example");
  assert.equal(owner.length, 1, JSON.stringify(mails.map((m) => [m.to, m.subject])));
  assert.match(owner[0].text, /a payment didn't go through/);
  none(owner[0].text, [...PAYER_SECRETS, "declined"], "the owner's email");
  assert.equal((await w.accept("pete")).location, "/pay/c1?problem=card", "not with that card");
  await payerSweep(w.env);
  assert.equal(about().filter((m) => m.to === "olive@owner.example").length, 1);
  // The owner's card fails too in those days: the apps stop, nobody else is charged
  w.db.exec(`UPDATE wallet_ledger SET amount_micros = 8000000 WHERE user_id = 'olive' AND kind = 'topup'`);
  declined.add("olive");
  const before = w.spent("pete");
  const s = await w.use("c1", 10);
  assert.equal(s.reached, true);
  await w.book("c1");
  assert.equal(w.spent("pete"), before);
  assert.ok((await walletNumbers(w.DB, "olive")).balance >= 0);
});

await test("a recharge that Stripe reports as failed late doesn't end who accepted since; the one in flight does", async () => {
  const w = await paying();
  await rechargeFailed(w.env, "pete", "rc_old", "card_declined", "pi_old");
  await payerSweep(w.env);
  assert.equal((await w.payer()).userId, "pete");
  assert.equal(w.q(`SELECT auto_on AS n FROM wallet WHERE user_id = 'pete'`)[0].n, 1, "nor turns their card off");
  w.db.exec(`UPDATE wallet SET recharge_inflight = 'pi_now' WHERE user_id = 'pete'`);
  await rechargeFailed(w.env, "pete", "rc_now", "card_declined", "pi_now");
  assert.equal(w.q(`SELECT end_reason AS r FROM company_payer`)[0].r, "failed");
});

await test("the payer's wallet below zero (a top-up refunded or disputed): ended as failed, the owner's 7 days; no accepting until it is made up", async () => {
  const w = await paying();
  await w.use("c1", 4);
  await w.book("c1");
  w.db.prepare(`INSERT INTO wallet_ledger (ref, user_id, kind, amount_micros, created_at) VALUES ('d1', 'pete', 'dispute', -60000000, ?)`).run(new Date().toISOString());
  assert.equal((await payerSweep(w.env)).ended, 1);
  assert.equal(w.q(`SELECT end_reason AS r FROM company_payer`)[0].r, "failed");
  const p = await w.payer();
  assert.deepEqual([p.userId, p.grace!.paused], ["olive", false]);
  assert.equal((await w.accept("pete")).location, "/pay/c1?problem=card");
  const page = (await w.get("pete", "/pay/c1")).html;
  assert.match(page, /Your wallet is \$1\d\.\d\d below zero/);
  assert.ok(!page.includes('value="auto"'));
  await w.card("pete", 20, "visa PAYERCARD");
  assert.equal((await w.accept("pete")).location, "/pay/c1?done=on");
});

await test("the wallet empty and auto-recharge turned off: ended by the sweep or the draw; with it on and at its own monthly most: a limit, not ended", async () => {
  const w = await paying("100");
  w.db.exec(`UPDATE wallet SET auto_on = 0 WHERE user_id = 'pete'`);
  assert.equal((await payerSweep(w.env)).ended, 1);
  assert.equal(w.q(`SELECT end_reason AS r FROM company_payer`)[0].r, "failed");
  const x = await paying("100");
  x.db.exec(`UPDATE wallet_ledger SET amount_micros = 3000000 WHERE user_id = 'pete' AND kind = 'topup'; UPDATE wallet SET auto_month_max_cents = 1000 WHERE user_id = 'pete'`);
  const s = await x.use("c1", 8);
  assert.deepEqual([s.reached, s.stop], [true, "empty"]);
  await payerSweep(x.env);
  assert.equal((await x.payer()).userId, "pete");
});

await test("an owner without a card: the company gets what a card opens while someone pays, and for the 7 days; then not", async () => {
  const w = await fresh();
  await w.card("pete", 50, "visa PAYERCARD");
  await w.give("pete");
  assert.equal(await w.company("c1").isPaid(), false);
  assert.equal(await isPaidCompany(w.DB, "c1"), false);
  await w.accept("pete");
  forgetPaidAccounts();
  assert.equal(await w.company("c1").isPaid(), true);
  assert.equal(await isPaidCompany(w.DB, "c1"), true);
  assert.equal((await w.use("c1", 5)).reached, false);
  mails.length = 0;
  await w.post("pete", "/pay/c1", { op: "stop" });
  assert.match(mails.find((m) => m.to === "olive@owner.example")!.text, /You have no card with auto-recharge yet/);
  assert.equal(await w.company("c1").isPaid(), true);
  const s = await w.use("c1", 4); // Olive's free $2, no wallet
  assert.equal(s.reached, true);
  await w.book("c1");
  assert.equal(w.spent("olive"), 0);
  near(w.spent("pete"), 3, "Pete's part");
  w.db.exec(`UPDATE company_payer_grace SET ends_at = '2020-01-01T00:00:00.000Z'`);
  assert.equal(await w.company("c1").isPaid(), false);
});

await test("handed to a new owner: the payer and the right end; a payer who becomes the owner pays as one", async () => {
  for (const to of ["mia", "pete"]) {
    const w = await paying();
    await w.card("mia", 50, "visa MIACARD");
    await w.use("c1", 4);
    w.db.prepare(`UPDATE "company" SET user_id = ? WHERE id = 'c1'`).run(to);
    w.db.prepare(`DELETE FROM company_member WHERE company_id = 'c1' AND user_id = ?`).run(to);
    w.db.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'olive', 'member', ?)`).run(w.at);
    assert.equal((await w.payer()).userId, to, "at once");
    await afterTransfer(w.env, "c1", "olive", to).catch(() => {});
    await payerSweep(w.env);
    assert.equal(w.q(`SELECT end_reason AS r FROM company_payer`)[0].r, "handover");
    assert.equal((await w.payer()).grace, null);
    near(w.spent("pete"), 2, "Pete's part until then");
    await w.use("c1", 2);
    await w.book("c1");
    assert.equal(w.spent("olive"), 0, "the old owner nothing");
    if (to === "mia") near(w.spent("pete"), 2, "Pete nothing more");
    assert.equal(about().filter((m) => m.to === "pete@payer.example").length, to === "mia" ? 1 : 0, "only who no longer pays hears it");
  }
});

await test("handed over in a month nothing was held in ($0, or under a cent) or something was: the new owner pays nothing until the next month", async () => {
  for (const [before, payer] of [[0, false], [0.009, false], [0.05, false], [0.009, true]] as const) {
    const what = `$${before}${payer ? ", Pete paid" : ""}`;
    const w = payer ? await paying() : await fresh();
    if (!payer) await w.card("olive", 50, "visa OWNERCARD");
    await w.card("mia", 50, "visa MIACARD");
    const month = monthOf(Date.now());
    for (const who of ["olive", "pete", "mia"]) w.db.prepare("INSERT OR REPLACE INTO allowance_month (user_id, month, used_micros, updated_at) VALUES (?, ?, 2000000, '')").run(who, month);
    if (before) await w.use("c1", before);
    w.db.prepare("INSERT OR IGNORE INTO company_member (company_id, user_id, role, created_at) VALUES ('c1', 'mia', 'admin', ?)").run(w.at);
    w.db.prepare("INSERT INTO company_transfer (company_id, token_hash, from_user, to_user, created_at, expires_at) VALUES ('c1', 'th', 'olive', 'mia', ?, ?)").run(w.at, Date.now() + DAY);
    assert.equal(await completeTransfer(w.env.DB, "c1", "nothing", "mia"), null);
    assert.equal(w.q("SELECT 1 FROM wallet_month WHERE closed = 1").length, 0, "no handover, no closed month");
    assert.ok(await completeTransfer(w.env.DB, "c1", "th", "mia"), what);
    forgetPaidAccounts();
    // (used before the steps after it are done)
    await w.use("c1", 0.003);
    await afterTransfer(w.env, "c1", "Acme", "olive", { id: "mia", email: "mia@new.example", name: "Mia" });
    await w.settle();
    await w.company("c1").appPayerChanged();
    const s = await w.use("c1", 5);
    assert.equal(s.reached, true, `${what}: the included amount only`);
    const book = async () => {
      w.company("c1").apps.usage.setWalletValue("booked_day", null);
      await w.book("c1");
    };
    await book();
    assert.equal(w.spent("mia"), 0, what);
    assert.ok(w.spent("olive") + w.spent("pete") <= 0.054, `${what}: the old one, at most until then`);
    assert.equal(w.q("SELECT 1 FROM wallet_month WHERE closed = 0").length, 0, what);
    assert.equal((await walletNumbers(w.env.DB, "olive")).reserved, 0);
    // The next month is the new owner's
    shift = Date.parse(month + "-01T00:00:00Z") + 33 * DAY - realNow();
    const next = monthOf(Date.now());
    w.db.prepare("INSERT OR REPLACE INTO allowance_month (user_id, month, used_micros, updated_at) VALUES ('mia', ?, 2000000, '')").run(next);
    await w.company("c1").apps.wallet.refresh(next, true);
    const n = await w.use("c1", 1);
    assert.equal(n.reached, false, `${what}: ${n.stop}`);
    await book();
    near(w.spent("mia"), 1, "from the next month on");
    shift = 0;
  }
});

await test("the company deleted: its use booked to the payer, who hears it; nothing open left", async () => {
  const w = await paying();
  await w.use("c1", 5);
  await deleteCompanyEverything(w.env, () => {}, { id: "c1" } as any, "olive").catch((e) => console.log("  (deletion: " + String(e).slice(0, 100) + ")"));
  near(w.spent("pete"), 3, "Pete's part");
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer WHERE ended_at IS NULL`)[0].n, 0);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer_grace`)[0].n, 0);
  assert.match(mails.filter((m) => m.to === "pete@payer.example").at(-1)!.text, /Acme was deleted/);
  assert.equal((await walletNumbers(w.DB, "pete")).reserved, 0, "his hold is back");
});

await test("the payer deletes their account: booked, the owner's 7 days, their name gone", async () => {
  const w = await paying();
  await w.use("c1", 4);
  const r: any = await deleteAccount(w.env, "pete", () => {});
  assert.equal(r.ok, true, JSON.stringify(r));
  near(w.spent("pete"), 2, "his part");
  assert.equal((await w.payer()).userId, "olive");
  assert.ok((await w.payer()).grace);
  assert.match(about().find((m) => m.to === "olive@owner.example")!.text, /closed their account/);
  assert.equal(w.q(`SELECT COUNT(*) AS n FROM company_payer WHERE user_id = 'pete'`)[0].n, 0);
});

await test("switched off while someone pays: the owner pays again at once; the sweep tells both and settles the month", async () => {
  const w = await paying();
  await w.use("c1", 4);
  w.env.TEAM_PAYER = "";
  assert.equal((await w.payer()).userId, "olive");
  assert.equal((await payerSweep(w.env)).ended, 1);
  near(w.spent("pete"), 2, "Pete's part");
  await w.use("c1", 4);
  await w.book("c1");
  near(w.spent("pete"), 2, "no more");
  near(w.spent("olive") + w.free("olive"), 4, "the owner's");
  assert.equal(about().length, 2);
});

await test("emails that don't go out are sent later, once", async () => {
  const w = await paying();
  mailDown = true;
  await w.post("pete", "/pay/c1", { op: "stop" });
  assert.equal(mails.length, 0);
  mailDown = false;
  await payerSweep(w.env);
  await payerSweep(w.env);
  assert.equal(mails.length, 2);
});

// ---------- Invited, signs up, pays ----------

await test("an admin who may pay: the confirm page and the list say so; without it they don't", async () => {
  const w = await fresh();
  const ask = async (billing?: boolean) => {
    const r = await w.tool("olive", "members", { action: "invite", role: "admin", email: "nora@new.example", ...(billing === undefined ? {} : { billing }), company: "acme", why: "" });
    assert.equal(r.data.waiting, true, r.text);
    return new URL(r.data.confirmUrl).pathname;
  };
  const path = await ask(true);
  for (const at of [path, "/approvals"]) assert.match((await w.get("olive", at)).html, /Invite nora@new\.example to Acme as an admin, who may pay for it</, at);
  assert.equal(await ask(), path, "asked again without it");
  assert.match((await w.get("olive", path)).html, /Invite nora@new\.example to Acme as an admin</);
});

await test("someone new: invited to pay by the owner's AI, joins, adds a card, accepts; without dead ends", async () => {
  const w = await fresh();
  await w.card("olive", 50, "visa OWNERCARD");
  const r = await w.tool("olive", "members", { action: "invite", email: "nora@new.example", billing: true, company: "acme", why: "Look after the shop's site" });
  assert.equal(r.isError, false, r.text);
  const path = new URL(r.data.url).pathname;
  assert.match((await w.get("nora", path)).html, /You may pay for it: you decide that on the next page/);
  const join1 = await w.post("nora", path, {});
  assert.equal(join1.status, 303, join1.html.slice(0, 300));
  assert.equal(join1.location, "/pay/c1?joined=1");
  const page = await w.get("nora", join1.location);
  assert.match(page.html, /You're in Acme/);
  assert.match(page.html, /1\. Your card/);
  // And the steps for their own AI aren't lost on the way
  assert.match(page.html, /<a href="\/start\/socials">Work on Acme with your own AI<\/a>/);
  assert.match((await w.post("nora", "/pay/c1", { op: "card", amount: "10" })).location, /checkout\.stripe/);
  await w.card("nora", 10, "visa NORACARD");
  assert.equal((await w.accept("nora", "15")).location, "/pay/c1?done=on");
  assert.equal((await w.payer()).userId, "nora");
  assert.match((await w.get("nora", "/pay/c1?done=on")).html, /<a href="\/start\/socials">/);
  // A database hiccup while joining: the right and the way on stay
  const h = await fresh();
  const i = await h.tool("olive", "members", { action: "invite", email: "nora@new.example", billing: true, company: "acme", why: "" });
  h.fail.when = /mcp_grant/;
  const j2 = await h.post("nora", new URL(i.data.url).pathname, {}).finally(() => (h.fail.when = null));
  assert.equal(j2.location, "/pay/c1?joined=1", j2.html.slice(0, 300));
  assert.ok(h.rightOf("nora"));
  // An invite without it: in the team, no right
  const x = await fresh();
  assert.equal((await x.tool("olive", "members", { action: "invite", role: "owner", email: "nora@new.example", billing: true, company: "acme" })).isError, true);
  const y = await x.tool("olive", "members", { action: "invite", email: "nora@new.example", company: "acme", why: "" });
  const j = await x.post("nora", new URL(y.data.url).pathname, {});
  assert.ok(!j.location.startsWith("/pay/"));
  assert.equal(x.rightOf("nora"), null);
});

// ---------- Who sees what ----------

await test("nothing of the payer's money in what the owner sees, nothing of the owner's in what the payer sees", async () => {
  const w = await paying();
  await w.use("c3", 4);
  await w.use("c2", 3);
  await w.use("c1", 5);
  for (const id of ["c1", "c2", "c3"]) {
    await w.book(id);
    await w.company(id).apps.mirrorUsageNow(true);
  }
  const balance = (await walletNumbers(w.DB, "pete")).balance / M;
  const owner: Record<string, string> = {
    company: (await w.get("olive", "/dashboard/acme")).html,
    dashboard: (await w.get("olive", "/dashboard")).html,
    billing: (await w.get("olive", "/billing")).html,
    one: (await w.get("olive", "/billing?company=acme")).html,
    csv: (await w.get("olive", "/billing?csv=1")).html,
    members: (await w.tool("olive", "members", { company: "acme" })).text,
    wallet: (await w.tool("olive", "wallet", {})).text,
    whoami: (await w.tool("olive", "whoami", { company: "acme" })).text,
    usage: (await w.tool("olive", "appUsage", { company: "acme" })).text,
    overview: (await w.tool("olive", "overview", { company: "acme" })).text,
    export: JSON.stringify(await buildExport(w.env, "olive"))
  };
  // The limit and what the wallet granted: not for the team either
  const u = JSON.parse(owner.usage);
  assert.deepEqual([u.budget, u.used, u.wallet.cap, u.wallet.granted, u.wallet.used], [undefined, undefined, undefined, undefined, "$5.00"], owner.usage.slice(0, 600));
  none(owner.usage, ["$20", "$22"], "appUsage");
  const b = JSON.parse(owner.whoami).appBudget;
  assert.deepEqual([b.budgetUsd, b.walletCapUsd, b.usedUsd], [undefined, undefined, 5]);
  assert.equal(JSON.parse((await w.tool("olive", "appUsage", { company: "ownerside" })).text).wallet.cap, "$50.00", "their own company as before");
  for (const [k, v] of Object.entries(owner)) none(v, [...PAYER_SECRETS, `$${balance.toFixed(2)}`, "pm_pete", "cus_pete"], `the owner's ${k}`);
  assert.match(owner.company, /pete@payer\.example/);
  assert.match(owner.billing, /pete@payer\.example pays/);
  assert.deepEqual(JSON.parse(owner.wallet).companies.find((c: any) => c.company === "acme"), { company: "acme", paidBy: "pete@payer.example", usedUsd: 5 });
  assert.equal(JSON.parse(owner.members).paidBy, "pete@payer.example");
  const ex = JSON.parse(owner.export);
  const acme = ex.companies.find((c: any) => c.company.id === "c1");
  assert.equal(acme.payers.length, 1);
  assert.ok(acme.walletMonths.every((m: any) => m.user_id === null));
  assert.equal(ex.paidForOthers, undefined);

  const payer: Record<string, string> = {
    pay: (await w.get("pete", "/pay/c1")).html,
    company: (await w.get("pete", "/dashboard/acme")).html,
    billing: (await w.get("pete", "/billing")).html,
    csv: (await w.get("pete", "/billing?csv=1")).html,
    wallet: (await w.tool("pete", "wallet", {})).text,
    members: (await w.tool("pete", "members", { company: "acme" })).text,
    export: JSON.stringify(await buildExport(w.env, "pete"))
  };
  for (const [k, v] of Object.entries(payer)) none(v, [...OWNER_SECRETS, "pm_olive", "cus_olive"], `the payer's ${k}`);
  assert.match(payer.pay, /You pay for Acme/);
  assert.match(payer.pay, /\$3\.00|\$5\.00/);
  assert.match(payer.billing, /You pay for <a href="\/pay\/c1">Acme<\/a>\./);
  assert.match(payer.billing, /<\/i>Acme<b>\$\d+\.\d\d<\/b>/, "what they paid for it: in their chart, by its name");
  assert.deepEqual([JSON.parse(payer.wallet).paysFor[0].company, JSON.parse(payer.wallet).paysFor[0].name], ["acme", "Acme"]);
  assert.equal((await w.get("pete", "/billing?company=acme")).status, 404, "the owner's page of the company");
  assert.equal(JSON.parse(payer.export).paidForOthers.length, 1);
  // Another in the team, and someone outside
  const mia = (await w.get("mia", "/pay/c1")).html + (await w.get("mia", "/dashboard/acme")).html + (await w.tool("mia", "members", { company: "acme" })).text;
  none(mia, [...PAYER_SECRETS, ...OWNER_SECRETS], "a member's pages");
  const zed = (await w.get("zed", "/pay/c1")).html;
  none(zed, ["Acme", "olive@", "pete@"], "a stranger's page");
  for (const m of mails) none(m.subject + m.text, m.to === "olive@owner.example" ? PAYER_SECRETS : m.to === "pete@payer.example" ? OWNER_SECRETS : [], `the email to ${m.to}`);
});

await test("what stays the owner's, and the recharge that fails for the owner, leave the payer alone", async () => {
  const w = await paying();
  await rechargeFailed(w.env, "olive", "rc_x", "card_declined");
  assert.equal((await w.payer()).userId, "pete");
  assert.equal((await w.use("c1", 4)).reached, false, "Pete pays: the owner's card doesn't matter");
  await w.book("c1");
  near(w.spent("pete"), 2, "Pete's");
});

await test("the account's free $2 used up: one email and card, not one per company; not sent: the next company tells them; apps paused by the empty wallet: one email for the account too (24 Dec 2026)", async () => {
  const w = await fresh();
  await w.card("olive", 1, "visa OWNERCARD");
  // (paid without auto-recharge: companies from before pricing v3)
  w.db.prepare(`UPDATE wallet SET auto_on = 0 WHERE user_id = 'olive'`).run();
  const at = w.at;
  w.db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c4', 'olive', 'Fourth', 'fourth', 'manual', ?, 1)`).run(at);
  w.db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('c5', 'olive', 'Fifth', 'fifth', 'manual', ?, 1)`).run(at);
  for (const id of ["c1", "c2", "c4", "c5"]) w.db.prepare(`INSERT INTO v3_grandfather (company_id, at) VALUES (?, ?)`).run(id, at);
  for (const id of ["c4", "c5"]) await w.company(id).ensureInit?.();
  // (with credit in the wallet: what it pays from here)
  const free = /free usage is used up|wallet credit now pays/;
  const credit = /^Your wallet credit now pays for your apps$/;
  const paused = /^Your apps are paused: your wallet is empty/;
  const got = (re: RegExp, to = "olive@owner.example") => mails.filter((m) => m.to === to && re.test(m.subject)).length;
  const cards = (id: string, re: RegExp) => [...w.company(id).ctx.storage.sql.exec("SELECT title FROM card")].filter((c: any) => re.test(c.title)).length;
  // Not sent (the mail provider; then D1 at the day's count)
  mailDown = true;
  await w.use("c1", 2.25);
  await w.company("c1").apps.mirrorUsageNow(true);
  mailDown = false;
  w.fail.when = /daily_cap/;
  await w.use("c2", 0.25);
  w.fail.when = null;
  assert.equal(got(free), 0);
  await w.use("c4", 0.25);
  await w.use("c5", 0.25);
  assert.equal(got(free), 1);
  assert.deepEqual([cards("c4", free), cards("c5", free)], [1, 0]);
  const text = mails.find((m) => free.test(m.subject))!.text;
  assert.match(text, /Your wallet credit pays for the rest/);
  assert.doesNotMatch(text, /Your apps cost/);
  // Their apps stopped: the wallet is the account's, so one email that day
  // (not one per company), with no one company's numbers
  assert.equal((await w.use("c1", 3)).stop, "empty");
  assert.equal((await w.use("c2", 3)).stop, "empty");
  assert.equal(got(paused), 1, "one for the account");
  assert.doesNotMatch(mails.find((m) => paused.test(m.subject))!.text, /Your apps cost|Most of it/);
  // Another account has its own
  await w.card("pete", 5, "visa PAYERCARD");
  await w.use("c3", 2.25);
  assert.equal(got(free, "pete@payer.example"), 1);
});

await test("the free $2 all drawn but hardly used: no email; really used by all companies together: one, and with credit no warning", async () => {
  const w = await fresh();
  await w.card("olive", 20, "visa OWNERCARD");
  w.db.prepare(`UPDATE wallet SET auto_on = 0 WHERE user_id = 'olive'`).run();
  const ids = ["c1", "c2", ...Array.from({ length: 10 }, (_, i) => `d${i}`)];
  for (const id of ids.slice(2)) w.db.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES (?, 'olive', ?, ?, 'manual', ?, 1)`).run(id, id, id, w.at);
  for (const id of ids) w.db.prepare(`INSERT INTO v3_grandfather (company_id, at) VALUES (?, ?)`).run(id, w.at);
  for (const id of ids.slice(2)) await w.company(id).ensureInit?.();
  const about = /free usage is used up|wallet credit now pays/;
  const got = () => mails.filter((m) => m.to === "olive@owner.example" && about.test(m.subject));
  const mirror = (id: string) => w.company(id).apps.mirrorUsageNow(true);
  // A few cents each: $0.20 drawn per company, so the allowance is empty
  for (const id of ids) {
    await w.use(id, 0.02);
    await mirror(id);
  }
  assert.equal(w.free("olive"), 2, "all drawn");
  assert.equal(got().length, 0, "$0.24 used: nothing to say");
  const later = () => (shift += 11 * 60_000);
  // (another account's use says nothing about this one)
  await w.card("pete", 20, "visa PAYERCARD");
  await w.use("c3", 1.9);
  await mirror("c3");
  later();
  await w.use("c1", 1);
  await mirror("c1");
  assert.equal(got().length, 0, "$1.24 used");
  later();
  w.fail.when = /counted_usd/;
  await w.use("c2", 0.9);
  w.fail.when = null;
  assert.equal(got().length, 0, "not read: not said");
  later();
  await w.use("c2", 0.01);
  assert.equal(got().length, 1, "$2.15 used by all together");
  assert.equal(got()[0].subject, "Your wallet credit now pays for your apps");
  assert.match(got()[0].text, /Your companies together used more than this month's \$2\.00 of free usage\. Your wallet credit pays for the rest/);
  assert.doesNotMatch(got()[0].text, /paused|add credit|topUp/);
  await mirror("c2");
  later();
  for (const id of ids) await w.use(id, 0.3);
  assert.equal(got().length, 1, "once a month for the account");
});

await test("nothing unfaked: no request of these checks reached the network (api.stripe.com)", () => assert.deepEqual(reached, []));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
