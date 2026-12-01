// What a company's apps cost OpenPolsia on Cloudflare, per calendar month
// (UTC), and the monthly budget that stops them.
//
// Where each number comes from:
// - requests, cpu_ms: visits the edge served (app-edge.ts, in its batches)
//   and the ones the company DO served itself (apps.ts serve), and stateless
//   crons. The CPU of app code is Cloudflare's own measure: every stateless
//   sandbox has a tail (AppTail, app-tail.ts) that gets each invocation's
//   trace with its real cpuTime (waiting costs none) and charges it within
//   seconds; checked on Cloudflare, prototypes/tail-check/RESULTS.md.
//   OpenPolsia's own part of a visit counts EDGE_CPU_MS. Only where there is
//   no tail (tests) a run is timed to the end of its body and charged at
//   most CPU_CHARGE_MAX_MS. Durable Objects aren't billed for CPU.
// - do_requests, do_ms: every call into an app's AppHost (app-host.ts):
//   requests, RPC, alarms; and the time an object is busy with at least one
//   of them (Cloudflare bills Durable Object duration "while active",
//   shared by the requests in it at once). WebSocket messages
//   (ws_messages, billed 20:1 as requests) and the time their handlers run
//   are counted in the object (the wrapper, app-runtime.ts). Hibernated
//   sockets cost nothing while idle; while a socket accepted without
//   hibernation (ws.accept()) is open, the object counts as busy.
// - rows_read, rows_written: the cursors of the object's SQL (rowsRead,
//   rowsWritten) and the key-value API's writes, summed in the wrapper and
//   sent with each answer.
// - storage_byte_ms, r2_byte_ms: the size of the company's objects (their
//   size reports) and of its files in R2 (file_object in D1), integrated
//   over time: GB-month pro rata.
// - fetches, r2_class_a, r2_class_b: counted where they happen, outside
//   the company DO (the fetch gateway, env.FILES), and sent to the company
//   DO in batches within seconds (UsageBuffer).
//
// Kept in the company DO (usage_month: month, app, metric), which also
// decides the budget, and mirrored to D1 (company_usage) for reporting.
// Cloudflare's account-level free allowances are OpenPolsia's: nothing is
// subtracted per company.
//
// Trust: rows read and written, WebSocket messages and their time, and
// database sizes are counted inside the app's own sandbox (the wrapper),
// so app code that patches the runtime could report less. They are
// trusted, like the wrapper's write guard (a cost guard, not a security
// wall). An AppHost can't measure its object's database itself (its own
// databaseSize leaves out its facet's: checked on Cloudflare,
// prototypes/facet-check/RESULTS.md); what OpenPolsia measures outside the
// sandbox (visits, CPU, object requests and busy time, fetches, file
// operations and sizes) can't be faked by an app. Reconciliation with
// Cloudflare's own numbers (GraphQL) is the cross-check (a follow-up).

import type { Tier } from "./app-serve";

/** Every metric, with what it means for the founder (dashboard, AI). */
export const USAGE_METRICS = {
  requests: "Visits to your apps",
  cpu_ms: "Computing time (CPU, ms)",
  do_requests: "Requests to app databases",
  ws_messages: "Live connection (WebSocket) messages",
  do_ms: "Time app databases were busy (ms)",
  rows_read: "Database rows read",
  rows_written: "Database rows written",
  storage_byte_ms: "Database storage",
  fetches: "Requests your apps sent out",
  r2_byte_ms: "File storage",
  r2_class_a: "File writes and listings",
  r2_class_b: "File reads"
} as const;
export type UsageMetric = keyof typeof USAGE_METRICS;
export const METRIC_NAMES = Object.keys(USAGE_METRICS) as UsageMetric[];
export type UsageAmounts = Partial<Record<UsageMetric, number>>;

const GB = 1e9;
/** A month for storage pro rata: 30 days. */
export const MONTH_MS = 30 * 86400_000;
/** Durable Objects are billed at 128 MB each. */
const DO_GB = 0.125;

/** CPU counted for a request that runs no app code at the edge (a file, a
 *  request passed on to an AppHost), and for an outgoing fetch through the
 *  gateway. An estimate: Workers can't read their own CPU time. */
export const EDGE_CPU_MS = 1;
export const FETCH_CPU_MS = 1;
/** Without a tail (AppTail) only: a run of app code is charged its wall
 *  time as CPU (to the end of its response body), at most this much per
 *  request (wall time is mostly waiting, which costs no CPU). With the
 *  tail, its real CPU is charged instead. */
export const CPU_CHARGE_MAX_MS = 50;

