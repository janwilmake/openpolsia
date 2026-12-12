// Tests for a Cloudflare Worker repo's queues, deployed as they are
// (app-config.ts parseQueues; the wrapper's QUEUE_STORE_JS and
// QUEUE_CLIENT_JS in app-runtime.ts; research/queues.md): the wrangler
// settings with Cloudflare's defaults and limits, env.<binding>.send and
// sendBatch with the four content types, batches by size and by
// max_batch_timeout, ack/retry/ackAll/retryAll and a throw, delays,
// max_retries to the dead-letter queue (and dropped without one), a
// delivery that never ended, 4 days' retention, no queue handler, the
// object limits and metering; an object out of subrequests (not counted
// after earlier deliveries, counted in a fresh object with a backoff, a
// waitUntil's too, nothing delivered until it restarts, restarted only when
// idle, its alarm set again; the queue's own calls out of them a log line,
// not an exception); shards: a queue's width goes at once to what the
// measured inflow needs under a backlog (at most 8, not while few busy
// objects are free) and shrinks when drained,
// nothing is lost across a shrink, a send is stored once, dead letters
// from a shard, no rollback to a runtime before shards while they hold
// messages, deleting the app takes every shard, and a queue stored before
// shards keeps working. The worker code really runs (Node imports the
// generated modules); the Worker Loader is a fake (scripts/app-fakes.ts).
// Time moves by Date.now (the queue's code reads only that).
// Run: npm run check:app-queues (scripts/check.mjs bundles this).
import assert from "node:assert/strict";
import { fakeCompany, deleteForGood } from "./app-fakes";
import { appConfigOf, hasQueueHandler, parseQueues } from "../src/capabilities/hosting/app-config";
import { QUEUE_CLASS, QUEUE_LIMITS } from "../src/capabilities/hosting/app-runtime";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { hostStub, HOST_LIMITS } from "../src/capabilities/hosting/app-host";
import { APP_OBJECT_LIMITS } from "../src/capabilities/hosting/app-serve";
import { USAGE_PRICES, nextMonthStart } from "../src/platform/usage";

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

// ---------- The clock ----------

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const later = (ms: number) => {
  skew += ms;
};

type Files = Record<string, string>;

const TOML = `main = "index.js"
[[kv_namespaces]]
binding = "LOG"

[[queues.producers]]
binding = "JOBS"
queue = "jobs"

[[queues.consumers]]
queue = "jobs"
max_batch_size = 3
max_batch_timeout = 2
max_retries = 2
dead_letter_queue = "jobs-dlq"

[[queues.consumers]]
queue = "jobs-dlq"
max_batch_timeout = 0
`;

/** A producer (fetch) and a consumer (queue) that records each batch in
 *  KV; a message's body.mode says what the consumer does with it. */
const WORKER = `function desc(v) {
  if (v instanceof Date) return { date: v.getTime() };
  if (v instanceof Map) return { map: [...v].map(([k, x]) => [k, desc(x)]) };
  if (v instanceof Set) return { set: [...v].map(desc) };
  if (typeof v === "bigint") return { bigint: String(v) };
  if (v === undefined) return { undef: true };
  if (v instanceof ArrayBuffer) return { buf: [...new Uint8Array(v)] };
  if (v instanceof Uint8Array) return { u8: [...v] };
  if (v instanceof Error) return { error: v.message };
  if (typeof v === "string" && v.length > 1000) return { long: v.length };
  if (Array.isArray(v)) return v.map(desc);
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = desc(v[k]); return o; }
  return v;
}
async function list(env, key) { return JSON.parse((await env.LOG.get(key)) || "[]"); }
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.searchParams;
    try {
      if (url.pathname === "/send") await env.JOBS.send(JSON.parse(p.get("body") || "{}"), p.has("delay") ? { delaySeconds: Number(p.get("delay")) } : undefined);
      else if (url.pathname === "/batch") await env.JOBS.sendBatch(Array.from({ length: Number(p.get("n")) }, (_, i) => ({ body: { i, mode: p.get("mode") || "ok" } })));
      else if (url.pathname === "/modes") await env.JOBS.sendBatch(p.get("m").split(",").map((mode, i) => ({ body: { i, mode } })));
      else if (url.pathname === "/types") {
        await env.JOBS.sendBatch([
          { body: { at: new Date(5), m: new Map([["a", 1]]), s: new Set([2]), big: 3n, u: undefined, bytes: new Uint8Array([1, 2]), e: new TypeError("boom"), nan: NaN } },
          { body: { j: [1, "two"] }, contentType: "json" },
          { body: "plain", contentType: "text" },
          { body: new Uint8Array([9, 8]), contentType: "bytes" }
        ]);
      }
      else if (url.pathname === "/big") await env.JOBS.send("x".repeat(Number(p.get("n"))), { contentType: "text" });
      else if (url.pathname === "/bigbatch") await env.JOBS.sendBatch([1, 2, 3].map(() => ({ body: "y".repeat(100000), contentType: "text" })));
      else if (url.pathname === "/fn") await env.JOBS.send({ f() {} });
      else if (url.pathname === "/badtype") await env.JOBS.send("x", { contentType: "xml" });
      else if (url.pathname === "/textnotstring") await env.JOBS.send(5, { contentType: "text" });
      else if (url.pathname === "/seen") return Response.json(await list(env, "seen"));
      else if (url.pathname === "/batches") return Response.json(await list(env, "batches"));
      return Response.json("ok");
    } catch (e) {
      return Response.json({ error: String((e && e.message) || e) });
    }
  },
  async queue(batch, env, ctx) {
    const seen = await list(env, "seen");
    const batches = await list(env, "batches");
    batches.push([batch.queue, batch.messages.length]);
    for (const m of batch.messages) seen.push({ q: batch.queue, body: desc(m.body), attempts: m.attempts, id: m.id, ts: m.timestamp instanceof Date });
    await env.LOG.put("seen", JSON.stringify(seen));
    await env.LOG.put("batches", JSON.stringify(batches));
    let fail = false;
    for (const m of batch.messages) {
      const mode = m.body && m.body.mode;
      if (mode === "retry") m.retry({ delaySeconds: 30 });
      if (mode === "ack") m.ack();
      if (mode === "throw") fail = true;
      if (mode === "retryAll") batch.retryAll();
      if (mode === "ackAll") batch.ackAll();
      if (mode === "later") ctx.waitUntil(Promise.reject(new Error("late work failed")));
      if (mode === "laterSpent") ctx.waitUntil(Promise.reject(new Error("Too many subrequests by single Worker invocation.")));
      if (mode === "throwLaterSpent") {
        ctx.waitUntil(Promise.reject(new Error("Too many subrequests by single Worker invocation.")));
        fail = true;
      }
      if (mode === "hang") await new Promise(() => {});
      // As Cloudflare says it when an object made 1,000 subrequests (once;
      // heavy: every time, a batch that needs more than 1,000)
      if ((mode === "spent" && !(await env.LOG.get("spent"))) || mode === "heavy") {
        await env.LOG.put("spent", "1");
        throw new Error("Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits");
      }
      // The app's own log line with those words: not the platform's error
      if (mode === "says") console.log("the API said: Too many subrequests by single Worker invocation");
    }
    if (fail) throw new Error("consumer failed on purpose");
  }
};
`;

async function deployed(files: Files = { "wrangler.toml": TOML, "index.js": WORKER }, name = "demo") {
  const c = fakeCompany();
  for (const [p, content] of Object.entries(files)) c.write(`apps/${name}/${p}`, content);
  const out = (await c.apps.deploy({ name }, "acme")) as any;
  const req = async (path: string) => {
    const r = await c.apps.serve(name, "preview", new Request(`https://${name}--acme.openpolsia.app${path}`));
    const text = await r.response.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: r.response.status, text, json };
  };
  const id = (q: string) => `c1:${name}:preview:${QUEUE_CLASS}:${q}`;
  /** The queue's alarm (its AppHost's) */
  const alarmOf = async (q: string) => (await c.hosts.storages.get(id(q))?.getAlarm()) ?? null;
  /** The queue's AppHost alarm fires (Cloudflare would call it at alarmOf) */
  const fire = async (q = "jobs") => {
    const h = c.hosts.hosts.get(id(q));
    assert.ok(h, `queue ${q} has an object`);
    await h.alarm({ retryCount: 0, isRetry: false });
  };
  /** The queue's messages as stored */
  const rows = (q = "jobs") => {
    const st = c.facets.storages.get(`${name}:preview:${QUEUE_CLASS}:${q}`);
    if (!st) return [];
    try {
      return st.sql.exec("SELECT seq, attempts, visible_at, enqueued_at, type FROM msg ORDER BY seq").toArray() as any[];
    } catch {
      return [];
    }
  };
  /** A call to the queue's object as the producer's binding makes it */
  const callQueue = async (q: string, method: string, args: unknown[]) => {
    const apps = c.apps as any;
    const a = apps.app(name);
    const spec = await apps.specFor(a, "preview", apps.version(a.preview_version), QUEUE_CLASS, q);
    return hostStub(c.workerEnv, spec, QUEUE_CLASS, q).call(spec, method, args);
  };
  const logs = async () => {
    await c.hosts.settle();
    c.apps.flushLogs();
    return readAppLogs(c.sql as any, { app: name, env: "preview", limit: 200 }).map((r) => r.text);
  };
  return { c, out, req, alarmOf, fire, rows, logs, callQueue, cleanup: () => c.cleanup() };
}

