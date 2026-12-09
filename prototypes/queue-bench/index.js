import { DurableObject } from "cloudflare:workers";

// Queue load test (research/queues.md; run.sh deploys it and drives it).
// /send?q=q10&n=10000&run=r1&p=20 sends n messages (sendBatch of 100, p at
// once) from inside one request; the consumer records the messages per
// second and their end-to-end latency (the enqueue time in the body to the
// handler's start) in the Stats object "run-<run>". /stats?run=r1 sums it
// up, /curve?run=r1 gives [second, delivered] pairs. Queues: q10 (batch
// 10, 5 s) and q100 (batch 100, 1 s); the handler of q10s and q100s waits
// 50 ms, the others' does nothing but record.
const QS = { q10: "Q10", q10s: "Q10S", q100: "Q100", q100s: "Q100S" };
const B = Math.log(1.1);
const bucket = (ms) => (ms < 1 ? 0 : 1 + Math.floor(Math.log(ms) / B));
const upper = (b) => (b === 0 ? 1 : Math.round(Math.exp(b * B)));

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS sec (s INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS lat (b INTEGER PRIMARY KEY, n INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS sends (id INTEGER PRIMARY KEY, started INTEGER, ended INTEGER, n INTEGER, errors INTEGER, err TEXT)");
    sql.exec("CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY, at INTEGER, n INTEGER, queue TEXT)");
  }
  record(at, n, hist, queue) {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT INTO sec (s, n) VALUES (?, ?) ON CONFLICT(s) DO UPDATE SET n = n + excluded.n", Math.floor(at / 1000), n);
    for (const [b, c] of Object.entries(hist)) sql.exec("INSERT INTO lat (b, n) VALUES (?, ?) ON CONFLICT(b) DO UPDATE SET n = n + excluded.n", Number(b), c);
    sql.exec("INSERT INTO batches (at, n, queue) VALUES (?, ?, ?)", at, n, queue || "");
    return true;
  }
  sent(started, ended, n, errors, err) {
    this.ctx.storage.sql.exec("INSERT INTO sends (started, ended, n, errors, err) VALUES (?, ?, ?, ?, ?)", started, ended, n, errors, err || null);
    return true;
  }
  curve() {
    return this.ctx.storage.sql.exec("SELECT s, n FROM sec ORDER BY s").toArray().map((r) => [Number(r.s), Number(r.n)]);
  }
  read() {
    const sql = this.ctx.storage.sql;
    const secs = sql.exec("SELECT s, n FROM sec ORDER BY s").toArray();
    const lats = sql.exec("SELECT b, n FROM lat ORDER BY b").toArray();
    const sends = sql.exec("SELECT started, ended, n, errors, err FROM sends ORDER BY id").toArray();
    const bt = sql.exec("SELECT COUNT(*) AS batches, MIN(at) AS first, MAX(at) AS last FROM batches").toArray()[0];
    const total = lats.reduce((a, r) => a + Number(r.n), 0);
    const pct = (p) => {
      let acc = 0;
      for (const r of lats) {
        acc += Number(r.n);
        if (acc >= total * p) return upper(Number(r.b));
      }
      return null;
    };
    const sentN = sends.reduce((a, r) => a + Number(r.n), 0);
    const s0 = sends.length ? Math.min(...sends.map((r) => Number(r.started))) : null;
    const s1 = sends.length ? Math.max(...sends.map((r) => Number(r.ended))) : null;
    const dSpan = bt.first ? (Number(bt.last) - Number(bt.first)) / 1000 : 0;
    return {
      sent: sentN,
      sendErrors: sends.reduce((a, r) => a + Number(r.errors), 0),
      sendErr: sends.map((r) => r.err).filter(Boolean).slice(0, 3),
      sendSeconds: s0 ? (s1 - s0) / 1000 : null,
      sendRate: s0 && s1 > s0 ? Math.round(sentN / ((s1 - s0) / 1000)) : null,
      delivered: total,
      batches: Number(bt.batches),
      deliverSeconds: dSpan,
      deliverRate: dSpan ? Math.round(total / dSpan) : null,
      drainSeconds: s0 && bt.last ? (Number(bt.last) - s0) / 1000 : null,
      peakPerSec: secs.reduce((a, r) => Math.max(a, Number(r.n)), 0),
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: lats.length ? upper(Number(lats[lats.length - 1].b)) : null
    };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.searchParams;
    const run = (p.get("run") || "r").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    const stats = env.STATS.get(env.STATS.idFromName("run-" + run));
    if (url.pathname === "/send") {
      const q = env[QS[p.get("q")]];
      if (!q) return Response.json({ error: "q is one of " + Object.keys(QS).join(", ") }, { status: 400 });
      const n = Math.min(Number(p.get("n")) || 100, 50000);
      const par = Math.min(Math.max(Number(p.get("p")) || 10, 1), 50);
      const started = Date.now();
      let next = 0;
      let errors = 0;
      let err = null;
      let sent = 0;
      const worker = async () => {
        while (next < n) {
          const from = next;
          const k = Math.min(100, n - from);
          next += k;
          const t = Date.now();
          try {
            await q.sendBatch(Array.from({ length: k }, (_, i) => ({ body: { r: run, t, i: from + i }, contentType: "json" })));
            sent += k;
          } catch (e) {
            errors += k;
            err = err || String((e && e.message) || e).slice(0, 300);
          }
        }
      };
      await Promise.all(Array.from({ length: par }, worker));
      const ended = Date.now();
      await stats.sent(started, ended, sent, errors, err);
      return Response.json({ sent, errors, err, ms: ended - started });
    }
    if (url.pathname === "/stats") return Response.json(await stats.read());
    if (url.pathname === "/curve") return Response.json(await stats.curve());
    return new Response("queue-bench: /send?q=q10&n=1000&run=x&p=10, /stats?run=x, /curve?run=x\n");
  },
  async queue(batch, env) {
    const at = Date.now();
    // Per run: a batch can hold the warm-up message next to a run's
    const runs = {};
    for (const m of batch.messages) {
      const b = m.body || {};
      const r = (runs[b.r || "r"] ||= { n: 0, hist: {} });
      const k = bucket(Math.max(0, at - Number(b.t || at)));
      r.hist[k] = (r.hist[k] || 0) + 1;
      r.n++;
    }
    if (batch.queue.endsWith("s")) await new Promise((r) => setTimeout(r, 50));
    for (const [run, r] of Object.entries(runs)) await env.STATS.get(env.STATS.idFromName("run-" + run)).record(at, r.n, r.hist, batch.queue);
  }
};
