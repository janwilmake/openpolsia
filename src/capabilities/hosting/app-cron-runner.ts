// The runners of cron runs (app-crons.ts): one Durable Object of OpenPolsia
// per (company, app, environment, cron, slot), named
// `${companyId}:${key}:${env}:${cron}:${slot}`. A cron may have up to
// CRON_LIMITS.overlap runs at once (as on Cloudflare), and a Durable Object
// runs one alarm at a time, so each run gets a slot of its own: slot 0, 1
// or 2, picked by the company DO from the runs still going.
//
//   company DO (alarm): due cron -> app_cron_run row (started) -> start(job)
//   runner (its own alarm): scheduled() in the app's sandbox or App "main"
//                           -> appCronDone(report) to the company DO
//
// The company DO only dispatches: its one alarm (alarmWithCrons) never waits
// for a run, so a run of 15 minutes holds up none of the company's other
// crons, posts or tasks. The runner holds no app code: the run goes where it
// always went, with the app's normal env, secrets, FILES and limits:
// - a class App: the internal SCHEDULED_OP on App "main" (its AppHost, its
//   database), as hostOp from OpenPolsia's own code;
// - any other worker: the app's sandbox through the Worker Loader, made as
//   the company DO made it (sandboxBindings: FILES, the gateway, OBJECTS,
//   the tail for real CPU), its code from the company DO (appHostCode).
// Why not a class inside the app's sandbox (like the queues' __Queue): a
// class App's scheduled() must run in App "main" to have its database, a
// sandbox class can't send internal operations (visitors' headers are
// stripped), and it would count as one of the app's Durable Objects.
//
// The run's deadline (job.timeoutMs, CRON_LIMITS.timeoutMs: 15 minutes) is
// kept by the runner itself, whatever the app's code and wrapper do: a
// little after the deadline (CRON_RUNNER.stopGraceMs) it aborts the call
// into the sandbox (its waitUntil work is inside that call) and records the
// run as stopped; a class App's call can't be aborted by RPC, so the report
// says late and the company DO stops App "main"'s facet. Before that the
// wrapper stops the run itself at the deadline (SCHEDULED_JS), with its
// logs. An alarm handler may
// run 15 minutes on Cloudflare, so the deadline ends
// CRON_RUNNER.alarmMarginMs before the alarm's own end: the result is
// always recorded.
//
// A lease (table cron_lease, one row) is written before the run: when the
// runner restarts in the middle of one (an OpenPolsia update, a crash), the
// next alarm (Cloudflare's retry, or the watchdog alarm set at the start)
// finds it "running" and reports the run as failed, like a queue's lease.
// A report the company DO didn't take is kept and sent again (the company
// DO takes a run's logs and metering once). While a lease waits, start()
// answers busy and the company DO tries another slot. abort() ends a run
// early: the app was deleted or turned off, the company deleted, the plan
// paused.

import { firstHere } from "../../platform/fresh-server";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { hostStub, hostOp } from "./app-host";
import { appLimits, runLimits, plainStop, runCpu, type SandboxCpu, sandboxBindings, withBindings, runCaptured, type AppEnv, type CapturedLog, type HostSpec, type ObjectsProps, type SandboxCode, type SandboxExports, type Tier } from "./app-serve";
import { OP_HEADER, SCHEDULED_OP } from "./runtime-api";
import { companyDo } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

declare module "../../platform/types" {
  interface Env {
    /** The runners of cron runs (app-cron-runner.ts) */
    APP_CRON?: DurableObjectNamespace;
  }
}