/**
 * Cloudflare's list prices (USD), per unit of each metric. Sources:
 * - Workers (requests $0.30/M, CPU $0.02/M ms): https://developers.cloudflare.com/workers/platform/pricing/
 * - Durable Objects (requests $0.15/M, WebSocket messages 20:1, duration
 *   $12.50/M GB-s at 128 MB, SQLite rows read $0.001/M, written $1.00/M,
 *   stored $0.20/GB-month): https://developers.cloudflare.com/durable-objects/platform/pricing/
 * - R2 (storage $0.015/GB-month, Class A $4.50/M, Class B $0.36/M):
 *   https://developers.cloudflare.com/r2/pricing/
 * Workers AI isn't metered yet.
 */
export const USAGE_PRICES: Record<UsageMetric, number> = {
  requests: 0.3 / 1e6,
  cpu_ms: 0.02 / 1e6,
  do_requests: 0.15 / 1e6,
  ws_messages: 0.15 / 1e6 / 20,
  do_ms: ((12.5 / 1e6) * DO_GB) / 1000,
  rows_read: 0.001 / 1e6,
  rows_written: 1.0 / 1e6,
  storage_byte_ms: 0.2 / GB / MONTH_MS,
  // No fee per subrequest: the gateway's CPU
  fetches: FETCH_CPU_MS * (0.02 / 1e6),
  r2_byte_ms: 0.015 / GB / MONTH_MS,
  r2_class_a: 4.5 / 1e6,
  r2_class_b: 0.36 / 1e6
};

/** The monthly budget (USD): the default per plan, and when the owner
 *  hears about it. Until OpenPolsia's numbers are checked against
 *  Cloudflare's (reconciliation), an owner can only lower it (to `min`);
 *  `later` is the most an owner may set once that exists. */
export const USAGE_CAPS = { free: 1, paid: 20, min: 1, later: 500, warnAt: 0.8 } as const;

/** The calendar month (UTC) of a time: "2026-12". */
export function monthOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}
/** When a month starts and the next one does (ms, UTC). */
export function monthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}
export function nextMonthStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** USD per metric for these amounts, and the total. */
export function usageCost(m: UsageAmounts): { total: number; byMetric: Record<string, number> } {
  const byMetric: Record<string, number> = {};
  let total = 0;
  for (const k of METRIC_NAMES) {
    const usd = (Number(m[k]) || 0) * USAGE_PRICES[k];
    if (usd > 0) {
      byMetric[k] = usd;
      total += usd;
    }
  }
  return { total, byMetric };
}

/** Amounts as sent by the edge, an AppHost or a sandbox: known metrics,
 *  finite, not negative, capped (a bad report can't add much). */
export function cleanAmounts(raw: unknown, allowed: UsageMetric[] = METRIC_NAMES): UsageAmounts {
  const out: UsageAmounts = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of allowed) {
    const v = Number((raw as Record<string, unknown>)[k]);
    if (Number.isFinite(v) && v > 0) out[k] = Math.min(v, 1e12);
  }
  return out;
}

export function usd(n: number): string {
  return n >= 100 ? `$${n.toFixed(0)}` : n >= 0.01 || n === 0 ? `$${n.toFixed(2)}` : "less than $0.01";
}

export interface UsageStatus {
  month: string;
  /** USD this month so far */
  cost: number;
  /** The budget (USD) and whether the owner set it */
  cap: number;
  capSet: boolean;
  capMax: number;
  ratio: number;
  warn: boolean;
  reached: boolean;
  /** When the month (and the budget) starts again, ISO */
  resetsAt: string;
  metrics: { metric: UsageMetric; label: string; amount: number; usd: number }[];
  apps: { app: string; usd: number }[];
  /** The metric that costs most, in words */
  topDriver: string | null;
}

export const USAGE_TABLES_SQL = `CREATE TABLE IF NOT EXISTS usage_month (month TEXT NOT NULL, app TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL DEFAULT 0, PRIMARY KEY (month, app, metric));
CREATE TABLE IF NOT EXISTS usage_report (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage_storage (kind TEXT NOT NULL, app TEXT NOT NULL, bytes REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, app));
CREATE TABLE IF NOT EXISTS usage_setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_alert (month TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (month, kind));`;

/** Report ids are remembered this long (a retried report is counted once). */
const REPORT_KEEP_MS = 86400_000;

/** One company's usage in its DO's SQLite. */
export class CompanyUsage {
  private ready = false;
  constructor(private sql: any) {}

  ensure() {
    if (this.ready) return;
    this.sql.exec(USAGE_TABLES_SQL);
    this.ready = true;
  }

