// Open Access ("open" in openpolsia.json; app-open-config.ts, app-open-gate.ts,
// app-open-object.ts, app-open-pages.ts; research/open-access.md), in Node
// with the real AppOpen objects on SQLite, D1 on SQLite (every migration)
// and Stripe faked (no network: an unknown address fails the test):
// - the config: parsed, its errors, worker apps only, the shorthand
// - the tier: what a caller proved (ip, a key of a sign-in, a bought key,
//   a Firmkit company's app), the free calls per UTC day, the next day again
// - the 402 (x402's shape): price, currency, more, key, buy only with live
//   payments; free calls only: a 429
// - keys: fk_<object name>.<secret>, only the SHA-256 kept, a wrong one
//   refused; the object names opaque, per app incarnation; the app's id
//   (getCaller) another opaque one
// - a paid call: charged before the app, X-Price settles it (also over the
//   balance, once), a 5xx costs nothing, X-Price never reaches the caller,
//   the key never reaches the app, the caller does (getCaller)
// - the ledger: a row per paid call in the same transaction as the charge,
//   kept 90 days then rolled up into the days' totals, a caller's statement
//   shows its own rows only
// - Stripe's events: a credit once per payment, a refund by Stripe's total,
//   out of order too; login by payment
// - names and regions: company:app:env:__open:<incarnation>/<name>, the EU's
//   jurisdiction; an app made again never reaches the old balances
// - IPs: hashed with a daily salt, a /64 for IPv6, gone after 24 hours
// - agents' top-ups: off by default, the saved card cloned to the seller's
//   account and charged there (a direct charge: no transfer, no
//   on_behalf_of, our fee by the Platform pricing rule), the month's most,
//   SCA or a decline: the 402 and no retry, one top-up per idempotency key,
//   the caller company's log
// - the money review's fixes, one test each: no identity takeover by
//   buying, a refund after login by payment, maxPrice held and settled, a
//   throwing app, disputes, the switch only for the owner, the cap and the
//   webhook's row, alias chains, CORS preflights; IPs only in the objects
//   (never D1), the email link's limit per IP, deleting with credit,
//   currencies, the key cookie
// - apps without "open": nothing changes (the source)
//
// Run: node scripts/check.mjs open-access
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { edgeControlOf, fakeCompany, fakeLoader, fakeStorage } from "./app-fakes";
import { AppEdge } from "../src/capabilities/hosting/app-edge";
import { useAppTool } from "../src/capabilities/hosting/app-call";
import { resolveCompanyHost } from "../src/capabilities/hosting/company-host";
import { appConfigOf } from "../src/capabilities/hosting/app-config";
import { parseOpen } from "../src/capabilities/hosting/app-open-config";
import { CALLER_HEADER, CALLER_TOKEN_HEADER, KEY_COOKIE, OPEN_ONLY_HEADER, callerId, firmkitName, ipHash, keyOf, openCall, openStub, withoutKeyCookie, type OpenOutcome } from "../src/capabilities/hosting/app-open-gate";
import { JWKS_PATH, NO_ID_KEY, TOKEN_ISSUER, callerSub, jwksResponse, readCaller, signCaller } from "../src/capabilities/hosting/app-open-token";
import { AppOpen, OPEN_OBJECT_LIMITS } from "../src/capabilities/hosting/app-open-object";
import { OPEN_LIMITS, autoPayStripe, forgetSellerMoney, mintKey, openAutoPay, openCreditLeft, openHooks, openMinimum, openOrdersLeft, openOrdersTick, openOverview, openPages, openRefused, openStripeEvent, openWipe, orderBounds } from "../src/capabilities/hosting/app-open-pages";
import { TIED_SQL, agentPayer, mandateSpent } from "../src/capabilities/payments/agent-payer";
import { MANDATE, grantMandate, mandateFromCheckout, mandateRecord, mandateText, revokeMandate } from "../src/capabilities/payments/agent-mandate";
import { StripeApiError } from "../src/capabilities/payments/stripe-connect";
import { sha256Hex } from "../src/platform/encode";
import { ORDER_TERMS } from "../src/platform/order-terms";
import { runtimeModuleSource } from "../src/capabilities/hosting/app-runtime";
import { clearCredit, closeOrder } from "../src/capabilities/hosting/app-open-pages";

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
    return { bind: (...a: unknown[]) => stmt(q, a.map(conv)), first: async () => exec().results[0] ?? null, all: async () => exec(), run: async () => exec(), _exec: exec };
  };
  return { prepare: (q: string) => stmt(q), batch: async (list: any[]) => list.map((x) => x._exec()) } as unknown as D1Database;
}

// ---------- The world: AppOpen objects, Stripe, a company's object ----------

const SECRET = "test-secret-for-open-access-0123456789";
/** The caller token's key (OPEN_ID_SIGNING_KEY): an Ed25519 private JWK */
const newIdKey = async () => JSON.stringify(await crypto.subtle.exportKey("jwk", ((await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair).privateKey));
const ID_KEY = await newIdKey();
/** A caller token of the company co2's app "agent" for co1's app "api" (one call: each is taken once) */
const firm = async (o: { host?: string; method?: string; path?: string; now?: number; key?: string; secret?: string; caller?: string } = {}) =>
  (await signCaller({ OPEN_ID_SIGNING_KEY: o.key ?? ID_KEY, BETTER_AUTH_SECRET: o.secret ?? SECRET }, { caller: { companyId: o.caller ?? "co2", app: "agent" }, target: { companyId: "co1", app: "api" }, host: o.host ?? "api.example.test", method: o.method ?? "GET", path: o.path ?? "/run" }, o.now))!;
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
    OPEN_ID_SIGNING_KEY: ID_KEY,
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

const INC = "x";
const NAME = `co1:api:production:__open:${INC}/`;
const target = (o: Partial<{ companyId: string; env: "production" | "preview" }> = {}) => ({ companyId: o.companyId || "co1", slug: "co", app: "api", env: o.env || "production", via: "subdomain" }) as any;
const version = (open: any, region?: "eu", inc = INC) => ({ id: "v1", kind: "worker", open, host: { key: "api", incarnation: inc, classes: [], ...(region ? { region } : {}) } }) as any;
const CFG = { free: { ip: 2, email: 3, google: 4, firmkit: 1 }, price: 5 };
const ref = { companyId: "co1", key: "api", env: "production" as const, inc: INC };
/** What a browser's CORS preflight carries */
const PREFLIGHT = { origin: "https://site.example", "access-control-request-method": "POST" };
/** An object name (o_ + 24) */
const oid = (c: string) => "o_" + c.repeat(24);

/** One call through the gate; what the app got and what the caller got */
async function call(w: World, o: { headers?: Record<string, string>; v?: any; now?: number; answer?: (req: Request) => Response | Promise<Response>; hooks?: any; method?: string; body?: string } = {}) {
  let got: Request | null = null;
  let outcome: OpenOutcome | null = null;
  const req = new Request("https://api.example.test/run?x=1", { method: o.method || "GET", headers: { "cf-connecting-ip": "203.0.113.7", ...(o.headers || {}) }, ...(o.body !== undefined ? { body: o.body } : {}) });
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
const balanceOf = (w: World, id: string) => Number((sqlOf(w, id).prepare("SELECT balance FROM who").get() as any).balance);
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const callerOf = (r: { got: Request | null }) => JSON.parse(r.got!.headers.get(CALLER_HEADER)!);
const uid = (name: string) => callerId(SECRET, ref, name);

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
const liveAccount = (w: World) => {
  w.main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('co1', 'live', 'acct_co1', 1, 1, 1, 'x', 'x')`).run();
  forgetSellerMoney();
};

// ---------- The config ----------

await test("config: free per kind and a price; a number is the ip tier; maxPrice; worker apps only; clear errors", () => {
  assert.deepEqual(parseOpen({ free: { ip: 5, google: 50 }, price: 1 }, "openpolsia.json", true), { value: { free: { ip: 5, google: 50 }, price: 1 } });
  assert.deepEqual(parseOpen({ free: 20 }, "openpolsia.json", true), { value: { free: { ip: 20 }, price: 0 } });
  assert.deepEqual(parseOpen({ price: 2, maxPrice: 40 }, "openpolsia.json", true), { value: { free: {}, price: 2, maxPrice: 40 } });
  assert.deepEqual(parseOpen({ price: 2, maxPrice: 2 }, "openpolsia.json", true), { value: { free: {}, price: 2 } }, "maxPrice = price: as without it");
  assert.deepEqual(parseOpen(undefined, "openpolsia.json", true), {});
  const err = (raw: unknown, worker = true) => (parseOpen(raw, "firmkit.json", worker) as { error: string }).error;
  assert.match(err({ free: 5 }, false), /for worker apps/);
  assert.match(err({ free: { phone: 5 } }), /"phone" isn't a kind of caller; the kinds are ip, email, google, microsoft, firmkit/);
  assert.match(err({ free: { ip: 1.5 } }), /open\.free\.ip in firmkit\.json is a whole number/);
  assert.match(err({ price: -1, free: 1 }), /open\.price in firmkit\.json is the price of one call in cents/);
  assert.match(err({ price: 0.5 }), /whole number from 0 to 10000/);
  assert.match(err({ free: {} }), /no free calls and no price/);
  assert.match(err({ free: 1, prices: 2 }), /only "free", "price" and "maxPrice", not prices/);
  assert.match(err({ price: 5, maxPrice: 4 }), /open\.maxPrice in firmkit\.json .* from the price \(5\) to 10000/);
  assert.match(err({ free: 1, maxPrice: 4 }), /open\.maxPrice in firmkit\.json needs a price/);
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
  const caller = callerOf(a);
  assert.equal(caller.kind, "ip");
  assert.equal(caller.paid, false);
  assert.match(caller.id, /^u_[A-Za-z0-9_-]{22}$/);
  assert.equal((await call(w, { now: day1 })).res.headers.get("Firmkit-Free-Left"), "0");
  const refused = await call(w, { now: day1 });
  assert.equal(refused.res.status, 402);
  assert.equal(refused.got, null, "the app never ran");
  assert.deepEqual(refused.outcome, { kind: "ip", how: "refused", cents: 0 });
  const next = await call(w, { now: day1 + 86_400_000 });
  assert.equal(next.res.status, 200);
  assert.equal(next.res.headers.get("Firmkit-Free-Left"), "1");
  assert.notEqual(callerOf(next).id, caller.id, "an ip id is new each day");
  assert.ok(w.made.every((n) => /:__open:x\/ip-\d{1,2}$/.test(n)), "the IP counters, 16 shared objects");
});

await test("tier: a key carries what its identity proved: Google 4, email 3, a bought key 0; reset each UTC day", async () => {
  const w = world();
  const g = await mintKey(w.env, ref, oid("A"), "google");
  const e = await mintKey(w.env, ref, oid("B"), "email");
  const k = await mintKey(w.env, ref, oid("C"), "key");
  const t = Date.parse("2026-12-21T23:59:00Z");
  const lefts = [];
  for (let i = 0; i < 5; i++) lefts.push((await call(w, { headers: bearer(g), now: t })).res.status);
  assert.deepEqual(lefts, [200, 200, 200, 200, 402]);
  assert.equal((await call(w, { headers: bearer(e), now: t })).res.headers.get("Firmkit-Free-Left"), "2");
  const bought = await call(w, { headers: bearer(k), now: t });
  assert.equal(bought.res.status, 402, "a bought key has no free calls: those are for callers without one");
  const tomorrow = await call(w, { headers: bearer(g), now: t + 120_000 });
  assert.equal(tomorrow.res.headers.get("Firmkit-Free-Left"), "3");
  assert.equal(callerOf(tomorrow).id, await uid(oid("A")), "the same id every day");
});

await test("tier: a Firmkit company (its caller token: this host, method and path, a minute, once)", async () => {
  const w = world();
  const a = await call(w, { headers: { [CALLER_TOKEN_HEADER]: await firm() } });
  assert.equal(a.res.status, 200);
  const caller = callerOf(a);
  assert.equal(caller.kind, "firmkit");
  assert.equal(caller.id, await uid(await firmkitName(SECRET, "co1", "co2")));
  assert.equal((await call(w, { headers: { [CALLER_TOKEN_HEADER]: await firm() } })).res.status, 402, "firmkit: 1 free call");
  // Another host's, method's or path's token, an old one, one signed with another key or for another secret: just an IP
  for (const bad of [await firm({ host: "other.example.test" }), await firm({ method: "POST" }), await firm({ path: "/other" }), await firm({ now: Date.now() - 120_000 }), await firm({ key: await newIdKey() }), await firm({ secret: "another-secret-entirely-0123456789" })]) {
    assert.equal((await call(w, { headers: { [CALLER_TOKEN_HEADER]: bad } })).outcome!.kind, "ip");
  }
  assert.equal((await call(w, { headers: { [CALLER_TOKEN_HEADER]: "x.y.z" } })).res.status, 402, "a made-up token is an IP (whose 2 free calls are used)");
  // Listed for a delete (D1 open_object), by its opaque name only
  assert.deepEqual(w.q("SELECT object FROM open_object").map((r) => r.object), [await firmkitName(SECRET, "co1", "co2")]);
});

await test("402: x402's shape with Stripe: price, max_price, currency, more, key; buy only with live payments; 429 without a price", async () => {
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
    assert.equal(b0.max_price, undefined);
    liveAccount(w);
    const on = (await (await openRefused(w.env, { target: target(), v: version({ ...CFG, maxPrice: 40 }), url, kind: "google", balance: 3 })).json()) as any;
    assert.deepEqual(on, {
      error: "Payment required: the free calls for today are used and the credit is less than one call.",
      price: 5,
      max_price: 40,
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

await test("keys: fk_<name>.<secret>, shown once, only the SHA-256 kept; a wrong or malformed one refused", async () => {
  const w = world();
  const key = await mintKey(w.env, ref, oid("D"), "google");
  assert.match(key, /^fk_o_D{24}\.[A-Za-z0-9_-]{43}$/);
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
async function funded(w: World, id: string, cents: number, kind: "google" | "key" = "key", r = ref) {
  const key = await mintKey(w.env, r, id, kind);
  await openStub(w.env, r, id).credit({ ref: r, id, kind, pi: "pi_fund_" + id, cents, currency: "eur" });
  noteCredit(w, id, cents, r);
  return key;
}
/** What the real credit paths note in D1 (open_object credited, open_pi) */
function noteCredit(w: World, id: string, cents: number, r: { companyId: string; key: string; env: string; inc?: string } = ref) {
  w.main.prepare(`INSERT INTO open_object (company_id, app_key, env, inc, region, object, credited, created_at) VALUES (?, ?, ?, ?, '', ?, 1, 'x') ON CONFLICT(company_id, app_key, env, inc, object) DO UPDATE SET credited = 1`).run(r.companyId, r.key, r.env, r.inc || "", id);
  w.main.prepare(`INSERT INTO open_pi (company_id, pi, app_key, env, inc, region, object, cents, refunded) VALUES (?, ?, ?, ?, ?, '', ?, ?, 0) ON CONFLICT(company_id, pi) DO UPDATE SET cents = excluded.cents`).run(r.companyId, "pi_fund_" + id, r.key, r.env, r.inc || "", id, cents);
}

await test("paid: charged before the app, X-Price settles it up to maxPrice, a 5xx is free, the key and X-Price never pass", async () => {
  const w = world();
  const v = version({ ...CFG, maxPrice: 50 });
  const id = oid("E");
  const key = await funded(w, id, 200);
  const a = await call(w, { v, headers: { ...bearer(key), cookie: `a=1; ${KEY_COOKIE}=${key}; b=2` } });
  assert.equal(a.res.status, 200);
  assert.equal(a.res.headers.get("Firmkit-Balance"), "195");
  assert.deepEqual(a.outcome, { kind: "key", how: "paid", cents: 5 });
  assert.equal(a.got!.headers.get("authorization"), null, "the key isn't the app's");
  assert.equal(a.got!.headers.get("cookie"), "a=1; b=2");
  assert.deepEqual(callerOf(a), { id: await uid(id), kind: "key", paid: true, balance: 150 }, "the app sees what is left while maxPrice is held");
  const priced = await call(w, { v, headers: bearer(key), answer: () => new Response("big", { headers: { "X-Price": "40" } }) });
  assert.equal(priced.res.headers.get("x-price"), null);
  assert.equal(priced.res.headers.get("Firmkit-Balance"), "155");
  assert.deepEqual(priced.outcome, { kind: "key", how: "paid", cents: 40 });
  const failed = await call(w, { v, headers: bearer(key), answer: () => new Response("oops", { status: 502 }) });
  assert.equal(failed.res.headers.get("Firmkit-Balance"), "155", "a failed answer costs nothing");
  const over = await call(w, { v, headers: bearer(key), answer: () => new Response("huge", { headers: { "X-Price": "99999" } }) });
  assert.equal(over.res.headers.get("Firmkit-Balance"), "105", "X-Price is held to maxPrice (50)");
  const rows = sqlOf(w, id).prepare("SELECT held, cents, source, op, version FROM calls ORDER BY n").all() as any[];
  assert.deepEqual(rows.map((r) => [r.held, r.cents, r.source]), [[50, 5, "config"], [50, 40, "header"], [50, 0, "failed"], [50, 50, "header"]]);
  assert.equal(rows[0].op, "GET /run");
  assert.equal(rows[0].version, "v1");
  const day = sqlOf(w, id).prepare("SELECT paid, cents FROM days").get() as any;
  assert.deepEqual({ ...day }, { paid: 4, cents: 95 }, "the day's totals agree with the rows");
  // A free call ignores X-Price
  const g = await mintKey(w.env, ref, oid("F"), "google");
  const free = await call(w, { headers: bearer(g), answer: () => new Response("x", { headers: { "X-Price": "50" } }) });
  assert.equal(free.res.headers.get("Firmkit-Free-Left"), "3");
  assert.equal(free.res.headers.get("x-price"), null);
});

await test("ledger: the call's row is written in the same transaction as the charge (no row, no charge)", async () => {
  const w = world();
  const id = oid("G");
  const key = await funded(w, id, 50);
  sqlOf(w, id).exec("DROP TABLE calls");
  await assert.rejects(call(w, { headers: bearer(key) }));
  assert.equal(balanceOf(w, id), 50, "the balance is unchanged");
  assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM days").get()!.n, 0);
});

await test("ledger: paid calls' rows kept 90 days, then rolled up: the days' totals keep them, top-ups stay", async () => {
  const w = world();
  const id = oid("H");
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

await test("statement: GET /.firmkit/balance with a key shows that identity's rows only, by the id the app sees", async () => {
  const w = world();
  const a = await funded(w, oid("I"), 100);
  const b = await funded(w, oid("J"), 100);
  await call(w, { headers: bearer(a) });
  await call(w, { headers: bearer(a), answer: () => new Response("x", { headers: { "X-Price": "3" } }) });
  await call(w, { headers: bearer(b) });
  const rec = { version: version(CFG) } as any;
  const page = async (headers: Record<string, string>) => openPages(new Request("https://api.example.test/.firmkit/balance", { headers }), w.env, {} as any, target(), rec);
  const ra = await page(bearer(a));
  assert.equal(ra.status, 200);
  const sa = (await ra.json()) as any;
  assert.equal(sa.id, await uid(oid("I")));
  assert.equal(sa.balance, 92);
  assert.deepEqual(sa.calls.map((c: any) => [c.cents, c.source]), [[3, "header"], [5, "config"]]);
  assert.equal(sa.topups.length, 1);
  const sb = (await (await page(bearer(b))).json()) as any;
  assert.deepEqual(sb.calls.map((c: any) => c.cents), [5]);
  // B's name with A's secret: not B's key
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
    metadata: { fk_open: "1", fk_company: "co1", fk_app: "api", fk_env: "production", fk_key: "api", fk_inc: INC, fk_region: "", fk_obj: oid("K"), ...extra }
  };
}
const ev = (type: string, object: unknown) => ({ id: "evt_" + Math.random(), type, account: "acct_co1", data: { object } });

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
    const id = oid("K");
    await mintKey(w.env, ref, id, "key");
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_1", "pi_1"))), true);
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_1", "pi_1"))), true);
    assert.equal(balanceOf(w, id), 500, "credited once");
    const refund = (pi: string, total: number) => openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_" + pi, object: "charge", payment_intent: pi, amount_refunded: total, metadata: paidSession("cs", pi).metadata }));
    await refund("pi_1", 200);
    await refund("pi_1", 200);
    assert.equal(balanceOf(w, id), 300, "the same total twice: once");
    await refund("pi_1", 500);
    assert.equal(balanceOf(w, id), 0);
    // Out of order: the refund first, then the payment (Stripe says it's refunded)
    refunded.pi_2 = 100;
    await refund("pi_2", 100);
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", paidSession("cs_2", "pi_2")));
    assert.equal(balanceOf(w, id), 400);
    // Another company's event, or not ours: nothing
    assert.equal(await openStripeEvent(w.env, "live", "co9", "acct_co9", ev("checkout.session.completed", paidSession("cs_3", "pi_3"))), false);
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("checkout.session.completed", { ...paidSession("cs_4", "pi_4"), metadata: {} })), false);
  } finally {
    s.restore();
  }
});

/** A fresh identity as /buy makes it for a session (its object knows the session) */
async function bought(w: World, name: string, session: string) {
  await openStub(w.env, ref, name).expectSession({ id: name, session });
}

await test("login by payment: a key bought later with a card that paid before brings that balance back; its refund lowers that credit (2)", async () => {
  const w = world();
  const s = stripe({
    "GET /v1/payment_intents/pi_[a-z0-9]+": (_b, url) => {
      const pi = url.pathname.split("/").pop()!;
      return { id: pi, amount_received: 500, currency: "eur", latest_charge: { id: "ch", amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp_same" } } }, metadata: paidSession("cs", pi, 500, { fk_obj: pi === "pi_a" ? oid("L") : oid("M"), fk_new: "1" }).metadata };
    }
  });
  try {
    const first = oid("L");
    const second = oid("M");
    await bought(w, first, "cs_a");
    await bought(w, second, "cs_b");
    const paid = (cs: string, pi: string, id: string) => ev("checkout.session.completed", paidSession(cs, pi, 500, { fk_obj: id, fk_new: "1" }));
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paid("cs_a", "pi_a", first));
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paid("cs_b", "pi_b", second));
    assert.equal(balanceOf(w, first), 1000, "both payments on the card's first identity");
    assert.equal(balanceOf(w, second), 0);
    const key = await mintKey(w.env, ref, second, "key");
    const a = await call(w, { headers: bearer(key) });
    assert.equal(a.res.headers.get("Firmkit-Balance"), "995");
    assert.equal(callerOf(a).id, await uid(first));
    // (2) A refund of the second payment: Stripe's event names the second
    // identity; the credit it lowers is where it went (the first)
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_b", object: "charge", payment_intent: "pi_b", amount_refunded: 500, metadata: paidSession("cs", "pi_b", 500, { fk_obj: second, fk_new: "1" }).metadata }));
    assert.equal(balanceOf(w, first), 495);
  } finally {
    s.restore();
  }
});

await test("buy: Checkout as a direct charge on the company's account, at least about €5, tagged by opaque names on the session and its payment", async () => {
  const w = world();
  liveAccount(w);
  let n = 0;
  const s = stripe({
    "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }),
    "POST /v1/checkout/sessions": () => ({ id: `cs_live_x${++n}`, url: `https://checkout.stripe.com/c/pay/cs_live_x${n}` })
  });
  try {
    const rec = { version: version({ ...CFG, maxPrice: 20 }) } as any;
    const page = await openPages(new Request(`https://api.example.test/.firmkit/buy`), w.env, {} as any, target(), rec);
    const html = await page.text();
    assert.match(html, /One call costs €0\.05 \(the app may set it up to €0\.20 for a call/, "maxPrice on the buy page");
    const buy = (amount: string, headers: Record<string, string> = {}) => openPages(new Request(`https://api.example.test/.firmkit/buy?amount=${amount}`, { headers: { "cf-connecting-ip": "203.0.113.9", ...headers } }), w.env, {} as any, target(), rec);
    assert.equal((await buy("4.99")).status, 400, "under the minimum");
    const r = await buy("5");
    assert.equal(r.status, 303);
    assert.equal(r.headers.get("location"), "https://checkout.stripe.com/c/pay/cs_live_x1");
    const c = s.seen.find((x) => x.path === "/v1/checkout/sessions")!;
    assert.equal(c.account, "acct_co1", "on the company's own account: a direct charge");
    assert.equal(c.key, "Bearer rk_live_fake", "the Connect key");
    const b = Object.fromEntries(c.body);
    assert.equal(b["line_items[0][price_data][unit_amount]"], "500");
    assert.equal(b["line_items[0][price_data][currency]"], "eur");
    for (const k of Object.keys(b)) assert.doesNotMatch(k, /application_fee|transfer_data|on_behalf_of|client_reference_id/, "our fee: the Platform pricing rule's");
    for (const at of ["metadata", "payment_intent_data[metadata]"]) {
      assert.equal(b[`${at}[firmkit_app]`], "api", `${at}: revenue per app`);
      assert.equal(b[`${at}[openpolsia_company]`], "co1");
      assert.equal(b[`${at}[fk_company]`], "co1");
      assert.equal(b[`${at}[fk_inc]`], INC);
      assert.match(b[`${at}[fk_obj]`], /^o_[A-Za-z0-9_-]{24}$/);
      assert.equal(b[`${at}[fk_new]`], "1");
    }
    // With a key its object knows: its own identity's credit, no new one
    const key = await mintKey(w.env, ref, oid("O"), "google");
    await buy("7.50", bearer(key));
    const b2 = Object.fromEntries(s.seen.at(-1)!.body);
    assert.equal(b2["metadata[fk_obj]"], oid("O"));
    assert.equal(b2["metadata[fk_new]"], undefined);
    // A few pages a day from one place (card testing), counted in the IP counters
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await buy("5")).status;
    assert.equal(last, 429);
  } finally {
    s.restore();
  }
});

