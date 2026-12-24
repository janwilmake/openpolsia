// Not a check: the queue shard curve of prototypes/queue-bench (research/
// queues.md "Shards"), simulated in Node on a runtime's real queue code
// (QUEUE_STORE_JS and QUEUE_CLIENT_JS, the fake Worker Loader and AppHosts
// of scripts/app-fakes.ts), so two runtimes compare on the same load
// (OP_RUNTIME: a kept one) without a deploy. Time is virtual (Date.now); each shard delivers one
// batch at a time and is busy for a batch's cost (OVERHEAD_MS + PER_MSG_MS
// a message + HANDLER_MS, calibrated on production: one object ~250/s at
// batch 10, ~2,000/s at batch 100, ~110/s with a 50 ms handler), sends
// arrive every 50 ms. Prints the bench's table: delivered a second over the
// last 10 s and the width, then p50 / p95 / p99 (enqueue to the handler's
// start) and the drain. OP_EVERY: seconds between lines (10).
//
//   node scripts/check.mjs queue-sim                    (q10, 2,000/s, 60 s, current runtime)
//   OP_RUNTIME=r44 OP_Q=q10s OP_RATE=500 OP_SECS=120 node scripts/check.mjs queue-sim
import { fakeCompany } from "./app-fakes";
import { QUEUE_CLASS } from "../src/capabilities/hosting/app-runtime";
import { RUNTIMES } from "../src/capabilities/hosting/runtimes/index";

const env = process.env;
const RUNTIME = env.OP_RUNTIME || RUNTIMES.current;
const Q = env.OP_Q || "q10";
const RATE = Number(env.OP_RATE || 2000);
const SECS = Number(env.OP_SECS || 60);
const EVERY = Number(env.OP_EVERY || 10);
const QS: Record<string, { size: number; timeout: number; handlerMs: number }> = {
  q10: { size: 10, timeout: 5, handlerMs: 0 },
  q10s: { size: 10, timeout: 5, handlerMs: 50 },
  q100: { size: 100, timeout: 1, handlerMs: 0 },
  q100s: { size: 100, timeout: 1, handlerMs: 50 }
};
const OVERHEAD_MS = 36.7;
const PER_MSG_MS = 0.133;
const STEP_MS = 10;
const SEND_EVERY_MS = 50;
const spec = QS[Q];
if (!spec) throw new Error(`OP_Q: one of ${Object.keys(QS).join(", ")}`);
if (!RUNTIMES.builds[RUNTIME]) throw new Error(`OP_RUNTIME: no runtime ${RUNTIME}`);

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const T = () => Date.now();

// The handler reports each batch here (the sandbox runs in this process)
const lat: number[] = [];
const perSec = new Map<number, number>();
let inAlarm = 0;
let alarmStart = 0;
(globalThis as any).__qsim = (sent: number[]) => {
  const at = alarmStart + inAlarm * (OVERHEAD_MS + PER_MSG_MS * sent.length + spec.handlerMs);
  inAlarm++;
  for (const s of sent) lat.push(at - s);
  const sec = Math.floor(at / 1000);
  perSec.set(sec, (perSec.get(sec) || 0) + sent.length);
};

const TOML = `main = "index.js"
[[queues.producers]]
binding = "Q"
queue = "${Q}"
[[queues.consumers]]
queue = "${Q}"
max_batch_size = ${spec.size}
max_batch_timeout = ${spec.timeout}
`;
const WORKER = `export default {
  async fetch(request, env) {
    const n = Number(new URL(request.url).searchParams.get("n"));
    const t = Date.now();
    for (let i = 0; i < n; i += 100) await env.Q.sendBatch(Array.from({ length: Math.min(100, n - i) }, () => ({ body: { t } })));
    return new Response("ok");
  },
  async queue(batch) {
    globalThis.__qsim(batch.messages.map((m) => m.body.t));
  }
};
`;

