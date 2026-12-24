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
// Apps with a database (`class App`) are answered by their own Durable
// Object, the AppHost of App "main" (app-host.ts), with the same record,
// sandbox id, limits and batching. With "entry": "default" in openpolsia.json
// their default export answers here instead, like a worker without class
// App, and reaches App "main" through env.OBJECTS.App (the same AppHost, so
// the same data): what it can answer itself (pages, its Cache API) never
// leaves the visitor's data centre. Every check above comes first either way.
//
// The record (CompanyApps.record in apps.ts; served by app-serve.ts) says
// everything serving needs: is the app there, is it turned off, the preview
// token, the plan, whether today's request limit is used up, and the version
// with its file list and sandbox id. It carries a stamp, a SHA-256 over all
// of it. The DO keeps it built until something in it changes, so its answer
// to a check is cheap. Each isolate:
// - uses its record without asking for EDGE_LIMITS.freshMs (2 s);
// - then answers with it while asking the DO "still this stamp?" in the
//   background (stale-while-revalidate; one check per key at a time; the
//   answer is "unchanged" or the new record);
// - waits for the check only when its record is older than blockMs (10 s):
//   at most rpcTimeoutMs (250 ms; carefulWaitMs, 1.5 s, for an app with a
//   database and for requests that change something), then a record up to staleMs (60 s) old is
//   still used; without a record, or with an older one, it waits up to
//   firstWaitMs (10 s), and only then the visitor gets a 503. A check's answer is kept whenever it
//   arrives, also after a waiting request gave up (a slow or waking DO), so
//   the next request has it; a check that never answers is given up after
//   checkGiveUpMs and the next request asks again.
// So with steady traffic a deploy, promote, rollback, turn-off, a replaced
// secret or payment key or a used-up limit reaches visitors within about 2
// seconds plus a round trip; the first request after a quiet spell of 2-10
// s may still get the previous state once (a turned-off app can answer that
// one request up to ~10 s after it was turned off). A plan change also
// waits for the DO's plan cache (up to 5 minutes, as before). Nothing is
// invalidated by hand: whatever changes the record changes its stamp.
//
// The sandbox id includes the company, app, environment, content hash,
// plan, runtime version and the dates of the app's secrets and payment key,
// so a new id means new code or env, and the Worker Loader keeps each id's
// sandbox loaded. The code and env strings (secrets decrypted in the DO) are
// fetched from the DO BEFORE LOADER.get (one fetch per id at a time, kept in
// a byte-bounded cache for at most codeTtlMs, and dropped once a newer id of
// the same app environment is loaded, so decrypted secrets of a rotated key
// don't linger): the loader caches a callback that failed, so the
// callback only hands over code already here and never fails. When the
// code can't be fetched, the visitor gets a 503 and the app gets no error.
// env.FILES and the fetch gateway come from this worker's ctx.exports: the
// same env, limits and outbound rules as in the DO. If a sandbox throws
// outside the app's own code (a load that failed), the next request after
// reloadAfterMs uses a fresh sandbox (the id with a suffix).
//
// With APP_NEAR on for the company, the record comes from a small object in
// the visitor's region (app-region.ts), and code and files from copies in KV
// (app-copies.ts); the company DO is asked when one of those fails. The region
// is near and hears of changes at once, so a visit waits for it after freshMs
// (at most rpcTimeoutMs until blockMs): no visit gets the state before.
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
// - an isolate that is evicted, or a report that fails three times, loses
//   those seconds of counts, lines and hits; so does a busy company's DO
//   that restarts, up to half a minute of them (write-pace.ts);
// - logs and lastError show up a few seconds after the request.
//
// Metering (usage.ts) rides in the same batches: every visit served (one
// Workers request) and its CPU: a run of a stateless worker counts its wall
// time (capped at the CPU limit: CPU can't be read here, wall time is its
// upper bound), anything else EDGE_CPU_MS. When the company DO answers that
// the monthly budget is reached, this isolate's records of the company say
// so at once: no app code runs (the budget page instead) until the DO's
// record says otherwise; files and the website's pages are still served.
// Bursts: requests that run app code meet a per-company rate limit
// (APP_RATE binding, APP_RATE_LIMIT) before anything else.
// Traffic rules ("block" in openpolsia.json, app-traffic.ts) come first of
// all once the record is known: a blocked request is metered as one request
// with EDGE_CPU_MS, and counted per rule in the batch (EdgeReport.blocked).

import { dbTroubleResponse, isDbTrouble, retryRead } from "../../platform/db-retry";
import { OneAtATime } from "../../platform/one-at-a-time";
import type { Env } from "../../platform/types";
import {
  appLimits,
  runLimits,
  cpuPart,
  plainStop,
  runCpu,
  adjustHeaders,
  provenanceUrl,
  PROVENANCE_WELL_KNOWN,
  provenanceWellKnown,
  visitorRequest,
  usersDomainRequest,
  withoutAuthCookies,
  USERS_DOMAIN_HEADER,
  visitGate,
  serveRecord,
  sandboxBindings,
  withBindings,
  page,
  tooManyVisits,
  tracedCpu,
  type AppEnv,
  type ReportAnswer,
  type AppRecord,
  type AppTarget,
  type CapturedLog,
  type EdgeReport,
  type RecordVersion,
  type SandboxCode,
  type ServeOutcome,
  type HostSpec,
  NotTheApp,
  appErrorPage,
  MAIN_CLASS,
  MAIN_OBJECT,
  isNoindex,
  runCaptured,
  FRONT_HEADER,
  FRONT_CRASHED,
  type SandboxExports,
  withTrialGuard,
  trialInterstitial
} from "./app-serve";
import { APP_SESSION_COOKIE, TIMING_HEADER } from "./runtime-api";
import type { AppFrontProps } from "./app-front";
import { indexNowKey, withCanonical, type SeoContext } from "./app-seo";
import { BRANDS, DEFAULT_BRAND, appsBrandOf } from "../../platform/brand";
import { onTrialSitesDomain } from "../../platform/hosts";
import { forwardedCountry } from "../domains/edge-forward";
import { hostStub, withSpec } from "./app-host";
import { nearOn } from "./app-copies";
import { NearControl, regionOf, type NearFar } from "./app-region";
import { Timing } from "./app-timing";
import { noteVisit } from "./app-visits";
import { ownDomainRedirect, sentToOwnDomain } from "./app-address";
import { budgetReachedPage, EDGE_CPU_MS, CPU_CHARGE_MAX_MS, RETRY_MS, sendReport } from "../../platform/usage";
import { imageBytes } from "../files/images";
import { hitFrom, visitorHash } from "../analytics/analytics";
import { handleStaticSignup, withSavedForms, type SaveOldForms, type StaticSignup, type StaticSignupAnswer } from "./static-signups";
import { BLOCKED_VISIT_SAMPLE, blockedBy, blockedResponse, wasBlocked } from "./app-traffic";
import { companyDo } from "../../platform/company-region";
import { openCall, withoutKeyCookie, type OpenHooks } from "./app-open-gate";
import { OPEN_PREFIX } from "./app-open-config";