// ---------- (1) No identity takeover by buying ----------

await test("(1) takeover: a forged key buys a new identity; /done keys only the identity /buy made for that session; paying never gives a sign-in's tier", async () => {
  const w = world();
  liveAccount(w);
  const sessions = new Map<string, any>();
  let n = 0;
  const s = stripe({
    "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }),
    "POST /v1/checkout/sessions": (body) => {
      const id = `cs_live_t${++n}xxxxxxxxxx`;
      const meta: Record<string, string> = {};
      for (const [k, v] of body) if (k.startsWith("metadata[")) meta[k.slice(9, -1)] = v;
      sessions.set(id, { id, payment_status: "paid", payment_intent: "pi_t" + n, amount_total: 500, currency: "eur", metadata: meta });
      return { id, url: "https://checkout.stripe.com/c/pay/" + id };
    },
    "GET /v1/checkout/sessions/cs_live_[a-z0-9]+": (_b, url) => sessions.get(url.pathname.split("/").pop()!),
    "GET /v1/payment_intents/pi_[a-z0-9]+": (_b, url) => ({ id: url.pathname.split("/").pop(), amount_received: 500, currency: "eur", latest_charge: { amount_refunded: 0, payment_method_details: { card: { fingerprint: "fp_" + url.pathname } } } })
  });
  try {
    const rec = { version: version(CFG) } as any;
    const go = (path: string, headers: Record<string, string> = {}) => openPages(new Request("https://api.example.test" + path, { headers: { "cf-connecting-ip": "203.0.113.20", ...headers } }), w.env, {} as any, target(), rec);
    // The victim: signed in with Google, with credit
    const victim = oid("V");
    const vkey = await funded(w, victim, 300, "google");
    // A forged key with the victim's name and another secret: a new identity
    const forged = `fk_${victim}.${"A".repeat(43)}`;
    assert.equal((await go("/.firmkit/buy?amount=5", bearer(forged))).status, 303);
    const [cs1] = [...sessions.values()];
    assert.notEqual(cs1.metadata.fk_obj, victim, "the victim's name is never used without its key");
    assert.equal(cs1.metadata.fk_new, "1");
    const done1 = await go(`/.firmkit/buy/done?s=${cs1.id}`);
    const key1 = /fk_o_[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}/.exec(await done1.text())![0];
    assert.equal(idOf(key1), cs1.metadata.fk_obj);
    assert.equal(callerOf(await call(w, { headers: bearer(key1) })).kind, "key", "bought: a key's tier, never a sign-in's");
    assert.equal(balanceOf(w, victim), 300, "the victim's credit is untouched");
    // A session (paid) naming the victim, as if /buy had made it: no key
    sessions.set("cs_live_evilxxxxxxxxxx", { id: "cs_live_evilxxxxxxxxxx", payment_status: "paid", payment_intent: "pi_evil", amount_total: 500, currency: "eur", metadata: { ...cs1.metadata, fk_obj: victim } });
    const evil = await (await go(`/.firmkit/buy/done?s=cs_live_evilxxxxxxxxxx`)).text();
    assert.doesNotMatch(evil, /fk_o_/, "no key for an identity /buy didn't make for that session");
    assert.equal(sqlOf(w, victim).prepare("SELECT COUNT(*) AS n FROM keys").get()!.n, 1, "only the victim's own key");
    // The same session twice: one key
    assert.doesNotMatch(await (await go(`/.firmkit/buy/done?s=${cs1.id}`)).text(), /fk_o_/);
    // The victim's own key buys for the victim (its object confirmed it)
    await go("/.firmkit/buy?amount=5", bearer(vkey));
    assert.equal([...sessions.values()].at(-1).metadata.fk_obj, victim);
    // Stripe's metadata names no person: object names only
    for (const cs of sessions.values()) assert.ok(Object.values(cs.metadata).every((v: any) => !/google|@|203\.0\.113/.test(String(v))));
  } finally {
    s.restore();
  }
});

// ---------- (3) maxPrice: held, settled, never below zero ----------

await test("(3) maxPrice: held when the call starts, settled down to the price, never below zero; no top-up below zero or twice a call", async () => {
  const w = world();
  const v = version({ ...CFG, maxPrice: 50 });
  const id = oid("P");
  const key = await funded(w, id, 60);
  let during = -1;
  const r = await call(w, { v, headers: bearer(key), answer: () => ((during = balanceOf(w, id)), new Response("x", { headers: { "X-Price": "30" } })) });
  assert.equal(during, 10, "50 held while it runs");
  assert.equal(r.res.headers.get("Firmkit-Balance"), "30");
  // (8 of the second review) 30 left, 50 to hold: the last of the credit buys a last call; X-Price clamped to it
  let held = -1;
  const last = await call(w, { v, headers: bearer(key), answer: () => ((held = balanceOf(w, id)), new Response("x", { headers: { "X-Price": "45" } })) });
  assert.equal(last.res.status, 200);
  assert.equal(held, 0, "all 30 held");
  assert.equal(last.res.headers.get("Firmkit-Balance"), "0", "X-Price 45 clamped to the 30 held");
  // Less than the price: refused before the app runs, nothing goes below zero
  sqlOf(w, id).prepare("UPDATE who SET balance = 4").run();
  const no = await call(w, { v, headers: bearer(key) });
  assert.equal(no.res.status, 402);
  assert.equal(no.got, null);
  assert.equal(balanceOf(w, id), 4);
  // An agent below zero (a refund of spent credit): no top-up
  const agent = await firmkitName(SECRET, "co1", "co2");
  await openStub(w.env, ref, agent).take({ ref, id: agent, kind: "firmkit", free: CFG.free, price: 5, day: new Date().toISOString().slice(0, 10) });
  sqlOf(w, agent).prepare("UPDATE who SET balance = -5").run();
  let tries = 0;
  const hooks = { refused: openHooks.refused, autoPay: async () => (tries++, true) };
  await call(w, { v, headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks });
  assert.equal(tries, 0, "never while the balance is below zero");
  // At zero: one top-up a call, even when it adds nothing
  sqlOf(w, agent).prepare("UPDATE who SET balance = 0").run();
  const r2 = await call(w, { v, headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks });
  assert.equal(tries, 1);
  assert.equal(r2.res.status, 402);
});

// ---------- (4) An app that throws ----------

await test("(4) a throwing app: the held price goes back (source failed), the error goes on", async () => {
  const w = world();
  const id = oid("Q");
  const key = await funded(w, id, 100);
  await assert.rejects(
    call(w, {
      headers: bearer(key),
      answer: () => {
        throw new Error("boom");
      }
    }),
    /boom/
  );
  assert.equal(balanceOf(w, id), 100);
  assert.deepEqual({ ...(sqlOf(w, id).prepare("SELECT cents, source, settled FROM calls").get() as any) }, { cents: 0, source: "failed", settled: 1 });
});

// ---------- (5) Disputes ----------

await test("(5) disputes: funds withdrawn take the credit (once), reinstated give it back (once), also after login by payment", async () => {
  const w = world();
  const id = oid("R");
  await mintKey(w.env, ref, id, "key");
  await openStub(w.env, ref, id).credit({ ref, id, kind: "key", pi: "pi_d", cents: 500, currency: "eur" });
  const s = stripe({ "GET /v1/payment_intents/pi_d": () => ({ id: "pi_d", metadata: paidSession("cs", "pi_d", 500, { fk_obj: id }).metadata }) });
  try {
    const dispute = (type: string) => openStripeEvent(w.env, "live", "co1", "acct_co1", ev(type, { id: "dp_1", object: "dispute", payment_intent: "pi_d", amount: 500 }));
    assert.equal(await dispute("charge.dispute.funds_withdrawn"), true);
    assert.equal(balanceOf(w, id), 0);
    await dispute("charge.dispute.funds_withdrawn");
    assert.equal(balanceOf(w, id), 0, "once");
    await dispute("charge.dispute.funds_reinstated");
    await dispute("charge.dispute.funds_reinstated");
    assert.equal(balanceOf(w, id), 500, "back, once");
    // A dispute of another company's payment: not ours
    assert.equal(await openStripeEvent(w.env, "live", "co9", "acct_co9", ev("charge.dispute.funds_withdrawn", { id: "dp_2", payment_intent: "pi_d", amount: 500 })), false);
    const src = readFileSync(join(ROOT, "src/capabilities/payments/stripe-connect.ts"), "utf8");
    assert.match(src, /"charge\.dispute\.funds_withdrawn", "charge\.dispute\.funds_reinstated"\]\)/, "the webhook lets them through");
  } finally {
    s.restore();
  }
});

// ---------- Agents' top-ups ----------

ORDER_TERMS.effectiveAt = "2026-01-01T00:00:00Z";
function agentWorld() {
  const w = world();
  const now = new Date().toISOString();
  // The terms with orders are published (without them nothing can be ordered)
  w.main.prepare(`INSERT INTO terms_version (id, effective_at, terms_hash, privacy_hash, published_at) VALUES (?, ?, 'x', 'x', ?)`).run(ORDER_TERMS.id, ORDER_TERMS.effectiveAt, now);
  for (const [id, email] of [["u_payer", "payer@example.com"], ["u_seller", "seller@example.com"]])
    w.main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'x', ?, 1, ?, ?)`).run(id, email, now, now);
  for (const [id, user, name] of [["co2", "u_payer", "Payer Co"], ["co1", "u_seller", "Seller Co"]])
    w.main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES (?, ?, ?, ?, 'x', ?)`).run(id, user, name, id, now);
  w.main.prepare(`INSERT INTO wallet (user_id, payment_method_id, created_at, updated_at) VALUES ('u_payer', 'pm_saved', ?, ?)`).run(now, now);
  w.main.prepare(`INSERT INTO user_billing (user_id, stripe_customer_id) VALUES ('u_payer', 'cus_payer')`).run();
  liveAccount(w);
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }) });
  const calls: { what: string; account: string; args: any; key: string }[] = [];
  let charge: (params: any) => any = (p) => ({ id: "pi_auto_" + calls.length, status: "succeeded", amount: p.amount });
  // What Stripe has: the payments made, and which went back
  const at_stripe = new Map<string, { status: string; metadata: any; refunded: boolean; refunds?: { id?: string; status: string; amount: number; metadata?: Record<string, string> }[] }>();
  const real = { ...autoPayStripe };
  autoPayStripe.clone = async (_env, account, customer, pm, key) => {
    calls.push({ what: "clone", account, args: { customer, pm }, key });
    return { id: "pm_cloned" };
  };
  autoPayStripe.charge = async (_env, account, params, key) => {
    calls.push({ what: "charge", account, args: params, key });
    const pi = await charge(params);
    if (pi?.id) at_stripe.set(pi.id, { status: pi.status, metadata: params.metadata, refunded: false });
    return pi;
  };
  autoPayStripe.cancel = async (_env, account, pi) => {
    calls.push({ what: "cancel", account, args: { pi }, key: "" });
    return { id: pi, status: "canceled" };
  };
  autoPayStripe.refund = async (_env, account, pi, key) => {
    calls.push({ what: "refund", account, args: { pi }, key });
    const had = at_stripe.get(pi);
    if (had?.refunded && calls.filter((c) => c.what === "refund" && c.args.pi === pi)[0].key !== key) throw new StripeApiError(400, { error: { code: "charge_already_refunded" } });
    if (had) had.refunded = true;
    return { id: "re_" + pi };
  };
  autoPayStripe.find = async (_env, _account, a) => {
    const [id, p] = [...at_stripe].find(([id, p]) => (a.pi ? id === a.pi : p.metadata.fk_charge === a.order)) ?? [];
    return p ? { id, ...p, latest_charge: { refunded: p.refunded, amount_refunded: p.refunded ? 2495 : 0 } } : null;
  };
  autoPayStripe.refunds = async (_env, _account, pi) => at_stripe.get(pi)?.refunds ?? (at_stripe.get(pi)?.refunded ? [{ status: "succeeded", amount: 2495 }] : []);
  const a = { target: target(), v: version(CFG), ref, id: oid("Z"), payer: { companyId: "co2", app: "agent" } };
  // The payer's mandate (agent-mandate.ts), each newer than the last
  let at = Date.now() - 60_000;
  const allow = (cents: number, o: { user?: string; pm?: string; customer?: string } = {}) =>
    grantMandate(w.env.DB, { userId: o.user ?? "u_payer", cents, text: mandateText({ name: "Firmkit" }, cents), page: "billing", at: (at = Math.max(Date.now(), at + 1)), customer: o.customer ?? "cus_payer", paymentMethod: o.pm ?? "pm_saved", card: "visa 4242" });
  return {
    w,
    a,
    allow,
    calls,
    at_stripe,
    setCharge: (f: (p: any) => any) => (charge = f),
    done: () => {
      s.restore();
      Object.assign(autoPayStripe, real);
    }
  };
}

await test("agents: a company with its own card: orders on that card, never the main one; the main card's mandate doesn't carry over; gone: no card", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "ok");
    t.w.main.exec(`UPDATE company SET user_id = 'u_payer' WHERE id = 'co2'`);
    t.w.main.exec(`INSERT INTO company_card (company_id, user_id, stripe_customer_id, payment_method_id, card_label, chosen_at, created_at, updated_at) VALUES ('co2', 'u_payer', 'cus_co2', 'pm_own', 'Visa •••• 7777', 'x', 'x', 'x')`);
    const who = (await agentPayer(t.w.env, "co2", "co1"))!;
    assert.deepEqual([who.why, who.card], ["own", { pm: "pm_own", customer: "cus_co2", label: "Visa •••• 7777", own: true }]);
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.equal(t.calls.length, 0);
    t.w.main.exec(`UPDATE company_card SET gone_at = 'x'`);
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.card, null);
  } finally {
    t.done();
  }
});

await test("agents: off by default (no mandate: no Stripe call); the mandate keeps the text, its version and page, the card and the time; off keeps the record", async () => {
  const t = agentWorld();
  try {
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.equal(t.calls.length, 0);
    assert.equal(await t.allow(2000), true);
    const row = t.w.q("SELECT * FROM agent_mandate")[0];
    assert.equal(row.user_id, "u_payer", "one per person, not per company");
    assert.equal(row.month_max_cents, 2000);
    assert.equal(row.consent_text, "Let the AI of every company I pay for buy from other apps on Firmkit with my saved card, up to €20 a month in all. Receipts by email; off anytime on my account page.");
    assert.equal(row.consent_version, MANDATE.version);
    assert.equal(row.consent_page, "billing");
    assert.deepEqual([row.stripe_customer_id, row.payment_method_id, row.card_label], ["cus_payer", "pm_saved", "visa 4242"]);
    assert.ok(Date.parse(row.consented_at) > Date.now() - 120_000);
    assert.equal(await revokeMandate(t.w.env.DB, "u_payer"), true);
    assert.equal(await openAutoPay(t.w.env, t.a), false, "off: no top-up");
    assert.equal(t.calls.length, 0);
    const kept = t.w.q("SELECT consent_text, revoked_at FROM agent_mandate")[0];
    assert.match(kept.consent_text, /up to €20 a month/, "what they agreed to stays on record");
    assert.ok(kept.revoked_at);
    // A Checkout's webhook from before the turn-off (or again): nothing changes
    assert.equal(await mandateFromCheckout(t.w.env.DB, "u_payer", { agents_mandate: "2000", agents_mandate_page: "billing", agents_mandate_at: String(Date.now() - 3_600_000), agents_mandate_text: "old" }, { customer: "cus_payer", paymentMethod: "pm_saved" }), false);
    assert.ok(t.w.q("SELECT revoked_at FROM agent_mandate")[0].revoked_at, "still off");
    // Metadata nobody wrote (no time, no page, too much): nothing
    for (const bad of [{ agents_mandate: "2000" }, { agents_mandate: "999999999", agents_mandate_page: "billing", agents_mandate_at: String(Date.now()), agents_mandate_text: "x" }, { agents_mandate: "2000", agents_mandate_page: "elsewhere", agents_mandate_at: String(Date.now()), agents_mandate_text: "x" }])
      assert.equal(await mandateFromCheckout(t.w.env.DB, "u_payer", bad, { customer: "cus_payer", paymentMethod: "pm_saved" }), false);
    // On again (a newer yes, a later millisecond than the turn-off): on
    await new Promise((r) => setTimeout(r, 2));
    assert.equal(await t.allow(3500), true);
    assert.equal((await mandateRecord(t.w.env.DB, "u_payer"))!.revokedAt, null);
    assert.equal(await openAutoPay(t.w.env, t.a), true);
  } finally {
    t.done();
  }
});

await test("agents: the saved card cloned to the seller's account, one direct charge there, credited, logged", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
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
    assert.equal(p.metadata.fk_obj, oid("Z"));
    assert.match(clone.key, /^fkap_[0-9a-f-]{36}:pm$/);
    assert.equal(charge.key, clone.key.replace(/:pm$/, ":pi"), "one idempotency key per top-up");
    assert.equal(p.metadata.fk_charge, clone.key.replace(/:pm$/, ""), "the row the webhook credits by");
    assert.equal(balanceOf(t.w, oid("Z")), 500);
    assert.equal(t.w.q("SELECT status FROM open_autopay_charge")[0].status, "succeeded");
    assert.equal(t.w.logs.length, 1);
    assert.match(t.w.logs[0], /^co2: First top-up at Seller Co: €5\.00 of credit in the app api of Seller Co, for your app agent/);
    // The webhook of that payment later: no second credit
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", { type: "payment_intent.succeeded", data: { object: { id: t.w.q("SELECT payment_intent FROM open_autopay_charge")[0].payment_intent, amount_received: 500, currency: "eur", metadata: { ...p.metadata } } } });
    assert.equal(balanceOf(t.w, oid("Z")), 500);
    // The second top-up's line doesn't say "First"
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y") }), true);
    assert.doesNotMatch(t.w.logs[1], /First top-up/);
  } finally {
    t.done();
  }
});

await test("agents: the month's most; one top-up in flight per caller; never for the seller itself or a preview", async () => {
  const t = agentWorld();
  try {
    await t.allow(900);
    assert.equal(await openAutoPay(t.w.env, t.a), true);
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y") }), false, "500 + 500 is over 900");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
    await t.allow(5000);
    t.w.main.prepare(`INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, created_at) VALUES ('x', 'co2', 'u_payer', 'co1', 'api', ?, 500, 'eur', 500, 'pending', ?)`).run(oid("X"), new Date().toISOString());
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("X") }), false, "one in flight");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, payer: { companyId: "co1", app: "x" } }), false, "the seller's own agents");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, target: target({ env: "preview" }) }), false, "previews never charge");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
  } finally {
    t.done();
  }
});

await test("agents: one mandate per payer: its month's most spans every company they pay for, each top-up names the company that called", async () => {
  const t = agentWorld();
  try {
    const now = new Date().toISOString();
    t.w.main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at) VALUES ('co3', 'u_payer', 'Second Co', 'co3', 'x', ?)`).run(now);
    await t.allow(1000);
    assert.equal(await openAutoPay(t.w.env, t.a), true, "co2's first €5");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y"), payer: { companyId: "co3", app: "agent" } }), true, "co3's: the same mandate");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("X"), payer: { companyId: "co3", app: "agent" } }), false, "€10 used across both: the most");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("W") }), false, "co2 too");
    assert.deepEqual(t.w.q("SELECT payer_company_id AS c, payer_user_id AS u FROM open_autopay_charge ORDER BY created_at, payer_company_id"), [{ c: "co2", u: "u_payer" }, { c: "co3", u: "u_payer" }]);
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 2);
  } finally {
    t.done();
  }
});

await test("agents: no charge at a seller the payer owns or pays for; none with a card the mandate doesn't cover; none before migration 0203", async () => {
  const t = agentWorld();
  try {
    await t.allow(5000);
    // The seller is the payer's own company
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_payer' WHERE id = 'co1'`).run();
    assert.equal(await openAutoPay(t.w.env, t.a), false, "their own company");
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "seller");
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_seller' WHERE id = 'co1'`).run();
    // Another saved card since: not the one it covers
    t.w.main.prepare(`UPDATE wallet SET payment_method_id = 'pm_new' WHERE user_id = 'u_payer'`).run();
    assert.equal(await openAutoPay(t.w.env, t.a), false, "another card");
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "card");
    t.w.main.prepare(`UPDATE wallet SET payment_method_id = 'pm_saved' WHERE user_id = 'u_payer'`).run();
    assert.equal(t.calls.length, 0, "no Stripe call");
    // A team payer (payer-of.ts): their mandate, not the owner's
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.userId, "u_payer");
    // Before migration 0203: nobody's agents buy
    t.w.main.exec(`DROP TABLE agent_mandate`);
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "none");
    assert.equal(t.calls.length, 0);
  } finally {
    t.done();
  }
});

