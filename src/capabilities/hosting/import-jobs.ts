// importAppData with bulk: true: a job the platform runs by itself to the
// end, instead of one page per call. For data too large to page through by
// hand: an R2 bucket of 650,000 objects, a Durable Object namespace of
// 25,000 objects.
//
// Sources: the move kit on the old worker (packages/firmkit-move) by
// default: its export route for Durable Objects, its r2 and kv routes (kit
// 1.2) for the worker's own R2 and KV bindings: no API token and no API
// rate limit. Without the kit, R2 and KV come from Cloudflare's REST API
// with a token (CF_API_GAP_MS between requests: it allows about 1,200 in 5
// minutes).
//
// The job lives in the company DO (app_import_job, apps.ts), one per app
// environment and binding at a time. The company DO's alarm runs one step
// of one running job at a time, beside its crons (alarmWithCrons'
// runTasks), and comes back a second later while a job runs. A step stops
// at IMPORT_JOB_LIMITS: its time, its subrequests, and (R2) its bytes;
// before each object it checks them. Each step starts from the job's saved
// state and saves it as it goes, so an eviction or a restart loses at most
// the objects since the last save, which are copied again (puts replace).
// A step the platform kills (time, CPU, memory) counts as an attempt: after
// IMPORT_JOB_LIMITS.retries in a row the job pauses.
// - R2 through the move kit (not a retry): copied by runners, several
//   pages at once, the company DO only hands out pages ("R2 by runners"
//   below, app-import-runner.ts). The rest, in the alarm's steps:
// - R2: a page of keys, then its objects, IMPORT_JOB_LIMITS.r2Concurrency
//   at a time (each holds two connections: the source's body and the put;
//   a worker has six), through ScopedFiles (the files' size checks, limits
//   and usage). An object the source doesn't give now (429, 5xx,
//   unreachable) is never skipped: the step stops and the page goes on
//   later from that object. One whose copy fails again and again
//   (stopsPerObject) counts as failed, so it can't block the job.
// - KV: pages of keys with their values, as importAppData's own page; with
//   kit 1.5 a value over IMPORT_LIMITS.kitKvInline comes by itself as a
//   stream, staged into the namespace's object a part at a time (never a
//   page of large values in memory); a page stops after one past
//   kitKvPageBytes or kitKvPageMs (state.after). One over 25 MiB fails.
// - Durable Objects: the names given, or Cloudflare's listing of the
//   namespace, IMPORT_JOB_LIMITS.doConcurrency objects at a time, each by
//   do-import.ts's importObjects with all its checks: digest, export pages,
//   verify, onlyChanged, replace. An object whose time ran out keeps its
//   place (its importObjects cursor) for the next step.
//
// What pauses a job (bulk: true again resumes it where it was): a missing
// or refused token, the move kit missing or too old, the files' size
// limit, the app's version gone, the month's budget stopped or the
// company's storage full (apps.ts guardStorage: checked before each step,
// and a Durable Object refused for the company's room pauses the job
// instead of failing). An R2 body that stalls is cut (guardedBody). Other errors are retried with a growing
// wait, then pause the job after IMPORT_JOB_LIMITS.retries in a row. Each
// failed object is kept (app_import_failed): retryFailed copies them again.
// Tokens are read from their secrets at every step and never stored in the
// job or answered. This file has no platform imports beyond types, so
// tests can fake it.

import { CF_API_GAP_MS, RetryLater, type KvEntry } from "./app-import";
import { KitWithoutMany } from "./move-kit";
import { importObjects, refKey, type DoImportPort, type ObjectRef } from "./do-import";