/** The company DO as the edge uses it: RPC methods of CompanyDO
 *  (company-do.ts), which hand over to CompanyApps (apps.ts). */
export interface EdgeControl {
  appEdgeRecord(app: string, env: AppEnv, known?: string): Promise<AppRecord | { unchanged: true; stamp: string }>;
  appEdgeCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode>;
  appEdgeFile(filesId: string, path: string): Promise<string | null>;
  appEdgeReport(report: EdgeReport): Promise<ReportAnswer>;
  /** A sign-up on a static site (static-signups.ts), stored in the company DO */
  appStaticSignup(app: string, env: AppEnv, signup: StaticSignup, visitor: string): Promise<StaticSignupAnswer>;
}

/** The answer (or its error), or near's when that comes first and isn't null. */
const sooner = <T>(answer: Promise<T>, near: Promise<T | null>): Promise<T> => Promise.race([answer, near.then((t) => t ?? answer)]);

export const EDGE_LIMITS = {
  /** A report that failed is sent again after these waits */
  retryMs: RETRY_MS as readonly number[],
  /** A record is used this long without asking the DO ... */
  freshMs: 2_000,
  /** ... then while the DO is asked in the background, up to this age ... */
  blockMs: 10_000,
  /** ... then requests wait for the DO's answer, at most this long: enough
   *  for one that is near, while visitors don't wait for one far away or busy
   *  (the last record serves, the answer is for the next visit) ... */
  rpcTimeoutMs: 250,
  /** ... or this long for an app with a database (a visit with the version
   *  before would restart its object on the old code) and for requests that
   *  change something ... */
  carefulWaitMs: 1_500,
  /** ... or this long when there is none to fall back on: no record at all,
   *  or one older than staleMs (a waking DO, one on another continent) */
  firstWaitMs: 10_000,
  /** A check that never answers is given up after this (the next asks again) */
  checkGiveUpMs: 30_000,
  /** When the DO doesn't answer, a record this old at most is still used */
  staleMs: 60_000,
  /** Fetching an app's code from the DO, at most this long (there is nothing
   *  to fall back on: a slow page beats a 503) */
  codeTimeoutMs: 10_000,
  /** A sandbox that threw outside the app's code is replaced, at most this often */
  reloadAfterMs: 30_000,
  /** Records kept per isolate (least recently used go first) */
  records: 2_000,
  /** Host name → company and app, kept this long (D1 isn't asked meanwhile) */
  hostMs: 10_000,
  hosts: 5_000,
  /** Static files (images decoded) and app code kept per isolate, in bytes,
   *  and the largest file kept */
  fileCacheBytes: 24 * 1024 * 1024,
  fileMaxBytes: 2 * 1024 * 1024,
  codeCacheBytes: 32 * 1024 * 1024,
  /** App code (with decrypted secrets) is kept at most this long */
  codeTtlMs: 10 * 60_000,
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

/** Memory a string takes in V8 (one byte per character when all are
 *  Latin-1, else two). */
function stringBytes(s: string): number {
  return /[^\u0000-\u00ff]/.test(s) ? s.length * 2 : s.length;
}

/** OpenPolsia couldn't serve the app right now (not the app's fault). */
const unavailable = (request?: Request) =>
  dbTroubleResponse(request ?? new Request("https://app.invalid/", { headers: { accept: "text/html" } }), "This app can't be reached right now. Please try again in a moment.");

class NoAnswer extends Error {}

/** A promise that fails after ms (the timer is cleared either way). */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new NoAnswer(`${what}: no answer within ${ms} ms`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Least recently used values up to a number of bytes; loads are shared
 *  (one per key at a time, also when the visitor it loads for leaves). */
class ByteCache<V> {
  private items = new Map<string, { value: V; bytes: number; at: number }>();
  private loading: OneAtATime<V>;
  private total = 0;
  /** ttl: an item is dropped this long after it was loaded. timeout: each
   *  caller waits this long for a load, which goes on and is still kept */
  constructor(
    private maxBytes: number,
    private maxItemBytes: number,
    private size: (v: V) => number,
    private o: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {}
  ) {
    // A second load next to a slow one makes both slower: only once the first
    // caller has given up
    this.loading = new OneAtATime(o.timeoutMs ? o.timeoutMs + 1_000 : undefined);
  }
  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }
  get(key: string): V | undefined {
    const hit = this.items.get(key);
    if (!hit) return undefined;
    if (this.o.ttlMs !== undefined && this.now() - hit.at >= this.o.ttlMs) {
      this.delete(key);
      return undefined;
    }
    this.items.delete(key);
    this.items.set(key, hit);
    return hit.value;
  }
  delete(key: string) {
    const hit = this.items.get(key);
    if (!hit) return;
    this.items.delete(key);
    this.total -= hit.bytes;
  }
  /** Drop every kept item whose key passes `test`. */
  deleteWhere(test: (key: string) => boolean) {
    for (const k of [...this.items.keys()]) if (test(k)) this.delete(k);
  }
  has(key: string): boolean {
    return this.items.has(key);
  }
  /** hold: ctx.waitUntil, for a load that comes after its caller gave up.
   *  store: whether what came is still worth keeping. */
  async load(key: string, load: () => Promise<V>, o: { hold?: (p: Promise<unknown>) => void; store?: () => boolean } = {}): Promise<V> {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const got = this.loading.get(key, () => load().then((value) => ((o.store?.() ?? true) && this.set(key, value), value)), { keep: o.hold });
    return this.o.timeoutMs ? withTimeout(got, this.o.timeoutMs, "load") : got;
  }
  private set(key: string, value: V) {
    const bytes = this.size(value);
    if (bytes > this.maxItemBytes || this.items.has(key)) return;
    this.items.set(key, { value, bytes, at: this.now() });
    this.total += bytes;
    while (this.total > this.maxBytes && this.items.size) {
      const [k, old] = this.items.entries().next().value!;
      this.items.delete(k);
      this.total -= old.bytes;
    }
  }
  get bytes(): number {
    return this.total;
  }
}

interface Batch {
  requests: number;
  /** ... of which for the company only (EdgeReport own) */
  own: number;
  /** usage.ts metrics per app environment */
  usage: Map<string, { app: string; env: AppEnv; m: Record<string, number> }>;
  logs: Map<string, { app: string; env: AppEnv; lines: CapturedLog[] }>;
  lineCount: number;
  errors: { app: string; env: AppEnv; message: string }[];
  hits: unknown[];
  /** Requests blocked by traffic rules, per app environment and rule */
  blocked: Map<string, { app: string; env: AppEnv; rule: number; n: number }>;
}

/** How AppFront runs the app on a miss (FRONT_HEADER): from the record the
 *  cache key (AppFrontProps) was made from. */
interface FrontSpec {
  v: Pick<RecordVersion, "id" | "loaderId" | "copy" | "database" | "entry" | "host" | "cpuMs" | "cpuWaits">;
  tier: AppRecord["tier"];
  full?: boolean;
}

/** An answer the cache in front never keeps (the header that wins there;
 *  viaFront takes it off again). */
function notStored(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  return out;
}

/** Whether the app asks to keep this answer. Not when it says nothing about
 *  caching (Cloudflare would keep it 2 hours), nor when it is never fresh
 *  (no-cache, max-age=0 without stale-while-revalidate): the app runs each
 *  time anyway, but Cloudflare would store it and, when the app or we fail
 *  then, give one visitor's page to another (stale-if-error, on by default). */
export function asksToBeKept(h: Headers, now = Date.now()): boolean {
  const cc = (h.get("cloudflare-cdn-cache-control") ?? h.get("cdn-cache-control") ?? h.get("cache-control") ?? "").toLowerCase();
  const seconds = (name: string): number | null => {
    const m = cc.match(new RegExp(`(?:^|[\\s,])${name}\\s*=\\s*"?(\\d+)`));
    return m ? Number(m[1]) : null;
  };
  if (seconds("stale-while-revalidate")) return true;
  if (/(^|[\s,])no-cache\s*(,|$)/.test(cc)) return false;
  const age = seconds("s-maxage") ?? seconds("max-age");
  if (age !== null) return age > 0;
  return /(^|[\s,])public\s*(,|$)/.test(cc) || Date.parse(h.get("expires") || "") > now;
}

/** A burst over the company's rate limit (APP_RATE_LIMIT). */
function tooManyAtOnce(): Response {
  const res = page(429, "Too many visits at once", "This app gets too many visits right now. Please try again in a few seconds.");
  res.headers.set("Retry-After", "10");
  return res;
}

/** Worker side: send a visit of an app to the company's DO (internal route
 *  /app-serve; the owner proxy blocks it). The company AI's bash used it
 *  for other companies' apps; nothing in src calls it now. The DO serves
 *  and counts it (CompanyApps.serveFromWorker and onServed). */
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
  const stub = companyDo(env, target.companyId);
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
  /** asked: which check brought it (they count up) */
  private records = new Map<string, { rec: AppRecord; at: number; asked: number }>();
  private checks = 0;
  private loading: OneAtATime<AppRecord>;
  /** Static files: text content, images decoded ("img" keys) */
  private files: ByteCache<string | Uint8Array<ArrayBuffer> | null>;
  /** Sandbox code and env strings per sandbox id */
  private codes: ByteCache<SandboxCode>;
  /** Sandbox ids whose sandbox threw outside the app: a suffix and when */
  private reloads = new Map<string, { n: number; at: number }>();
  private hosts = new Map<string, { target: AppTarget; at: number }>();
  private batches = new Map<string, Batch>();
  private lastFlush = new Map<string, number>();
  private timer: Promise<void> | null = null;

  constructor(private o: { now?: () => number; control?: (env: Env, companyId: string) => EdgeControl; limits?: Partial<EdgeLimits> } = {}) {
    this.limits = { ...EDGE_LIMITS, ...o.limits };
    const L = this.limits;
    this.loading = new OneAtATime(L.checkGiveUpMs);
    this.files = new ByteCache(L.fileCacheBytes, L.fileMaxBytes, (v) => (v === null ? 0 : typeof v === "string" ? stringBytes(v) : v.byteLength));
    this.codes = new ByteCache(L.codeCacheBytes, L.codeCacheBytes / 4, (c) => stringBytes(JSON.stringify(c)), { ttlMs: L.codeTtlMs, timeoutMs: L.codeTimeoutMs, now: () => this.now() });
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  /** The company DO's RPC stub (made per use: a stub belongs to the request
   *  that made it). */
  private control(env: Env, companyId: string): EdgeControl {
    if (this.o.control) return this.o.control(env, companyId);
    return companyDo(env, companyId) as unknown as EdgeControl;
  }

  /** ... as this request uses it: from near the visitor when APP_NEAR is on
   *  for the company and it isn't in the EU (region: AppTarget's, from D1;
   *  missing: not known, so the company's object). */
  private door(env: Env, ctx: ExecutionContext, { companyId, env: appEnv, region }: Pick<AppTarget, "companyId" | "env" | "region">, request: Request): EdgeControl {
    const far = this.control(env, companyId);
    if (!nearOn(env, companyId, region)) return far;
    return new NearControl(env, companyId, far as NearFar, (p) => ctx.waitUntil(p), regionOf((request as any).cf), appEnv);
  }

  /** Host name → app target, kept hostMs: the worker's D1 lookups (company
   *  slug, custom domain) leave the hot path. A removed custom domain or a
   *  deleted company stops resolving within hostMs. Redirects and errors
   *  aren't kept. While D1 has trouble (or takes longer than rpcTimeoutMs: it goes on)
   *  the last target serves until it is staleMs old, as a record does; a
   *  host without one is asked again shortly, then a 503: never a 404 or
   *  another company's app. Requests at once share one lookup, and a
   *  failed one is remembered freshMs: an overloaded D1 isn't asked once
   *  per visitor. near (host-near.ts): a target known near this visitor,
   *  for this visit only, when it is there before the lookup's answer. */
  async target(hostname: string, resolve: () => Promise<AppTarget | Response | null>, o: { request?: Request; waitUntil?: (p: Promise<unknown>) => void; near?: () => Promise<AppTarget | null> } = {}): Promise<AppTarget | Response | null> {
    const hit = this.hosts.get(hostname);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit && age < this.limits.hostMs) return hit.target;
    const stale = hit && age < this.limits.staleMs ? hit.target : null;
    // Asked a moment ago, in vain: not again for every request
    const failed = this.hostFailed.get(hostname);
    if (failed !== undefined) {
      // (what is known near the visitor doesn't need D1)
      if (this.now() < failed) return stale ?? (o.near && (await withTimeout(o.near(), this.limits.rpcTimeoutMs, "near").catch(() => null))) ?? unavailable(o.request);
      this.hostFailed.delete(hostname);
    }
    let mine = false;
    let own: AppTarget | Response | null | undefined;
    const ask = async () => ((mine = true), (own = await (stale ? resolve() : retryRead(resolve))));
    const lookup = this.hostLookups.get(hostname, ask, { keep: o.waitUntil, settled: (r) => this.hostAnswered(hostname, r, !stale) });
    let t: AppTarget | Response | null;
    try {
      t = await withTimeout(o.near ? sooner(lookup, o.near()) : lookup, stale ? this.limits.rpcTimeoutMs : this.limits.firstWaitMs, "host lookup");
    } catch (e) {
      const late = e instanceof NoAnswer;
      if (!stale && !late && !isDbTrouble(e)) throw e;
      // (a lookup that hangs is as good as a failed one; one that is only
      // slower than a visitor waits with a target at hand goes on)
      if (late && !stale) this.noteHostFailed(hostname);
      if (mine && !(late && stale)) console.error("app edge: host not looked up", hostname, stale ? "(the last target serves)" : "", String(e).slice(0, 200));
      return stale ?? unavailable(o.request);
    }
    // A redirect keeps the path of the request it was made for
    return t instanceof Response && t !== own ? resolve() : t;
  }

  private hostLookups = new OneAtATime<AppTarget | Response | null>();
  private hostFailed = new Map<string, number>();

  private noteHostFailed(hostname: string) {
    if (this.hostFailed.size >= this.limits.hosts) this.hostFailed.clear();
    this.hostFailed.set(hostname, this.now() + this.limits.freshMs);
  }

  /** The answer of a lookup, kept when it comes, also when nobody waits for
   *  it anymore. A name that no longer is an app's, or now redirects, loses
   *  its last target: D1 failing later can't bring it back. */
  private hostAnswered(hostname: string, r: { value: AppTarget | Response | null } | { error: unknown }, first: boolean) {
    // (a bug of ours stays an error, unless a last target serves)
    if ("error" in r) {
      if (!first || isDbTrouble(r.error)) this.noteHostFailed(hostname);
      return;
    }
    const t = r.value;
    this.hosts.delete(hostname);
    this.hostFailed.delete(hostname);
    if (!t || t instanceof Response) return;
    this.hosts.set(hostname, { target: t, at: this.now() });
    while (this.hosts.size > this.limits.hosts) this.hosts.delete(this.hosts.keys().next().value!);
  }

  /** The record of one app environment (see the top of this file): fresh
   *  from memory, then stale while the DO is asked in the background, and
   *  only when it is older than blockMs waited for, shortly; the last record
   *  serves until staleMs, after that (or without one) the wait is long. */
  async record(control: EdgeControl, companyId: string, app: string, env: AppEnv, waitUntil?: (p: Promise<unknown>) => void, method = "GET"): Promise<AppRecord> {
    const key = companyId + SEP + app + SEP + env;
    const hit = this.records.get(key);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit && age < this.limits.freshMs) return hit.rec;
    const check = this.check(control, key, app, env, hit);
    // The check goes on (and its answer is kept) even when this request
    // stops waiting for it
    const bg = check.catch((e) => console.error("app edge: record check failed", String(e).slice(0, 200)));
    waitUntil?.(bg);
    const near = control instanceof NearControl;
    if (hit && age < this.limits.blockMs && !near) return hit.rec;
    // Too old to fall back on: as good as none, so it gets the long wait
    const usable = hit && age < this.limits.staleMs;
    const careful = age >= this.limits.blockMs && (hit?.rec.version?.database || (method !== "GET" && method !== "HEAD"));
    try {
      return await withTimeout(check, !usable ? this.limits.firstWaitMs : careful ? this.limits.carefulWaitMs : this.limits.rpcTimeoutMs, "record check");
    } catch (e) {
      if (usable) {
        // (only slower than this visitor waits: it goes on, nothing failed)
        if (!(e instanceof NoAnswer)) console.error("app edge: record check failed, using the last one", String(e).slice(0, 200));
        return hit.rec;
      }
      throw e;
    }
  }

  /** Ask the DO about one record (one question per key at a time). */
  private check(control: EdgeControl, key: string, app: string, env: AppEnv, hit: { rec: AppRecord } | undefined): Promise<AppRecord> {
    // The answer is stored when it comes, however late; a check that never
    // answers stops blocking new checks after checkGiveUpMs
    return this.loading.get(key, async () => {
      const asked = ++this.checks;
      const got = control instanceof NearControl ? await control.record(app, env, hit?.rec) : await control.appEdgeRecord(app, env, hit?.rec.stamp);
      let rec = (got as { unchanged?: boolean }).unchanged && hit ? hit.rec : (got as AppRecord);
      // (the same record, maybe with a later number: app-region.ts)
      const { n } = got as { n?: number };
      if (n !== undefined && rec === hit?.rec) rec = { ...rec, n } as AppRecord;
      // Asked before the one at hand, answered after it: that one is newer
      const now = this.records.get(key);
      if (now && now.asked > asked) return now.rec;
      this.records.delete(key);
      this.records.set(key, { rec, at: this.now(), asked });
      while (this.records.size > this.limits.records) this.records.delete(this.records.keys().next().value!);
      return rec;
    });
  }

  /** One file of a version (immutable per filesId), from memory or the DO. */
  private async file(control: EdgeControl, companyId: string, v: RecordVersion, path: string): Promise<string | null> {
    const got = await this.files.load(companyId + SEP + v.filesId + SEP + path, async () => {
      const c = await control.appEdgeFile(v.filesId, path);
      return typeof c === "string" ? c : null;
    });
    return typeof got === "string" ? got : null;
  }

  /** An image file's bytes, decoded once and kept (not its base64 text). */
  private async image(control: EdgeControl, companyId: string, v: RecordVersion, path: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const got = await this.files.load("img" + SEP + companyId + SEP + v.filesId + SEP + path, async () => {
      const c = await control.appEdgeFile(v.filesId, path);
      return typeof c === "string" ? imageBytes(c) : null;
    });
    return got instanceof Uint8Array ? got : null;
  }

  /** The version's sandbox (Worker Loader) answers. Its code is in hand
   *  before LOADER.get, so the callback can't fail (see the top). */
  private async run(env: Env, ctx: ExecutionContext, control: EdgeControl, target: AppTarget, rec: AppRecord, request: Request, timing?: Timing): Promise<Response> {
    // The company's monthly budget is reached: no app code runs
    if (rec.budget) return budgetReachedPage(rec.budget);
    const v = rec.version;
    if (!v?.loaderId) throw new NotTheApp("This app can't run at the edge.");
    const { companyId, app } = target;
    const appEnv = target.env;
    const host = v.host;
    // A class App: its object "main" answers, on its AppHost (app-host.ts);
    // with "entry": "default" the default export below (env.OBJECTS.App)
    if (v.database && v.entry !== "default") {
      if (!host) throw new NotTheApp("This app's object isn't set up.");
      const spec: HostSpec = { companyId, app, key: host.key, env: appEnv, incarnation: host.incarnation, ...(host.region ? { region: host.region } : {}), cls: MAIN_CLASS, name: MAIN_OBJECT, versionId: v.id, loaderId: v.loaderId, ...(v.copy ? { copy: v.copy } : {}), tier: rec.tier, ...cpuPart(v), classes: host.classes, ...(host.stores ? { stores: host.stores } : {}), mode: rec.full ? "full" : "", open: true };
      try {
        return await hostStub(env, spec, MAIN_CLASS, MAIN_OBJECT).fetch(withSpec(request, spec));
      } catch (e) {
        // The AppHost answers the app's own errors as responses: a throw is
        // OpenPolsia's (overloaded, unreachable)
        throw new NotTheApp(`The app's object couldn't be reached: ${String((e as Error)?.message || e).slice(0, 200)}`);
      }
    }
    if (!env.LOADER) throw new NotTheApp("Worker apps aren't available here (no LOADER binding).");
    const base = v.loaderId;
    let code: SandboxCode;
    try {
      // Another version since this load began, or seen just now: this one's
      // code (and secrets) isn't kept. An older record says nothing: a miss
      // of the cache in front (front) runs without asking for one
      const began = this.now();
      const current = () => {
        const r = this.records.get(companyId + SEP + app + SEP + appEnv);
        return !r || r.rec.version?.loaderId === base || (r.at < began && this.now() - r.at >= this.limits.blockMs);
      };
      code = await this.codes.load(
        base,
        async () => {
          const c = await (control instanceof NearControl ? control.code(app, appEnv, v) : control.appEdgeCode(app, appEnv, v.id));
          // A newer sandbox of this app environment: the older ones' code
          // (and secrets) go (sandbox ids start with company:app:env:)
          const prefix = `${companyId}:${app}:${appEnv}:`;
          if (current()) this.codes.deleteWhere((k) => k !== base && k.startsWith(prefix));
          return c;
        },
        { hold: (p) => ctx.waitUntil(p), store: current }
      );
    } catch (e) {
      throw new NotTheApp(`The app's code couldn't be fetched: ${String((e as Error)?.message || e).slice(0, 200)}`);
    }
    if (timing) {
      timing.step("code", control instanceof NearControl ? control.from.code : undefined);
      timing.ran = true;
      // Only in preview: a wrapper that tells its times gives the app a new
      // env per visit, and live apps may keep things by env or env.DB
      timing.asked = appEnv === "preview";
      if (timing.asked) {
        const headers = new Headers(request.headers);
        headers.set(TIMING_HEADER, "1");
        request = new Request(request, { headers });
      }
    }
    const reload = this.reloads.get(base);
    const id = reload ? `${base}:reload${reload.n}` : base;
    // Durable Object classes it exports: env.OBJECTS (their AppHosts)
    const objects = host && host.classes.length ? { companyId, app, key: host.key, env: appEnv, incarnation: host.incarnation, ...(host.region ? { region: host.region } : {}), versionId: v.id, loaderId: v.loaderId, tier: rec.tier, ...cpuPart(v), classes: host.classes, ...(host.stores ? { stores: host.stores } : {}), mode: rec.full ? ("full" as const) : ("" as const) } : undefined;
    const worker = env.LOADER.get(id, () => {
      if (timing) timing.loaded = true;
      return withBindings(code, sandboxBindings((ctx as any).exports, !!env.FILES, { companyId, app, env: appEnv, tier: rec.tier, region: host ? (host.region ?? null) : undefined }, objects, { tail: true, cpu: v }), v);
    });
    const cpu = await runCpu(env, companyId, cpuPart(v));
    try {
      return await worker.getEntrypoint(null, { limits: runLimits(cpu) }).fetch(request);
    } catch (e) {
      // Stopped at a limit: it loaded and ran
      const stop = plainStop(e, cpu);
      if (stop !== e) throw stop;
      // Thrown outside the app's own code (the wrapper reports the app's
      // exceptions as a response): maybe a load that failed, which the
      // loader would keep for this id. Next time a fresh sandbox, at most
      // once per reloadAfterMs.
      if (!reload || this.now() - reload.at >= this.limits.reloadAfterMs) {
        this.reloads.set(base, { n: (reload?.n || 0) + 1, at: this.now() });
        if (this.reloads.size > this.limits.records) this.reloads.delete(this.reloads.keys().next().value!);
      }
      throw e;
    }
  }

  /** The cache in front for this request (app-front.ts), or null: the app
   *  has none, or the request goes straight to it: a write, a WebSocket, a
   *  Range (an app that streams parts of a file answers those itself), or
   *  a visitor who says who they are: signed in through our sign-in, or an
   *  Authorization header (Cloudflare would share an answer to one that
   *  says public, s-maxage or must-revalidate). */
  private frontOf(rec: AppRecord, request: Request, ctx: ExecutionContext, target: AppTarget): Fetcher | null {
    const v = rec.version;
    const AppFront = ((ctx as any).exports as SandboxExports | undefined)?.AppFront;
    // (Open Access: every call is counted and its answer may be the caller's own)
    if (!v?.cache || !v.loaderId || rec.budget || target.trial || !AppFront || v.open) return null;
    if (request.method !== "GET" && request.method !== "HEAD") return null;
    const h = request.headers;
    if (h.has("upgrade") || h.has("range") || h.has("authorization") || (h.get("cookie") || "").includes(APP_SESSION_COOKIE + "=")) return null;
    const props: AppFrontProps = {
      companyId: target.companyId,
      app: target.app,
      env: target.env,
      incarnation: v.host?.incarnation || "",
      host: new URL(request.url).host,
      version: v.cache.crossVersion ? "any" : v.loaderId,
      gen: v.cache.gen
    };
    return AppFront({ props });
  }

  private async viaFront(front: Fetcher, rec: AppRecord, request: Request): Promise<Response> {
    const v = rec.version!;
    const spec: FrontSpec = { v: { id: v.id, loaderId: v.loaderId, ...(v.copy ? { copy: v.copy } : {}), database: v.database, ...(v.entry ? { entry: v.entry } : {}), host: v.host, ...cpuPart(v) }, tier: rec.tier, ...(rec.full ? { full: true } : {}) };
    const headers = new Headers(request.headers);
    headers.set(FRONT_HEADER, JSON.stringify(spec));
    const res = await front.fetch(new Request(request.url, { method: request.method, headers, redirect: "manual" }));
    const out = new Response(res.body, res);
    out.headers.delete("Cloudflare-CDN-Cache-Control");
    return out;
  }

  /** A miss of the cache in front (AppFront): the app answers, and what it
   *  answers may be stored. Its console lines and errors are reported from
   *  here: in the answer, every hit would report them again. */
  async front(request: Request, env: Env, ctx: ExecutionContext, p: AppFrontProps): Promise<Response> {
    const spec = JSON.parse(request.headers.get(FRONT_HEADER) || "null") as FrontSpec | null;
    if (!spec || !p?.companyId) return notStored(unavailable(request));
    if (!(await this.rateOk(env, p.companyId))) return notStored(tooManyAtOnce());
    // (the region: the record's, which the company's object made)
    const target: AppTarget = { companyId: p.companyId, slug: "", app: p.app, env: p.env, via: "app-host", ...(spec.v.host ? { region: spec.v.host.region ?? null } : {}) };
    const rec = { tier: spec.tier, full: spec.full, version: spec.v } as AppRecord;
    const req = visitorRequest(request, request.url);
    const lines: CapturedLog[] = [];
    let error: string | undefined;
    let res: Response;
    try {
      const got = await runCaptured(() => this.run(env, ctx, this.door(env, ctx, target, request), target, rec, req), req, lines);
      res = adjustHeaders(got);
      // One with a cookie isn't stored: adjustHeaders may have taken its
      // cookie off, so it is said here. A 304 is about the stored answer,
      // which keeps its own headers
      if ((got.status !== 304 && !asksToBeKept(got.headers)) || got.headers.has("set-cookie")) res = notStored(res);
    } catch (e) {
      if (e instanceof NotTheApp) {
        console.error("app front: not served", p.companyId, p.app, String(e).slice(0, 200));
        return notStored(unavailable(request));
      }
      error = String((e as Error)?.stack || (e as Error)?.message || e);
      res = notStored(appErrorPage());
      res.headers.set(FRONT_CRASHED, "1");
    }
    // The request line is the visit's own (AppEdge.serve)
    const own = lines.filter((l) => l.level !== "request");
    if (own.length || error !== undefined) {
      const b = this.batch(p.companyId);
      this.keepLines(b, p.app, p.env, own, error);
      const sent = this.due(env, p.companyId, b, error !== undefined);
      if (sent) ctx.waitUntil(sent);
    }
    return res;
  }

  /** old-forms.ts, which entry.ts loads behind late() (this file can't) */
  saveOldForms: SaveOldForms = async (html) => html;
  /** Open Access (app-open-gate.ts): the 402 and an agent's top-up, and the
   *  pages under /.firmkit/ (app-open-pages.ts), which entry.ts loads behind late() */
  openHooks: OpenHooks | null = null;
  openPages: ((request: Request, env: Env, ctx: ExecutionContext, target: AppTarget, rec: AppRecord) => Promise<Response>) | null = null;

  /** A visit to a company app (worker.ts, after the host was resolved;
   *  began: when the request came; fresh: as the first of this server,
   *  fresh-server.ts). How long it took is noted (app-visits.ts). */
  async serve(request: Request, env: Env, ctx: ExecutionContext, target: AppTarget, began = this.now(), fresh?: boolean): Promise<Response> {
    const timing = new Timing(() => this.now(), began);
    timing.step("host");
    const answered = await this.answer(request, env, ctx, target, timing);
    // One of the app's users' own domains: no sign-in cookie is set there either
    const res = target.usersDomain ? withoutAuthCookies(answered) : answered;
    // A blocked request: 1 in BLOCKED_VISIT_SAMPLE (a bot can send millions)
    if (!wasBlocked(res) || Math.random() < 1 / BLOCKED_VISIT_SAMPLE) noteVisit(env, target, timing, request, res, fresh);
    return res;
  }

  private async answer(request: Request, env: Env, ctx: ExecutionContext, target: AppTarget, timing: Timing): Promise<Response> {
    // One of the app's users' own domains: no sign-in there (app-serve.ts)
    if (target.usersDomain) {
      const kept = usersDomainRequest(request);
      if (kept instanceof Response) return kept;
      request = kept;
    }
    // An openpolsia.app address whose live app has an active own domain:
    // that domain is its only address (app-address.ts)
    if (target.ownHost && target.env === "production" && sentToOwnDomain(request)) return ownDomainRedirect(request, target.ownHost, "production", target.twin);
    const control = this.door(env, ctx, target, request);
    let rec: AppRecord;
    try {
      rec = await this.record(control, target.companyId, target.app, target.env, (p) => ctx.waitUntil(p), request.method);
    } catch (e) {
      console.error("app edge: no record", target.companyId, target.app, String(e).slice(0, 200));
      return unavailable(request);
    }
    timing.step("record", control instanceof NearControl ? control.from.record : undefined);
    if (rec.version) timing.version = rec.version;
    const url = new URL(request.url);
    const gate = visitGate(rec, { url, method: request.method, via: target.via, token: target.token, noindex: target.noindex });
    if ("response" in gate) return gate.response;
    // Through the catch-all's edge worker, request.cf is the edge's: the
    // visitor's country came signed (edge-forward.ts)
    const country = String(forwardedCountry(request) ?? ((request as any).cf?.country || ""));
    // The app's traffic rules (app-traffic.ts): before anything of the app runs
    // (rules that can't be read never stop the app: not matched)
    let rule = 0;
    try {
      rule = blockedBy(rec.version?.block, { headers: request.headers, path: url.pathname, country, ip: request.headers.get("cf-connecting-ip") || "" });
    } catch (e) {
      console.error("app edge: traffic rules not read", target.companyId, target.app, String(e).slice(0, 200));
    }
    if (rule) {
      const sent = this.noteBlocked(env, target, rule);
      if (sent) ctx.waitUntil(sent.catch((e) => console.error("app edge: block not counted", String(e).slice(0, 200))));
      return blockedResponse(rule);
    }
    // An unclaimed agent trial's preview (its token checked): the
    // platform's interstitial before the first page view on this host
    if (target.trial) {
      const stop = await trialInterstitial(request, onTrialSitesDomain(url.hostname) ? BRANDS.firmkit.name : (appsBrandOf(url.hostname) || DEFAULT_BRAND).name, env.BETTER_AUTH_SECRET || "");
      if (stop) return stop;
    }
    // The secret preview link of an app with an active preview domain: one
    // preview address, so it goes there (after the token was checked, so a
    // wrong token still looks like no app at all)
    if (target.ownHost && sentToOwnDomain(request)) return ownDomainRedirect(request, target.ownHost, target.env, target.twin);
    // App Provenance: the platform owns this path on every app host; the app never sees it
    if (url.pathname === PROVENANCE_WELL_KNOWN) return provenanceWellKnown(provenanceUrl(rec.version, target.env, url.hostname));
    if (gate.counted && rec.overLimit) return tooManyVisits();
    // Open Access ("open", app-open-gate.ts): its pages, then every call to the code counted
    const open = rec.version?.kind === "worker" && rec.version.open && !rec.budget ? rec.version : null;
    if (open && url.pathname.startsWith(OPEN_PREFIX) && this.openPages) return this.openPages(request, env, ctx, target, rec);
    // Bursts: a per-company limit on requests that run app code
    // (with a cache in front: only what isn't answered by it, front below)
    const cached = this.frontOf(rec, request, ctx, target);
    if (gate.counted && !rec.budget && !cached && !(await this.rateOk(env, target.companyId))) return tooManyAtOnce();
    const appRequest = visitorRequest(request, request.url);
    // The helper makes no session or sign-in link there (since r35; app-serve.ts)
    if (target.usersDomain) appRequest.headers.set(USERS_DOMAIN_HEADER, "1");
    let out: ServeOutcome;
    let crashed = false;
    // Whether the cache in front was asked (an image of the app isn't)
    let front = false;
    const started = this.now();
    // Search engines (app-seo.ts): the app's canonical address, noindex
    const noindex = isNoindex(rec, target.noindex);
    const seo: SeoContext = {
      origin: (target.env === "production" && target.canonical) || url.origin,
      noindex,
      indexNowKey: () => this.indexNowKey(target.companyId, env.BETTER_AUTH_SECRET || "")
    };
    try {
      out = await serveRecord(
        rec,
        appRequest,
        {
          file: (v, path) => this.file(control, target.companyId, v, path).finally(() => timing.step("file")),
          image: (v, path) => this.image(control, target.companyId, v, path).finally(() => timing.step("file")),
          run: async (req) => {
            const go = async (req: Request) => {
              if (!cached) return this.run(env, ctx, control, target, rec, req, timing).finally(() => timing.step("run"));
              front = true;
              const res = await this.viaFront(cached, rec, req).finally(() => timing.step("front"));
              crashed = res.headers.has(FRONT_CRASHED);
              return res;
            };
            // (without "open", a key cookie it left behind never reaches the app)
            return open ? openCall(env, target, open, request, req, go, this.openHooks, (o) => (timing.open = o)) : go(withoutKeyCookie(req));
          },
          forms: (html, page) => withSavedForms(this.saveOldForms, html, page),
          signup: (req) =>
            handleStaticSignup(req, {
              env,
              companyId: target.companyId,
              app: target.app,
              appEnv: target.env,
              store: (s, visitor) => control.appStaticSignup(target.app, target.env, s, visitor)
            })
        },
        seo
      );
    } catch (e) {
      // A file or the app's code couldn't be read from the DO: OpenPolsia's
      // failure, not the app's (no lastError, no failure metric)
      console.error("app edge: not served", target.companyId, target.app, String(e).slice(0, 200));
      return unavailable(request);
    }
    // (a live app with "source": "public": Link rel="provenance" to its signed statement, app-provenance.ts)
    let response = adjustHeaders(out.response, noindex ? { "X-Robots-Tag": "noindex, nofollow" } : {}, provenanceUrl(rec.version, target.env, url.hostname));
    if (timing.asked) timing.sandbox(out.response.headers.get(TIMING_HEADER));
    // A preview's answer says where its time went (app-timing.ts)
    if (target.env === "preview" && response.status !== 101) response.headers.append("Server-Timing", timing.header());
    // Another address of a live app (the other brand's host, a request not
    // sent on to the own domain): which one counts
    if (target.env === "production" && !noindex) response = withCanonical(response, target.canonical, url);
    // An unclaimed agent trial's preview: its strict policy (app-serve.ts)
    if (target.trial) response = withTrialGuard(response);
    // CPU: a stateless worker's real CPU comes from its trace (AppTail);
    // without a tail, its wall time to the end of its body, charged at most
    // CPU_CHARGE_MAX_MS (wall time is mostly waiting); anything else (files,
    // a request passed on to an AppHost, this worker's own part) estimated
    const ran = out.kind === "worker" && (!rec.version?.database || rec.version.entry === "default") && !rec.budget && !tracedCpu((ctx as any).exports);
    const cpuMs = ran ? Math.min(Math.max(this.now() - started, 1), CPU_CHARGE_MAX_MS) : EDGE_CPU_MS;
    if (ran && cpuMs < CPU_CHARGE_MAX_MS && response.body && response.status !== 101) {
      const { readable, writable } = new TransformStream();
      const sent = response.body.pipeTo(writable).catch(() => {});
      response = new Response(readable, response);
      // Waited for at most until the charge can't grow anymore
      const capped = new Promise<void>((r) => setTimeout(r, Math.max(0, CPU_CHARGE_MAX_MS - (this.now() - started))));
      ctx.waitUntil(
        Promise.race([sent, capped])
          .then(() => {
            const more = Math.min(Math.max(this.now() - started, 1), CPU_CHARGE_MAX_MS) - cpuMs;
            if (more > 0) return this.meter(env, target, { cpu_ms: more });
          })
          .catch((e) => console.error("app edge: not metered", String(e).slice(0, 200)))
      );
    }
    ctx.waitUntil(
      this.after(env, target, { counted: gate.counted, shared: gate.shared, out, request: appRequest, response, country, cpuMs, crashed, front }).catch((e) =>
        console.error("app edge: not counted", String(e).slice(0, 200))
      )
    );
    return response;
  }

  /** The company's batch, waiting to be sent. */
  private batch(companyId: string): Batch {
    let b = this.batches.get(companyId);
    if (!b) this.batches.set(companyId, (b = { requests: 0, own: 0, usage: new Map(), logs: new Map(), lineCount: 0, errors: [], hits: [], blocked: new Map() }));
    return b;
  }

  /** After the response: count, keep the lines, the error and the hit in
   *  the company's batch, and send it when it is due. */
  private async after(
    env: Env,
    target: AppTarget,
    s: { counted: boolean; shared?: boolean; out: ServeOutcome; request: Request; response: Response; country: string; cpuMs?: number; crashed?: boolean; front?: boolean }
  ): Promise<void> {
    const { companyId, app } = target;
    const appEnv = target.env;
    const hit = hitFrom(s.request, s.response, app, appEnv, { exception: s.out.exception || s.crashed, country: s.country });
    if (hit?.view) hit.visitor = await visitorHash(s.request, companyId, env.BETTER_AUTH_SECRET || "");
    // Synchronous from here: the batch can't be sent in between
    const b = this.batch(companyId);
    if (s.counted) b.requests++;
    if (s.counted && s.shared === false) b.own++;
    const uk = app + SEP + appEnv;
    let u = b.usage.get(uk);
    if (!u) b.usage.set(uk, (u = { app, env: appEnv, m: { requests: 0, cpu_ms: 0 } }));
    // The cache in front is an entrypoint of its own: a request more
    u.m.requests += s.front ? 2 : 1;
    u.m.cpu_ms += s.cpuMs ?? EDGE_CPU_MS;
    this.keepLines(b, app, appEnv, s.out.lines, s.out.exception ? s.out.error || "Error" : undefined);
    if (hit) b.hits.push(hit);
    return this.due(env, companyId, b, !!s.out.exception);
  }

  /** Log lines and an error of an app into the company's batch. */
  private keepLines(b: Batch, app: string, appEnv: AppEnv, lines: CapturedLog[], error?: string) {
    if (lines.length) {
      const k = app + SEP + appEnv;
      let g = b.logs.get(k);
      if (!g) b.logs.set(k, (g = { app, env: appEnv, lines: [] }));
      g.lines.push(...lines);
      b.lineCount += lines.length;
      // Too many waiting: the oldest lines go
      while (b.lineCount > this.limits.maxLines) {
        const first = [...b.logs.values()].find((x) => x.lines.length)!;
        first.lines.shift();
        b.lineCount--;
      }
    }
    if (error !== undefined) {
      b.errors.push({ app, env: appEnv, message: String(error).slice(0, 4000) });
      if (b.errors.length > this.limits.maxErrors) b.errors.shift();
    }
  }

  /** A run Cloudflare stopped after its answer had begun (app-tail.ts): the
   *  visitor's page was cut off and nobody here saw an error, so its line
   *  comes from the trace. */
  cutOff(env: Env, p: { companyId: string; app: string; env: AppEnv }, text: string): Promise<void> | undefined {
    const b = this.batch(p.companyId);
    this.keepLines(b, p.app, p.env, [{ at: this.now(), level: "exception", text }], text);
    return this.due(env, p.companyId, b, true);
  }

  /** A request the app's traffic rules blocked: its rule's count, and one
   *  Workers request with no app CPU (EDGE_CPU_MS, as a file or the budget
   *  page). Not toward the daily visit limit, no hit, no log line. */
  private noteBlocked(env: Env, target: AppTarget, rule: number): Promise<void> | undefined {
    const b = this.batch(target.companyId);
    const k = target.app + SEP + target.env + SEP + rule;
    const c = b.blocked.get(k);
    if (c) c.n++;
    else b.blocked.set(k, { app: target.app, env: target.env, rule, n: 1 });
    return this.meter(env, target, { requests: 1, cpu_ms: EDGE_CPU_MS });
  }

  /** More usage for an app environment's batch (the rest of a response
   *  body's time). */
  private meter(env: Env, target: AppTarget, m: Record<string, number>): Promise<void> | undefined {
    const { companyId, app } = target;
    const b = this.batch(companyId);
    const uk = app + SEP + target.env;
    let u = b.usage.get(uk);
    if (!u) b.usage.set(uk, (u = { app, env: target.env, m: {} }));
    for (const [k, v] of Object.entries(m)) u.m[k] = (u.m[k] || 0) + v;
    return this.due(env, companyId, b, false);
  }

  /** Send the company's batch now when it is full (or after an error),
   *  else within flushMs. */
  private due(env: Env, companyId: string, b: Batch, error: boolean): Promise<void> | undefined {
    const L = this.limits;
    const full = b.requests >= L.flushRequests || b.lineCount >= L.flushLines || b.hits.length >= L.flushHits;
    const urgent = error && this.now() - (this.lastFlush.get(companyId) || 0) >= L.errorFlushGapMs;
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

  /** Send one company's batch (RPC edgeReport; sendReport tries again). */
  async flush(env: Env, companyId: string): Promise<void> {
    const b = this.batches.get(companyId);
    if (!b) return;
    this.batches.delete(companyId);
    if (this.lastFlush.size > this.limits.hosts) this.lastFlush.clear();
    this.lastFlush.set(companyId, this.now());
    const report: EdgeReport = {
      requests: b.requests,
      ...(b.own ? { own: b.own } : {}),
      logs: [...b.logs.values()].filter((g) => g.lines.length),
      errors: b.errors,
      hits: b.hits,
      usage: [...b.usage.values()],
      ...(b.blocked.size ? { blocked: [...b.blocked.values()] } : {})
    };
    if (!report.requests && !report.logs.length && !report.errors.length && !report.hits.length && !report.usage!.length && !report.blocked) return;
    try {
      const r = await sendReport(() => this.control(env, companyId), report, this.limits.retryMs);
      // The limit and the budget as the DO counts them now, for this
      // isolate's records of the company at once (their stamps then differ
      // from the DO's, so the next check brings the whole record)
      for (const [key, c] of this.records) {
        if (!key.startsWith(companyId + SEP)) continue;
        c.rec.overLimit = !!r?.overLimit;
        if (r?.budget) c.rec.budget = r.budget;
        else delete c.rec.budget;
      }
    } catch (e) {
      console.error("app edge: report lost", companyId, String(e).slice(0, 200));
    }
  }

  /** The company's IndexNow key (app-seo.ts), kept per isolate. */
  private keys = new Map<string, Promise<string>>();
  private indexNowKey(companyId: string, secret: string): Promise<string> {
    let k = this.keys.get(companyId);
    if (!k) {
      if (this.keys.size >= this.limits.hosts) this.keys.clear();
      this.keys.set(companyId, (k = indexNowKey(companyId, secret)));
    }
    return k;
  }

  /** The company's burst limit (APP_RATE): true when this request may run
   *  app code. Without the binding, or when it fails, it may. */
  private async rateOk(env: Env, companyId: string): Promise<boolean> {
    if (!env.APP_RATE) return true;
    try {
      return (await env.APP_RATE.limit({ key: companyId })).success !== false;
    } catch {
      return true;
    }
  }

  /** Send every waiting batch. */
  async flushAll(env: Env): Promise<void> {
    await Promise.all([...this.batches.keys()].map((id) => this.flush(env, id)));
  }
}

/** This isolate's edge (worker.ts). */
export const appEdge = new AppEdge();