await test("agents: never at a seller tied to the calling company: an admin, member or owner of the caller who owns or runs the seller, or the payer as its admin; an unrelated seller is charged", async () => {
  const t = agentWorld();
  try {
    const now = new Date().toISOString();
    t.w.main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u_x', 'x', 'x@example.com', 1, ?, ?)`).run(now, now);
    await t.allow(5000);
    const member = (company: string, user: string, role: string) => t.w.main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`).run(company, user, role, now);
    const clear = () => t.w.main.exec(`DELETE FROM company_member; UPDATE "company" SET user_id = 'u_seller' WHERE id = 'co1'`);
    const refused = async (what: string) => {
      assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "seller", what);
      assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("T") }), false, what);
      clear();
    };
    // An admin of the calling company owns the seller
    member("co2", "u_x", "admin");
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_x' WHERE id = 'co1'`).run();
    await refused("admin owns the seller");
    // A plain member of the calling company owns the seller
    member("co2", "u_x", "member");
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_x' WHERE id = 'co1'`).run();
    await refused("member owns the seller");
    // A member of the calling company is the seller's admin
    member("co2", "u_x", "member");
    member("co1", "u_x", "admin");
    await refused("member is the seller's admin");
    // The payer is the seller's admin
    member("co1", "u_payer", "admin");
    await refused("payer is the seller's admin");
    // The calling company's owner owns the seller while a team member pays (TIED_SQL with another payer)
    const tied = (cp: string, sp: string) => t.w.main.prepare(`SELECT ${TIED_SQL("?1", "?2", "?3", "?4")} AS t`).get("co2", "co1", cp, sp)!.t;
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_payer' WHERE id = 'co1'`).run();
    assert.equal(tied("u_team", "u_payer"), 1, "owner owns the seller");
    clear();
    assert.equal(tied("u_team", "u_seller"), 0);
    assert.equal(tied("u_team", "u_payer"), 1, "the seller's payer owns the caller");
    // A plain member of the seller (no payouts, no admin) doesn't tie it
    member("co1", "u_x", "member");
    member("co2", "u_x", "member");
    assert.equal(t.calls.length, 0, "no Stripe call so far");
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.why, "ok");
    assert.equal(await openAutoPay(t.w.env, t.a), true, "an unrelated seller: charged");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
  } finally {
    t.done();
  }
});

await test("agents: tied between the check and the claim: the claim reads the teams in its own statement, no charge", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
    const db = t.w.env.DB;
    t.w.env.DB = {
      ...db,
      prepare: (q: string) => {
        if (/^\s*INSERT INTO open_autopay_charge/.test(q)) t.w.main.prepare(`INSERT INTO company_member (company_id, user_id, role, created_at) VALUES ('co1', 'u_payer', 'admin', ?)`).run(new Date().toISOString());
        return db.prepare(q);
      }
    };
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    t.w.env.DB = db;
    assert.equal(t.w.q("SELECT COUNT(*) AS n FROM open_autopay_charge")[0].n, 0, "not claimed");
    assert.equal(t.calls.length, 0, "no Stripe call");
  } finally {
    t.done();
  }
});

await test("agents: turned off between the check and the claim: the claim reads the mandate in its own statement, no charge", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
    const db = t.w.env.DB;
    t.w.env.DB = {
      ...db,
      prepare: (q: string) => {
        if (/^\s*INSERT INTO open_autopay_charge/.test(q)) t.w.main.prepare(`UPDATE agent_mandate SET revoked_at = ?, updated_at = ?`).run(new Date().toISOString(), new Date().toISOString());
        return db.prepare(q);
      }
    };
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    t.w.env.DB = db;
    assert.equal(t.w.q("SELECT COUNT(*) AS n FROM open_autopay_charge")[0].n, 0, "not claimed");
    assert.equal(t.calls.length, 0, "no Stripe call");
  } finally {
    t.done();
  }
});

await test("agents: SCA required or declined: no credit, the payment cancelled, the 402 with the buy link, no retry of that seller for a day", async () => {
  const t = agentWorld();
  try {
    await t.allow(5000);
    t.setCharge(() => {
      throw new StripeApiError(402, { error: { code: "authentication_required", payment_intent: { id: "pi_sca", status: "requires_action" } } });
    });
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    assert.deepEqual(t.w.q("SELECT status, reason, payment_intent FROM open_autopay_charge")[0], { status: "failed", reason: "authentication_required", payment_intent: "pi_sca" });
    assert.deepEqual(t.calls.filter((c) => c.what === "cancel").map((c) => c.args.pi), ["pi_sca"], "an unfinished payment is cancelled");
    assert.equal(t.w.storages.has(NAME + oid("Z")) ? sqlOf(t.w, oid("Z")).prepare("SELECT COUNT(*) AS n FROM topups").get()!.n : 0, 0, "nothing credited");
    t.setCharge((p) => ({ id: "pi_ok", status: "succeeded", amount: p.amount }));
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y") }), false, "no new try at that seller for a day");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
    // Through the gate: refused once, the hook, the 402 with buy
    await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
    const r = await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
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
    await t.allow(2000);
    assert.equal((await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks })).res.headers.get("Firmkit-Free-Left"), "0");
    const paid = await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
    assert.equal(paid.res.status, 200);
    assert.equal(paid.res.headers.get("Firmkit-Balance"), "495");
    assert.equal(callerOf(paid).kind, "firmkit");
    assert.equal(t.calls.filter((c) => c.what === "charge").length, 1);
  } finally {
    t.done();
  }
});

// ---------- Orders ----------

const orderCall = async (t: ReturnType<typeof agentWorld>, app: (r: Request) => Response | Promise<Response>, o: { order?: any; token?: string; hooks?: any; headers?: Record<string, string> } = {}) => {
  const url = "https://api.example.test/shirt";
  const order = { id: "fkor_" + crypto.randomUUID().replace(/-/g, ""), cents: 2495, currency: "eur", userId: "u_payer", paymentMethod: "pm_saved", ...o.order };
  const token = o.token ?? (await signCaller(t.w.env, { caller: { companyId: "co2", app: "useApp" }, target: { companyId: "co1", app: "api" }, host: "api.example.test", method: "POST", path: "/shirt", ...(o.order === null ? {} : { order }) }))!;
  const req = new Request(url, { method: "POST", body: '{"size":"M"}', headers: { [CALLER_TOKEN_HEADER]: token, ...o.headers } });
  let seen: Request | null = null;
  const res = await openCall(t.w.env, target(), version(CFG), req, req, async (r) => ((seen = r), app(r)), o.hooks === undefined ? (openHooks as any) : o.hooks, () => {});
  return { res, state: res.headers.get("Firmkit-Order-State"), seen: seen as Request | null, order, token };
};
const what = (t: ReturnType<typeof agentWorld>) => t.calls.map((c) => c.what);
const orderRow = (t: ReturnType<typeof agentWorld>, id: string) => t.w.q("SELECT * FROM open_autopay_charge").find((r: any) => r.id === id) as any;
const paidEvent = (t: ReturnType<typeof agentWorld>, pi: string, metadata: any) => openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("payment_intent.succeeded", { id: pi, amount_received: 2495, currency: "eur", metadata }));
/** Two minutes on: the next order there isn't held back by the last one */
const wait = (t: ReturnType<typeof agentWorld>) => t.w.main.exec("UPDATE open_autopay_charge SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-2 minutes')");
const shopId = (t: ReturnType<typeof agentWorld>) => firmkitName(t.w.env.BETTER_AUTH_SECRET as string, "co1", "co2");

await test("orders: a quote costs nothing and passes its price only from the platform; a visitor's order headers never reach the app", async () => {
  const t = agentWorld();
  try {
    const quote = () => Response.json({ order: "One shirt" }, { status: 402, headers: { "X-Order-Price": "2495", "Firmkit-Order-Price": "1", "Firmkit-Order-State": "placed" } });
    const q = await orderCall(t, quote, { order: null, headers: { "Firmkit-Order": "fkor_forged_forged_1", "Firmkit-Order-Price": "2495" } });
    assert.equal(q.res.status, 402);
    assert.equal(q.res.headers.get("firmkit-order-price"), "2495");
    assert.equal(q.res.headers.get("x-order-price"), null);
    assert.equal(q.state, null);
    assert.deepEqual([q.seen!.headers.get("firmkit-order"), q.seen!.headers.get("firmkit-order-price")], [null, null], "forged headers dropped");
    assert.equal(t.calls.length, 0, "no charge");
    // Not a whole price, or not a 402: no price (what it may cost: orderBounds, where the currency is known)
    for (const [status, price] of [[402, "0"], [402, "123456789"], [402, "24.95"], [200, "2495"]] as const)
      assert.equal((await orderCall(t, () => new Response("{}", { status, headers: { "X-Order-Price": price } }), { order: null })).res.headers.get("firmkit-order-price"), null, `${status} ${price}`);
  } finally {
    t.done();
  }
});

await test("orders: the exact price once on the saved card, no mandate needed, the app gets the order; 2xx: placed, no credit left, not in the month's most", async () => {
  const t = agentWorld();
  try {
    const r = await orderCall(t, () => Response.json({ number: 7 }));
    assert.equal(r.state, "placed");
    assert.deepEqual(what(t), ["clone", "charge"]);
    const c = t.calls[1];
    assert.deepEqual([c.account, c.args.amount, c.args.currency, c.args.receipt_email, c.key, c.args.metadata.fk_order], ["acct_co1", 2495, "eur", "payer@example.com", r.order.id + ":pi", r.order.id]);
    for (const k of ["transfer_data", "on_behalf_of", "application_fee_amount"]) assert.ok(!(k in c.args), k);
    assert.deepEqual([r.seen!.headers.get("firmkit-order"), r.seen!.headers.get("firmkit-order-price"), await r.seen!.text()], [r.order.id, "2495", '{"size":"M"}']);
    const row = orderRow(t, r.order.id);
    assert.deepEqual([row.status, row.cents, row.payer_user_id, row.payer_company_id], ["succeeded", 2495, "u_payer", "co2"]);
    assert.equal((await mandateSpent(t.w.env.DB, "u_payer")).length, 0, "not in the month's most");
    assert.equal(balanceOf(t.w, await shopId(t)), 0);
    // The same token again: refused, nothing charged, the app not run
    const again = await orderCall(t, () => new Response("ok"), { token: r.token });
    assert.deepEqual([again.res.status, again.state, again.seen, t.calls.length], [401, null, null, 2]);
    // A new token for the same order id: its row is taken, nothing charged
    const twice = await orderCall(t, () => new Response("ok"), { order: { id: r.order.id } });
    assert.deepEqual([twice.state, twice.seen, t.calls.length], ["refused", null, 2]);
    // The webhook of its payment: credited once
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("payment_intent.succeeded", { id: row.payment_intent, amount_received: 2495, currency: "eur", metadata: c.args.metadata }));
    assert.equal(balanceOf(t.w, await shopId(t)), 0);
    assert.deepEqual(what(t), ["clone", "charge"]);
    // A return, refunded by the seller, or a dispute: it was the order's money, so the caller owes nothing there
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_1", payment_intent: row.payment_intent, amount_refunded: 1000, metadata: c.args.metadata }));
    assert.equal(balanceOf(t.w, await shopId(t)), 0);
    for (const type of ["charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated"]) {
      await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev(type, { id: "dp_o", payment_intent: row.payment_intent, amount: 1495, metadata: c.args.metadata }));
      assert.equal(balanceOf(t.w, await shopId(t)), 0, type);
    }
    assert.equal((await orderCall(t, () => new Response("ok"))).state, "refused", "not within the minute");
    wait(t);
    assert.equal((await orderCall(t, () => new Response("ok"))).state, "placed", "and may order again");
  } finally {
    t.done();
  }
});

await test("orders: any other answer is refunded in full (409, 500); a refund that fails says so; no answer: unsure; its money is held in each case, never credit", async () => {
  for (const status of [409, 500, 302]) {
    const t = agentWorld();
    try {
      const r = await orderCall(t, () => new Response("no", { status, headers: { location: "/x", "Firmkit-Order-State": "placed" } }));
      assert.equal(r.state, "refunded", String(status));
      assert.deepEqual([what(t), t.calls[2].key], [["clone", "charge", "refund"], r.order.id + ":refund"]);
      assert.equal(orderRow(t, r.order.id).status, "failed");
      assert.equal(balanceOf(t.w, await shopId(t)), 0);
      // Stripe's own events after it change nothing
      const pi = orderRow(t, r.order.id).payment_intent;
      await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("payment_intent.succeeded", { id: pi, amount_received: 2495, currency: "eur", metadata: t.calls[1].args.metadata }));
      assert.equal(balanceOf(t.w, await shopId(t)), 0, "never credited after its refund");
    } finally {
      t.done();
    }
  }
  const t = agentWorld();
  try {
    autoPayStripe.refund = async () => {
      throw new Error("down");
    };
    assert.equal((await orderCall(t, () => new Response("no", { status: 409 }))).state, "kept");
    assert.equal(balanceOf(t.w, await shopId(t)), 0);
  } finally {
    t.done();
  }
  const u = agentWorld();
  try {
    const r = await orderCall(u, () => {
      throw new Error("boom");
    });
    assert.deepEqual([r.state, what(u)], ["unsure", ["clone", "charge"]]);
    assert.equal(balanceOf(u.w, await shopId(u)), 0);
  } finally {
    u.done();
  }
});

await test("orders: another payer or card than the one that said yes, a tied seller, another currency, a preview, no hooks: refused before any charge", async () => {
  const never = () => assert.fail("the app must not run") as never;
  const cases: [string, (t: ReturnType<typeof agentWorld>) => any][] = [
    ["another person", () => ({ order: { userId: "u_seller" } })],
    ["a card changed since", (t) => (t.w.main.exec("UPDATE wallet SET payment_method_id = 'pm_new'"), {})],
    ["no card", (t) => (t.w.main.exec("UPDATE wallet SET payment_method_id = NULL"), {})],
    ["tied", (t) => (t.w.main.exec("UPDATE company SET user_id = 'u_payer' WHERE id = 'co1'"), {})],
    ["another currency", () => ({ order: { currency: "usd" } })],
    ["over the most", () => ({ order: { cents: 10_001 } })],
    ["under the least", () => ({ order: { cents: 49 } })],
    ["no hooks", () => ({ hooks: null })]
  ];
  for (const [name, set] of cases) {
    const t = agentWorld();
    try {
      const r = await orderCall(t, never, set(t));
      assert.equal(r.state, "refused", name);
      assert.equal(t.calls.length, 0, name);
    } finally {
      t.done();
    }
  }
});

await test("orders: declined or the bank wants the cardholder: cancelled, the app not run; no answer from Stripe: the app not run, and a late payment is refunded by the job, which tells the buyer, never credited", async () => {
  const never = () => assert.fail("the app must not run") as never;
  for (const [status, state] of [["requires_action", "bank"], ["requires_payment_method", "declined"]] as const) {
    const t = agentWorld();
    try {
      t.setCharge(() => ({ id: "pi_x", status }));
      const r = await orderCall(t, never);
      assert.deepEqual([r.state, what(t)], [state, ["clone", "charge", "cancel"]]);
      assert.equal(orderRow(t, r.order.id).status, "failed");
    } finally {
      t.done();
    }
  }
  const t = orderWorld();
  try {
    t.setCharge(() => {
      throw new Error("socket hang up");
    });
    const r = await orderCall(t, never);
    assert.deepEqual([r.state, orderRow(t, r.order.id).status], ["stripe", "unknown"]);
    const meta = t.calls[1].args.metadata;
    t.at_stripe.set("pi_late", { status: "succeeded", metadata: meta, refunded: false });
    await paidEvent(t, "pi_late", meta);
    await paidEvent(t, "pi_late", meta);
    assert.deepEqual([orderRow(t, r.order.id).reason, t.mails.length], ["refund", 0], "the job's");
    assert.equal((await t.later(6)).over, 1);
    await paidEvent(t, "pi_late", meta);
    assert.deepEqual([what(t).filter((c) => c === "refund").length, balanceOf(t.w, await shopId(t)) || 0, orderRow(t, r.order.id).status, orderRow(t, r.order.id).payment_intent], [1, 0, "failed", "pi_late"]);
    assert.deepEqual(t.to("payer").map((m) => m.subject.replace(/^\S+ /, "")), ["order: was refunded"], "the promised email");
  } finally {
    t.done();
  }
});

/** agentWorld with our emails caught, and people to write to */
function orderWorld() {
  const t = agentWorld();
  Object.assign(t.w.env, { RESEND_API_KEY: "re_test", ADMIN_EMAILS: "admin@example.com" });
  const mails: { to: string; subject: string; text: string }[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    if (!String(input.url || input).includes("resend")) return inner(input, init);
    const m = JSON.parse(String(init?.body));
    mails.push({ to: String([m.to].flat()[0]), subject: m.subject, text: m.text });
    return new Response("{}");
  }) as typeof fetch;
  const to = (who: string) => mails.filter((m) => m.to === who + "@example.com");
  /** The job, minutes after the order */
  const later = (min: number) => openOrdersTick(t.w.env, Date.now() + min * 60_000);
  return { ...t, mails, to, later, done: () => ((globalThis.fetch = inner), t.done()) };
}

await test("orders: each step between the charge and the answer broken in turn (it fails, its answer is lost, or everything fails from there): the money, the credit, the message and the row agree", async () => {
  const APPS = { yes: () => new Response("ok"), no: () => new Response("no", { status: 409 }), none: () => { throw new Error("boom"); } } as const;
  let tried = 0;
  for (const says of ["yes", "no", "none"] as const)
    for (const how of ["fails", "lost", "all"] as const)
      for (let at = 1; ; at++) {
        const t = orderWorld();
        try {
          const id = await shopId(t);
          let on = false;
          let n = 0;
          let broke = "";
          const step = async (name: string, f: () => any) => {
            if (!on) return f();
            const k = ++n;
            if (how === "all" ? k < at : k !== at) return f();
            broke ||= name;
            if (how === "lost") await f();
            throw new Error("broken: " + name);
          };
          const wrap = (s: any, q: string): any => ({ ...Object.fromEntries(["run", "first", "all"].map((k) => [k, (...a: any[]) => step(`${k} ${q.trim().slice(0, 60)}`, () => s[k](...a))])), bind: (...a: any[]) => wrap(s.bind(...a), q) });
          const db = t.w.env.DB;
          t.w.env.DB = { batch: db.batch.bind(db), prepare: (q: string) => wrap(db.prepare(q), q) } as any;
          openStub(t.w.env, ref, id);
          const o: any = t.w.objects.get(NAME + id);
          for (const k of ["take", "credit", "settle", "refund"]) {
            const real = o[k].bind(o);
            o[k] = (a: any) => step(k, () => real(a));
          }
          const refund = autoPayStripe.refund;
          autoPayStripe.refund = (...a) => step("stripe refund", () => refund(...a));
          t.setCharge((p) => ((on = true), { id: "pi_o", status: "succeeded", amount: p.amount }));
          let ran = 0;
          const r = await orderCall(t, () => (ran++, APPS[says]()));
          on = false;
          const label = `${says}/${how}/${at} ${broke}: ${r.state}`;
          if (!broke) break;
          tried++;
          // What they were told is true at once
          const p = t.at_stripe.get("pi_o")!;
          assert.ok(["placed", "refunded", "kept", "unsure"].includes(String(r.state)), label);
          assert.equal(r.state === "placed", ran === 1 && says === "yes", label);
          assert.equal(r.state === "unsure", ran === 1 && says === "none", label);
          if (r.state === "refunded") assert.ok(p.refunded, label);
          // Then Stripe's events and the job, twice
          await paidEvent(t, "pi_o", t.calls[1].args.metadata);
          for (const min of [6, 21]) await t.later(min);
          if (p.refunded) await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_o", payment_intent: "pi_o", amount_refunded: 2495, metadata: p.metadata }));
          const row = orderRow(t, r.order.id);
          const left = `${label}, row ${row.status} ${row.reason}, balance ${balanceOf(t.w, id)}`;
          const bal = Number(balanceOf(t.w, id));
          if (r.state === "placed") {
            assert.ok(!p.refunded && bal === 0 && row.status === "succeeded" && ["placed", "person"].includes(row.reason), left);
          } else if (r.state === "unsure" || row.reason === "person") {
            // (kept with the database down too: nobody wrote that the app said no)
            if (r.state !== "unsure") assert.ok(r.state === "kept" && how === "all", left);
            assert.ok(!p.refunded && bal === 0 && row.reason === "person", left);
            assert.ok(t.to("payer").length && t.to("seller").length && t.to("admin").length, left);
          } else {
            assert.ok(p.refunded && row.status === "failed", left);
            assert.equal(bal, 0, left);
            if (r.state === "kept") assert.match(t.to("payer").at(-1)!.subject, /was refunded/, left);
          }
          // Nothing is owed: they can order again
          wait(t);
          t.setCharge(() => ({ id: "pi_next", status: "succeeded" }));
          assert.equal((await orderCall(t, () => new Response("ok"))).state, "placed", left);
        } finally {
          t.done();
        }
      }
  assert.ok(tried > 60, `${tried} breaks tried`);
});

