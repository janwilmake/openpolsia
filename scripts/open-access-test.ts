// Open Access ("open" in openpolsia.json; app-open-config.ts, app-open-gate.ts,
// app-open-object.ts, app-open-pages.ts; research/open-access.md), in Node
// with the real AppOpen objects on SQLite, D1 on SQLite (every migration)
// and Stripe faked (no network: an unknown address fails the test):
// - the config: parsed, its errors, worker apps only, the shorthand
// - the tier: what a caller proved (ip, a key of a sign-in, a bought key,
//   a Firmkit company's app), the free calls per UTC day, the next day again
// - the 402 (x402's shape): price, currency, more, key, buy only with live
//   payments; free calls only: a 429
// - keys: fk_<id>.<secret>, only the SHA-256 kept, a wrong one refused
// - a paid call: charged before the app, X-Price settles it (also over the
//   balance, once), a 5xx costs nothing, X-Price never reaches the caller,
//   the key never reaches the app, the caller does (getCaller)
// - the ledger: a row per paid call in the same transaction as the charge,
//   kept 90 days then rolled up into the days' totals, a caller's statement
//   shows its own rows only
// - Stripe's events: a credit once per payment, a refund by Stripe's total,
//   out of order too; login by payment
// - names and regions: company:app:env:__open:<id>, the EU's jurisdiction
// - IPs: hashed with a daily salt, a /64 for IPv6, gone after 24 hours
// - agents' top-ups: off by default, the saved card cloned to the seller's
//   account and charged there (a direct charge: no transfer, no
//   on_behalf_of, our fee by the Platform pricing rule), the month's most,
//   SCA or a decline: the 402 and no retry, one top-up per idempotency key,
//   the caller company's log
// - apps without "open": nothing changes (the source)
//
// Run: node scripts/check.mjs open-access
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fakeStorage } from "./app-fakes";
import { appConfigOf } from "../src/capabilities/hosting/app-config";
import { parseOpen } from "../src/capabilities/hosting/app-open-config";
import { CALLER_HEADER, FROM_HEADER, KEY_COOKIE, ipHash, keyOf, openCall, openStub, signFrom, type OpenOutcome } from "../src/capabilities/hosting/app-open-gate";
import { AppOpen, OPEN_OBJECT_LIMITS } from "../src/capabilities/hosting/app-open-object";
import { AUTOPAY_CONSENT, autoPayStripe, forgetSellerMoney, mintKey, openAutoPay, openHooks, openMinimum, openPages, openRefused, openStripeEvent, setAutoPay } from "../src/capabilities/hosting/app-open-pages";
import { StripeApiError } from "../src/capabilities/payments/stripe-connect";
import { sha256Hex } from "../src/platform/encode";
import { runtimeModuleSource } from "../src/capabilities/hosting/app-runtime";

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

// ---------- D1 on SQLite (numbered parameters as D1 binds them) ----------

const conv = (a: unknown) => (a === undefined ? null : typeof a === "boolean" ? (a ? 1 : 0) : a);
function d1(db: DatabaseSync): D1Database {
  const stmt = (q: string, args: any[] = []): any => {
    const exec = () => {
      const p = db.prepare(q);
      if (/^\s*(UPDATE|INSERT|DELETE)/i.test(q) && !/\bRETURNING\b/i.test(q)) return { success: true, results: [], meta: { changes: Number(p.run(...args).changes) } };
      return { success: true, results: (p.all(...args) as any[]).map((r) => ({ ...r })), meta: { changes: 0 } };
    };
    return { bind: (...a: unknown[]) => stmt(q, a.map(conv)), first: async () => exec().results[0] ?? null, all: async () => exec(), run: async () => exec() };
  };
  return { prepare: (q: string) => stmt(q) } as unknown as D1Database;
}

// ---------- The world: AppOpen objects, Stripe, a company's object ----------

const SECRET = "test-secret-for-open-access-0123456789";
function world() {
  const main = new DatabaseSync(":memory:");
  for (const f of readdirSync(join(ROOT, "migrations")).filter((f) => f.endsWith(".sql")).sort()) main.exec(readFileSync(join(ROOT, "migrations", f), "utf8"));
  const objects = new Map<string, AppOpen>();
  const storages = new Map<string, any>();
  const made: string[] = [];
  const logs: string[] = [];
  const env: any = {
    DB: d1(main),
    BETTER_AUTH_SECRET: SECRET,
    STRIPE_TEST_SECRET_KEY: "sk_test_fake",
    STRIPE_CONNECT_LIVE_KEY: "rk_live_fake",
    STRIPE_SECRET_KEY: "sk_live_fake_wallet",
    COMPANY_DO: { idFromName: (n: string) => ({ name: n }), get: (id: { name: string }) => ({ openLog: async (did: string) => void logs.push(`${id.name}: ${did}`) }) }
  };
  const ns = (juris: string | null): any => ({
    idFromName: (n: string) => ({ name: (juris ? juris + "/" : "") + n }),
    get: (id: { name: string }) => {
      if (!objects.has(id.name)) {
        const storage = fakeStorage();
        storages.set(id.name, storage);
        objects.set(id.name, new AppOpen({ storage, id } as any, env));
        made.push(id.name);
      }
      return objects.get(id.name);
    },
    jurisdiction: (j: string) => ns(j)
  });
  env.APP_OPEN = ns(null);
  const q = (sql: string, ...a: any[]) => (main.prepare(sql).all(...a) as any[]).map((r) => ({ ...r }));
  return { env, main, q, objects, storages, made, logs };
}
type World = ReturnType<typeof world>;

