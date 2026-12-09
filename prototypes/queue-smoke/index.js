import { DurableObject } from "cloudflare:workers";

// Retry and dead-letter smoke test (research/queues.md; run.sh drives it).
// /send?run=x sends one message per kind; the consumer of "smoke" records
// each delivery and: ok acks, once retries its first delivery, delay
// retries its first with delaySeconds 4, fail always retries, throw is left
// undecided and the handler throws. "smoke-dlq" records what arrives.
// /log?run=x lists every delivery.
const KINDS = ["ok", "once", "delay", "fail", "throw"];

export class Log extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS d (seq INTEGER PRIMARY KEY, at INTEGER, queue TEXT, id TEXT, kind TEXT, attempts INTEGER, ts INTEGER)");
  }
  add(rows) {
    for (const r of rows) this.ctx.storage.sql.exec("INSERT INTO d (at, queue, id, kind, attempts, ts) VALUES (?, ?, ?, ?, ?, ?)", r.at, r.queue, r.id, r.kind, r.attempts, r.ts);
    return true;
  }
  list() {
    return this.ctx.storage.sql.exec("SELECT at, queue, id, kind, attempts, ts FROM d ORDER BY seq").toArray();
  }
}

const log = (env, run) => env.LOG.get(env.LOG.idFromName("run-" + run));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const run = (url.searchParams.get("run") || "r").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
    if (url.pathname === "/send") {
      await env.JOBS.sendBatch(KINDS.map((kind) => ({ body: { run, kind, sentAt: new Date() } })));
      return Response.json({ sent: KINDS.length });
    }
    if (url.pathname === "/log") return Response.json(await log(env, run).list());
    return new Response("queue-smoke: /send?run=x, /log?run=x\n");
  },
  async queue(batch, env) {
    const at = Date.now();
    const runs = new Map();
    let fail = false;
    for (const m of batch.messages) {
      const { run, kind, sentAt } = m.body;
      if (!(sentAt instanceof Date)) throw new Error("v8 body: sentAt came back as " + typeof sentAt);
      const row = { at, queue: batch.queue, id: m.id, kind, attempts: m.attempts, ts: m.timestamp.getTime() };
      (runs.get(run) || runs.set(run, []).get(run)).push(row);
      if (batch.queue !== "smoke") continue;
      if (kind === "ok") m.ack();
      else if (kind === "once") m.attempts === 1 ? m.retry() : m.ack();
      else if (kind === "delay") m.attempts === 1 ? m.retry({ delaySeconds: 4 }) : m.ack();
      else if (kind === "fail") m.retry();
      else if (kind === "throw") fail = true;
    }
    for (const [run, rows] of runs) await log(env, run).add(rows);
    if (fail) throw new Error("smoke: a throw message");
  }
};