export const IMPORT_JOB_LIMITS = {
  /** One step's wall time (the alarm comes back for the next) */
  stepMs: 20_000,
  /** One step's subrequests (fetches, D1, R2, other objects), counted
   *  conservatively: the alarm invocation's limit, with room for the rest
   *  of the alarm */
  stepCalls: 450,
  /** One step's R2 bytes (an object larger than this is a step of its own) */
  stepBytes: 500_000_000,
  /** Between two steps of a running job */
  gapMs: 1_000,
  /** R2 objects copied at once: each holds the source's body and the put
   *  open (a worker has six connections at once) */
  r2Concurrency: 3,
  /** R2 keys in one listed page */
  r2Page: 200,
  /** Subrequests one R2 object takes (the source's GET, the daily count,
   *  the storage guard's flags, the size check and its row, the put) */
  r2CallsPerObject: 6,
  /** An R2 object's body that sends nothing this long, or isn't through
   *  in objectMs, is cut (the copy is tried again, then counted as
   *  failed): a stalled source never holds the alarm (and the crons) */
  streamIdleMs: 30_000,
  objectMs: 5 * 60_000,
  /** Objects copied between two saves of the job */
  saveEvery: 25,
  /** A move-kit R2 job: runners copying pages at once (copyR2Page), and
   *  at most this many for all of a company's jobs together. 8 copied
   *  110 objects/s (100 KB each) with the kit's answers to spare (9 Dec) */
  r2Runners: 16,
  r2RunnersPerCompany: 16,
  /** Keys the company DO lists at once (then cut into r2Page pages) */
  r2ListPage: 1000,
  /** A runner's alarm: its subrequests (counted as the step's are) and
   *  wall time; then it goes on in its next alarm */
  runnerCalls: 900,
  runnerMs: 60_000,
  /** R2 puts of one runner at once */
  putConcurrency: 6,
  /** A page a runner hasn't reported in this long goes back (the runner
   *  died: a restart, a crash); one that goes back `retries` times in a
   *  row pauses the job */
  leaseMs: 10 * 60_000,
  /** A page copied for at most about this long, and about this many bytes
   *  (the rest of it goes back with the report), well within its lease.
   *  The bytes: the files' size change reaches the company DO (the billing,
   *  the storage guard, #377) with the report, so a runner copies at most
   *  this much before the guard sees it */
  pageMs: 2 * 60_000,
  pageBytes: 64 * 1024 * 1024,
  /** One getMany answer's bodies at most (held in the runner's memory,
   *  which it shares with other Durable Objects in its isolate) */
  manyBytes: 4_000_000,
  /** The company DO's look at a job copied by runners (leases, runners) */
  coordinatorMs: 5_000,
  /** The same object stopping its page this often: counted as failed */
  stopsPerObject: 3,
  /** Durable Objects imported at once */
  doConcurrency: 4,
  /** Names given for a Durable Object job, and failed ones retried */
  doNames: 5_000,
  /** Errors (or killed steps) in a row before the job pauses; the wait after the n-th */
  retries: 8,
  retryMaxMs: 5 * 60_000,
  /** Failed objects kept for a job (retryFailed), and shown in its status */
  failuresKept: 100_000,
  failuresShown: 20
} as const;

export type ImportJobKind = "r2" | "kv" | "do";
export type ImportJobStatus = "running" | "paused" | "done" | "cancelled";

/** What the job copies from (no tokens: those are read from the secrets) */
export interface ImportJobParams {
  /** "move-kit": the old worker's own bindings by the kit (exportUrl);
   *  "cloudflare": the REST API with a token (R2, KV only) */
  source?: "move-kit" | "cloudflare";
  accountId?: string;
  bucket?: string;
  namespaceId?: string;
  /** The old worker's address (the move kit) */
  exportUrl?: string;
  /** Durable Objects: the old worker's name on Cloudflare (the listing) */
  script?: string;
  /** Durable Objects: names (idFromName) instead of the listing */
  objects?: string[];
  /** Durable Objects listed on Cloudflare: names whose objects (by the
   *  old worker's idFromName, kit 1.5) are imported under the name */
  names?: string[];
  /** The secret with the token: Cloudflare's (R2, KV) or the move kit's */
  tokenSecret?: string;
  /** Durable Objects: the secret with Cloudflare's token for the listing */
  listTokenSecret?: string;
  onlyChanged?: boolean;
  replace?: boolean;
  /** Copies again only the failed objects of this job */
  retryOf?: string;
}

/** One listed R2 object */
export interface R2Listed {
  key: string;
  size: number;
}

