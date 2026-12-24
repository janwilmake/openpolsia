// Reconciliation: what companies' apps cost by OpenPolsia's count (usage.ts)
// checked against Cloudflare's own numbers.
//
// Rows read and written, WebSocket messages and database sizes are counted
// inside the app's own sandbox (the wrapper), so app code could report
// less; the busy time and request counts of objects are ours too. Cloudflare
// measures every Durable Object itself, outside any sandbox. Once a day (the
// 07:00 UTC cron) and on demand (POST /admin/api/usage/reconcile) this reads
// Cloudflare's GraphQL Analytics API for the AppHost namespace, per object
// and UTC day:
//   durableObjectsPeriodicGroups (not sampled): activeTime (µs; do_ms),
//     rowsRead, rowsWritten, inboundWebsocketMsgCount (ws_messages), and
//     `name`, the name the AppHost id was made from
//     (companyId:appKey:env:class:name);
//   durableObjectsInvocationsAdaptiveGroups (sampled; Cloudflare's sums are
//     estimates when sampleInterval > 1): requests per type (do_requests;
//     "hibernation" events are WebSocket messages, counted as ws_messages);
//   durableObjectsSqlStorageGroups: stored bytes of the whole namespace per
//     day (Cloudflare has no size per object: shown on /admin/metrics for
//     scale, not per company).
// Workers can't be tied to a company: apps' sandboxes (Worker Loader) show
// as "__unknown__", and their CPU is Cloudflare's own number already (the
// tail, app-tail.ts).
//
// Each object is tied to its company by app_host_object (D1, written by the
// AppHost: migration 0031), else by the name Cloudflare reports; objects of
// companies that don't exist anymore count as "unmapped" (shown, not
// charged). Per company and day: OpenPolsia's amounts (the company DO's
// usage_day, asked by RPC: appUsageCloud) next to Cloudflare's, as
// usage_drift rows in D1, and the day's cost both ways (the day with
// Cloudflare's numbers in place of ours for those metrics).
//
// Delay and sampling: GraphQL data arrives minutes to hours late. A day is
// "settled" once it ended RECONCILE.settleMs ago; only settled days go to
// the company DO and count for flags. Later days are stored as a signal
// only (settled = 0). Every run redoes the last RECONCILE.redoDays complete
// days (and any a broken run missed), so late data corrects itself. Flag: a
// company whose month (its settled days) costs more than
// RECONCILE.flagRatio times ours and more than RECONCILE.flagUsd dollars
// more by Cloudflare's numbers.
//
// The budget: only with RECONCILE_ENFORCE "true" does the company DO count
// the higher of our cost and the month with Cloudflare's numbers for its
// settled days (a company whose Cloudflare cost passes its budget stops like
// any other); until then Cloudflare's numbers are recorded and shown only.
// Overrides per company (admin API): a month's Cloudflare numbers set aside
// (POST .../usage/cloud), a budget set whatever the gate (.../usage/budget
// with force). A run in which some company couldn't be told is "partial"
// (ok = 2) and doesn't count as a recent reconciliation.
//
// The token (CF_ANALYTICS_TOKEN) needs only "Account Analytics: Read" on the
// account (CF_ACCOUNT_ID); both are Worker secrets.

import type { Env } from "./types";
import { RECONCILED_METRICS, usageCost, dayOf, monthStart, nextDayStart, type CloudAnswer, type DayAmounts, type ReconciledMetric, type UsageAmounts } from "./usage";
import { companyDo } from "./company-region";

declare module "./types" {
  interface Env {
    /** Cloudflare API token with "Account Analytics: Read" (reconciliation) */
    CF_ANALYTICS_TOKEN?: string;
    /** The Cloudflare account the Worker runs in (reconciliation) */
    CF_ACCOUNT_ID?: string;
    /** "true": owners may raise their apps' budget above the default (usage.ts
     *  raiseAllowed), once reconciliation runs. Default "false". */
    RECONCILE_OK?: string;
    /** "true": Cloudflare's numbers count toward the budget stop (the higher
     *  of ours and Cloudflare's, usage.ts cloudEnforced). Default "false":
     *  they are only recorded and shown on /admin/metrics. */
    RECONCILE_ENFORCE?: string;
  }
}

