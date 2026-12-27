// Tests for an app's fetch() through AppGateway (apps.ts): like a Worker's
// subrequest (OUTBOUND_LIMITS) — no timeout of ours (a slow upstream
// answers after more than 10 s), the request body streamed through up to
// 100 MiB (a 5 MB POST arrives whole, a declared or chunked body over the
// cap is a 413), the response streamed back; and what stays: blocked hosts,
// the daily limit, metering, redirects handed back. The upstream is a fake
// fetch; D1 is Node's SQLite. Node's fetch rejects when a streamed body
// errors; workerd doesn't: the cut past the cap there is in
// app-gateway-workerd-test.
// Run: node scripts/check.mjs app-gateway
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { AppGateway, platformRead, SITE_READ_PATHS, LIST_API_DAILY, OUTBOUND_LIMITS, APP_DAILY_FETCHES, APP_FETCHES_ALERT, OWN_HOST_HOPS, OWN_HOST_MAX_HOPS, SERVED_HERE, WORKER_SUBREQUEST_IP, fetchCounter, servedHere } from "../src/capabilities/hosting/apps";
import { visitorRequest } from "../src/capabilities/hosting/app-serve";
import { withSpec } from "../src/capabilities/hosting/app-host";
import { appCallerOf, setSelfHandler } from "../src/platform/self-fetch";
import { KEYS_PATH, PROVENANCE_PATH } from "../src/capabilities/hosting/app-provenance";
import { STATUS_JSON_PATH } from "../src/platform/status";
import { CALLER_TOKEN_HEADER, PAY_HEADER } from "../src/capabilities/hosting/app-open-gate";
import { JWKS_PATH, readCaller } from "../src/capabilities/hosting/app-open-token";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { usageBuffer, companySink } from "../src/platform/usage";
import { DailyCounter, capDay } from "../src/platform/caps";
import { LIST_API_HOST } from "../src/capabilities/email/newsletter";
import { APP_PLACES_KEY } from "../src/capabilities/hosting/app-places";
import { APP_AUTH_API_HOST } from "../src/capabilities/hosting/app-auth";
import { APP_DOMAINS_TOKEN } from "../src/capabilities/hosting/app-domains-key";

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

function fakeD1(db: DatabaseSync) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...a: any[]) => stmt(sql, a),
    first: async () => (db.prepare(sql).get(...args) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) as any[] }),
    run: async () => {
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    }
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())) } as unknown as D1Database;
}

const db = new DatabaseSync(":memory:");
db.exec(`CREATE TABLE daily_cap (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, kind));`);
const reports: any[] = [];
const env = {
  DB: fakeD1(db),
  COMPANY_DO: { idFromName: (n: string) => n, get: (company: string) => ({ appEdgeReport: async (r: any) => void reports.push({ company, ...r }) }) }
} as any;
const gateway = Object.assign(Object.create(AppGateway.prototype), {
  env,
  ctx: { props: { companyId: "c1", app: "yumscan", tier: "paid", env: "production" }, waitUntil() {} }
}) as AppGateway;

// ---------- The upstream ----------

interface Upstream {
  url: string;
  method: string;
  init: RequestInit | undefined;
  bytes: number;
  headers: Headers;
}
const seen: Upstream[] = [];
/** Per host: how long it takes to answer */
const delays: Record<string, number> = { "slow.upstream-test.com": 10_500 };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  // The body is read as the upstream would: it fails if the stream errors
  const bytes = req.body ? (await req.arrayBuffer()).byteLength : 0;
  seen.push({ url: req.url, method: req.method, init, bytes, headers: req.headers });
  if (delays[u.hostname]) await new Promise((r) => setTimeout(r, delays[u.hostname]));
  if (u.pathname === "/redirect") return new Response(null, { status: 302, headers: { location: "https://other.upstream-test.com/" } });
  if (u.pathname === "/stream") {
    // An answer that keeps coming (an AI model's stream)
    let n = 0;
    return new Response(
      new ReadableStream({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 5));
          if (n++ < 3) c.enqueue(new TextEncoder().encode(`data: ${n}\n\n`));
          else c.close();
        }
      }),
      { headers: { "content-type": "text/event-stream" } }
    );
  }
  return Response.json({ bytes });
}) as typeof fetch;

const MB = 1024 * 1024;
const call = (url: string, init: RequestInit = {}) => gateway.fetch(new Request(url, { ...init, ...(init.body instanceof ReadableStream ? { duplex: "half" } : {}) } as RequestInit));
/** A chunked body: `total` bytes in chunks of 64 KB, no Content-Length */
const chunked = (total: number) => {
  let left = total;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (left <= 0) return c.close();
      const n = Math.min(left, 64 * 1024);
      left -= n;
      c.enqueue(new Uint8Array(n));
    }
  });
};

// Started first, checked last: a 10.5 s upstream (the YumScan Anthropic call
// took 30 s) runs while the other tests do
const slowStarted = Date.now();
const slow = call("https://slow.upstream-test.com/v1/messages", { method: "POST", body: JSON.stringify({ model: "x" }) });

await test("no timeout of ours: the fetch's signal is only the cap's (not aborted, no timeout)", async () => {
  const res = await call("https://api.upstream-test.com/ok");
  assert.equal(res.status, 200);
  const signal = seen.at(-1)!.init?.signal;
  assert.ok(signal && !signal.aborted);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!signal.aborted);
});