const NAME = "co1:api:production:__open:";
const target = (o: Partial<{ companyId: string; env: "production" | "preview" }> = {}) => ({ companyId: o.companyId || "co1", slug: "co", app: "api", env: o.env || "production", via: "subdomain" }) as any;
const version = (open: any, region?: "eu") => ({ id: "v1", kind: "worker", open, host: { key: "api", incarnation: "x", classes: [], ...(region ? { region } : {}) } }) as any;
const CFG = { free: { ip: 2, email: 3, google: 4, firmkit: 1 }, price: 5 };
const ref = { companyId: "co1", key: "api", env: "production" as const };

/** One call through the gate; what the app got and what the caller got */
async function call(w: World, o: { headers?: Record<string, string>; v?: any; now?: number; answer?: (req: Request) => Response; hooks?: any } = {}) {
  let got: Request | null = null;
  let outcome: OpenOutcome | null = null;
  const req = new Request("https://api.example.test/run?x=1", { headers: { "cf-connecting-ip": "203.0.113.7", ...(o.headers || {}) } });
  const res = await openCall(
    w.env,
    target(),
    o.v || version(CFG),
    req,
    req,
    async (r) => {
      got = r;
      return o.answer ? o.answer(r) : new Response("ok");
    },
    o.hooks === undefined ? null : o.hooks,
    (x) => (outcome = x),
    o.now
  );
  return { res, got: got as Request | null, outcome: outcome as OpenOutcome | null };
}
const idOf = (key: string) => /^fk_([^.]+)\./.exec(key)![1];
const objectOf = (w: World, id: string) => w.objects.get(NAME + id)!;
const sqlOf = (w: World, id: string) => w.storages.get(NAME + id).db as DatabaseSync;
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

/** Stripe, faked: each request recorded; unknown ones fail */
function stripe(routes: Record<string, (body: URLSearchParams, url: URL, headers: Headers) => unknown>) {
  const seen: { method: string; path: string; body: URLSearchParams; account: string | null; key: string | null }[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.hostname !== "api.stripe.com") throw new Error("unexpected fetch " + url);
    const method = init?.method || "GET";
    const body = new URLSearchParams(init?.body || url.search.slice(1));
    const headers = new Headers(init?.headers);
    seen.push({ method, path: url.pathname, body, account: headers.get("stripe-account"), key: headers.get("authorization") });
    const route = Object.keys(routes).find((r) => new RegExp("^" + r + "$").test(`${method} ${url.pathname}`));
    if (!route) throw new Error(`unexpected Stripe call ${method} ${url.pathname}`);
    const out = routes[route](body, url, headers);
    if (out instanceof Response) return out;
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, restore: () => (globalThis.fetch = real) };
}

// ---------- The config ----------