export const RECONCILE = {
  /** A day is complete at Cloudflare this long after it ended */
  settleMs: 6 * 3600_000,
  /** Flag: Cloudflare's cost over ours by more than this ratio and amount */
  flagRatio: 1.25,
  flagUsd: 1,
  /** Rows per GraphQL page, and pages per day and dataset at most: a
   *  company can have 250,000 objects, each up to a few rows a day (one per
   *  type of call). Past it the run fails, and without a good run every
   *  company's wallet is paused, so it is far above that */
  pageSize: 5000,
  maxPages: 400,
  /** Company DOs asked at once */
  concurrency: 8,
  /** A run still counts as successful (ok = 1) when at most this many
   *  companies, or this share of them, couldn't be told (named in the run's
   *  details): one company DO that always fails must not keep every raised
   *  budget at the plan's and every wallet paused, and every run redoing 31
   *  days. More is partial (ok = 2). */
  failTolerance: 2,
  /** A company that couldn't be told catches up (its own longer window)
   *  for fewer than this many failed runs in a row; after that it gets the
   *  normal window only (still listed on /admin/metrics) */
  lagRuns: 5,
  failToleranceShare: 0.02,
  /** Complete days each run redoes (late data), besides today */
  redoDays: 3,
  /** Days per run at most: Cloudflare answers ranges up to 32 days and
   *  keeps 90 (GraphQL settings: maxDuration 2,764,800 s, notOlderThan
   *  7,776,000 s for these datasets, checked 1 Dec 2026) */
  maxDays: 31,
  /** Drift rows, runs and object ids of deleted companies kept this long */
  keepDays: 90,
  /** Waits before retrying a GraphQL call that got a 429, a 5xx or no
   *  answer (Cloudflare takes 300 calls in 5 minutes: many objects are many
   *  pages) */
  retryMs: [1_000, 4_000, 60_000, 120_000] as readonly number[],
  endpoint: "https://api.cloudflare.com/client/v4/graphql",
  timeoutMs: 30_000
} as const;

export type CloudAmounts = Partial<Record<ReconciledMetric, number>>;

// ---------- GraphQL ----------

/** A GraphQL call: its data, or an error with Cloudflare's messages. */
export type GraphQL = (query: string, variables: Record<string, unknown>) => Promise<any>;

/** Cloudflare's GraphQL API with a token. A 429, a 5xx or no answer is
 *  tried again after each of `retryMs`; other errors (a bad query, no
 *  access) fail at once. */
export function graphql(token: string, o: { fetch?: typeof fetch; endpoint?: string; retryMs?: readonly number[] } = {}): GraphQL {
  const f = o.fetch ?? fetch;
  const waits = o.retryMs ?? RECONCILE.retryMs;
  return async (query, variables) => {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await f(o.endpoint ?? RECONCILE.endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, variables }),
          signal: AbortSignal.timeout(RECONCILE.timeoutMs)
        });
      } catch (e) {
        if (attempt < waits.length) {
          await new Promise((r) => setTimeout(r, waits[attempt]));
          continue;
        }
        throw new Error(`Cloudflare GraphQL: no answer (${String((e as Error)?.message || e).slice(0, 120)})`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < waits.length) {
        await res.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, waits[attempt]));
        continue;
      }
      const text = await res.text();
      let j: any = null;
      try {
        j = JSON.parse(text);
      } catch {}
      if (!res.ok || !j) throw new Error(`Cloudflare GraphQL: HTTP ${res.status} ${text.slice(0, 200)}`);
      if (Array.isArray(j.errors) && j.errors.length) throw new Error(`Cloudflare GraphQL: ${j.errors.map((e: any) => String(e?.message)).join("; ").slice(0, 300)}`);
      return j.data;
    }
  };
}

const PERIODIC_QUERY = `query ($a: string!, $ns: string!, $day: Date!, $after: string!, $limit: uint64!) {
  viewer { accounts(filter: {accountTag: $a}) {
    rows: durableObjectsPeriodicGroups(limit: $limit, filter: {namespaceId: $ns, date: $day, objectId_gt: $after}, orderBy: [objectId_ASC]) {
      dimensions { objectId name }
      sum { activeTime rowsRead rowsWritten inboundWebsocketMsgCount }
    }
  } }
}`;

const INVOCATIONS_QUERY = `query ($a: string!, $ns: string!, $day: Date!, $after: string!, $limit: uint64!) {
  viewer { accounts(filter: {accountTag: $a}) {
    rows: durableObjectsInvocationsAdaptiveGroups(limit: $limit, filter: {namespaceId: $ns, date: $day, objectId_gt: $after}, orderBy: [objectId_ASC]) {
      dimensions { objectId type }
      sum { requests }
      avg { sampleInterval }
    }
  } }
}`;

const STORAGE_QUERY = `query ($a: string!, $ns: string!, $from: Date!, $to: Date!) {
  viewer { accounts(filter: {accountTag: $a}) {
    rows: durableObjectsSqlStorageGroups(limit: 100, filter: {namespaceId: $ns, date_geq: $from, date_leq: $to}) {
      dimensions { date }
      max { storedBytes }
    }
  } }
}`;

