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
// the company DO (whose budget then counts the higher of our cost and the
// month with Cloudflare's numbers for those days, so a company whose
// Cloudflare cost passes its budget stops like any other) and count for
// flags. Later days are stored as a signal only (settled = 0). Every run
// redoes the whole month (and the previous one until its last day is
// settled), so late data corrects itself. Flag: a company whose month (its
// settled days) costs more than RECONCILE.flagRatio times ours and more than
// RECONCILE.flagUsd dollars more by Cloudflare's numbers.
//
// The token (CF_ANALYTICS_TOKEN) needs only "Account Analytics: Read" on the
// account (CF_ACCOUNT_ID); both are Worker secrets.

import type { Env } from "./types";
import { RECONCILED_METRICS, usageCost, dayOf, monthStart, nextDayStart, type CloudAnswer, type DayAmounts, type ReconciledMetric, type UsageAmounts } from "./usage";

declare module "./types" {
  interface Env {
    /** Cloudflare API token with "Account Analytics: Read" (reconciliation) */
    CF_ANALYTICS_TOKEN?: string;
    /** The Cloudflare account the Worker runs in (reconciliation) */
    CF_ACCOUNT_ID?: string;
    /** "true": owners may raise their apps' budget above the default (usage.ts
     *  raiseAllowed), once reconciliation runs. Default "false". */
    RECONCILE_OK?: string;
  }
}

export const RECONCILE = {
  /** A day is complete at Cloudflare this long after it ended */
  settleMs: 6 * 3600_000,
  /** Flag: Cloudflare's cost over ours by more than this ratio and amount */
  flagRatio: 1.25,
  flagUsd: 1,
  /** Rows per GraphQL page, and pages per day and dataset at most */
  pageSize: 5000,
  maxPages: 40,
  /** Company DOs asked at once */
  concurrency: 8,
  /** Days per run at most */
  maxDays: 62,
  endpoint: "https://api.cloudflare.com/client/v4/graphql",
  timeoutMs: 30_000
} as const;

export type CloudAmounts = Partial<Record<ReconciledMetric, number>>;

// ---------- GraphQL ----------

/** A GraphQL call: its data, or an error with Cloudflare's messages. */
export type GraphQL = (query: string, variables: Record<string, unknown>) => Promise<any>;