// ---------- The config ----------

await test("parseQueues: producers and consumers with Cloudflare's defaults (batch 10, 5 s, 3 retries); delivery_delay, retry_delay, the dead-letter queue; pull consumers are a note", () => {
  const r = parseQueues(
    {
      producers: [{ binding: "JOBS", queue: "jobs", delivery_delay: 30 }, { binding: "MAIL", queue: "mail" }],
      consumers: [
        { queue: "jobs" },
        { queue: "mail", max_batch_size: 100, max_batch_timeout: 0.5, max_retries: 0, retry_delay: 60, dead_letter_queue: "mail-dead", max_concurrency: 5 },
        { queue: "pulled", type: "http_pull" }
      ]
    },
    "wrangler.toml"
  ) as any;
  assert.deepEqual(r.value, {
    producers: { JOBS: { queue: "jobs", delay: 30 }, MAIL: { queue: "mail" } },
    consumers: {
      jobs: { batchSize: QUEUE_LIMITS.defaultBatchSize, timeout: QUEUE_LIMITS.defaultBatchTimeout, retries: QUEUE_LIMITS.defaultRetries },
      mail: { batchSize: 100, timeout: 0.5, retries: 0, retryDelay: 60, dlq: "mail-dead", concurrency: 5 }
    }
  });
  assert.match(r.notes.join(" "), /pull consumer of queue pulled/);
  assert.doesNotMatch(r.notes.join(" "), /no consumer here/);
  const err = (q: unknown) => (parseQueues(q, "wrangler.toml") as any).error as string;
  assert.match(err({ consumers: [{ queue: "a", max_batch_size: 101 }] }), /max_batch_size of queue a .* from 1 to 100/);
  assert.match(err({ consumers: [{ queue: "a", max_batch_timeout: 61 }] }), /max_batch_timeout .* from 0 to 60/);
  assert.match(err({ consumers: [{ queue: "a", max_retries: 101 }] }), /max_retries .* from 0 to 100/);
  assert.match(err({ consumers: [{ queue: "a", max_retries: 1.5 }] }), /whole number/);
  assert.match(err({ consumers: [{ queue: "a", max_concurrency: 0 }] }), /max_concurrency of queue a .* from 1 to 250/);
  // Cloudflare's 250, here at most maxShards objects
  assert.equal((parseQueues({ consumers: [{ queue: "a", max_concurrency: 250 }] }, "x") as any).value.consumers.a.concurrency, QUEUE_LIMITS.maxShards);
  assert.match(err({ consumers: [{ queue: "a", dead_letter_queue: "a" }] }), /its own dead_letter_queue/);
  assert.match(err({ consumers: [{ queue: "a" }, { queue: "a" }] }), /consumes queue a twice/);
  assert.match(err({ producers: [{ binding: "J", queue: "bad name" }] }), /queue's name/);
  assert.match(err({ producers: [{ binding: "1J", queue: "a" }] }), /binding name for env/);
  assert.match(err({ producers: [{ binding: "J", queue: "a", delivery_delay: 50000 }] }), /delivery_delay .* 43200/);
  assert.match(err({ producers: [{ binding: "J", queue: "a" }, { binding: "J", queue: "b" }] }), /two queue producers named J/);
  assert.match(err({ producers: Array.from({ length: 21 }, (_, i) => ({ binding: "Q" + i, queue: "q" + i })) }), /21 queues; at most 20/);
  assert.match(err([]), /producers and consumers/);
  // Dead-letter queues in a ring never end: refused; a chain that ends is fine
  assert.match(err({ consumers: [{ queue: "a", dead_letter_queue: "b" }, { queue: "b", dead_letter_queue: "a" }] }), /go round in a circle \(a → b → a\)/);
  assert.match(err({ consumers: [{ queue: "x", dead_letter_queue: "a" }, { queue: "a", dead_letter_queue: "b" }, { queue: "b", dead_letter_queue: "c" }, { queue: "c", dead_letter_queue: "a" }] }), /circle \(a → b → c → a\)/);
  assert.ok((parseQueues({ consumers: [{ queue: "a", dead_letter_queue: "b" }, { queue: "b", dead_letter_queue: "c" }, { queue: "c" }] }, "x") as any).value);
  // A producer without a consumer here, a consumer nothing here sends to: notes
  const n = (parseQueues({ producers: [{ binding: "J", queue: "out" }], consumers: [{ queue: "in" }] }, "wrangler.toml") as any).notes.join(" ");
  assert.match(n, /no consumer here for queue out/);
  assert.match(n, /nothing in this app sends to queue in/);
  // A dead-letter queue counts as sent to
  assert.equal((parseQueues({ producers: [{ binding: "J", queue: "a" }], consumers: [{ queue: "a", dead_letter_queue: "d" }, { queue: "d" }] }, "x") as any).notes.length, 0);
  // The static look for a handler: a method, a property, shorthand; not batch.queue
  const has = (code: string) => hasQueueHandler([{ path: "index.js", content: code }]);
  assert.ok(has("export default { async queue(batch) {} }"));
  assert.ok(has("export default { fetch, queue }"));
  assert.ok(has("export default { fetch: app.fetch, queue: consume }"));
  assert.ok(!has("console.log(batch.queue, x); const queued = 1;"));
});

await test("appConfigOf: the wrangler config's queues (TOML and JSON); queues are no longer named as not set up", () => {
  const toml = appConfigOf(new Map(Object.entries({ "wrangler.toml": TOML, "index.js": WORKER })), null, { worker: true }) as any;
  assert.deepEqual(toml.config.queues, {
    producers: { JOBS: { queue: "jobs" } },
    consumers: { jobs: { batchSize: 3, timeout: 2, retries: 2, dlq: "jobs-dlq" }, "jobs-dlq": { batchSize: 10, timeout: 0, retries: 3 } }
  });
  assert.doesNotMatch(toml.notes.join(" "), /queue/);
  const json = appConfigOf(new Map(Object.entries({ "wrangler.jsonc": '{ // jobs\n"main": "index.js", "queues": {"producers": [{"binding": "Q", "queue": "q"}], "consumers": [{"queue": "q", "max_batch_size": 1}]}}', "index.js": WORKER })), null, { worker: true }) as any;
  assert.deepEqual(json.config.queues, { producers: { Q: { queue: "q" } }, consumers: { q: { batchSize: 1, timeout: 5, retries: 3 } } });
});

// ---------- Send and consume ----------

await test("send and consume: a batch after max_batch_timeout, at once when max_batch_size are ready, several batches in one alarm; the handler gets id, timestamp, body and attempts with the app's env", async () => {
  const t = await deployed();
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.ok(t.out.config.env.some((l: string) => /^JOBS: queue jobs \(send, sendBatch/.test(l)), t.out.config.env.join("\n"));
    assert.match(t.out.config.queues.join(" "), /jobs: batches of up to 3 \(or after 2 s\).*2 retries, then the dead-letter queue jobs-dlq/);
    const before = Date.now();
    assert.equal((await t.req('/send?body={"n":1}')).json, "ok");
    assert.equal(t.rows().length, 1);
    const at = await t.alarmOf("jobs");
    assert.ok(at >= before + 2000 && at <= Date.now() + 2000, "due max_batch_timeout after the message: " + (at - before));
    // Early: nothing is due yet, the alarm stays
    await t.fire();
    assert.deepEqual((await t.req("/seen")).json, []);
    assert.equal(t.rows().length, 1);
    assert.ok((await t.alarmOf("jobs")) >= before + 2000);
    later(2100);
    await t.fire();
    const seen = (await t.req("/seen")).json;
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0].body, { n: 1 });
    assert.equal(seen[0].attempts, 1);
    assert.equal(seen[0].q, "jobs");
    assert.equal(seen[0].ts, true);
    assert.match(seen[0].id, /^[0-9a-f]{32}$/);
    assert.equal(t.rows().length, 0, "returned: acked, deleted");
    // A full batch is due at once
    await t.req("/batch?n=3");
    assert.ok((await t.alarmOf("jobs")) <= Date.now(), "3 ready of max_batch_size 3: now");
    await t.fire();
    // 7 more: two full batches now, the last one after the timeout
    await t.req("/batch?n=7");
    // The backlog, read with queryAppDb
    const q = (await t.c.apps.queryDb({ name: "demo", env: "preview", sql: "SELECT COUNT(*) AS n FROM msg", className: QUEUE_CLASS, objectName: "jobs" })) as any;
    assert.deepEqual(q.rows, [{ n: 7 }], JSON.stringify(q));
    await t.fire();
    assert.equal(t.rows().length, 1);
    later(2100);
    await t.fire();
    assert.deepEqual((await t.req("/batches")).json, [["jobs", 1], ["jobs", 3], ["jobs", 3], ["jobs", 3], ["jobs", 1]]);
    assert.equal(t.rows().length, 0);
    // One object per queue, registered as the app's objects
    const objs = [...t.c.sql.exec("SELECT cls, name FROM app_object WHERE app = 'demo'")] as any[];
    assert.ok(objs.some((o) => o.cls === QUEUE_CLASS && o.name === "jobs"), JSON.stringify(objs));
  } finally {
    t.cleanup();
  }
});