export const CRON_RUNNER = {
  /** A job whose alarm didn't fire within this long after it was
   *  dispatched isn't run anymore (it counts as failed) */
  startLateMs: 5 * 60_000,
  /** How much longer than the deadline the runner waits for the wrapper's
   *  own "stopped" answer before it aborts the call itself (at most; a short
   *  test deadline waits as long as itself) */
  stopGraceMs: 5_000,
  /** An alarm handler's wall time on Cloudflare; the deadline ends
   *  `alarmMarginMs` before it (the runner's own wait `endMarginMs`), so
   *  the result is always recorded */
  alarmWallMs: 15 * 60_000,
  alarmMarginMs: 20_000,
  endMarginMs: 5_000,
  /** A watchdog alarm this long after the deadline (and the grace): a
   *  handler that was cut off still gets its run reported */
  watchdogMs: 60_000,
  /** A report the company DO didn't take: sent again after this, at most
   *  `reportTries` times */
  reportRetryMs: 30_000,
  reportTries: 10,
  /** Log lines sent with a report (the newest) */
  reportLines: 1000
} as const;

/** One run, as the company DO hands it to a runner. */
export interface CronJob {
  run: string;
  companyId: string;
  app: string;
  key: string;
  env: AppEnv;
  name: string;
  slot: number;
  /** event.cron (the schedule, or a wrangler cron's own text) */
  cron: string;
  scheduledTime: number;
  /** The deadline of the run (ms) */
  timeoutMs: number;
  dispatchedAt: number;
  /** Where it runs: App "main" (a class App), or the app's sandbox; main:
   *  "entry": "default", App "main" runs it when the default export has no
   *  scheduled handler */
  target: { host: HostSpec } | { sandbox: { versionId: string; loaderId: string; tier: Tier; objects?: ObjectsProps; main?: HostSpec } & SandboxCpu };
}

/** A run's result, to the company DO (CompanyDO.appCronDone). */
export interface CronReport {
  run: string;
  app: string;
  env: AppEnv;
  name: string;
  ok: boolean;
  error?: string;
  ms: number;
  /** Past its deadline (a class App's facet may still run it) */
  late?: boolean;
  /** It ran on App "main" (metered there; its facet can be stopped) */
  facet?: boolean;
  /** It never ran (no sandbox time to meter) */
  notRun?: boolean;
  /** Stopped by OpenPolsia (abort: the app off or deleted, the plan
   *  paused): failed, but not the app's error */
  stopped?: boolean;
  logs: CapturedLog[];
}

/** The company DO's RPC methods a runner uses (company-do.ts). */
interface CronControl {
  appHostCode(app: string, env: AppEnv, versionId: string): Promise<SandboxCode>;
  appCronDone(report: CronReport): Promise<void>;
}

/** The runner's name (one per cron and slot of an app environment). */
export function cronRunnerName(ref: { companyId: string; key: string; env: AppEnv }, name: string, slot: number): string {
  return `${ref.companyId}:${ref.key}:${ref.env}:${name}:${slot}`;
}

/** "15 minutes", "0.1 seconds" */
export function cronDuration(ms: number): string {
  return ms >= 120_000 ? `${Math.round(ms / 6_000) / 10} minutes` : `${Math.round(ms) / 1000} seconds`;
}

const LEASE_SQL = `CREATE TABLE IF NOT EXISTS cron_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  run TEXT NOT NULL,
  job TEXT NOT NULL,
  state TEXT NOT NULL,
  report TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
)`;

interface Lease {
  run: string;
  job: CronJob;
  state: "queued" | "running" | "done";
  report: CronReport | null;
  tries: number;
  at: number;
}

interface RunnerState {
  storage: { sql: any; setAlarm(t: number): Promise<void>; deleteAlarm(): Promise<void>; sync?: () => Promise<void> };
  exports?: SandboxExports;
}

function checkJob(j: any): j is CronJob {
  if (!j || typeof j !== "object") return false;
  for (const k of ["run", "companyId", "app", "key", "name", "cron"]) if (typeof j[k] !== "string" || !j[k]) return false;
  if (j.env !== "preview" && j.env !== "production") return false;
  for (const k of ["slot", "scheduledTime", "timeoutMs", "dispatchedAt"]) if (!Number.isFinite(Number(j[k]))) return false;
  return !!j.target && typeof j.target === "object" && ("host" in j.target || "sandbox" in j.target);
}