await test("orders: stopped by a restart: before its app was asked the money goes back; asked: a person, the seller and the buyer are told, once; never charged: closed; a healthy one is left alone", async () => {
  const stop = async (t: ReturnType<typeof orderWorld>, set: string) => {
    const r = await orderCall(t, () => new Response("ok"));
    t.w.main.exec(`UPDATE open_autopay_charge SET ${set}`);
    return r;
  };
  // Pending, paid at Stripe, nothing credited: the webhook only says it's paid (its call may still run), the job refunds
  const t = orderWorld();
  try {
    let hang = false;
    t.setCharge(() => new Promise(() => (hang = true)));
    void orderCall(t, () => assert.fail("the app must not run") as never);
    while (!hang) await new Promise((r) => setTimeout(r, 5));
    const meta = t.calls[1].args.metadata;
    t.at_stripe.set("pi_dead", { status: "succeeded", metadata: meta, refunded: false });
    await paidEvent(t, "pi_dead", meta);
    const row = () => orderRow(t, meta.fk_order);
    assert.deepEqual([row().status, row().reason, t.at_stripe.get("pi_dead")!.refunded], ["succeeded", null, false], "not refunded from the webhook");
    assert.equal(t.w.q("SELECT COUNT(*) AS n FROM open_pi")[0].n, 0, "nor credited");
    assert.deepEqual(await t.later(4), { over: 0, person: 0, stuck: 0 }, "not yet: it may be running");
    assert.deepEqual(await t.later(6), { over: 1, person: 0, stuck: 0 });
    assert.deepEqual([row().status, t.at_stripe.get("pi_dead")!.refunded], ["failed", true]);
    assert.match(t.to("payer")[0].text, /€24\.95.*wasn't placed\. The payment goes back to the card in full/s);
    await paidEvent(t, "pi_dead", meta);
    assert.deepEqual(await t.later(21), { over: 0, person: 0, stuck: 0 }, "once");
  } finally {
    t.done();
  }
  // Asked, and no word of the app
  const u = orderWorld();
  try {
    const r = await stop(u, "reason = 'asked'");
    assert.deepEqual(await u.later(6), { over: 0, person: 1, stuck: 0 });
    assert.equal(u.at_stripe.get(orderRow(u, r.order.id).payment_intent)!.refunded, false, "it may be placed: never refunded by itself");
    for (const who of ["payer", "seller", "admin"]) assert.equal(u.to(who).length, 1, who);
    assert.match(u.to("payer")[0].text, /may or may not be placed/);
    assert.ok(u.w.logs.some((l) => /An order of €24\.95 in your app api .* gave no clear answer/.test(l)), "and in the seller's log");
    assert.deepEqual(await u.later(21), { over: 0, person: 0, stuck: 0 });
    assert.equal(u.mails.length, 3, "once");
  } finally {
    u.done();
  }
  // Never charged, and one that may still be paid (cancelled)
  for (const status of [null, "requires_action"]) {
    const v = orderWorld();
    try {
      const r = await stop(v, "status = 'unknown', reason = 'no answer', payment_intent = NULL");
      const pi = [...v.at_stripe.keys()][0];
      if (status) v.at_stripe.get(pi)!.status = status;
      else v.at_stripe.clear();
      assert.equal((await v.later(6)).over, status ? 1 : 0, "Stripe may be late to list it");
      await v.later(21);
      assert.equal(orderRow(v, r.order.id).status, "failed");
      assert.equal(what(v).includes("cancel"), !!status);
      assert.equal(what(v).filter((c) => c === "charge").length, 1, "never charged again");
      assert.match(v.to("payer")[0].text, /The card wasn't charged/);
    } finally {
      v.done();
    }
  }
  const h = orderWorld();
  try {
    await orderCall(h, () => new Response("ok"));
    wait(h);
    await orderCall(h, () => new Response("no", { status: 409 }));
    assert.deepEqual([await h.later(30), h.mails.length], [{ over: 0, person: 0, stuck: 0 }, 0]);
  } finally {
    h.done();
  }
});

await test("orders: a refund that keeps failing is tried again with another key; the buyer, the seller and the admins hear of it, not every time; it ends when Stripe takes it", async () => {
  const t = orderWorld();
  try {
    const refund = autoPayStripe.refund;
    const keys = new Set<string>();
    autoPayStripe.refund = async (_e, _a, _p, key) => {
      keys.add(key);
      throw new StripeApiError(400, { error: { message: "Insufficient funds in your Stripe balance" } });
    };
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    assert.equal(r.state, "kept");
    assert.deepEqual([orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason], ["succeeded", "refund"]);
    for (const min of [6, 45, 60, 120]) await t.later(min);
    assert.ok(keys.size >= 3, "Stripe repeats a refusal under the same key for a day");
    assert.deepEqual([t.to("admin").length, t.to("seller").length], [1, 1]);
    assert.match(t.to("payer")[0].text, /the refund didn't go through yet/);
    autoPayStripe.refund = refund;
    assert.equal((await t.later(180)).over, 1);
    assert.deepEqual([orderRow(t, r.order.id).status, balanceOf(t.w, await shopId(t))], ["failed", 0]);
    assert.match(t.to("payer").at(-1)!.subject, /was refunded/);
  } finally {
    t.done();
  }
});

await test("orders: a payment that comes in while its call gives up on Stripe is refunded, never credited; Stripe's answer cut off: not 'nothing was charged'", async () => {
  const t = orderWorld();
  try {
    let no: any;
    t.setCharge(() => new Promise((_r, rej) => (no = rej)));
    const p = orderCall(t, () => assert.fail("the app must not run") as never);
    while (!no) await new Promise((r) => setTimeout(r, 5));
    const meta = t.calls[1].args.metadata;
    // The webhook has read the row, and the call ends before the webhook writes
    const db = t.w.env.DB;
    let state: any;
    t.w.env.DB = {
      batch: db.batch.bind(db),
      prepare: (q: string) => {
        const s = db.prepare(q);
        if (!/SET status = 'succeeded'/.test(q)) return s;
        return { bind: (...a: any[]) => ({ run: async () => (state ?? (no(new Error("timeout")), (state = (await p).state)), s.bind(...a).run()) }) };
      }
    } as any;
    await paidEvent(t, "pi_race", meta);
    assert.deepEqual([state, orderRow(t, meta.fk_order).status, balanceOf(t.w, await shopId(t)) || 0, what(t).filter((c) => c === "refund").length], ["stripe", "succeeded", 0, 0]);
    t.at_stripe.set("pi_race", { status: "succeeded", metadata: meta, refunded: false });
    await t.later(6);
    assert.deepEqual([orderRow(t, meta.fk_order).status, t.at_stripe.get("pi_race")!.refunded, t.to("payer").length], ["failed", true, 1]);
  } finally {
    t.done();
  }
  const u = orderWorld();
  try {
    u.setCharge(() => ({}));
    const r = await orderCall(u, () => assert.fail("the app must not run") as never);
    assert.deepEqual([r.state, orderRow(u, r.order.id).status], ["stripe", "unknown"]);
  } finally {
    u.done();
  }
});

await test("orders: a placed order's payment isn't in a deleted app's refunds, and a refunded order isn't a top-up in the overview", async () => {
  const t = orderWorld();
  try {
    await t.allow(2000);
    const id = await shopId(t);
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id }), true);
    await new Promise((r) => setTimeout(r, 5));
    const placed = await orderCall(t, () => new Response("ok"));
    wait(t);
    assert.equal((await orderCall(t, () => new Response("no", { status: 409 }))).state, "refunded");
    autoPayStripe.refund = async () => {
      throw new Error("down");
    };
    assert.equal((await orderCall(t, () => new Response("no", { status: 409 }))).state, "kept");
    const left = await openCreditLeft(t.w.env, "co1");
    assert.ok(left && left.refunds.length >= 1);
    assert.ok(!left!.refunds.some((r) => r.payment_intent === orderRow(t, placed.order.id).payment_intent), left!.text);
    assert.equal(left!.refunds.reduce((n, r) => n + r.amount, 0), Number(balanceOf(t.w, id)), "the refunds cover the credit");
    const [o] = (await openOverview(t.w.env, "co1", [{ app: "api", env: "production", ref }])) as any[];
    assert.deepEqual(o.agentTopUps, { count: 2, cents: 500 + 2495, currency: "eur" }, "the top-up and the placed order");
  } finally {
    t.done();
  }
});

await test("(M1) orders: no clear answer: the money is held, not credit, and not in a deleted app's refunds; the seller or we settle it in Stripe, by a refund or by the payment's metadata, and the buyer hears it", async () => {
  for (const how of ["refund", "placed", "refunded"] as const) {
    const t = orderWorld();
    try {
      const id = await shopId(t);
      const r = await orderCall(t, () => { throw new Error("timeout"); });
      const pi = orderRow(t, r.order.id).payment_intent;
      assert.deepEqual([r.state, balanceOf(t.w, id)], ["unsure", 0]);
      assert.equal(await openCreditLeft(t.w.env, "co1"), null, "nothing to refund as unused credit");
      assert.equal((await t.later(6)).person, 1);
      assert.match(t.to("payer")[0].text, /The money is held: it is no credit in that app/);
      assert.match(t.to("seller")[0].text, new RegExp(`stripeWrite POST /v1/payment_intents/${pi} .*"order": "placed"`));
      assert.match(t.to("admin")[0].subject, /needs a person/);
      assert.deepEqual([await t.later(21), t.to("payer").length], [{ over: 0, person: 0, stuck: 0 }, 1], "waits for them, without more mail");
      const p = t.at_stripe.get(pi)!;
      if (how === "refund") {
        p.refunded = true;
        await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_u", payment_intent: pi, amount_refunded: 2495, metadata: p.metadata }));
      } else p.metadata = { ...p.metadata, order: how };
      assert.equal((await t.later(36)).over, 1, how);
      assert.deepEqual([orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason], how === "placed" ? ["succeeded", "placed"] : ["failed", how === "refund" ? "refunded: no clear answer" : "refunded another way"]);
      assert.match(t.to("payer").at(-1)!.subject, { refund: /was refunded/, placed: /is placed/, refunded: /was paid back/ }[how]);
      assert.deepEqual([balanceOf(t.w, id), what(t).includes("refund"), t.to("payer").length], [0, false, 2]);
      assert.deepEqual(await t.later(51), { over: 0, person: 0, stuck: 0 });
    } finally {
      t.done();
    }
  }
});

await test("(M2) orders: a refund still pending says so, and one that fails after Stripe took it goes to people, once, never as over; a return of a placed order is the seller's own", async () => {
  for (const noted of [false, true]) {
    const t = orderWorld();
    try {
      const real = autoPayStripe.refund;
      autoPayStripe.refund = async (...a) => ({ ...(await real(...a)), status: noted ? "succeeded" : "pending" });
      const r = await orderCall(t, () => new Response("no", { status: 409 }));
      const pi = orderRow(t, r.order.id).payment_intent;
      const p = t.at_stripe.get(pi)!;
      assert.deepEqual([r.state, orderRow(t, r.order.id).status], noted ? ["refunded", "failed"] : ["pending", "succeeded"]);
      if (!noted) {
        p.refunds = [{ status: "pending", amount: 2495 }];
        assert.equal((await t.later(6)).over, 0, "not over while it is pending");
        assert.ok(!t.to("payer").some((m) => /was refunded/.test(m.subject)));
      }
      p.refunded = false;
      p.refunds = [{ id: "re_1", status: "failed", amount: 2495 }];
      const failed = () => openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_1", object: "refund", payment_intent: pi, amount: 2495, status: "failed", metadata: {} }));
      assert.equal(await failed(), true);
      await t.later(21);
      await failed();
      await t.later(36);
      assert.deepEqual([orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason], ["succeeded", "bounced"]);
      for (const who of ["payer", "seller"]) assert.equal(t.to(who).filter((m) => /refund (didn't reach the card|failed at Stripe)/.test(m.text)).length, 1, who);
      assert.ok(t.to("admin").some((m) => /its refund failed/.test(m.text + m.subject) || /needs a person/.test(m.subject)));
      assert.deepEqual([what(t).filter((c) => c === "refund").length, balanceOf(t.w, await shopId(t))], [1, 0], "not tried again by itself, and no credit");
      // The seller refunds it once more: over
      p.refunded = true;
      p.refunds = [...p.refunds!, { status: "succeeded", amount: 2495 }];
      assert.equal((await t.later(51)).over, 1);
      assert.match(t.to("payer").at(-1)!.subject, /was refunded/);
    } finally {
      t.done();
    }
  }
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => new Response("ok"));
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_2", payment_intent: orderRow(t, r.order.id).payment_intent, amount: 500, status: "failed", metadata: {} }));
    assert.deepEqual([orderRow(t, r.order.id).reason, t.mails.length], ["placed", 0]);
    assert.equal(await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_3", payment_intent: "pi_other", amount: 500, metadata: {} })), false, "not an order");
  } finally {
    t.done();
  }
  assert.match(readFileSync(join(ROOT, "src/capabilities/payments/stripe-connect.ts"), "utf8"), /OPEN_ASK = new Set\(\["charge\.refunded", "refund\.failed"/);
});

await test("(M3) orders: two yeses at once charge once; another buyer isn't held back", async () => {
  const t = orderWorld();
  try {
    const two = await Promise.all([orderCall(t, () => new Response("ok")), orderCall(t, () => new Response("ok"))]);
    assert.deepEqual([two.map((x) => x.state).sort(), what(t).filter((c) => c === "charge").length], [["placed", "refused"], 1]);
    // A row that still runs, however old; and someone else's
    wait(t);
    t.w.main.exec("UPDATE open_autopay_charge SET reason = 'asked'");
    assert.equal((await orderCall(t, () => new Response("ok"))).state, "refused");
    t.w.main.exec("UPDATE open_autopay_charge SET payer_user_id = 'u_other'");
    assert.equal((await orderCall(t, () => new Response("ok"))).state, "placed");
  } finally {
    t.done();
  }
});

await test("(M4) orders: the emails go to who ordered, also after the company changed hands, never to the new owner; one that is stuck writes once a week", async () => {
  const t = orderWorld();
  try {
    const now = new Date().toISOString();
    t.w.main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u_new', 'x', 'new@example.com', 1, ?, ?)`).run(now, now);
    const real = autoPayStripe.refund;
    autoPayStripe.refund = async () => { throw new Error("no balance"); };
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    t.w.main.exec("UPDATE company SET user_id = 'u_new' WHERE id = 'co2'");
    for (let h = 1; h < 48; h += 5) await t.later(h * 60);
    assert.deepEqual([t.to("payer").length, t.to("seller").length, t.to("admin").length, t.to("new").length], [1, 1, 1, 0], "two days, one email each");
    autoPayStripe.refund = real;
    await t.later(50 * 60);
    assert.deepEqual([orderRow(t, r.order.id).status, t.to("payer").length, t.to("new").length], ["failed", 2, 0]);
  } finally {
    t.done();
  }
});

/** Days pass: the alerts sent before are that much older (alert_log goes by the real time) */
const days = (t: ReturnType<typeof agentWorld>, n: number) => t.w.main.exec(`UPDATE alert_log SET last_sent = strftime('%Y-%m-%dT%H:%M:%fZ', last_sent, '-${n} days', '-1 minute')`);
const heard = (t: ReturnType<typeof orderWorld>) => ["payer", "seller", "admin"].map((w) => t.to(w).length);

await test("(L1) orders: held money is never forgotten: everyone hears it again each week, also when Stripe can't be asked; a refund on day 40 is seen; the app and the company can't go while it is held", async () => {
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => { throw new Error("timeout"); });
    const at = () => [orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason];
    await t.later(6);
    assert.deepEqual(heard(t), [1, 1, 1]);
    assert.match((await openOrdersLeft(t.w.env, "co1", "api"))!, /^Not deleted: an order isn't settled yet, and that money may be the buyer's: €24\.95 in api, .*order = placed/);
    assert.ok(await openOrdersLeft(t.w.env, "co1"), "nor the company");
    assert.deepEqual([await openOrdersLeft(t.w.env, "co1", "other"), await openOrdersLeft(t.w.env, "co2")], [null, null]);
    await t.later(3 * 1440);
    assert.deepEqual(heard(t), [1, 1, 1], "not within the week");
    for (const [i, day] of [7, 14, 21, 28, 35].entries()) {
      days(t, 7);
      await t.later(day * 1440 + 10);
      await t.later(day * 1440 + 25);
      assert.deepEqual([heard(t), at()], [[i + 2, i + 2, i + 2], ["succeeded", "person"]], `day ${day}`);
    }
    // The seller's Stripe account is gone: still told, with why
    const [acct] = t.w.q("SELECT * FROM stripe_account WHERE company_id = 'co1'") as any[];
    t.w.main.exec("DELETE FROM stripe_account WHERE company_id = 'co1'");
    forgetSellerMoney();
    days(t, 7);
    await t.later(39 * 1440);
    await t.later(39 * 1440 + 15);
    assert.deepEqual([heard(t), at()], [[7, 7, 7], ["succeeded", "person"]]);
    assert.match(t.to("admin").at(-1)!.text, /couldn't look it up at Stripe: the seller's Stripe account can't be reached/);
    t.w.main.prepare(`INSERT INTO stripe_account (${Object.keys(acct).join(", ")}) VALUES (${Object.keys(acct).map(() => "?").join(", ")})`).run(...(Object.values(acct) as any[]));
    forgetSellerMoney();
    t.at_stripe.get(orderRow(t, r.order.id).payment_intent)!.refunded = true;
    assert.equal((await t.later(40 * 1440)).over, 1);
    assert.match(t.to("payer").at(-1)!.subject, /was refunded/);
    assert.equal(await openOrdersLeft(t.w.env, "co1", "api"), null, "settled: free to go");
  } finally {
    t.done();
  }
});

await test("(L1) deleting an app with an order that isn't settled is refused, and works once it is", async () => {
  const co = fakeCompany({ companyId: "co1" });
  const t = orderWorld();
  try {
    co.write("apps/api/index.js", "export default { fetch: () => new Response('ok') };");
    assert.equal(((await co.apps.deploy({ name: "api", goLive: true }, "co1")) as any).error, undefined);
    Object.assign(co.workerEnv, { DB: t.w.env.DB, APP_OPEN: t.w.env.APP_OPEN });
    const r = await orderCall(t, () => { throw new Error("timeout"); });
    for (const reason of ["asked", "person", "bounced", "refund"]) {
      t.w.main.prepare("UPDATE open_autopay_charge SET reason = ? WHERE id = ?").run(reason, r.order.id);
      assert.match(String((await co.apps.deleteApp("api", "co1")).error), /^Not deleted: an order isn't settled yet/, reason);
    }
    t.w.main.prepare("UPDATE open_autopay_charge SET reason = 'placed' WHERE id = ?").run(r.order.id);
    assert.equal((await co.apps.deleteApp("api", "co1")).deleted, "api");
  } finally {
    t.done();
  }
});

await test("(L2) orders: a row older than 30 days is finished like any other, so it doesn't keep the buyer from that seller; one that can't be is told every week", async () => {
  for (const [status, reason] of [["unknown", "no answer"], ["pending", null], ["succeeded", null], ["succeeded", "refund"], ["succeeded", "asked"]] as const) {
    const t = orderWorld();
    try {
      const r = await orderCall(t, () => new Response("ok"));
      t.w.main.prepare("UPDATE open_autopay_charge SET status = ?, reason = ?, created_at = ? WHERE id = ?").run(status, reason, new Date(Date.now() - 45 * 86_400_000).toISOString(), r.order.id);
      const name = `${status} ${reason}`;
      assert.deepEqual(await t.later(0), reason === "asked" ? { over: 0, person: 1, stuck: 0 } : { over: 1, person: 0, stuck: 0 }, name);
      assert.equal(t.to("payer").length, 1, name);
      assert.equal((await orderCall(t, () => new Response("ok"))).state, "placed", name);
    } finally {
      t.done();
    }
  }
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => new Response("ok"));
    t.w.main.prepare("UPDATE open_autopay_charge SET reason = NULL, created_at = ? WHERE id = ?").run(new Date(Date.now() - 45 * 86_400_000).toISOString(), r.order.id);
    t.w.main.exec("DELETE FROM stripe_account WHERE company_id = 'co1'");
    forgetSellerMoney();
    for (const week of [1, 2, 3]) {
      assert.equal((await t.later((week - 1) * 7 * 1440)).stuck, 1);
      assert.deepEqual(heard(t), [week, week, week]);
      days(t, 7);
    }
  } finally {
    t.done();
  }
});

await test("(L3) orders: each one settled by its metadata is mailed to the admins; after a refund that failed the seller's \"placed\" doesn't count", async () => {
  for (const how of ["placed", "refunded"]) {
    const t = orderWorld();
    try {
      const r = await orderCall(t, () => { throw new Error("timeout"); });
      await t.later(6);
      const p = t.at_stripe.get(orderRow(t, r.order.id).payment_intent)!;
      p.metadata = { ...p.metadata, order: how };
      assert.equal((await t.later(21)).over, 1);
      assert.match(t.to("admin").at(-1)!.subject, /an order was settled in Stripe/);
      assert.match(t.to("admin").at(-1)!.text, new RegExp(`order = ${how}: `));
      assert.equal(t.to("admin").length, 2);
    } finally {
      t.done();
    }
  }
  // Noted as bounced by the webhook; or the job is the first to see the refund that failed
  for (const event of [true, false]) {
    const t = orderWorld();
    try {
      const r = await orderCall(t, () => new Response("no", { status: 409 }));
      const pi = orderRow(t, r.order.id).payment_intent;
      const p = t.at_stripe.get(pi)!;
      p.refunded = false;
      p.refunds = [{ id: "re_1", status: "failed", amount: 2495, metadata: { fk_open: "1", fk_order: "1" } }];
      if (event) await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_1", payment_intent: pi, amount: 2495, metadata: {} }));
      else t.w.main.prepare("UPDATE open_autopay_charge SET status = 'succeeded', reason = 'asked' WHERE id = ?").run(r.order.id);
      p.metadata = { ...p.metadata, order: "placed" };
      for (const m of [21, 36]) assert.equal((await t.later(m)).over, 0);
      assert.deepEqual([orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason], ["succeeded", "bounced"]);
      assert.ok(!t.to("payer").some((m) => /is placed/.test(m.subject)));
      assert.deepEqual(heard(t), [1, 1, 1], "one email each this week");
      days(t, 7);
      await t.later(7 * 1440 + 60);
      assert.match(t.to("admin").at(-1)!.text, /order = placed, which doesn't count: the app didn't place it/);
      wait(t);
      assert.equal((await orderCall(t, () => new Response("ok"))).state, "placed", "the buyer may order there again");
      // Paid back another way still settles it
      p.metadata = { ...p.metadata, order: "refunded" };
      assert.equal((await t.later(8 * 1440)).over, 1);
      assert.match(t.to("payer").at(-1)!.subject, /was paid back/);
    } finally {
      t.done();
    }
  }
});

await test("(L4) orders: an old refund.failed sent again, after another refund went through, changes nothing; a second one that really fails is told at once", async () => {
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    const pi = orderRow(t, r.order.id).payment_intent;
    const p = t.at_stripe.get(pi)!;
    const at = () => [orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason];
    const failed = (id: string) => openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id, object: "refund", payment_intent: pi, amount: 2495, status: "failed", metadata: {} }));
    p.refunds = [{ id: "re_1", status: "failed", amount: 2495 }];
    await failed("re_1");
    assert.deepEqual([at(), heard(t)], [["succeeded", "bounced"], [1, 1, 1]]);
    p.refunds = [{ id: "re_2", status: "succeeded", amount: 2495 }, ...p.refunds];
    assert.equal((await t.later(21)).over, 1);
    const had = heard(t);
    assert.equal(await failed("re_1"), true);
    await t.later(36);
    assert.deepEqual([at(), heard(t)], [["failed", "refunded: not placed"], had], "still over, no mail");
    p.refunds[0].status = "failed";
    await failed("re_2");
    assert.deepEqual([at(), heard(t)], [["succeeded", "bounced"], had.map((n) => n + 1)], "a new one, within the week");
    await failed("re_2");
    await t.later(51);
    assert.deepEqual(heard(t), had.map((n) => n + 1), "once");
  } finally {
    t.done();
  }
});

await test("orders: not placed and Stripe refuses the refund for good (charged back): order = refunded ends it, placed doesn't; the seller reads both ways out", async () => {
  const t = orderWorld();
  try {
    autoPayStripe.refund = async () => { throw new Error("charge_disputed: This charge has been charged back"); };
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    const at = () => [orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason];
    assert.deepEqual([r.state, at(), (await t.later(40)).stuck], ["kept", ["succeeded", "refund"], 1]);
    assert.match(t.to("seller")[0].text, /"order": "refunded".* or reply to us/);
    const p = t.at_stripe.get(orderRow(t, r.order.id).payment_intent)!;
    p.metadata = { ...p.metadata, order: "placed" };
    assert.equal((await t.later(55)).over, 0, "the app said no");
    assert.ok(await openOrdersLeft(t.w.env, "co1", "api"));
    p.metadata = { ...p.metadata, order: "refunded" };
    assert.equal((await t.later(70)).over, 1);
    assert.deepEqual([at(), balanceOf(t.w, await shopId(t))], [["failed", "refunded another way"], 0]);
    assert.match(t.to("payer").at(-1)!.subject, /was paid back/);
    assert.equal(await openOrdersLeft(t.w.env, "co1", "api"), null, "the app can go");
    const had = heard(t);
    days(t, 7);
    await t.later(8 * 1440);
    assert.deepEqual(heard(t), had, "no more email");
  } finally {
    t.done();
  }
  // Paid, and its app never asked: its credit goes too
  const u = orderWorld();
  try {
    const r = await orderCall(u, () => new Response("ok"));
    u.w.main.prepare("UPDATE open_autopay_charge SET reason = NULL WHERE id = ?").run(r.order.id);
    const p = u.at_stripe.get(orderRow(u, r.order.id).payment_intent)!;
    p.metadata = { ...p.metadata, order: "refunded" };
    assert.equal((await u.later(6)).over, 1);
    assert.deepEqual([orderRow(u, r.order.id).reason, what(u).includes("refund")], ["refunded another way", false]);
  } finally {
    u.done();
  }
});