await test("content types: v8 (the default: Date, Map, Set, BigInt, undefined, bytes, Error, NaN), json, text and bytes come back as sent", async () => {
  const t = await deployed();
  try {
    assert.equal((await t.req("/types")).json, "ok");
    assert.deepEqual(t.rows().map((r) => r.type), ["v8", "json", "text", "bytes"]);
    await t.fire();
    later(2100);
    await t.fire();
    const seen = (await t.req("/seen")).json.map((s: any) => s.body);
    assert.deepEqual(seen[0], { at: { date: 5 }, m: { map: [["a", 1]] }, s: { set: [2] }, big: { bigint: "3" }, u: { undef: true }, bytes: { u8: [1, 2] }, e: { error: "boom" }, nan: null });
    assert.deepEqual(seen[1], { j: [1, "two"] });
    assert.equal(seen[2], "plain");
    assert.deepEqual(seen[3], { buf: [9, 8] });
    // A "v8" body names typed arrays from a list only (anything else: its bytes)
    const forged = JSON.stringify({ $o: { a: { $t: "Function", $b: btoa("ab") }, f: { $t: "Float32Array", $b: btoa(String.fromCharCode(0, 0, 128, 63)) } } });
    await t.callQueue("jobs", "send", [[{ body: forged, type: "v8", delay: 0 }]]);
    later(2100);
    await t.fire();
    assert.deepEqual((await t.req("/seen")).json.at(-1).body, { a: { buf: [97, 98] }, f: { "0": 1 } });
  } finally {
    t.cleanup();
  }
});

await test("ack, retry and retryAll per message and per batch; a throw retries what wasn't acked; returning acks the rest; retry delays; ctx.waitUntil's failure is logged", async () => {
  const t = await deployed();
  try {
    // ok and ack go; retry waits 30 s
    await t.req("/modes?m=ok,ack,retry");
    await t.fire();
    let r = t.rows();
    assert.equal(r.length, 1);
    assert.equal(r[0].attempts, 1);
    assert.ok(r[0].visible_at >= Date.now() + 29_000, "retry({delaySeconds: 30})");
    later(10_000);
    await t.fire();
    assert.equal((await t.req("/seen")).json.length, 3, "not before its delay");
    later(22_100);
    await t.fire();
    const seen = (await t.req("/seen")).json;
    assert.equal(seen.at(-1).attempts, 2, "delivered again, attempts 2");
    // retried again: attempts 2 of max_retries 2
    assert.equal(t.rows()[0].attempts, 2);
    t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!.sql.exec("DELETE FROM msg");
    // A throw: the acked one goes, the other comes back at once (retry_delay 0)
    await t.req("/modes?m=ack,throw,ok");
    await t.fire();
    r = t.rows();
    assert.equal(r.length, 2, "throw and ok come back");
    assert.deepEqual(r.map((x) => x.attempts), [1, 1]);
    t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!.sql.exec("DELETE FROM msg");
    // retryAll: all but the explicitly acked one; ackAll: all
    await t.req("/modes?m=retryAll,ack,ok");
    await t.fire();
    assert.equal(t.rows().length, 2);
    t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!.sql.exec("DELETE FROM msg");
    await t.req("/modes?m=ackAll,retry,ok");
    await t.fire();
    assert.equal(t.rows().length, 1, "the message's own retry wins over ackAll");
    t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!.sql.exec("DELETE FROM msg");
    await t.req("/modes?m=later,ok,ok");
    await t.fire();
    assert.equal(t.rows().length, 0, "a failed waitUntil doesn't retry the batch");
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: .*consumer failed on purpose/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /queue jobs: waitUntil: .*late work failed/.test(l)), lines.join("\n"));
  } finally {
    t.cleanup();
  }
});

await test("max_retries: after max_retries + 1 failed deliveries a message goes to the dead-letter queue (consumed like any queue); without one it is dropped; both logged", async () => {
  const t = await deployed();
  try {
    await t.req('/send?body={"mode":"throw","k":"x"}');
    const enqueued = t.rows()[0].enqueued_at;
    // A retry is ready at once (retry_delay 0), then batched again (max_batch_timeout 2 s)
    for (let i = 0; i < 2; i++) {
      later(2100);
      await t.fire();
    }
    assert.equal(t.rows()[0].attempts, 2);
    later(2100);
    await t.fire();
    assert.equal(t.rows().length, 0, "3 deliveries of max_retries 2: gone from jobs");
    assert.deepEqual(t.rows("jobs-dlq").map((r) => r.attempts), [0], "in the dead-letter queue, attempts from 0");
    assert.equal(t.rows("jobs-dlq")[0].enqueued_at, enqueued, "the first enqueued_at: the 4 days count from there");
    assert.ok((await t.alarmOf("jobs-dlq")) <= Date.now() + 10, "max_batch_timeout 0: due at once");
    // The dead-letter queue's consumer fails too: 4 deliveries (its default 3 retries), then dropped
    for (let i = 0; i < 4; i++) {
      later(10);
      await t.fire("jobs-dlq");
    }
    assert.equal(t.rows("jobs-dlq").length, 0);
    const seen = (await t.req("/seen")).json;
    assert.deepEqual(seen.map((s: any) => `${s.q}:${s.attempts}`), ["jobs:1", "jobs:2", "jobs:3", "jobs-dlq:1", "jobs-dlq:2", "jobs-dlq:3", "jobs-dlq:4"]);
    assert.deepEqual(seen[3].body, { mode: "throw", k: "x" });
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: 1 message\(s\) failed 3 time\(s\) \(max_retries 2\) and went to the dead-letter queue jobs-dlq/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /queue jobs-dlq: 1 message\(s\) failed 4 time\(s\) \(max_retries 3\) and were deleted \(no dead_letter_queue\)/.test(l)), lines.join("\n"));
  } finally {
    t.cleanup();
  }
});

await test("delays: delaySeconds and a producer's delivery_delay hold a message back; sendBatch's delaySeconds is each message's default", async () => {
  const toml = TOML.replace('binding = "JOBS"\nqueue = "jobs"', 'binding = "JOBS"\nqueue = "jobs"\ndelivery_delay = 20');
  const t = await deployed({ "wrangler.toml": toml, "index.js": WORKER });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    await t.req('/send?body={"a":1}');
    await t.req('/send?body={"a":2}&delay=0');
    const r = t.rows();
    assert.ok(r[0].visible_at >= Date.now() + 19_000, "delivery_delay 20");
    assert.ok(r[1].visible_at <= Date.now(), "delaySeconds 0 wins");
    later(2100);
    await t.fire();
    assert.deepEqual((await t.req("/seen")).json.map((s: any) => s.body.a), [2]);
    later(20_000);
    await t.fire();
    assert.deepEqual((await t.req("/seen")).json.map((s: any) => s.body.a), [2, 1]);
  } finally {
    t.cleanup();
  }
});

// ---------- Limits and errors ----------