await test("config: free per kind and a price; a number is the ip tier; worker apps only; clear errors", () => {
  assert.deepEqual(parseOpen({ free: { ip: 5, google: 50 }, price: 1 }, "openpolsia.json", true), { value: { free: { ip: 5, google: 50 }, price: 1 } });
  assert.deepEqual(parseOpen({ free: 20 }, "openpolsia.json", true), { value: { free: { ip: 20 }, price: 0 } });
  assert.deepEqual(parseOpen(undefined, "openpolsia.json", true), {});
  const err = (raw: unknown, worker = true) => (parseOpen(raw, "firmkit.json", worker) as { error: string }).error;
  assert.match(err({ free: 5 }, false), /for worker apps/);
  assert.match(err({ free: { phone: 5 } }), /"phone" isn't a kind of caller; the kinds are ip, email, google, microsoft, firmkit/);
  assert.match(err({ free: { ip: 1.5 } }), /open\.free\.ip in firmkit\.json is a whole number/);
  assert.match(err({ price: -1, free: 1 }), /open\.price in firmkit\.json is the price of one call in cents/);
  assert.match(err({ price: 0.5 }), /whole number from 0 to 10000/);
  assert.match(err({ free: {} }), /no free calls and no price/);
  assert.match(err({ free: 1, prices: 2 }), /only "free" and "price", not prices/);
  assert.match(err([1]), /is a table like/);
  const c = appConfigOf(new Map([["index.js", "export default {}"]]), { open: { free: { google: 3 }, price: 2 } }, { worker: true });
  assert.ok("config" in c && c.config.open && c.config.open.price === 2 && c.config.open.free.google === 3);
  const s = appConfigOf(new Map([["index.html", "<p>hi</p>"]]), { open: { free: 3 } }, { worker: false });
  assert.ok("error" in s && /for worker apps/.test(s.error));
});

// ---------- Tiers, the day, the 402 ----------

await test("tier: no key: the ip tier per hashed IP and UTC day, then refused; the next day again", async () => {
  const w = world();
  const day1 = Date.parse("2026-12-21T10:00:00Z");
  const a = await call(w, { now: day1 });
  assert.equal(a.res.status, 200);
  assert.equal(a.res.headers.get("Firmkit-Free-Left"), "1");
  assert.deepEqual(a.outcome, { kind: "ip", how: "free", cents: 0 });
  const caller = JSON.parse(a.got!.headers.get(CALLER_HEADER)!);
  assert.equal(caller.kind, "ip");
  assert.equal(caller.paid, false);
  assert.match(caller.id, /^i_[A-Za-z0-9_-]{22}$/);
  assert.equal((await call(w, { now: day1 })).res.headers.get("Firmkit-Free-Left"), "0");
  const refused = await call(w, { now: day1 });
  assert.equal(refused.res.status, 402);
  assert.equal(refused.got, null, "the app never ran");
  assert.deepEqual(refused.outcome, { kind: "ip", how: "refused", cents: 0 });
  const next = await call(w, { now: day1 + 86_400_000 });
  assert.equal(next.res.status, 200);
  assert.equal(next.res.headers.get("Firmkit-Free-Left"), "1");
  assert.notEqual(JSON.parse(next.got!.headers.get(CALLER_HEADER)!).id, caller.id, "an ip id is new each day");
  assert.ok(w.made.every((n) => /:__open:ip-\d{1,2}$/.test(n)), "the IP counters, 16 shared objects");
});

await test("tier: a key carries what its identity proved: Google 4, email 3, a bought key 0; reset each UTC day", async () => {
  const w = world();
  const g = await mintKey(w.env, ref, "g_" + "A".repeat(24), "google");
  const e = await mintKey(w.env, ref, "e_" + "B".repeat(24), "email");
  const k = await mintKey(w.env, ref, "k_" + "C".repeat(24), "key");
  const t = Date.parse("2026-12-21T23:59:00Z");
  const lefts = [];
  for (let i = 0; i < 5; i++) lefts.push((await call(w, { headers: bearer(g), now: t })).res.status);
  assert.deepEqual(lefts, [200, 200, 200, 200, 402]);
  assert.equal((await call(w, { headers: bearer(e), now: t })).res.headers.get("Firmkit-Free-Left"), "2");
  const bought = await call(w, { headers: bearer(k), now: t });
  assert.equal(bought.res.status, 402, "a bought key has no free calls: those are for callers without one");
  const tomorrow = await call(w, { headers: bearer(g), now: t + 120_000 });
  assert.equal(tomorrow.res.headers.get("Firmkit-Free-Left"), "3");
  assert.equal(JSON.parse(tomorrow.got!.headers.get(CALLER_HEADER)!).id, "g_" + "A".repeat(24), "the same id every day");
});

await test("tier: a Firmkit company's app (AppGateway's signed proof, this host only, a minute)", async () => {
  const w = world();
  const proof = await signFrom(SECRET, { companyId: "co2", app: "agent", env: "production" }, "api.example.test");
  const a = await call(w, { headers: { [FROM_HEADER]: proof } });
  assert.equal(a.res.status, 200);
  const caller = JSON.parse(a.got!.headers.get(CALLER_HEADER)!);
  assert.equal(caller.kind, "firmkit");
  assert.match(caller.id, /^f_/);
  assert.equal((await call(w, { headers: { [FROM_HEADER]: proof } })).res.status, 402, "firmkit: 1 free call");
  // Another host's proof, an old one, or a forged one: just an IP
  const other = await signFrom(SECRET, { companyId: "co2", app: "agent", env: "production" }, "other.example.test");
  assert.equal(JSON.parse((await call(w, { headers: { [FROM_HEADER]: other } })).got!.headers.get(CALLER_HEADER)!).kind, "ip");
  const old = await signFrom(SECRET, { companyId: "co2", app: "agent", env: "production" }, "api.example.test", Date.now() - 120_000);
  assert.equal(JSON.parse((await call(w, { headers: { [FROM_HEADER]: old } })).got!.headers.get(CALLER_HEADER)!).kind, "ip");
  const forged = await signFrom("another-secret-entirely-0123456789", { companyId: "co2", app: "agent", env: "production" }, "api.example.test");
  assert.equal((await call(w, { headers: { [FROM_HEADER]: forged } })).res.status, 402, "a forged proof is an IP (whose 2 free calls are used)");
});

await test("402: x402's shape with Stripe: price, currency, more, key; buy only with live payments; 429 without a price", async () => {
  const w = world();
  forgetSellerMoney();
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }) });
  try {
    const url = new URL("https://api.example.test/run");
    const off = await openRefused(w.env, { target: target(), v: version(CFG), url, kind: "ip", balance: 0 });
    assert.equal(off.status, 402);
    const b0 = (await off.json()) as any;
    assert.deepEqual(b0.more, { email: 3, google: 4, key: "https://api.example.test/.firmkit/key" }, "kinds with more free calls than ip; firmkit's 1 isn't more than ip's 2");
    assert.equal(b0.buy, undefined, "no live payments: no buy");
    assert.equal(b0.free_left, 0);
    assert.equal(b0.price, 5);
    w.main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('co1', 'live', 'acct_co1', 1, 1, 1, 'x', 'x')`).run();
    forgetSellerMoney();
    const on = (await (await openRefused(w.env, { target: target(), v: version(CFG), url, kind: "google", balance: 3 })).json()) as any;
    assert.deepEqual(on, {
      error: "Payment required: the free calls for today are used and the credit is less than one call.",
      price: 5,
      currency: "eur",
      free_left: 0,
      balance: 3,
      more: { key: "https://api.example.test/.firmkit/key" },
      buy: "https://api.example.test/.firmkit/buy"
    });
    const free = await openRefused(w.env, { target: target(), v: version({ free: { ip: 1 }, price: 0 }), url, kind: "ip", balance: 0 });
    assert.equal(free.status, 429);
    assert.ok(Number(free.headers.get("Retry-After")) > 0);
    assert.equal(((await free.json()) as any).buy, undefined);
    // Through the gate with the hooks: the same answer
    for (let i = 0; i < 2; i++) await call(w, { hooks: openHooks });
    assert.equal((await call(w, { hooks: openHooks })).res.status, 402);
  } finally {
    s.restore();
  }
});

// ---------- Keys ----------

await test("keys: fk_<id>.<secret>, shown once, only the SHA-256 kept; a wrong or malformed one refused", async () => {
  const w = world();
  const key = await mintKey(w.env, ref, "g_" + "D".repeat(24), "google");
  assert.match(key, /^fk_g_D{24}\.[A-Za-z0-9_-]{43}$/);
  const rows = sqlOf(w, idOf(key)).prepare("SELECT hash FROM keys").all() as any[];
  assert.deepEqual(rows.map((r) => r.hash), [await sha256Hex(key)]);
  const dump = JSON.stringify(sqlOf(w, idOf(key)).prepare("SELECT * FROM keys").all()) + JSON.stringify(sqlOf(w, idOf(key)).prepare("SELECT * FROM who").all());
  assert.ok(!dump.includes(key.split(".")[1]), "the secret part is stored nowhere");
  const wrong = key.slice(0, -4) + "AAAA";
  assert.equal((await call(w, { headers: bearer(wrong) })).res.status, 401);
  assert.equal((await call(w, { headers: bearer("fk_nope") })).res.status, 401);
  assert.equal((await call(w, { headers: { cookie: `${KEY_COOKIE}=${key}` } })).res.status, 200, "the browser's cookie works too");
  assert.deepEqual(keyOf(new Request("https://x/", { headers: { authorization: "Bearer sk_other" } })), null, "another bearer token is the app's own");
});

// ---------- Paid calls, X-Price, the ledger ----------

/** An identity with credit: a test top-up credited through the object */
async function funded(w: World, id: string, cents: number) {
  const key = await mintKey(w.env, ref, id, id.startsWith("g_") ? "google" : "key");
  await openStub(w.env, ref, id).credit({ ref, id, kind: id.startsWith("g_") ? "google" : "key", pi: "pi_fund_" + id, cents, currency: "eur" });
  return key;
}

await test("paid: charged before the app, X-Price settles it, a 5xx is free, the key and X-Price never pass", async () => {
  const w = world();
  const key = await funded(w, "k_" + "E".repeat(24), 100);
  const a = await call(w, { headers: { ...bearer(key), cookie: `a=1; ${KEY_COOKIE}=${key}; b=2` } });
  assert.equal(a.res.status, 200);
  assert.equal(a.res.headers.get("Firmkit-Balance"), "95");
  assert.deepEqual(a.outcome, { kind: "key", how: "paid", cents: 5 });
  assert.equal(a.got!.headers.get("authorization"), null, "the key isn't the app's");
  assert.equal(a.got!.headers.get("cookie"), "a=1; b=2");
  assert.deepEqual(JSON.parse(a.got!.headers.get(CALLER_HEADER)!), { id: "k_" + "E".repeat(24), kind: "key", paid: true, balance: 95 });
  const priced = await call(w, { headers: bearer(key), answer: () => new Response("big", { headers: { "X-Price": "40" } }) });
  assert.equal(priced.res.headers.get("x-price"), null);
  assert.equal(priced.res.headers.get("Firmkit-Balance"), "55");
  assert.deepEqual(priced.outcome, { kind: "key", how: "paid", cents: 40 });
  const failed = await call(w, { headers: bearer(key), answer: () => new Response("oops", { status: 502 }) });
  assert.equal(failed.res.headers.get("Firmkit-Balance"), "55", "a failed answer costs nothing");
  // Over the balance once (the work is done), then refused
  const over = await call(w, { headers: bearer(key), answer: () => new Response("huge", { headers: { "X-Price": "99999" } }) });
  assert.equal(over.res.headers.get("Firmkit-Balance"), String(55 - 10000 + 0), "X-Price is capped at 10000 and may go below zero once");
  assert.equal((await call(w, { headers: bearer(key) })).res.status, 402);
  const rows = sqlOf(w, "k_" + "E".repeat(24)).prepare("SELECT cents, source, op, version FROM calls ORDER BY n").all() as any[];
  assert.deepEqual(rows.map((r) => [r.cents, r.source]), [[5, "config"], [40, "header"], [0, "failed"], [10000, "header"]]);
  assert.equal(rows[0].op, "GET /run");
  assert.equal(rows[0].version, "v1");
  const day = sqlOf(w, "k_" + "E".repeat(24)).prepare("SELECT paid, cents FROM days").get() as any;
  assert.deepEqual({ ...day }, { paid: 4, cents: 10045 }, "the day's totals agree with the rows");
  // A free call ignores X-Price
  const g = await mintKey(w.env, ref, "g_" + "F".repeat(24), "google");
  const free = await call(w, { headers: bearer(g), answer: () => new Response("x", { headers: { "X-Price": "50" } }) });
  assert.equal(free.res.headers.get("Firmkit-Free-Left"), "3");
  assert.equal(free.res.headers.get("x-price"), null);
});

await test("ledger: the call's row is written in the same transaction as the charge (no row, no charge)", async () => {
  const w = world();
  const id = "k_" + "G".repeat(24);
  const key = await funded(w, id, 50);
  sqlOf(w, id).exec("DROP TABLE calls");
  await assert.rejects(call(w, { headers: bearer(key) }));
  assert.equal((sqlOf(w, id).prepare("SELECT balance FROM who").get() as any).balance, 50, "the balance is unchanged");
  assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM days").get()!.n, 0);
});

await test("ledger: paid calls' rows kept 90 days, then rolled up: the days' totals keep them, top-ups stay", async () => {
  const w = world();
  const id = "k_" + "H".repeat(24);
  const key = await funded(w, id, 100);
  await call(w, { headers: bearer(key) });
  await call(w, { headers: bearer(key) });
  const st = w.storages.get(NAME + id);
  const alarm = await st.getAlarm();
  assert.ok(alarm && alarm >= Date.now() + OPEN_OBJECT_LIMITS.callMs - 60_000, "the alarm is set for the oldest row's 90 days");
  const db = sqlOf(w, id);
  db.prepare("UPDATE calls SET at = ? WHERE n = 1").run(Date.now() - OPEN_OBJECT_LIMITS.callMs - 1000);
  const before = { ...(db.prepare("SELECT SUM(paid) AS paid, SUM(cents) AS cents FROM days").get() as any) };
  await objectOf(w, id).alarm();
  assert.deepEqual((db.prepare("SELECT n FROM calls").all() as any[]).map((r) => r.n), [2]);
  assert.deepEqual({ ...(db.prepare("SELECT SUM(paid) AS paid, SUM(cents) AS cents FROM days").get() as any) }, before);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM topups").get()!.n, 1);
  assert.ok((await st.getAlarm()) > Date.now() + OPEN_OBJECT_LIMITS.callMs - 60_000, "the next for the row left");
});

await test("statement: GET /.firmkit/balance with a key shows that identity's rows only", async () => {
  const w = world();
  const a = await funded(w, "k_" + "I".repeat(24), 100);
  const b = await funded(w, "k_" + "J".repeat(24), 100);
  await call(w, { headers: bearer(a) });
  await call(w, { headers: bearer(a), answer: () => new Response("x", { headers: { "X-Price": "7" } }) });
  await call(w, { headers: bearer(b) });
  const rec = { version: version(CFG) } as any;
  const page = async (headers: Record<string, string>) => openPages(new Request("https://api.example.test/.firmkit/balance", { headers }), w.env, {} as any, target(), rec);
  const ra = await page(bearer(a));
  assert.equal(ra.status, 200);
  const sa = (await ra.json()) as any;
  assert.equal(sa.id, "k_" + "I".repeat(24));
  assert.equal(sa.balance, 88);
  assert.deepEqual(sa.calls.map((c: any) => [c.cents, c.source]), [[7, "header"], [5, "config"]]);
  assert.equal(sa.topups.length, 1);
  const sb = (await (await page(bearer(b))).json()) as any;
  assert.deepEqual(sb.calls.map((c: any) => c.cents), [5]);
  // B's id with A's secret: not B's key
  const mixed = `fk_${idOf(b)}.${a.split(".")[1]}`;
  assert.equal((await page(bearer(mixed))).status, 401);
  assert.equal((await page({})).status, 401);
});

// ---------- Stripe's events ----------

function paidSession(id: string, pi: string, cents = 500, extra: Record<string, string> = {}) {
  return {
    id,
    object: "checkout.session",
    payment_status: "paid",
    payment_intent: pi,
    amount_total: cents,
    currency: "eur",
    metadata: { fk_open: "1", fk_company: "co1", fk_app: "api", fk_env: "production", fk_key: "api", fk_region: "", fk_id: "k_" + "K".repeat(24), ...extra }
  };
}

await test("webhook: a credit once per payment, a refund by Stripe's total, also before its credit", async () => {
  const w = world();
  const refunded: Record<string, number> = {};
  const s = stripe({
    "GET /v1/payment_intents/pi_[a-z0-9]+": (_b, url) => {
      const pi = url.pathname.split("/").pop()!;
      return { id: pi, amount_received: 500, currency: "eur", latest_charge: { id: "ch_" + pi, amount_refunded: refunded[pi] || 0, payment_method_details: { card: { fingerprint: "fp_" + pi } } }, metadata: paidSession("cs", pi).metadata };
    }
  });
  try {
    const id = "k_" + "K".repeat(24);
    const ev = (type: string, object: unknown) => ({ id: "evt_" + Math.random(), type, account: "acct_co1", data: { object } });
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_1", "pi_1"))), true);
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_1", "pi_1"))), true);
    const bal = () => Number((sqlOf(w, id).prepare("SELECT balance FROM who").get() as any).balance);
    assert.equal(bal(), 500, "credited once");
    const refund = (pi: string, total: number) => openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_" + pi, object: "charge", payment_intent: pi, amount_refunded: total, metadata: paidSession("cs", pi).metadata }));
    await refund("pi_1", 200);
    await refund("pi_1", 200);
    assert.equal(bal(), 300, "the same total twice: once");
    await refund("pi_1", 500);
    assert.equal(bal(), 0);
    // Out of order: the refund first, then the payment (Stripe says it's refunded)
    refunded.pi_2 = 100;
    await refund("pi_2", 100);
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_2", "pi_2")));
    assert.equal(bal(), 400);
    // Another company's event, or not ours: nothing
    assert.equal(await openStripeEvent(w.env, "live", "co9", "acct_co9", ev("checkout.session.completed", paidSession("cs_3", "pi_3"))), false);
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", { ...paidSession("cs_4", "pi_4"), metadata: {} })), false);
  } finally {
    s.restore();
  }
});

await test("login by payment: a key bought later with a card that paid before brings that balance back", async () => {
  const w = world();
  const s = stripe({
    "GET /v1/payment_intents/pi_[a-z0-9]+": (_b, url) => {
      const pi = url.pathname.split("/").pop()!;
      return { id: pi, amount_received: 500, currency: "eur", latest_charge: { id: "ch", amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp_same" } } } };
    }
  });
  try {
    const first = "k_" + "L".repeat(24);
    const second = "k_" + "M".repeat(24);
    const ev = (cs: string, pi: string, id: string) => ({ type: "checkout.session.completed", data: { object: paidSession(cs, pi, 500, { fk_id: id }) } });
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("cs_a", "pi_a", first));
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("cs_b", "pi_b", second));
    assert.equal(Number((sqlOf(w, first).prepare("SELECT balance FROM who").get() as any).balance), 1000, "both payments on the card's first identity");
    const key = await mintKey(w.env, ref, second, "key");
    const a = await call(w, { headers: bearer(key) });
    assert.equal(a.res.headers.get("Firmkit-Balance"), "995");
    assert.equal(JSON.parse(a.got!.headers.get(CALLER_HEADER)!).id, first);
  } finally {
    s.restore();
  }
});

await test("buy: Checkout as a direct charge on the company's account, at least about €5, tagged on the session and its payment", async () => {
  const w = world();
  forgetSellerMoney();
  w.main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('co1', 'live', 'acct_co1', 1, 1, 1, 'x', 'x')`).run();
  const s = stripe({
    "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }),
    "POST /v1/checkout/sessions": () => ({ id: "cs_live_x", url: "https://checkout.stripe.com/c/pay/cs_live_x" })
  });
  try {
    const rec = { version: version(CFG) } as any;
    const buy = (amount: string, headers: Record<string, string> = {}) => openPages(new Request(`https://api.example.test/.firmkit/buy?amount=${amount}`, { headers: { "cf-connecting-ip": "203.0.113.9", ...headers } }), w.env, {} as any, target(), rec);
    assert.equal((await buy("4.99")).status, 400, "under the minimum");
    const r = await buy("5");
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "https://checkout.stripe.com/c/pay/cs_live_x");
    const c = s.seen.find((x) => x.path === "/v1/checkout/sessions")!;
    assert.equal(c.account, "acct_co1", "on the company's own account: a direct charge");
    assert.equal(c.key, "Bearer rk_live_fake", "the Connect key");
    const b = Object.fromEntries(c.body);
    assert.equal(b["line_items[0][price_data][unit_amount]"], "500");
    assert.equal(b["line_items[0][price_data][currency]"], "eur");
    for (const k of Object.keys(b)) assert.doesNotMatch(k, /application_fee|transfer_data|on_behalf_of/, "our fee: the Platform pricing rule's");
    for (const at of ["metadata", "payment_intent_data[metadata]"]) {
      assert.equal(b[`${at}[firmkit_app]`], "api", `${at}: revenue per app`);
      assert.equal(b[`${at}[openpolsia_company]`], "co1");
      assert.equal(b[`${at}[fk_company]`], "co1");
      assert.match(b[`${at}[fk_id]`], /^k_/);
    }
    // With a key: its own identity's credit
    const key = await mintKey(w.env, ref, "g_" + "O".repeat(24), "google");
    await buy("7.50", bearer(key));
    assert.equal(Object.fromEntries(s.seen.at(-1)!.body)["metadata[fk_id]"], "g_" + "O".repeat(24));
    // A few pages a day from one place (card testing)
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await buy("5")).status;
    assert.equal(last, 429);
  } finally {
    s.restore();
  }
});