const c = fakeCompany({ runtimes: { ...RUNTIMES, current: RUNTIME } });
c.write("apps/bench/wrangler.toml", TOML);
c.write("apps/bench/index.js", WORKER);
const out = (await c.apps.deploy({ name: "bench" }, "acme")) as any;
if (out.error) throw new Error(out.error);
const send = async (n: number) => {
  const r = await c.apps.serve("bench", "preview", new Request(`https://bench--acme.openpolsia.app/send?n=${n}`));
  await r.response.text();
};
const id = (shard: number) => `c1:bench:preview:${QUEUE_CLASS}:${shard ? `${Q}#${shard}` : Q}`;
const width = () => {
  const st = c.facets.storages.get(`bench:preview:${QUEUE_CLASS}:${Q}`);
  try {
    return Number(st!.sql.exec("SELECT width FROM qmeta").toArray()[0]?.width) || 1;
  } catch {
    return 1;
  }
};
const left = () => {
  let n = 0;
  for (let s = 0; s < 32; s++) {
    const st = c.facets.storages.get(`bench:preview:${QUEUE_CLASS}:${s ? `${Q}#${s}` : Q}`);
    try {
      if (st) n += Number(st.sql.exec("SELECT COUNT(*) AS n FROM msg").toArray()[0].n) || 0;
    } catch {}
  }
  return n;
};
const busyUntil = new Map<number, number>();
let sent = 0;
let owed = 0;
const start = T();
let lastSend = start - SEND_EVERY_MS;
let nextReport = start + EVERY * 1000;
let drained: number | null = null;
console.log(`runtime ${RUNTIME}, queue ${Q} (batch ${spec.size} / ${spec.timeout} s, handler ${spec.handlerMs} ms), ${RATE}/s for ${SECS} s`);
console.log("  t(s)  delivered/s  width  backlog");
for (;;) {
  const now = T();
  const t = now - start;
  if (t < SECS * 1000 && now - lastSend >= SEND_EVERY_MS) {
    owed += (RATE * (now - lastSend)) / 1000;
    lastSend = now;
    const n = Math.floor(owed);
    if (n > 0) {
      owed -= n;
      await send(n);
      sent += n;
    }
  }
  for (let s = 0; s < 32; s++) {
    const st = c.hosts.storages.get(id(s));
    if (!st || (busyUntil.get(s) || 0) > now) continue;
    const at = await st.getAlarm();
    if (at === null || at === undefined || at > now) continue;
    await st.deleteAlarm();
    inAlarm = 0;
    alarmStart = now;
    await c.hosts.hosts.get(id(s)).alarm({ retryCount: 0, isRetry: false });
    busyUntil.set(s, now + Math.max(1, inAlarm * (OVERHEAD_MS + PER_MSG_MS * spec.size + spec.handlerMs)));
  }
  if (now >= nextReport) {
    nextReport += EVERY * 1000;
    const sec = Math.floor(now / 1000);
    let d = 0;
    for (let k = sec - EVERY; k < sec; k++) d += perSec.get(k) || 0;
    const b = left();
    console.log(`${String(Math.round(t / 1000)).padStart(6)}  ${String(Math.round(d / EVERY)).padStart(11)}  ${String(width()).padStart(5)}  ${String(b).padStart(7)}`);
    if (t >= SECS * 1000 && b === 0 && lat.length >= sent) {
      drained = t / 1000 - SECS;
      break;
    }
    if (t > (SECS + 600) * 1000) break;
  }
  skew += STEP_MS;
}
await c.hosts.settle();
const sorted = lat.slice().sort((a, b) => a - b);
const pct = (p: number) => (sorted.length ? (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] / 1000).toFixed(1) + " s" : "-");
console.log(JSON.stringify({ runtime: RUNTIME, queue: Q, rate: RATE, secs: SECS, sent, delivered: lat.length, p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), drainedAfterSends: drained === null ? "not drained" : `${drained} s` }));
c.cleanup();
process.exit(0);