await test("Cloudflare's limits: a message 128 KB, sendBatch 100 messages and 256 KB, a delay of at most 12 hours; content types and bodies that can't be sent; clear errors", async () => {
  const t = await deployed();
  try {
    assert.equal((await t.req(`/big?n=${QUEUE_LIMITS.messageBytes}`)).json, "ok");
    assert.match((await t.req(`/big?n=${QUEUE_LIMITS.messageBytes + 1}`)).json.error, /the message is 128001 bytes; at most 128000 \(128 KB\)\. Put large data in env\.FILES/);
    assert.match((await t.req("/batch?n=101")).json.error, /101 messages; at most 100 at once/);
    assert.match((await t.req("/bigbatch")).json.error, /300000 bytes together; at most 256000 \(256 KB\)/);
    assert.match((await t.req('/send?body={}&delay=43201')).json.error, /delaySeconds must be between 0 and 43200/);
    assert.match((await t.req('/send?body={}&delay=-1')).json.error, /delaySeconds/);
    assert.match((await t.req("/badtype")).json.error, /unknown contentType "xml"/);
    assert.match((await t.req("/textnotstring")).json.error, /"text" message body must be a string/);
    assert.match((await t.req("/fn")).json.error, /a function can't be sent/);
    assert.equal(t.rows().length, 1, "only the message within the limit");
  } finally {
    t.cleanup();
  }
});

await test("deploy: a producer's name OpenPolsia uses or that clashes is refused; bad settings are refused; a consumer without a queue handler is a note and its messages wait (tried again hourly, logged)", async () => {
  const bad = async (files: Files) => {
    const t = await deployed(files);
    t.cleanup();
    return t.out.error as string;
  };
  const prod = (binding: string) => `main = "index.js"\n[[queues.producers]]\nbinding = "${binding}"\nqueue = "q"\n`;
  assert.match(await bad({ "wrangler.toml": prod("FILES"), "index.js": "export default { fetch() {} }" }), /env\.FILES \(a queue producer\) is a name OpenPolsia sets/);
  assert.match(await bad({ "wrangler.toml": prod("X") + '[vars]\nX = "1"\n', "index.js": "export default { fetch() {} }" }), /env\.X is both a var and a queue producer/);
  assert.match(await bad({ "wrangler.toml": 'main = "index.js"\n[[queues.consumers]]\nqueue = "q"\nmax_batch_size = 500\n', "index.js": "export default { fetch() {} }" }), /max_batch_size of queue q/);
  // A static site leaves queues out
  const st = await deployed({ "wrangler.toml": TOML.replace('main = "index.js"\n', ""), "index.html": "<h1>hi</h1>" });
  try {
    assert.equal(st.out.error, undefined, st.out.error);
    assert.match(JSON.stringify(st.out), /queues and cron triggers are left out/);
  } finally {
    st.cleanup();
  }
  const noHandler = WORKER.replace("async queue(batch, env, ctx) {", "async notAQueueHandler(batch, env, ctx) {");
  const t = await deployed({ "wrangler.toml": TOML, "index.js": noHandler });
  try {
    assert.equal(t.out.error, undefined, t.out.error);
    assert.match(t.out.config.notes.join(" "), /queue consumers \(jobs, jobs-dlq\), but no queue handler was found/);
    await t.req("/batch?n=3");
    await t.fire();
    assert.equal(t.rows().length, 3, "they wait");
    const at = await t.alarmOf("jobs");
    assert.ok(at >= Date.now() + QUEUE_LIMITS.noHandlerMs - 1000 && at <= Date.now() + QUEUE_LIMITS.noHandlerMs, "tried again in an hour");
    assert.ok((await t.logs()).some((l) => /queue jobs: the code has no queue handler/.test(l)));
  } finally {
    t.cleanup();
  }
});

await test("a delivery that never ended (the consumer restarted) counts as a failed attempt; a message not consumed within 4 days is deleted; a producer-only queue keeps its messages until then", async () => {
  const t = await deployed();
  try {
    await t.req("/batch?n=2");
    const st = t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!;
    const seqs = t.rows().map((r) => r.seq);
    st.sql.exec("INSERT INTO lease (id, seqs, at) VALUES (1, ?, ?)", JSON.stringify([seqs[0]]), Date.now());
    later(2100);
    await t.fire();
    const seen = (await t.req("/seen")).json;
    assert.deepEqual(seen.map((s: any) => s.attempts), [2, 1], "the interrupted one is on its second attempt");
    assert.equal(st.sql.exec("SELECT COUNT(*) AS n FROM lease").toArray()[0].n, 0);
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: a delivery of 1 message\(s\) stopped before it ended/.test(l)), lines.join("\n"));
  } finally {
    t.cleanup();
  }
  // Producer only: the alarm is for the 4 days' end
  const toml = `main = "index.js"\n[[kv_namespaces]]\nbinding = "LOG"\n[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n`;
  const p = await deployed({ "wrangler.toml": toml, "index.js": WORKER });
  try {
    assert.match(p.out.config.notes.join(" "), /no consumer here for queue jobs/);
    const before = Date.now();
    await p.req('/send?body={"old":1}');
    const at = await p.alarmOf("jobs");
    assert.ok(at >= before + QUEUE_LIMITS.retentionMs && at <= Date.now() + QUEUE_LIMITS.retentionMs);
    later(QUEUE_LIMITS.retentionMs - 60_000);
    await p.req('/send?body={"new":1}');
    later(61_000);
    await p.fire();
    assert.equal(p.rows().length, 1, "the old one went, the new one stays");
    assert.ok((await p.logs()).some((l) => /queue jobs: 1 message\(s\) were not consumed within 4 days and were deleted/.test(l)));
  } finally {
    p.cleanup();
  }
});