await test("a 5 MB POST arrives whole, streamed (not buffered by the gateway)", async () => {
  const res = await call("https://api.upstream-test.com/upload", { method: "POST", body: new Uint8Array(5 * MB), headers: { "content-type": "image/jpeg" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { bytes: 5 * MB });
  assert.ok(seen.at(-1)!.init!.body instanceof ReadableStream, "a stream, not an ArrayBuffer");
  assert.equal(new Headers(seen.at(-1)!.init!.headers).get("content-type"), "image/jpeg");
  // With its Content-Length declared: passed on as it is, the length kept
  const req = new Request("https://api.upstream-test.com/upload", { method: "POST", headers: { "content-length": String(5 * MB) }, body: new Uint8Array(5 * MB) });
  const own = req.body;
  const declared = await gateway.fetch(req);
  assert.equal(declared.status, 200);
  assert.deepEqual(await declared.json(), { bytes: 5 * MB });
  assert.equal(seen.at(-1)!.init!.body, own, "the request's own body, not re-chunked");
  assert.equal(new Headers(seen.at(-1)!.init!.headers).get("content-length"), String(5 * MB));
});

await test("a chunked 5 MB body (no Content-Length) arrives whole", async () => {
  const res = await call("https://api.upstream-test.com/upload", { method: "PUT", body: chunked(5 * MB) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { bytes: 5 * MB });
});

await test("a declared Content-Length over 100 MB: 413 before anything is sent", async () => {
  assert.equal(OUTBOUND_LIMITS.maxBodyBytes, 100 * MB);
  const n = seen.length;
  const res = await gateway.fetch(
    new Request("https://api.upstream-test.com/upload", { method: "POST", headers: { "content-length": String(100 * MB + 1) }, body: chunked(1024), duplex: "half" } as RequestInit)
  );
  assert.equal(res.status, 413);
  assert.match(await res.text(), /request body over 100 MB/);
  assert.equal(seen.length, n, "not sent");
});

await test("a chunked body past the cap: cut while it streams, 413", async () => {
  const saved = OUTBOUND_LIMITS.maxBodyBytes;
  OUTBOUND_LIMITS.maxBodyBytes = 2 * MB;
  try {
    const res = await call("https://api.upstream-test.com/upload", { method: "POST", body: chunked(3 * MB) });
    assert.equal(res.status, 413);
    assert.match(await res.text(), /request body over 2 MB/);
    const ok = await call("https://api.upstream-test.com/upload", { method: "POST", body: chunked(2 * MB) });
    assert.equal(ok.status, 200, "exactly the cap passes");
  } finally {
    OUTBOUND_LIMITS.maxBodyBytes = saved;
  }
});

await test("the answer streams back as it comes", async () => {
  const res = await call("https://api.upstream-test.com/stream");
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(await res.text(), "data: 1\n\ndata: 2\n\ndata: 3\n\n");
});

await test("unchanged: redirects handed back, blocked hosts, metering", async () => {
  const r = await call("https://api.upstream-test.com/redirect");
  assert.equal(r.status, 302);
  assert.equal(seen.at(-1)!.init!.redirect, "manual");
  const n = seen.length;
  for (const url of ["https://localhost/", "https://127.0.0.1/", "https://shop.example/", "http://api.upstream-test.com/", "https://x.workers.dev/"]) {
    assert.equal((await call(url, { method: "POST", body: "x" })).status, 403, url);
  }
  assert.equal(seen.length, n, "blocked ones aren't sent");
  await usageBuffer.flush(companySink(env));
  const fetches = reports.flatMap((x) => x.usage).filter((u: any) => u.app === "yumscan").reduce((s: number, u: any) => s + (u.m.fetches || 0), 0);
  assert.ok(fetches >= 6, `metered: ${fetches}`);
});

// ---------- The daily number of outgoing requests ----------

/** A gateway of its own company; what it left for waitUntil */
function gatewayOf(companyId: string, tier: "free" | "paid", DB: unknown = env.DB) {
  const later: Promise<unknown>[] = [];
  const gw = Object.assign(Object.create(AppGateway.prototype), {
    env: { ...env, DB },
    ctx: { props: { companyId, app: "shop", tier, env: "production" }, waitUntil: (p: Promise<unknown>) => void later.push(p) }
  }) as AppGateway;
  return { send: (host = "api.upstream-test.com") => gw.fetch(new Request(`https://${host}/ok`)), settle: () => Promise.all(later) };
}
const countOf = (company: string, day = capDay()) => Number((db.prepare(`SELECT n FROM daily_cap WHERE kind = ? AND day = ?`).get(`app_fetch:${company}`, day) as any)?.n || 0);
const setCount = (company: string, n: number) => db.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, ?, ?)`).run(capDay(), `app_fetch:${company}`, n);
const until = async (what: () => boolean) => {
  for (let i = 0; i < 200 && !what(); i++) await new Promise((r) => setTimeout(r, 5));
};

await test("free (no card, 16 Dec 2026): no outgoing requests at all (a 403 that says why), nothing counted or sent; the platform's own doors still answer", async () => {
  const free = gatewayOf("free1", "free");
  const n = seen.length;
  const got = await Promise.all([free.send(), free.send("api.stripe.com"), free.send("api.resend.com")]);
  assert.deepEqual(got.map((r) => r.status), [403, 403, 403]);
  assert.match(await got[0].text(), /outgoing requests \(fetch\) from an app need a saved card with a monthly top-up or auto-recharge/);
  assert.equal(seen.length, n, "nothing left");
  assert.equal(countOf("free1"), 0, "nothing counted");
  // The list door (subscribe, verifyHuman) is the platform's own: not an outgoing request
  const list = await free.send(LIST_API_HOST);
  assert.notEqual(list.status, 403);
});

await test("free: Places, sign-in and the domains API are refused before anything reads D1; a refused fetch is said in the app's log once; the list's calls are capped per company and day (review of #704)", async () => {
  let touched = 0;
  const noDb = new Proxy({}, { get: () => () => { touched++; throw new Error("D1 touched"); } });
  const send = (url: string, init: RequestInit = {}) =>
    (Object.assign(Object.create(AppGateway.prototype), { env: { ...env, DB: noDb }, ctx: { props: { companyId: "free2", app: "shop", tier: "free", env: "production" }, waitUntil() {} } }) as AppGateway).fetch(new Request(url, init));
  const places = await send(`https://places.googleapis.com/v1/places:searchText?key=${APP_PLACES_KEY}`, { method: "POST", body: "{}" });
  const auth = await send(`https://${APP_AUTH_API_HOST}/link`, { method: "POST", body: "{}" });
  const domains = await send("https://api.cloudflare.com/client/v4/zones/x/custom_hostnames", { headers: { authorization: `Bearer ${APP_DOMAINS_TOKEN}` } });
  assert.deepEqual([places.status, auth.status, domains.status], [403, 403, 403]);
  assert.match(await places.text(), /need a saved card/);
  assert.match(await auth.text(), /sign-in in an app needs a saved card/);
  assert.equal(touched, 0, "D1 untouched");
  // The app's log: once, however many fetches
  const before = reports.filter((r) => r.company === "free3").length;
  const f3 = gatewayOf("free3", "free");
  for (let i = 0; i < 3; i++) assert.equal((await f3.send()).status, 403);
  await f3.settle();
  const said = reports.filter((r) => r.company === "free3").slice(before).flatMap((r) => r.logs).flatMap((g: any) => g.lines.map((l: any) => l.text));
  assert.equal(said.length, 1, said.join("\n"));
  assert.match(said[0], /Outgoing requests are refused \(fetch to api\.upstream-test\.com: 403\): the company has no saved card/);
  // The list: LIST_API_DAILY.free a day, then a 429
  fetchCounter.reset();
  const post = () =>
    (Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "free4", app: "shop", tier: "free", env: "production" }, waitUntil() {} } }) as AppGateway).fetch(
      new Request(`https://${LIST_API_HOST}/verify`, { method: "POST", body: JSON.stringify({ host: "x.example", token: "" }) })
    );
  for (let i = 0; i < LIST_API_DAILY.free; i++) assert.equal((await post()).status, 200);
  const over = await post();
  assert.equal(over.status, 429);
  assert.match((await over.json()).error, /daily limit of 200 calls to verifyHuman and subscribe/);
});