  /** A report with this id was counted already. */
  isSeen(id: unknown): boolean {
    if (typeof id !== "string" || !id || id.length > 100) return false;
    this.ensure();
    return [...this.sql.exec("SELECT 1 FROM usage_report WHERE id = ?", id)].length > 0;
  }

  /** Remember a report's id: in the same synchronous step as its amounts
   *  are added (both are written together, or neither). */
  markSeen(id: unknown, now = Date.now()) {
    if (typeof id !== "string" || !id || id.length > 100) return;
    this.ensure();
    this.sql.exec("INSERT OR IGNORE INTO usage_report (id, at) VALUES (?, ?)", id, now);
    if (Math.random() < 0.01) this.sql.exec("DELETE FROM usage_report WHERE at < ?", now - REPORT_KEEP_MS);
  }

  /** The budget's stop: whether it is reached now (as last seen) and how
   *  many times it was reached so far (each new stop closes the objects'
   *  sockets again, also within one month). */
  stopState(): { month: string; reached: boolean; stops: number } {
    this.ensure();
    const v = (k: string) => (([...this.sql.exec("SELECT v FROM usage_setting WHERE k = ?", k)][0] as { v: string } | undefined)?.v || "");
    return { month: v("reached_month"), reached: v("reached") === "1", stops: Number(v("stops")) || 0 };
  }