/** Where the job is (saved after each part of a step). */
export interface ImportJobState {
  /** The source's listing cursor for the next page (R2, KV, the Durable
   *  Object listing; a retry: the last failed row taken) */
  cursor: string | null;
  /** The listing is at its end */
  listed?: boolean;
  /** KV: the current page stopped after this key (large values) */
  after?: string;
  /** R2: the listed page's objects still to copy */
  r2?: R2Listed[];
  /** R2: how often an object stopped its page */
  stops?: Record<string, number>;
  /** R2 by runners (copyR2Page): the pages are in app_import_page; the
   *  kit's version (getMany from 1.4); the same size counts as the same
   *  object (a job begun before the runners, or onlyChanged) */
  runners?: { kit: string | null; sameSize: boolean };
  /** Durable Objects: the next index in the names */
  nameIndex?: number;
  /** Durable Objects: the namespace's id on Cloudflare, once found */
  namespace?: string;
  /** Durable Objects: the refs of the current page still to do (refKey) */
  page?: string[];
  /** Durable Objects: importObjects' cursor of an object in progress (its
   *  copy here is half done) */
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
const addTo = (a: ImportJobCounts, b: ImportJobCounts) => {
  for (const k of Object.keys(b) as (keyof ImportJobCounts)[]) a[k] += b[k];
};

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
/** An error after which the step is tried again, no sooner than afterMs. */
export class JobRetry extends Error {
  constructor(
    message: string,
    public afterMs = 0
  ) {
    super(message);
  }
}

export interface Failure {
  item: string;
  error: string;
}

/** What a step did: the counts it adds, done. */
export interface StepOutcome {
  add: ImportJobCounts;
  finished: boolean;
}

/** Called after each part of a step, so an eviction loses little. False:
 *  the job was cancelled or paused meanwhile: stop. */
export type SaveStep = (state: ImportJobState, add: ImportJobCounts, failures: Failure[]) => boolean;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The body, cut with an error when nothing comes for idleMs or it isn't
 *  through within totalMs (the source is cancelled then). */
export function guardedBody(body: ReadableStream, idleMs: number = IMPORT_JOB_LIMITS.streamIdleMs, totalMs: number = IMPORT_JOB_LIMITS.objectMs): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const deadline = Date.now() + totalMs;
  return new ReadableStream<Uint8Array>({
    async pull(ctl) {
      const wait = Math.max(0, Math.min(idleMs, deadline - Date.now()));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(Date.now() >= deadline ? `the source's body wasn't through in ${Math.round(totalMs / 1000)} s` : `the source sent nothing for ${Math.round(idleMs / 1000)} s`)), wait);
      });
      try {
        const r = await Promise.race([reader.read(), late]);
        if (r.done) ctl.close();
        else ctl.enqueue(r.value as Uint8Array);
      } catch (e) {
        reader.cancel(e).catch(() => {});
        ctl.error(e);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
}
const errText = (e: unknown) => String((e as Error)?.message || e).slice(0, 400);

// ---------- R2 ----------

/** Where R2 objects come from: the kit, the REST API, or a retry's list */
export interface R2Source {
  list(cursor: string | null): Promise<{ objects: R2Listed[]; cursor: string | null; calls: number }>;
  /** The object, or "gone" (deleted since the listing). Throws RetryLater
   *  (not now), ImportError (a refused token, no kit: the job pauses). */
  get(key: string): Promise<{ body: ReadableStream; size: number; contentType?: string } | "gone">;
  /** At most this many at once, and this long between two gets */
  concurrency: number;
  gapMs: number;
}

/** What to do with an error of the put: "pause" (the files' size limit),
 *  "failed" (this object's own: too large, a bad name), "retry" */
export type PutVerdict = "pause" | "failed" | "retry";