await test("the daily limit, paid: not stopped at 100,000; at the limit a 429, and the app's log says it once at 80% and once at 100%", async () => {
  const lines = (c: string) => reports.filter((r) => r.company === c).flatMap((r) => r.logs).flatMap((g: any) => g.lines.map((l: any) => `${g.app}/${g.env}/${l.level}: ${l.text}`));
  const many = gatewayOf("paid1", "paid");
  setCount("paid1", 100_000);
  for (let i = 0; i < 5; i++) assert.equal((await many.send()).status, 200);
  await many.settle();
  assert.deepEqual(lines("paid1"), []);
  const near = gatewayOf("paid2", "paid");
  setCount("paid2", APP_DAILY_FETCHES.paid * 0.8 - 1);
  assert.equal((await near.send()).status, 200);
  await near.settle();
  assert.equal(lines("paid2").length, 1);
  assert.match(lines("paid2")[0], /^shop\/production\/warn: .*80% of today's 5,000,000 outgoing requests/);
  const over = gatewayOf("paid3", "paid");
  setCount("paid3", APP_DAILY_FETCHES.paid - 1);
  assert.equal((await over.send()).status, 200);
  await over.settle();
  const n = seen.length;
  for (let i = 0; i < 3; i++) {
    const res = await over.send();
    assert.equal(res.status, 429);
    assert.match(await res.text(), /daily limit of 5,000,000 outgoing requests/);
  }
  await over.settle();
  assert.equal(seen.length, n, "nothing left after the limit");
  assert.equal(countOf("paid3"), APP_DAILY_FETCHES.paid, "refused ones write nothing");
  assert.equal(lines("paid3").length, 1);
  assert.match(lines("paid3")[0], /5,000,000 requests out today, the daily limit/);
});

await test("paid: past 1,000,000 a day the operator gets one alert per company, through alert_log", async () => {
  db.exec(`CREATE TABLE IF NOT EXISTS alert_log (kind TEXT PRIMARY KEY, last_sent TEXT NOT NULL)`);
  Object.assign(env, { ADMIN_EMAILS: "ops@example.com", RESEND_API_KEY: "re_test" });
  const mails = () => seen.filter((s) => s.url === "https://api.resend.com/emails");
  const was = mails().length;
  try {
    for (const company of ["flood1", "flood2"]) {
      setCount(company, APP_FETCHES_ALERT - 1);
      // Three isolates' worth: only the batch that passes it alerts
      for (let i = 0; i < 3; i++) {
        fetchCounter.reset();
        const gw = gatewayOf(company, "paid");
        assert.equal((await gw.send()).status, 200);
        await gw.settle();
      }
      assert.equal(countOf(company), APP_FETCHES_ALERT + 2);
    }
    assert.equal(mails().length, was + 2);
    const body = JSON.parse(String(mails().at(-1)!.init!.body));
    assert.match(body.subject, /passed 1,000,000 today/);
    assert.match(body.html, /flood2 .*1,000,000 outgoing requests today/);
    // The next day again, however soon
    setCount("flood1", APP_FETCHES_ALERT - 1);
    await new Promise((r) => setTimeout(r, 5));
    fetchCounter.reset();
    const gw = gatewayOf("flood1", "paid");
    await gw.send();
    await gw.settle();
    assert.equal(mails().length, was + 3);
  } finally {
    delete env.ADMIN_EMAILS;
    delete env.RESEND_API_KEY;
  }
});

await test("paid: D1 that hangs or fails holds up nothing, and each request is still metered once", async () => {
  const hung = { prepare: () => ({ bind: () => ({ first: () => new Promise(() => {}) }) }) };
  const broken = { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("D1 down")) }) }) };
  const was = SERVED_HERE.waitMs;
  SERVED_HERE.waitMs = 30;
  try {
    for (const [company, d1] of [["hung", hung], ["broken", broken]] as const) {
      const gw = gatewayOf(company, "paid", d1);
      const t = Date.now();
      // (hosts D1 was never asked about: only the first request waits, waitMs)
      for (let i = 0; i < 20; i++) assert.equal((await gw.send(`${company}.upstream-test.com`)).status, 200, company);
      assert.ok(Date.now() - t < 1_000, company);
      await usageBuffer.flush(companySink(env));
      const metered = reports.filter((r) => r.company === company).flatMap((r) => r.usage).reduce((s: number, u: any) => s + (u.m.fetches || 0), 0);
      assert.equal(metered, 20, company);
    }
  } finally {
    SERVED_HERE.waitMs = was;
  }
});