await test("orders: one email a week each for a bounced order, whatever else we see meanwhile; another refund that fails is told at once", async () => {
  const t = orderWorld();
  const real = autoPayStripe.refunds;
  try {
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    const pi = orderRow(t, r.order.id).payment_intent;
    const p = t.at_stripe.get(pi)!;
    p.refunds = [{ id: "re_1", status: "failed", amount: 2495 }];
    await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_1", payment_intent: pi, amount: 2495, metadata: {} }));
    assert.deepEqual(heard(t), [1, 1, 1]);
    autoPayStripe.refunds = async () => { throw new Error("stripe 500"); };
    for (const m of [21, 36]) await t.later(m);
    assert.deepEqual(heard(t), [1, 1, 1], "Stripe down");
    autoPayStripe.refunds = real;
    p.metadata = { ...p.metadata, order: "placed" };
    for (const m of [51, 66]) await t.later(m);
    assert.deepEqual(heard(t), [1, 1, 1], "a placed that doesn't count");
    p.metadata = { ...p.metadata, order: "" };
    p.refunds = [{ id: "re_2", status: "pending", amount: 2495 }, ...p.refunds];
    await t.later(81);
    assert.deepEqual(heard(t), [1, 1, 1], "a new refund on its way");
    p.refunds[0].status = "failed";
    for (const m of [96, 111]) await t.later(m);
    assert.deepEqual(heard(t), [2, 2, 2], "which failed: once");
    days(t, 3);
    await t.later(4 * 1440);
    assert.deepEqual(heard(t), [2, 2, 2], "its week starts then");
    days(t, 4);
    for (const m of [8 * 1440, 8 * 1440 + 15]) await t.later(m);
    assert.deepEqual(heard(t), [3, 3, 3], "the next week");
  } finally {
    autoPayStripe.refunds = real;
    t.done();
  }
});

await test("orders: no clear answer, then the seller's own refund fails (at once, or after it went back): nobody is told it wasn't placed, and order = placed still counts", async () => {
  for (const late of [false, true]) {
    const t = orderWorld();
    try {
      const r = await orderCall(t, () => { throw new Error("timeout"); });
      const pi = orderRow(t, r.order.id).payment_intent;
      const at = () => [orderRow(t, r.order.id).status, orderRow(t, r.order.id).reason];
      await t.later(6);
      const p = t.at_stripe.get(pi)!;
      if (late) {
        p.refunds = [{ id: "re_1", status: "succeeded", amount: 2495, metadata: {} }];
        assert.equal((await t.later(21)).over, 1);
        assert.match(t.to("payer").at(-1)!.subject, /was refunded/);
      }
      p.refunds = [{ id: "re_1", status: "failed", amount: 2495, metadata: {} }];
      if (late) await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_1", payment_intent: pi, amount: 2495, metadata: {} }));
      for (const m of [36, 51]) await t.later(m);
      assert.deepEqual(at(), ["succeeded", "person"]);
      assert.deepEqual(heard(t), late ? [3, 2, 2] : [2, 2, 2], "told at once, once");
      assert.match(t.to("payer").at(-1)!.text, /may or may not be placed\. A refund of it didn't reach the card/);
      assert.match(t.to("seller").at(-1)!.text, /A refund of it failed at Stripe.*Placed: say so/);
      assert.ok(!t.mails.some((m) => m.to !== "admin@example.com" && /wasn't placed/.test(m.text)), "we don't know that");
      p.metadata = { ...p.metadata, order: "placed" };
      assert.equal((await t.later(66)).over, 1);
      assert.deepEqual([at(), what(t).includes("refund")], [["succeeded", "placed"], false]);
    } finally {
      t.done();
    }
  }
  // Stripe can't be asked from the start: also no "wasn't placed"
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => { throw new Error("timeout"); });
    t.w.main.exec("DELETE FROM stripe_account WHERE company_id = 'co1'");
    forgetSellerMoney();
    for (const m of [40, 55]) await t.later(m);
    assert.deepEqual([orderRow(t, r.order.id).reason, heard(t)], ["person", [1, 1, 1]]);
    assert.ok(!t.mails.some((m) => /wasn't placed/.test(m.text)));
  } finally {
    t.done();
  }
});

await test("orders: an admin closes one whose seller is gone: its row and an email to the buyer, a warning that Stripe couldn't be asked; placed only without an answer, free only when never charged, not twice", async () => {
  const t = orderWorld();
  try {
    const r = await orderCall(t, () => { throw new Error("timeout"); });
    const id = r.order.id;
    assert.equal(((await closeOrder(t.w.env, id, "placed")) as any).status, 409, "it may still run");
    t.w.main.exec("PRAGMA foreign_keys = OFF; DELETE FROM stripe_account WHERE company_id = 'co1'; DELETE FROM company WHERE id = 'co1'");
    forgetSellerMoney();
    await t.later(40);
    const now = Date.now() + 41 * 60_000;
    const calls = t.calls.length;
    const had = heard(t);
    assert.equal(((await closeOrder(t.w.env, "fkor_no", "refunded", now)) as any).status, 404);
    assert.equal(((await closeOrder(t.w.env, id, "free", now)) as any).status, 400, "it was charged");
    t.w.main.prepare("UPDATE open_autopay_charge SET reason = 'refund' WHERE id = ?").run(id);
    assert.equal(((await closeOrder(t.w.env, id, "placed", now)) as any).status, 400, "its app said no");
    const { warning, ...out } = (await closeOrder(t.w.env, id, "refunded", now)) as any;
    assert.deepEqual(out, { closed: id, as: "refunded", was: "succeeded, refund" });
    assert.match(warning, /^Stripe couldn't be asked/);
    assert.deepEqual([orderRow(t, id).status, orderRow(t, id).reason, t.calls.length], ["failed", "refunded another way", calls]);
    assert.deepEqual(heard(t), [had[0] + 1, had[1], had[2]]);
    assert.match(t.to("payer").at(-1)!.text, /is closed: as far as we know you have your money back/);
    assert.equal(((await closeOrder(t.w.env, id, "refunded", now)) as any).status, 409);
    days(t, 7);
    await t.later(8 * 1440);
    assert.equal(t.mails.length, had[0] + had[1] + had[2] + 1, "no more email");
    t.w.main.prepare("UPDATE open_autopay_charge SET status = 'unknown', reason = 'no answer' WHERE id = ?").run(id);
    assert.equal(((await closeOrder(t.w.env, id, "free", now)) as any).closed, id);
    assert.match(t.to("payer").at(-1)!.text, /As far as we know, your card wasn't charged/);
  } finally {
    t.done();
  }
});

await test("orders: an admin's close goes by what Stripe says when it can be asked: never free when paid, never refunded when not paid or while a refund is pending", async () => {
  for (const status of ["pending", "unknown"]) {
    const t = orderWorld();
    try {
      const r = await orderCall(t, () => new Response("ok"));
      const pi = orderRow(t, r.order.id).payment_intent;
      const p = t.at_stripe.get(pi)!;
      t.w.main.prepare("UPDATE open_autopay_charge SET status = ?, reason = NULL, payment_intent = NULL").run(status);
      const close = async (as: "free" | "refunded", min = 20) => (await closeOrder(t.w.env, r.order.id, as, Date.now() + min * 60_000)) as any;
      const calls = t.calls.length;
      assert.match((await close("free")).error, /It was charged/);
      p.refunds = [{ id: "re_1", status: "pending", amount: 2495 }];
      assert.match((await close("refunded")).error, /still pending/);
      p.status = "requires_action";
      assert.match((await close("refunded")).error, /no paid payment/);
      assert.match((await close("free")).error, /may still be paid/);
      t.at_stripe.delete(pi);
      assert.match((await close("refunded")).error, /no paid payment/);
      assert.match((await close("free", 6)).error, /may still be paid/, "Stripe may not list it yet");
      assert.deepEqual([orderRow(t, r.order.id).status, t.mails.length, t.calls.length], [status, 0, calls], "nothing changed or told, Stripe only read");
      const done = await close("free");
      assert.deepEqual([done.closed, done.warning, orderRow(t, r.order.id).status], [r.order.id, undefined, "failed"]);
      t.at_stripe.set(pi, { ...p, status: "succeeded", refunds: undefined });
      t.w.main.prepare("UPDATE open_autopay_charge SET status = ?, reason = NULL").run(status);
      assert.equal((await close("refunded")).closed, r.order.id);
      assert.equal(orderRow(t, r.order.id).payment_intent, pi, "noted, as Stripe found it");
    } finally {
      t.done();
    }
  }
});

await test("orders: order = refunded doesn't count while a refund is still pending: when that fails, people hear it", async () => {
  const t = orderWorld();
  try {
    const real = autoPayStripe.refund;
    autoPayStripe.refund = async (...a) => ({ ...(await real(...a)), status: "pending" });
    const r = await orderCall(t, () => new Response("no", { status: 409 }));
    const pi = orderRow(t, r.order.id).payment_intent;
    const p = t.at_stripe.get(pi)!;
    p.refunds = [{ id: "re_1", status: "pending", amount: 2495, metadata: { fk_order: "1" } }];
    p.metadata = { ...p.metadata, order: "refunded" };
    assert.equal((await t.later(10)).over, 0);
    assert.deepEqual([orderRow(t, r.order.id).reason, heard(t)], ["refund", [0, 0, 0]]);
    p.metadata = { ...p.metadata, order: "" };
    p.refunds[0].status = "failed";
    assert.equal((await t.later(25)).person, 1);
    assert.deepEqual([orderRow(t, r.order.id).reason, heard(t)], ["bounced", [1, 1, 1]]);
    p.metadata = { ...p.metadata, order: "refunded" };
    assert.equal((await t.later(40)).over, 1, "and then it counts");
  } finally {
    t.done();
  }
});

await test("orders: the mail provider down as an order ends: it ends once the emails are out, each one once; an address that can't get email doesn't hold it", async () => {
  /** Emails to these fail with this status */
  const failing = async (t: ReturnType<typeof orderWorld>, who: RegExp, status: number, f: () => Promise<unknown>) => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (i: any, x?: any) => (String(i.url || i).includes("resend") && who.test(String(x?.body)) ? new Response("{}", { status }) : inner(i, x))) as typeof fetch;
    await f().finally(() => (globalThis.fetch = inner));
  };
  const ends: [string, (t: ReturnType<typeof orderWorld>) => Promise<any>, RegExp, number][] = [
    ["refunded", async (t) => {
      const r = await orderCall(t, () => { throw new Error("timeout"); });
      await t.later(6);
      const p = t.at_stripe.get(orderRow(t, r.order.id).payment_intent)!;
      p.metadata = { ...p.metadata, order: "refunded" };
      return r;
    }, /was paid back/, 1],
    ["back, by the job's own refund", async (t) => {
      const r = await orderCall(t, () => new Response("ok"));
      t.w.main.exec("UPDATE open_autopay_charge SET reason = NULL");
      return r;
    }, /was refunded/, 0],
    ["free", async (t) => {
      const r = await orderCall(t, () => new Response("ok"));
      t.at_stripe.clear();
      t.w.main.exec("UPDATE open_autopay_charge SET status = 'unknown', reason = 'no answer', payment_intent = NULL");
      return r;
    }, /wasn't charged/, 0]
  ];
  for (const [name, start, subject, admins] of ends)
    for (const down of [/./, /payer@/, /admin@/]) {
      if (!admins && down.source === "admin@") continue;
      const t = orderWorld();
      try {
        const r = await start(t);
        const had = heard(t);
        const more = () => heard(t).map((n, i) => n - had[i]);
        await failing(t, down, 500, async () => {
          for (const m of [21, 36]) assert.equal((await t.later(m)).over, 0, name);
        });
        assert.notEqual(orderRow(t, r.order.id).status, "failed", name);
        assert.equal((await t.later(51)).over, 1, name);
        await t.later(66);
        assert.deepEqual([orderRow(t, r.order.id).status, more()], ["failed", [1, 0, admins]], `${name}, down for ${down}`);
        assert.match(t.to("payer").at(-1)!.subject, subject);
        assert.equal(what(t).filter((c) => c === "refund").length, name.startsWith("back") ? 1 : 0, "one refund");
        assert.equal(t.w.q("SELECT COUNT(*) AS n FROM alert_log WHERE kind LIKE '%:buyer' OR kind LIKE '%:admins'")[0].n, 0);
      } finally {
        t.done();
      }
    }
  const t = orderWorld();
  try {
    const r = await ends[0][1](t);
    await failing(t, /payer@/, 422, async () => assert.equal((await t.later(21)).over, 1));
    assert.equal(orderRow(t, r.order.id).status, "failed");
  } finally {
    t.done();
  }
  // An admin's close: nothing changed, try again
  const u = orderWorld();
  try {
    const r = await orderCall(u, () => { throw new Error("timeout"); });
    await failing(u, /payer@/, 500, async () => assert.equal(((await closeOrder(u.w.env, r.order.id, "refunded", Date.now() + 400_000)) as any).status, 409));
    assert.equal(orderRow(u, r.order.id).status, "succeeded");
    assert.equal(((await closeOrder(u.w.env, r.order.id, "refunded", Date.now() + 400_000)) as any).closed, r.order.id);
    assert.equal(u.to("payer").length, 1);
  } finally {
    u.done();
  }
});

await test("credit that was paid back another way: an admin clears what is left of that top-up, once, never an order's payment; then the company can go", async () => {
  const t = orderWorld();
  try {
    await t.allow(2000);
    const id = await shopId(t);
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id }), true);
    const had = Number(balanceOf(t.w, id));
    assert.ok(had > 0);
    const pi = (await openCreditLeft(t.w.env, "co1"))!.refunds[0].payment_intent;
    const placed = await orderCall(t, () => new Response("ok"));
    assert.equal(((await clearCredit(t.w.env, orderRow(t, placed.order.id).payment_intent)) as any).status, 409, "an order's payment");
    assert.equal(((await clearCredit(t.w.env, "pi_no")) as any).status, 404);
    const calls = t.calls.length;
    // Part of it was used: only what is left goes, never below zero
    openStub(t.w.env, ref, id);
    sqlOf(t.w, id).exec("UPDATE who SET balance = balance - 100");
    assert.deepEqual(await clearCredit(t.w.env, pi), { closed: pi, was: "€4.00 of unused credit" });
    assert.deepEqual([balanceOf(t.w, id), await openCreditLeft(t.w.env, "co1"), t.calls.length], [0, null, calls]);
    assert.equal(((await clearCredit(t.w.env, pi)) as any).status, 409, "once");
  } finally {
    t.done();
  }
});

await test("(L6) before migration 0203 or 0189 a failed refund of an ordinary sale is no error, and no app is kept from being deleted", async () => {
  for (const sql of ["DROP INDEX IF EXISTS open_autopay_charge_user; ALTER TABLE open_autopay_charge DROP COLUMN payer_user_id", "DROP TABLE open_autopay_charge"]) {
    const t = orderWorld();
    try {
      t.w.main.exec(sql);
      assert.equal(await openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_9", payment_intent: "pi_plain", amount: 500, metadata: {} })), false, sql);
      assert.equal(await openOrdersLeft(t.w.env, "co1", "api"), null, sql);
    } finally {
      t.done();
    }
  }
  // (another failure of the database is one: Stripe sends it again)
  const t = orderWorld();
  try {
    t.w.env.DB = { prepare: () => { throw new Error("D1 down"); } } as any;
    await assert.rejects(openStripeEvent(t.w.env, "live", "co1", "acct_co1", ev("refund.failed", { id: "re_9", payment_intent: "pi_plain", amount: 500, metadata: {} })), /D1 down/);
  } finally {
    t.done();
  }
});

/** co1's app "api" really deployed, behind the real edge and gate, on its own
 *  domain shirts.example (www goes on to it), and co2's useApp calling it */
async function ownDomainWorld() {
  const t = orderWorld();
  const row = (table: string, r: Record<string, unknown>) => {
    const cols = t.w.q(`PRAGMA table_info(${table})`);
    for (const c of cols) if (c.notnull && c.dflt_value === null && !(c.name in r)) r[c.name] = c.type === "INTEGER" ? 0 : "x";
    t.w.main.prepare(`INSERT INTO ${table} (${Object.keys(r).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`).run(...(Object.values(r) as any[]));
  };
  const on = { company_id: "co1", status: "active", ssl_status: "active", verified_at: "2026-12-01T00:00:00Z" };
  row("custom_domain", { ...on, hostname: "shirts.example", app_name: "api", env: "production", cf_id: "cf1", is_primary: 1 });
  row("domain_alias", { ...on, hostname: "www.shirts.example", primary_hostname: "shirts.example", cf_id: "cf2" });
  const co = fakeCompany({ companyId: "co1" });
  co.write("apps/api/index.js", `export default { async fetch(r) {
    const id = r.headers.get("firmkit-order");
    if (!id) return Response.json({ order: "One shirt, " + (await r.json()).size }, { status: 402, headers: { "X-Order-Price": "2495" } });
    return Response.json({ number: 7, id, price: r.headers.get("firmkit-order-price"), host: new URL(r.url).host, body: await r.json() });
  } };`);
  co.write("apps/api/openpolsia.json", JSON.stringify({ open: { free: { ip: 2, firmkit: 9 }, price: 5 } }));
  const d: any = await co.apps.deploy({ name: "api", goLive: true }, "co1");
  assert.equal(d.error, undefined, String(d.error));
  const edge = new AppEdge({ now: () => Date.now(), control: () => edgeControlOf(co.apps), limits: { flushMs: 5 } });
  edge.openHooks = openHooks;
  const env: any = { ...t.w.env, LOADER: fakeLoader().loader, FILES: {}, APP_HOST: co.workerEnv.APP_HOST, COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ fetch: (r: Request) => co.apps.serveFromWorker(r), openLog: async () => {} }) } };
  const pending: Promise<unknown>[] = [];
  const ctx: any = { waitUntil: (p: Promise<unknown>) => void pending.push(p), exports: { AppGateway: (o: any) => ({ gateway: o.props }), AppFiles: (o: any) => ({ files: o.props }) } };
  const hosts: string[] = [];
  /** A request on a host, as worker.ts answers it: its app, or where it goes on to */
  const serve = async (r: Request) => {
    const { hostname } = new URL(r.url);
    hosts.push(hostname);
    const to = await resolveCompanyHost(r, env, hostname);
    if (!to || to instanceof Response) return to ?? new Response("no such host", { status: 404 });
    const res = await edge.serve(r, env, ctx, to);
    await Promise.all(pending.splice(0));
    return res;
  };
  const ask = (app: string, order?: any): Promise<any> => {
    const tools = { apps: { inProcess: () => serve }, db: env.DB, env, companyId: "co2", companySlug: "co2", mcp: { userId: "u_payer", grantId: "g", origin: "https://openpolsia.com", role: "owner", ...(order ? { order } : {}) } } as any;
    return (useAppTool(tools) as any).execute({ app, method: "POST", body: '{"size":"M"}' }, { toolCallId: "t", messages: [] });
  };
  const order = () => ({ id: "fkor_" + crypto.randomUUID().replace(/-/g, ""), cents: 2495, currency: "eur", userId: "u_payer", paymentMethod: "pm_saved" });
  return { ...t, serve, ask, hosts, order };
}

await test("orders on the seller's own domain, through useApp, the real edge and gate: quoted, charged once and placed there, also by its www address", async () => {
  const t = await ownDomainWorld();
  try {
    for (const app of ["https://shirts.example/shop", "https://www.shirts.example/shop"]) {
      const q = await t.ask(app);
      assert.deepEqual([q.order?.price, q.order?.currency, q.order?.request], [2495, "eur", "POST https://shirts.example/shop"], JSON.stringify(q));
      assert.match(q.order.what, /One shirt, M/);
      const charged = what(t).filter((c) => c === "charge").length;
      const o = t.order();
      const r = await t.ask(q.order.request.slice(5), { ...o, seller: { companyId: "co1", app: "api" } });
      assert.deepEqual([r.order?.state, r.order?.charged], ["placed", true], JSON.stringify(r));
      const said = JSON.parse(/\{.*\}/.exec(r.body)![0]);
      assert.deepEqual(said, { number: 7, id: o.id, price: "2495", host: "shirts.example", body: { size: "M" } });
      assert.equal(what(t).filter((c) => c === "charge").length, charged + 1);
      const c = t.calls.at(-1)!;
      assert.deepEqual([c.what, c.account, c.args.amount, c.args.currency], ["charge", "acct_co1", 2495, "eur"]);
      assert.deepEqual([orderRow(t, o.id).status, orderRow(t, o.id).reason], ["succeeded", "placed"]);
      // (a deployed app's objects have its own incarnation in their names)
      const at = [...t.w.storages.keys()].find((n) => n.startsWith("co1:api:production:__open:") && n.endsWith("/" + orderRow(t, o.id).caller_id))!;
      assert.equal((t.w.storages.get(at).db as DatabaseSync).prepare("SELECT balance FROM who").get()!.balance, 0, "no credit left of it");
      wait(t);
    }
    assert.deepEqual([...new Set(t.hosts)], ["shirts.example"], "nothing was sent to www");
  } finally {
    t.done();
  }
});

await test("orders on the seller's own domain: its token is refused on the app's other hosts (its address here, www) and theirs on it; no charge, the app not run", async () => {
  const t = await ownDomainWorld();
  try {
    const APP = "api--co1.openpolsia.app";
    const send = async (signedFor: string, to: string) => {
      const order = t.order();
      const token = (await signCaller(t.w.env, { caller: { companyId: "co2", app: "useApp" }, target: { companyId: "co1", app: "api" }, host: signedFor, method: "POST", path: "/shop", order }))!;
      const res = await t.serve(new Request(`https://${to}/shop`, { method: "POST", body: '{"size":"M"}', headers: { [CALLER_TOKEN_HEADER]: token, [OPEN_ONLY_HEADER]: "1" } }));
      return { status: res.status, state: res.headers.get("Firmkit-Order-State"), text: await res.text(), row: orderRow(t, order.id) };
    };
    for (const [signedFor, to] of [["shirts.example", APP], ["shirts.example", "www.shirts.example"], [APP, "shirts.example"], ["www.shirts.example", "shirts.example"]]) {
      const r = await send(signedFor, to);
      assert.ok(to === "www.shirts.example" ? r.status >= 300 : r.status === 401, `${signedFor} -> ${to}: ${r.status} ${r.text.slice(0, 200)}`);
      assert.deepEqual([r.state, r.row, t.calls.length], [to === "www.shirts.example" ? null : "refused", undefined, 0], `${signedFor} -> ${to}`);
      assert.doesNotMatch(r.text, /number/);
    }
    // The same token on its own host is good
    assert.equal((await send("shirts.example", "shirts.example")).state, "placed");
  } finally {
    t.done();
  }
});

await test("(S3) orders: nothing is charged before the terms with orders are in force and published", async () => {
  for (const early of [true, false]) {
    const t = agentWorld();
    const at = ORDER_TERMS.effectiveAt;
    try {
      if (early) ORDER_TERMS.effectiveAt = new Date(Date.now() + 60_000).toISOString();
      else t.w.main.exec("DELETE FROM terms_version");
      assert.deepEqual([(await orderCall(t, () => assert.fail("no") as never)).state, t.calls.length], ["refused", 0]);
    } finally {
      ORDER_TERMS.effectiveAt = at;
      t.done();
    }
  }
});