const NAMESPACE_QUERY = `query ($a: string!, $from: Date!, $to: Date!, $ids: [string!]) {
  viewer { accounts(filter: {accountTag: $a}) {
    rows: durableObjectsPeriodicGroups(limit: 10, filter: {date_geq: $from, date_leq: $to, objectId_in: $ids}) {
      dimensions { namespaceId }
    }
  } }
}`;

const NAMESPACE_BY_NAME_QUERY = `query ($a: string!, $from: Date!, $to: Date!, $like: string!) {
  viewer { accounts(filter: {accountTag: $a}) {
    rows: durableObjectsPeriodicGroups(limit: 10, filter: {date_geq: $from, date_leq: $to, name_like: $like}) {
      dimensions { namespaceId }
    }
  } }
}`;

const rowsOf = (data: any): any[] => (Array.isArray(data?.viewer?.accounts?.[0]?.rows) ? data.viewer.accounts[0].rows : []);

/** All rows of one day of a dataset, page by page (keyset on objectId), to
 *  `use` (never all in memory: there can be hundreds of thousands). A
 *  full page may end in the middle of an object's rows (one row per type):
 *  that object is asked again on the next page. */
async function pagedDay(gql: GraphQL, query: string, vars: { a: string; ns: string; day: string }, pageSize: number, use: (rows: any[]) => Promise<void>): Promise<void> {
  let after = "";
  for (let page = 0; page < RECONCILE.maxPages; page++) {
    const rows = rowsOf(await gql(query, { ...vars, after, limit: pageSize }));
    if (rows.length < pageSize) return use(rows);
    const last = String(rows[rows.length - 1]?.dimensions?.objectId || "");
    const done = rows.filter((r) => String(r?.dimensions?.objectId) !== last);
    // One object filling a whole page can't be split this way
    if (!done.length) throw new Error(`Cloudflare GraphQL: more than ${pageSize} rows for one object on ${vars.day}`);
    await use(done);
    after = String(done[done.length - 1].dimensions.objectId);
  }
  throw new Error(`Cloudflare GraphQL: more than ${RECONCILE.maxPages} pages on ${vars.day}; nothing reconciled`);
}

/** Cloudflare's numbers for the AppHost namespace, summed per company and
 *  day as the pages come in; each object's company ("": unknown), by the
 *  name Cloudflare has, else by `lookup` (app_host_object); and the largest
 *  sample interval of the invocations (1: not sampled). */
export async function fetchCompanyDays(
  gql: GraphQL,
  account: string,
  ns: string,
  days: string[],
  lookup: (objectIds: string[]) => Promise<Map<string, string>>,
  pageSize: number = RECONCILE.pageSize
): Promise<{ companies: Map<string, Map<string, CloudAmounts>>; objects: Map<string, string>; sampleInterval: number }> {
  const companies = new Map<string, Map<string, CloudAmounts>>();
  const objects = new Map<string, string>();
  let sampleInterval = 1;
  const idOf = (r: any) => String(r?.dimensions?.objectId || "");
  /** The objects of a page that aren't known yet */
  const identify = async (rows: any[]) => {
    const ask: string[] = [];
    for (const r of rows) {
      const id = idOf(r);
      if (!id || objects.has(id)) continue;
      const c = parseHostName(String(r.dimensions.name || ""))?.companyId || "";
      objects.set(id, c);
      if (!c) ask.push(id);
    }
    if (ask.length) for (const [id, c] of await lookup(ask)) objects.set(id, c);
  };
  const add = (r: any, day: string, k: ReconciledMetric, v: unknown) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return;
    const c = objects.get(idOf(r)) || "";
    let perDay = companies.get(c);
    if (!perDay) companies.set(c, (perDay = new Map()));
    let m = perDay.get(day);
    if (!m) perDay.set(day, (m = {}));
    m[k] = (m[k] || 0) + n;
  };
  for (const day of days) {
    const vars = { a: account, ns, day };
    // First the dataset that has the names
    await pagedDay(gql, PERIODIC_QUERY, vars, pageSize, async (rows) => {
      await identify(rows);
      for (const r of rows) {
        if (!idOf(r)) continue;
        // activeTime is in microseconds; do_ms in ms
        add(r, day, "do_ms", Number(r?.sum?.activeTime) / 1000);
        add(r, day, "rows_read", r?.sum?.rowsRead);
        add(r, day, "rows_written", r?.sum?.rowsWritten);
        add(r, day, "ws_messages", r?.sum?.inboundWebsocketMsgCount);
      }
    });
    await pagedDay(gql, INVOCATIONS_QUERY, vars, pageSize, async (rows) => {
      await identify(rows);
      for (const r of rows) {
        if (!idOf(r)) continue;
        const si = Number(r?.avg?.sampleInterval);
        if (Number.isFinite(si) && si > sampleInterval) sampleInterval = si;
        // WebSocket events: counted from inboundWebsocketMsgCount
        if (/hibernation|websocket/i.test(String(r?.dimensions?.type || ""))) continue;
        add(r, day, "do_requests", r?.sum?.requests);
      }
    });
  }
  return { companies, objects, sampleInterval };
}