export async function r2Step(o: {
  source: R2Source;
  state: ImportJobState;
  budget: StepBudget;
  put: (key: string, got: { body: ReadableStream; size: number; contentType?: string }) => Promise<void>;
  verdict: (e: unknown) => PutVerdict;
  /** ImportError and the like: the job pauses */
  pauses: (e: unknown) => boolean;
  save: SaveStep;
}): Promise<StepOutcome> {
  const L = IMPORT_JOB_LIMITS;
  const s = o.state;
  const total = zeroCounts();
  let pending = zeroCounts();
  let failures: Failure[] = [];
  const doneKeys = new Set<string>();
  let since = 0;
  let cancelled = false;
  const flush = () => {
    if (doneKeys.size) s.r2 = (s.r2 || []).filter((x) => !doneKeys.has(x.key));
    doneKeys.clear();
    addTo(total, pending);
    const ok = o.save(s, pending, failures);
    pending = zeroCounts();
    failures = [];
    since = 0;
    if (!ok) cancelled = true;
    return ok;
  };
  for (;;) {
    if (cancelled) return { add: total, finished: false };
    // The next page of keys
    if (!s.r2?.length) {
      if (s.listed) return { add: total, finished: true };
      if (o.budget.spent() || o.budget.left() < 1 + L.r2CallsPerObject) return { add: total, finished: false };
      let page;
      try {
        page = await o.source.list(s.cursor);
      } catch (e) {
        if (e instanceof RetryLater) throw new JobRetry(e.message, e.afterMs);
        if (o.pauses(e)) throw new JobPause(errText(e));
        throw e;
      }
      o.budget.spend(page.calls);
      s.r2 = page.objects;
      s.cursor = page.cursor;
      if (!page.cursor) s.listed = true;
      pending.listed += page.objects.length;
      if (!flush()) return { add: total, finished: false };
      continue;
    }
    // Its objects, in order, while the step has time, calls and bytes
    const queue = s.r2.slice();
    let bytes = 0;
    let stop: JobPause | JobRetry | null = null;
    let lastStart = 0;
    const take = (): R2Listed | null => {
      if (stop || cancelled || o.budget.spent() || o.budget.left() < L.r2CallsPerObject) return null;
      const next = queue[0];
      if (!next || (bytes > 0 && bytes + next.size > L.stepBytes)) return null;
      queue.shift();
      bytes += next.size;
      o.budget.spend(L.r2CallsPerObject);
      return next;
    };
    const failed = (key: string, error: string) => {
      doneKeys.add(key);
      pending.failed++;
      failures.push({ item: key, error });
      if (s.stops) delete s.stops[key];
    };
    // Not now: again later, unless this object keeps failing (then it's its own)
    const again = (key: string, e: RetryLater | JobRetry | Error, busy: boolean, afterMs = 0) => {
      if (!busy) {
        s.stops ??= {};
        s.stops[key] = (s.stops[key] || 0) + 1;
        if (s.stops[key] >= L.stopsPerObject) {
          failed(key, `${errText(e)} (${s.stops[key]} times)`);
          return;
        }
      }
      stop ??= new JobRetry(errText(e), afterMs);
    };
    const one = async (x: R2Listed) => {
      if (o.source.gapMs) {
        const wait = lastStart + o.source.gapMs - Date.now();
        lastStart = Math.max(Date.now(), lastStart + o.source.gapMs);
        if (wait > 0) await sleep(wait);
      }
      let got;
      try {
        got = await o.source.get(x.key);
      } catch (e) {
        if (e instanceof RetryLater) again(x.key, e, e.busy, e.afterMs);
        else if (o.pauses(e)) stop ??= new JobPause(errText(e));
        else again(x.key, e as Error, false);
        return;
      }
      if (got === "gone") {
        doneKeys.add(x.key);
        pending.skipped++;
        return;
      }
      // A stalled or endless body is cut (then tried again)
      got = { ...got, size: got.size || x.size, body: guardedBody(got.body) };
      try {
        await o.put(x.key, got);
      } catch (e) {
        got.body.cancel().catch(() => {});
        const v = o.verdict(e);
        if (v === "pause") stop ??= new JobPause(errText(e));
        else if (v === "failed") failed(x.key, errText(e));
        else again(x.key, e as Error, false);
        return;
      }
      doneKeys.add(x.key);
      pending.done++;
      pending.bytes += got.size || x.size;
      if (s.stops) delete s.stops[x.key];
      if (++since >= L.saveEvery) flush();
    };
    const worker = async () => {
      for (let x = take(); x; x = take()) await one(x);
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(o.source.concurrency, queue.length)) }, worker));
    flush();
    if (stop) throw stop;
    if (cancelled) return { add: total, finished: false };
    // The page isn't done: the step's time, calls or bytes are
    if (s.r2?.length) return { add: total, finished: false };
  }
}