await test("the company's objects full: sends are refused; deliveries and their bookkeeping (lease, retries, deletes) go on", async () => {
  const t = await deployed();
  try {
    await t.req("/modes?m=ok,ok");
    // Full: the storage guard (more than the budget can pay to the month's end)
    const full = async (on: boolean) => {
      const now = Date.now();
      const bytes = on ? Math.ceil(50 / (USAGE_PRICES.storage_byte_ms * (nextMonthStart(now) - now))) : 0;
      t.c.sql.exec("UPDATE app_object SET bytes = ? WHERE app = 'demo' AND cls = ?", bytes, QUEUE_CLASS);
      t.c.apps.usage.noteStorage("sqlite", "demo", bytes);
      await t.c.apps.usageStatus(true);
    };
    await full(true);
    // A send with the company's mode now (a running sandbox learns it with its next spec)
    const apps = t.c.apps as any;
    const a = apps.app("demo");
    const spec = await apps.specFor(a, "preview", apps.version(a.preview_version), QUEUE_CLASS, "jobs");
    assert.equal(spec.mode, "full");
    await assert.rejects(hostStub(t.c.workerEnv, spec, QUEUE_CLASS, "jobs").call(spec, "send", [[{ body: "x", type: "text", delay: 0 }]]), /full/);
    // The consumer can't make its KV namespace now (no new objects while
    // full): it throws, and the queue records both retries anyway
    later(2100);
    await t.fire();
    assert.deepEqual(t.rows().map((r) => r.attempts), [1, 1]);
    assert.ok((await t.logs()).some((l) => /queue jobs: .*storage can't grow this month/.test(l)));
    // Data deleted: delivered and deleted
    await full(false);
    later(2100);
    await t.fire();
    assert.equal(t.rows().length, 0);
    assert.deepEqual((await t.req("/seen")).json.map((s: any) => s.attempts), [2, 2]);
  } finally {
    t.cleanup();
  }
});

await test("a handler that never settles: the lease is written (and made durable) first; a second alarm meanwhile comes back in a minute; after 5 minutes the batch counts as failed, what was acked stays acked", async () => {
  const t = await deployed();
  try {
    await t.req("/modes?m=ack,hang");
    later(2100);
    const first = t.fire();
    const st = t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)! as any;
    for (let i = 0; i < 50 && !(await t.req("/seen")).json.length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(JSON.parse(st.sql.exec("SELECT seqs FROM lease").toArray()[0].seqs).length, 2);
    assert.ok(st.syncs >= 1, "storage.sync() before the handler");
    await t.fire();
    const at = await t.alarmOf("jobs");
    assert.ok(at >= Date.now() + QUEUE_LIMITS.busyRetryMs - 1000 && at <= Date.now() + QUEUE_LIMITS.busyRetryMs, "the busy alarm comes back in a minute");
    later(QUEUE_LIMITS.handlerMs + 1000);
    await first;
    const r = t.rows();
    assert.deepEqual(r.map((x) => x.attempts), [1], "the acked one went; the hanging one failed once");
    assert.equal(st.sql.exec("SELECT COUNT(*) AS n FROM lease").toArray()[0].n, 0);
    assert.ok((await t.logs()).some((l) => /queue jobs: .*didn't finish within 5 minutes/.test(l)));
  } finally {
    t.cleanup();
  }
});

await test("a queue object over its database's soft limit still delivers and expires (that shrinks it); sends to it are refused", async () => {
  const soft = APP_OBJECT_LIMITS.paid.soft;
  (APP_OBJECT_LIMITS.paid as any).soft = 64 * 1024;
  const t = await deployed();
  try {
    assert.equal((await t.req("/big?n=100000")).json, "ok");
    assert.match((await t.req("/big?n=10")).json.error, /full/);
    later(2100);
    await t.fire();
    assert.equal(t.rows().length, 0, "delivered while over the limit");
    assert.equal((await t.req("/seen")).json.length, 1);
  } finally {
    (APP_OBJECT_LIMITS.paid as any).soft = soft;
    t.cleanup();
  }
});

await test("metering: sends and deliveries are the queue object's requests, rows and time, counted as the app's usage", async () => {
  const t = await deployed();
  try {
    await t.c.hosts.settle();
    const month = new Date(Date.now()).toISOString().slice(0, 7);
    const usage = () => {
      const out: Record<string, number> = {};
      for (const r of t.c.apps.usage.rows(month)) if (r.app === "demo") out[r.metric] = r.amount;
      return out;
    };
    const u0 = usage();
    await t.req("/batch?n=3");
    await t.fire();
    await t.c.hosts.settle();
    const u1 = usage();
    assert.ok((u1.do_requests || 0) - (u0.do_requests || 0) >= 3, "send, setAlarm, the alarm (and KV's): " + JSON.stringify(u1));
    assert.ok((u1.rows_written || 0) - (u0.rows_written || 0) >= 6, "3 inserted, 3 deleted (and the lease): " + JSON.stringify(u1));
    assert.ok((u1.rows_read || 0) > (u0.rows_read || 0));
  } finally {
    t.cleanup();
  }
});

/** The queue's AppHost (white box: its alarm storage, requests in progress) */
const hostOf = (t: Awaited<ReturnType<typeof deployed>>, q = "jobs", env = "preview") => t.c.hosts.hosts.get(`c1:demo:${env}:${QUEUE_CLASS}:${q}`) as any;
const hostAlarm = (t: Awaited<ReturnType<typeof deployed>>, q = "jobs") => t.c.hosts.storages.get(`c1:demo:preview:${QUEUE_CLASS}:${q}`)!;

await test("an object out of subrequests after it delivered before (on Cloudflare they add up over an instance's life): the batch isn't an attempt (what was acked stays acked), the AppHost sets the alarm again and restarts the object once idle; then it delivers", async () => {
  const t = await deployed();
  try {
    // Delivered before in this instance; an app's own log line with
    // Cloudflare's words restarts nothing
    await t.req("/batch?n=3&mode=says");
    later(2100);
    t.c.facets.aborted.length = 0;
    await t.fire();
    await t.c.hosts.settle();
    assert.deepEqual(t.c.facets.aborted, [], "the app's log line isn't the platform's error");
    await t.req("/modes?m=ack,spent,ok");
    later(2100);
    // (Cloudflare clears the alarm that fires)
    await hostAlarm(t).deleteAlarm();
    await t.fire();
    assert.deepEqual(t.rows().map((r) => r.attempts), [0, 0], "the acked one went; the other two weren't attempted");
    assert.equal(t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!.sql.exec("SELECT COUNT(*) AS n FROM lease").toArray()[0].n, 0);
    const at = await t.alarmOf("jobs");
    assert.ok(at !== null && at <= Date.now() + HOST_LIMITS.spentAlarmMs, "the AppHost set the alarm (the object can't)");
    await t.c.hosts.settle();
    assert.deepEqual(t.c.facets.aborted, [`demo:preview:${QUEUE_CLASS}:jobs`], "restarted once idle");
    later(HOST_LIMITS.spentAlarmMs);
    await t.fire();
    assert.equal(t.rows().length, 0);
    const seen = (await t.req("/seen")).json;
    assert.deepEqual(seen.slice(3).map((s: any) => `${s.body.mode}:${s.attempts}`), ["ack:1", "spent:1", "ok:1", "spent:1", "ok:1"]);
    assert.ok((await t.logs()).some((l) => /queue jobs: this object made its 1,000 subrequests .* isn't counted as an attempt/.test(l)));
  } finally {
    t.cleanup();
  }
});

await test("a batch that needs more than 1,000 subrequests: an object out of them delivers nothing more until it restarts, which waits for no request in progress (its alarm is set again meanwhile); in a fresh object each try counts, so it reaches max_retries and the dead-letter queue", async () => {
  const t = await deployed();
  try {
    await t.req("/batch?n=3");
    later(2100);
    await t.fire();
    const h = hostOf(t);
    // Another request in progress in the object
    h.active++;
    await t.req('/send?body={"mode":"heavy","k":"h"}');
    t.c.facets.aborted.length = 0;
    const tries: number[] = [];
    for (let i = 0; i < 4; i++) {
      later(2100);
      await hostAlarm(t).deleteAlarm();
      await t.fire();
      tries.push(t.rows()[0].attempts);
      const at = await t.alarmOf("jobs");
      assert.ok(at !== null && at <= Date.now() + HOST_LIMITS.spentAlarmMs, "the alarm is set again each time");
    }
    assert.deepEqual(tries, [0, 0, 0, 0], "never counted while it can't restart");
    const heavy = () => t.req("/seen").then((r) => r.json.filter((s: any) => s.body.k === "h").length);
    assert.equal(await heavy(), 1, "the spent object delivered it once, then nothing");
    await t.c.hosts.settle();
    assert.deepEqual(t.c.facets.aborted, [], "not restarted while busy");
    // Idle: restarted
    h.end();
    assert.deepEqual(t.c.facets.aborted, [`demo:preview:${QUEUE_CLASS}:jobs`]);
    // A fresh object runs out too: an attempt each time (restarted after each)
    // (no retry_delay: back after 2, then 4 seconds, then its batch timeout)
    let wait = 2100;
    for (const [n, backoff] of [[1, 2000], [2, 4000]]) {
      later(wait);
      await t.fire();
      const r = t.rows()[0];
      assert.equal(r.attempts, n);
      const left = r.visible_at - Date.now();
      assert.ok(left > backoff - 1000 && left <= backoff, `back after ${backoff} ms: ${left}`);
      wait = backoff + 2100;
    }
    later(wait);
    await t.fire();
    assert.equal(t.rows().length, 0);
    assert.equal(t.rows("jobs-dlq").length, 1, "max_retries 2: to the dead-letter queue");
    assert.equal(await heavy(), 4);
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: the queue handler ran out of subrequests in a fresh object .* counts as a failed attempt \(retried up to max_retries 2, then the dead-letter queue jobs-dlq\)/.test(l)), lines.join("\n"));
    assert.ok(!lines.some((l) => /Too many subrequests/.test(l)), "a clear line, not Cloudflare's error as an exception");
    assert.ok(lines.some((l) => /queue jobs: 1 message\(s\) failed 3 time\(s\) .*dead-letter queue jobs-dlq/.test(l)), lines.join("\n"));
  } finally {
    t.cleanup();
  }
});

const OUT_OF_CALLS = "Too many subrequests by single Worker invocation. To configure this limit, refer to https://developers.cloudflare.com/workers/wrangler/configuration/#limits";

await test("the queue's own calls out of subrequests (its next alarm, the dead-letter queue): a clear line and no exception (the alarm doesn't fail), nothing lost, no attempt counted; the AppHost sets the alarm and restarts it. A waitUntil out of them fails the batch (it was acked)", async () => {
  const t = await deployed();
  try {
    // 3 to deliver now, one for later: the alarm is set after the batch
    await t.req("/batch?n=3");
    await t.req("/send?body={}&delay=60");
    later(2100);
    const h = hostOf(t);
    const alarmOp = h.alarmOp;
    h.alarmOp = async () => {
      throw new Error(OUT_OF_CALLS);
    };
    t.c.facets.aborted.length = 0;
    await hostAlarm(t).deleteAlarm();
    await t.fire();
    h.alarmOp = alarmOp;
    assert.deepEqual(t.rows().map((r) => r.attempts), [0], "the batch went; the later one waits, not attempted");
    const at = await t.alarmOf("jobs");
    assert.ok(at !== null && at <= Date.now() + HOST_LIMITS.spentAlarmMs, "the AppHost set the alarm");
    await t.c.hosts.settle();
    assert.deepEqual(t.c.facets.aborted, [`demo:preview:${QUEUE_CLASS}:jobs`], "restarted once idle");
    let lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: this object made its 1,000 subrequests \(they add up over its life\) while setting its next alarm; it restarts in a moment and goes on/.test(l)), lines.join("\n"));
    assert.ok(!lines.some((l) => /Too many subrequests/.test(l)), "no exception: " + lines.join("\n"));
    // A waitUntil out of subrequests: the batch failed (a fresh object: an attempt)
    later(HOST_LIMITS.spentAlarmMs);
    await t.req('/send?body={"mode":"laterSpent","k":"w"}');
    later(2100);
    await t.fire();
    const w = t.rows().find((r) => r.attempts > 0);
    assert.ok(w, "retried, not acked");
    lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: the queue handler ran out of subrequests in a fresh object/.test(l)), lines.join("\n"));
    assert.ok(!lines.some((l) => /Too many subrequests/.test(l)), "no exception: " + lines.join("\n"));
  } finally {
    t.cleanup();
  }
  // The dead-letter queue's send out of subrequests: they stay, ready, and go once it restarted
  const t2 = await deployed();
  try {
    await t2.callQueue("jobs-dlq", "send", [[{ body: "first", type: "text", delay: 0 }]]);
    await t2.req('/send?body={"mode":"throw","k":"d"}');
    for (let i = 0; i < 2; i++) {
      later(2100);
      await t2.fire();
    }
    const d = hostOf(t2, "jobs-dlq");
    const call = d.call;
    d.call = async () => {
      throw new Error(OUT_OF_CALLS);
    };
    later(2100);
    await t2.fire();
    d.call = call;
    assert.deepEqual(t2.rows().map((r) => r.attempts), [3], "failed 3 times; still here");
    assert.equal(t2.rows("jobs-dlq").length, 1);
    let lines = await t2.logs();
    assert.ok(lines.some((l) => /queue jobs: this object made its 1,000 subrequests .* while sending 1 message\(s\) to the dead-letter queue jobs-dlq/.test(l)), lines.join("\n"));
    assert.ok(!lines.some((l) => /didn't take them/.test(l)), "not the 5 minutes' wait of a refusal");
    await t2.c.hosts.settle();
    later(HOST_LIMITS.spentAlarmMs);
    await t2.fire();
    assert.equal(t2.rows().length, 0);
    assert.equal(t2.rows("jobs-dlq").length, 2, "sent once it restarted");
    lines = await t2.logs();
    assert.ok(lines.some((l) => /queue jobs: 1 message\(s\) failed 3 time\(s\) .*dead-letter queue jobs-dlq/.test(l)), lines.join("\n"));
  } finally {
    t2.cleanup();
  }
});

// ---------- Shards ----------

/** A request with Math.random at v (a producer's shard is
 *  floor(random * width)) */
const realRandom = Math.random;
const at = async <T>(v: number, fn: () => Promise<T>): Promise<T> => {
  Math.random = () => v;
  try {
    return await fn();
  } finally {
    Math.random = realRandom;
  }
};
/** The queue's width as shard 0 keeps it (1 before any change) */
const widthOf = (t: Awaited<ReturnType<typeof deployed>>, q = "jobs") => {
  const st = t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:${q}`);
  try {
    return Number(st!.sql.exec("SELECT width FROM qmeta").toArray()[0]?.width) || 1;
  } catch {
    return 1;
  }
};
/** Every shard's alarm until nothing is left (batch timeouts passed) */
const drain = async (t: Awaited<ReturnType<typeof deployed>>, shards: string[]) => {
  for (let i = 0; i < 20 && shards.some((s) => t.rows(s).length); i++) {
    later(2100);
    for (const s of shards) if (t.rows(s).length) await t.fire(s);
  }
};

await test("shards: behind for over a second while new messages come in, a shard says what it measured and the width goes at once to what that inflow needs (at most every 10 s, up to max_concurrency); producers learn it within 10 s and spread over the shards; drained for 3 minutes, it halves", async () => {
  const t0 = await deployed();
  try {
    // 100 at once: 30 delivered per alarm (10 rounds of 3), 70 left: behind
    await t0.req("/batch?n=100");
    await t0.fire();
    assert.equal(widthOf(t0), 1);
    // A backlog alone doesn't grow it (more objects only help new messages)
    later(1100);
    await t0.fire();
    assert.equal(widthOf(t0), 1, "no new messages: no growth");
    // 100 more in 5 s (20 a second) while it delivered 30 (6 a second), with
    // 110 to drain: straight to the most (8), not doubled
    later(QUEUE_LIMITS.reportGapMs);
    await t0.req("/batch?n=100");
    await t0.fire();
    assert.equal(widthOf(t0), 8);
    assert.ok((await t0.logs()).some((l) => /queue jobs: a backlog \(about 20 messages a second come in; one object delivers about 6\): new messages go to 8 objects \(was 1\)/.test(l)));
  } finally {
    t0.cleanup();
  }
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    // 300 a second come in, one object delivers 100: 4 objects (25% to spare)
    assert.equal(await t.callQueue("jobs", "grow", [true, { inflow: 300, rate: 100, backlog: 0 }]), 4);
    assert.ok((await t.logs()).some((l) => /queue jobs: a backlog \(about 300 messages a second come in; one object delivers about 100\): new messages go to 4 objects \(was 1\)/.test(l)));
    assert.equal(await t.callQueue("jobs", "grow", [true, { inflow: 900, rate: 100, backlog: 0 }]), 4, "within 10 s of the last change");
    later(QUEUE_LIMITS.growGapMs);
    // Per shard: 70 of 4 objects' 280 a second (350 with the headroom: 4 objects)
    assert.equal(await t.callQueue("jobs", "grow", [true, { inflow: 70, rate: 100, backlog: 0 }]), 4, "enough objects: no growth");
    assert.equal(await t.callQueue("jobs", "grow", [false, { inflow: 900, rate: 100, backlog: 0 }]), 4, "behind, but nothing new: no growth");
    assert.equal(await t.callQueue("jobs#1", "grow", [true]), null, "only shard 0 keeps the width");
    // Producers keep the width 10 s: then one send asks shard 0, the next ones spread
    assert.equal(t.rows("jobs#3").length, 0);
    later(QUEUE_LIMITS.widthCacheMs);
    await at(0.99, () => t.req("/batch?n=2"));
    await at(0.99, () => t.req("/batch?n=3"));
    await at(0.6, () => t.req("/batch?n=4"));
    await at(0.3, () => t.req("/batch?n=5"));
    assert.deepEqual([t.rows("jobs#3").length, t.rows("jobs#2").length, t.rows("jobs#1").length], [3, 4, 5], "the first send asked shard 0, then shards 3, 2 and 1");
    // Each shard delivers on its own; batch.queue is the queue's name
    await drain(t, ["jobs", "jobs#1", "jobs#2", "jobs#3"]);
    const seen = (await t.req("/seen")).json;
    assert.equal(seen.length, 15);
    assert.ok(seen.every((s: any) => s.q === "jobs"));
    // Shards are the app's objects, named jobs#<n>
    const objs = ([...t.c.sql.exec("SELECT name FROM app_object WHERE app = 'demo' AND cls = ? ORDER BY name", QUEUE_CLASS)] as any[]).map((o) => o.name);
    assert.deepEqual(objs, ["jobs", "jobs#1", "jobs#2", "jobs#3"]);
    // Nothing behind for shrinkAfterMs: halved, step by step
    later(QUEUE_LIMITS.shrinkAfterMs);
    assert.deepEqual(await t.callQueue("jobs", "send", [[{ body: "a", type: "text", delay: 0 }]]), { sent: 1, width: 2 });
    assert.deepEqual(await t.callQueue("jobs", "send", [[{ body: "b", type: "text", delay: 0 }]]), { sent: 1, width: 2 }, "at most one halving per 3 minutes");
    later(QUEUE_LIMITS.shrinkAfterMs);
    assert.equal((await t.callQueue("jobs", "send", [[{ body: "c", type: "text", delay: 0 }]]) as any).width, 1);
    assert.equal(widthOf(t), 1);
    assert.ok((await t.logs()).some((l) => /queue jobs: no backlog for 3 minutes: new messages go to 2 object\(s\) \(was 4\)/.test(l)));
  } finally {
    t.cleanup();
  }
  // max_concurrency caps the width
  const t2 = await deployed({ "wrangler.toml": TOML.replace("max_retries = 2\n", "max_retries = 2\nmax_concurrency = 2\n"), "index.js": WORKER });
  try {
    assert.equal(t2.out.error, undefined, t2.out.error);
    assert.match(t2.out.config.queues.join(" "), /jobs: .*spread over up to 2 \(jobs, jobs#1, jobs#2, \.\.\.\)/);
    await t2.req("/send?body={}");
    assert.equal(await t2.callQueue("jobs", "grow", [true, { inflow: 1000, rate: 100, backlog: 0 }]), 2, "max_concurrency 2");
    later(QUEUE_LIMITS.growGapMs);
    assert.equal(await t2.callQueue("jobs", "grow", [true]), 2, "max_concurrency 2");
  } finally {
    t2.cleanup();
  }
});

await test("shards: nothing is lost or delivered twice across a shrink; shards past the new width deliver what they hold (also what a producer sent before it learned the width)", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    await t.callQueue("jobs", "grow", [true]);
    later(QUEUE_LIMITS.growGapMs);
    assert.equal(await t.callQueue("jobs", "grow", [true]), 4);
    later(QUEUE_LIMITS.widthCacheMs);
    // 40 messages, one at a time, over the 4 shards
    const sent: number[] = [];
    for (let k = 0; k < 40; k++) {
      await at((k % 4) / 4 + 0.1, () => t.req(`/send?body={"k":${k}}`));
      sent.push(k);
    }
    assert.ok(["jobs#1", "jobs#2", "jobs#3"].every((s) => t.rows(s).length >= 9), JSON.stringify(["jobs", "jobs#1", "jobs#2", "jobs#3"].map((s) => t.rows(s).length)));
    // Some delivered; the producer asks shard 0 again just before the
    // shrink is due (3 minutes after the last grow): it knows width 4
    await t.fire("jobs#3");
    later(QUEUE_LIMITS.shrinkAfterMs - QUEUE_LIMITS.widthCacheMs - 2000);
    await t.req(`/send?body={"k":40}`);
    sent.push(40);
    later(2000);
    assert.equal((await t.callQueue("jobs", "send", [[{ body: JSON.stringify({ k: 41 }), type: "json", delay: 0 }]]) as any).width, 2, "no backlog for 3 minutes: 4 -> 2");
    sent.push(41);
    // That producer still has width 4 (for 10 s): its next one goes to shard 3
    await at(0.99, () => t.req(`/send?body={"k":42}`));
    sent.push(42);
    assert.ok(t.rows("jobs#3").length >= 1, "shard 3 is past the width, and still holds messages");
    await drain(t, ["jobs", "jobs#1", "jobs#2", "jobs#3"]);
    const ks = (await t.req("/seen")).json.filter((s: any) => s.body && typeof s.body.k === "number").map((s: any) => s.body.k);
    assert.deepEqual([...ks].sort((a: number, b: number) => a - b), sent, "each message once");
    assert.ok(["jobs", "jobs#1", "jobs#2", "jobs#3"].every((s) => t.rows(s).length === 0));
  } finally {
    t.cleanup();
  }
});

await test("shards: a shard's dead letters go to the dead-letter queue (through its shards); the log names the shard", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    assert.equal(await t.callQueue("jobs", "grow", [true]), 2);
    later(QUEUE_LIMITS.widthCacheMs);
    await t.req("/send?body={}");
    await at(0.99, () => t.req('/send?body={"mode":"throw","k":"x"}'));
    assert.equal(t.rows("jobs#1").length, 1);
    const enqueued = t.rows("jobs#1")[0].enqueued_at;
    for (let i = 0; i < 3; i++) {
      later(2100);
      await t.fire("jobs#1");
    }
    assert.equal(t.rows("jobs#1").length, 0);
    assert.deepEqual(t.rows("jobs-dlq").map((r) => [r.attempts, r.enqueued_at]), [[0, enqueued]]);
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs \(shard 1\): 1 message\(s\) failed 3 time\(s\) \(max_retries 2\) and went to the dead-letter queue jobs-dlq/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /queue jobs \(shard 1\): .*consumer failed on purpose/.test(l)), lines.join("\n"));
    later(10);
    await t.fire("jobs-dlq");
    const xs = (await t.req("/seen")).json.filter((s: any) => s.body.k === "x").map((s: any) => `${s.q}:${s.attempts}`);
    assert.deepEqual(xs.slice(0, 4), ["jobs:1", "jobs:2", "jobs:3", "jobs-dlq:1"], xs.join(" "));
  } finally {
    t.cleanup();
  }
});

await test("shards: deleting the app deletes every shard of its queues", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    await t.callQueue("jobs", "grow", [true]);
    later(QUEUE_LIMITS.widthCacheMs);
    await t.req("/send?body={}");
    await at(0.99, () => t.req("/send?body={}"));
    assert.equal(t.rows("jobs#1").length, 1);
    const shards = () => [...t.c.facets.storages.keys()].filter((k) => k.startsWith(`demo:preview:${QUEUE_CLASS}:jobs`));
    assert.deepEqual(shards().sort(), [`demo:preview:${QUEUE_CLASS}:jobs`, `demo:preview:${QUEUE_CLASS}:jobs#1`]);
    await deleteForGood(t.c, "demo");
    // The objects are wiped in the background
    for (let i = 0; i < 100 && shards().length; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(shards(), []);
    assert.equal(t.c.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = 'demo'").toArray()[0].n, 0);
  } finally {
    t.cleanup();
  }
});

await test("a handler that throws its own error while its waitUntil runs out of subrequests: both said (the error as an exception, the subrequests as the clear line), the object marked and restarted, the next batch not run in it, the batch a failed attempt", async () => {
  const t = await deployed();
  try {
    // Batch 1 (3): fails both ways; batch 2 (1 left, due): must wait for the restart
    await t.req("/modes?m=throwLaterSpent,ok,ok,ok");
    later(2100);
    t.c.facets.aborted.length = 0;
    await hostAlarm(t).deleteAlarm();
    await t.fire();
    const seen = (await t.req("/seen")).json;
    assert.equal(seen.length, 3, "only the first batch ran in the spent object");
    assert.deepEqual(t.rows().map((r) => r.attempts), [1, 1, 1, 0], "the batch a failed attempt; the last one untouched");
    const at = await t.alarmOf("jobs");
    assert.ok(at !== null && at <= Date.now() + HOST_LIMITS.spentAlarmMs, "the AppHost set the alarm");
    await t.c.hosts.settle();
    assert.deepEqual(t.c.facets.aborted, [`demo:preview:${QUEUE_CLASS}:jobs`], "marked spent, restarted once idle");
    const lines = await t.logs();
    assert.ok(lines.some((l) => /queue jobs: .*consumer failed on purpose/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /queue jobs: the queue handler ran out of subrequests in a fresh object/.test(l)), lines.join("\n"));
  } finally {
    t.cleanup();
  }
});

await test("shards: the backlog a shard reports is its ready messages, not the span of its seqs (a message delayed an hour, the gaps of deleted ones)", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}&delay=3600");
    await t.req("/batch?n=100");
    // An hour of messages sent and consumed since the delayed one: its seq far below
    const st = t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!;
    st.sql.exec("UPDATE msg SET seq = seq + 300000 WHERE seq > 1");
    await t.fire();
    later(1100);
    // 30 in, 30 delivered in 1.1 s (27 a second each), 70 ready: 2 objects
    // (the span, ~300,000, would have asked for 5)
    await t.req("/batch?n=30");
    await t.fire();
    assert.equal(widthOf(t), 2);
    assert.ok((await t.logs()).some((l) => /queue jobs: a backlog \(about 2\d messages a second come in; one object delivers about 2\d\): new messages go to 2 objects \(was 1\)/.test(l)));
  } finally {
    t.cleanup();
  }
});