/** The AppHost namespace: the one holding objects we know (app_host_object),
 *  else objects named after companies with object usage (before the
 *  AppHosts have written their ids). */
export async function findNamespace(gql: GraphQL, account: string, from: string, to: string, objectIds: string[], companyIds: string[] = []): Promise<string | null> {
  const first = (rows: any[]) => (rows.map((r) => String(r?.dimensions?.namespaceId || "")).find(Boolean) as string | undefined) || null;
  if (objectIds.length) {
    const ns = first(rowsOf(await gql(NAMESPACE_QUERY, { a: account, from, to, ids: objectIds.slice(0, 50) })));
    if (ns) return ns;
  }
  for (const c of companyIds.slice(0, 5)) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(c)) continue;
    const ns = first(rowsOf(await gql(NAMESPACE_BY_NAME_QUERY, { a: account, from, to, like: `${c}:%` })));
    if (ns) return ns;
  }
  return null;
}

/** The namespace's stored bytes per day (the largest of the day). */
export async function fetchStorage(gql: GraphQL, account: string, ns: string, from: string, to: string): Promise<{ day: string; bytes: number }[]> {
  return rowsOf(await gql(STORAGE_QUERY, { a: account, ns, from, to }))
    .map((r) => ({ day: String(r?.dimensions?.date || ""), bytes: Number(r?.max?.storedBytes) || 0 }))
    .filter((r) => r.day)
    .sort((a, b) => a.day.localeCompare(b.day));
}

// ---------- Mapping, days, drift ----------

/** An AppHost's name: `${companyId}:${appKey}:${env}:${class}:${name}`. */
export function parseHostName(name: string): { companyId: string; key: string; env: string; cls: string; name: string } | null {
  const p = String(name || "").split(":");
  if (p.length !== 5 || !/^[A-Za-z0-9-]{1,64}$/.test(p[0]) || !p[1] || (p[2] !== "production" && p[2] !== "preview") || !p[3] || !p[4]) return null;
  return { companyId: p[0], key: p[1], env: p[2], cls: p[3], name: p[4] };
}

/** The last day that is complete at Cloudflare at this time. */
export function settledThrough(now: number): string {
  return dayOf(now - RECONCILE.settleMs - 86400_000);
}

/** Days from `from` to `to`, both included (YYYY-MM-DD). */
export function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from + "T00:00:00Z"); Number.isFinite(t) && dayOf(t) <= to && out.length < 400; t = nextDayStart(t)) out.push(dayOf(t));
  return out;
}

/** The days a run covers, up to today: the last RECONCILE.redoDays
 *  complete days (data that came late), back to two days before the last
 *  successful run's last complete day (days a broken run missed), or the
 *  month of the last complete day when there was no run yet; `from` (the
 *  admin) overrides. At most RECONCILE.maxDays (Cloudflare's range). */
export function runDays(now: number, from?: string, lastSettled?: string | null): { days: string[]; settled: string } {
  const settled = settledThrough(now);
  const today = dayOf(now);
  const t = (d: string) => Date.parse(d + "T00:00:00Z");
  let start: string;
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) start = from;
  else if (lastSettled && /^\d{4}-\d{2}-\d{2}$/.test(lastSettled)) start = dayOf(Math.min(t(settled) - (RECONCILE.redoDays - 1) * 86400_000, t(lastSettled) - 2 * 86400_000));
  else start = dayOf(monthStart(t(settled)));
  return { days: daysBetween(start, today).slice(-RECONCILE.maxDays), settled };
}

/** A month's days as a range for `day >= ? AND day < ?` (uses the index). */
export function monthRange(month: string): [string, string] {
  return [`${month}-01`, `${month}-99`];
}

/** Sum amounts into a. */
function addInto(a: Record<string, number>, m: Record<string, number | undefined>) {
  for (const [k, v] of Object.entries(m)) if (Number(v) > 0) a[k] = (a[k] || 0) + Number(v);
}