await test("orders: what one may cost is about €0.50 to €100 in each currency, never under Stripe's own least; none in a currency we can't charge", () => {
  assert.deepEqual([orderBounds("eur"), orderBounds("USD"), orderBounds("jpy"), orderBounds("czk"), orderBounds("sek"), orderBounds("xyz")], [{ min: 50, max: 10_000 }, { min: 60, max: 12_000 }, { min: 90, max: 18_000 }, { min: 1500, max: 250_000 }, { min: 590, max: 118_000 }, null]);
});

await test("(6) agents: the company's payer pays: after a handover the new owner's own mandate, never the old owner's", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
    const now = new Date().toISOString();
    t.w.main.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u_new', 'x', 'new@example.com', 1, ?, ?)`).run(now, now);
    t.w.main.prepare(`UPDATE "company" SET user_id = 'u_new' WHERE id = 'co2'`).run();
    assert.equal((await agentPayer(t.w.env, "co2", "co1"))!.userId, "u_new");
    assert.equal(await openAutoPay(t.w.env, t.a), false, "the new owner gave none");
    assert.equal(t.calls.length, 0);
    const src = readFileSync(join(ROOT, "src/platform/handover.ts"), "utf8");
    assert.doesNotMatch(src, /open_autopay/, "nothing per company to turn off");
  } finally {
    t.done();
  }
});

// In the middle of a month: the payment of two days ago counts toward this month's cap
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T12:00:00Z") });
await test("(7) agents: the webhook marks the row succeeded and credits only with a row; a refused payment that reached Stripe counts toward the cap", async () => {
  const t = agentWorld();
  try {
    await t.allow(900);
    // A payment the agent saw fail, but Stripe finished later
    t.w.main.prepare(`INSERT INTO open_autopay_charge (id, payer_company_id, payer_user_id, seller_company_id, app, caller_id, cents, currency, eur_cents, status, reason, payment_intent, created_at) VALUES ('fkap_late', 'co2', 'u_payer', 'co1', 'api', ?, 500, 'eur', 500, 'failed', 'timeout', 'pi_late', ?)`).run(oid("Z"), new Date(Date.now() - 2 * 86_400_000).toISOString());
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y") }), false, "500 that may still be paid + 500 is over 900");
    assert.equal(t.calls.length, 0);
    const meta = { fk_open: "1", fk_auto: "1", fk_company: "co1", fk_app: "api", fk_env: "production", fk_key: "api", fk_inc: INC, fk_region: "", fk_obj: oid("Z") };
    const succeeded = (charge: string, pi: string) => openStripeEvent(t.w.env, "live", "co1", "acct_co1", { type: "payment_intent.succeeded", data: { object: { id: pi, amount_received: 500, currency: "eur", metadata: { ...meta, fk_charge: charge } } } });
    assert.equal(await succeeded("fkap_late", "pi_late"), true);
    assert.equal(t.w.q("SELECT status FROM open_autopay_charge WHERE id = 'fkap_late'")[0].status, "succeeded");
    assert.equal(balanceOf(t.w, oid("Z")), 500);
    // No row: not credited
    assert.equal(await succeeded("fkap_none", "pi_none"), false);
    assert.equal(balanceOf(t.w, oid("Z")), 500);
  } finally {
    t.done();
  }
});
mock.timers.reset();

// ---------- (8) Alias chains ----------

await test("(8) aliases: to the final identity only, never a loop, never one with a balance; a deep chain stops", async () => {
  const w = world();
  const [a, b, c, d] = ["A", "B", "C", "D"].map(oid);
  for (const x of [a, b, c, d]) await openStub(w.env, ref, x).expectSession({ id: x, session: "cs_" + x });
  assert.equal(await openStub(w.env, ref, a).setAlias({ ref, id: a, to: a }), false, "not itself");
  assert.equal(await openStub(w.env, ref, a).setAlias({ ref, id: a, to: b }), true);
  assert.equal(await openStub(w.env, ref, b).setAlias({ ref, id: b, to: a }), false, "no loop");
  assert.equal(await openStub(w.env, ref, c).setAlias({ ref, id: c, to: a }), false, "only to a final identity");
  await openStub(w.env, ref, d).credit({ ref, id: d, kind: "key", pi: "pi_dd", cents: 500, currency: "eur" });
  assert.equal(await openStub(w.env, ref, d).setAlias({ ref, id: d, to: b }), false, "never one with a balance");
  assert.equal(await openStub(w.env, ref, a).final(), b);
  // A chain made by hand (it can't be made otherwise): stopped at OPEN_MAX_HOPS
  const chain = ["E", "F", "G", "H", "I", "J"].map(oid);
  for (const [i, x] of chain.entries()) {
    await openStub(w.env, ref, x).expectSession({ id: x, session: "s" });
    if (i < chain.length - 1) sqlOf(w, x).prepare("UPDATE who SET alias = ?").run(chain[i + 1]);
  }
  const key = await mintKey(w.env, ref, chain[0], "key");
  await assert.rejects(call(w, { headers: bearer(key) }), /alias chain is too long/);
});

// ---------- (9) CORS preflights ----------

await test("(9) an OPTIONS preflight is answered at the edge, uncounted and free, the app not run", async () => {
  const w = world();
  const id = oid("S");
  const key = await funded(w, id, 100);
  for (let i = 0; i < 5; i++) {
    const r = await call(w, { method: "OPTIONS", headers: { ...PREFLIGHT, ...bearer(key), cookie: `${KEY_COOKIE}=${key}` } });
    assert.equal(r.res.status, 204);
    assert.equal(r.outcome, null);
    assert.equal(r.got, null, "the app never runs for it");
  }
  assert.equal(balanceOf(w, id), 100);
  assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM days").get()!.n, 0);
  assert.ok(!w.made.some((n) => n.includes("ip-")), "no IP counted");
});

// ---------- Names, regions, IPs ----------

await test("names and regions: company:app:env:__open:<incarnation>/<name>, in the EU's jurisdiction; an app made again never reaches the old balances", async () => {
  const w = world();
  const eu = { ...ref, region: "eu" as const };
  const key = await mintKey(w.env, eu, oid("N"), "google");
  assert.deepEqual(w.made, [`eu/co1:api:production:__open:${INC}/${oid("N")}`]);
  const r = await call(w, { headers: bearer(key), v: version(CFG, "eu") });
  assert.equal(r.res.status, 200);
  await call(w, { v: version(CFG, "eu") });
  assert.ok(w.made.slice(1).every((n) => n.startsWith(`eu/co1:api:production:__open:${INC}/ip-`)));
  // The preview's objects are the preview's
  await openStub(w.env, { ...ref, env: "preview" }, "x").ledger();
  assert.equal(w.made.at(-1), `co1:api:preview:__open:${INC}/x`);
  // The same name, made again (another incarnation): the old key and credit aren't there
  const old = await funded(w, oid("U"), 500);
  const again = await call(w, { headers: bearer(old), v: version(CFG, undefined, "y") });
  assert.equal(again.res.status, 401);
  assert.equal(balanceOf(w, oid("U")), 500);
});

await test("IPs: hashed with a daily salt (never stored), an IPv6 /64 is one caller, rows gone after 24 hours; never in D1", async () => {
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
  // The pages' per-IP limits: in the IP counters, gone after 24 hours; D1 has the app's count only
  liveAccount(w);
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }), "POST /v1/checkout/sessions": () => ({ id: "cs_live_q", url: "https://checkout.stripe.com/x" }) });
  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => (String(input.url || input).includes("resend") ? (sent.push(init?.body), new Response("{}")) : realFetch(input, init))) as typeof fetch;
  try {
    w.env.RESEND_API_KEY = "re_fake";
    const rec = { version: version(CFG) } as any;
    const form = (ip: string) => openPages(new Request("https://api.example.test/.firmkit/key", { method: "POST", body: new URLSearchParams({ email: "a@example.com" }), headers: { "cf-connecting-ip": ip } }), w.env, {} as any, target(), rec);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await form("198.51.100.1")).status);
    assert.deepEqual(statuses, [200, 200, 200, 429], "3 email links per IP a day");
    assert.equal((await form("198.51.100.2")).status, 200, "another IP: its own 3");
    await openPages(new Request("https://api.example.test/.firmkit/buy?amount=5", { headers: { "cf-connecting-ip": "198.51.100.1" } }), w.env, {} as any, target(), rec);
    assert.deepEqual(w.q("SELECT kind FROM daily_cap ORDER BY kind").map((r) => r.kind), ["open_link:co1:api", "open_link_co:co1"], "no IP-derived key in D1");
    const shard = (await ipHash(SECRET, "198.51.100.1", new Date().toISOString().slice(0, 10))).shard;
    const lim = w.storages.get(`${NAME}ip-${shard}`).db;
    assert.ok((lim.prepare("SELECT COUNT(*) AS n FROM limits").get() as any).n >= 2);
    lim.prepare("UPDATE limits SET at = ?").run(Date.now() - OPEN_OBJECT_LIMITS.ipMs - 1);
    await w.objects.get(`${NAME}ip-${shard}`)!.alarm();
    assert.equal((lim.prepare("SELECT COUNT(*) AS n FROM limits").get() as any).n, 0);
  } finally {
    globalThis.fetch = realFetch;
    s.restore();
  }
});

// ---------- Deleting, currencies, the key cookie ----------

await test("delete: refused while callers have credit, with the refunds to make; then the objects are wiped", async () => {
  const w = world();
  assert.equal(await openCreditLeft(w.env, "co1", "api"), null, "nothing yet");
  const a = oid("A");
  const b = oid("B");
  const ka = await funded(w, a, 500);
  await funded(w, b, 300);
  await openStub(w.env, ref, a).credit({ ref, id: a, kind: "key", pi: "pi_a2", cents: 500, currency: "eur" });
  await call(w, { headers: bearer(ka) });
  const left = (await openCreditLeft(w.env, "co1", "api"))!;
  assert.equal(left.callers, 2);
  assert.equal(left.owed, "€12.95");
  const sorted = (x: { payment_intent: string }[]) => [...x].sort((p, q) => (p.payment_intent < q.payment_intent ? -1 : 1));
  assert.deepEqual(sorted(left.refunds), sorted([
    { payment_intent: "pi_a2", amount: 500, currency: "eur" },
    { payment_intent: "pi_fund_" + a, amount: 495, currency: "eur" },
    { payment_intent: "pi_fund_" + b, amount: 300, currency: "eur" }
  ]));
  assert.equal(left.refunds.reduce((n, r) => n + r.amount, 0), 1295, "they cover the balances exactly");
  assert.match(left.text, /^Not deleted: 2 callers still have €12\.95 of unused prepaid credit here/);
  assert.match(left.text, /First take "open" out of the app's openpolsia\.json and deploy/, "(5) no new credit while refunding");
  assert.match(left.text, /If Stripe refuses one, pay that caller back another way and tell us/, "(5) a way out when a refund fails");
  assert.match(left.text, /stripeWrite POST \/v1\/refunds \{payment_intent: "pi_/);
  assert.equal(await openCreditLeft(w.env, "co1", "other"), null, "another app's");
  // Refunded (Stripe's events): the delete may go on
  for (const r of left.refunds) {
    const obj = r.payment_intent.endsWith(b) ? b : a;
    const before = sqlOf(w, obj).prepare("SELECT refunded FROM topups WHERE pi = ?").get(r.payment_intent) as any;
    await openStub(w.env, ref, obj).refund({ ref, pi: r.payment_intent, refunded: Number(before.refunded) + r.amount });
  }
  assert.equal(await openCreditLeft(w.env, "co1", "api"), null);
  await call(w); // an IP counter too
  await openWipe(w.env, "co1", "api");
  // Everything goes but the tombstone: gone, and which payments were credited
  for (const name of w.made) {
    const tables = (w.storages.get(name).db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as any[]).map((t) => t.name);
    for (const t of tables) if (t !== "gone" && t !== "gone_pis") assert.equal((w.storages.get(name).db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as any).n, 0, `${name} ${t} wiped`);
    assert.equal((w.storages.get(name).db.prepare(`SELECT COUNT(*) AS n FROM gone`).get() as any).n, 1, `${name} a tombstone`);
  }
  assert.deepEqual((sqlOf(w, a).prepare("SELECT pi FROM gone_pis ORDER BY pi").all() as any[]).map((r) => r.pi), ["pi_a2", "pi_fund_" + a]);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object")[0].n, 0);
  // The guards, at each way in
  const apps = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  assert.match(apps, /const credit = await this\.openCreditBlock\(a\);\n\s+if \(credit\) return \{ error: credit \};/);
  const del = readFileSync(join(ROOT, "src/mcp/delete-company.ts"), "utf8");
  assert.match(del, /const credit = await openCreditBlock\(env, companyId\);\n\s+if \(credit\) return \{ error: credit \};/);
  assert.match(readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8"), /openWipe\(this\.env, companyId, key, inc\)/);
  assert.match(readFileSync(join(ROOT, "src/platform/companies.ts"), "utf8"), /\.openWipe\(env, companyId\)/);
});

await test("currencies: a balance keeps its currency, another is refused; zero-decimal currencies shown as such", async () => {
  const w = world();
  const id = oid("C");
  await mintKey(w.env, ref, id, "key");
  await openStub(w.env, ref, id).credit({ ref, id, kind: "key", pi: "pi_eur", cents: 500, currency: "eur" });
  const out = await openStub(w.env, ref, id).credit({ ref, id, kind: "key", pi: "pi_usd", cents: 500, currency: "usd" });
  assert.equal(out.mixed, true);
  assert.equal(balanceOf(w, id), 500);
  w.main.prepare(`INSERT INTO stripe_account (company_id, mode, account_id, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at) VALUES ('co1', 'live', 'acct_co1', 1, 1, 1, 'x', 'x')`).run();
  forgetSellerMoney();
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "jpy" }) });
  try {
    const rec = { version: version({ free: {}, price: 20 }) } as any;
    const html = await (await openPages(new Request("https://api.example.test/.firmkit/buy"), w.env, {} as any, target(), rec)).text();
    assert.match(html, /One call costs ¥20\./);
    assert.match(html, /at least ¥900/);
    assert.match(html, /step="1" value="900"/);
  } finally {
    s.restore();
  }
});

// ---------- The second money review: one test each ----------

await test("second review (1): an OPTIONS gets only the edge's CORS answer, never the app's paid answer", async () => {
  const w = world();
  for (let i = 0; i < 3; i++) await call(w); // the free calls used, then refused
  assert.equal((await call(w)).res.status, 402);
  const r = await call(w, {
    method: "OPTIONS",
    headers: { ...PREFLIGHT, "access-control-request-headers": "content-type, authorization" },
    answer: () => new Response("the paid answer", { status: 200, headers: { "Access-Control-Allow-Origin": "*", "X-Secret": "s", "Content-Type": "text/plain" } })
  });
  assert.equal(r.got, null, "the app never runs");
  assert.equal(r.res.status, 204);
  assert.equal(await r.res.text(), "", "no body");
  assert.equal(r.res.headers.get("access-control-allow-origin"), "https://site.example");
  assert.equal(r.res.headers.get("access-control-allow-methods"), "POST");
  assert.equal(r.res.headers.get("access-control-allow-headers"), "content-type, authorization");
  assert.equal(r.res.headers.get("access-control-max-age"), "600");
  assert.equal(r.res.headers.get("access-control-allow-credentials"), null);
  assert.equal(r.res.headers.get("vary"), "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
  assert.equal(r.res.headers.get("x-secret"), null);
  assert.equal(r.outcome, null, "uncounted");
  // Without headers asked for: none allowed
  const plain = await call(w, { method: "OPTIONS", headers: PREFLIGHT });
  assert.equal(plain.res.headers.get("access-control-allow-headers"), null);
});

await test("second review (2): the delete check reads every credited object, page by page, none when the total is 0; the wipe pages too", async () => {
  const w = world();
  // Many objects that never had credit (sign-ins, unpaid /buy): not read
  const ins = w.main.prepare(`INSERT INTO open_object (company_id, app_key, env, inc, region, object, credited, created_at) VALUES ('co1', 'api', 'production', ?, '', ?, ?, 'x')`);
  for (let i = 0; i < 300; i++) ins.run(INC, "o_" + String(i).padStart(24, "a"), 0);
  const before = w.made.length;
  assert.equal(await openCreditLeft(w.env, "co1", "api"), null);
  assert.equal(w.made.length, before, "a total of 0: no object call");
  // 250 credited ones (more than a page), the one with credit last in order
  for (let i = 0; i < 250; i++) ins.run(INC, "o_" + String(i).padStart(24, "b"), 1);
  const last = "o_" + "z".repeat(24);
  await funded(w, last, 700);
  const left = (await openCreditLeft(w.env, "co1", "api"))!;
  assert.equal(left.callers, 1);
  assert.equal(left.owed, "€7.00");
  // The wipe: refused while that credit is there, then every row goes
  assert.match((await openWipe(w.env, "co1", "api"))!.kept, /^Its Open Access data was kept: 1 caller still has €7\.00/);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object")[0].n, 551);
  await openStub(w.env, ref, last).refund({ ref, pi: "pi_fund_" + last, refunded: 700 });
  assert.equal(await openWipe(w.env, "co1", "api"), null);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object")[0].n, 0, "all pages wiped");
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_pi")[0].n, 1, "an app's payments stay (a late one: refunded only when never credited)");
});

await test("second review (3): one agent top-up is about €5 at most; a seller whose call can cost more is never auto-paid", async () => {
  const t = agentWorld();
  try {
    await t.allow(100_000);
    assert.equal(await openAutoPay(t.w.env, { ...t.a, v: version({ free: {}, price: 10_000 }) }), false, "price 10000: a person decides");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, v: version({ free: {}, price: 5, maxPrice: 600 }) }), false, "maxPrice over €5");
    assert.equal(t.calls.length, 0, "no Stripe call");
    assert.equal(await openAutoPay(t.w.env, { ...t.a, v: version({ free: {}, price: 5, maxPrice: 500 }) }), true);
    assert.equal(t.calls.find((c) => c.what === "charge")!.args.amount, 500);
    for (const f of ["public/terms.html", "public/terms-2027-02-01-b.html", "public/terms-2027-02-01-c.html", "public/terms-2027-02-01-d.html", "public/terms-2027-02-01-f.html", "public/terms-2027-02-01-h.html", "public/terms-2027-02-01-i.html", "public/terms-2027-02-01-j.html", "public/terms-2027-02-01-k.html", "public/terms-2027-02-01-l.html", "public/terms-2027-02-01-e.html"]) assert.match(readFileSync(join(ROOT, f), "utf8").replace(/\s+/g, " "), /about €5 at a time[\s\S]{0,320}An app whose single call can cost more than one top-up is never paid this way/, f);
    // The consent stays short (the founder, 24 Dec 2026): the safeguard is in the code above and in the docs, not in it
    assert.doesNotMatch(mandateText({ name: "Firmkit" }, 2000), /single call/);
    assert.match(mandateText({ name: "Firmkit" }, 2000), /with my saved card, up to €20 a month/);
    assert.match(readFileSync(join(ROOT, "skills/launch/payments.md"), "utf8"), /An app whose single call can cost more than one top-up is never paid this way(\.|: use an order\.)/);
  } finally {
    t.done();
  }
});

await test("second review (4): before migration 0189 nothing breaks: no credit, nothing listed", async () => {
  const w = world();
  for (const tb of ["open_object", "open_pi", "open_pi_dispute", "open_gone"]) w.main.exec(`DROP TABLE ${tb}`);
  assert.equal(await openCreditLeft(w.env, "co1", "api"), null);
  assert.equal(await openWipe(w.env, "co1", "api"), null);
  const key = await mintKey(w.env, ref, oid("A"), "google");
  assert.equal((await call(w, { headers: bearer(key) })).res.status, 200);
});

await test("second review (6): the privacy statement, the terms and the consent say what is kept and what the card copy shows", async () => {
  for (const f of ["public/privacy.html", "public/privacy-2027-02-01-b.html", "public/privacy-2027-02-01-c.html", "public/privacy-2027-02-01-d.html", "public/privacy-2027-02-01-f.html", "public/privacy-2027-02-01-h.html", "public/privacy-2027-02-01-i.html", "public/privacy-2027-02-01-j.html", "public/privacy-2027-02-01-k.html", "public/privacy-2027-02-01-l.html", "public/privacy-2027-02-01-e.html"]) {
    const t = readFileSync(join(ROOT, f), "utf8");
    for (const want of [/SHA-256 of each key/, /each paid call for 90 days \(when, the method and path/, /daily totals of free and paid calls for 400 days/, /each top-up \(Stripe's payment id/, /__Host-fk_key, one\s+year/, /copies your saved card to the selling company's Stripe account, which then sees the card's brand, last 4 digits, expiry and billing name/, /email address goes to Stripe as the receipt address/])
      assert.match(t, want, `${f}: ${want}`);
  }
  for (const f of ["public/terms.html", "public/terms-2027-02-01-b.html", "public/terms-2027-02-01-c.html", "public/terms-2027-02-01-d.html", "public/terms-2027-02-01-f.html", "public/terms-2027-02-01-h.html", "public/terms-2027-02-01-i.html", "public/terms-2027-02-01-j.html", "public/terms-2027-02-01-k.html", "public/terms-2027-02-01-l.html", "public/terms-2027-02-01-e.html"]) assert.match(readFileSync(join(ROOT, f), "utf8").replace(/\s+/g, " "), /copied to that company's Stripe account \(it sees the card's brand, last 4 digits, expiry and billing name\)[\s\S]{0,80}receipt goes to your email address/, f);
  assert.match(mandateText({ name: "Firmkit" }, 2000), /^Let the AI of every company I pay for .* with my saved card, .* Receipts by email; off anytime on my account page\.$/);
});

await test("second review (7): credit that came after the delete's check keeps the objects; an old incarnation's objects go when another app has the name", async () => {
  const w = world();
  const oldRef = { ...ref, inc: "old" };
  const kOld = await funded(w, oid("O"), 500, "key", oldRef);
  const kNew = await funded(w, oid("N"), 0, "key");
  assert.match((await openWipe(w.env, "co1", "api", "old"))!.kept, /1 caller still has €5\.00/);
  assert.equal((w.storages.get(`co1:api:production:__open:old/${oid("O")}`).db.prepare("SELECT balance FROM who").get() as any).balance, 500, "kept");
  await openStub(w.env, oldRef, oid("O")).refund({ ref: oldRef, pi: "pi_fund_" + oid("O"), refunded: 500 });
  assert.equal(await openWipe(w.env, "co1", "api", "old"), null);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object WHERE inc = 'old'")[0].n, 0);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object WHERE inc = ?", INC)[0].n, 1, "the live incarnation's stay");
  assert.equal((await call(w, { headers: bearer(kNew) })).res.status, 402, "the new app's key still works (no credit, no free calls)");
  void kOld;
  const apps = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  const purge = apps.slice(apps.indexOf("purgeTrashedApp(data"), apps.indexOf("/** A purged incarnation's Open Access objects"));
  assert.equal(purge.match(/this\.openGone\(row\);/g)?.length, 2, "both ways a purge goes");
  assert.match(readFileSync(join(ROOT, "src/platform/company-do.ts"), "utf8"), /if \(out\) l\.addEntry\(/, "kept: in the company's log");
});

await test("second review (8): the least to buy is one call's maxPrice when that is more than about €5", async () => {
  const w = world();
  liveAccount(w);
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }) });
  try {
    const rec = { version: version({ free: {}, price: 5, maxPrice: 900 }) } as any;
    const html = await (await openPages(new Request("https://api.example.test/.firmkit/buy"), w.env, {} as any, target(), rec)).text();
    assert.match(html, /at least €9\.00/);
    assert.equal((await openPages(new Request("https://api.example.test/.firmkit/buy?amount=8", { headers: { "cf-connecting-ip": "203.0.113.30" } }), w.env, {} as any, target(), rec)).status, 400);
  } finally {
    s.restore();
  }
});