export function graphql(token: string, o: { fetch?: typeof fetch; endpoint?: string } = {}): GraphQL {
  const f = o.fetch ?? fetch;
  return async (query, variables) => {
    const res = await f(o.endpoint ?? RECONCILE.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(RECONCILE.timeoutMs)
    });
    const text = await res.text();
    let j: any = null;
    try {
      j = JSON.parse(text);
    } catch {}
    if (!res.ok || !j) throw new Error(`Cloudflare GraphQL: HTTP ${res.status} ${text.slice(0, 200)}`);
    if (Array.isArray(j.errors) && j.errors.length) throw new Error(`Cloudflare GraphQL: ${j.errors.map((e: any) => String(e?.message)).join("; ").slice(0, 300)}`);
    return j.data;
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

/** All rows of one day of a dataset, page by page (keyset on objectId). A
 *  full page may end in the middle of an object's rows (one row per type):
 *  that object is asked again on the next page. */
async function pagedDay(gql: GraphQL, query: string, vars: { a: string; ns: string; day: string }, pageSize: number): Promise<any[]> {
  const out: any[] = [];
  let after = "";
  for (let page = 0; page < RECONCILE.maxPages; page++) {
    const rows = rowsOf(await gql(query, { ...vars, after, limit: pageSize }));
    if (rows.length < pageSize) {
      out.push(...rows);
      return out;
    }
    const last = String(rows[rows.length - 1]?.dimensions?.objectId || "");
    const done = rows.filter((r) => String(r?.dimensions?.objectId) !== last);
    // One object filling a whole page can't be split this way
    if (!done.length) throw new Error(`Cloudflare GraphQL: more than ${pageSize} rows for one object on ${vars.day}`);
    out.push(...done);
    after = String(done[done.length - 1].dimensions.objectId);
  }
  throw new Error(`Cloudflare GraphQL: more than ${RECONCILE.maxPages} pages on ${vars.day}; nothing reconciled`);
}

/** One object on one day, as Cloudflare measured it. */
export interface ObjectDay {
  objectId: string;
  /** The name its id was made from (idFromName), if Cloudflare has it */
  name: string;
  day: string;
  m: CloudAmounts;
}

/** Cloudflare's numbers per object and day for the AppHost namespace, and
 *  the largest sample interval of the invocations (1: not sampled). */
export async function fetchObjectDays(gql: GraphQL, account: string, ns: string, days: string[], pageSize: number = RECONCILE.pageSize): Promise<{ objects: ObjectDay[]; sampleInterval: number }> {
  const objects: ObjectDay[] = [];
  let sampleInterval = 1;
  for (const day of days) {
    const vars = { a: account, ns, day };
    const [periodic, invocations] = await Promise.all([pagedDay(gql, PERIODIC_QUERY, vars, pageSize), pagedDay(gql, INVOCATIONS_QUERY, vars, pageSize)]);
    const byId = new Map<string, ObjectDay>();
    const get = (id: string) => {
      let o = byId.get(id);
      if (!o) byId.set(id, (o = { objectId: id, name: "", day, m: {} }));
      return o;
    };
    const add = (o: ObjectDay, k: ReconciledMetric, v: unknown) => {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) o.m[k] = (o.m[k] || 0) + n;
    };
    for (const r of periodic) {
      const id = String(r?.dimensions?.objectId || "");
      if (!id) continue;
      const o = get(id);
      if (r.dimensions.name) o.name = String(r.dimensions.name);
      // activeTime is in microseconds; do_ms in ms
      add(o, "do_ms", Number(r?.sum?.activeTime) / 1000);
      add(o, "rows_read", r?.sum?.rowsRead);
      add(o, "rows_written", r?.sum?.rowsWritten);
      add(o, "ws_messages", r?.sum?.inboundWebsocketMsgCount);
    }
    for (const r of invocations) {
      const id = String(r?.dimensions?.objectId || "");
      if (!id) continue;
      const si = Number(r?.avg?.sampleInterval);
      if (Number.isFinite(si) && si > sampleInterval) sampleInterval = si;
      // WebSocket events: counted from inboundWebsocketMsgCount
      if (/hibernation|websocket/i.test(String(r?.dimensions?.type || ""))) continue;
      add(get(id), "do_requests", r?.sum?.requests);
    }
    objects.push(...byId.values());
  }
  return { objects, sampleInterval };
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

/** The days a run covers: from the start of the month of the last settled
 *  day (so the previous month until its last day is settled) to today. */
export function runDays(now: number, from?: string): { days: string[]; settled: string } {
  const settled = settledThrough(now);
  const today = dayOf(now);
  const start = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : dayOf(monthStart(Date.parse(settled + "T00:00:00Z")));
  return { days: daysBetween(start, today).slice(-RECONCILE.maxDays), settled };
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
  appUsageCloud(input: { at: string; settled: DayAmounts[]; days: string[] }): Promise<CloudAnswer | null>;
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
  ok: boolean;
  id: string;
  error?: string;
  from?: string;
  settledThrough?: string;
  to?: string;
  namespace?: string | null;
  objects?: number;
  companies?: number;
  failed?: number;
  flagged?: { companyId: string; month: string; ours: number; cloud: number }[];
  unmapped?: { objects: number; usd: number; amounts: Record<string, number> };
  sampleInterval?: number;
  storage?: { day: string; bytes: number }[];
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
  const { days, settled } = runDays(now, o.from);
  const from = days[0];
  const to = days[days.length - 1];
  const record = async (r: ReconcileResult) => {
    const { ok, error, companies, flagged, ...rest } = r;
    await db
      .prepare(
        `INSERT INTO usage_reconcile_run (id, trigger, started_at, finished_at, ok, from_day, settled_through, to_day, companies, flagged, error, details)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(id, o.trigger || "manual", startedAt, new Date().toISOString(), ok ? 1 : 0, from, settled, to, companies ?? 0, flagged?.length ?? 0, error ?? null, JSON.stringify({ ...rest, flagged }))
      .run()
      .catch((e) => console.error("reconcile: run not recorded", String(e).slice(0, 200)));
    return r;
  };
  const account = env.CF_ACCOUNT_ID;
  const token = env.CF_ANALYTICS_TOKEN;
  if (!o.gql && (!account || !token)) return record({ ok: false, id, error: "Not set up: the Worker secrets CF_ANALYTICS_TOKEN and CF_ACCOUNT_ID are missing." });
  const gql = o.gql ?? graphql(token!);
  const acct = account || "";
  try {
    // Companies with object usage these months (their settled days count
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

    // Cloudflare's numbers per object and day
    const { objects, sampleInterval } = ns ? await fetchObjectDays(gql, acct, ns, days, o.pageSize) : { objects: [] as ObjectDay[], sampleInterval: 1 };
    const storage = ns ? await fetchStorage(gql, acct, ns, from, to) : [];

    // Each object's company: app_host_object, else the name Cloudflare has
    const mapped = new Map<string, string>();
    for (const r of await rowsIn<{ object_id: string; company_id: string }>(db, (m) => `SELECT object_id, company_id FROM app_host_object WHERE object_id IN (${m})`, objects.map((x) => x.objectId))) {
      mapped.set(r.object_id, r.company_id);
    }
    const companyOf = (x: ObjectDay) => mapped.get(x.objectId) || parseHostName(x.name)?.companyId || "";
    const candidates = [...new Set(objects.map(companyOf).filter(Boolean))];
    const existing = new Set((await rowsIn<{ id: string }>(db, (m) => `SELECT id FROM company WHERE id IN (${m})`, candidates)).map((r) => r.id));

    // Per company and day; what can't be tied to a company apart
    const byCompany = new Map<string, Map<string, CloudAmounts>>();
    const unmapped: Record<string, number> = {};
    const unmappedIds = new Set<string>();
    for (const x of objects) {
      const c = companyOf(x);
      if (!c || !existing.has(c)) {
        addInto(unmapped, x.m);
        unmappedIds.add(x.objectId);
        continue;
      }
      let perDay = byCompany.get(c);
      if (!perDay) byCompany.set(c, (perDay = new Map()));
      const d = perDay.get(x.day) || {};
      addInto(d as Record<string, number>, x.m);
      perDay.set(x.day, d);
    }

    // Companies to tell: those Cloudflare measured, and those with usage
    const companies = [...new Set([...byCompany.keys(), ...withUsage])];

    const settledDays = days.filter((d) => d <= settled);
    const sink = o.sink ?? ((cid: string) => env.COMPANY_DO.get(env.COMPANY_DO.idFromName(cid)) as unknown as CloudSink);
    const at = new Date(now).toISOString();
    const flagged: NonNullable<ReconcileResult["flagged"]> = [];
    let failed = 0;
    const drift: D1PreparedStatement[] = [];
    for (const part of chunks(companies, RECONCILE.concurrency)) {
      await Promise.all(
        part.map(async (cid) => {
          const perDay = byCompany.get(cid) || new Map<string, CloudAmounts>();
          let answer: CloudAnswer | null = null;
          try {
            answer = await sink(cid).appUsageCloud({ at, settled: settledDays.map((day) => ({ day, m: perDay.get(day) || {} })), days });
          } catch (e) {
            failed++;
            console.error("reconcile: company not told", cid, String(e).slice(0, 200));
            return;
          }
          if (!answer) return;
          const ours = new Map(answer.ours.map((d) => [d.day, d.m]));
          const monthCost = new Map<string, { ours: number; cloud: number }>();
          for (const day of days) {
            // The first day counted per day is partial: nothing to compare
            if (!answer.since || day <= answer.since) continue;
            const o2 = ours.get(day) || {};
            const c2 = perDay.get(day) || {};
            const rows = dayDrift(o2, c2);
            if (rows.every((r) => !r.ours && !r.cloud)) continue;
            const isSettled = day <= settled;
            for (const r of rows) {
              drift.push(
                db
                  .prepare(
                    `INSERT INTO usage_drift (company_id, day, metric, ours, cloud, settled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(company_id, day, metric) DO UPDATE SET ours = excluded.ours, cloud = excluded.cloud, settled = excluded.settled, updated_at = excluded.updated_at`
                  )
                  .bind(cid, day, r.metric, r.ours, r.cloud, isSettled ? 1 : 0, at)
              );
            }
            if (isSettled) {
              const cost = rows[rows.length - 1];
              const m = monthCost.get(day.slice(0, 7)) || { ours: 0, cloud: 0 };
              m.ours += cost.ours;
              m.cloud += cost.cloud;
              monthCost.set(day.slice(0, 7), m);
            }
          }
          for (const [month, c] of monthCost) if (isFlagged(c.ours, c.cloud)) flagged.push({ companyId: cid, month, ours: c.ours, cloud: c.cloud });
        })
      );
    }
    for (const part of chunks(drift, 50)) await db.batch(part);

    const unmappedUsd = usageCost(unmapped).total;
    return record({
      ok: true,
      id,
      from,
      settledThrough: settled,
      to,
      namespace: ns,
      objects: new Set(objects.map((x) => x.objectId)).size,
      companies: companies.length,
      failed,
      flagged: flagged.sort((a, b) => b.cloud - b.ours - (a.cloud - a.ours)),
      unmapped: { objects: unmappedIds.size, usd: unmappedUsd, amounts: unmapped },
      sampleInterval,
      storage
    });
  } catch (e) {
    return record({ ok: false, id, from, settledThrough: settled, to, error: String((e as Error)?.message || e).slice(0, 500) });
  }
}

/** The last runs and this month's drift, for /admin/metrics and the admin API. */
export async function reconcileReport(db: D1Database, now = Date.now()) {
  const month = dayOf(now).slice(0, 7);
  const runs = await db
    .prepare("SELECT id, trigger, started_at, finished_at, ok, from_day, settled_through, to_day, companies, flagged, error, details FROM usage_reconcile_run ORDER BY started_at DESC LIMIT 5")
    .all<any>()
    .then((r) => (r.results ?? []).map((x) => ({ ...x, ok: x.ok === 1, details: safeJson(x.details) })))
    .catch(() => null);
  if (!runs) return null;
  const perCompany = await db
    .prepare(
      `SELECT d.company_id, c.name, SUM(CASE WHEN d.settled = 1 THEN d.ours ELSE 0 END) AS ours, SUM(CASE WHEN d.settled = 1 THEN d.cloud ELSE 0 END) AS cloud,
              SUM(CASE WHEN d.settled = 0 THEN d.ours ELSE 0 END) AS recent_ours, SUM(CASE WHEN d.settled = 0 THEN d.cloud ELSE 0 END) AS recent_cloud,
              MAX(CASE WHEN d.settled = 1 THEN d.day END) AS through
         FROM usage_drift d LEFT JOIN company c ON c.id = d.company_id
        WHERE d.metric = 'cost_usd' AND substr(d.day, 1, 7) = ?
        GROUP BY d.company_id ORDER BY (SUM(CASE WHEN d.settled = 1 THEN d.cloud - d.ours ELSE 0 END)) DESC LIMIT 30`
    )
    .bind(month)
    .all<any>()
    .then((r) => (r.results ?? []).map((x) => ({ ...x, flagged: isFlagged(Number(x.ours) || 0, Number(x.cloud) || 0) })));
  const perMetric = await db
    .prepare(
      `SELECT metric, settled, SUM(ours) AS ours, SUM(cloud) AS cloud FROM usage_drift WHERE substr(day, 1, 7) = ? GROUP BY metric, settled ORDER BY metric, settled DESC`
    )
    .bind(month)
    .all<any>()
    .then((r) => r.results ?? []);
  return { month, runs, perCompany, perMetric };
}

function safeJson(s: unknown): any {
  try {
    return typeof s === "string" ? JSON.parse(s) : null;
  } catch {
    return null;
  }
}
