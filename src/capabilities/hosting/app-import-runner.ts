// The runners of a bulk R2 import through the move kit (import-jobs.ts,
// copyR2Page): Durable Objects of OpenPolsia named
// `${companyId}:${job}:${slot}`, IMPORT_JOB_LIMITS.r2Runners per job. Each
// has its own subrequests and connections, so a job copies that many pages
// at once, where one step of the company DO's alarm copied three objects at
// a time (about 7 a second; 650,000 small objects took a day).
//
//   company DO (alarm, every few seconds): start(slot) for each runner of a
//     running job that hasn't asked for a while
//   runner (its own alarm): appImportClaim -> a page of keys and the kit's
//     address and token -> copyR2Page -> appImportReport -> the next page,
//     until its alarm's subrequests or time are spent; then its next alarm
//
// The runner keeps no token and no page: the company DO hands them out at
// each claim and keeps the job (its pages, counts, failures, the leases).
// A report is saved before it is sent and sent again until the company DO
// takes it (once: by its id); a runner that dies with a page loses only
// its lease, and the page goes back after IMPORT_JOB_LIMITS.leaseMs. Files
// go through ScopedFiles (putMany: the storage guard, the size rows, the
// billing's size change, which the report carries to the company DO).

import { firstHere } from "../../platform/fresh-server";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../../platform/types";
import { FilesError, ScopedFiles } from "../files/files";
import { ImportError, kitR2Get, kitR2GetMany } from "./app-import";
import { IMPORT_JOB_LIMITS, JobPause, copyR2Page, type PutVerdict, type R2PagePort, type R2Report, type R2Work } from "./import-jobs";
import { companyDo } from "../../platform/company-region";
import { regionEnv } from "../../platform/region-files";

declare module "../../platform/types" {
  interface Env {
    /** The runners of bulk R2 imports (app-import-runner.ts) */
    APP_IMPORT?: DurableObjectNamespace;
  }
}

/** What a claim gives: a page, a wait (ms), or stop (the job ended or
 *  paused, or has no page free now: the company DO starts it again) */
export type ImportClaim = { work: R2Work & { lease: string } } | { wait: number } | { stop: string };

/** The company DO's RPC methods a runner uses (company-do.ts). */
export interface ImportControl {
  appImportClaim(job: string, slot: number): Promise<ImportClaim>;
  appImportReport(report: R2Report & { id: string; lease: string }): Promise<{ go: boolean }>;
}

/** The runner's name: one per job and slot */
export const importRunnerName = (companyId: string, job: string, slot: number) => `${companyId}:${job}:${slot}`;

/** A report the company DO didn't take: sent again after this */
const REPORT_RETRY_MS = 15_000;

/** The files' errors for an import: the size limit or daily limit, storage
 *  full: the founder decides; too large or a name files can't hold: the
 *  object's own; the rest again later */
export const importVerdict = (e: unknown): PutVerdict =>
  e instanceof FilesError ? (e.status === 507 || e.status === 429 ? "pause" : e.status >= 400 && e.status < 500 ? "failed" : "retry") : "retry";

const SQL = `CREATE TABLE IF NOT EXISTS import_runner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company TEXT NOT NULL,
  job TEXT NOT NULL,
  slot INTEGER NOT NULL,
  report TEXT
)`;