// ---------- R2 by runners (the move kit): pages copied in parallel ----------
//
// A move-kit R2 job (not a retry) is copied by IMPORT_JOB_LIMITS.r2Runners
// runners at once (app-import-runner.ts, Durable Objects of their own, each
// with its own subrequests and connections), the company DO only hands out
// pages and keeps the counts (apps.ts importClaim, importReport):
//
//   company DO: lists the kit's keys (r2ListPage at a time), cut into pages
//     of r2Page keys (app_import_page), each leased to one runner
//   runner: claim a page -> copyR2Page -> report -> claim the next ...
//
// copyR2Page: the objects already here as they are there are left (the
// same etag; or the same size when the job says sameSize: a job resumed
// from before the runners, or onlyChanged), the others come in one kit
// answer for many (getMany, kit 1.4; one get each from an older kit) and
// are stored with ScopedFiles.putMany (the bookkeeping once per batch).
// Never skipped: an object not given now goes back to its page (again),
// and counts as failed after stopsPerObject strikes; a refused token, the
// kit gone, the files' limits or storage full stop the job (paused).

/** One listed R2 object: its etag when the source gave one */
export type R2PageKey = R2Listed & { etag?: string };

/** A page as the company DO hands it to a runner (no state kept there) */
export interface R2Work {
  job: string;
  page: number;
  keys: R2PageKey[];
  /** The old worker's kit (its token read from the secret at each claim) */
  kit: { base: string; token: string; binding: string; many: boolean };
  target: { companyId: string; app: string; env: "preview" | "production"; bucket: string };
  /** The same size here counts as the same object */
  sameSize: boolean;
}

/** What a runner did with a page (to CompanyDO.appImportReport) */
export interface R2Report {
  job: string;
  slot: number;
  page: number;
  done: string[];
  unchanged: string[];
  gone: string[];
  failed: Failure[];
  /** Not now: back to the page; strike: it counts toward stopsPerObject */
  again: { key: string; error: string; strike: boolean }[];
  /** Copied bytes; the files' size change (billing); R2 writes */
  bytes: number;
  sizeDelta: number;
  puts: number;
  /** The job pauses (pause) or the page waits (afterMs) */
  stop?: { pause: boolean; error: string; afterMs?: number };
  /** A getMany reached a kit before 1.4 (this version): the next pages
   *  are got one object each, until a listing says otherwise */
  noMany?: { kit: string | null };
}

/** The runner's ends of a page (app-import-runner.ts; fakes in tests) */
export interface R2PagePort {
  /** What these keys hold here now (size, etag), for the ones held */
  existing(keys: string[]): Promise<Map<string, { size: number; etag?: string }>>;
  /** Kit 1.4: many objects in one answer, their bodies about maxBytes */
  getMany(keys: string[], maxBytes: number): Promise<{
    objects: { key: string; size: number; contentType?: string; bytes: Uint8Array }[];
    gone: string[];
    big: { key: string; size: number }[];
    errors: { key: string; error: string }[];
    rest: string[];
    cut: string | null;
  }>;
  /** One object, streamed (an older kit, or one too big for getMany) */
  get(key: string): Promise<{ body: ReadableStream; size: number; contentType?: string } | "gone">;
  putMany(items: { path: string; body: Uint8Array | ReadableStream; size: number; contentType?: string }[]): Promise<({ ok: true; size: number; old: number | null } | { ok: false; error: unknown })[]>;
  /** The files' size change of the puts so far (the billing) */
  delta(): number;
  /** The files' errors: "pause" (limits, storage), "failed" (this object's own), "retry" */
  verdict(e: unknown): PutVerdict;
  /** ImportError and the like: the job pauses */
  pauses(e: unknown): boolean;
  /** Subrequests this runner may still make */
  left(): number;
  spend(n: number): void;
}

