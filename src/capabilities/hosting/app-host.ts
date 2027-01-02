// Durable Objects for apps (phase 2 of the app runtime). A worker app's
// exported Durable Object classes (class App, and any others: Room,
// Counter, ...) run as real Durable Objects: every object is its own
// AppHost, a Durable Object of OpenPolsia named
// `${companyId}:${appKey}:${env}:${class}:${name}`, holding exactly ONE
// facet, "obj": the app's class, loaded with the Worker Loader, with its own
// SQLite database (and key-value storage), its own memory, alarms and
// WebSockets. Before, an app's database was a facet of the company DO, so
// one DO carried all of a company's app traffic (~600-750 requests a second
// in all) and failed requests once more than 10 app sandboxes were busy in
// it (PR #67). Now each object does ~1,000 requests a second and more
// objects add capacity.
//
//   visitor ─ edge (app-edge.ts) ─ AppHost App:"main" ─ facet (class App)
//   company DO (crons, scripts, queries, testApp, webhooks) ─ AppHost ─ facet
//   the app: env.OBJECTS.Room.get("room-42").fetch(...) / .anyMethod(...)
//            ─ AppObjects (this worker) ─ AppHost Room:"room-42" ─ facet
//
// Who may call: only OpenPolsia's code holds the APP_HOST binding (the
// edge, the company DO, and AppObjects below, whose props the app can't
// change: its own company, app and environment). Each request says which
// object it is for and which sandbox to run (HostSpec, app-serve.ts). The
// first time, the AppHost registers with the company DO (appObjectRegister:
// the object limits, APP_OBJECT_LIMITS) and keeps who it is; a request for
// another identity is refused. A newer incarnation of the app (deleted and
// made again) is registered with the company DO first (a stale request of
// the old one is refused there) and only then wipes the old data; if that
// delete fails, the new incarnation doesn't get the object. destroy() (a
// sweep after a delete) wipes only its own incarnation.
//
// The sandbox: its code and env strings come from the company DO
// (appHostCode) before LOADER.get, once per sandbox id and AppHost (the
// loader keeps a callback that failed). The bindings are made here:
// env.FILES, the fetch gateway and env.OBJECTS (as __OBJECTS; the wrapper
// in app-runtime.ts makes env.OBJECTS of it). A running facet keeps the
// class it started with, so a new sandbox id (a deploy, a replaced secret,
// a plan change) restarts it; while an app script runs, other requests use
// the script's sandbox (the same app code plus the script). KV namespaces
// and D1 databases run in a small sandbox without the app (app-stores.ts):
// no code to fetch, and a deploy doesn't restart them.
//
// What a facet can do was checked on Cloudflare (prototypes/facet-check):
// memory, blockConcurrencyWhile, the key-value API next to SQL, RPC methods
// and WebSockets (also the Hibernation API) work. Alarms don't ("Facets
// currently cannot set alarms"), so the wrapper sends setAlarm/getAlarm/
// deleteAlarm here (alarmOp): this AppHost sets its own alarm and, when it
// fires, calls the object's alarm(info) through the wrapper; an error is
// thrown again, so Cloudflare retries it as it would any alarm. An alarm that
// can't run now (app turned off, no plan) comes back
// an hour later; a deleted app's alarm is dropped.
//
// Limits: the wrapper refuses writes over the object's soft limit and
// everything over the hard one (APP_OBJECT_LIMITS: free 10 MB, paid 10 GB),
// for every way in (its write guard on SQL and the key-value API). Each
// request, method call and alarm carries a mode (modeOf): "ro" for objects
// other than App "main" on the free plan (after a downgrade: kept, can be
// read, not written), "full" when the company's objects are over their
// total (only deleting works). Load shedding: more than maxInFlight
// requests waiting in one object get a 503 at once (with Retry-After)
// instead of queueing for seconds. The database size goes to the company
// DO when it moved by 64 KB or crossed a limit (appObjectSize). Requests
// and calls through env.OBJECTS have their log lines captured here and sent
// to the company DO in batches; for every other request the caller captures
// them (the edge, the company DO).
//
// A move's own operations (quiet: app-move-steps.ts objectRequest, its
// alarm reads and sets, and an alarm the object sets meanwhile) call the
// company DO back for nothing: the move registered the object already
// (registered), and it counts the operation's usage and notes the size
// from the answer itself. A call back is one hop deeper than the move's
// call, and the move makes thousands of them in a row: Cloudflare refused
// them at its subrequest depth limit (app-move-job.ts DEPTH).

import { firstHere } from "../../platform/fresh-server";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import {
  APP_OBJECT_LIMITS,
  MAIN_CLASS,
  MAIN_OBJECT,
  HOST_SPEC_HEADER,
  validObjectName,
  validClassName,
  hostName,
  sandboxBindings,
  withBindings,
  withoutHeaders,
  runCaptured,
  page,
  type AppEnv,
  type AppWorker,
  type CapturedLog,
  type EdgeReport,
  type ReportAnswer,
  plainStop,
  FREE_REFUSED,
  isWebSocketRequest,
  type HostSpec,
  type ObjectsProps,
  type SandboxCode,
  type SandboxExports
} from "./app-serve";
import { CALLER_HEADER, DB_BYTES_HEADER, USAGE_HEADER, OP_HEADER, USERS_DOMAIN_HEADER, LOG_HEADER, EXC_HEADER, SIGNUP_HEADER, OBJECT_HEADER, OBJECT_TARGET_HEADER, OBJECT_MODE_HEADER, MOVE_COUNTS_OP, MOVE_EXPORT_OP, QUEUE_CLASS, KV_CLASS, D1_CLASS } from "./runtime-api";
import { decodeHeaderText, parseLogHeader } from "./app-logs";
import { storeSandbox } from "./app-stores";
import { codeId, nearCode, nearOn, type BuiltCode } from "./app-copies";
import { budgetReachedPage, dayOf, usageCost, type UsageAmounts } from "../../platform/usage";
import { companyDo, inRegion } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

declare module "../../platform/types" {
  interface Env {
    /** Apps' Durable Objects: one AppHost per object (app-host.ts) */
    APP_HOST?: DurableObjectNamespace;
  }
}

export const HOST_LIMITS = {
  /** Requests in one object at once before new ones get a 503 */
  maxInFlight: 100,
  /** Sandboxes' code kept per AppHost */
  codes: 4,
  /** Size reports: when the size moved by this much */
  sizeStep: 64 * 1024,
  /** Log lines of env.OBJECTS requests: sent after this long, or this many */
  logFlushMs: 5_000,
  logFlushLines: 200,
  /** Usage alone (no log lines) is sent after this long while the object
   *  is busy: every busy object reports, so not too often (the budget lags
   *  by about this much) */
  usageFlushMs: 10_000,
  /** Once the object is idle, what waits is sent at once, unless a report
   *  went less than this long ago (then after the rest of it). Cloudflare
   *  bills a Durable Object's duration while a setTimeout is pending (it
   *  can't hibernate or be evicted), so no timer outlives a request by more
   *  than this: before, every visit kept its object billed ~10 s. */
  idleFlushGapMs: 2_000,
  /** Idle again less than usageFlushMs after the last report, with no log
   *  lines, no rows written and less than this much usage waiting (USD;
   *  KEEPABLE_METRICS only): it stays in memory
   *  and goes with the next report, so a busy-then-idle object reports
   *  about every 10 s, not every 2 s, without a timer. Not written to the
   *  object's storage: those writes would be rows Cloudflare bills to the
   *  company that nothing counts. An object evicted before its next call
   *  loses at most this much (an idle object stays in memory 10 s or more). */
  keepUsd: 0.0001,
  /** After a move's freeze a WebSocket waits at most this long for the
   *  requests still running (then a 503 to try again) */
  thawMs: 5_000,
  /** An alarm that can't run now (app off, no plan) comes back after this */
  alarmRetryMs: 60 * 60_000,
  /** Reports the company DO didn't take are sent again (same id, counted
   *  once), at most this many kept */
  unsentReports: 5,
  /** What the company DO said about the monthly budget holds this long */
  budgetMs: 10_000,
  /** A busy lease (the company's limit on objects busy at once) is renewed
   *  when less than this is left */
  leaseRenewMs: 2_000,
  /** A queue's object out of subrequests can't set its own alarm (a
   *  subrequest): the AppHost sets it this soon */
  spentAlarmMs: 2_000
};

/** The usage.ts metrics an object's answer carries (USAGE_HEADER, a call's
 *  or an alarm's usage): rows read, rows written, WebSocket messages, and
 *  the time WebSocket handlers ran. */
export function usageOfAnswer(raw: unknown): Record<string, number> | null {
  const parts = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!parts || parts.length < 4) return null;
  const [r, w, m, ms] = parts.slice(0, 4).map((x) => Math.max(0, Math.min(Number(x) || 0, 1e12)));
  return { rows_read: r, rows_written: w, ws_messages: m, do_ms: ms };
}

/** How the object may write: "ro" (on the free plan, objects besides App
 *  "main" are read-only), "full" (the company's objects are over their
 *  total), or normally. */
function modeOf(spec: HostSpec): "" | "full" | "ro" {
  if (spec.tier !== "paid" && !(spec.cls === MAIN_CLASS && spec.name === MAIN_OBJECT)) return "ro";
  return spec.mode === "full" ? "full" : "";
}