await test("DailyCounter: one write for many requests, several isolates on one total, and the overshoot", async () => {
  let writes = 0;
  const d1 = { prepare: (sql: string) => (writes++, env.DB.prepare(sql)) } as unknown as D1Database;
  const limit = 20_000;
  const isolates = [0, 1, 2, 3].map(() => new DailyCounter());
  const passed: number[] = [];
  const onTotal = (before: number, total: number) => void (before < limit && total >= limit && passed.push(total));
  let through = 0;
  for (let round = 0; round < 10_000; round++) {
    const later: Promise<unknown>[] = [];
    for (const c of isolates) if (c.take(d1, "app_fetch:many", limit, (p) => void later.push(p), onTotal)) through++;
    await Promise.all(later);
  }
  assert.ok(through >= limit && through <= limit + isolates.length * 1000, `${through} let through`);
  assert.ok(writes <= through / 1000 + isolates.length, `${writes} writes`);
  assert.equal(passed.length, 1, "one isolate sees the limit passed");
});

await test("DailyCounter: after everyMs the rest is counted too; a new day starts at 0; D1 down: an isolate stops by its own count", async () => {
  let now = Date.parse("2026-12-12T23:59:50Z");
  const c = new DailyCounter({ now: () => now });
  const later: Promise<unknown>[] = [];
  const take = (d1 = env.DB, limit = 10) => c.take(d1, "app_fetch:day", limit, (p) => void later.push(p));
  for (let i = 0; i < 4; i++) assert.equal(take(), true);
  await Promise.all(later);
  assert.equal(countOf("day", "2026-12-12"), 1, "the first at once");
  now += 5_000;
  for (let i = 0; i < 6; i++) assert.equal(take(), true);
  await Promise.all(later);
  assert.equal(countOf("day", "2026-12-12"), 5);
  assert.equal(take(), false);
  now += 5_000;
  assert.equal(take(), true, "midnight UTC");
  await Promise.all(later);
  assert.equal(countOf("day", "2026-12-13"), 1);
  const down = { prepare: () => { throw new Error("D1 down"); } };
  now += 86400_000;
  let n = 0;
  while (n < 100 && take(down, 10)) n++;
  assert.equal(n, 10);
});

await test("own domains: the answer is kept a minute, so D1 isn't asked per request; a failing D1 keeps what was known", async () => {
  let asked = 0;
  let row: unknown = { live: 1 };
  const d1 = { prepare: () => ({ bind: () => ({ first: async () => { asked++; if (row instanceof Error) throw row; return row; } }) }) } as unknown as D1Database;
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  try {
    for (let i = 0; i < 5; i++) assert.equal(await servedHere(d1, "Kept.own-test.com"), true);
    assert.equal(asked, 1);
    skew = SERVED_HERE.keepMs + 1;
    row = new Error("D1 down");
    assert.equal(await servedHere(d1, "kept.own-test.com"), true);
    assert.equal(asked, 2);
    skew += SERVED_HERE.retryMs + 1;
    row = null;
    assert.equal(await servedHere(d1, "kept.own-test.com"), false, "gone");
    // Two ask at once: one hears the answer, the other fails or is late
    // after it. The answer stays
    const was = SERVED_HERE.waitMs;
    SERVED_HERE.waitMs = 30;
    try {
      for (const [host, second] of [["fails.own-test.com", () => new Promise((_, no) => setTimeout(() => no(new Error("D1 down")), 10))], ["late.own-test.com", () => new Promise(() => {})]] as const) {
        const answers = [async () => ({ live: 1 }), second];
        const two = { prepare: () => ({ bind: () => ({ first: () => answers.shift()!() }) }) } as unknown as D1Database;
        assert.deepEqual(await Promise.all([servedHere(two, host), servedHere(two, host)]), [true, true], host);
        assert.equal(await servedHere(two, host), true, host);
      }
    } finally {
      SERVED_HERE.waitMs = was;
    }
  } finally {
    Date.now = real;
  }
});