const bareEtag = (e: string | undefined) => (e ? e.replace(/^W\//, "").replace(/"/g, "") : "");
/** D1 calls of one putMany beside its puts (files.ts: the storage guard,
 *  the paid check, the daily count, the old sizes, the rows) */
const PUT_MANY_D1 = 5;

/** Copy one page (see above). The report names every key of the page
 *  once, unless the runner's subrequests ran out (those stay leased: they
 *  go back to the page with the report). */
export async function copyR2Page(w: R2Work, port: R2PagePort, slot: number): Promise<R2Report> {
  const L = IMPORT_JOB_LIMITS;
  const r: R2Report = { job: w.job, slot, page: w.page, done: [], unchanged: [], gone: [], failed: [], again: [], bytes: 0, sizeDelta: 0, puts: 0 };
  const until = Date.now() + L.pageMs;
  const path = (key: string) => `r2/${w.target.bucket}/${key}`;
  const listed = new Map(w.keys.map((x) => [x.key, x]));
  const settled = new Set<string>();
  const mark = (key: string, to: "done" | "unchanged" | "gone") => {
    settled.add(key);
    r[to].push(key);
  };
  const again = (key: string, error: string, strike: boolean) => {
    settled.add(key);
    r.again.push({ key, error: error.slice(0, 300), strike });
  };
  const stopWith = (e: unknown, keys: string[]) => {
    const msg = errText(e);
    if (e instanceof RetryLater) r.stop ??= { pause: false, error: msg, afterMs: e.afterMs };
    else if (port.pauses(e)) r.stop ??= { pause: true, error: msg };
    else r.stop ??= { pause: false, error: msg };
    for (const k of keys) if (!settled.has(k)) again(k, msg, false);
  };
  const stored = (key: string, res: { ok: true; size: number; old: number | null } | { ok: false; error: unknown }) => {
    if (res.ok) {
      mark(key, "done");
      r.bytes += res.size;
      r.puts++;
      return;
    }
    const v = port.verdict(res.error);
    if (v === "pause") stopWith(new JobPause(errText(res.error)), [key]);
    else if (v === "failed") {
      settled.add(key);
      r.failed.push({ item: key, error: errText(res.error) });
    } else again(key, errText(res.error), true);
  };
  // 1. What is here already as it is there
  let todo = w.keys.map((x) => x.key);
  try {
    port.spend(2);
    const here = await port.existing(todo);
    for (const k of todo) {
      const h = here.get(k);
      const x = listed.get(k)!;
      if (h && ((x.etag && bareEtag(h.etag) === bareEtag(x.etag)) || (w.sameSize && h.size === x.size))) mark(k, "unchanged");
    }
  } catch (e) {
    stopWith(e, todo);
    return r;
  }
  todo = todo.filter((k) => !settled.has(k));
  // 2. One object by itself (an older kit, or too big for getMany), streamed
  const single = async (key: string) => {
    port.spend(L.r2CallsPerObject);
    let got;
    try {
      got = await port.get(key);
    } catch (e) {
      if (e instanceof RetryLater) again(key, errText(e), !e.busy);
      else if (port.pauses(e)) stopWith(e, [key]);
      else again(key, errText(e), true);
      return;
    }
    if (got === "gone") return mark(key, "gone");
    const body = guardedBody(got.body);
    const [res] = await port.putMany([{ path: path(key), body, size: got.size || listed.get(key)!.size, contentType: got.contentType }]);
    stored(key, res);
  };
  const pool = async (keys: string[], n: number, fn: (k: string) => Promise<void>) => {
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(n, keys.length)) }, async () => {
        while (next < keys.length && !r.stop && Date.now() < until && r.bytes < L.pageBytes) {
          if (port.left() < L.r2CallsPerObject) return;
          await fn(keys[next++]);
        }
      })
    );
  };
  if (!w.kit.many) {
    await pool(todo, L.r2Concurrency, single);
  } else {
    // 3. Many in one answer, until all came (the rest asked again)
    let ask = todo;
    while (ask.length && !r.stop && port.left() >= ask.length + 1 + PUT_MANY_D1 && Date.now() < until && r.bytes < L.pageBytes) {
      let got;
      try {
        port.spend(1);
        got = await port.getMany(ask, Math.max(1, Math.min(L.manyBytes, L.pageBytes - r.bytes)));
      } catch (e) {
        if (e instanceof KitWithoutMany) {
          // The old worker still (or again) runs a kit before 1.4: these
          // one by one, as from an older kit
          r.noMany = { kit: e.version };
          await pool(ask.filter((k) => !settled.has(k)), L.r2Concurrency, single);
        } else stopWith(e, ask);
        break;
      }
      for (const k of got.gone) mark(k, "gone");
      for (const x of got.errors) again(x.key, `The old worker: ${x.error}`, true);
      if (got.objects.length) {
        port.spend(got.objects.length + PUT_MANY_D1);
        const res = await port.putMany(got.objects.map((o) => ({ path: path(o.key), body: o.bytes, size: o.size, contentType: o.contentType })));
        got.objects.forEach((o, i) => stored(o.key, res[i]));
      }
      if (got.big.length) await pool(got.big.map((b) => b.key), L.r2Concurrency, single);
      const rest = got.rest.filter((k) => !settled.has(k));
      if (got.cut || rest.length >= ask.length) {
        // The answer stopped (or gave nothing): the one it was sending
        // counts, the rest not
        const cut = got.cut ?? rest[0];
        for (const k of rest) again(k, got.cut ? "The old worker's answer was cut." : "The old worker's answer gave none of these.", k === cut);
        break;
      }
      ask = rest;
    }
  }
  r.sizeDelta = port.delta();
  return r;
}

