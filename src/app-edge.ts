// The app runtime at the edge (phase 1): visitors of static apps and of
// worker apps without `class App` are answered by the worker that received
// the request, with no Durable Object on the way. Until now every app
// request went through the company DO (one per company), which capped a
// company at ~600-750 requests a second for all its apps together and
// failed requests with 503 once more than 10 different app sandboxes were
// busy in it (see prototypes/app-runtime/RESULTS.md, PR #67).
//
//   visitor ─ worker: host → (company, app, env)          host cache, HOST_MS
//               │      record of the app environment       record cache, see below
//               │      static file                          file cache (LRU, bytes)
//               │      worker app: LOADER.get(sandbox id)   code from the DO on a cold load
//               └─ after the response, in batches ─────────▶ company DO (edgeReport)
//
// Apps with a database (`class App`) are still served by the company DO
// (forwardToApp, /app-serve) until phase 2.
//
// The record (CompanyApps.record in apps.ts; served by app-serve.ts) says
// everything serving needs: is the app there, is it turned off, the preview
// token, the plan, whether today's request limit is used up, and the version
// with its file list and sandbox id. It carries a stamp, a hash over all of
// it. Each isolate keeps a record for EDGE_LIMITS.freshMs (2 s) and then asks
// the DO "still this stamp?": the answer is "unchanged" or the new record.
// So a deploy, promote, rollback, turn-off, a replaced secret or payment key,
// a plan change or a used-up limit reaches every visitor within about 2
// seconds plus one round trip to the DO. Nothing has to be invalidated by
// hand: whatever changes the record changes its stamp. Concurrent requests
// share one check. When the DO can't be reached, a record up to
// EDGE_LIMITS.staleMs old is used; older, the visitor gets a 503.
//
// The sandbox id includes the company, app, environment, content hash,
// plan, runtime version and the dates of the app's secrets and payment key,
// so a new id means new code or env, and the Worker Loader keeps each id's
// sandbox loaded. The loader's callback (only on a cold load) asks the DO
// for the code and the env strings (secrets decrypted there) and adds
// env.FILES and the fetch gateway from this worker's ctx.exports: the same
// env, limits and outbound rules as in the DO.
//
// Off the hot path: what a request counts (toward APP_DAILY_REQUESTS), the
// app's log lines and request line, its errors and the analytics hit
// (visitor hash made here, so no IP or user agent leaves the edge) go into
// a batch per company in this isolate's memory. A batch is sent to the
// company DO with ctx.waitUntil when it holds flushRequests requests,
// flushLines lines or flushHits hits, after an app error (at most once a
// second), or flushMs after the first item. Costs of this:
// - the daily request limit lags: every isolate serves until the DO has its
//   counts and the next record check sees the limit (a few seconds), so a
//   busy company can pass its limit by what its isolates served meanwhile;
// - an isolate that is evicted, or a report that fails, loses those
//   seconds of counts, lines and hits (the DO's own buffers already could);
// - logs and lastError show up a few seconds after the request.

import type { Env } from "./types";
import {
  APP_LIMITS,
  adjustHeaders,
  visitorRequest,
  visitGate,
  serveRecord,
  sandboxBindings,
  withBindings,
  page,
  tooManyVisits,
  type AppEnv,
  type AppRecord,
  type AppTarget,
  type CapturedLog,
  type EdgeReport,
  type RecordVersion,
  type SandboxCode,
  type ServeOutcome
} from "./app-serve";
import { hitFrom, visitorHash } from "./analytics";

/** The company DO as the edge uses it: RPC methods of CompanyDO
 *  (company-do.ts), which hand over to CompanyApps (apps.ts). */
export interface EdgeControl {
  appEdgeRecord(app: string, env: AppEnv, known?: string): Promise<AppRecord | { unchanged: true; stamp: string }>;
  appEdgeCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode>;
  appEdgeFile(filesId: string, path: string): Promise<string | null>;
  appEdgeReport(report: EdgeReport): Promise<{ overLimit: boolean }>;
}