await test("a slow upstream (over 10 s) answers: no timeout of ours", async () => {
  const res = await slow;
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok(Date.now() - slowStarted >= 10_000, "it really took over 10 s");
});

await test("a company's own domain live here: served in-process, not sent out (Cloudflare would answer 522)", async () => {
  db.exec(`CREATE TABLE IF NOT EXISTS custom_domain (hostname TEXT PRIMARY KEY, status TEXT, ssl_status TEXT, verified_at INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS domain_alias (hostname TEXT PRIMARY KEY, status TEXT, ssl_status TEXT, verified_at INTEGER)`);
  db.prepare(`INSERT INTO custom_domain VALUES ('app.own-test.com', 'active', 'active', 1), ('moving.own-test.com', 'pending', 'pending', 1)`).run();
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response("from here", { status: 201 });
  });
  const before = seen.length;
  const res = await call("https://app.own-test.com/x?y=1");
  assert.equal(res.status, 201);
  assert.equal(await res.text(), "from here");
  assert.equal(served.length, 1);
  assert.equal(served[0].url, "https://app.own-test.com/x?y=1");
  assert.equal(served[0].headers.get(OWN_HOST_HOPS), "1");
  assert.equal(seen.length, before, "nothing went upstream");
  // Still out: a domain still moving in (its old origin answers), any other host
  await call("https://moving.own-test.com/");
  await call("https://api.upstream-test.com/ok");
  assert.equal(served.length, 1);
  assert.equal(seen.length, before + 2);
  // A loop between apps that pass their headers on stops
  const loop = await call("https://app.own-test.com/", { headers: { [OWN_HOST_HOPS]: String(OWN_HOST_MAX_HOPS) } });
  assert.equal(loop.status, 508);
  assert.equal(served.length, 1);
});

await test("Open Access: the caller token only on a request whose code asks for that very host (Firmkit-Pay: <host>), for that host, method, path and app; the header never leaves", async () => {
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response("ok");
  });
  // The host resolved as visitors' are (D1 with every migration): app.own-test.com is acme's app "api"
  const full = new DatabaseSync(":memory:");
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) full.exec(readFileSync(join("migrations", f), "utf8"));
  full.exec(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u2', 'x', 'x@example.com', 1, 'x', 'x');
    INSERT INTO company (id, user_id, name, slug, method, created_at) VALUES ('c2', 'u2', 'Acme', 'acme', 'x', 'x');`);
  const cols = (full.prepare("PRAGMA table_info(custom_domain)").all() as any[]).map((c) => c.name);
  const row: Record<string, unknown> = { hostname: "app.own-test.com", company_id: "c2", app_name: "api", env: "production", status: "active", ssl_status: "active", verified_at: "2026-12-01T00:00:00Z", cf_id: "cf1", created_at: "x", updated_at: "x" };
  // (every other NOT NULL column: a placeholder)
  for (const c of full.prepare("PRAGMA table_info(custom_domain)").all() as any[]) if (c.notnull && c.dflt_value === null && !(c.name in row)) row[c.name] = c.type === "INTEGER" ? 0 : "x";
  const keys = Object.keys(row).filter((k) => cols.includes(k));
  full.prepare(`INSERT INTO custom_domain (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...(keys.map((k) => row[k]) as any[]));
  const d1 = env.DB;
  env.DB = fakeD1(full);
  env.BETTER_AUTH_SECRET = "gateway-test-secret-0123456789abcdef";
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  env.OPEN_ID_SIGNING_KEY = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
  try {
    await call("https://app.own-test.com/plain");
    await call("https://app.own-test.com/own", { headers: { [CALLER_TOKEN_HEADER]: "made-up" } });
    await call("https://app.own-test.com/pay", { headers: { [PAY_HEADER]: "App.Own-Test.com" } });
    // "yes", or another host's name (a redirect from there to here): no token
    await call("https://app.own-test.com/yes", { headers: { [PAY_HEADER]: "yes" } });
    await call("https://app.own-test.com/moved", { headers: { [PAY_HEADER]: "api.upstream-test.com" } });
    const [plain, own, pay, yes, moved] = served;
    assert.equal(plain.headers.get(CALLER_TOKEN_HEADER), null, "not by default");
    assert.equal(own.headers.get(CALLER_TOKEN_HEADER), null, "never the app's own");
    const token = pay.headers.get(CALLER_TOKEN_HEADER);
    const on = { host: "app.own-test.com", method: "GET", path: "/pay", target: { companyId: "c2", app: "api" } };
    assert.deepEqual(await readCaller(env, token, on).then((c) => c && [c.companyId, c.app]), ["c1", "yumscan"], "the calling company and app, for the app the host is");
    assert.equal(await readCaller(env, token, { ...on, path: "/plain" }), null, "for that path only");
    assert.equal(yes.headers.get(CALLER_TOKEN_HEADER), null, "the old yes: none");
    assert.equal(moved.headers.get(CALLER_TOKEN_HEADER), null, "asked for another host: none");
    for (const r of served) assert.equal(r.headers.get(PAY_HEADER), null);
    // Without the signing key: no token (the call goes as any outside call)
    delete env.OPEN_ID_SIGNING_KEY;
    await call("https://app.own-test.com/pay", { headers: { [PAY_HEADER]: "app.own-test.com" } });
    assert.equal(served[5].headers.get(CALLER_TOKEN_HEADER), null);
    // Out to the internet: no token, and the header is dropped
    const before = seen.length;
    await call("https://api.upstream-test.com/ok", { headers: { [PAY_HEADER]: "api.upstream-test.com" } });
    assert.equal(seen.length, before + 1);
    assert.equal(seen[before].headers.get(PAY_HEADER), null);
    assert.equal(seen[before].headers.get(CALLER_TOKEN_HEADER), null);
  } finally {
    delete env.BETTER_AUTH_SECRET;
    delete env.OPEN_ID_SIGNING_KEY;
    env.DB = d1;
  }
});