interface RunnerStorage {
  sql: { exec(q: string, ...a: unknown[]): Iterable<any> };
  setAlarm(t: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

export class AppImportRunner extends DurableObject<Env> {
  private storage: RunnerStorage;
  private bindings: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    // env.FILES: each key in its company's bucket (region-files.ts)
    env = regionEnv(env);
    super(ctx, env);
    firstHere();
    this.storage = (ctx as unknown as { storage: RunnerStorage }).storage;
    this.bindings = env;
    this.storage.sql.exec(SQL);
  }

  private control(companyId: string): ImportControl {
    return companyDo(this.bindings, companyId) as unknown as ImportControl;
  }

  private meta(): { company: string; job: string; slot: number; report: string | null } | null {
    return ([...this.storage.sql.exec("SELECT company, job, slot, report FROM import_runner WHERE id = 1")][0] as any) || null;
  }

  /** The company DO: copy pages of this job (again). Nothing when it
   *  already does (its alarm is set, or runs: it asks for the next page). */
  async start(o: { companyId: string; job: string; slot: number }): Promise<{ ok: true }> {
    const m = this.meta();
    if (!m || m.job !== o.job || m.company !== o.companyId || m.slot !== o.slot) {
      // Another job in this slot before: its unsent report is dropped only
      // once sent (alarm); a new job's meta waits for it
      if (m?.report) return { ok: true };
      this.storage.sql.exec("DELETE FROM import_runner");
      this.storage.sql.exec("INSERT INTO import_runner (id, company, job, slot, report) VALUES (1, ?, ?, ?, NULL)", String(o.companyId), String(o.job), Number(o.slot));
    }
    if ((await this.storage.getAlarm()) === null) await this.storage.setAlarm(Date.now());
    return { ok: true };
  }

  async alarm(): Promise<void> {
    const m = this.meta();
    if (!m) return;
    const control = this.control(m.company);
    // A report not taken yet goes first
    if (m.report) {
      try {
        const r = await control.appImportReport(JSON.parse(m.report));
        this.storage.sql.exec("UPDATE import_runner SET report = NULL WHERE id = 1");
        if (!r.go) return this.finish();
      } catch (e) {
        console.error("import runner: report not taken", String(e).slice(0, 200));
        await this.storage.setAlarm(Date.now() + REPORT_RETRY_MS);
        return;
      }
    }
    const L = IMPORT_JOB_LIMITS;
    const started = Date.now();
    let calls = 0;
    for (;;) {
      if (Date.now() - started > L.runnerMs || L.runnerCalls - calls < L.r2Page + 30) {
        await this.storage.setAlarm(Date.now());
        return;
      }
      let claim: ImportClaim;
      try {
        calls++;
        claim = await control.appImportClaim(m.job, m.slot);
      } catch (e) {
        console.error("import runner: claim failed", String(e).slice(0, 200));
        await this.storage.setAlarm(Date.now() + REPORT_RETRY_MS);
        return;
      }
      if ("stop" in claim) return this.finish();
      if ("wait" in claim) {
        await this.storage.setAlarm(Date.now() + Math.max(500, claim.wait));
        return;
      }
      const w = claim.work;
      const port = this.port(w, () => L.runnerCalls - calls, (n) => (calls += n));
      let report: R2Report;
      try {
        report = await copyR2Page(w, port, m.slot);
      } catch (e) {
        // Not one of the page's own: the page goes back (its lease) and waits
        report = { job: w.job, slot: m.slot, page: w.page, done: [], unchanged: [], gone: [], failed: [], again: [], bytes: 0, sizeDelta: 0, puts: 0, stop: { pause: false, error: String((e as Error)?.message || e).slice(0, 300) } };
      }
      const sent = { ...report, id: crypto.randomUUID(), lease: w.lease };
      this.storage.sql.exec("UPDATE import_runner SET report = ? WHERE id = 1", JSON.stringify(sent));
      try {
        calls++;
        const r = await control.appImportReport(sent);
        this.storage.sql.exec("UPDATE import_runner SET report = NULL WHERE id = 1");
        if (!r.go) return this.finish();
      } catch (e) {
        console.error("import runner: report not taken", String(e).slice(0, 200));
        await this.storage.setAlarm(Date.now() + REPORT_RETRY_MS);
        return;
      }
    }
  }

  /** The job doesn't need this runner now (the company DO starts it again) */
  private async finish() {
    this.storage.sql.exec("DELETE FROM import_runner WHERE report IS NULL");
    await this.storage.deleteAlarm();
  }

  /** copyR2Page's ends: the kit on the old worker, this app's files */
  private port(w: R2Work, left: () => number, spend: (n: number) => void): R2PagePort {
    if (!this.bindings.FILES) throw new Error("Files aren't available right now.");
    let delta = 0;
    const files = new ScopedFiles({
      bucket: this.bindings.FILES,
      db: this.bindings.DB,
      companies: this.bindings.COMPANY_DO,
      companyId: w.target.companyId,
      tier: "paid",
      scope: { kind: "app", app: w.target.app, env: w.target.env },
      onSize: (d) => (delta += d)
    });
    const kit = { base: w.kit.base, token: w.kit.token, binding: w.kit.binding };
    const path = (key: string) => `r2/${w.target.bucket}/${key}`;
    const listed = new Map(w.keys.map((x) => [x.key, x]));
    return {
      existing: async (keys) => {
        const held = await files.held(keys.map((k) => ({ path: path(k), size: listed.get(k)?.size ?? -1 })), IMPORT_JOB_LIMITS.putConcurrency);
        spend(held.heads);
        const out = new Map<string, { size: number; etag?: string }>();
        for (const k of keys) {
          const h = held.files.get(path(k));
          if (h) out.set(k, h);
        }
        return out;
      },
      getMany: (keys, maxBytes) => kitR2GetMany({ ...kit, keys, maxBytes }),
      get: (key) => kitR2Get({ ...kit, key }),
      putMany: (items) => files.putMany(items, { concurrency: IMPORT_JOB_LIMITS.putConcurrency }),
      delta: () => delta,
      verdict: importVerdict,
      pauses: (e) => e instanceof ImportError || e instanceof JobPause,
      left,
      spend
    };
  }
}