// ---------- KV ----------

/** One KV page: copied and written by the source (the kit, or the REST
 *  API). after: the page stopped early after that key (the same cursor
 *  with it goes on there); failed: values too large to copy */
export type KvPage = (cursor: string | null, after: string | null) => Promise<{ imported: number; skipped: number; cursor: string | null; after?: string; calls: number; failed?: Failure[] }>;

export async function kvStep(o: { page: KvPage; state: ImportJobState; budget: StepBudget; save: SaveStep; gapMs: number; pauses: (e: unknown) => boolean }): Promise<StepOutcome> {
  const total = zeroCounts();
  for (;;) {
    const started = Date.now();
    let r;
    try {
      r = await o.page(o.state.cursor, o.state.after ?? null);
    } catch (e) {
      if (e instanceof RetryLater) throw new JobRetry(e.message, e.afterMs);
      if (o.pauses(e)) throw new JobPause(errText(e));
      throw e;
    }
    o.budget.spend(r.calls);
    const failed = r.failed || [];
    const add = { ...zeroCounts(), done: r.imported, skipped: r.skipped, failed: failed.length };
    o.state.cursor = r.cursor;
    o.state.after = r.after;
    if (!r.cursor && !r.after) o.state.listed = true;
    addTo(total, add);
    if (!o.save(o.state, add, failed)) return { add: total, finished: false };
    if (!r.cursor && !r.after) return { add: total, finished: true };
    // A page takes up to about 25 calls
    if (o.budget.spent() || o.budget.left() < 25) return { add: total, finished: false };
    // Cloudflare's API: under its rate (the kit has none)
    const wait = r.calls * o.gapMs - (Date.now() - started);
    if (wait > 0) await sleep(wait);
  }
}

// ---------- Durable Objects ----------

export const refOfKey = (k: string): ObjectRef => (k.startsWith("n:") ? { name: k.slice(2) } : { id: k.slice(2) });
/** A ref key as the founder reads it */
export const refLabel = (k: string) => (k.startsWith("n:") || k.startsWith("i:") ? k.slice(2) : k);