// ---------- Names, regions, IPs ----------

await test("names and regions: company:app:env:__open:<id>, in the EU's jurisdiction for an EU company", async () => {
  const w = world();
  const key = await mintKey(w.env, { ...ref, region: "eu" }, "g_" + "N".repeat(24), "google");
  assert.deepEqual(w.made, ["eu/co1:api:production:__open:g_" + "N".repeat(24)]);
  const r = await call(w, { headers: bearer(key), v: version(CFG, "eu") });
  assert.equal(r.res.status, 200);
  await call(w, { v: version(CFG, "eu") });
  assert.ok(w.made.slice(1).every((n) => n.startsWith("eu/co1:api:production:__open:ip-")));
  // The preview's objects are the preview's
  await openStub(w.env, { ...ref, env: "preview" }, "x").ledger();
  assert.equal(w.made.at(-1), "co1:api:preview:__open:x");
});

await test("IPs: hashed with a daily salt (never stored), an IPv6 /64 is one caller, rows gone after 24 hours", async () => {
  const day = "2026-12-21";
  const a = await ipHash(SECRET, "203.0.113.7", day);
  assert.notEqual(a.hash, (await ipHash(SECRET, "203.0.113.7", "2026-12-22")).hash);
  assert.equal((await ipHash(SECRET, "2001:db8:1:2:aaaa::1", day)).hash, (await ipHash(SECRET, "2001:db8:1:2:bbbb::9", day)).hash);
  assert.notEqual((await ipHash(SECRET, "2001:db8:1:3::1", day)).hash, (await ipHash(SECRET, "2001:db8:1:2::1", day)).hash);
  const w = world();
  await call(w);
  const name = w.made[0];
  const st = w.storages.get(name);
  const rows = st.db.prepare("SELECT * FROM ips").all() as any[];
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes("203.0.113.7"));
  assert.ok((await st.getAlarm()) <= Date.now() + OPEN_OBJECT_LIMITS.ipMs);
  st.db.prepare("UPDATE ips SET at = ?").run(Date.now() - OPEN_OBJECT_LIMITS.ipMs - 1);
  await w.objects.get(name)!.alarm();
  assert.equal(st.db.prepare("SELECT COUNT(*) AS n FROM ips").get().n, 0);
});