/** One day of one company: OpenPolsia's amounts and Cloudflare's for each
 *  reconciled metric, and the day's cost both ways (Cloudflare's: the day
 *  with its numbers in place of ours for those metrics). */
export function dayDrift(ours: UsageAmounts, cloud: CloudAmounts): { metric: string; ours: number; cloud: number }[] {
  const rows: { metric: string; ours: number; cloud: number }[] = RECONCILED_METRICS.map((k) => ({ metric: k, ours: Number(ours[k]) || 0, cloud: Number(cloud[k]) || 0 }));
  const withCloud: UsageAmounts = { ...ours };
  for (const k of RECONCILED_METRICS) withCloud[k] = Number(cloud[k]) || 0;
  rows.push({ metric: "cost_usd", ours: usageCost(ours).total, cloud: usageCost(withCloud).total });
  return rows;
}

/** Cloudflare's cost is over ours by more than the ratio and the amount. */
export function isFlagged(ourUsd: number, cloudUsd: number): boolean {
  return cloudUsd > ourUsd * RECONCILE.flagRatio && cloudUsd - ourUsd > RECONCILE.flagUsd;
}

// ---------- The run ----------

/** The company DO as reconciliation reaches it (CompanyDO.appUsageCloud). */
export interface CloudSink {
  appUsageCloud(input: { settled: DayAmounts[]; days: string[] }): Promise<CloudAnswer | null>;
}

export interface ReconcileOptions {
  now?: number;
  trigger?: string;
  /** Start of the days to redo (YYYY-MM-DD; default: the month of the last
   *  settled day) */
  from?: string;
  gql?: GraphQL;
  /** The company DO of a company (default: env.COMPANY_DO) */
  sink?: (companyId: string) => CloudSink;
  /** Rows per GraphQL page (default RECONCILE.pageSize) */
  pageSize?: number;
}

export interface ReconcileResult {
  /** Every company told (a partial run, some not told, is not ok: it
   *  doesn't count as a recent reconciliation for raising budgets) */
  ok: boolean;
  partial?: boolean;
  id: string;
  error?: string;
  from?: string;
  settledThrough?: string;
  to?: string;
  namespace?: string | null;
  objects?: number;
  companies?: number;
  failed?: number;
  /** The companies that couldn't be told (at most 50 named) */
  failedCompanies?: string[];
  flagged?: { companyId: string; month: string; ours: number; cloud: number }[];
  unmapped?: { objects: number; usd: number; amounts: Record<string, number> };
  sampleInterval?: number;
  storage?: { day: string; bytes: number }[] | null;
  storageError?: string;
}

const chunks = <T>(a: T[], n: number): T[][] => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));

/** Rows of D1 for a list of values (in chunks: D1 binds at most 100). */
async function rowsIn<T>(db: D1Database, sql: (marks: string) => string, values: string[]): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunks([...new Set(values)], 90)) {
    if (!part.length) continue;
    const r = await db.prepare(sql(part.map(() => "?").join(","))).bind(...part).all<T>();
    out.push(...(r.results ?? []));
  }
  return out;
}

/** Reconcile: Cloudflare's numbers to each company DO (settled days),
 *  drift to D1, a run record. Never throws; the result says what happened. */