await test("own domain: a request as from the internet: nothing the edge sets, no cf, no internal header of the app's", async () => {
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response("ok");
  });
  const spoof: Record<string, string> = {
    "cf-connecting-ip": "203.0.113.7",
    "x-forwarded-for": "203.0.113.7",
    "x-real-ip": "203.0.113.7",
    "true-client-ip": "203.0.113.7",
    "cf-ipcountry": "NL",
    "cf-worker": "evil.example",
    forwarded: "for=203.0.113.7",
    "x-firmkit-edge-host": "victim.own-test.com",
    "x-firmkit-edge-sig": "0".repeat(64),
    "x-openpolsia-op": "scheduled",
    "x-openpolsia-agent": "1",
    "x-app-name": "admin",
    "x-app-preview-token": "t",
    authorization: "Bearer app-token",
    cookie: "a=1",
    "content-type": "application/json"
  };
  const req = new Request("https://APP.own-test.com./api?q=1", { method: "POST", headers: spoof, body: "{}" });
  // An app can give its fetch a cf object (a service binding passes it on)
  Object.defineProperty(req, "cf", { value: { country: "NL", asn: 1 } });
  const res = await gateway.fetch(req);
  assert.equal(res.status, 200);
  assert.equal(served.length, 1, "trailing dot and upper case: still this host");
  const r = served[0];
  assert.equal(r.url, "https://app.own-test.com/api?q=1");
  assert.equal((r as any).cf, undefined, "no request.cf of the app's");
  assert.equal(r.redirect, "manual");
  const h = r.headers;
  assert.equal(h.get("cf-connecting-ip"), WORKER_SUBREQUEST_IP);
  assert.equal(h.get("x-forwarded-for"), WORKER_SUBREQUEST_IP);
  assert.equal(h.get("x-real-ip"), WORKER_SUBREQUEST_IP);
  for (const k of ["true-client-ip", "cf-ipcountry", "cf-worker", "forwarded", "x-firmkit-edge-host", "x-firmkit-edge-sig", "x-openpolsia-op", "x-openpolsia-agent", "x-app-name", "x-app-preview-token"]) {
    assert.equal(h.get(k), null, k);
  }
  assert.equal(h.get("authorization"), "Bearer app-token");
  assert.equal(h.get("cookie"), "a=1");
  assert.equal(h.get("content-type"), "application/json");
  assert.equal(await r.text(), "{}");
});

await test("own domain: the bare domain of a www address is served here too (it redirects to www); one not proven goes out", async () => {
  db.prepare(`INSERT INTO domain_alias VALUES ('own-test.com', 'active', 'active', 1), ('moving-test.com', 'active', 'active', NULL)`).run();
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response(null, { status: 302, headers: { location: "https://app.own-test.com/" } });
  });
  const before = seen.length;
  const res = await call("https://own-test.com/");
  assert.equal(res.status, 302, "the redirect handed back to the app, which follows it through the gateway again");
  assert.equal(served.length, 1);
  await call("https://moving-test.com/");
  assert.equal(served.length, 1, "an alias not proven: out");
  assert.equal(seen.length, before + 1);
});

await test("own domain: the hop header survives the edge and the company DO, so a chain of apps that pass headers on stops", async () => {
  const visitor = new Request("https://app.own-test.com/", { headers: { [OWN_HOST_HOPS]: "3", "x-openpolsia-op": "x" } });
  const toApp = visitorRequest(visitor, visitor.url);
  assert.equal(toApp.headers.get(OWN_HOST_HOPS), "3");
  assert.equal(toApp.headers.get("x-openpolsia-op"), null);
  const toDo = withSpec(toApp, { companyId: "c1", app: "a", key: "k", env: "production", incarnation: "i", cls: "C", name: "n", versionId: "v", loaderId: "l", tier: "paid", classes: [], mode: "", open: true } as any);
  assert.equal(toDo.headers.get(OWN_HOST_HOPS), "3");
  // A -> B -> A ...: each app passes the request's headers on
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    const next = visitorRequest(r, r.url);
    return gateway.fetch(new Request("https://app.own-test.com/", { headers: next.headers }));
  });
  const loop = await call("https://app.own-test.com/");
  assert.equal(loop.status, 508);
  assert.deepEqual(
    served.map((r) => r.headers.get(OWN_HOST_HOPS)),
    Array.from({ length: OWN_HOST_MAX_HOPS }, (_, i) => String(i + 1))
  );
  // Nonsense in the header: counted from 0
  served.length = 0;
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response("ok");
  });
  for (const v of ["-50", "abc", "2.9", " 2 "]) await call("https://app.own-test.com/", { headers: { [OWN_HOST_HOPS]: v } });
  assert.deepEqual(served.map((r) => r.headers.get(OWN_HOST_HOPS)), ["1", "1", "1", "3"]);
});