await test("second review (9): the key and the session's mark in one step; the consent as shown; the footer's brand; no answer is unknown; an alias target never becomes an alias", async () => {
  const w = world();
  // The key and the mark together, once
  const a = oid("A");
  await openStub(w.env, ref, a).expectSession({ id: a, session: "cs_1" });
  assert.equal(await openStub(w.env, ref, a).keyForSession({ session: "cs_other", keyHash: "h0" }), false);
  assert.equal(sqlOf(w, a).prepare("SELECT COUNT(*) AS n FROM keys").get()!.n, 0);
  assert.equal(await openStub(w.env, ref, a).keyForSession({ session: "cs_1", keyHash: "h1" }), true);
  assert.equal(await openStub(w.env, ref, a).keyForSession({ session: "cs_1", keyHash: "h2" }), false);
  assert.deepEqual((sqlOf(w, a).prepare("SELECT hash FROM keys").all() as any[]).map((r) => r.hash), ["h1"]);
  // The footer follows the host's brand
  liveAccount(w);
  const s = stripe({ "GET /v1/accounts/acct_co1": () => ({ id: "acct_co1", default_currency: "eur" }) });
  try {
    const rec = { version: version(CFG) } as any;
    const foot = async (host: string) => (await (await openPages(new Request(`https://${host}/.firmkit/buy`), w.env, {} as any, target(), rec)).text()).match(/Access and payments by ([^<]+) for this app/)![1];
    assert.equal(await foot("api.firmkit.cloud"), "Firmkit");
    assert.equal(await foot("api.openpolsia.app"), "OpenPolsia");
  } finally {
    s.restore();
  }
  // An alias target never points anywhere itself
  const [b, c, d] = [oid("B"), oid("C"), oid("D")];
  for (const x of [b, c, d]) await openStub(w.env, ref, x).expectSession({ id: x, session: "s" });
  assert.equal(await openStub(w.env, ref, a).setAlias({ ref, id: a, to: b }), true);
  assert.equal(await openStub(w.env, ref, c).setAlias({ ref, id: c, to: b }), true, "b may be pointed to twice");
  assert.equal(await openStub(w.env, ref, b).setAlias({ ref, id: b, to: d }), false, "b is pointed to: it stays final");
  assert.equal(await openStub(w.env, ref, d).setAlias({ ref, id: d, to: a }), false, "a points elsewhere: never a target");
  // No answer from Stripe while charging: unknown, with the key, counted toward the cap
  const t = agentWorld();
  try {
    await t.allow(900);
    assert.equal(t.w.q("SELECT consent_text FROM agent_mandate")[0].consent_text, mandateText({ name: "Firmkit" }, 900), "the text the page shows, exactly");
    t.setCharge(() => {
      throw new Error("network lost");
    });
    assert.equal(await openAutoPay(t.w.env, t.a), false);
    const row = t.w.q("SELECT id, status, reason FROM open_autopay_charge")[0];
    assert.equal(row.status, "unknown");
    assert.ok(row.reason.includes(`${row.id}:pi`), "its idempotency key");
    t.setCharge((p) => ({ id: "pi_ok", status: "succeeded", amount: p.amount }));
    assert.equal(await openAutoPay(t.w.env, { ...t.a, id: oid("Y") }), false, "it may still be paid: 500 + 500 is over 900");
  } finally {
    t.done();
  }
});

// ---------- The third money review: one test each ----------

/** D1 that fails the nth statement matching `re` (from now), once */
function failD1(w: World, re: RegExp, nth = 1) {
  const real = w.env.DB;
  let seen = 0;
  w.env.DB = {
    batch: (l: any[]) => real.batch(l),
    prepare: (q: string) => {
      const st = real.prepare(q);
      if (!re.test(q) || ++seen !== nth) return st;
      const boom = async () => {
        throw new Error("D1 unavailable");
      };
      return { bind: () => ({ run: boom, first: boom, all: boom }), run: boom, first: boom, all: boom };
    }
  };
  return () => (w.env.DB = real);
}
/** Stripe's PaymentIntents of Open Access top-ups: id -> its object, currency, card */
function piRoutes(pis: Record<string, { obj: string; cents?: number; currency?: string; fp?: string; refunded?: number; extra?: Record<string, string> }>) {
  return {
    "GET /v1/payment_intents/pi_[A-Za-z0-9_]+": (_b: URLSearchParams, url: URL) => {
      const id = url.pathname.split("/").pop()!;
      const p = pis[id];
      return { id, amount_received: p.cents ?? 500, currency: p.currency || "eur", latest_charge: { id: "ch_" + id, amount_refunded: p.refunded || 0, payment_method_details: { card: { fingerprint: p.fp || "fp_" + id } } }, metadata: paidSession("cs", id, p.cents ?? 500, { fk_obj: p.obj, ...(p.extra || {}) }).metadata };
    }
  };
}
const paidEv = (pi: string, obj: string, extra: Record<string, string> = {}, currency = "eur") => ev("checkout.session.completed", { ...paidSession("cs_" + pi, pi, 500, { fk_obj: obj, ...extra }), currency });

await test("third review (1): D1 heals on Stripe's retry: a failed write at the credit, the listing or a reinstatement never leaves the delete check blind", async () => {
  for (const [what, re, nth] of [
    ["the amount", /INSERT INTO open_pi \(/, 1],
    ["the listing", /INSERT INTO open_object/, 1]
  ] as const) {
    const w = world();
    const id = oid("H");
    const s = stripe(piRoutes({ pi_h: { obj: id } }));
    try {
      const undo = failD1(w, re, nth);
      await assert.rejects(openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_h", id)), /D1 unavailable/, what);
      undo();
      assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_h", id)), true, "Stripe sends it again");
      const left = await openCreditLeft(w.env, "co1", "api");
      assert.equal(left?.owed, "€5.00", what);
    } finally {
      s.restore();
    }
  }
  // A reinstated dispute: D1 first, so a failure there leaves the object as it was
  const w = world();
  const id = oid("H");
  const s = stripe(piRoutes({ pi_h: { obj: id } }));
  try {
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_h", id));
    const dispute = (type: string) => openStripeEvent(w.env, "live", "co1", "acct_co1", ev(type, { id: "dp_h", object: "dispute", payment_intent: "pi_h", amount: 500, metadata: paidSession("cs", "pi_h", 500, { fk_obj: id }).metadata }));
    await dispute("charge.dispute.funds_withdrawn");
    assert.equal(await openCreditLeft(w.env, "co1", "api"), null);
    const undo = failD1(w, /INSERT INTO open_pi_dispute/);
    await assert.rejects(dispute("charge.dispute.funds_reinstated"), /D1 unavailable/);
    undo();
    await dispute("charge.dispute.funds_reinstated");
    assert.equal(balanceOf(w, id), 500);
    assert.equal((await openCreditLeft(w.env, "co1", "api"))?.owed, "€5.00", "the reinstated credit is seen");
  } finally {
    s.restore();
  }
});

await test("third review (2): a dispute takes at most what is left of its top-up; one caller's refund and dispute of the same money never hide another's credit", async () => {
  const w = world();
  const [a, b] = [oid("A"), oid("B")];
  const s = stripe(piRoutes({ pi_a: { obj: a }, pi_b: { obj: b } }));
  try {
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_a", a));
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_b", b));
    const meta = paidSession("cs", "pi_a", 500, { fk_obj: a }).metadata;
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_pi_a", object: "charge", payment_intent: "pi_a", amount_refunded: 500, metadata: meta }));
    const dispute = (type: string) => openStripeEvent(w.env, "live", "co1", "acct_co1", ev(type, { id: "dp_a", object: "dispute", payment_intent: "pi_a", amount: 500, metadata: meta }));
    await dispute("charge.dispute.funds_withdrawn");
    assert.equal(balanceOf(w, a), 0, "not -500");
    const left = (await openCreditLeft(w.env, "co1", "api"))!;
    assert.equal(left.callers, 1);
    assert.equal(left.owed, "€5.00", "B's credit is seen");
    await dispute("charge.dispute.funds_reinstated");
    assert.equal(balanceOf(w, a), 0, "gives back only what it took");
    // Disputed first, then refunded: the refund takes nothing more
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.dispute.funds_withdrawn", { id: "dp_b", object: "dispute", payment_intent: "pi_b", amount: 500, metadata: paidSession("cs", "pi_b", 500, { fk_obj: b }).metadata }));
    await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_pi_b", object: "charge", payment_intent: "pi_b", amount_refunded: 500, metadata: paidSession("cs", "pi_b", 500, { fk_obj: b }).metadata }));
    assert.equal(balanceOf(w, b), 0);
  } finally {
    s.restore();
  }
});

await test("third review (3): only OPTIONS with Origin and Access-Control-Request-Method is a preflight (the app not run); any other OPTIONS is counted", async () => {
  const w = world();
  const id = oid("O");
  const key = await funded(w, id, 100);
  const pre = await call(w, { method: "OPTIONS", headers: { ...PREFLIGHT, ...bearer(key), [CALLER_TOKEN_HEADER]: "x" }, body: "the request" });
  assert.equal(pre.outcome, null);
  assert.equal(pre.got, null, "nothing reaches the app");
  assert.equal(balanceOf(w, id), 100);
  // Without the browser's two headers: a call like any other, charged
  const other = await call(w, { method: "OPTIONS", headers: bearer(key), body: "the request" });
  assert.deepEqual(other.outcome, { kind: "key", how: "paid", cents: 5 });
  assert.equal(other.res.headers.get("Firmkit-Balance"), "95");
  assert.equal(balanceOf(w, id), 95);
  const noMethod = await call(w, { method: "OPTIONS", headers: { origin: "https://site.example" } });
  assert.equal(noMethod.outcome?.how, "free", "counted against the IP's free calls");
});

await test("third review (4): the app's own Firmkit-* headers never reach the caller; only the platform's", async () => {
  const w = world();
  const fake = () => new Response("x", { headers: { "Firmkit-Balance": "999999", "Firmkit-Free-Left": "1000", "Firmkit-Anything": "y" } });
  const free = await call(w, { answer: fake });
  assert.equal(free.res.headers.get("Firmkit-Free-Left"), "1");
  assert.equal(free.res.headers.get("Firmkit-Balance"), null);
  assert.equal(free.res.headers.get("Firmkit-Anything"), null);
  const id = oid("F");
  const key = await funded(w, id, 100);
  const paid = await call(w, { headers: bearer(key), answer: fake });
  assert.equal(paid.res.headers.get("Firmkit-Balance"), "95");
  assert.equal(paid.res.headers.get("Firmkit-Free-Left"), null);
});

await test("third review (5): login by payment never joins credit in another currency: the new identity keeps this payment", async () => {
  const w = world();
  const [u, v] = [oid("U"), oid("V")];
  const s = stripe(piRoutes({ pi_u: { obj: u, currency: "usd", fp: "fp_same", extra: { fk_new: "1" } }, pi_v: { obj: v, fp: "fp_same", extra: { fk_new: "1" } }, pi_x: { obj: oid("X"), fp: "fp_same", currency: "usd", extra: { fk_new: "1" } } }));
  try {
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_u", u, { fk_new: "1" }, "usd"));
    assert.equal(balanceOf(w, u), 500);
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_v", v, { fk_new: "1" }));
    assert.equal(balanceOf(w, v), 500, "credited where it was paid");
    assert.equal((sqlOf(w, v).prepare("SELECT alias, currency FROM who").get() as any).alias, null);
    assert.equal(balanceOf(w, u), 500);
    // The same currency still joins
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_x", oid("X"), { fk_new: "1" }, "usd"));
    assert.equal(balanceOf(w, u), 1000);
  } finally {
    s.restore();
  }
});

await test("third review (6): sign-in email links are capped per company too, across all its apps", async () => {
  const w = world();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => (String(input.url || input).includes("resend") ? new Response("{}") : realFetch(input, init))) as typeof fetch;
  const was = OPEN_LIMITS.linksPerCompanyPerDay;
  try {
    assert.equal(was, 300);
    OPEN_LIMITS.linksPerCompanyPerDay = 2;
    w.env.RESEND_API_KEY = "re_fake";
    const rec = { version: version(CFG) } as any;
    const form = (app: string, ip: string) => openPages(new Request(`https://${app}.example.test/.firmkit/key`, { method: "POST", body: new URLSearchParams({ email: "a@example.com" }), headers: { "cf-connecting-ip": ip } }), w.env, {} as any, { ...target(), app }, rec);
    assert.deepEqual([(await form("api", "198.51.100.1")).status, (await form("shop", "198.51.100.2")).status, (await form("blog", "198.51.100.3")).status], [200, 200, 429]);
  } finally {
    OPEN_LIMITS.linksPerCompanyPerDay = was;
    globalThis.fetch = realFetch;
  }
});

await test("third review (7): the company proof goes only with a request whose code asks for that host (Firmkit-Pay: <host>); the skill says so", () => {
  const src = readFileSync(join(ROOT, "src/capabilities/hosting/apps.ts"), "utf8");
  assert.match(src, /const pay = \(inner\.headers\.get\(PAY_HEADER\) \|\| ""\)\.trim\(\)\.toLowerCase\(\)\.replace\(\/\\\.\$\/, ""\) === host\.toLowerCase\(\)/);
  assert.match(src, /if \(pay && props\.env === "production"/);
  assert.match(src, /inner\.headers\.delete\(CALLER_TOKEN_HEADER\);/, "an app's own token never goes on");
  const skill = readFileSync(join(ROOT, "skills/launch/payments.md"), "utf8");
  assert.match(skill, /`Firmkit-Pay` to the host it calls/);
  assert.match(skill, /a redirect to another host gets no proof/);
  assert.doesNotMatch(skill, /Firmkit-Pay: yes/);
});

await test("third review (8): a top-up paid after its app was deleted for good is refunded at once (once), noted, never credited", async () => {
  const w = world();
  w.main.exec("PRAGMA foreign_keys = OFF");
  w.main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('co1', 'u1', 'Acme', 'acme', 'describe', 'x', 1)`).run();
  assert.equal(await openWipe(w.env, "co1", "api", INC), null);
  const id = oid("G");
  const s = stripe({ ...piRoutes({ pi_g: { obj: id } }), "POST /v1/refunds": () => ({ id: "re_g" }) });
  try {
    for (let i = 0; i < 2; i++) await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_g", id));
    const refunds = s.seen.filter((x) => x.path === "/v1/refunds");
    assert.equal(refunds.length, 1, "once: the second event finds it in open_gone_refund");
    assert.equal(refunds[0].body.get("payment_intent"), "pi_g");
    assert.equal(refunds[0].account, "acct_co1");
    assert.equal(refunds[0].key !== null, true);
    assert.ok(!w.made.some((n) => n.endsWith(id)), "no object made or credited");
    assert.deepEqual(w.q("SELECT pi, cents, refund, status FROM open_gone_refund"), [{ pi: "pi_g", cents: 500, refund: "re_g", status: "refunded" }]);
    assert.match(w.logs.join("\n"), /co1: Refunded €5\.00 \(Stripe pi_g\): it paid for credit in the app api after that app was deleted for good/);
    // Its refund's own event changes nothing
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_g", object: "charge", payment_intent: "pi_g", amount_refunded: 500, metadata: paidSession("cs", "pi_g", 500, { fk_obj: id }).metadata })), true);
    assert.ok(!w.made.some((n) => n.endsWith(id)));
    // Another incarnation of the name: credited as ever
    const other = oid("N");
    const s2 = stripe(piRoutes({ pi_n: { obj: other, extra: { fk_inc: "new" } } }));
    try {
      await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_n", other, { fk_inc: "new" }));
    } finally {
      s2.restore();
    }
    assert.equal((w.storages.get(`co1:api:production:__open:new/${other}`).db.prepare("SELECT balance FROM who").get() as any).balance, 500);
  } finally {
    s.restore();
  }
});

// ---------- The focused check of b7ebc5fd: one test each ----------

/** Admin alerts (alertOwner): captured, next to a Stripe fake */
function adminMail(w: World) {
  w.env.ADMIN_EMAILS = "admin@example.test";
  w.env.RESEND_API_KEY = "re_fake";
  const sent: string[] = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => (String(input.url || input).includes("api.resend.com") ? (sent.push(String(init?.body)), new Response("{}")) : inner(input, init))) as typeof fetch;
  return { sent, restore: () => (globalThis.fetch = inner) };
}
const company = (w: World) => {
  w.main.exec("PRAGMA foreign_keys = OFF");
  w.main.prepare(`INSERT INTO "company" (id, user_id, name, slug, method, created_at, active) VALUES ('co1', 'u1', 'Acme', 'acme', 'describe', 'x', 1)`).run();
};

await test("focused (2): a gone app's top-up that was credited (and maybe spent) is never refunded by itself: a person decides, in the log and to the admins", async () => {
  const w = world();
  company(w);
  const id = oid("P");
  const s = stripe({ ...piRoutes({ pi_p: { obj: id } }), "POST /v1/refunds": () => assert.fail("no refund of credit that was spent") });
  const m = adminMail(w);
  try {
    await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_p", id));
    assert.equal(balanceOf(w, id), 500);
    assert.deepEqual(w.q("SELECT pi, credited FROM open_pi"), [{ pi: "pi_p", credited: 1 }]);
    sqlOf(w, id).prepare("UPDATE who SET balance = 0").run(); // spent on calls
    assert.equal(await openWipe(w.env, "co1", "api", INC), null);
    assert.deepEqual(w.q("SELECT pi, credited FROM open_pi"), [{ pi: "pi_p", credited: 1 }], "kept");
    // Stripe sends it again (or its async success after the completed)
    for (let i = 0; i < 2; i++) assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_p", id)), true);
    assert.equal(s.seen.filter((x) => x.path === "/v1/refunds").length, 0);
    assert.deepEqual(w.q("SELECT pi, status, refund FROM open_gone_refund"), [{ pi: "pi_p", status: "person", refund: null }]);
    assert.equal(w.logs.length, 1, "once");
    assert.match(w.logs[0], /co1: Not refunded by itself: €5\.00 \(Stripe pi_p\) for credit in the app api, which was deleted for good, had been credited, and may have been spent\. A person decides/);
    assert.equal(m.sent.length, 1);
    assert.match(m.sent[0], /Open Access: a top-up for a deleted app needs a person/);
  } finally {
    m.restore();
    s.restore();
  }
});

await test("focused (3): the wipe race: the object decides; credit that lands first stops the wipe, credit that lands after meets the tombstone and is refunded", async () => {
  // a. The delete's check passes, then a top-up lands before the wipe reaches the object
  {
    const w = world();
    company(w);
    const id = oid("R");
    await mintKey(w.env, ref, id, "key");
    const s = stripe(piRoutes({ pi_r: { obj: id } }));
    const real = w.env.DB;
    let raced = false;
    w.env.DB = {
      batch: (l: any[]) => real.batch(l),
      prepare: (q: string) => {
        const st = real.prepare(q);
        if (raced || !/INSERT OR IGNORE INTO open_gone /.test(q)) return st;
        raced = true;
        return {
          bind: (...a: unknown[]) => ({
            run: async () => {
              w.env.DB = real;
              await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_r", id));
              return st.bind(...a).run();
            }
          })
        };
      }
    };
    try {
      const out = await openWipe(w.env, "co1", "api", INC);
      assert.ok(raced);
      assert.match(out!.kept, /^Its Open Access data was kept: 1 caller still has €5\.00/);
      assert.equal(balanceOf(w, id), 500, "the credit is still there");
      assert.equal(w.q("SELECT COUNT(*) AS n FROM open_object")[0].n, 1, "its row too");
    } finally {
      w.env.DB = real;
      s.restore();
    }
  }
  // b. The webhook saw no gone mark, then the wipe ran, then the object credit
  {
    const w = world();
    company(w);
    const id = oid("T");
    await mintKey(w.env, ref, id, "key");
    const s = stripe({ ...piRoutes({ pi_t: { obj: id } }), "POST /v1/refunds": () => ({ id: "re_t" }) });
    const real = w.env.DB;
    let raced = false;
    w.env.DB = {
      batch: (l: any[]) => real.batch(l),
      prepare: (q: string) => {
        const st = real.prepare(q);
        if (raced || !/INSERT INTO open_pi \(/.test(q)) return st;
        raced = true;
        return {
          bind: (...a: unknown[]) => ({
            run: async () => {
              const r = await st.bind(...a).run();
              w.env.DB = real;
              assert.equal(await openWipe(w.env, "co1", "api", INC), null, "nothing credited yet: wiped");
              return r;
            }
          })
        };
      }
    };
    try {
      assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_t", id)), true);
      assert.ok(raced);
      assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM who").get()!.n, 0, "never credited");
      assert.equal(s.seen.filter((x) => x.path === "/v1/refunds").length, 1, "refunded: the tombstone never saw it");
      assert.deepEqual(w.q("SELECT pi, status FROM open_gone_refund"), [{ pi: "pi_t", status: "refunded" }]);
      assert.match(w.logs.join("\n"), /Refunded €5\.00 \(Stripe pi_t\)/);
    } finally {
      w.env.DB = real;
      s.restore();
    }
  }
  // c. The object itself: wipe refuses a balance, keeps a tombstone that knows what it credited
  {
    const w = world();
    const id = oid("U");
    await funded(w, id, 300);
    const o = openStub(w.env, ref, id);
    assert.equal(await o.wipe(), false);
    assert.equal(balanceOf(w, id), 300);
    await o.refund({ ref, pi: "pi_fund_" + id, refunded: 300 });
    assert.equal(await o.wipe(), true);
    assert.deepEqual(await o.credit({ ref, id, kind: "key", pi: "pi_fund_" + id, cents: 300, currency: "eur" }), { credited: false, balance: 0, to: id, added: 0, gone: { seen: true } });
    assert.deepEqual((await o.credit({ ref, id, kind: "key", pi: "pi_new", cents: 300, currency: "eur" })).gone, { seen: false });
    assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM who").get()!.n, 0, "nothing made again");
  }
});

await test("focused (4): the company proof needs Firmkit-Pay to name the host; Google Places never gets the header", () => {
  const places = readFileSync(join(ROOT, "src/capabilities/hosting/app-places-api.ts"), "utf8");
  assert.match(places, /const DROP = \/\^\([^)]*\|firmkit-pay\)\$\/i;/);
  assert.match(readFileSync(join(ROOT, "research/open-access.md"), "utf8"), /`Firmkit-Pay: <that host>`/);
});

await test("focused (5): a company's delete leaves no gone mark of its own and clears its payments; no '*' rule", async () => {
  const w = world();
  const id = oid("D");
  await funded(w, id, 100);
  await openStub(w.env, ref, id).refund({ ref, pi: "pi_fund_" + id, refunded: 100 });
  w.main.prepare(`UPDATE open_pi SET refunded = 100`).run();
  // (what waits for a person stays, or nobody would refund it)
  for (const status of ["person", "done"]) w.main.prepare(`INSERT INTO open_gone_refund (company_id, pi, app_key, env, inc, cents, currency, status, at) VALUES ('co1', ?, 'api', 'production', 'i', 5, 'eur', ?, 'x')`).run("pi_" + status, status);
  assert.equal(await openWipe(w.env, "co1"), null);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_gone")[0].n, 0);
  assert.equal(w.q("SELECT COUNT(*) AS n FROM open_pi")[0].n, 0);
  assert.deepEqual(w.q("SELECT status FROM open_gone_refund"), [{ status: "person" }]);
  const src = readFileSync(join(ROOT, "src/capabilities/hosting/app-open-pages.ts"), "utf8");
  assert.doesNotMatch(src, /app_key = '\*'/);
  assert.match(readFileSync(join(ROOT, "src/capabilities/payments/stripe-connect.ts"), "utf8"), /if \(mode === "live" && event\.data\?\.object\?\.metadata\?\.fk_company !== has && openTopUp\(event\)\)/);
});

await test("focused (6): a gone refund that Stripe calls already refunded or disputed is done: answered, recorded, not tried again", async () => {
  for (const code of ["charge_already_refunded", "charge_disputed"]) {
    const w = world();
    company(w);
    assert.equal(await openWipe(w.env, "co1", "api", INC), null);
    const id = oid("Q");
    let tries = 0;
    const s = stripe({ ...piRoutes({ pi_q: { obj: id } }), "POST /v1/refunds": () => (tries++, new Response(JSON.stringify({ error: { type: "invalid_request_error", code, message: "no" } }), { status: 400, headers: { "content-type": "application/json" } })) });
    try {
      for (let i = 0; i < 3; i++) assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_q", id)), true);
      assert.equal(tries, 1, code);
      assert.deepEqual(w.q("SELECT pi, status FROM open_gone_refund"), [{ pi: "pi_q", status: "done" }]);
      assert.match(w.logs[0], code === "charge_disputed" ? /Stripe says it is disputed/ : /Stripe says it is refunded already/);
    } finally {
      s.restore();
    }
  }
  // Any other refusal: thrown, so Stripe tries again
  const w = world();
  company(w);
  await openWipe(w.env, "co1", "api", INC);
  const s = stripe({ ...piRoutes({ pi_z: { obj: oid("Z") } }), "POST /v1/refunds": () => new Response(JSON.stringify({ error: { code: "rate_limit", message: "slow" } }), { status: 400, headers: { "content-type": "application/json" } }) });
  try {
    await assert.rejects(openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_z", oid("Z"))));
    assert.equal(w.q("SELECT COUNT(*) AS n FROM open_gone_refund")[0].n, 0);
  } finally {
    s.restore();
  }
});

await test("focused (7): a WebSocket's 101 loses the app's Firmkit-* headers too", async () => {
  const w = world();
  const r = await call(w, {
    answer: () => {
      const res = new Response(null, { headers: { "Firmkit-Balance": "999999", "Firmkit-Free-Left": "1000", Upgrade: "websocket" } });
      Object.defineProperty(res, "status", { value: 101 });
      return res;
    }
  });
  assert.equal(r.res.status, 101);
  assert.equal(r.res.headers.get("upgrade"), "websocket");
  assert.equal(r.res.headers.get("Firmkit-Balance"), null);
  assert.equal(r.res.headers.get("Firmkit-Free-Left"), null);
});

await test("focused: a dispute's reinstatement that arrives before its withdrawal is remembered; the withdrawal then takes nothing", async () => {
  const w = world();
  const id = oid("W");
  await funded(w, id, 500);
  const o = openStub(w.env, ref, id);
  const pi = "pi_fund_" + id;
  assert.deepEqual(await o.dispute({ ref, id: "dp_1", pi, amount: 500, withdrawn: false }), { changed: false, balance: 500, delta: 0 });
  assert.deepEqual(await o.dispute({ ref, id: "dp_1", pi, amount: 500, withdrawn: true }), { changed: false, balance: 500, delta: 0 });
  assert.equal(balanceOf(w, id), 500, "reinstated already: nothing taken");
  // Each once, in any order and again
  assert.equal((await o.dispute({ ref, id: "dp_1", pi, amount: 500, withdrawn: false })).changed, false);
  assert.equal((await o.dispute({ ref, id: "dp_1", pi, amount: 500, withdrawn: true })).changed, false);
  assert.equal(balanceOf(w, id), 500);
  // The usual order still takes and gives back
  assert.deepEqual(await o.dispute({ ref, id: "dp_2", pi, amount: 200, withdrawn: true }), { changed: true, balance: 300, delta: -200 });
  assert.deepEqual(await o.dispute({ ref, id: "dp_2", pi, amount: 200, withdrawn: false }), { changed: true, balance: 500, delta: 200 });
  assert.equal((await o.dispute({ ref, id: "dp_2", pi, amount: 200, withdrawn: true })).changed, false);
});

// ---------- The final check of ec13ba71 ----------

/** A wipe that stops at an object a top-up reached after the delete's check */
async function keptByRace(w: World, id: string, pi: string) {
  const real = w.env.DB;
  let raced = false;
  w.env.DB = {
    batch: (l: any[]) => real.batch(l),
    prepare: (q: string) => {
      const st = real.prepare(q);
      if (raced || !/INSERT OR IGNORE INTO open_gone /.test(q)) return st;
      raced = true;
      return {
        bind: (...a: unknown[]) => ({
          run: async () => {
            w.env.DB = real;
            await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv(pi, id));
            return st.bind(...a).run();
          }
        })
      };
    }
  };
  try {
    return await openWipe(w.env, "co1", "api", INC);
  } finally {
    w.env.DB = real;
  }
}

await test("final (1): a wipe that stopped keeps its gone mark, yet refunds and disputes still reach the kept credit; then the delete passes", async () => {
  const w = world();
  company(w);
  const id = oid("K");
  await mintKey(w.env, ref, id, "key");
  const s = stripe(piRoutes({ pi_k: { obj: id } }));
  try {
    assert.match((await keptByRace(w, id, "pi_k"))!.kept, /1 caller still has €5\.00/);
    assert.equal(w.q("SELECT COUNT(*) AS n FROM open_gone")[0].n, 1, "the gone mark stays (late top-ups)");
    sqlOf(w, id).prepare("UPDATE who SET balance = 200").run(); // €3 spent on calls
    const meta = paidSession("cs", "pi_k", 500, { fk_obj: id }).metadata;
    // A dispute takes €1, the founder refunds the €1 that is left
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.dispute.funds_withdrawn", { id: "dp_k0", object: "dispute", payment_intent: "pi_k", amount: 100, metadata: meta })), true);
    assert.equal(balanceOf(w, id), 100, "the dispute reached the kept credit");
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.refunded", { id: "ch_k", object: "charge", payment_intent: "pi_k", amount_refunded: 100, metadata: meta })), true);
    assert.equal(balanceOf(w, id), 0);
    assert.equal(await openCreditLeft(w.env, "co1", "api", INC), null, "nothing listed");
    assert.equal(await openWipe(w.env, "co1", "api", INC), null, "the delete passes");
    // A dispute on a wiped one: its tombstone changes nothing
    assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", ev("charge.dispute.funds_withdrawn", { id: "dp_k", object: "dispute", payment_intent: "pi_k", amount: 300, metadata: meta })), true);
    assert.equal(sqlOf(w, id).prepare("SELECT COUNT(*) AS n FROM who").get()!.n, 0);
  } finally {
    s.restore();
  }
});

await test("final (2): a credited, spent payment is never refunded by itself when D1 missed its credited mark, also through an alias", async () => {
  // a. The credited mark fails, the credit is spent, Delete now, Stripe's retry
  {
    const w = world();
    company(w);
    const id = oid("M");
    const s = stripe({ ...piRoutes({ pi_m: { obj: id } }), "POST /v1/refunds": () => assert.fail("no refund of credit that was spent") });
    try {
      const undo = failD1(w, /UPDATE open_pi SET credited = 1/);
      await assert.rejects(openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_m", id)));
      undo();
      assert.equal(balanceOf(w, id), 500, "the object credited it");
      assert.deepEqual(w.q("SELECT credited FROM open_pi"), [{ credited: 0 }]);
      sqlOf(w, id).prepare("UPDATE who SET balance = 0").run(); // spent
      assert.equal(await openWipe(w.env, "co1", "api", INC), null);
      assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_m", id)), true);
      assert.equal(s.seen.filter((x) => x.path === "/v1/refunds").length, 0);
      assert.deepEqual(w.q("SELECT status FROM open_gone_refund"), [{ status: "person" }]);
    } finally {
      s.restore();
    }
  }
  // b. The same through an alias (login by payment): the credit went to the identity it points to
  {
    const w = world();
    company(w);
    const [u, x] = [oid("U"), oid("X")];
    const s = stripe({ ...piRoutes({ pi_u: { obj: u, fp: "fp_same", extra: { fk_new: "1" } }, pi_x: { obj: x, fp: "fp_same", extra: { fk_new: "1" } } }), "POST /v1/refunds": () => assert.fail("no refund of credit that was spent") });
    try {
      await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_u", u, { fk_new: "1" }));
      const undo = failD1(w, /UPDATE open_pi SET credited = 1/);
      await assert.rejects(openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_x", x, { fk_new: "1" })));
      undo();
      assert.equal((sqlOf(w, x).prepare("SELECT alias FROM who").get() as any).alias, u);
      assert.equal(balanceOf(w, u), 1000, "credited where it points");
      sqlOf(w, u).prepare("UPDATE who SET balance = 0").run(); // spent
      assert.equal(await openWipe(w.env, "co1", "api", INC), null);
      assert.equal((sqlOf(w, x).prepare("SELECT alias FROM gone").get() as any).alias, u, "the tombstone keeps where it pointed");
      assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_x", x, { fk_new: "1" })), true);
      assert.equal(s.seen.filter((x) => x.path === "/v1/refunds").length, 0);
      assert.deepEqual(w.q("SELECT pi, status FROM open_gone_refund"), [{ pi: "pi_x", status: "person" }]);
    } finally {
      s.restore();
    }
  }
});

await test("final (3): a refund or dispute of a payment made through a wiped alias reaches the kept identity it pointed to", async () => {
  for (const how of ["refund", "dispute"] as const) {
    const w = world();
    company(w);
    // A sorts before B: the wipe reaches A first, then stops at B
    const [a, b] = [oid("A"), oid("B")];
    const s = stripe(piRoutes({ pi_b: { obj: b, fp: "fp_same", extra: { fk_new: "1" } }, pi_a: { obj: a, fp: "fp_same", extra: { fk_new: "1" } }, pi_r: { obj: b } }));
    try {
      await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_b", b, { fk_new: "1" }));
      await openStripeEvent(w.env, "live", "co1", "acct_co1", paidEv("pi_a", a, { fk_new: "1" }));
      assert.equal((sqlOf(w, a).prepare("SELECT alias FROM who").get() as any).alias, b, "A points to B");
      assert.equal(balanceOf(w, b), 1000);
      sqlOf(w, b).prepare("UPDATE who SET balance = 0").run(); // all spent
      // A top-up races in to B: the wipe tombstones A and keeps B
      assert.match((await keptByRace(w, b, "pi_r"))!.kept, /1 caller still has €5\.00/);
      assert.equal((sqlOf(w, a).prepare("SELECT alias FROM gone").get() as any).alias, b);
      assert.equal(sqlOf(w, b).prepare("SELECT COUNT(*) AS n FROM gone").get()!.n, 0, "B kept");
      assert.equal(balanceOf(w, b), 500);
      const meta = paidSession("cs", "pi_a", 500, { fk_obj: a }).metadata;
      const e =
        how === "refund"
          ? ev("charge.refunded", { id: "ch_a", object: "charge", payment_intent: "pi_a", amount_refunded: 500, metadata: meta })
          : ev("charge.dispute.funds_withdrawn", { id: "dp_a", object: "dispute", payment_intent: "pi_a", amount: 500, metadata: meta });
      assert.equal(await openStripeEvent(w.env, "live", "co1", "acct_co1", e), true);
      assert.equal(balanceOf(w, b), 0, `${how}: B gives back what A's payment brought`);
      assert.equal(await openCreditLeft(w.env, "co1", "api", INC), null, `${how}: no second refund suggested`);
    } finally {
      s.restore();
    }
  }
});

