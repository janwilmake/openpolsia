// importAppData with bulk: true: a job the platform runs by itself to the
// end, instead of one page per call. For data too large to page through by
// hand: an R2 bucket of 650,000 objects is 32,000 calls of 20; a Durable
// Object namespace of 25,000 objects is 130 lists of 200.
//
// The job lives in the company DO (app_import_job, apps.ts), one per app
// environment and binding at a time. The company DO's alarm runs one step
// of one running job at a time (IMPORT_JOB_LIMITS: a time budget and a
// budget of subrequests, so a step stays inside one alarm invocation's
// limits) and comes back a second later while a job runs. Each step
// starts from the job's saved state and saves it as it goes, so an eviction
// or a restart loses at most the step in progress, which runs again:
// - R2: one page of the bucket (puts replace: an object copied twice is the
//   same), COPY_CONCURRENCY objects at a time, through ScopedFiles (the
//   files' size checks, limits and usage).
// - KV: pages of keys, as importAppData's own page (expired keys left out).
// - Durable Objects: the old worker's objects in pages (Cloudflare's
//   listing of the namespace, or the names the founder gave), DO_CONCURRENCY
//   objects at a time, each by do-import.ts's importObjects with all its
//   checks: digest, export pages, verify, onlyChanged, replace. An object
//   whose time ran out keeps its place (its importObjects cursor) for the
//   next step.
//
// What stops a job (paused, with the reason; bulk: true again resumes it
// where it was): a missing or refused token, the files' size limit, the
// app's version gone. Other errors (Cloudflare's API, the old worker
// unreachable) are retried with a growing wait, then pause the job after
// IMPORT_JOB_LIMITS.retries in a row. One object's own error counts it as
// failed (the last ones listed) and the job goes on. Tokens are read from
// their secrets at every step and never stored in the job or answered.
// This file has no platform imports beyond types, so tests can fake it.

import { importKvFromCloudflare, importR2FromCloudflare, type KvEntry } from "./app-import";
import { importObjects, refKey, type DoImportPort, type ObjectRef } from "./do-import";

export const IMPORT_JOB_LIMITS = {
  /** One step's wall time (the alarm comes back for the next) */
  stepMs: 20_000,
  /** One step's subrequests (fetches, D1, R2, other objects), counted
   *  conservatively: the alarm invocation's limit, with room for the rest
   *  of the alarm */
  stepCalls: 450,
  /** Between two steps of a running job */
  gapMs: 1_000,
  /** R2 objects copied at once, and the most in one page */
  r2Concurrency: 16,
  r2Page: 100,
  /** Subrequests one R2 object takes (Cloudflare's GET, the daily count,
   *  the size check and its row, the put) */
  r2CallsPerObject: 5,
  /** Durable Objects imported at once */
  doConcurrency: 4,
  /** Names given for a Durable Object job */
  doNames: 5_000,
  /** Errors in a row before the job pauses; the wait after the n-th */
  retries: 8,
  retryMaxMs: 5 * 60_000,
  /** Failures kept to show (the newest) */
  failuresKept: 20
} as const;

export type ImportJobKind = "r2" | "kv" | "do";
export type ImportJobStatus = "running" | "paused" | "done" | "cancelled";

/** What the job copies from (no tokens: those are read from the secrets) */
export interface ImportJobParams {
  accountId?: string;
  bucket?: string;
  namespaceId?: string;
  /** Durable Objects: the old worker's address (the move kit) */
  exportUrl?: string;
  /** Durable Objects: the old worker's name on Cloudflare (the listing) */
  script?: string;
  /** Durable Objects: names (idFromName) instead of the listing */
  objects?: string[];
  /** The secret with the token: Cloudflare's (R2, KV) or the move kit's (Durable Objects) */
  tokenSecret?: string;
  /** Durable Objects: the secret with Cloudflare's token for the listing */
  listTokenSecret?: string;
  onlyChanged?: boolean;
  replace?: boolean;
}

/** Where the job is (saved after each part of a step). */
export interface ImportJobState {
  /** The source's listing cursor (R2, KV, the Durable Object listing) */
  cursor: string | null;
  /** The listing is at its end */
  listed?: boolean;
  /** Durable Objects: the next index in params.objects */
  nameIndex?: number;
  /** Durable Objects: the refs of the current page still to do (refKey) */
  page?: string[];
  /** Durable Objects: importObjects' cursor of an object in progress */
  doing?: Record<string, string>;
}

/** What one step added */
export interface ImportJobCounts {
  done: number;
  bytes: number;
  failed: number;
  skipped: number;
  unchanged: number;
  listed: number;
}