/** The company DO's RPC methods an AppHost uses (company-do.ts). */
export interface HostControl {
  appHostCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode>;
  appNearCode(app: string, env: AppEnv, versionId: string): Promise<BuiltCode>;
  appHostSpec(app: string, env: AppEnv, cls: string, name: string, incarnation: string): Promise<{ spec: HostSpec } | { wait: string; ms?: number } | { gone: string }>;
  appObjectRegister(app: string, env: AppEnv, cls: string, name: string, incarnation: string): Promise<{ ok: true } | { error: string }>;
  appObjectSize(app: string, env: AppEnv, cls: string, name: string, bytes: number): Promise<void>;
  appObjectLease(app: string, env: AppEnv, cls: string, name: string, alarm?: boolean): Promise<{ ok: true; ms: number; free?: number } | { error: string; retryMs?: number }>;
  appEdgeReport(report: EdgeReport): Promise<ReportAnswer>;
}

interface Facets {
  get(name: string, getStartupOptions: () => { class: unknown } | Promise<{ class: unknown }>): any;
  abort(name: string, reason: unknown): void;
  delete(name: string): void;
}
interface HostState {
  id?: { toString(): string };
  storage: {
    sql: any;
    setAlarm(t: number): Promise<void>;
    getAlarm(): Promise<number | null>;
    deleteAlarm(): Promise<void>;
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    getCurrentBookmark?(): Promise<string>;
    onNextSessionRestoreBookmark?(bookmark: string): Promise<string>;
  };
  facets?: Facets;
  exports?: SandboxExports;
  waitUntil?: (p: Promise<unknown>) => void;
  abort?: (reason?: string) => void;
}

/** A spec in a header (JSON, URI-encoded). */
export function encodeSpec(spec: HostSpec): string {
  return encodeURIComponent(JSON.stringify(spec));
}
export function decodeSpec(raw: string | null): HostSpec | null {
  if (!raw) return null;
  try {
    return checkSpec(JSON.parse(decodeURIComponent(raw)));
  } catch {
    return null;
  }
}
function checkSpec(s: any): HostSpec | null {
  if (!s || typeof s !== "object") return null;
  for (const k of ["companyId", "app", "key", "env", "incarnation", "cls", "name", "versionId", "loaderId", "tier"]) if (typeof s[k] !== "string" || !s[k]) return null;
  if (s.env !== "preview" && s.env !== "production") return null;
  if (s.tier !== "free" && s.tier !== "paid") return null;
  if (!validClassName(s.cls) || !validObjectName(s.name)) return null;
  if (!Array.isArray(s.classes) || !s.classes.includes(s.cls)) return null;
  // The EU or nothing: never an object of another region by mistake
  if (s.region !== undefined && s.region !== "eu") return null;
  return s as HostSpec;
}

/** The AppHost of one object, in its company's region (spec.region: the EU
 *  jurisdiction, a different object than the default one of the name). */
export function hostStub(env: Pick<Env, "APP_HOST">, spec: Pick<HostSpec, "companyId" | "key" | "env" | "region">, cls: string, name: string): AppHostStub {
  if (!env.APP_HOST) throw new Error("Apps' Durable Objects aren't available here (no APP_HOST binding).");
  const ns = inRegion(env.APP_HOST, spec.region);
  return ns.get(ns.idFromName(hostName(spec, cls, name))) as unknown as AppHostStub;
}

/** What callers use of an AppHost stub. `op` only through hostOp (a
 *  request by RPC can't carry an AbortSignal). */
export interface AppHostStub {
  fetch(request: Request): Promise<Response>;
  op(spec: HostSpec, request: Request, opts?: HostOpOptions): Promise<Response>;
  call(spec: HostSpec, method: string, args: unknown[], timed?: boolean): Promise<unknown>;
  alarmOp(spec: HostSpec, op: "set" | "get" | "delete", time: number | null, quiet?: boolean): Promise<number | null>;
  abortApp(reason: string): Promise<void>;
  destroy(incarnation: string): Promise<boolean>;
  freeze(incarnation: string, ms: number, rest?: string, drainMs?: number, renew?: boolean): Promise<{ ok: true; waitedMs: number; rested?: boolean; late?: boolean } | { error: string }>;
  rest(incarnation: string, token: string, alarm: number | null): Promise<boolean>;
  rested(token: string, writing?: boolean): Promise<boolean>;
  unfreeze(): Promise<void>;
  freezeSign(spec: HostSpec): Promise<number>;
  // Undo of an app script (app-scripts.ts): the bookmark and object id
  // now; undo(bookmark) schedules the restore, then arms the abort 100 ms
  // on, so its answer goes first (the aborting call gets 1101), with a mark newer than the
  // bookmark; undo("") after the restart: ok once the mark is gone
  // (restarting: still the old instance). Errors are codes (UNDO_REFUSED).
  bookmark(): Promise<{ bookmark?: string; object?: string } | { error: string }>;
  undo(bookmark: string, token: string, object?: string): Promise<{ ok: true; redo?: string } | { restarting: true } | { error: string }>;
}

/** An operation from the company DO (AppHost.op: crons, scripts, queries,
 *  testApp, webhooks, a move's), its options. code: the sandbox's code when the
 *  caller has it; bare: no bindings (a script's env is only its secrets);
 *  quiet: a move's own operation, not metered here and nothing calls the
 *  company DO back (the caller counts it and notes the size, DB_BYTES_HEADER);
 *  registered: the caller registered the object for this incarnation
 *  (registerObject) already, the AppHost doesn't ask. */
export interface HostOpOptions {
  code?: SandboxCode;
  bare?: boolean;
  script?: boolean;
  quiet?: boolean;
  registered?: boolean;
}

/** A request with the spec header added (and any internal header a
 *  visitor sent removed, except an internal operation from OpenPolsia),
 *  body streamed, redirects not followed. */
export function withSpec(request: Request, spec: HostSpec, keepOp = false): Request {
  const headers = new Headers(request.headers);
  // (USERS_DOMAIN_HEADER stays: the helper makes no sign-in on an app's users'
  // own domain. Only the edge sets it, after visitorRequest took a visitor's;
  // an app that sends it through env.OBJECTS only turns its own sign-in off)
  // (CALLER_HEADER too: Open Access's caller, set by the edge, app-open-gate.ts)
  for (const k of [...headers.keys()]) if (k.startsWith("x-app-") || (k.startsWith("x-openpolsia-") && k !== USERS_DOMAIN_HEADER && k !== CALLER_HEADER && !(keepOp && k === OP_HEADER))) headers.delete(k);
  headers.set(HOST_SPEC_HEADER, encodeSpec(spec));
  return new Request(request.url, {
    method: request.method,
    headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: "manual",
    duplex: "half"
  } as RequestInit);
}

/** A request as RPC can pass it (a method of a Durable Object or an
 *  entrypoint, not fetch): rebuilt without its AbortSignal. RPC can't
 *  serialize one ("DataCloneError: AbortSignal serialization is not
 *  enabled"), and a request has one when it was made with a signal (the
 *  bash guard's timeout, net-guard.ts) or from a request that had one
 *  (new Request(request, init)). Cancellation stays with the caller: its
 *  own timeout (the guard's), and the AppHost's limits on the other side. */
export function rpcRequest(request: Request): Request {
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
    redirect: request.redirect,
    duplex: "half"
  } as RequestInit);
}

/** An operation on an AppHost (AppHost.op, by RPC): every caller goes
 *  through here, so no request reaches RPC with a signal (rpcRequest). */
export function hostOp(stub: AppHostStub, spec: HostSpec, request: Request, opts?: HostOpOptions): Promise<Response> {
  return stub.op(spec, rpcRequest(request), opts);
}

/** The company has too many objects busy at once (the company DO said). */
function tooManyBusy(text: string): Response {
  const res = page(503, "This app is busy", text);
  res.headers.set("Retry-After", "5");
  return res;
}

const busy = () => {
  const res = page(503, "This app is busy", "This app is busy right now. Please try again in a moment.");
  res.headers.set("Retry-After", "1");
  res.headers.set("x-openpolsia-busy", "1");
  return res;
};

/** The sandbox of an app object in a move's freeze: the app's own, but what
 *  wakes an object without a call of its AppHost (a hibernated WebSocket's
 *  message or close) finds it read-only too. A call says so itself
 *  (modeFor); without one the runtime's mode is empty, which writes. Here,
 *  not in the runtime: apps keep the one they were deployed with. */
const MOVING_ID = ":moving";
const MOVING_MODULE = "__openpolsia_moving.js";
const movingJs = (main: string) => `import * as m from "./${main}";
export * from "./${main}";
for (const C of Object.values(m)) {
  const P = C?.prototype || {};
  P.__openpolsiaMoving = function () { return this.__woke || 0; };
  for (const k of ["webSocketMessage", "webSocketClose", "webSocketError"]) {
    const f = P[k];
    if (f) P[k] = function (...a) { const s = this.__openpolsia; if (s && !s.mode) s.mode = "moving", this.__woke = (this.__woke || 0) + 1; return f.apply(this, a); };
  }
}`;
/** A write the runtime's guard refused because the object is frozen for a
 *  move (app-runtime.ts __guard, "moving") that the app didn't catch: its
 *  wrapper answers 500 with the error in EXC_HEADER. The visitor (or the
 *  object that called it, in plain text) gets a 503 to try again in a
 *  moment instead: it is no error of the app's. */