await test("the key cookie never reaches an app without \"open\"", () => {
  const req = new Request("https://x.test/", { headers: { cookie: `a=1; ${KEY_COOKIE}=fk_x; b=2` } });
  assert.equal(withoutKeyCookie(req).headers.get("cookie"), "a=1; b=2");
  assert.equal(withoutKeyCookie(new Request("https://x.test/", { headers: { cookie: `${KEY_COOKIE}=fk_x` } })).headers.get("cookie"), null);
  const edge = readFileSync(join(ROOT, "src/capabilities/hosting/app-edge.ts"), "utf8");
  assert.match(edge, /: go\(withoutCallerToken\(withoutKeyCookie\(req\)\)\);/);
});

// ---------- Apps without "open"; the runtime's helper ----------

await test("apps without \"open\": the edge's gate, pages and cache rule only for an open worker version", () => {
  const edge = readFileSync(join(ROOT, "src/capabilities/hosting/app-edge.ts"), "utf8");
  assert.match(edge, /const open = rec\.version\?\.kind === "worker" && rec\.version\.open && !rec\.budget \? rec\.version : null;/);
  assert.match(edge, /if \(open && url\.pathname\.startsWith\(OPEN_PREFIX\) && this\.openPages\)/);
  assert.match(edge, /return open \? openCall\(env, target, open, request, req, go, this\.openHooks, \(o\) => \(timing\.open = o\)\) : go\(withoutCallerToken\(withoutKeyCookie\(req\)\)\);/);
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

// ---------- The caller token (app-open-token.ts) ----------

const parts = (t: string) => t.split(".").map((x, i) => (i < 2 ? JSON.parse(Buffer.from(x, "base64url").toString()) : x));
const ON = { host: "api.example.test", method: "GET", path: "/run", target: { companyId: "co1", app: "api" } };
const idEnv = (key = ID_KEY) => ({ OPEN_ID_SIGNING_KEY: key, BETTER_AUTH_SECRET: SECRET });

await test("caller token: EdDSA JWT, kid, iss firmkit.ai, sub opaque per (company, app), aud the host, htm/htp, a minute, a jti; fkc sealed (no company id in clear)", async () => {
  const t = await firm();
  const [head, body] = parts(t) as any[];
  assert.deepEqual(Object.keys(head).sort(), ["alg", "kid", "typ"]);
  assert.equal(head.alg, "EdDSA");
  assert.equal(head.typ, "JWT");
  assert.match(head.kid, /^fk-[0-9a-f]{16}$/);
  assert.equal(body.iss, TOKEN_ISSUER);
  assert.equal(TOKEN_ISSUER, "https://firmkit.ai");
  assert.equal(body.aud, "api.example.test");
  assert.deepEqual([body.htm, body.htp], ["GET", "/run"]);
  assert.equal(body.exp - body.iat, 60);
  assert.match(body.jti, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(body.sub, await callerSub(SECRET, "co2", { companyId: "co1", app: "api" }));
  assert.match(body.sub, /^fc_[A-Za-z0-9_-]{22}$/);
  assert.notEqual(body.sub, await callerSub(SECRET, "co2", { companyId: "co1", app: "other" }), "another app: another id");
  assert.equal(body.sub, (parts(await firm()) as any[])[1].sub, "stable for the same pair");
  assert.ok(!JSON.stringify({ ...head, ...body, sub: undefined, jti: undefined, fkc: undefined }).includes("co2"), "the calling company's id is never in clear (sub, jti and fkc are opaque bytes)");
  assert.equal(JSON.stringify(Object.keys(body).sort()), JSON.stringify(["aud", "exp", "fkc", "htm", "htp", "iat", "iss", "jti", "sub"]));
  // Checks: good; the wrong aud, method or path; expired; an unknown kid; alg none; a tampered body
  assert.deepEqual(await readCaller(idEnv(), t, ON).then((c) => c && [c.companyId, c.app, c.sub]), ["co2", "agent", body.sub]);
  assert.equal(await readCaller(idEnv(), t, { ...ON, host: "other.example.test" }), null, "wrong aud");
  assert.equal(await readCaller(idEnv(), t, { ...ON, method: "POST" }), null, "wrong method");
  assert.equal(await readCaller(idEnv(), t, { ...ON, path: "/run/other" }), null, "wrong path");
  assert.equal(await readCaller(idEnv(), t, { ...ON, target: { companyId: "co1", app: "other" } }), null, "for another app of the same host's company");
  assert.equal(await readCaller(idEnv(), t, ON, Date.now() + 61_000), null, "expired");
  assert.equal(await readCaller(idEnv(await newIdKey()), t, ON), null, "unknown kid");
  const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: head.kid })).toString("base64url") + "." + t.split(".")[1] + ".";
  assert.equal(await readCaller(idEnv(), none, ON), null, "alg none");
  const tampered = t.split(".")[0] + "." + Buffer.from(JSON.stringify({ ...body, aud: "other.example.test" })).toString("base64url") + "." + t.split(".")[2];
  assert.equal(await readCaller(idEnv(), tampered, { ...ON, host: "other.example.test" }), null, "a changed body");
  // Verified with the public key alone (as any app does): node's own Ed25519 on the JWKS
  const jwks = (await (await jwksResponse(idEnv())).json()) as any;
  const pub = await crypto.subtle.importKey("jwk", jwks.keys.find((k: any) => k.kid === head.kid), { name: "Ed25519" }, false, ["verify"]);
  const [h, b, sig] = t.split(".");
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, pub, Buffer.from(sig, "base64url"), new TextEncoder().encode(`${h}.${b}`)));
});

await test("JWKS: the public keys only (no d), kid, alg, cacheable, CORS; a second key for a rotation is published and checks; no key: 503 and no token", async () => {
  const res = await jwksResponse(idEnv());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=300");
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "*");
  const { keys } = (await res.json()) as any;
  assert.equal(keys.length, 1);
  assert.deepEqual(Object.keys(keys[0]).sort(), ["alg", "crv", "kid", "kty", "use", "x"]);
  assert.equal(JSON.stringify(keys).includes('"d"'), false);
  assert.equal(JWKS_PATH, "/.well-known/jwks.json");
  // Rotation: the next key first (it signs), the old one kept (its tokens still check)
  const next = await newIdKey();
  const pubOf = (k: string) => { const { d, ...rest } = JSON.parse(k); void d; return rest; };
  const both = JSON.stringify({ keys: [JSON.parse(next), pubOf(ID_KEY)] });
  const listed = ((await (await jwksResponse(idEnv(both))).json()) as any).keys;
  assert.equal(listed.length, 2);
  const old = await firm();
  assert.ok(await readCaller(idEnv(both), old, ON), "a token of the old key still checks");
  const made = await firm({ key: both });
  assert.equal((parts(made) as any[])[0].kid, listed[0].kid, "the first key signs");
  assert.ok(await readCaller(idEnv(both), made, ON));
  // No key, or one that isn't: nothing signed, 503
  assert.equal(await signCaller({ BETTER_AUTH_SECRET: SECRET }, { caller: { companyId: "co2", app: "" }, target: ON.target, host: ON.host, method: "GET", path: "/run" }), null);
  assert.equal(await signCaller(idEnv("not json"), { caller: { companyId: "co2", app: "" }, target: ON.target, host: ON.host, method: "GET", path: "/run" }), null);
  const none = await jwksResponse({ BETTER_AUTH_SECRET: SECRET });
  assert.equal(none.status, 503);
  assert.equal(none.headers.get("Cache-Control"), "no-store");
  assert.match(NO_ID_KEY, /OPEN_ID_SIGNING_KEY/);
  // A public key alone can't sign
  assert.equal(await signCaller(idEnv(JSON.stringify(pubOf(ID_KEY))), { caller: { companyId: "co2", app: "" }, target: ON.target, host: ON.host, method: "GET", path: "/run" }), null);
});

await test("caller token at the gate: taken once (a replay, also by the app it reached, is refused), passed on to the app only once counted; with a key: stripped", async () => {
  const w = world();
  const t = await firm();
  const a = await call(w, { headers: { [CALLER_TOKEN_HEADER]: t } });
  assert.equal(a.res.status, 200);
  assert.equal(a.got!.headers.get(CALLER_TOKEN_HEADER), t, "the app gets the token it can check itself");
  const again = await call(w, { headers: { [CALLER_TOKEN_HEADER]: t } });
  assert.equal(again.res.status, 401);
  assert.match(((await again.res.json()) as any).error, /used already/);
  assert.equal(again.got, null);
  // A key wins; the token then never reaches the app (it wasn't taken)
  const key = await funded(w, oid("K"), 100);
  const keyed = await call(w, { headers: { ...bearer(key), [CALLER_TOKEN_HEADER]: await firm() } });
  assert.equal(keyed.got!.headers.get(CALLER_TOKEN_HEADER), null);
  // One that doesn't check: an IP, and the app never sees it
  const ip = await call(w, { headers: { [CALLER_TOKEN_HEADER]: await firm({ path: "/x" }) } });
  assert.equal(callerOf(ip).kind, "ip");
  assert.equal(ip.got!.headers.get(CALLER_TOKEN_HEADER), null);
  // Expired ids leave the object
  const firmObj = await firmkitName(SECRET, "co1", "co2");
  // Kept a minute past its exp (another isolate's clock may be behind)
  const kept = sqlOf(w, firmObj).prepare("SELECT exp FROM once_ids").get()!.exp as number;
  assert.ok(kept >= Date.now() + 60_000 + 50_000 && kept <= Date.now() + 120_000 + 1000, String(kept - Date.now()));
  sqlOf(w, firmObj).prepare("UPDATE once_ids SET exp = 1").run();
  await call(w, { headers: { [CALLER_TOKEN_HEADER]: await firm() } });
  assert.equal(Number(sqlOf(w, firmObj).prepare("SELECT COUNT(*) AS n FROM once_ids").get()!.n), 1);
});

await test("useApp's request (open only): without a token that checks, 401, never the ip tier; the platform's 402 carries Firmkit-Free-Left", async () => {
  const w = world();
  for (const h of [{}, { [CALLER_TOKEN_HEADER]: await firm({ path: "/x" }) }]) {
    const r = await call(w, { headers: { [OPEN_ONLY_HEADER]: "1", ...h } });
    assert.equal(r.res.status, 401);
    assert.equal(r.got, null);
  }
  await call(w, { headers: { [OPEN_ONLY_HEADER]: "1", [CALLER_TOKEN_HEADER]: await firm() } });
  const refused = await call(w, { headers: { [OPEN_ONLY_HEADER]: "1", [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
  assert.equal(refused.res.status, 402);
  assert.equal(refused.res.headers.get("Firmkit-Free-Left"), "0", "the platform's refusal, told apart from an app's own 402");
});

await test("agents' top-up through the gate is never silent: Firmkit-Topped-Up on that call; the payer's log names useApp when the AI called", async () => {
  const t = agentWorld();
  try {
    await t.allow(2000);
    await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
    const paid = await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
    assert.equal(paid.res.status, 200);
    assert.equal(paid.res.headers.get("Firmkit-Topped-Up"), "1");
    const plain = await call(t.w, { headers: { [CALLER_TOKEN_HEADER]: await firm() }, hooks: openHooks });
    assert.equal(plain.res.headers.get("Firmkit-Topped-Up"), null, "only the call it paid for");
    assert.ok(t.w.logs.some((l) => /for your app agent/.test(l)));
    // The AI (useApp: no app): its own words
    await openAutoPay(t.w.env, { ...t.a, id: oid("Q"), payer: { companyId: "co2", app: "" } }).catch(() => false);
  } finally {
    t.done();
  }
  const src = readFileSync(join(ROOT, "src/capabilities/hosting/app-open-pages.ts"), "utf8");
  assert.match(src, /your AI \(useApp\)/);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