  /** Note whether the budget is reached now; true when this is a new stop
   *  (it wasn't reached before), counted. */
  noteReached(month: string, reached: boolean): boolean {
    const s = this.stopState();
    const was = s.reached && s.month === month;
    if (was === reached && s.month === month) return false;
    const set = (k: string, v: string) => this.sql.exec("INSERT INTO usage_setting (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
    set("reached_month", month);
    set("reached", reached ? "1" : "0");
    if (reached && !was) {
      set("stops", String(s.stops + 1));
      return true;
    }
    return false;
  }

  /** Add amounts to this month (app "" for the company as a whole). */
  add(app: string, m: UsageAmounts, now = Date.now()) {
    this.ensure();
    const month = monthOf(now);
    for (const k of METRIC_NAMES) {
      const v = Number(m[k]) || 0;
      if (!(v > 0)) continue;
      this.sql.exec(
        "INSERT INTO usage_month (month, app, metric, amount) VALUES (?, ?, ?, ?) ON CONFLICT(month, app, metric) DO UPDATE SET amount = amount + excluded.amount",
        month,
        app,
        k,
        v
      );
    }
  }

  /** Set an amount (metrics counted in D1, read back). */
  set(month: string, app: string, metric: UsageMetric, amount: number) {
    this.ensure();
    this.sql.exec(
      "INSERT INTO usage_month (month, app, metric, amount) VALUES (?, ?, ?, ?) ON CONFLICT(month, app, metric) DO UPDATE SET amount = excluded.amount",
      month,
      app,
      metric,
      Math.max(0, Number(amount) || 0)
    );
  }

  /** A new size of stored data ("sqlite": an app's objects, "r2": files):
   *  the time since the last one is added at the old size first. */
  noteStorage(kind: "sqlite" | "r2", app: string, bytes: number, now = Date.now()) {
    this.ensure();
    this.integrate(now, kind, app);
    this.sql.exec(
      "INSERT INTO usage_storage (kind, app, bytes, at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, app) DO UPDATE SET bytes = excluded.bytes, at = excluded.at",
      kind,
      app,
      Math.max(0, Number(bytes) || 0),
      now
    );
  }

  /** Whether a size was noted for this app (and kind) at all. */
  hasStorage(kind: "sqlite" | "r2", app: string): boolean {
    this.ensure();
    return [...this.sql.exec("SELECT 1 FROM usage_storage WHERE kind = ? AND app = ?", kind, app)].length > 0;
  }

  /** Storage up to now: each size times the time it was held, split at
   *  month starts (byte-ms per month). */
  integrate(now = Date.now(), kind?: string, app?: string) {
    this.ensure();
    const rows = (kind ? [...this.sql.exec("SELECT * FROM usage_storage WHERE kind = ? AND app = ?", kind, app)] : [...this.sql.exec("SELECT * FROM usage_storage")]) as {
      kind: string;
      app: string;
      bytes: number;
      at: number;
    }[];
    for (const r of rows) {
      let from = Number(r.at);
      if (!(now > from)) continue;
      const metric: UsageMetric = r.kind === "r2" ? "r2_byte_ms" : "storage_byte_ms";
      while (from < now) {
        const until = Math.min(now, nextMonthStart(from));
        const v = Number(r.bytes) * (until - from);
        if (v > 0)
          this.sql.exec(
            "INSERT INTO usage_month (month, app, metric, amount) VALUES (?, ?, ?, ?) ON CONFLICT(month, app, metric) DO UPDATE SET amount = amount + excluded.amount",
            monthOf(from),
            r.app,
            metric,
            v
          );
        from = until;
      }
      this.sql.exec("UPDATE usage_storage SET at = ? WHERE kind = ? AND app = ?", now, r.kind, r.app);
    }
  }

  /** Every amount of a month. */
  rows(month: string): { app: string; metric: UsageMetric; amount: number }[] {
    this.ensure();
    return ([...this.sql.exec("SELECT app, metric, amount FROM usage_month WHERE month = ?", month)] as any[]).filter((r) => r.metric in USAGE_METRICS);
  }

  /** The budget the owner set (USD), or null. */
  capSetting(): number | null {
    this.ensure();
    const row = [...this.sql.exec("SELECT v FROM usage_setting WHERE k = 'cap_usd'")][0] as { v: string } | undefined;
    const v = Number(row?.v);
    return row && Number.isFinite(v) && v > 0 ? v : null;
  }

  /** The budget: the owner's, never above the plan's default for now. */
  capOf(tier: Tier): number {
    return Math.min(this.capSetting() ?? USAGE_CAPS[tier], USAGE_CAPS[tier]);
  }

  /** The owner sets the budget (USD, whole cents): for now only lowered,
   *  from USAGE_CAPS.min to the plan's default. */
  setCap(value: unknown, tier: Tier = "paid"): { cap: number } | { error: string } {
    const v = Math.round(Number(value) * 100) / 100;
    const max = USAGE_CAPS[tier];
    if (!Number.isFinite(v) || v < USAGE_CAPS.min || v > max) {
      return { error: `For now the budget can only be lowered: between $${USAGE_CAPS.min} and $${max} a month. Higher budgets come later.` };
    }
    this.ensure();
    this.sql.exec("INSERT INTO usage_setting (k, v) VALUES ('cap_usd', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(v));
    return { cap: v };
  }

  /** Claim a once-a-month alert (true the first time this month). */
  claimAlert(month: string, kind: string): boolean {
    this.ensure();
    return [...this.sql.exec("INSERT INTO usage_alert (month, kind, at) VALUES (?, ?, ?) ON CONFLICT(month, kind) DO NOTHING RETURNING kind", month, kind, new Date().toISOString())].length > 0;
  }

  /** This month: cost, budget, the metrics and apps that cost most. */
  status(tier: Tier, now = Date.now()): UsageStatus {
    this.integrate(now);
    const month = monthOf(now);
    const total: UsageAmounts = {};
    const perApp = new Map<string, number>();
    for (const r of this.rows(month)) {
      total[r.metric] = (total[r.metric] || 0) + Number(r.amount);
      const c = (Number(r.amount) || 0) * USAGE_PRICES[r.metric];
      if (r.app) perApp.set(r.app, (perApp.get(r.app) || 0) + c);
    }
    const cost = usageCost(total);
    const cap = this.capOf(tier);
    const metrics = METRIC_NAMES.filter((k) => (total[k] || 0) > 0)
      .map((k) => ({ metric: k, label: USAGE_METRICS[k], amount: total[k] || 0, usd: cost.byMetric[k] || 0 }))
      .sort((a, b) => b.usd - a.usd);
    const ratio = cap > 0 ? cost.total / cap : 1;
    return {
      month,
      cost: cost.total,
      cap,
      capSet: this.capSetting() !== null,
      capMax: USAGE_CAPS[tier],
      ratio,
      warn: ratio >= USAGE_CAPS.warnAt,
      reached: ratio >= 1,
      resetsAt: new Date(nextMonthStart(now)).toISOString(),
      metrics,
      apps: [...perApp.entries()].map(([app, c]) => ({ app, usd: c })).sort((a, b) => b.usd - a.usd),
      topDriver: metrics[0] && metrics[0].usd > 0 ? metrics[0].label : null
    };
  }
}

/** The page a visitor gets while the company's monthly budget is reached:
 *  503 (temporary: search engines come back), with when it ends. */
export function budgetReachedPage(resetsAt?: string): Response {
  const when = resetsAt ? new Date(resetsAt).toUTCString().replace(/ \d\d:\d\d:\d\d GMT$/, "") : "the start of next month";
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Paused for this month</title></head>` +
    `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#222"><h1 style="font-size:22px">Paused for this month</h1>` +
    `<p style="color:#555">This app used its monthly budget. It comes back on ${when}, or sooner when its owner raises the budget.</p></body></html>`;
  return new Response(html, { status: 503, headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "Retry-After": "3600", "x-openpolsia-budget": "reached" } });
}

// ---------- Counted outside the company DO (D1) ----------

/** The company DO as UsageBuffer reaches it (CompanyDO.appEdgeReport). */
export interface UsageSink {
  appEdgeReport(report: {
    requests: number;
    logs: never[];
    errors: never[];
    hits: never[];
    usage: { app: string; env: "production"; m: Record<string, number> }[];
    id: string;
  }): Promise<{ budget?: string } | unknown>;
}

/** Metrics counted in a worker isolate (the fetch gateway, env.FILES),
 *  sent to each company's DO as a report (with an id) after flushMs, or at
 *  flushAt items: the budget hears of them within seconds. A failed send
 *  is dropped, never sent twice. */
export class UsageBuffer {
  private amounts = new Map<string, Map<string, Record<string, number>>>();
  private items = 0;
  private timer: Promise<void> | null = null;
  constructor(private o: { flushMs?: number; flushAt?: number } = {}) {}