const MOVING_GUARD = "is moving to another company: its data is read-only";
/** Those words aren't enough: an app can throw them too. The guard's own
 *  error has the guard on top of its stack; an alarm's, refused by the
 *  AppHost, says it in its message (REFUSED_ALARM: a stack is lost between
 *  Workers). Both also through a call between objects. An app that writes
 *  such a stack itself only changes what its own visitors see and what
 *  counts as its error, in its own freeze: its lines stay in its log. */
const REFUSED_ALARM = `This app ${MOVING_GUARD}. Try again in a moment.\n    at __guard (__openpolsia_main.js:0)`;
const GUARDED = new RegExp(MOVING_GUARD + ".*\\n\\s+at __guard \\(\\S*__openpolsia_main\\.js:");
function movingWait(res: Response, plain?: boolean): Response | null {
  const exc = decodeHeaderText((res.status === 500 && res.headers.get(EXC_HEADER)) || "");
  if (!GUARDED.test(exc)) return null;
  res.body?.cancel().catch(() => {});
  const out = moving(plain);
  // (Its lines, use and size are kept as any answer's)
  for (const k of [LOG_HEADER, USAGE_HEADER, DB_BYTES_HEADER]) if (res.headers.has(k)) out.headers.set(k, res.headers.get(k)!);
  return out;
}
/** ... and the answer itself (also for a request the freeze's restart cut off) */
function moving(plain?: boolean): Response {
  const text = "This app is moving: it can't save anything for a few seconds. Please try again in a moment.";
  const out = plain ? plainText(text, 503) : page(503, "One moment", text);
  out.headers.set("Retry-After", "5");
  return out;
}

const plainText = (text: string, status: number) => new Response(text, { status, headers: { "content-type": "text/plain;charset=utf-8" } });
const failed = () => plainText("This app ran into an error.", 500);
/** An error inside the facet (it didn't load, ran out of CPU, ...) as the
 *  wrapper reports an app's exception: the caller counts it as the app's. */
function crash(e: unknown): Response {
  const text = String((e as Error)?.stack || (e as Error)?.message || e).slice(0, 4000);
  const res = failed();
  res.headers.set(EXC_HEADER, encodeURIComponent(text));
  return res;
}

/** The log line of a call or alarm Cloudflare stopped at a limit
 *  (plainStop): the app's wrapper couldn't write one. */
const stopLine = (spec: HostSpec, what: string, e: Error): CapturedLog => ({ at: Date.now(), level: "exception", text: `${spec.cls} ${spec.name}: ${what}: ${String(e.stack || e.message)}`.slice(0, 4000) });

/** Metrics that may wait in memory for the next report (HOST_LIMITS.keepUsd):
 *  requests, busy time, rows read, WebSocket messages. */
const KEEPABLE_METRICS = new Set(["do_requests", "do_ms", "rows_read", "ws_messages"]);

const IDENTITY_SQL = `CREATE TABLE IF NOT EXISTS host_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_id TEXT NOT NULL,
  app TEXT NOT NULL,
  app_key TEXT NOT NULL,
  env TEXT NOT NULL,
  cls TEXT NOT NULL,
  name TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  mapped_at TEXT
)`;

/** A move's write freeze (see AppHost.freeze). */
const FREEZE_SQL = "CREATE TABLE IF NOT EXISTS host_freeze (id INTEGER PRIMARY KEY CHECK (id = 1), until INTEGER NOT NULL)";
/** The longest freeze a move may ask for, and how long it waits for the
 *  requests in progress to end. */
export const FREEZE_LIMITS = { maxMs: 15 * 60_000, drainMs: 15_000 };

/** A call into the facet. On Cloudflare the clock here stands still while
 *  the facet computes, also after its answer, until scheduler.wait lets it
 *  catch up: without it only the facet's waiting counted as busy time
 *  (do_ms, and the request line's ms). Measured there: 600 ms of computing
 *  was 0 ms, after wait(0) 600; setTimeout(0) and storage.sync() don't do
 *  it. The wait takes about 1 ms. */
async function inFacet<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } finally {
    await scheduler.wait(0);
  }
}