await test("shards: at most 8 objects without max_concurrency; a shard that measured nothing (an older runtime's) doubles it; a backlog to drain asks for more; no growth while fewer than 50 of the company's 200 busy objects are free, and a jump keeps 50 free", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    const ws: number[] = [];
    for (let i = 0; i < 4; i++) {
      ws.push((await t.callQueue("jobs", "grow", [true])) as number);
      later(QUEUE_LIMITS.growGapMs);
    }
    assert.deepEqual(ws, [2, 4, 8, 8]);
  } finally {
    t.cleanup();
  }
  // 100 in, 100 out a second: 2 objects; 1,000 to drain within 20 s takes
  // half of one object's rate: 3
  for (const [backlog, width] of [[0, 2], [1000, 3]]) {
    const tb = await deployed();
    try {
      await tb.req("/send?body={}");
      assert.equal(await tb.callQueue("jobs", "grow", [true, { inflow: 100, rate: 100, backlog }]), width, `backlog ${backlog}`);
    } finally {
      tb.cleanup();
    }
  }
  const t3 = await deployed();
  try {
    t3.c.apps.busyObjectsMax = 53;
    await t3.req("/send?body={}");
    const w = (await t3.callQueue("jobs", "grow", [true, { inflow: 1000, rate: 100, backlog: 0 }])) as number;
    assert.ok(w > 1 && w < 4, `grew, keeping 50 of 53 free: ${w}`);
  } finally {
    t3.cleanup();
  }
  const t2 = await deployed();
  try {
    t2.c.apps.busyObjectsMax = 40;
    await t2.req("/send?body={}");
    assert.equal(await t2.callQueue("jobs", "grow", [true]), 1, "few busy objects free: no growth");
    assert.ok((await t2.logs()).some((l) => /queue jobs: a backlog, but only \d+ of the company's busy Durable Objects are free: it stays on 1 object\(s\) for now/.test(l)));
    // More free (the lease is renewed within seconds): it grows
    t2.c.apps.busyObjectsMax = 200;
    later(6000);
    assert.equal(await t2.callQueue("jobs", "grow", [true]), 2);
  } finally {
    t2.cleanup();
  }
});

