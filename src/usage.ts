// What a company's apps cost OpenPolsia on Cloudflare, per calendar month
// (UTC), and the monthly budget that stops them.
//
// Where each number comes from:
// - requests, cpu_ms: visits the edge served (app-edge.ts, in its batches)
//   and the ones the company DO served itself (apps.ts serve). CPU can't be
//   read inside a Worker: a run of app code counts its wall time (capped at
//   the CPU limit), an upper bound of its CPU; anything else EDGE_CPU_MS.
// - do_requests, do_ms: every call into an app's AppHost (app-host.ts):
//   requests, RPC, alarms; and the time an object is busy with at least one
//   of them (Cloudflare bills Durable Object duration "while active",
//   shared by the requests in it at once). WebSocket messages
//   (ws_messages, billed 20:1 as requests) and the time their handlers run
//   are counted in the object (the wrapper, app-runtime.ts). Hibernated
//   sockets cost nothing while idle.
// - rows_read, rows_written: the cursors of the object's SQL (rowsRead,
//   rowsWritten) and the key-value API's writes, summed in the wrapper and
//   sent with each answer.
// - storage_byte_ms, r2_byte_ms: the size of the company's objects (their
//   size reports) and of its files in R2 (file_object in D1), integrated
//   over time: GB-month pro rata.
// - fetches, r2_class_a, r2_class_b: counted where they happen, outside
//   the company DO (the fetch gateway, env.FILES), straight into D1
//   (UsageBuffer); the company DO reads them back every few minutes.
//
// Kept in the company DO (usage_month: month, app, metric), which also
// decides the budget, and mirrored to D1 (company_usage) for reporting.
// Cloudflare's account-level free allowances are OpenPolsia's: nothing is
// subtracted per company.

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

/** Counted outside the company DO, in D1 (UsageBuffer): the DO reads them
 *  back, never writes them. */
export const D1_METRICS: UsageMetric[] = ["fetches", "r2_class_a", "r2_class_b"];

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

/** The monthly budget (USD): the default per plan, the most an owner can
 *  set (until overage is billed), and when the owner hears about it. */
export const USAGE_CAPS = { free: 1, paid: 20, min: 1, max: 500, warnAt: 0.8 } as const;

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

  /** A report with this id was counted already (else it is now marked). */
  seen(id: unknown, now = Date.now()): boolean {
    if (typeof id !== "string" || !id || id.length > 100) return false;
    this.ensure();
    if ([...this.sql.exec("SELECT 1 FROM usage_report WHERE id = ?", id)].length) return true;
    this.sql.exec("INSERT INTO usage_report (id, at) VALUES (?, ?)", id, now);
    if (Math.random() < 0.01) this.sql.exec("DELETE FROM usage_report WHERE at < ?", now - REPORT_KEEP_MS);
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

  capOf(tier: Tier): number {
    return this.capSetting() ?? USAGE_CAPS[tier];
  }

  /** The owner sets the budget (USD, whole cents, USAGE_CAPS.min to max). */
  setCap(value: unknown): { cap: number } | { error: string } {
    const v = Math.round(Number(value) * 100) / 100;
    if (!Number.isFinite(v) || v < USAGE_CAPS.min || v > USAGE_CAPS.max) return { error: `The budget must be between $${USAGE_CAPS.min} and $${USAGE_CAPS.max} a month.` };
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
      capMax: USAGE_CAPS.max,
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

/** Metrics counted in a worker isolate (the fetch gateway, env.FILES),
 *  added to D1 in batches: after flushMs, or at flushAt items. A failed
 *  write is dropped, never sent twice. */
export class UsageBuffer {
  private amounts = new Map<string, number>();
  private items = 0;
  private timer: Promise<void> | null = null;
  constructor(private o: { flushMs?: number; flushAt?: number; now?: () => number } = {}) {}

  add(db: D1Database | undefined, companyId: string, app: string, metric: UsageMetric, n: number, waitUntil?: (p: Promise<unknown>) => void) {
    if (!db || !companyId || !(n > 0)) return;
    const k = companyId + "\u0001" + app + "\u0001" + metric;
    this.amounts.set(k, (this.amounts.get(k) || 0) + n);
    this.items++;
    if (this.items >= (this.o.flushAt ?? 200)) {
      const p = this.flush(db);
      waitUntil?.(p);
      return;
    }
    if (!this.timer) {
      this.timer = new Promise<void>((r) => setTimeout(r, this.o.flushMs ?? 5_000)).then(() => {
        this.timer = null;
        return this.flush(db);
      });
      waitUntil?.(this.timer);
    }
  }

  async flush(db: D1Database): Promise<void> {
    const entries = [...this.amounts.entries()];
    this.amounts.clear();
    this.items = 0;
    if (!entries.length) return;
    const month = monthOf(this.o.now ? this.o.now() : Date.now());
    const at = new Date().toISOString();
    try {
      await db.batch(
        entries.map(([k, n]) => {
          const [companyId, app, metric] = k.split("\u0001");
          return db
            .prepare(
              `INSERT INTO company_usage (company_id, month, app, metric, amount, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
               ON CONFLICT(company_id, month, app, metric) DO UPDATE SET amount = amount + excluded.amount, updated_at = excluded.updated_at`
            )
            .bind(companyId, month, app, metric, n, at);
        })
      );
    } catch (e) {
      console.error("usage: not written to D1", String(e).slice(0, 200));
    }
  }
}

/** This isolate's buffer (apps.ts AppGateway, app-files.ts). */
export const usageBuffer = new UsageBuffer();

/**
 * The company DO's numbers to D1 (company_usage), and D1's to the DO: the
 * DO's metrics are written as they are (a repeat writes the same value),
 * the ones counted in D1 (D1_METRICS) are read back, as is the size of the
 * company's files (file_object). This month, and the last one in the first
 * two days of a month (its last minutes).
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
    const fromD1 = await db
      .prepare(`SELECT app, metric, amount FROM company_usage WHERE company_id = ? AND month = ? AND metric IN (${D1_METRICS.map(() => "?").join(", ")})`)
      .bind(companyId, month, ...D1_METRICS)
      .all<{ app: string; metric: UsageMetric; amount: number }>();
    for (const r of fromD1.results || []) usage.set(month, r.app, r.metric, Number(r.amount) || 0);
    const rows = usage.rows(month).filter((r) => !D1_METRICS.includes(r.metric));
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