export class AppHost extends DurableObject<Env> {
  private host: HostState;
  private bindings: Env;
  private codes = new Map<string, SandboxCode>();
  private codeLoading = new Map<string, Promise<SandboxCode>>();
  /** The sandbox id the running facet was started from */
  private startedFrom: string | null = null;
  /** The sandbox id host_started has: the last facet's, also one an earlier
   *  instance of this AppHost started. undefined: not read yet, so nothing
   *  was started by this instance (start) */
  private lastStarted: string | null | undefined;
  /** While an app script runs: its sandbox (other requests use it too) */
  private scriptRun: { id: string; worker: AppWorker } | null = null;
  private inFlight = 0;
  private moves = 0;
  private reportedBytes = -1;
  private pendingLines: { spec: HostSpec; lines: CapturedLog[]; errors: string[] } | null = null;
  private logTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFlushAt = 0;
  /** When the usage waiting was first counted (reports are dated by it,
   *  so usage kept across midnight counts on its own day) */
  private usageSince = 0;
  // Metering (usage.ts): calls into this object, and the time it was busy
  // with at least one (Cloudflare bills Durable Object duration that way)
  private active = 0;
  private activeSince = 0;
  private usage: Record<string, number> = {};
  private usageSpec: HostSpec | null = null;
  private unsent: EdgeReport[] = [];
  /** The company's monthly budget as the company DO last said (reached:
   *  until when), and the stop whose facet was closed already */
  private budget: { until: string; at: number } | null = null;
  private budgetClosed = "";
  /** The facet ran out of subrequests (its answer said spent): restarted
   *  once idle */
  private facetSpent = false;
  /** This object's place among the company's busy objects, until when, and
   *  how many of those were free then (the facet hears it: a queue grows
   *  only while enough are free) */
  private leaseUntil = 0;
  private leasesFree: number | null = null;
  /** The company DO's last answer about a place was no */
  private leaseRefused = false;
  /** How long a refused alarm waits */
  private leaseRetryMs = 60_000;
  private leasing: Promise<string | null> | null = null;
  /** This object's id is in D1 (app_host_object), checked once per instance */
  private mapped = false;
  /** A move to another company copies this object's data (app-move.ts):
   *  until then (ms) every request, call and cron gets mode "ro" and alarms
   *  wait. Kept in host_freeze too, so an eviction doesn't lift it. */
  private frozenUntil: number | null = null;
  /** Freezes so far (each call, its own number), and the requests still
   *  running that began before the last one: the only ones a freeze waits
   *  for (a later one gets mode "moving": it can't write) */
  private freezes = 0;
  private beforeFreeze = 0;
  /** The freeze now waited for those (every request running began
   *  read-only): a renewal has none to wait for */
  private drained = false;
  /** host_freeze has a row, so there was a freeze: its class may still run,
   *  also when an earlier instance of this AppHost started it. The first
   *  start after the freeze takes the row away (start) */
  private marked = false;
  /** Waiting for the freeze's class to end (thaw), and how many do */
  private thawing: Promise<void> | null = null;
  private parked = 0;
  /** Times the facet was stopped so far (a request it cut off while frozen: a 503) */
  private aborts = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
    this.host = ctx as unknown as HostState;
    this.bindings = env;
    const sql = this.host.storage.sql;
    sql.exec(IDENTITY_SQL);
    sql.exec(FREEZE_SQL);
    // (one row: the sandbox the facet was last started from, see start)
    sql.exec("CREATE TABLE IF NOT EXISTS host_started (id INTEGER PRIMARY KEY, sandbox TEXT)");
    try {
      sql.exec("SELECT mapped_at FROM host_identity LIMIT 1").toArray?.();
    } catch {
      sql.exec("ALTER TABLE host_identity ADD COLUMN mapped_at TEXT");
    }
  }

  /** Reconciliation (usage-reconcile.ts) reads Cloudflare's numbers per
   *  object id: this object's id goes to D1 with who it is (company, app,
   *  environment, class, name), once (mapped_at). */
  private mapObject(spec: HostSpec) {
    this.mapped = true;
    const id = this.host.id?.toString();
    const db = this.bindings.DB as D1Database | undefined;
    if (!id || !db || typeof db.prepare !== "function") return;
    const now = new Date().toISOString();
    this.waitUntil(
      db
        .prepare(
          `INSERT INTO app_host_object (object_id, company_id, app, app_key, env, cls, name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(object_id) DO UPDATE SET company_id = excluded.company_id, app = excluded.app, app_key = excluded.app_key, env = excluded.env, cls = excluded.cls, name = excluded.name`
        )
        .bind(id, spec.companyId, spec.app, spec.key, spec.env, spec.cls, spec.name, now)
        .run()
        .then(() => this.host.storage.sql.exec("UPDATE host_identity SET mapped_at = ? WHERE id = 1", now))
    );
  }

  private control(companyId: string): HostControl {
    return companyDo(this.bindings, companyId) as unknown as HostControl;
  }

  private waitUntil(p: Promise<unknown>) {
    const q = p.catch((e) => console.error("app host:", String(e).slice(0, 200)));
    try {
      this.host.waitUntil?.(q);
    } catch {}
  }

  /** Frozen for a move now (frozenUntil, read once from host_freeze). */
  private frozen(): boolean {
    if (this.frozenUntil === null) {
      const row = [...this.host.storage.sql.exec("SELECT until FROM host_freeze WHERE id = 1")][0] as { until: number } | undefined;
      this.frozenUntil = row ? Number(row.until) || 0 : 0;
      this.marked = !!row;
    }
    return this.frozenUntil > Date.now();
  }

  /** How the object may write now: read-only while frozen for a move
   *  ("moving": its own message), else modeOf. */
  private modeFor(spec: HostSpec): "" | "full" | "ro" | "moving" {
    return this.restoring || this.frozen() ? "moving" : modeOf(spec);
  }

  /** A move to another company (app-move.ts) is about to copy this
   *  object: from now on, for `ms`, it only reads (every request, method
   *  call and cron gets mode "ro"; alarms wait until after), and this
   *  waits until the requests in progress ended (at most drainMs; else an
   *  error, and the move stops: the object as it was before, writing
   *  again). Only for the incarnation asked (an object of a newer app of
   *  the same name is never frozen). rest: only if it is still at rest
   *  under this mark (rested: false when not: nothing done). renew: only if
   *  it is still frozen (late: true when not: nothing done, so asked again
   *  it says the same). */
  async freeze(incarnation: string, ms: number, rest?: string, drainMs = FREEZE_LIMITS.drainMs, renew = false): Promise<{ ok: true; waitedMs: number; rested?: boolean; late?: boolean } | { error: string }> {
    const row = [...this.host.storage.sql.exec("SELECT incarnation FROM host_identity WHERE id = 1")][0] as { incarnation: string } | undefined;
    if (row && row.incarnation !== incarnation) return { error: "This object belongs to another app of the same name." };
    if (rest && (this.restMark() !== rest || this.active || this.moves)) return { ok: true, waitedMs: 0, rested: false };
    const was = this.frozen() ? this.frozenUntil! : 0;
    if (renew && !was) return { ok: true, waitedMs: 0, late: true };
    // A renewal of a freeze that waited already (or one from before this
    // instance began): every request running began read-only
    const settled = was > 0 && (this.drained || this.freezes === 0);
    const until = Date.now() + Math.min(Math.max(Number(ms) || 0, 1000), FREEZE_LIMITS.maxMs);
    this.host.storage.sql.exec("INSERT OR REPLACE INTO host_freeze (id, until) VALUES (1, ?)", until);
    this.frozenUntil = until;
    const { marked } = this;
    this.marked = true;
    this.freezes++;
    if (!settled) this.drained = false;
    this.beforeFreeze = settled ? 0 : this.active;
    const start = Date.now();
    while (this.beforeFreeze > 0 && Date.now() - start < drainMs) await new Promise((r) => setTimeout(r, 25));
    if (this.beforeFreeze > 0) {
      // Not frozen after all: as before (writing, or a renewal's earlier
      // freeze), unless another freeze or an unfreeze came meanwhile
      if (this.frozenUntil === until) {
        if (was || marked) this.host.storage.sql.exec("UPDATE host_freeze SET until = ? WHERE id = 1", was);
        else this.unmarkFreeze();
        this.frozenUntil = was;
      }
      const n = this.beforeFreeze;
      return { error: `The object is still busy with ${n} request${n === 1 ? "" : "s"} after ${drainMs / 1000} seconds.` };
    }
    this.drained = this.frozenUntil === until;
    return { ok: true, waitedMs: Date.now() - start, ...(renew ? { late: false } : {}), ...(rest ? { rested: true } : {}) };
  }

  /** The move is over (or stopped): writes work again. */
  async unfreeze(): Promise<void> {
    // (the row stays until the next start: marked)
    this.host.storage.sql.exec("UPDATE host_freeze SET until = 0");
    this.frozenUntil = 0;
    this.drained = false;
  }
  private unmarkFreeze() {
    this.host.storage.sql.exec("DELETE FROM host_freeze");
    this.marked = false;
  }

  /** After a freeze, for a WebSocket: the app's own class again, once the
   *  requests still running in the freeze's class are done (those that come
   *  meanwhile wait too: start). Not within thawMs, or frozen again: as it was */
  private async thaw(): Promise<void> {
    this.parked++;
    try {
      this.thawing ??= (async () => {
        for (const by = Date.now() + HOST_LIMITS.thawMs; this.active > this.parked || this.moves; await new Promise((r) => setTimeout(r, 25))) if (this.frozen() || Date.now() >= by) return;
        // (the next start stops it, as after an eviction)
        this.startedFrom = null;
      })().finally(() => (this.thawing = null));
      await this.thawing;
    } finally {
      this.parked--;
    }
  }

  /** For a move's note, in its freeze: how often a WebSocket woke this
   *  object without a call. Asked of the running code itself: the app's own
   *  class has no such method, so it throws (app-move-job.ts signOf) */
  async freezeSign(spec: HostSpec): Promise<number> {
    this.begin(spec, true);
    try {
      const facet = await this.start(spec, { quiet: true });
      return await facet.__openpolsiaMoving();
    } finally {
      this.end(true);
    }
  }

  /** A big move (app-move-job.ts settleSome) found this object unwritten
   *  since its copy, and at rest: no facet runs. Its mark (host_rest) goes
   *  the moment one is started again, by anyone, for anything (start(), the
   *  only place), or its alarm is set or deleted (alarmOpOf): while it is there, nothing can have written, so the move
   *  needn't freeze this object early nor read it again in the freeze.
   *  Kept, so an eviction doesn't lose it. undefined: not read yet.
   *  (A hibernated WebSocket wakes a facet without start(): rest() stops
   *  the facet, which closes them, and what is sent after reaches nothing;
   *  measured on Cloudflare, prototypes/facet-check/RESULTS.md) */
  private restToken: string | null | undefined;
  /** This release's: a mark another release made (or trusted) is none, and
   *  goes. After a rollback the old code may have started the facet without
   *  taking the mark away */
  private restMark(): string | null {
    if (this.restToken !== undefined) return this.restToken;
    let row: { token: string } | undefined;
    try {
      row = [...this.host.storage.sql.exec("SELECT token FROM host_rest WHERE id = 1")][0] as { token: string } | undefined;
    } catch (e) {
      // Never at rest in a move. Any other error isn't an answer: thrown,
      // and nothing starts on it (start)
      if (!/no such table/i.test(String(e))) throw e;
    }
    const by = this.restBy();
    if (row && !(row.token.startsWith(by) && row.token.length > by.length)) {
      this.host.storage.sql.exec("DELETE FROM host_rest");
      row = undefined;
    }
    return (this.restToken = row ? row.token.slice(by.length) : null);
  }
  private restBy(): string {
    return `${(this.bindings as { RELEASE?: { id?: string } }).RELEASE?.id ?? ""} `;
  }
  private restOver() {
    if (this.restMark() === null) return;
    this.host.storage.sql.exec("DELETE FROM host_rest");
    this.restToken = null;
  }

  /** At rest from now on, under this mark, and writing again when asked:
   *  only while frozen (what the move just checked still holds), with
   *  nothing in progress and its alarm as the move read it (null: none);
   *  its facet stops. False: not at rest. */
  async rest(incarnation: string, token: string, alarm: number | null): Promise<boolean> {
    const at = (await this.host.storage.getAlarm()) ?? null;
    // (from here all of it in one go: nothing comes in between)
    const row = [...this.host.storage.sql.exec("SELECT incarnation FROM host_identity WHERE id = 1")][0] as { incarnation: string } | undefined;
    if (!row || row.incarnation !== incarnation || !token || at !== alarm || !this.frozen() || this.active || this.moves || this.scriptRun || this.restoring) return false;
    if (!this.stopFacet("This app is moving to another company: connect again in a moment.")) return false;
    this.host.storage.sql.exec("CREATE TABLE IF NOT EXISTS host_rest (id INTEGER PRIMARY KEY CHECK (id = 1), token TEXT NOT NULL)");
    this.host.storage.sql.exec("INSERT OR REPLACE INTO host_rest (id, token) VALUES (1, ?)", this.restBy() + token);
    this.restToken = token;
    this.unmarkFreeze();
    this.frozenUntil = 0;
    this.drained = false;
    return true;
  }

  /** Read-only (writing: or not), and still at rest under this mark */
  async rested(token: string, writing = false): Promise<boolean> {
    return (writing || this.frozen()) && !!token && this.restMark() === token;
  }

  private restoring = false;

  async bookmark(): Promise<{ bookmark?: string; object?: string } | { error: string }> {
    if (this.restoring) return this.host.abort?.("undo"), { error: "busy" };
    return { bookmark: await this.host.storage.getCurrentBookmark?.(), object: this.host.id?.toString() };
  }

  async undo(bookmark: string, token: string, object?: string): Promise<{ ok: true; redo?: string } | { restarting: true } | { error: string }> {
    const st = this.host.storage;
    if (this.restoring) return bookmark ? { error: "busy" } : { restarting: true };
    if (!bookmark) return (await st.get("undo")) === token ? { error: "same" } : { ok: true };
    const no = this.scriptRun ? "busy" : object !== this.host.id?.toString() ? "gone" : this.frozen() ? "moving" : this.host.abort ? "" : "none";
    if (no) return { error: no };
    await st.put("undo", token);
    this.restoring = true;
    this.flushLines();
    // The abort is armed once scheduled (or failed): the answer goes first
    const redo = await st.onNextSessionRestoreBookmark!(bookmark).finally(() => this.waitUntil(scheduler.wait(100).then(() => this.host.abort!("undo"))));
    return { ok: true, redo };
  }

  /** A visit (from the edge) or a request through env.OBJECTS: the spec is
   *  in its header. */
  async fetch(request: Request): Promise<Response> {
    const spec = decodeSpec(request.headers.get(HOST_SPEC_HEADER));
    if (!spec) return new Response("Bad request to an app object.", { status: 400 });
    const headers = new Headers(request.headers);
    headers.delete(HOST_SPEC_HEADER);
    const req = new Request(request.url, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
      duplex: "half"
    } as RequestInit);
    return this.serve({ ...spec, internal: false }, req, {});
  }

  /** The company DO's operation: never shed (HostOpOptions). */
  async op(spec: HostSpec, request: Request, opts: HostOpOptions = {}): Promise<Response> {
    const s = checkSpec(spec);
    if (!s) return new Response("Bad request to an app object.", { status: 400 });
    return this.serve({ ...s, internal: true }, request, opts);
  }

  /** A method of the object called through env.OBJECTS (RPC): its value, or
   *  its error thrown again. timed (a preview, app-timing.ts): {value,
   *  parts}, what it waited for in ms. */
  async call(spec: HostSpec, method: string, args: unknown[], timed = false): Promise<unknown> {
    const began = Date.now();
    const s = checkSpec(spec);
    if (!s) throw new Error("Bad call to an app object.");
    if (this.inFlight >= HOST_LIMITS.maxInFlight) throw new Error("This object is busy right now: try again in a moment.");
    if (this.budgetReached()) throw new Error("This app's monthly budget is reached: try again next month.");
    const refused = await this.lease(s);
    if (refused) throw new Error(refused);
    const leased = Date.now();
    if (this.inFlight >= HOST_LIMITS.maxInFlight) throw new Error("This object is busy right now: try again in a moment.");
    this.inFlight++;
    const after = this.begin(s);
    try {
      const before = this.startedFrom;
      const facet = await this.start({ ...s, internal: false }, {});
      const ready = Date.now();
      const starts = this.startedFrom !== before;
      if (facet instanceof Response) throw new Error(await facet.text());
      let out: any;
      const mode = this.modeFor(s);
      const stopped: CapturedLog[] = [];
      try {
        out = await inFacet(() => facet.__openpolsiaCall(method, args, s.name, mode, this.hostInfo()));
      } catch (e) {
        const stop = plainStop(e, s) as Error;
        out = { error: String(stop?.message || stop).slice(0, 3000) };
        if (stop !== e) stopped.push(stopLine(s, `call ${method}`, stop));
      }
      const ran = Date.now();
      this.count(s, usageOfAnswer(out?.usage));
      await this.spent(s, out);
      this.queueLines(s, [...linesOf(out?.logs, `call ${method}`), ...stopped], out?.error && !(mode === "moving" && GUARDED.test(out.error)) ? `call ${method}: ${out.error}` : null);
      if (typeof out?.bytes === "number") this.noteSize(s, out.bytes);
      if (out?.error) throw new Error(String(out.error));
      return timed ? { value: out?.value, parts: [Date.now() - began, leased - began, ready - leased, ran - ready, starts ? 1 : 0] } : out?.value;
    } finally {
      this.inFlight--;
      this.end(false, after);
    }
  }

  /** The object's alarm (the wrapper's setAlarm/getAlarm/deleteAlarm; a
   *  facet can't have its own). Only for this object: the spec must match
   *  who this AppHost is. */
  async alarmOp(spec: HostSpec, op: "set" | "get" | "delete", time: number | null, quiet?: boolean): Promise<number | null> {
    const s = checkSpec(spec);
    if (!s) throw new Error("Bad alarm request.");
    // A move's (it reads and sets alarms of thousands of objects), or the
    // object's own during a move's operation (its constructor's): its
    // request waits in memory for this object's next report, which this
    // doesn't start (one hop deeper than the move's call). Lost when the
    // object is evicted first: a request each (as HOST_LIMITS.keepUsd).
    if ((quiet ||= this.moves > 0)) this.count(s, { do_requests: 1 }, true);
    const after = this.begin(s, quiet);
    try {
      return await this.alarmOpOf(s, op, time);
    } finally {
      this.end(quiet, after);
    }
  }

  private async alarmOpOf(s: HostSpec, op: "set" | "get" | "delete", time: number | null): Promise<number | null> {
    const refused = await this.identity(s);
    if (refused) throw new Error(await refused.text());
    if (op === "get") return (await this.host.storage.getAlarm()) ?? null;
    // In a move's freeze as any other write: refused, and the app hears it.
    // Kept silently, an alarm set after the copy would be lost, and the move's
    // last check found it as a write, over and over in an app whose visitors
    // each set one. What began before the freeze (spec.moving isn't set) still
    // sets its own: the move reads the alarm after it
    if (s.moving && this.frozen()) throw new Error(REFUSED_ALARM);
    if (op === "delete") {
      this.restOver();
      await this.host.storage.deleteAlarm();
      return null;
    }
    // Without a saved card an app runs only when a visitor asks
    if (s.tier !== "paid") throw new Error(FREE_REFUSED.alarms);
    const t = Number(time);
    if (!Number.isFinite(t)) throw new Error("setAlarm needs a time (ms since 1970, or a Date).");
    this.restOver();
    await this.host.storage.setAlarm(t);
    return null;
  }

  /** This AppHost's alarm: the object's alarm(info), with the app's current
   *  sandbox (asked from the company DO; a deleted, turned-off or paused
   *  app's alarm is dropped). An error is thrown again: Cloudflare retries. */
  async alarm(info?: { retryCount?: number; isRetry?: boolean }): Promise<void> {
    const row = [...this.host.storage.sql.exec("SELECT * FROM host_identity WHERE id = 1")][0] as any;
    if (!row) return;
    // Frozen for a move: the alarm runs after it (on the new company's
    // object once the app moved: this one is gone then). Asked again after
    // each wait: a freeze that came meanwhile found nothing running here
    const at = (ms: number) => this.host.storage.setAlarm(ms);
    const later = async () => this.frozen() && (await at(this.frozenUntil! + 1000), true);
    if (await later()) return;
    const got = await this.control(row.company_id).appHostSpec(row.app, row.env, row.cls, row.name, row.incarnation);
    // The app is gone: the alarm goes with it
    if ("gone" in got || (await later())) return;
    // Turned off, without the plan or still moving here: the alarm comes back later
    if ("wait" in got) return at(Date.now() + (got.ms ?? HOST_LIMITS.alarmRetryMs));
    const spec = got.spec;
    // Set while it had a saved card: it waits for one (setAlarm is refused without)
    if (spec.tier !== "paid") return at(Date.now() + HOST_LIMITS.alarmRetryMs);
    // Too many of the company's objects busy: the alarm comes back in a
    // minute, or when its turn comes (more of them wait)
    this.leaseRetryMs = 60_000;
    const full = await this.lease(spec, true);
    if (await later()) return;
    if (full) return at(Date.now() + this.leaseRetryMs);
    // A facet out of subrequests that couldn't restart yet: now, when idle
    if (this.facetSpent && this.active === 0 && !this.moves) this.restartSpent();
    const after = this.begin(spec);
    try {
      const facet = await this.start({ ...spec, internal: true }, {});
      if (facet instanceof Response) throw new Error(`The object couldn't start for its alarm (${facet.status}).`);
      const out: any = await inFacet(() => facet.__openpolsiaAlarm({ retryCount: Number(info?.retryCount) || 0, isRetry: !!info?.isRetry }, spec.name, this.modeFor(spec), this.hostInfo())).catch((e: unknown) => {
        // Stopped by Cloudflare (a limit), not thrown by the app: without
        // this line its log says nothing
        const stop = plainStop(e, spec) as Error;
        if (stop !== e) this.queueLines(spec, [stopLine(spec, "alarm", stop)], `alarm: ${stop.message}`);
        throw stop;
      });
      this.count(spec, usageOfAnswer(out?.usage));
      await this.spent(spec, out);
      this.queueLines(spec, linesOf(out?.logs, "alarm"), out?.ok === false ? `alarm: ${out.error}` : null);
      if (typeof out?.bytes === "number") this.noteSize(spec, out.bytes);
      if (out?.ok === false) throw new Error(String(out.error || "The alarm failed."));
    } finally {
      this.end(false, after);
    }
  }

  /** What the facet hears with each call and alarm. */
  private hostInfo(): { leasesFree?: number } {
    return this.leasesFree === null ? {} : { leasesFree: this.leasesFree };
  }

  /** Cloudflare counts a facet's subrequests over its whole life, not per
   *  call or alarm (measured: an object's 1,001st outgoing call, over any
   *  number of calls and alarms, throws "Too many subrequests by single
   *  Worker invocation" until the instance is replaced; a queue stalled
   *  there every ~900 batches). The wrapper marks its answer
   *  spent when its own code saw Cloudflare's error (never from the app's
   *  log lines). Unless it holds WebSockets (keep: hibernating or
   *  ws.accept()ed), the facet restarts once no request, call, alarm or
   *  cron is in progress (end), never under one.
   *  A queue's object can't set its alarm then (a subrequest): set here.
   *  Only RPC calls and alarms are watched, not fetch (serveOne). */
  private async spent(spec: HostSpec, out: any) {
    if (out?.spent !== true) return;
    // keep: it holds WebSockets (a restart would close them)
    this.facetSpent = out.keep !== true;
    // (in a move's freeze its alarm stays as it is)
    if (spec.cls !== QUEUE_CLASS || this.frozen()) return;
    try {
      const at = Date.now() + HOST_LIMITS.spentAlarmMs;
      const now = await this.host.storage.getAlarm();
      if (now === null || now === undefined || now > at) await this.host.storage.setAlarm(at);
    } catch (e) {
      console.error("app host: alarm not set", String(e).slice(0, 200));
    }
  }
  private restartSpent() {
    // Not while an app script runs in it (its own time limit ends it):
    // after it, at the next end
    if (this.scriptRun) return;
    this.facetSpent = false;
    this.stopFacet("Out of subrequests: restarted.");
  }

  /** Stop the facet (a script that ran too long, a cron past its time): its
   *  open transaction rolls back, the next request starts it again. */
  async abortApp(reason: string): Promise<void> {
    this.stopFacet(reason);
  }
  /** False when it couldn't be stopped */
  private stopFacet(reason: string): boolean {
    this.aborts++;
    this.startedFrom = this.scriptRun = null;
    try {
      this.host.facets?.abort("obj", new Error(reason || "Stopped."));
      return true;
    } catch (e) {
      console.error("app host: abort failed", String(e).slice(0, 200));
      return false;
    }
  }

  /** The app (or this object) is gone: its database, alarm and identity go,
   *  but only when this AppHost still belongs to that incarnation of the
   *  app (a sweep after a delete never wipes a new app of the same name).
   *  True when it was wiped. */
  async destroy(incarnation: string): Promise<boolean> {
    const row = [...this.host.storage.sql.exec("SELECT incarnation FROM host_identity WHERE id = 1")][0] as any;
    if (!row || !incarnation || row.incarnation !== incarnation) return false;
    await this.wipe();
    return true;
  }

  /** Delete the facet's database (facets.delete: checked on Cloudflare to
   *  leave nothing, prototypes/facet-check), the alarm and the identity.
   *  Throws when the facet can't be deleted (the identity is kept then). */
  private async wipe(): Promise<void> {
    await this.abortApp("This app object was deleted.");
    if (this.host.facets) this.host.facets.delete("obj");
    try {
      await this.host.storage.deleteAlarm();
    } catch {}
    this.codes.clear();
    this.reportedBytes = -1;
    this.host.storage.sql.exec("DELETE FROM host_identity");
    this.unmarkFreeze();
    this.restOver();
    this.frozenUntil = 0;
  }

  /** Who this AppHost is, checked against the spec; registered with the
   *  company DO the first time. A Response when it may not serve. */
  private async identity(spec: HostSpec, registered?: boolean): Promise<Response | null> {
    const sql = this.host.storage.sql;
    const row = [...sql.exec("SELECT * FROM host_identity WHERE id = 1")][0] as any;
    if (row && (row.company_id !== spec.companyId || row.app !== spec.app || row.app_key !== spec.key || row.env !== spec.env || row.cls !== spec.cls || row.name !== spec.name)) {
      return new Response("This request is for another app object.", { status: 500 });
    }
    if (row && row.incarnation === spec.incarnation) {
      if (!this.mapped && !row.mapped_at) this.mapObject(spec);
      this.mapped = true;
      return null;
    }
    // First the company DO: is this incarnation the app as it is now (and
    // within the limits)? A stale request of an old incarnation stops here
    // (registered: the caller, the company DO itself, did that)
    const r = registered ? {} : await this.control(spec.companyId).appObjectRegister(spec.app, spec.env, spec.cls, spec.name, spec.incarnation);
    if ("error" in r) return Response.json({ error: r.error }, { status: 403 });
    // A new app under an old name (the old one was deleted): start empty;
    // if the old data can't be deleted, the new app doesn't get this object
    if (row) {
      try {
        await this.wipe();
      } catch (e) {
        console.error("app host: old data not deleted", String(e).slice(0, 200));
        return Response.json({ error: "This object's old data couldn't be deleted; try again later." }, { status: 500 });
      }
    }
    sql.exec(
      "INSERT OR REPLACE INTO host_identity (id, company_id, app, app_key, env, cls, name, incarnation, created_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
      spec.companyId,
      spec.app,
      spec.key,
      spec.env,
      spec.cls,
      spec.name,
      spec.incarnation,
      new Date().toISOString()
    );
    this.mapObject(spec);
    return null;
  }

  /** The sandbox's code: kept, or its copy (app-copies.ts), or from the
   *  company DO (one fetch per id at a time). */
  private async code(spec: HostSpec): Promise<SandboxCode> {
    const hit = this.codes.get(spec.loaderId);
    if (hit) return hit;
    let p = this.codeLoading.get(spec.loaderId);
    if (!p) {
      const control = this.control(spec.companyId);
      const { companyId, app, env, versionId } = spec;
      const id = nearOn(this.bindings, companyId, spec.region ?? null) ? codeId(spec) : null;
      p = (id ? nearCode(this.bindings, { companyId, app, env, id }, () => control.appNearCode(app, env, versionId), (q) => this.waitUntil(q)) : control.appHostCode(app, env, versionId))
        .then((c) => {
          this.codes.set(spec.loaderId, c);
          while (this.codes.size > HOST_LIMITS.codes) this.codes.delete(this.codes.keys().next().value!);
          return c;
        })
        .finally(() => this.codeLoading.delete(spec.loaderId));
      this.codeLoading.set(spec.loaderId, p);
    }
    return p;
  }

  /** The facet, started from the spec's sandbox, or its stores' (or a
   *  Response why not). */
  private async start(spec: HostSpec, opts: HostOpOptions): Promise<any> {
    const refused = await this.identity(spec, opts.registered);
    if (refused) return refused;
    if (!this.bindings.LOADER) return new Response("Worker apps aren't available here (no LOADER binding).", { status: 503 });
    const facets = this.host.facets;
    if (!facets) return new Response("App objects need Durable Object facets.", { status: 503 });
    // A KV namespace or D1 database: without the app's code
    const store = opts.code || opts.bare || opts.script ? null : storeSandbox(spec);
    if (this.thawing && !opts.quiet) await this.thaw();
    let loaderId = store ? store.id : spec.loaderId;
    // In a move's freeze a class that knows it (movingJs), once the requests
    // from before are done; after it the app's own again, when no other
    // request runs in that one
    const moving = (this.frozen() && !this.beforeFreeze) || (this.startedFrom === loaderId + MOVING_ID && (this.active > 1 || this.moves > 0));
    if (moving) loaderId += MOVING_ID;
    let code: SandboxCode;
    try {
      code = opts.code || store?.code || (await this.code(spec));
    } catch (e) {
      console.error("app host: no code", spec.app, String(e).slice(0, 200));
      return page(503, "Temporarily unavailable", "This app can't be reached right now. Please try again in a moment.");
    }
    const own = sandboxBindings(this.host.exports, !store && !!this.bindings.FILES, { companyId: spec.companyId, app: spec.app, env: spec.env, tier: spec.tier, region: spec.region ?? null }, { ...objectsProps(spec), moving });
    const bindings = store ? { files: own.files, gateway: null } : own;
    const worker: AppWorker = this.bindings.LOADER.get(loaderId, () => {
      const w = withBindings(code, opts.bare ? { files: {}, gateway: bindings.gateway } : bindings, spec);
      return moving ? { ...w, mainModule: MOVING_MODULE, modules: { ...w.modules, [MOVING_MODULE]: { js: movingJs(w.mainModule) } } } : w;
    });
    // A running facet keeps the class (and env) it started with: restart it
    // when the sandbox changed. While a script runs, other requests use its
    // sandbox, so they don't restart the facet under it.
    const busyScript = opts.script ? null : this.scriptRun;
    const useId = busyScript ? busyScript.id : loaderId;
    const useWorker = busyScript ? busyScript.worker : worker;
    // (none started here, after a freeze: one of an earlier AppHost may still
    // run in the freeze's class. Once: its row goes)
    const over = this.marked && !this.frozen();
    // A facet with work left (waitUntil, an open RPC answer) outlives an idle
    // AppHost: the next instance asks host_started what may still run. Started
    // over it, other code isn't used: Cloudflare fails that request ("Error",
    // no message), workerd answers with the old code
    const { sql } = this.host.storage;
    let running = this.startedFrom;
    if (this.lastStarted === undefined) {
      this.lastStarted = ([...sql.exec("SELECT sandbox FROM host_started")][0] as { sandbox: string } | undefined)?.sandbox ?? null;
      running ??= this.lastStarted;
    }
    // (not stopped: the row stays, so a next instance tries again)
    if ((running === useId || (running === null && !over) || this.stopFacet("This app's code or settings changed.")) && this.lastStarted !== useId) {
      sql.exec("INSERT OR REPLACE INTO host_started VALUES (1, ?)", useId);
      this.lastStarted = useId;
    }
    this.startedFrom = useId;
    if (over && !moving) this.unmarkFreeze();
    if (opts.script) {
      if (this.restoring) return this.host.abort?.("undo"), busy();
      this.scriptRun = { id: spec.loaderId, worker };
    }
    const cls = spec.cls;
    this.restOver();
    return facets.get("obj", () => ({ class: useWorker.getDurableObjectClass(cls) }));
  }

  private async serve(spec: HostSpec, request: Request, opts: HostOpOptions): Promise<Response> {
    // quiet: a move's own operation (HostOpOptions): not metered here (the
    // caller counts it), its size not reported (the caller notes it)
    const after = this.begin(spec, opts.quiet);
    try {
      return await this.serveOne(spec, request, opts);
    } finally {
      this.end(opts.quiet, after);
    }
  }

  private async serveOne(spec: HostSpec, request: Request, opts: HostOpOptions): Promise<Response> {
    if (!spec.internal && this.inFlight >= HOST_LIMITS.maxInFlight) return busy();
    // The company's monthly budget is reached (its last answer): visitors
    // and env.OBJECTS requests get the budget page; OpenPolsia's own
    // operations go on
    // A visitor the edge sent: its record (checked every 2 s) says the
    // budget is open, so a raise lifts the stop here as fast
    if (spec.open) this.budget = null;
    if (!spec.internal && this.budgetReached()) return budgetReachedPage(this.budget!.until);
    if (!spec.internal) {
      const refused = await this.lease(spec);
      if (refused) return tooManyBusy(refused);
      // Again after the wait, synchronously with taking a place
      if (this.inFlight >= HOST_LIMITS.maxInFlight) return busy();
    }
    // Without a saved card: no WebSockets (hibernated ones keep the object
    // running between requests)
    if (spec.tier !== "paid" && isWebSocketRequest(request)) return plainText(FREE_REFUSED.websockets, 403);
    // A move's freeze closed the sockets there were, and takes no new one: it
    // could wake the object, or outlive the freeze in the class for it
    if (isWebSocketRequest(request)) {
      const wait = () => this.startedFrom?.endsWith(MOVING_ID) || this.frozen();
      if (wait()) await this.thaw();
      if (wait()) return moving(spec.capture);
    }
    this.inFlight++;
    try {
      // An object besides App "main" without the card gate (after it was lost):
      // kept, read-only
      const op = request.headers.get(OP_HEADER);
      const reads = request.method === "GET" || request.method === "HEAD" || op === "query" || op === MOVE_COUNTS_OP || op === MOVE_EXPORT_OP;
      if (spec.tier !== "paid" && !(spec.cls === MAIN_CLASS && spec.name === MAIN_OBJECT) && !reads) {
        return Response.json({ error: "This object is read-only without a saved card (Durable Objects besides the app's main one need a saved card with a monthly top-up or auto-recharge)." }, { status: 403 });
      }
      const facet = await this.start(spec, opts);
      if (facet instanceof Response) return facet;
      // The object learns its name (for alarms set in its constructor) and
      // how it may write now
      const headers = new Headers(request.headers);
      headers.set(OBJECT_HEADER, spec.name);
      const mode = this.modeFor(spec);
      headers.set(OBJECT_MODE_HEADER, mode);
      const inner = new Request(request, { headers });
      const aborts = this.aborts;
      const ask = async () => {
        try {
          return (await inFacet(() => facet.fetch(inner))) as Response;
        } catch (e) {
          // Read-only, cut off by the freeze's restart (freezeSome): try again soon
          if (mode === "moving" && this.aborts !== aborts) return moving(spec.capture);
          return crash(plainStop(e, spec));
        } finally {
          if (opts.script && this.scriptRun?.id === spec.loaderId) this.scriptRun = null;
        }
      };
      // Before runCaptured: it takes the error off the answer and throws it.
      // (A move's own operation keeps its explanation)
      const call = async () => {
        const res = await ask();
        return (mode === "moving" && !opts.quiet && movingWait(res, spec.capture)) || res;
      };
      let res: Response;
      if (spec.capture) {
        // A request through env.OBJECTS: its lines are kept here
        const lines: CapturedLog[] = [];
        let error: string | null = null;
        try {
          res = await runCaptured(call, request, lines);
        } catch (e) {
          error = String((e as Error)?.stack || (e as Error)?.message || e);
          res = failed();
        }
        this.queueLines(spec, lines.map((l) => ({ ...l, text: `${spec.cls} ${spec.name}: ${l.text}` })), error);
      } else res = await call();
      if (opts.quiet) return res;
      const bytes = Number(res.headers.get(DB_BYTES_HEADER));
      if (res.headers.has(DB_BYTES_HEADER) && Number.isFinite(bytes)) this.noteSize(spec, bytes);
      this.count(spec, usageOfAnswer(res.headers.get(USAGE_HEADER)));
      return res;
    } finally {
      this.inFlight--;
    }
  }

  /** The database size, to the company DO when it moved by sizeStep or
   *  crossed a limit. */
  private noteSize(spec: HostSpec, bytes: number) {
    if (!(bytes >= 0)) return;
    const lim = APP_OBJECT_LIMITS[spec.tier];
    const prev = this.reportedBytes;
    const crossed = (prev > lim.soft) !== (bytes > lim.soft) || (prev > lim.hard) !== (bytes > lim.hard);
    if (prev >= 0 && Math.abs(bytes - prev) < HOST_LIMITS.sizeStep && !crossed) return;
    this.reportedBytes = bytes;
    this.waitUntil(this.control(spec.companyId).appObjectSize(spec.app, spec.env, spec.cls, spec.name, bytes));
  }

  /** Log lines of env.OBJECTS requests and calls and of alarms, sent to the
   *  company DO in batches. */
  private queueLines(spec: HostSpec, lines: CapturedLog[], error: string | null) {
    if (!lines.length && !error) return;
    if (!this.pendingLines) this.pendingLines = { spec, lines: [], errors: [] };
    this.pendingLines.lines.push(...lines);
    if (error) this.pendingLines.errors.push(error.slice(0, 4000));
    if (this.pendingLines.lines.length >= HOST_LIMITS.logFlushLines || error) this.flushLines();
    else this.flushLater(HOST_LIMITS.logFlushMs);
  }

  /** What waits goes to the company DO later: while the object is busy
   *  after `busyMs` (it is billed anyway), once it is idle at once or
   *  within idleFlushGapMs (a pending timer keeps an idle object billed). */
  private flushLater(busyMs: number) {
    if (this.active > 0) {
      if (!this.logTimer) this.logTimer = setTimeout(() => this.flushLines(), busyMs);
      return;
    }
    const since = Date.now() - this.lastFlushAt;
    if (!this.pendingLines && since < HOST_LIMITS.usageFlushMs && this.keepable()) return this.keepUsage();
    const wait = HOST_LIMITS.idleFlushGapMs - since;
    if (wait <= 0) return this.flushLines();
    if (this.logTimer) clearTimeout(this.logTimer);
    this.logTimer = setTimeout(() => this.flushLines(), wait);
  }

  /** The usage waiting is small enough to keep in memory until the next
   *  report. */
  private keepable(): boolean {
    const keys = Object.keys(this.usage);
    if (!this.usageSpec || !keys.length) return false;
    // Only the cheap metrics wait (lost if the object is evicted first);
    // rows written, the expensive one, are always reported when idle
    if (!keys.every((k) => KEEPABLE_METRICS.has(k))) return false;
    return usageCost(this.usage as UsageAmounts).total < HOST_LIMITS.keepUsd;
  }

  /** Keep the waiting usage in memory until the next report (no timer). */
  private keepUsage() {
    if (this.logTimer) clearTimeout(this.logTimer);
    this.logTimer = null;
  }

  // ----- Metering (usage.ts) -----

  /** A call into this object starts: one request, and the object is busy
   *  from the first one at a time to the end of the last. */
  private begin(spec: HostSpec, quiet?: boolean): number {
    // A move's own operation (quiet): counted in `moves` (those in
    // progress), not in `active` (freeze doesn't wait for it: a move
    // freezes an object between its own steps), not metered here
    if (quiet) {
      this.moves++;
      return -1;
    }
    // Busy first, so the count waits for the end of the call
    if (this.active++ === 0) this.activeSince = Date.now();
    this.count(spec, { do_requests: 1 });
    // (Which freeze it came after: end() says whether it began before the last)
    return this.freezes;
  }
  private end(quiet?: boolean, after = -1) {
    // (a facet out of subrequests restarts once nothing runs)
    if (quiet) return void (!--this.moves && !this.active && this.facetSpent && this.restartSpent());
    if (after >= 0 && after < this.freezes && this.beforeFreeze > 0) this.beforeFreeze--;
    if (--this.active > 0) return;
    this.active = 0;
    // (not under a move's operation: at its end, above)
    if (this.facetSpent && !this.moves) this.restartSpent();
    if (this.usageSpec) this.count(this.usageSpec, { do_ms: Math.max(0, Date.now() - this.activeSince) });
    // Idle: what waits goes now (no timer keeps the object billed)
    if (this.pendingLines || Object.keys(this.usage).length) this.flushLater(HOST_LIMITS.usageFlushMs);
  }

  /** Add to what goes to the company DO with the next report. */
  private count(spec: HostSpec, m: Record<string, number> | null, quiet?: boolean) {
    // (quiet: with a report this doesn't start)
    if (!m) return;
    // Usage from another UTC day waits: sent first, on its own day
    const now = Date.now();
    if (!quiet && this.usageSince && dayOf(this.usageSince) !== dayOf(now) && Object.keys(this.usage).length) this.flushLines();
    this.usageSpec = spec;
    let any = false;
    for (const [k, v] of Object.entries(m)) {
      if (!(v > 0)) continue;
      this.usage[k] = (this.usage[k] || 0) + v;
      any = true;
    }
    if (any && !this.usageSince) this.usageSince = now;
    if (any && !quiet) this.flushLater(HOST_LIMITS.usageFlushMs);
  }

  /** A place among the company's busy objects (the company DO counts them,
   *  outside the sandbox): kept a few seconds and renewed while this object
   *  is used. The refusal's text, or null. When the company DO can't be
   *  asked, the object goes on (the budget still counts it).
   *  Only who has to waits for the company DO (it can be far or busy): not
   *  a renewal while the place is still held, and not an object the app's
   *  config names (boundedObject). Those go on and ask meanwhile; after a
   *  no, calls wait for its answer again until it is yes. An alarm without
   *  a place always waits. */
  private lease(spec: HostSpec, alarm = false): Promise<string | null> {
    const left = this.leaseUntil - Date.now();
    if (left > HOST_LIMITS.leaseRenewMs) return Promise.resolve(null);
    if (left > 0 || (!alarm && !this.leaseRefused && boundedObject(spec))) {
      // (not as an alarm: a no here takes no turn)
      this.waitUntil(this.askLease(spec, false));
      return Promise.resolve(null);
    }
    return this.askLease(spec, alarm);
  }
  private askLease(spec: HostSpec, alarm: boolean): Promise<string | null> {
    if (!this.leasing) {
      this.leasing = this.control(spec.companyId)
        .appObjectLease(spec.app, spec.env, spec.cls, spec.name, alarm)
        .then((r) => {
          if ("error" in r) {
            this.leaseRetryMs = Math.max(60_000, Number(r.retryMs) || 0);
            this.leaseRefused = true;
            this.leaseUntil = 0;
            return r.error;
          }
          this.leaseRefused = false;
          this.leaseUntil = Date.now() + r.ms;
          this.leasesFree = typeof r.free === "number" ? r.free : null;
          return null;
        })
        .catch(() => null)
        .finally(() => {
          this.leasing = null;
        });
    }
    return this.leasing;
  }

  /** What the company DO last said: the monthly budget is reached. */
  private budgetReached(): boolean {
    const b = this.budget;
    return !!b && Date.now() - b.at < HOST_LIMITS.budgetMs && Date.parse(b.until) > Date.now();
  }

  /** The company DO's answer to a report: the budget as it is now. When it
   *  was just reached, the object's facet stops once (its WebSockets, also
   *  hibernated ones, close: checked on Cloudflare). */
  private heard(answer: ReportAnswer | undefined) {
    if (!answer || typeof answer !== "object") return;
    if (!answer.budget) {
      this.budget = null;
      return;
    }
    this.budget = { until: answer.budget, at: Date.now() };
    // Once per stop: a raise and a second stop in the same month closes
    // the facet again
    const stop = `${answer.budget}#${answer.stop ?? 0}`;
    if (this.budgetClosed !== stop) {
      this.budgetClosed = stop;
      void this.abortApp("This app's monthly budget is reached.");
    }
  }

  /** Send the waiting lines and usage now (also used by tests). A report
   *  the company DO didn't take is sent again next time, with its id (the
   *  DO counts an id once). */
  flushLines() {
    if (this.logTimer) clearTimeout(this.logTimer);
    this.logTimer = null;
    this.lastFlushAt = Date.now();
    const p = this.pendingLines;
    this.pendingLines = null;
    const usage = this.usage;
    this.usage = {};
    const since = this.usageSince;
    this.usageSince = 0;
    const spec = p?.spec || this.usageSpec;
    if (spec && (p || Object.keys(usage).length)) {
      this.unsent.push({
        requests: 0,
        logs: p && p.lines.length ? [{ app: p.spec.app, env: p.spec.env, lines: p.lines.slice(-1000) }] : [],
        errors: p ? p.errors.slice(-5).map((message) => ({ app: p.spec.app, env: p.spec.env, message })) : [],
        hits: [],
        ...(Object.keys(usage).length ? { usage: [{ app: spec.app, env: spec.env, m: usage, ...(since ? { at: since } : {}) }] } : {}),
        id: crypto.randomUUID()
      });
      while (this.unsent.length > HOST_LIMITS.unsentReports) this.unsent.shift();
    }
    if (!spec || !this.unsent.length) return;
    const reports = this.unsent.splice(0);
    const control = this.control(spec.companyId);
    this.waitUntil(
      (async () => {
        for (let i = 0; i < reports.length; i++) {
          try {
            this.heard(await control.appEdgeReport(reports[i]));
          } catch (e) {
            // Kept for the next flush (newer ones after it)
            this.unsent.unshift(...reports.slice(i));
            while (this.unsent.length > HOST_LIMITS.unsentReports) this.unsent.shift();
            throw e;
          }
        }
      })()
    );
  }
}