await test("shards: a send is stored once: a shard that refuses before the insert (busy) sends the producer to shard 0; an error after the insert (the alarm) doesn't fail the send", async () => {
  const t = await deployed();
  try {
    await t.req("/send?body={}");
    assert.equal(await t.callQueue("jobs", "grow", [true]), 2);
    later(QUEUE_LIMITS.widthCacheMs);
    await t.req("/send?body={}");
    await at(0.99, () => t.req('/send?body={"k":1}'));
    assert.equal(t.rows("jobs#1").length, 1);
    // Busy: refused before anything was stored
    const h = hostOf(t, "jobs#1");
    h.inFlight = HOST_LIMITS.maxInFlight;
    const before = t.rows("jobs").length;
    assert.equal((await at(0.99, () => t.req('/send?body={"k":2}'))).json, "ok");
    h.inFlight = 0;
    assert.deepEqual([t.rows("jobs#1").length, t.rows("jobs").length], [1, before + 1], "on shard 0 instead");
    // Delivered, so the next send sets the alarm; that fails after the insert
    later(2100);
    await t.fire("jobs#1");
    assert.equal(t.rows("jobs#1").length, 0);
    const alarmOp = h.alarmOp;
    h.alarmOp = async () => {
      throw new Error("boom");
    };
    const zero = t.rows("jobs").length;
    assert.equal((await at(0.99, () => t.req('/send?body={"k":3}'))).json, "ok", "the send succeeded");
    h.alarmOp = alarmOp;
    assert.deepEqual([t.rows("jobs#1").length, t.rows("jobs").length], [1, zero], "stored once, on shard 1");
    assert.ok((await t.logs()).some((l) => /queue jobs \(shard 1\): the alarm couldn't be set after a send \(.*boom/.test(l)));
  } finally {
    t.cleanup();
  }
});

await test("shards: live doesn't go back to a runtime before shards (r19: rollback or promote) while a queue spreads over more objects (or did seconds ago) or any shard past the first holds messages (every one checked); once they're delivered it does", async () => {
  const t = await deployed();
  try {
    const apps = t.c.apps as any;
    // Live on r19, then a new version on the current runtime goes live
    assert.equal(apps.promote("demo", "acme").live, true);
    t.c.sql.exec("UPDATE app_version SET runtime = 'r19' WHERE env = 'production'");
    t.c.write("apps/demo/index.js", WORKER + "\n// v2\n");
    assert.equal(((await apps.deploy({ name: "demo" }, "acme")) as any).error, undefined);
    assert.equal(apps.promote("demo", "acme").live, true);
    assert.equal(await apps.shardsRefusal("demo", "rollback"), null, "no shards: nothing to check");
    // A live shard with a message
    const a = apps.app("demo");
    const spec = await apps.specFor(a, "production", apps.version(a.production_version), QUEUE_CLASS, "jobs#1");
    await hostStub(t.c.workerEnv, spec, QUEUE_CLASS, "jobs#1").call(spec, "send", [[{ body: "a", type: "text", delay: 0 }]]);
    const r = await apps.shardsRefusal("demo", "rollback");
    assert.match(r, /demo wasn't rolled back: that version runs on runtime r19, which delivers only each queue's first object, and these extra objects still hold messages: jobs#1 \(1\)/);
    // A preview on r19: promote is refused the same way
    t.c.sql.exec("UPDATE app_version SET runtime = 'r19' WHERE env = 'preview'");
    assert.match(await apps.shardsRefusal("demo", "promote"), /demo wasn't put live: .*jobs#1 \(1\)/);
    // Delivered: it goes on
    t.c.facets.storages.get(`demo:production:${QUEUE_CLASS}:jobs#1`)!.sql.exec("DELETE FROM msg");
    assert.equal(await apps.shardsRefusal("demo", "rollback"), null);
    // The queue still spreads (its width on the first object), or did seconds ago
    const spec0 = await apps.specFor(a, "production", apps.version(a.production_version), QUEUE_CLASS, "jobs");
    await hostStub(t.c.workerEnv, spec0, QUEUE_CLASS, "jobs").call(spec0, "send", [[{ body: "b", type: "text", delay: 0 }]]);
    const st0 = t.c.facets.storages.get(`demo:production:${QUEUE_CLASS}:jobs`)!;
    st0.sql.exec("CREATE TABLE IF NOT EXISTS qmeta (id INTEGER PRIMARY KEY CHECK (id = 1), width INTEGER NOT NULL, changed_at INTEGER NOT NULL)");
    st0.sql.exec("INSERT OR REPLACE INTO qmeta (id, width, changed_at) VALUES (1, 2, ?)", Date.now() - 60_000);
    assert.match(await apps.shardsRefusal("demo", "rollback"), /these queues still spread over more objects: jobs \(2 objects\)/);
    st0.sql.exec("UPDATE qmeta SET width = 1, changed_at = ?", Date.now() - 1000);
    assert.match(await apps.shardsRefusal("demo", "rollback"), /jobs \(back to 1 object seconds ago\)/, "a producer may still send to a shard for 10 s");
    st0.sql.exec("UPDATE qmeta SET changed_at = ?", Date.now() - QUEUE_LIMITS.widthCacheMs - 1);
    assert.equal(await apps.shardsRefusal("demo", "rollback"), null, "messages on the first object are fine");
    // Every shard is checked: 101 of them, the last (by name) holds one
    for (let i = 2; i <= 101; i++) t.c.sql.exec("INSERT INTO app_object (app, env, cls, name, incarnation, bytes, created_at) VALUES ('demo', 'production', ?, ?, ?, 0, ?)", QUEUE_CLASS, `jobs#${i}`, a.created_at, new Date().toISOString());
    const spec99 = await apps.specFor(a, "production", apps.version(a.production_version), QUEUE_CLASS, "jobs#99");
    await hostStub(t.c.workerEnv, spec99, QUEUE_CLASS, "jobs#99").call(spec99, "send", [[{ body: "c", type: "text", delay: 0 }]]);
    assert.match(await apps.shardsRefusal("demo", "rollback"), /hold messages: jobs#99 \(1\)/);
    t.c.facets.storages.get(`demo:production:${QUEUE_CLASS}:jobs#99`)!.sql.exec("DELETE FROM msg");
    assert.equal(await apps.shardsRefusal("demo", "rollback"), null);
    assert.equal(apps.rollback("demo", "acme").error, undefined);
    // Back to a version on r20 or later: never checked
    t.c.facets.storages.get(`demo:production:${QUEUE_CLASS}:jobs#1`)!.sql.exec("INSERT INTO msg (id, body, type, enqueued_at, visible_at, attempts) VALUES ('x', 'a', 'text', 0, 0, 0)");
    t.c.sql.exec("UPDATE app_version SET runtime = 'r20' WHERE env = 'preview'");
    assert.equal(await apps.shardsRefusal("demo", "promote"), null);
  } finally {
    t.cleanup();
  }
});

await test("shards: a queue stored before shards (its object, no width) keeps its messages and works as one object until it is behind", async () => {
  const t = await deployed();
  try {
    await t.req('/send?body={"old":0}');
    // Messages the old runtime stored: the same table, no qmeta
    const st = t.c.facets.storages.get(`demo:preview:${QUEUE_CLASS}:jobs`)!;
    for (let i = 1; i <= 4; i++) st.sql.exec("INSERT INTO msg (id, body, type, enqueued_at, visible_at, attempts) VALUES (?, ?, 'json', ?, ?, 0)", "old" + i, JSON.stringify({ old: i }), Date.now(), Date.now());
    assert.equal(st.sql.exec("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'qmeta'").toArray()[0].n, 0, "no width stored");
    assert.deepEqual(await t.callQueue("jobs", "send", [[{ body: JSON.stringify({ old: 5 }), type: "json", delay: 0 }]]), { sent: 1, width: 1 });
    await t.fire();
    later(2100);
    await t.fire();
    assert.deepEqual((await t.req("/seen")).json.map((s: any) => s.body.old).sort(), [0, 1, 2, 3, 4, 5]);
    assert.equal(t.rows().length, 0);
    assert.equal(widthOf(t), 1);
  } finally {
    t.cleanup();
  }
});

Date.now = realNow;
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