export const EDGE_LIMITS = {
  /** A record is used this long without asking the DO */
  freshMs: 2_000,
  /** When the DO can't be asked, a record this old at most is still used */
  staleMs: 60_000,
  /** Records kept per isolate (least recently used go first) */
  records: 2_000,
  /** Host name → company and app, kept this long (D1 isn't asked meanwhile) */
  hostMs: 10_000,
  hosts: 5_000,
  /** Static file contents kept per isolate, and the largest one kept */
  fileCacheBytes: 24 * 1024 * 1024,
  fileMaxBytes: 2 * 1024 * 1024,
  /** A company's batch is sent this long after its first item ... */
  flushMs: 5_000,
  /** ... or once it holds this many counted requests, log lines or hits */
  flushRequests: 100,
  flushLines: 200,
  flushHits: 100,
  /** After an app error, at once, but at most once per this */
  errorFlushGapMs: 1_000,
  /** At most this many lines and errors wait per company (the oldest go) */
  maxLines: 1_000,
  maxErrors: 5
};
type EdgeLimits = typeof EDGE_LIMITS;

const SEP = "\u0001";

interface Batch {
  requests: number;
  logs: Map<string, { app: string; env: AppEnv; lines: CapturedLog[] }>;
  lineCount: number;
  errors: { app: string; env: AppEnv; message: string }[];
  hits: unknown[];
}

/** Worker side: send a visit of an app to the company's DO (internal route
 *  /app-serve; the owner proxy blocks it): apps with a database (class App,
 *  until phase 2) and other companies' AI (bash-routes.ts). The DO serves
 *  and counts it (CompanyApps.serveFromWorker and the onServed hook). */
export async function forwardToApp(request: Request, env: Env, target: AppTarget): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const k of [...headers.keys()]) if (k.startsWith("x-app-") || k.startsWith("x-openpolsia-")) headers.delete(k);
  headers.set("x-app-name", target.app);
  headers.set("x-app-env", target.env);
  headers.set("x-app-url", request.url);
  headers.set("x-app-via", target.via);
  if (target.token) headers.set("x-app-preview-token", target.token);
  // For analytics (the DO doesn't see request.cf)
  const country = String((request as any).cf?.country || "");
  if (/^[A-Z0-9]{2}$/.test(country)) headers.set("x-app-country", country);
  const stub = env.COMPANY_DO.get(env.COMPANY_DO.idFromName(target.companyId));
  return stub.fetch(
    new Request("https://do/app-serve", {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual"
    })
  );
}

/** One isolate's caches and batches. The worker uses the module-level
 *  `appEdge`; tests make their own with a clock, a fake DO and limits. */
export class AppEdge {
  readonly limits: EdgeLimits;
  private records = new Map<string, { rec: AppRecord; at: number }>();
  private loading = new Map<string, Promise<AppRecord>>();
  private files = new Map<string, string>();
  private fileLoading = new Map<string, Promise<string | null>>();
  private fileBytes = 0;
  private hosts = new Map<string, { target: AppTarget; at: number }>();
  private batches = new Map<string, Batch>();
  private lastFlush = new Map<string, number>();
  private timer: Promise<void> | null = null;