// ---------- Agents' top-ups ----------

function agentWorld() {
  const w = world();
  const now = new Date().toISOString();
  for (const [id, email] of [["u_payer", "payer@example.com"], ["u_seller", "seller@example.com"]])
    w.main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'x', ?, 1, ?, ?)`).run(id, email, now, now);
  for (const [id, user, name] of [["co2", "u_payer", "Payer Co"], ["co1", "u_seller", "Seller Co"]])
    w.main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'x', ?)`).run(id, user, name, id, now);
  w.main.prepare(`INSERT INTO wallet (user_id, payment_method_id, created_at, updated_at) VALUES ('u_payer', 'pm_saved', ?, ?)`).run(now, now);
  w.main.prepare(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u_payer', 'cus_payer')`).run();
  w.main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('co1', 'live', 'acct_co1', 1, 1, 1, 'x', 'x')`).run();
  forgetSellerMoney();
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }) });
  const calls: { what: string; account: string; args: any; key: string }[] = [];
  let charge: (params: any) => any = (p) => ({ id: "pi_auto_" + calls.length, status: "succeeded", amount: p.amount });
  const real = { ...autoPayStripe };
  autoPayStripe.clone = async (_env, account, customer, pm, key) => {
    calls.push({ what: "clone", account, args: { customer, pm }, key });
    return { id: "pm_cloned" };
  };
  autoPayStripe.charge = async (_env, account, params, key) => {
    calls.push({ what: "charge", account, args: params, key });
    return charge(params);
  };
  const a = { target: target(), v: version(CFG), ref, id: "f_agent", payer: { companyId: "co2", app: "agent" } };
  return {
    w,
    a,
    calls,
    setCharge: (f: (p: any) => any) => (charge = f),
    done: () => {
      s.restore();
      Object.assign(autoPayStripe, real);
    }
  };
}

await test("agents: off by default (no consent: no Stripe call); the switch stores the consent text and time", async () => {
  const t = agentWorld();
  try {
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.equal(t.calls.length, 0);
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 2000);
    const row = t.w.q("SELECT * FROM open_autopay")[0];
    assert.equal(row.month_max_cents, 2000);
    assert.equal(row.consent_text, AUTOPAY_CONSENT("€20.00"));
    assert.ok(Date.parse(row.consented_at) > Date.now() - 60_000);
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 0);
    assert.equal(await openAutoPay(t.w.env, t.a), false, "off again");
    assert.equal(t.w.q("SELECT consent_text FROM open_autopay")[0].consent_text, AUTOPAY_CONSENT("€20.00"), "what they agreed to stays on record");
  } finally {
    t.done();
  }
});

await test("agents: the saved card cloned to the seller's account, one direct charge there, credited, logged", async () => {
  const t = agentWorld();
  try {
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 2000);
    assert.equal(await openAutoPay(t.w.env, t.a), true);
    const [clone, charge] = t.calls;
    assert.deepEqual([clone.what, clone.account, clone.args], ["clone", "acct_co1", { customer: "cus_payer", pm: "pm_saved" }]);
    assert.equal(charge.what, "charge");
    assert.equal(charge.account, "acct_co1", "on the seller's own account: a direct charge");
    const p = charge.args;
    assert.equal(p.amount, openMinimum("eur"));
    assert.equal(p.amount, 500);
    assert.equal(p.currency, "eur");
    assert.equal(p.payment_method, "pm_cloned");
    assert.equal(p.confirm, true);
    assert.equal(p.off_session, true);
    assert.equal(p.receipt_email, "payer@example.com", "the payer gets the seller's Stripe receipt");
    for (const k of ["transfer_data", "on_behalf_of", "transfer_group", "application_fee_amount", "application_fee_percent"]) assert.equal(k in p, false, `never ${k}: the Platform pricing rule takes our 10%, as on every payment there`);
    assert.equal(p.metadata.openpolsia_company, "co1", "tagged as the proxy tags: the fee checks and a founder's own account see it");
    assert.equal(p.metadata.firmkit_app, "api", "revenue per app");
    assert.match(clone.key, /^fkap_[0-9a-f-]{36}:pm$/);
    assert.equal(charge.key, clone.key.replace(/:pm$/, ":pi"), "one idempotency key per top-up");
    assert.equal(Number((sqlOf(t.w, "f_agent").prepare("SELECT balance FROM who").get() as any).balance), 500);
    assert.equal(t.w.q("SELECT status FROM open_autopay_charge")[0].status, "succeeded");
    assert.equal(t.w.logs.length, 1);
    assert.match(t.w.logs[0], /^co2: First top-up at Seller Co: EUR 5\.00 of credit in the app api of Seller Co, for your app agent/);
    // The webhook of that payment later: no second credit
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", { type: "payment_intent.succeeded", data: { object: { id: t.w.q("SELECT payment_intent FROM open_autopay_charge")[0].payment_intent, amount_received: 500, currency: "eur", metadata: { ...p.metadata } } } });
    assert.equal(Number((sqlOf(t.w, "f_agent").prepare("SELECT balance FROM who").get() as any).balance), 500);
    // The second top-up's line doesn't say "First"
    t.w.main.prepare("DELETE FROM open_autopay_charge WHERE status = 'pending'").run();
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: "f_other" }), true);
    assert.doesNotMatch(t.w.logs[1], /First top-up/);
  } finally {
    t.done();
  }
});

await test("agents: the month's most; one top-up in flight per caller; never for the seller itself or a preview", async () => {
  const t = agentWorld();
  try {
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 900);
    assert.equal(await openAutoPay(t.w.env, t.a), true);
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: "f_two" }), false, "500 + 500 is over 900");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 5000);
    t.w.main.prepare(`INSERT INTO open_autopay_charge (id, payer_company_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at) VALUES ('x', 'co2', 'co1', 'api', 'f_busy', 500, 'eur', 500, 'pending', ?)`).run(new Date().toISOString());
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: "f_busy" }), false, "one in flight");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, payer: { companyId: "co1", app: "x" } }), false, "the seller's own agents");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, target: target({ env: "preview" }) }), false, "previews never charge");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
  } finally {
    t.done();
  }
});

await test("agents: SCA required or declined: no credit, the 402 with the buy link, no retry of that seller for a day", async () => {
  const t = agentWorld();
  try {
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 5000);
    t.setCharge(() => {
      throw new StripeApiError(402, { error: { code: "authentication_required", payment_intent: { id: "pi_sca", status: "requires_action" } } });
    });
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.deepEqual(t.w.q("SELECT status, reason, payment_intent FROM open_autopay_charge")[0], { status: "failed", reason: "authentication_required", payment_intent: "pi_sca" });
    assert.equal(t.w.storages.has(NAME + "f_agent"), false, "nothing credited");
    t.setCharge((p) => ({ id: "pi_ok", status: "succeeded", amount: p.amount }));
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: "f_again" }), false, "no new try at that seller for a day");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
    // Through the gate: refused once, the hook, the 402 with buy
    const proof = await signFrom(SECRET, { companyId: "co2", app: "agent", env: "production" }, "api.example.test");
    await call(t.w, { headers: { [FROM_HEADER]: proof }, hooks: openHooks });
    const r = await call(t.w, { headers: { [FROM_HEADER]: proof }, hooks: openHooks });
    assert.equal(r.res.status, 402);
    assert.equal(((await r.res.json()) as any).buy, "https://api.example.test/.firmkit/buy");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1, "no loop: no second charge");
  } finally {
    t.done();
  }
});

await test("agents: through the gate: the free call, then one top-up and the call goes through", async () => {
  const t = agentWorld();
  try {
    await setAutoPay(t.w.env.DB, "co2", "u_payer", 2000);
    const proof = await signFrom(SECRET, { companyId: "co2", app: "agent", env: "production" }, "api.example.test");
    assert.equal((await call(t.w, { headers: { [FROM_HEADER]: proof }, hooks: openHooks })).res.headers.get("Firmkit-Free-Left"), "0");
    const paid = await call(t.w, { headers: { [FROM_HEADER]: proof }, hooks: openHooks });
    assert.equal(paid.res.status, 200);
    assert.equal(paid.res.headers.get("Firmkit-Balance"), "495");
    assert.equal(JSON.parse(paid.got!.headers.get(CALLER_HEADER)!).kind, "firmkit");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
  } finally {
    t.done();
  }
});

// ---------- Apps without "open"; the runtime's helper ----------

await test("apps without \"open\": the edge's gate, pages and cache rule only for an open worker version", () => {
  const edge = readFileSync(join(ROOT, "src/capabilities/hosting/app-edge.ts"), "utf8");
  assert.match(edge, /const open = rec\.version\?\.kind === "worker" && rec\.version\.open && !rec\.budget \? rec\.version : null;/);
  assert.match(edge, /if \(open && url\.pathname\.startsWith\(OPEN_PREFIX\) && this\.openPages\)/);
  assert.match(edge, /return open \? openCall\(env, target, open, request, req, go, this\.openHooks, \(o\) => \(timing\.open = o\)\) : go\(req\);/);
  assert.equal(edge.match(/openCall\(/g)?.length, 1, "one way in");
  const apps = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  assert.match(apps, /\.\.\.\(v\.kind === "worker" && this\.configOf\(v\)\?\.open \? \{ open: this\.configOf\(v\)!\.open \} : \{\}\)/, "a record has open only when its config does");
});

await test("getCaller (r42): the edge's caller, null without it; visitors can't send theirs", async () => {
  const src = runtimeModuleSource({} as any);
  assert.match(src, /export function getCaller\(request, env\)/);
  assert.ok(src.includes(`const CALLER_HEADER = "${CALLER_HEADER}";`));
  const serve = readFileSync(join(ROOT, "src/capabilities/hosting/app-serve.ts"), "utf8");
  assert.match(serve, /x-openpolsia-/, "visitorRequest removes every x-openpolsia-* header (CALLER_HEADER is one)");
  assert.ok(CALLER_HEADER.startsWith("x-openpolsia-"));
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
