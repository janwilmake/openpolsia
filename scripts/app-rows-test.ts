// Rows a visit writes in the company's Durable Object ($1 per million, paid
// by the platform): the reports visits bring (app-edge.ts's and
// app-tail.ts's) through the real CompanyApps and AnalyticsBuffer on Node's
// SQLite with a clock of its own, every statement recorded, then the same
// statements in workerd (Miniflare, headless), which says what each wrote
// (rowsWritten, what Cloudflare bills; indexes count).
// Run: node scripts/check.mjs app-rows (ROWS=1 prints them per statement)
import assert from "node:assert/strict";
import { mock } from "node:test";
import { Miniflare } from "miniflare";
import { fakeCompany } from "./app-fakes";
import { AnalyticsBuffer, ensureAnalytics } from "../src/capabilities/analytics/analytics";
import { analyticsSummary } from "../src/capabilities/analytics/analytics-summary";
import { readAppLogs } from "../src/capabilities/hosting/app-logs";
import { WINDOW_MS, WritePace } from "../src/platform/write-pace";
import { reportId } from "../src/platform/usage";

const realSetImmediate = setImmediate;
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => realSetImmediate(r));
};
type Rec = { q: string; b: unknown[]; on: boolean };

/** Visits spread evenly over the time, each with its own two reports (the
 *  worst case: every visit on another isolate). The mix is a real busy
 *  site's: a quarter new visitors, a third bots, every page another. */
async function traffic(visits: number, seconds: number, before = 1100) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-12T10:00:00Z") });
  const rec: Rec[] = [];
  let on = false;
  const an = new AnalyticsBuffer();
  const pace = new WritePace();
  let anTimer: any = null;
  const flushAn = () => {
    clearTimeout(anTimer);
    anTimer = null;
    an.flush(c.sql as any);
  };
  const c = fakeCompany({
    onHits: (hits) => {
      // As company-do.ts hitsSoon
      for (const h of hits) an.add(h);
      if (!pace.wait()) flushAn();
      else anTimer ??= setTimeout(flushAn, WINDOW_MS);
    }
  });
  const schema = (c.db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all() as any[]).map((r) => r.sql as string);
  const exec = c.sql.exec.bind(c.sql);
  (c.sql as any).exec = (q: string, ...b: unknown[]) => (rec.push({ q, b, on }), exec(q, ...b));
  ensureAnalytics(c.sql as any);
  c.write("apps/site/index.js", "export default { async fetch() { return new Response('x'); } };");
  const out = (await c.apps.deploy({ name: "site", goLive: true }, "acme")) as any;
  assert.equal(out.error, undefined);
  const bots = ["applebot", "meta-externalagent", "reflectionbot", "curl", "semrushbot", "bytespider", "bingbot"];
  const places = ["SG", "US", "NL", "CN", "HK", "DE", "GB", "FR"];
  const visit = async (i: number) => {
    const at = Date.now();
    const human = i % 3 !== 0;
    const path = `/p/${i}`;
    const hit = human
      ? { app: "site", env: "production", path, status: 200, agent: "human", at, view: i % 3 === 1, visitor: String(i).padStart(16, "0").padEnd(32, "f"), country: places[i % 8] }
      : { app: "site", env: "production", path, status: 200, agent: i % 2 ? "ai" : "bot", name: bots[i % 7], at };
    await c.apps.edgeReport({
      requests: 1,
      logs: [{ app: "site", env: "production", lines: [{ at, level: "request", text: `GET ${path} 200 12ms`, status: 200 }] }],
      errors: [],
      hits: [hit],
      usage: [{ app: "site", env: "production", m: { requests: 1, cpu_ms: 1 } }],
      retryId: reportId()
    } as any);
    await c.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: "site", env: "production", m: { requests: 1, cpu_ms: 4 } }], retryId: reportId() } as any);
  };
  const run = async (n: number, ms: number, from: number) => {
    for (let i = 0; i < n; i++) {
      await visit(from + i);
      // The clock in steps of at most a second, so timers fire on time
      for (let left = ms / n; left > 0; left -= 1000) {
        mock.timers.tick(Math.min(left, 1000));
        await settle();
      }
    }
  };
  // A log that is full and keys that are there: a site in the middle of its day
  await run(before, before * 300, 0);
  on = true;
  await run(visits, seconds * 1000, before);
  c.apps.writeHeld();
  flushAn();
  await settle();
  // The numbers read back (its SQL must run in workerd too)
  on = false;
  const seen = analyticsSummary(c.sql as any, "site", "production", 7);
  mock.timers.reset();
  return { c, rec, schema, seen };
}