  constructor(private o: { now?: () => number; control?: (env: Env, companyId: string) => EdgeControl; limits?: Partial<EdgeLimits> } = {}) {
    this.limits = { ...EDGE_LIMITS, ...o.limits };
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  /** The company DO's RPC stub (made per use: a stub belongs to the request
   *  that made it). */
  private control(env: Env, companyId: string): EdgeControl {
    if (this.o.control) return this.o.control(env, companyId);
    return env.COMPANY_DO.get(env.COMPANY_DO.idFromName(companyId)) as unknown as EdgeControl;
  }

  /** Host name → app target, kept hostMs: the worker's D1 lookups (company
   *  slug, custom domain) leave the hot path. A removed custom domain or a
   *  deleted company stops resolving within hostMs. Redirects and errors
   *  aren't kept. */
  async target(hostname: string, resolve: () => Promise<AppTarget | Response | null>): Promise<AppTarget | Response | null> {
    const hit = this.hosts.get(hostname);
    if (hit && this.now() - hit.at < this.limits.hostMs) return hit.target;
    const t = await resolve();
    if (t && !(t instanceof Response)) {
      this.hosts.delete(hostname);
      this.hosts.set(hostname, { target: t, at: this.now() });
      while (this.hosts.size > this.limits.hosts) this.hosts.delete(this.hosts.keys().next().value!);
    }
    return t;
  }

  /** The record of one app environment: from memory while fresh, else
   *  checked with the DO by its stamp (one check per key at a time). */
  async record(control: EdgeControl, companyId: string, app: string, env: AppEnv): Promise<AppRecord> {
    const key = companyId + SEP + app + SEP + env;
    const hit = this.records.get(key);
    const now = this.now();
    if (hit && now - hit.at < this.limits.freshMs) return hit.rec;
    let p = this.loading.get(key);
    if (!p) {
      p = (async () => {
        const got = await control.appEdgeRecord(app, env, hit?.rec.stamp);
        const rec = (got as { unchanged?: boolean }).unchanged && hit ? hit.rec : (got as AppRecord);
        this.records.delete(key);
        this.records.set(key, { rec, at: this.now() });
        while (this.records.size > this.limits.records) this.records.delete(this.records.keys().next().value!);
        return rec;
      })().finally(() => this.loading.delete(key));
      this.loading.set(key, p);
    }
    try {
      return await p;
    } catch (e) {
      if (hit && now - hit.at < this.limits.staleMs) {
        console.error("app edge: record check failed, using the last one", String(e).slice(0, 200));
        return hit.rec;
      }
      throw e;
    }
  }

  /** One file of a version (immutable per filesId), from memory or the DO. */
  private async file(control: EdgeControl, companyId: string, v: RecordVersion, path: string): Promise<string | null> {
    const key = companyId + SEP + v.filesId + SEP + path;
    const hit = this.files.get(key);
    if (hit !== undefined) {
      this.files.delete(key);
      this.files.set(key, hit);
      return hit;
    }
    let p = this.fileLoading.get(key);
    if (!p) {
      p = (async () => {
        const content = await control.appEdgeFile(v.filesId, path);
        if (typeof content === "string" && content.length <= this.limits.fileMaxBytes && !this.files.has(key)) {
          this.files.set(key, content);
          this.fileBytes += content.length;
          while (this.fileBytes > this.limits.fileCacheBytes && this.files.size) {
            const [k, c] = this.files.entries().next().value!;
            this.files.delete(k);
            this.fileBytes -= c.length;
          }
        }
        return typeof content === "string" ? content : null;
      })().finally(() => this.fileLoading.delete(key));
      this.fileLoading.set(key, p);
    }
    return p;
  }

  /** The version's sandbox (Worker Loader) answers. The callback runs only
   *  on a cold load: the code from the DO, the bindings from this worker. */
  private run(env: Env, ctx: ExecutionContext, control: EdgeControl, target: AppTarget, rec: AppRecord, request: Request): Promise<Response> {
    const v = rec.version;
    if (!v?.loaderId) throw new Error("This app can't run at the edge.");
    if (!env.LOADER) throw new Error("Worker apps aren't available here (no LOADER binding).");
    const { companyId, app } = target;
    const appEnv = target.env;
    const tier = rec.tier;
    const worker = env.LOADER.get(v.loaderId, async () => {
      const code = await control.appEdgeCode(app, appEnv, v.id);
      return withBindings(code, sandboxBindings((ctx as any).exports, !!env.FILES, { companyId, app, env: appEnv, tier }));
    });
    return worker.getEntrypoint(null, { limits: { ...APP_LIMITS } }).fetch(request);
  }

  /** A visit to a company app (worker.ts, after the host was resolved). */
  async serve(request: Request, env: Env, ctx: ExecutionContext, target: AppTarget): Promise<Response> {
    const control = this.control(env, target.companyId);
    let rec: AppRecord;
    try {
      rec = await this.record(control, target.companyId, target.app, target.env);
    } catch (e) {
      console.error("app edge: no record", target.companyId, target.app, String(e).slice(0, 200));
      return page(503, "Temporarily unavailable", "This app can't be reached right now. Please try again in a moment.");
    }
    const url = new URL(request.url);
    const gate = visitGate(rec, { url, method: request.method, via: target.via, token: target.token });
    if ("response" in gate) return gate.response;
    // Apps with a database are served by the company DO (until phase 2)
    if (rec.version?.database) return forwardToApp(request, env, target);
    if (gate.counted && rec.overLimit) return tooManyVisits();
    const appRequest = visitorRequest(request, request.url);
    let out: ServeOutcome;
    try {
      out = await serveRecord(rec, appRequest, {
        file: (v, path) => this.file(control, target.companyId, v, path),
        run: (req) => this.run(env, ctx, control, target, rec, req)
      });
    } catch (e) {
      // A file couldn't be read from the DO: OpenPolsia's failure, not the app's
      console.error("app edge: file not read", target.companyId, target.app, String(e).slice(0, 200));
      return page(503, "Temporarily unavailable", "This app can't be reached right now. Please try again in a moment.");
    }
    const response = adjustHeaders(out.response, target.env === "preview" ? { "X-Robots-Tag": "noindex, nofollow" } : {});
    const country = String((request as any).cf?.country || "");
    ctx.waitUntil(
      this.after(env, target, { counted: gate.counted, out, request: appRequest, response, country }).catch((e) =>
        console.error("app edge: not counted", String(e).slice(0, 200))
      )
    );
    return response;
  }

  /** After the response: count, keep the lines, the error and the hit in
   *  the company's batch, and send it when it is due. */
  private async after(
    env: Env,
    target: AppTarget,
    s: { counted: boolean; out: ServeOutcome; request: Request; response: Response; country: string }
  ): Promise<void> {
    const { companyId, app } = target;
    const appEnv = target.env;
    const hit = hitFrom(s.request, s.response, app, appEnv, { exception: s.out.exception, country: s.country });
    if (hit?.view) hit.visitor = await visitorHash(s.request, companyId, env.BETTER_AUTH_SECRET || "");
    // Synchronous from here: the batch can't be sent in between
    let b = this.batches.get(companyId);
    if (!b) this.batches.set(companyId, (b = { requests: 0, logs: new Map(), lineCount: 0, errors: [], hits: [] }));
    if (s.counted) b.requests++;
    if (s.out.lines.length) {
      const k = app + SEP + appEnv;
      let g = b.logs.get(k);
      if (!g) b.logs.set(k, (g = { app, env: appEnv, lines: [] }));
      g.lines.push(...s.out.lines);
      b.lineCount += s.out.lines.length;
      // Too many waiting: the oldest lines go
      while (b.lineCount > this.limits.maxLines) {
        const first = [...b.logs.values()].find((x) => x.lines.length)!;
        first.lines.shift();
        b.lineCount--;
      }
    }
    if (s.out.exception) {
      b.errors.push({ app, env: appEnv, message: String(s.out.error || "Error").slice(0, 4000) });
      if (b.errors.length > this.limits.maxErrors) b.errors.shift();
    }
    if (hit) b.hits.push(hit);
    const L = this.limits;
    const full = b.requests >= L.flushRequests || b.lineCount >= L.flushLines || b.hits.length >= L.flushHits;
    const urgent = !!s.out.exception && this.now() - (this.lastFlush.get(companyId) || 0) >= L.errorFlushGapMs;
    if (full || urgent) return this.flush(env, companyId);
    if (!this.timer) {
      // This request's waitUntil keeps the timer (and the flush) alive
      const timer = new Promise<void>((resolve) => setTimeout(resolve, L.flushMs)).then(() => {
        this.timer = null;
        return this.flushAll(env);
      });
      this.timer = timer;
      return timer;
    }
  }

  /** Send one company's batch (RPC edgeReport). A failed send loses it. */
  async flush(env: Env, companyId: string): Promise<void> {
    const b = this.batches.get(companyId);
    if (!b) return;
    this.batches.delete(companyId);
    if (this.lastFlush.size > this.limits.hosts) this.lastFlush.clear();
    this.lastFlush.set(companyId, this.now());
    const report: EdgeReport = { requests: b.requests, logs: [...b.logs.values()].filter((g) => g.lines.length), errors: b.errors, hits: b.hits };
    if (!report.requests && !report.logs.length && !report.errors.length && !report.hits.length) return;
    try {
      const r = await this.control(env, companyId).appEdgeReport(report);
      // The limit as the DO counts it now, for this isolate's records of
      // the company at once (their stamps then differ from the DO's, so the
      // next check brings the whole record)
      for (const [key, c] of this.records) if (key.startsWith(companyId + SEP)) c.rec.overLimit = !!r?.overLimit;
    } catch (e) {
      console.error("app edge: report lost", companyId, String(e).slice(0, 200));
    }
  }

  /** Send every waiting batch. */
  async flushAll(env: Env): Promise<void> {
    await Promise.all([...this.batches.keys()].map((id) => this.flush(env, id)));
  }
}

/** This isolate's edge (worker.ts). */
export const appEdge = new AppEdge();