export async function reconcileUsage(env: Env, o: ReconcileOptions = {}): Promise<ReconcileResult> {
  const db = env.DB;
  const now = o.now ?? Date.now();
  const id = crypto.randomUUID();
  const startedAt = new Date(now).toISOString();
  const lastOk = await db
    .prepare("SELECT settled_through FROM usage_reconcile_run WHERE ok = 1 ORDER BY started_at DESC LIMIT 1")
    .first<{ settled_through: string | null }>()
    .catch(() => null);
  const normal = runDays(now, o.from, lastOk?.settled_through);
  // A company that couldn't be told (fewer than RECONCILE.lagRuns runs in
  // a row) catches up from two days before its own last told day, or from
  // the start of the month if it was never told; only it gets the longer
  // window. Cloudflare is asked for the longest one
  const lagging = await db
    .prepare("SELECT company_id, told_through FROM usage_reconcile_company WHERE failed_runs > 0 AND failed_runs < ?")
    .bind(RECONCILE.lagRuns)
    .all<{ company_id: string; told_through: string | null }>()
    .then((r) => r.results ?? [])
    .catch(() => [] as { company_id: string; told_through: string | null }[]);
  const dayMs = (d: string) => Date.parse(d + "T00:00:00Z");
  const startOf = new Map<string, string>();
  if (!o.from) {
    for (const l of lagging) {
      const start = l.told_through ? dayOf(dayMs(l.told_through) - 2 * 86400_000) : dayOf(monthStart(dayMs(normal.settled)));
      if (start < normal.days[0]) startOf.set(l.company_id, start);
    }
  }
  const earliest = [...startOf.values()].sort()[0];
  const { days, settled } = earliest ? runDays(now, earliest) : normal;
  /** The days a company is told and compared: the normal window, or its own longer one */
  const daysOf = (cid: string) => {
    const start = startOf.get(cid) ?? normal.days[0];
    return days.filter((d) => d >= start);
  };
  const from = days[0];
  const to = days[days.length - 1];
  const record = async (r: ReconcileResult) => {
    const { ok, partial, error, companies, flagged, ...rest } = r;
    // ok: 1 every company told, 2 partial (some not), 0 failed
    await db
      .prepare(
        `INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok, from_day, settled_through, to_day, companies, flagged, error, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, o.trigger || "manual", startedAt, new Date().toISOString(), ok ? 1 : partial ? 2 : 0, from, settled, to, companies ?? 0, flagged?.length ?? 0, error ?? null, JSON.stringify({ ...rest, flagged }))
      .run()
      .catch((e) => console.error("reconcile: run not recorded", String(e).slice(0, 200)));
    return r;
  };
  const account = env.CF_ACCOUNT_ID;
  const token = env.CF_ANALYTICS_TOKEN;
  if (!o.gql && (!account || !token)) return record({ ok: false, id, error: "Not set up: the Worker secrets CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID are missing." });
  const gql = o.gql ?? graphql(token!);
  const acct = account || "";
  let result: ReconcileResult;
  try {
    // Companies with object usage these months (their complete days count
    // as zero at Cloudflare when it has nothing for them)
    const months = [...new Set(days.map((d) => d.slice(0, 7)))];
    const withUsage = (await rowsIn<{ company_id: string }>(db, (m) => `SELECT DISTINCT company_id FROM company_usage WHERE month IN (${m}) AND metric IN ('do_requests', 'do_ms', 'rows_read', 'rows_written', 'ws_messages')`, months)).map((r) => r.company_id);

    // The namespace: from objects we know
    const known = await db
      .prepare("SELECT object_id FROM app_host_object ORDER BY created_at DESC LIMIT 50")
      .all<{ object_id: string }>()
      .then((r) => (r.results ?? []).map((x) => x.object_id));
    const ns = await findNamespace(gql, acct, from, to, known, withUsage);
    // Objects were used but Cloudflare has none of them: don't report zeros
    if (!ns && (known.length || withUsage.length)) throw new Error("Cloudflare has no numbers for the apps' Durable Objects in these days (namespace not found); nothing reconciled.");

    // Cloudflare's numbers per company and day; an object without a name
    // there by app_host_object (its ids as one JSON value: D1 binds at most
    // 100 values, and takes 1,000 queries per invocation)
    const lookup = async (ids: string[]) => {
      const r = await db
        .prepare("SELECT object_id, company_id FROM app_host_object WHERE object_id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(ids))
        .all<{ object_id: string; company_id: string }>();
      return new Map((r.results ?? []).map((x) => [x.object_id, x.company_id]));
    };
    const { companies: byCompany, objects, sampleInterval } = ns
      ? await fetchCompanyDays(gql, acct, ns, days, lookup, o.pageSize)
      : { companies: new Map<string, Map<string, CloudAmounts>>(), objects: new Map<string, string>(), sampleInterval: 1 };
    // (also those with usage rows or a catch-up window: a company deleted
    // for good throws when told, and must not make every run partial; a
    // trashed one only answers null, so skipping it changes nothing.
    // 24 Dec 2026)
    const existing = new Set((await rowsIn<{ id: string }>(db, (m) => `SELECT id FROM company WHERE id IN (${m})`, [...new Set([...objects.values(), ...withUsage, ...startOf.keys()])].filter(Boolean))).map((r) => r.id));

    // What can't be tied to a company apart
    const unmapped: Record<string, number> = {};
    for (const [c, perDay] of [...byCompany]) {
      if (c && existing.has(c)) continue;
      for (const m of perDay.values()) addInto(unmapped, m);
      byCompany.delete(c);
    }
    let unmappedObjects = 0;
    for (const c of objects.values()) if (!c || !existing.has(c)) unmappedObjects++;

    // Companies to tell: those Cloudflare measured, and those with usage,
    // that still exist (a deleted company's usage rows stay for the books)
    const companies = [...new Set([...byCompany.keys(), ...withUsage, ...startOf.keys()])].filter((c) => existing.has(c));
    const sink = o.sink ?? ((cid: string) => companyDo(env, cid) as unknown as CloudSink);
    const at = new Date(now).toISOString();
    const errors = new Map<string, string>();
    const drift: D1PreparedStatement[] = [];
    // One company: told its complete days, its drift noted. False when it
    // couldn't be told
    const tell = async (cid: string): Promise<boolean> => {
          const perDay = byCompany.get(cid) || new Map<string, CloudAmounts>();
          const cdays = daysOf(cid);
          let answer: CloudAnswer | null = null;
          try {
            answer = await sink(cid).appUsageCloud({ settled: cdays.filter((d) => d <= settled).map((day) => ({ day, m: perDay.get(day) || {} })), days: cdays });
          } catch (e) {
            errors.set(cid, String((e as Error)?.message || e).slice(0, 200));
            console.error("reconcile: company not told", cid, String(e).slice(0, 200));
            return false;
          }
          errors.delete(cid);
          if (!answer) return true;
          const ours = new Map(answer.ours.map((d) => [d.day, d.m]));
          for (const day of cdays) {
            // The first day counted per day is partial: nothing to compare
            if (!answer.since || day <= answer.since) continue;
            const rows = dayDrift(ours.get(day) || {}, perDay.get(day) || {});
            if (rows.every((r) => !r.ours && !r.cloud)) continue;
            for (const r of rows) {
              drift.push(
                db
                  .prepare(
                    `INSERT INTO usage_drift (company_id, day, metric, ours, cloud, settled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(company_id, day, metric) DO UPDATE SET ours = excluded.ours, cloud = excluded.cloud, settled = excluded.settled, updated_at = excluded.updated_at`
                  )
                  .bind(cid, day, r.metric, r.ours, r.cloud, day <= settled ? 1 : 0, at)
              );
            }
          }
          return true;
    };
    for (const part of chunks(companies, RECONCILE.concurrency)) await Promise.all(part.map(tell));
    // Those that couldn't be told get one more try, one at a time
    for (const cid of [...errors.keys()]) await tell(cid);
    for (const part of chunks(drift, 50)) await db.batch(part);
    const failedIds = [...errors.keys()];
    const failed = failedIds.length;
    // Each company's last told day, and failures in a row (best effort: a
    // write that fails doesn't fail the run)
    const told = companies.map((cid) =>
      errors.has(cid)
        ? db
            .prepare(
              `INSERT INTO usage_reconcile_company (company_id, told_through, told_at, failed_runs, last_error, updated_at) VALUES (?, NULL, NULL, 1, ?, ?)
               ON CONFLICT(company_id) DO UPDATE SET failed_runs = failed_runs + 1, last_error = excluded.last_error, updated_at = excluded.updated_at`
            )
            .bind(cid, errors.get(cid)!, at)
        : db
            .prepare(
              `INSERT INTO usage_reconcile_company (company_id, told_through, told_at, failed_runs, last_error, updated_at) VALUES (?, ?, ?, 0, NULL, ?)
               ON CONFLICT(company_id) DO UPDATE SET told_through = excluded.told_through, told_at = excluded.told_at, failed_runs = 0, last_error = NULL, updated_at = excluded.updated_at`
            )
            .bind(cid, settled, at, at)
    );
    for (const part of chunks(told, 50)) await db.batch(part).catch((e) => console.error("reconcile: companies' state not kept", String(e).slice(0, 200)));

    // Flags: each month's complete days so far (earlier runs' rows too)
    const flagged: NonNullable<ReconcileResult["flagged"]> = [];
    for (const month of months) {
      const [a, b] = monthRange(month);
      const sums = await db
        .prepare(`SELECT company_id, SUM(ours) AS ours, SUM(cloud) AS cloud FROM usage_drift WHERE day >= ? AND day < ? AND metric = 'cost_usd' AND settled = 1 GROUP BY company_id`)
        .bind(a, b)
        .all<{ company_id: string; ours: number; cloud: number }>();
      for (const r of sums.results ?? []) if (isFlagged(Number(r.ours) || 0, Number(r.cloud) || 0)) flagged.push({ companyId: r.company_id, month, ours: Number(r.ours) || 0, cloud: Number(r.cloud) || 0 });
    }

    const tolerated = failed <= Math.max(RECONCILE.failTolerance, Math.floor(companies.length * RECONCILE.failToleranceShare));
    result = {
      ok: tolerated,
      ...(failed ? { error: `${failed} of ${companies.length} companies couldn't be told; they keep their earlier numbers.`, failedCompanies: failedIds.slice(0, 50) } : {}),
      ...(failed && !tolerated ? { partial: true } : {}),
      id,
      from,
      settledThrough: settled,
      to,
      namespace: ns,
      objects: objects.size,
      companies: companies.length,
      failed,
      flagged: flagged.sort((a, b) => b.cloud - b.ours - (a.cloud - a.ours)),
      unmapped: { objects: unmappedObjects, usd: usageCost(unmapped).total, amounts: unmapped },
      sampleInterval
    };
    // Storage of the whole namespace: for scale only, so best effort
    if (ns) {
      try {
        result.storage = await fetchStorage(gql, acct, ns, from, to);
      } catch (e) {
        result.storage = null;
        result.storageError = String((e as Error)?.message || e).slice(0, 200);
      }
    }
  } catch (e) {
    return record({ ok: false, id, from, settledThrough: settled, to, error: String((e as Error)?.message || e).slice(0, 500) });
  }
  await prune(db, now);
  return record(result);
}

/** Companies that exist, those in the trash included (company-trash.ts) */
const COMPANIES = `(SELECT id FROM company UNION ALL SELECT company_id FROM company_trash)`;

/** Old drift rows and runs, and object ids of companies that no longer
 *  exist, go after RECONCILE.keepDays. Best effort. */
async function prune(db: D1Database, now: number) {
  const before = dayOf(now - RECONCILE.keepDays * 86400_000);
  await db
    .batch([
      db.prepare("DELETE FROM usage_drift WHERE day < ?").bind(before),
      db.prepare("DELETE FROM usage_reconcile_run WHERE started_at < ?").bind(before),
      db.prepare(`DELETE FROM app_host_object WHERE created_at < ? AND company_id NOT IN ${COMPANIES}`).bind(before)
    ])
    .catch((e) => console.error("reconcile: prune failed", String(e).slice(0, 200)));
  await db
    .prepare(`DELETE FROM usage_reconcile_company WHERE company_id NOT IN ${COMPANIES}`)
    .run()
    .catch((e) => console.error("reconcile: prune failed", String(e).slice(0, 200)));
}

/** The last runs and this month's drift, for /admin/metrics and the admin API. */
export async function reconcileReport(db: D1Database, now = Date.now()) {
  const month = dayOf(now).slice(0, 7);
  const [a, b] = monthRange(month);
  const runs = await db
    .prepare("SELECT id, trigger, started_at, finished_at, ok, from_day, settled_through, to_day, companies, flagged, error, details FROM usage_reconcile_run ORDER BY started_at DESC LIMIT 5")
    .all<any>()
    .then((r) => (r.results ?? []).map((x) => ({ ...x, ok: x.ok === 1, partial: x.ok === 2, details: safeJson(x.details) })));
  const perCompany = await db
    .prepare(
      `SELECT d.company_id, c.name, SUM(CASE WHEN d.settled = 1 THEN d.ours ELSE 0 END) AS ours, SUM(CASE WHEN d.settled = 1 THEN d.cloud ELSE 0 END) AS cloud,
              SUM(CASE WHEN d.settled = 0 THEN d.ours ELSE 0 END) AS recent_ours, SUM(CASE WHEN d.settled = 0 THEN d.cloud ELSE 0 END) AS recent_cloud,
              MAX(CASE WHEN d.settled = 1 THEN d.day END) AS through
         FROM usage_drift d LEFT JOIN company c ON c.id = d.company_id
        WHERE d.day >= ? AND d.day < ? AND d.metric = 'cost_usd'
        GROUP BY d.company_id ORDER BY (SUM(CASE WHEN d.settled = 1 THEN d.cloud - d.ours ELSE 0 END)) DESC LIMIT 30`
    )
    .bind(a, b)
    .all<any>()
    .then((r) => (r.results ?? []).map((x) => ({ ...x, flagged: isFlagged(Number(x.ours) || 0, Number(x.cloud) || 0) })));
  const perMetric = await db
    .prepare(
      `SELECT metric, settled, SUM(ours) AS ours, SUM(cloud) AS cloud FROM usage_drift WHERE day >= ? AND day < ? GROUP BY metric, settled ORDER BY metric, settled DESC`
    )
    .bind(a, b)
    .all<any>()
    .then((r) => r.results ?? []);
  // Companies that couldn't be told 2 or more runs in a row
  const failing = await db
    .prepare(
      `SELECT r.company_id, c.name, r.failed_runs, r.last_error, r.told_through FROM usage_reconcile_company r LEFT JOIN company c ON c.id = r.company_id
        WHERE r.failed_runs >= 2 ORDER BY r.failed_runs DESC LIMIT 20`
    )
    .all<any>()
    .then((r) => r.results ?? [])
    .catch(() => []);
  return { month, runs, perCompany, perMetric, failing };
}

function safeJson(s: unknown): any {
  try {
    return typeof s === "string" ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}