const DO = `import { DurableObject } from "cloudflare:workers";
export class C extends DurableObject {
  async fetch(request) {
    const { schema, rec } = await request.json();
    const sql = this.ctx.storage.sql, out = {};
    for (const s of schema) sql.exec(s);
    for (const r of rec) {
      const cur = sql.exec(r.q, ...r.b);
      cur.toArray();
      if (!r.on || !cur.rowsWritten) continue;
      const k = r.q.replace(/\\s+/g, " ").slice(0, 60);
      (out[k] ??= { n: 0, rows: 0 }).n++;
      out[k].rows += cur.rowsWritten;
    }
    return Response.json(out);
  }
}
export default { fetch: (request, env) => env.C.get(env.C.newUniqueId()).fetch(request) };`;

const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "w",
        compatibilityDate: "2025-04-01",
        manifest: { mainModule: "main.js", modules: { "main.js": { type: "esm", contents: DO } } },
        env: { C: { type: "durable-object", worker: "w", exportName: "C" } },
        exports: { C: { type: "durable-object", storage: "sqlite" } }
      }
    }
  ]
} as any);
async function rowsOf(t: Awaited<ReturnType<typeof traffic>>) {
  const res = await mf.dispatchFetch("http://x/", { method: "POST", body: JSON.stringify({ schema: t.schema, rec: t.rec }) });
  const by = (await res.json()) as Record<string, { n: number; rows: number }>;
  return { by, total: Object.values(by).reduce((n, x) => n + x.rows, 0) };
}

let failed = 0;
// [visits, over seconds, rows a visit at most]: 12.9 in production before
for (const [name, n, secs, most] of [["3 a second", 1000, 333, 0.5], ["1 a second", 600, 600, 0.5], ["1 a minute", 60, 3600, 13], ["10 a day", 10, 86_000, 14]] as const) {
  const before = n === 10 ? 10 : 1100;
  const t = await traffic(n, secs, before);
  const r = await rowsOf(t);
  const all = n + before;
  const day = t.c.db.prepare("SELECT SUM(views) AS views, SUM(visitors) AS visitors, SUM(bots) AS bots, SUM(ai) AS ai FROM an_day").get() as any;
  const usage = Object.fromEntries((t.c.db.prepare("SELECT metric, SUM(amount) AS n FROM usage_month GROUP BY metric").all() as any[]).map((x) => [x.metric, x.n]));
  const requests = (t.c.db.prepare("SELECT SUM(n) AS n FROM mail_quota WHERE kind = 'app_request'").get() as any).n;
  const of = (k: number) => Array.from({ length: all }, (_, i) => i).filter((i) => i % 3 === k);
  try {
    assert.ok(r.total / n <= most, `${r.total / n} rows per visit, at most ${most}`);
    // Every visit is counted, whatever waited
    assert.deepEqual({ ...day }, { views: of(1).length, visitors: of(1).length, bots: of(0).filter((i) => i % 2 === 0).length, ai: of(0).filter((i) => i % 2 === 1).length });
    assert.equal(requests, all);
    assert.equal(t.seen.totals.views, day.views);
    assert.equal(usage.requests, 2 * all);
    assert.equal(usage.cpu_ms, 5 * all);
    const lines = readAppLogs(t.c.sql as any, { app: "site", env: "production", limit: 200 });
    assert.equal(lines.length, Math.min(all, 200));
    assert.ok(lines[0].text.startsWith(`GET /p/${all - 1} `), lines[0].text);
    assert.ok(lines.at(-1)!.text.startsWith(`GET /p/${Math.max(0, all - 200)} `), lines.at(-1)!.text);
    console.log(`ok   ${name}: ${Math.round((r.total / n) * 1000).toLocaleString("en-US")} rows per 1,000 visits; every visit, visitor, log line and amount is there`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n  ` + String((e as Error)?.stack || e).split("\n").slice(0, 14).join("\n  "));
  }
  if (process.env.ROWS) for (const [q, x] of Object.entries(r.by).sort((a, b) => b[1].rows - a[1].rows)) console.log(`  ${(x.rows / n).toFixed(3).padStart(7)}  ${q}`);
  t.c.cleanup();
}
await mf.dispose();
console.log(`${4 - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