export const zeroCounts = (): ImportJobCounts => ({ done: 0, bytes: 0, failed: 0, skipped: 0, unchanged: 0, listed: 0 });

/** One step's time and subrequests. */
export class StepBudget {
  calls = 0;
  readonly started: number;
  constructor(
    readonly maxCalls: number = IMPORT_JOB_LIMITS.stepCalls,
    readonly maxMs: number = IMPORT_JOB_LIMITS.stepMs,
    private now: () => number = Date.now
  ) {
    this.started = now();
  }
  spend(n = 1) {
    this.calls += n;
  }
  left(): number {
    return this.maxCalls - this.calls;
  }
  spent(): boolean {
    return this.calls >= this.maxCalls || this.now() - this.started >= this.maxMs;
  }
}

/** An error that pauses the job (the founder must fix something). */
export class JobPause extends Error {}

/** What a step did: the counts it adds, failures to list, done. */
export interface StepOutcome {
  add: ImportJobCounts;
  failures: { item: string; error: string }[];
  finished: boolean;
}

/** Called after each part of a step, so an eviction loses little. False:
 *  the job was cancelled or paused meanwhile: stop. */
export type SaveStep = (state: ImportJobState, add: ImportJobCounts, failures: { item: string; error: string }[]) => boolean;

// ---------- R2 ----------

export async function r2Step(o: {
  token: string;
  accountId: string;
  bucket: string;
  state: ImportJobState;
  budget: StepBudget;
  put: (key: string, body: ReadableStream, size: number, contentType: string | undefined) => Promise<void>;
  /** An error of put that stops the page (it runs again later) instead of
   *  failing one object: the files' limits, a storage hiccup */
  stopOn: (e: unknown) => boolean;
  /** ... and of those, one that pauses the job (the size limit) */
  pauses: (e: unknown) => boolean;
  save: SaveStep;
}): Promise<StepOutcome> {
  const total = zeroCounts();
  const failures: { item: string; error: string }[] = [];
  const L = IMPORT_JOB_LIMITS;
  for (;;) {
    // Each page fits the rest of the budget (the listing is one call)
    const perPage = Math.max(1, Math.min(L.r2Page, Math.floor((o.budget.left() - 1) / L.r2CallsPerObject)));
    let r;
    try {
      r = await importR2FromCloudflare({
        token: o.token,
        accountId: o.accountId,
        bucket: o.bucket,
        cursor: o.state.cursor || undefined,
        perPage,
        concurrency: L.r2Concurrency,
        stopOn: o.stopOn,
        put: o.put
      });
    } catch (e) {
      if (o.pauses(e)) throw new JobPause(String((e as Error)?.message || e).slice(0, 400));
      throw e;
    }
    o.budget.spend(1 + (r.imported + r.failed.length) * L.r2CallsPerObject);
    const add = { ...zeroCounts(), done: r.imported, bytes: r.bytes, failed: r.failed.length };
    const f = r.failed.map((x) => ({ item: x.key, error: x.error }));
    o.state.cursor = r.cursor;
    if (!r.cursor) o.state.listed = true;
    for (const k of Object.keys(add) as (keyof ImportJobCounts)[]) total[k] += add[k];
    failures.push(...f);
    if (!o.save(o.state, add, f)) return { add: total, failures, finished: false };
    if (!r.cursor) return { add: total, failures, finished: true };
    if (o.budget.spent() || o.budget.left() < 1 + L.r2CallsPerObject) return { add: total, failures, finished: false };
  }
}

// ---------- KV ----------

export async function kvStep(o: {
  token: string;
  accountId: string;
  namespaceId: string;
  state: ImportJobState;
  budget: StepBudget;
  write: (entries: KvEntry[]) => Promise<void>;
  save: SaveStep;
}): Promise<StepOutcome> {
  const total = zeroCounts();
  for (;;) {
    let writes = 0;
    const r = await importKvFromCloudflare({
      token: o.token,
      accountId: o.accountId,
      namespaceId: o.namespaceId,
      cursor: o.state.cursor || undefined,
      write: async (entries) => {
        writes++;
        await o.write(entries);
      }
    });
    // The listing, the bulk gets (one per 100 keys) and the writes
    o.budget.spend(1 + Math.ceil((r.imported + r.skipped) / 100) + writes);
    const add = { ...zeroCounts(), done: r.imported, skipped: r.skipped };
    o.state.cursor = r.cursor;
    if (!r.cursor) o.state.listed = true;
    total.done += add.done;
    total.skipped += add.skipped;
    if (!o.save(o.state, add, [])) return { add: total, failures: [], finished: false };
    if (!r.cursor) return { add: total, failures: [], finished: true };
    // A page takes up to 21 calls
    if (o.budget.spent() || o.budget.left() < 25) return { add: total, failures: [], finished: false };
  }
}