await test("own domain: counted and limited like any outgoing request, the body held to the cap", async () => {
  setSelfHandler(async (r) => Response.json({ bytes: r.body ? (await r.arrayBuffer()).byteLength : 0 }));
  const day = new Date().toISOString().slice(0, 10);
  db.prepare(`DELETE FROM daily_cap`).run();
  const own = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "own1", app: "shop", tier: "paid", env: "production" }, waitUntil() {} } }) as AppGateway;
  db.prepare(`INSERT INTO daily_cap (day, kind, n) VALUES (?, 'app_fetch:own1', ?)`).run(day, APP_DAILY_FETCHES.paid - 1);
  assert.equal((await own.fetch(new Request("https://app.own-test.com/"))).status, 200);
  await until(() => countOf("own1") === APP_DAILY_FETCHES.paid);
  assert.equal(countOf("own1"), APP_DAILY_FETCHES.paid, "one of the company's daily outgoing requests");
  assert.equal((await own.fetch(new Request("https://app.own-test.com/"))).status, 429);
  const declared = await gateway.fetch(
    new Request("https://app.own-test.com/upload", { method: "POST", headers: { "content-length": String(100 * MB + 1) }, body: chunked(1024), duplex: "half" } as RequestInit)
  );
  assert.equal(declared.status, 413);
  const saved = OUTBOUND_LIMITS.maxBodyBytes;
  OUTBOUND_LIMITS.maxBodyBytes = 2 * MB;
  try {
    const ok = await call("https://app.own-test.com/upload", { method: "POST", body: chunked(2 * MB) });
    assert.deepEqual(await ok.json(), { bytes: 2 * MB });
    await assert.rejects(call("https://app.own-test.com/upload", { method: "POST", body: chunked(3 * MB) }));
  } finally {
    OUTBOUND_LIMITS.maxBodyBytes = saved;
  }
});


// ---------- Reads of the platform's own site and of app addresses ----------
// (a founder's worker app read https://firmkit.ai/provenance/... from its
// cron and got the gateway's 403 "OpenPolsia's own addresses aren't
// allowed"; its fetch of another app's openpolsia.app address got the same
// 403, never the app's answer with its Link rel="provenance")

await test("platformRead: GET and HEAD to a brand site's provenance pages, keys and status only, or to a company's address on an apps domain; nothing else of ours", () => {
  // The list names the real routes (provenance-page.ts, app-provenance.ts, status.ts)
  assert.equal(SITE_READ_PATHS.prefix, PROVENANCE_PATH + "/");
  assert.deepEqual(SITE_READ_PATHS.exact, [PROVENANCE_PATH, KEYS_PATH, JWKS_PATH, STATUS_JSON_PATH]);
  for (const u of ["https://firmkit.ai/provenance/x.json", "https://openpolsia.com/.well-known/provenance-keys.json", "https://firmkit.cc/status.json", "https://FIRMKIT.AI./provenance/index.json", "https://firmkit.ai:443/provenance/x@v.json", "https://firmkit.ai/provenance"]) {
    assert.equal(platformRead(u, "GET"), "site", u);
    assert.equal(platformRead(u, "HEAD"), "site", u);
  }
  for (const u of ["https://shop--acme.openpolsia.app/", "https://acme.firmkit.cloud/api", "https://shop--preview-abc123--acme.openpolsia.app/"]) assert.equal(platformRead(u, "GET"), "apps", u);
  for (const u of [
    "https://a.b.openpolsia.app/",
    "https://openpolsia.app/",
    "https://www.openpolsia.app/",
    "https://shop--preview-tok12345--co-1.firmkit.dev/",
    "https://stripe.openpolsia.com/v1/charges",
    "https://fallback.openpolsia.com/",
    "https://acme-repos.openpolsia.com/",
    "https://www.firmkit.ai/",
    "http://firmkit.ai/",
    "https://firmkit.ai:8443/",
    "https://user:pw@firmkit.ai/",
    "https://firmkit.ai.evil.example/",
    "https://api.upstream-test.com/",
    // Any other path of a site: the dashboard, API, /mcp, OAuth, sign-in, pages, other well-known files
    "https://firmkit.ai/",
    "https://firmkit.ai/dashboard",
    "https://firmkit.ai/api/companies",
    "https://firmkit.ai/mcp",
    "https://firmkit.ai/oauth/authorize?client_id=x",
    "https://firmkit.ai/admin",
    "https://firmkit.ai/pricing",
    "https://firmkit.ai/status",
    "https://firmkit.ai/.well-known/oauth-authorization-server",
    "https://firmkit.ai/provenancex",
    "https://firmkit.ai/Provenance/x.json",
    "https://firmkit.ai/provenance/../mcp",
    "https://firmkit.ai/provenance/%2e%2e/mcp",
    "https://firmkit.ai/provenance/.%2E/api/x",
    "https://firmkit.ai/provenance%2f..%2fmcp"
  ])
    assert.equal(platformRead(u, "GET"), null, u);
  for (const m of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    assert.equal(platformRead("https://firmkit.ai/provenance/x.json", m), null, m);
    assert.equal(platformRead("https://shop--acme.openpolsia.app/", m), null, m);
  }
});