export async function doStep(o: {
  state: ImportJobState;
  budget: StepBudget;
  /** The refs to import (refKey: names given, or a retry's failed ones),
   *  or null: Cloudflare's listing */
  keys: string[] | ((at: number, n: number) => string[]) | null;
  /** One page of Cloudflare's listing (ids with data); namespace: its id
   *  once found (kept, so the next pages don't look it up again) */
  list: (cursor: string | null, namespace: string | undefined) => Promise<{ ids: string[]; empty: number; cursor: string | null; namespace: string; calls: number; named?: Map<string, string> }>;
  /** The import's port (do-import.ts); its calls are counted here */
  port: DoImportPort;
  onlyChanged: boolean;
  replace: boolean;
  newRun: () => string;
  save: SaveStep;
  now?: () => number;
  /** Why this company's storage can't grow now (the budget, storage
   *  full), or null: the job pauses then instead of failing objects */
  blocked?: () => string | null;
}): Promise<StepOutcome & { error?: string }> {
  const total = zeroCounts();
  const s = o.state;
  s.page ??= [];
  s.doing ??= {};
  const record = (add: ImportJobCounts, f: Failure[]) => {
    addTo(total, add);
    return o.save(s, add, f);
  };
  // The company's room for the objects (its total, the storage budget) is
  // the company's, not one object's: refused, the job pauses (the objects
  // stay to do), nothing is counted as failed
  let full: string | null = null;
  const blocked = () => full ?? o.blocked?.() ?? null;
  // The port's calls count against the step; once it is spent, importObjects
  // sees its time as up (it pauses the object, keeping its place)
  const port: DoImportPort = {
    ...o.port,
    room: (t, b) => {
      const why = o.port.room(t, b);
      if (why) full ??= why;
      return why;
    },
    remote: (b) => (o.budget.spend(), o.port.remote(b)),
    local: (t, b) => (o.budget.spend(), o.port.local(t, b)),
    done: (t, a) => (o.budget.spend(2), o.port.done(t, a)),
    now: () => (o.budget.spent() ? Number.MAX_SAFE_INTEGER : (o.now || Date.now)())
  };
  let stopped = false;
  let error: string | undefined;
  let paused = false;
  while (!stopped && !error && !o.budget.spent()) {
    // The next page of refs
    if (!s.page.length) {
      if (s.listed) {
        record(zeroCounts(), []);
        return { add: total, finished: true };
      }
      if (o.keys) {
        const at = s.nameIndex || 0;
        // A list, or pages of it (a retry's failed objects, all of them)
        const part = typeof o.keys === "function" ? o.keys(at, 200) : o.keys.slice(at, at + 200);
        s.nameIndex = at + part.length;
        s.page = part;
        if (typeof o.keys === "function" ? part.length < 200 : s.nameIndex >= o.keys.length) s.listed = true;
        if (!record({ ...zeroCounts(), listed: part.length }, [])) return { add: total, finished: false };
      } else {
        const r = await o.list(s.cursor, s.namespace);
        o.budget.spend(r.calls);
        s.namespace = r.namespace;
        s.cursor = r.cursor;
        if (!r.cursor) s.listed = true;
        // An id that is a known name's: imported under the name
        s.page = r.ids.map((id) => refKey(r.named?.has(id) ? { name: r.named.get(id)! } : { id }));
        if (!record({ ...zeroCounts(), listed: r.ids.length, skipped: r.empty }, [])) return { add: total, finished: false };
      }
      continue;
    }
    // This page, a few objects at a time
    const queue = s.page.slice();
    const one = async (key: string) => {
      const pause = blocked();
      if (pause) {
        error ??= pause;
        paused = true;
        stopped = true;
        return;
      }
      const r = await importObjects({ refs: [refOfKey(key)], cursor: s.doing![key], onlyChanged: o.onlyChanged, replace: o.replace, port, newRun: o.newRun });
      if (r.error) {
        // The old worker as a whole: this object keeps its place (saved
        // below, so it isn't emptied and copied from the start again)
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
      if (r.failed.length) {
        // Failed because the company's storage is full: kept to do (its
        // copy here was emptied again), the job pauses
        const pause = blocked();
        if (pause) {
          error ??= pause;
          paused = true;
          stopped = true;
          return;
        }
      }
      s.page = s.page!.filter((k) => k !== key);
      const add = { ...zeroCounts(), done: r.imported.length, unchanged: r.unchanged.length, failed: r.failed.length };
      if (!record(add, r.failed.map((x) => ({ item: key, error: x.error })))) stopped = true;
    };
    const worker = async () => {
      while (!stopped && !o.budget.spent() && queue.length) await one(queue.shift()!);
    };
    await Promise.all(Array.from({ length: Math.min(IMPORT_JOB_LIMITS.doConcurrency, queue.length) }, worker));
    if (error) {
      record(zeroCounts(), []);
      if (paused) throw new JobPause(error);
      break;
    }
    if (!s.page.length && s.listed) {
      record(zeroCounts(), []);
      return { add: total, finished: true };
    }
  }
  return { add: total, finished: false, ...(error ? { error } : {}) };
}

/** The wait after the n-th error in a row. */
export const retryDelayMs = (n: number): number => Math.min(IMPORT_JOB_LIMITS.retryMaxMs, 2_000 * 2 ** Math.max(0, n - 1));

/** The REST API's gap between requests (for kvStep's pacing) */
export const REST_GAP_MS = CF_API_GAP_MS;
export type { KvEntry };