export class AppCronRunner extends DurableObject<Env> {
  private st: RunnerState;
  private bindings: Env;
  /** The run this instance is running now, and how to end it early */
  private current: string | null = null;
  private cancel: ((error: string) => void) | null = null;
  /** An abort that came before the run's call started */
  private cancelled: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
    this.st = ctx as unknown as RunnerState;
    this.bindings = env;
    this.st.storage.sql.exec(LEASE_SQL);
  }

  private control(companyId: string): CronControl {
    return companyDo(this.bindings, companyId) as unknown as CronControl;
  }

  private lease(): Lease | null {
    const row = [...this.st.storage.sql.exec("SELECT run, job, state, report, tries, at FROM cron_lease WHERE id = 1")][0] as any;
    if (!row) return null;
    try {
      return { run: String(row.run), job: JSON.parse(row.job), state: row.state, report: row.report ? JSON.parse(row.report) : null, tries: Number(row.tries) || 0, at: Number(row.at) || Date.now() };
    } catch {
      this.st.storage.sql.exec("DELETE FROM cron_lease");
      return null;
    }
  }

  /** The company DO hands over a run: kept, and the alarm set for now.
   *  `busy` when this slot still has one (running, waiting to start, or its
   *  report not taken yet): the company DO tries another slot. A lease left
   *  by an earlier instance is reported first (failed, or its kept result).
   *  The same run again (a retry) is taken once. */
  async start(job: CronJob): Promise<{ ok: true } | { busy: string }> {
    if (!checkJob(job)) throw new Error("Bad cron job.");
    const old = this.lease();
    if (old && old.run === job.run) return { ok: true };
    if (this.current) return { busy: `The runner of slot ${job.slot} still runs an earlier run of ${job.name}.` };
    if (old) {
      if (old.state === "queued" && Date.now() - Number(old.job.dispatchedAt) <= CRON_RUNNER.startLateMs) {
        return { busy: `The runner of slot ${job.slot} has an earlier run of ${job.name} waiting to start.` };
      }
      await this.settle(old);
      if (this.lease()) return { busy: `The runner of slot ${job.slot} is still reporting an earlier run of ${job.name}.` };
    }
    this.st.storage.sql.exec(
      "INSERT OR REPLACE INTO cron_lease (id, run, job, state, report, tries, at) VALUES (1, ?, ?, 'queued', NULL, 0, ?)",
      job.run,
      JSON.stringify(job),
      Date.now()
    );
    await this.st.storage.setAlarm(Date.now());
    return { ok: true };
  }

  /** A lease of an instance that is gone: its result if it has one, else
   *  failed (it stopped, or never started). Kept as done and sent like any
   *  report (sent again when the company DO doesn't take it). */
  private async settle(l: Lease) {
    const report =
      l.report ||
      failed(
        l.job,
        l.state === "running" ? Date.now() - l.at : 0,
        l.state === "running"
          ? "The run stopped before it ended: its runner restarted (an OpenPolsia update or a crash). It counts as failed."
          : "The run never started (its runner didn't wake in time). It counts as failed.",
        l.state !== "running"
      );
    if (!l.report) this.st.storage.sql.exec("UPDATE cron_lease SET state = 'done', report = ? WHERE run = ?", JSON.stringify(report), l.run);
    await this.send(l.job, report, l.tries);
  }

  /** End a run early (the app deleted or turned off, the company deleted,
   *  the plan paused): a run going is stopped as at its deadline, one
   *  waiting to start never starts. Its report says why. False when this
   *  runner doesn't have it. */
  async abort(run: string, reason: string): Promise<boolean> {
    const why = `Stopped: ${String(reason || "OpenPolsia stopped it.").slice(0, 300)}`;
    if (this.current === run) {
      if (this.cancel) this.cancel(why);
      else this.cancelled = why;
      return true;
    }
    const l = this.lease();
    if (!l || l.run !== run || l.state !== "queued") return false;
    await this.settle({ ...l, report: { ...failed(l.job, 0, why, true), stopped: true } });
    return true;
  }

  async alarm(): Promise<void> {
    const l = this.lease();
    if (!l || this.current) return;
    if (l.state === "done" && l.report) return this.send(l.job, l.report, l.tries);
    if (l.state === "running" || l.state === "done") return this.settle(l);
    const job = l.job;
    if (Date.now() - Number(job.dispatchedAt) > CRON_RUNNER.startLateMs) return this.settle(l);
    const alarmStart = Date.now();
    this.current = job.run;
    let report: CronReport;
    try {
      // The lease says "running" (durable before the app's code runs), and
      // a watchdog alarm: a handler cut off on the way still gets reported
      const grace = Math.min(CRON_RUNNER.stopGraceMs, Number(job.timeoutMs));
      this.st.storage.sql.exec("UPDATE cron_lease SET state = 'running', at = ? WHERE run = ?", alarmStart, job.run);
      await this.st.storage.setAlarm(alarmStart + Number(job.timeoutMs) + grace + CRON_RUNNER.watchdogMs);
      try {
        if (typeof this.st.storage.sync === "function") await this.st.storage.sync();
      } catch {}
      report = await this.execute(job, alarmStart, grace);
    } finally {
      this.current = null;
      this.cancel = null;
      this.cancelled = null;
    }
    this.st.storage.sql.exec("UPDATE cron_lease SET state = 'done', report = ? WHERE run = ?", JSON.stringify(report), job.run);
    await this.send(job, report, 0);
  }

  /** The report to the company DO; kept and sent again when it fails. */
  private async send(job: CronJob, report: CronReport, tries: number) {
    try {
      await this.control(job.companyId).appCronDone(report);
    } catch (e) {
      if (tries + 1 < CRON_RUNNER.reportTries) {
        this.st.storage.sql.exec("UPDATE cron_lease SET tries = ? WHERE run = ?", tries + 1, job.run);
        await this.st.storage.setAlarm(Date.now() + CRON_RUNNER.reportRetryMs);
        return;
      }
      console.error("cron runner: report dropped", job.app, job.name, String(e).slice(0, 200));
    }
    this.st.storage.sql.exec("DELETE FROM cron_lease WHERE run = ?", job.run);
    if (!this.lease()) await this.st.storage.deleteAlarm();
  }

  /** The run: the app's scheduled handler through its wrapper, with the
   *  deadline; its console lines come back with the result. At the deadline
   *  (and the grace) the call is aborted and the run recorded as stopped,
   *  whether or not the app's runtime stopped it itself. */
  private async execute(job: CronJob, alarmStart: number, grace: number): Promise<CronReport> {
    // The deadline, within what is left of this alarm's wall time
    const left = CRON_RUNNER.alarmWallMs - (Date.now() - alarmStart);
    const deadline = Math.max(1, Math.min(Number(job.timeoutMs), left - CRON_RUNNER.alarmMarginMs));
    const stopAt = Math.max(deadline, Math.min(deadline + grace, left - CRON_RUNNER.endMarginMs));
    const made = () =>
      new Request("https://openpolsia.internal/__openpolsia/scheduled", {
        method: "POST",
        headers: { [OP_HEADER]: SCHEDULED_OP, "Content-Type": "application/json" },
        body: JSON.stringify({ name: job.name, cron: job.cron, scheduledTime: Math.round(Number(job.scheduledTime)), timeoutMs: deadline })
      });
    const request = made();
    const lines: CapturedLog[] = [];
    const started = Date.now();
    const t = job.target;
    let facet = "host" in t;
    const stop = new AbortController();
    const result = async (res: Response) => (await res.json().catch(() => ({ ok: false, error: `The app answered ${res.status} without a result.` }))) as Record<string, any>;
    const settled = (async (): Promise<Record<string, any>> => {
      try {
        const data = await result(await runCaptured(() => this.call(job, request, stop.signal), request, lines));
        // "entry": "default" and scheduled() only in class App: App "main" runs it
        const main = "sandbox" in t ? t.sandbox.main : undefined;
        if (!data.noHandler || !main) return data;
        facet = true;
        const again = made();
        return await result(await runCaptured(() => hostOp(hostStub(this.bindings, main, main.cls, main.name), main, again), again, lines));
      } catch (e) {
        return { ok: false, error: String((e as Error)?.stack || (e as Error)?.message || e).slice(0, 2000) };
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<Record<string, any>>((resolve) => {
      const end = (data: Record<string, any>) => {
        clearTimeout(timer);
        resolve(data);
        stop.abort(new Error(String(data.error)));
      };
      timer = setTimeout(() => end({ ok: false, late: true, error: `Stopped after ${cronDuration(deadline)} (the limit of one cron run).` }), stopAt);
      this.cancel = (error) => end({ ok: false, late: true, stopped: true, error });
      if (this.cancelled) this.cancel(this.cancelled);
    });
    const data = await Promise.race([settled, stopped]);
    clearTimeout(timer);
    const ok = data.ok === true;
    return {
      run: job.run,
      app: job.app,
      env: job.env,
      name: job.name,
      ok,
      ...(ok ? {} : { error: String(data.error || "The cron run failed.").slice(0, 4000) }),
      ms: Date.now() - started,
      ...(data.late ? { late: true } : {}),
      ...(data.stopped ? { stopped: true } : {}),
      ...(facet ? { facet: true } : {}),
      logs: lines.slice(-CRON_RUNNER.reportLines)
    };
  }

  /** The request to the app: App "main" on its AppHost, or the sandbox.
   *  `signal` aborts the sandbox's call (fetch, not RPC: it takes one); App
   *  "main"'s op is RPC, which can't, so its facet is stopped instead. */
  private async call(job: CronJob, request: Request, signal: AbortSignal): Promise<Response> {
    const t = job.target;
    if ("host" in t) return hostOp(hostStub(this.bindings, t.host, t.host.cls, t.host.name), t.host, request);
    const loader = this.bindings.LOADER;
    if (!loader) throw new Error("Worker apps aren't available here (no LOADER binding).");
    const s = t.sandbox;
    // (made in the company's region: its own id's is the company's)
    const p = { companyId: job.companyId, app: job.app, env: job.env, tier: s.tier, region: (this.ctx.id as { jurisdiction?: string } | undefined)?.jurisdiction === "eu" ? ("eu" as const) : null };
    const bindings = sandboxBindings(this.st.exports, !!this.bindings.FILES, p, s.objects, { tail: true, cpu: s });
    const worker = loader.get(s.loaderId, async () => withBindings(await this.control(job.companyId).appHostCode(job.app, job.env, s.versionId), bindings, s));
    // (its own count: many visits don't take the crons' raised runs)
    const cpu = await runCpu(this.bindings, `${job.companyId}:cron`, s);
    return worker
      .getEntrypoint(null, { limits: runLimits(cpu) })
      .fetch(request, { signal })
      .catch((e) => {
        throw plainStop(e, cpu);
      });
  }
}

/** A run that failed before or outside the app's code. */
function failed(job: CronJob, ms: number, error: string, notRun: boolean): CronReport {
  return {
    run: job.run,
    app: job.app,
    env: job.env,
    name: job.name,
    ok: false,
    error,
    ms: Math.max(0, ms),
    ...("host" in job.target ? { facet: true } : {}),
    ...(notRun ? { notRun: true } : {}),
    logs: []
  };
}