  add(sink: (companyId: string) => UsageSink | null, companyId: string, app: string, metric: UsageMetric, n: number, waitUntil?: (p: Promise<unknown>) => void) {
    if (!companyId || !(n > 0)) return;
    let byApp = this.amounts.get(companyId);
    if (!byApp) this.amounts.set(companyId, (byApp = new Map()));
    let m = byApp.get(app);
    if (!m) byApp.set(app, (m = {}));
    m[metric] = (m[metric] || 0) + n;
    this.items++;
    if (this.items >= (this.o.flushAt ?? 100)) {
      waitUntil?.(this.flush(sink));
      return;
    }
    if (!this.timer) {
      this.timer = new Promise<void>((r) => setTimeout(r, this.o.flushMs ?? 2_000)).then(() => {
        this.timer = null;
        return this.flush(sink);
      });
      waitUntil?.(this.timer);
    }
  }

  async flush(sink: (companyId: string) => UsageSink | null): Promise<void> {
    const all = [...this.amounts.entries()];
    this.amounts.clear();
    this.items = 0;
    await Promise.all(
      all.map(async ([companyId, byApp]) => {
        try {
          const to = sink(companyId);
          if (!to) return;
          await to.appEdgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [...byApp.entries()].map(([app, m]) => ({ app, env: "production", m })), id: crypto.randomUUID() });
        } catch (e) {
          console.error("usage: report lost", companyId, String(e).slice(0, 200));
        }
      })
    );
  }
}

/** UsageBuffer's way to a company's DO from a worker or a DO. */
export function companySink(env: { COMPANY_DO?: DurableObjectNamespace }): (companyId: string) => UsageSink | null {
  return (companyId) => (env.COMPANY_DO ? (env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as UsageSink) : null);
}

/** This isolate's buffer (apps.ts AppGateway, app-files.ts). */
export const usageBuffer = new UsageBuffer();

/**
 * The company DO's numbers to D1 (company_usage), written as they are (a
 * repeat writes the same value), and the size of the company's files
 * (file_object) from D1. This month, and the last one in the first two
 * days of a month (its last minutes).
 */
export async function mirrorUsage(db: D1Database, companyId: string, usage: CompanyUsage, tier: Tier, now = Date.now()): Promise<void> {
  const files = await db
    .prepare("SELECT COALESCE(SUM(size), 0) AS n FROM file_object WHERE company_id = ?")
    .bind(companyId)
    .first<{ n: number }>()
    .catch(() => null);
  if (files) usage.noteStorage("r2", "", Number(files.n) || 0, now);
  usage.integrate(now);
  const months = [monthOf(now)];
  if (now - monthStart(now) < 2 * 86400_000) months.push(monthOf(monthStart(now) - 1));
  const at = new Date(now).toISOString();
  for (const month of months) {
    const rows = usage.rows(month);
    const total: UsageAmounts = {};
    for (const r of usage.rows(month)) total[r.metric] = (total[r.metric] || 0) + r.amount;
    const stmts = rows.map((r) =>
      db
        .prepare(
          `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
        )
        .bind(companyId, month, r.app, r.metric, r.amount, at)
    );
    // The month's cost and budget, for reports across companies
    for (const [metric, amount] of [
      ["cost_usd", usageCost(total).total],
      ["cap_usd", usage.capOf(tier)]
    ] as const) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, '', ?3, ?4, ?5)
             ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
          )
          .bind(companyId, month, metric, amount, at)
      );
    }
    if (stmts.length) await db.batch(stmts);
  }
}