/** An object there is one of per environment because the app's config names
 *  it (a KV namespace, a D1 database) or its class is App: at most 41 per
 *  environment. Other classes have as many objects as the app names, and
 *  app code can name any of them, also of the KV and D1 classes (a KV
 *  namespace by a D1 database's name too). */
function boundedObject(spec: HostSpec): boolean {
  if (spec.cls === MAIN_CLASS) return spec.name === MAIN_OBJECT;
  return (spec.cls === KV_CLASS || spec.cls === D1_CLASS) && !!spec.stores?.[spec.cls]?.includes(spec.name);
}

/** The lines the wrapper sent with a call or an alarm, tagged. */
function linesOf(raw: unknown, tag: string): CapturedLog[] {
  if (typeof raw !== "string" || !raw) return [];
  return parseLogHeader(raw).map((l) => ({ ...l, text: `${tag}: ${l.text}` }));
}

/** env.__OBJECTS of the app's sandbox, made by the AppHost that runs it. */
function objectsProps(spec: HostSpec): ObjectsProps {
  const { cls: _c, name: _n, capture: _cap, internal: _i, ...rest } = spec;
  return rest;
}

/**
 * env.__OBJECTS of an app's sandbox (the wrapper makes env.OBJECTS of it):
 * the app's own Durable Objects, of its company, app and environment only
 * (the props are fixed by OpenPolsia) and of the classes its version
 * exports. A new name makes a new object (the company's limit applies:
 * none besides App "main" on the free plan).
 */