// ---------- Durable Objects ----------

export const refOfKey = (k: string): ObjectRef => (k.startsWith("n:") ? { name: k.slice(2) } : { id: k.slice(2) });

export async function doStep(o: {
  state: ImportJobState;
  budget: StepBudget;
  /** The names given (params.objects), or null: Cloudflare's listing */
  names: string[] | null;
  /** One page of Cloudflare's listing (ids with data) */
  list: (cursor: string | null) => Promise<{ ids: string[]; empty: number; cursor: string | null }>;
  /** The import's port (do-import.ts); its calls are counted here */
  port: DoImportPort;
  onlyChanged: boolean;
  replace: boolean;
  newRun: () => string;
  save: SaveStep;
  now?: () => number;
}): Promise<StepOutcome & { error?: string }> {
  const total = zeroCounts();
  const failures: { item: string; error: string }[] = [];
  const s = o.state;
  s.page ??= [];
  s.doing ??= {};
  const record = (add: ImportJobCounts, f: { item: string; error: string }[]) => {
    for (const k of Object.keys(add) as (keyof ImportJobCounts)[]) total[k] += add[k];
    failures.push(...f);
    return o.save(s, add, f);
  };
  // The port's calls count against the step; once it is spent, importObjects
  // sees its time as up (it pauses the object, keeping its place)
  const port: DoImportPort = {
    ...o.port,
    remote: (b) => (o.budget.spend(), o.port.remote(b)),
    local: (t, b) => (o.budget.spend(), o.port.local(t, b)),
    done: (t, a) => (o.budget.spend(2), o.port.done(t, a)),
    now: () => (o.budget.spent() ? Number.MAX_SAFE_INTEGER : (o.now || Date.now)())
  };
  let stopped = false;
  let error: string | undefined;
  while (!stopped && !error && !o.budget.spent()) {
    // The next page of refs
    if (!s.page.length) {
      if (s.listed) {
        record(zeroCounts(), []);
        return { add: total, failures, finished: true };
      }
      if (o.names) {
        const at = s.nameIndex || 0;
        const part = o.names.slice(at, at + 200);
        s.nameIndex = at + part.length;
        s.page = part.map((n) => refKey({ name: n }));
        if (s.nameIndex >= o.names.length) s.listed = true;
        if (!record({ ...zeroCounts(), listed: part.length }, [])) return { add: total, failures, finished: false };
      } else {
        o.budget.spend(2);
        const r = await o.list(s.cursor);
        s.cursor = r.cursor;
        if (!r.cursor) s.listed = true;
        s.page = r.ids.map((id) => refKey({ id }));
        if (!record({ ...zeroCounts(), listed: r.ids.length, skipped: r.empty }, [])) return { add: total, failures, finished: false };
      }
      continue;
    }
    // This page, a few objects at a time
    const queue = s.page.slice();
    const one = async (key: string) => {
      const r = await importObjects({ refs: [refOfKey(key)], cursor: s.doing![key], onlyChanged: o.onlyChanged, replace: o.replace, port, newRun: o.newRun });
      if (r.error) {
        // The old worker as a whole: this object keeps its place
        if (r.cursor) s.doing![key] = r.cursor;
        error ??= r.error;
        stopped = true;
        return;
      }
      if (r.cursor) {
        // Its time ran out mid-object: on in the next step
        s.doing![key] = r.cursor;
        stopped = true;
        record(zeroCounts(), []);
        return;
      }
      delete s.doing![key];
      s.page = s.page!.filter((k) => k !== key);
      const add = { ...zeroCounts(), done: r.imported.length, unchanged: r.unchanged.length, failed: r.failed.length };
      if (!record(add, r.failed.map((x) => ({ item: x.object, error: x.error })))) stopped = true;
    };
    const worker = async () => {
      while (!stopped && !o.budget.spent() && queue.length) await one(queue.shift()!);
    };
    await Promise.all(Array.from({ length: Math.min(IMPORT_JOB_LIMITS.doConcurrency, queue.length) }, worker));
    if (!s.page.length && s.listed && !error) {
      record(zeroCounts(), []);
      return { add: total, failures, finished: true };
    }
  }
  return { add: total, failures, finished: false, ...(error ? { error } : {}) };
}

/** The wait after the n-th error in a row. */
export const retryDelayMs = (n: number): number => Math.min(IMPORT_JOB_LIMITS.retryMaxMs, 2_000 * 2 ** Math.max(0, n - 1));