await test("an app reads firmkit.ai and another app's openpolsia.app address: served in-process as anyone's request (the provenance Link kept), never sent out, counted like any fetch", async () => {
  const served: Request[] = [];
  const LINK = '<https://firmkit.ai/provenance/shop--acme.openpolsia.app@v1.json>; rel="provenance"';
  setSelfHandler(async (r) => {
    served.push(r);
    const u = new URL(r.url);
    if (u.hostname.endsWith(".openpolsia.app")) return new Response("the app", { headers: { Link: LINK } });
    return Response.json({ ok: true }, { headers: { "Access-Control-Allow-Origin": "*" } });
  });
  const reader = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "reader1", app: "productsim", tier: "paid", env: "production" }, waitUntil() {} } }) as AppGateway;
  const before = seen.length;
  const site = await reader.fetch(new Request("https://firmkit.ai/provenance/shop--acme.openpolsia.app.json", { headers: { cookie: "better-auth.session_token=s", authorization: "Bearer mcp-token", "x-firmkit-edge-sig": "0", "cf-connecting-ip": "203.0.113.9", accept: "application/json" } }));
  assert.equal(site.status, 200, await site.clone().text());
  assert.deepEqual(await site.json(), { ok: true });
  const app = await reader.fetch(new Request("https://shop--acme.openpolsia.app/", { headers: { authorization: "Bearer key-of-the-other-app", cookie: "session=someone" } }));
  assert.equal(app.status, 200);
  assert.equal(app.headers.get("Link"), LINK, "the platform's Link reaches the app as it reaches anyone");
  const head = await reader.fetch(new Request("https://openpolsia.com/.well-known/provenance-keys.json", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(seen.length, before, "nothing went upstream (it would never come back to this worker)");
  assert.equal(served.length, 3);
  const [s, a, h] = served;
  assert.equal(s.url, "https://firmkit.ai/provenance/shop--acme.openpolsia.app.json");
  assert.equal(s.method, "GET");
  assert.equal(s.headers.get("cookie"), null, "the site is asked signed out");
  assert.equal(s.headers.get("authorization"), null, "no token reaches the site's API or /mcp");
  assert.equal(s.headers.get("x-firmkit-edge-sig"), null);
  assert.equal(s.headers.get("cf-connecting-ip"), WORKER_SUBREQUEST_IP);
  assert.equal(s.headers.get("accept"), "application/json");
  assert.equal(s.headers.get(OWN_HOST_HOPS), "1");
  assert.equal(appCallerOf(s), "reader1", "the site's per-client limits count this company's apps");
  assert.equal(appCallerOf(new Request(s.url, { headers: s.headers })), null, "a copy (or a request from the internet) is never marked");
  assert.equal(a.headers.get("authorization"), "Bearer key-of-the-other-app", "an app's own API key (an Open Access key) still reaches the other app, as from outside");
  assert.equal(a.headers.get("cookie"), null, "signed out: no session reaches another app");
  assert.equal(h.method, "HEAD");
  await usageBuffer.flush(companySink(env));
  const fetches = reports.filter((x) => x.company === "reader1").flatMap((x) => x.usage).filter((u: any) => u.app === "productsim").reduce((n: number, u: any) => n + (u.m.fetches || 0), 0);
  assert.equal(fetches, 3, "each metered as one of the company's outgoing requests (and counted against its daily limit: takeFetch)");
});

await test("what stays refused: a write to our own addresses, the trials' domain, our other hosts; without a card nothing; a loop between an app and our addresses stops; no handler: 503, never sent out", async () => {
  const served: Request[] = [];
  setSelfHandler(async (r) => {
    served.push(r);
    return new Response("ok");
  });
  const before = seen.length;
  for (const [url, method, said] of [
    ["https://firmkit.ai/provenance/x.json", "POST", /only GET and HEAD requests reach OpenPolsia's own addresses/],
    ["https://shop--acme.openpolsia.app/signup", "POST", /only GET and HEAD requests reach OpenPolsia's own addresses/],
    ["https://firmkit.ai/api/companies", "POST", /OpenPolsia's own addresses aren't allowed/],
    ["https://firmkit.ai/mcp", "DELETE", /OpenPolsia's own addresses aren't allowed/]
  ] as const) {
    const res = await call(url, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    assert.equal(res.status, 403, url);
    assert.match(await res.text(), said, url);
  }
  // The one question to us that is answered here (phone-ai.ts aiReady): by whose app asks, whatever company the address names
  const ready = await call("https://openpolsia.com/api/phone/someone-else/phone/live/_ai/ready?atOnce=2", { method: "POST" });
  assert.equal(ready.status, 200);
  assert.equal(((await ready.json()) as any).ok, false);
  for (const url of ["https://shop--preview-tok12345--co-1.firmkit.dev/", "https://fallback.openpolsia.com/", "https://acme-repos.openpolsia.com/", "https://a.b.openpolsia.app/", "https://www.firmkit.ai/", "https://firmkit.ai/mcp", "https://firmkit.ai/dashboard", "https://firmkit.ai/api/companies", "https://firmkit.ai/provenance/%2e%2e/oauth/authorize"]) {
    const res = await call(url);
    assert.equal(res.status, 403, url);
    assert.match(await res.text(), /OpenPolsia's own addresses aren't allowed/, url);
  }
  assert.equal(served.length, 0);
  assert.equal(seen.length, before, "nothing sent");
  // Without a card: no fetch at all, these neither
  const free = Object.assign(Object.create(AppGateway.prototype), { env, ctx: { props: { companyId: "free-reader", app: "shop", tier: "free", env: "production" }, waitUntil() {} } }) as AppGateway;
  const refused = await free.fetch(new Request("https://firmkit.ai/provenance/x.json"));
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /need a saved card/);
  assert.equal(served.length, 0);
  // An app whose page reads our site, whose page reads the app ...: the hops stop it
  const loop = await call("https://firmkit.ai/provenance/x.json", { headers: { [OWN_HOST_HOPS]: String(OWN_HOST_MAX_HOPS) } });
  assert.equal(loop.status, 508);
  assert.equal(served.length, 0);
  // Before worker.ts registered its handler (never in production): not sent out
  setSelfHandler(null as any);
  try {
    const res = await call("https://firmkit.ai/provenance/x.json");
    assert.equal(res.status, 503);
    assert.equal(seen.length, before, "never sent out: it would not come back here");
  } finally {
    setSelfHandler(async () => new Response("ok"));
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