export class AppObjects extends WorkerEntrypoint<Env, ObjectsProps> {
  // env.FILES: each key in its company's bucket (region-files.ts)
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, regionEnv(env));
  }
  private target(cls: unknown, name: unknown): HostSpec {
    const p = (this.ctx as any).props as ObjectsProps;
    if (!p || !p.companyId) throw new Error("env.OBJECTS isn't set up for this app.");
    if (!validClassName(cls) || !p.classes.includes(cls)) throw new Error(`This app has no Durable Object class ${JSON.stringify(String(cls)).slice(0, 80)} (it exports: ${p.classes.join(", ") || "none"}).`);
    if (!validObjectName(name)) throw new Error(`Invalid object name ${JSON.stringify(String(name)).slice(0, 80)}: use 1-64 letters, digits, "-", "_" and "." (starting with a letter or digit).`);
    return { ...p, cls, name, capture: true };
  }
  /** fetch(request) on an object: the wrapper's stub says which in a
   *  header (a fetch, not an RPC method, so a WebSocket upgrade passes) */
  async fetch(request: Request): Promise<Response> {
    const t = request.headers.get(OBJECT_TARGET_HEADER) || "";
    const i = t.indexOf("/");
    const spec = this.target(t.slice(0, i), t.slice(i + 1));
    const res = await hostStub(this.env, spec, spec.cls, spec.name).fetch(withSpec(request, spec));
    return withoutHeaders(res, [DB_BYTES_HEADER, USAGE_HEADER, LOG_HEADER, EXC_HEADER, SIGNUP_HEADER, "x-openpolsia-busy"]);
  }
  /** Any other method of the object (RPC) */
  async call(cls: string, name: string, method: string, args: unknown[]): Promise<unknown> {
    const spec = this.target(cls, name);
    return hostStub(this.env, spec, cls, name).call(spec, String(method), Array.isArray(args) ? args : []);
  }
  /** ... for a preview's request that says where its time went
   *  (app-timing.ts): the same call, and the parts of its wait. */
  async callTimed(cls: string, name: string, method: string, args: unknown[]): Promise<{ value: unknown; parts: number[] }> {
    const spec = this.target(cls, name);
    const began = Date.now();
    const r = (await hostStub(this.env, spec, cls, name).call(spec, String(method), Array.isArray(args) ? args : [], true)) as { value: unknown; parts: number[] } | null;
    // While a release rolls out, the host can still be the one before: the value itself
    if (!Array.isArray(r?.parts)) return { value: r, parts: [] };
    return { value: r.value, parts: [Date.now() - began, ...r.parts] };
  }
  /** What an object's WebSocket handlers used (the wrapper sends it every
   *  100 messages or 10 seconds: there is no answer to carry it), to the
   *  company DO; the answer says whether the monthly budget is reached. */
  async reportUsage(cls: string, used: unknown): Promise<{ budget: string | null }> {
    // The object's name isn't needed (nor always known: a socket can wake
    // the object before any request names it): the props fix the rest
    const spec = this.target(cls, MAIN_OBJECT);
    const m = usageOfAnswer(used);
    if (!m) return { budget: null };
    const control = companyDo(this.env, spec.companyId) as unknown as HostControl;
    const answer = await control.appEdgeReport({ requests: 0, logs: [], errors: [], hits: [], usage: [{ app: spec.app, env: spec.env, m }], id: crypto.randomUUID() });
    return { budget: answer?.budget || null };
  }
  /** The object's own alarm (its wrapper calls this; "alarm" itself is a
   *  name RPC doesn't allow) */
  async setAlarmOf(cls: string, name: string, op: "set" | "get" | "delete", time: number | null): Promise<number | null> {
    const spec = this.target(cls, name);
    if (op !== "set" && op !== "get" && op !== "delete") throw new Error("Unknown alarm operation.");
    return hostStub(this.env, spec, cls, name).alarmOp(spec, op, time);
  }
}
