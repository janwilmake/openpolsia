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
import { AppGateway, OUTBOUND_LIMITS, APP_DAILY_FETCHES, OWN_HOST_HOPS, OWN_HOST_MAX_HOPS } from "../src/capabilities/hosting/apps";
import { setSelfHandler } from "../src/platform/self-fetch";
import { usageBuffer, companySink } from "../src/platform/usage";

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
  COMPANY_DO: { idFromName: (n: string) => n, get: () => ({ appEdgeReport: async (r: any) => void reports.push(r) }) }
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
}
const seen: Upstream[] = [];
/** Per host: how long it takes to answer */
const delays: Record<string, number> = { "slow.upstream-test.com": 10_500 };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input as any, init);
  const u = new URL(req.url);
  // The body is read as the upstream would: it fails if the stream errors
  const bytes = req.body ? (await req.arrayBuffer()).byteLength : 0;
  seen.push({ url: req.url, method: req.method, init, bytes });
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

await test("unchanged: redirects handed back, blocked hosts, metering, the daily limit", async () => {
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
  db.prepare(`INSERT OR REPLACE INTO daily_cap (day, kind, n) VALUES (?, 'app_fetch:c1', ?)`).run(new Date().toISOString().slice(0, 10), APP_DAILY_FETCHES.paid);
  const capped = await call("https://api.upstream-test.com/ok");
  assert.equal(capped.status, 429);
  db.prepare(`DELETE FROM daily_cap`).run();
});

await test("a slow upstream (over 10 s) answers: no timeout of ours", async () => {
  const res = await slow;
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok(Date.now() - slowStarted >= 10_000, "it really took over 10 s");
});

await test("a company's own domain live here: served in-process, not sent out (Cloudflare would answer 522)", async () => {
  db.exec(`CREATE TABLE IF NOT EXISTS custom_domain (hostname TEXT PRIMARY KEY, status TEXT, ssl_status TEXT, verified_at INTEGER)`);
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
