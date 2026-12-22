// An app moves to another company of the same owner (the move tool,
// mcp-move.ts, drives it: this is each company DO's half). Nothing is lost:
// everything is copied into the new company and checked there before the
// old company lets the app go, and then it goes to the old company's trash
// (7 days), not away.
//
// What moves: the app row (a new incarnation there, so the new company's
// AppHosts start empty), every version with its files (preview, live and
// the rollback history), the documents of its folder, the secrets its
// versions list (sealed for the new company inside this DO: a value never
// leaves the two company DOs; the app's own stay the app's, the company's
// become the new company's, the owner's account secrets stay in the
// account and reach the app there as that company's rules say), the sign-ups saved for it, its analytics,
// its Durable Objects' data (each object's SQL tables and key-value keys,
// KV namespaces and D1 databases included, by the wrapper's move operations: app-runtime.ts
// MOVE_OPS_JS) and its files (R2, also its R2 buckets: files.ts
// copyAppFilesPage). Crons, vars, the KV/R2 bindings and the email, sign-in
// and payment settings are part of the versions' files.
//
// Under another name there (MoveAs), also inside one company (a rename):
// the old company hands every row out under the new name, the rest is the
// same move: the old copy keeps the old name, in the trash.
//
// The order (mcp-move.ts): plan and checks on both sides; the new app made,
// turned off ("move"); rows, secrets and a first pass of the files copied;
// the old app's objects frozen read-only (AppHost.freeze: requests still
// read, writes fail, alarms and crons wait); each object copied page by
// page and its counts checked (rows and bytes per table, keys), from its
// start again when a try stops on the way, then its alarm set in a step of
// its own (MoveIn.alarm); the files
// again (what changed meanwhile); the new app turned on, its addresses
// moved (withDomains), the old app to the trash, the new one's crons and
// alarms let go. Any failure before the
// switch: the new company's copy is deleted again (abort) and the old app
// unfrozen: as before.
//
// A move runs in the background instead (app-move-job.ts), every app's
// since 22 Dec (MOVE_LIMITS.inOneCall): the same steps, a chunk at a time
// from the old company's alarm, while the app keeps serving and writing.
// The target keeps a record of each copy coming in (app_move_copy): its
// move is alive while steps come (copyBeatMs) or its background move runs
// or waits; a copy left by a move that stopped is replaced by the next.
//
// This file is in the part every server starts: only what the rest of the
// company needs of a move (the hold: isMoving, copying, jobHolds; the
// unfreeze of a restore; the crons that wait after a move in). The steps
// themselves are in app-move-steps.ts, loaded behind late().
import type { AppEnv, HostSpec, SandboxCode, Tier } from "./app-serve";
import type { AppHostStub } from "./app-host";
import type { AccountSecrets } from "../../platform/secrets";
import { companyDo } from "../../platform/company-region";

/** What a move may take at once: the objects' data (their last reported
 *  sizes), objects, a page between the DOs, the freeze. */
export const MOVE_LIMITS = {
  /** Over these, the move runs in the background (app-move-job.ts) */
  objectBytes: 200 * 1024 * 1024,
  objects: 200,
  files: 2_000,
  /** ... and over these it doesn't move at all */
  jobObjects: 5_000,
  jobBytes: 5 * 1024 * 1024 * 1024,
  pageBytes: 2_000_000,
  /** A page that stopped the object is asked again smaller, down to this */
  minPageBytes: 30_000,
  rowsPage: 200,
  freezeMs: 10 * 60_000,
  /** From the start of the copy to the switch: no deploys, scripts or new objects */
  holdMs: 30 * 60_000,
  /** The old copy's objects stay read-only this long after the switch */
  afterMs: 5 * 60_000,
  /** A target app left "moving" by an interrupted move from before the
   *  copy's record (app_move_copy) is cleared after this; the crons of an
   *  app that came in ask the old company after it (MoveIn.waits) */
  staleMs: 60 * 60_000,
  /** A target copy whose move fell silent this long (no step there) and no
   *  background move holds is left over: the next move replaces it */
  copyBeatMs: 5 * 60_000,
  /** How long the target waits for the old company's word on a background
   *  move's copy (no answer: the copy is kept, as alive) */
  copyAskMs: 3_000,
  /** Every app moves in the background (app-move-job.ts), whatever its
   *  size: a move in one tool call is cut off by the client after about 4
   *  minutes, with its copy left half-way (16 and 22 Dec). true: one under
   *  the limits above moves in the call (the checks' own path; a move with
   *  the phone or withPayments, or one the job refuses, does anyway) */
  inOneCall: false
};

/** The target's record of a copy on its way in (one per app name): which
 *  move it is (the old company, its app, the background move), and when a
 *  step of it last came (beat). A copy whose move fell silent is replaced
 *  by the next move of the name (MoveIn.copyState). */
export const APP_MOVE_COPY_SQL = `CREATE TABLE IF NOT EXISTS app_move_copy (
  app TEXT PRIMARY KEY,
  incarnation TEXT NOT NULL,
  from_company TEXT,
  from_app TEXT,
  job TEXT,
  beat INTEGER NOT NULL
)`;

/** A copy coming in, as the target sees it: alive (its move goes on, or a
 *  background move holds it) or left over (replaced by the next move). */
export interface CopyState {
  alive: boolean;
  from?: string;
  fromApp?: string;
  job?: string;
  /** When it counts as left over, if its move stays silent (ms) */
  until?: number;
}

export interface MoveAppRow {
  name: string;
  folder: string;
  kind: string;
  created_at: string;
  preview_version: string | null;
  production_version: string | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  disabled_by: string | null;
  facet_key: string | null;
  [k: string]: unknown;
}
export interface MoveVersionRow {
  id: string;
  app: string;
  env: AppEnv;
  kind: string;
  source_version: string | null;
  [k: string]: unknown;
}

/** What CompanyApps lends the move (its own private parts). */
export interface MovePort {
  sql: any;
  env: any;
  companyId(): Promise<string>;
  authSecret(): string;
  /** A background move started or goes on: the alarm runs its steps */
  wake?(): void;
  /** The owner's account secrets as this company sees them now */
  accountSecrets(): Promise<AccountSecrets>;
  tier(): Promise<Tier>;
  app(name: string): MoveAppRow | undefined;
  version(id: string | null): MoveVersionRow | undefined;
  classesOf(v: MoveVersionRow): string[];
  secretsOf(v: MoveVersionRow): string[];
  cronsOf(v: MoveVersionRow): string[];
  settingsOf(v: MoveVersionRow): { payments: boolean; email: boolean; auth: boolean };
  specFor(a: MoveAppRow, env: AppEnv, v: MoveVersionRow, cls: string, name: string): Promise<HostSpec>;
  codeFor(a: MoveAppRow, env: AppEnv, v: MoveVersionRow): Promise<SandboxCode>;
  host(a: MoveAppRow, env: AppEnv, companyId: string, cls: string, name: string): AppHostStub;
  maxApps(tier: Tier): number;
  freeFacetKey(name: string): string | null;
  objectsFull(tier: Tier): boolean;
  objectLimit(tier: Tier): number;
  takeOut(a: MoveAppRow): void;
  removeAppData(a: MoveAppRow): void;
  afterEnable(name: string): void;
  scriptBusy(name: string): boolean;
  filesCleanupPending(name: string): Promise<boolean>;
  /** How many files are stored under the name */
  filesOf(name: string): Promise<number>;
}

/** The app's name and folder where it goes (often the same). tag: ends its
 *  versions' ids there, so they never meet the ones its old copy keeps in
 *  the same company's trash, nor a running sandbox of a copy an earlier
 *  try put there (apps.ts sandboxId). */
export interface MoveAs {
  name: string;
  folder: string;
  tag: string;
}

/** A secret on its way to the new company, sealed for it: the company's,
 *  or the app's own (app) */
export interface MoveSecret {
  name: string;
  sealed: string;
  app?: true;
}

export interface MoveObject {
  env: AppEnv;
  cls: string;
  name: string;
  bytes: number;
}

export interface MoveOutPlan {
  name: string;
  folder: string;
  incarnation: string;
  /** Worker code in a version (needs the plan in the new company) */
  worker: boolean;
  live: boolean;
  preview: boolean;
  versions: number;
  objects: MoveObject[];
  /** Objects whose class the version no longer exports: they stay behind */
  orphans: MoveObject[];
  objectBytes: number;
  secrets: string[];
  crons: string[];
  documents: number;
  /** Another app of this company uses the same folder: its documents are
   *  copied, and stay here too */
  folderShared: boolean;
  signups: number;
  /** People on the company's newsletter list who joined on this app */
  subscribers: number;
  payments: boolean;
  email: boolean;
  auth: boolean;
  /** Turned off by the founder: it moves turned off */
  off: boolean;
  /** Repos of this company that mirror the app's folder (they stay) */
  repos: string[];
  /** What the copy starts from (versions, objects, the folder's documents):
   *  checked again at the freeze and at the switch */
  fingerprint: string;
}

/** An app that came in and is on, while its old copy isn't put away yet,
 *  and where that is. Its crons and alarms wait (MoveIn.waits). Only for the
 *  app with this incarnation. */
export const APP_MOVE_IN_SQL = `CREATE TABLE IF NOT EXISTS app_move_in (
  app TEXT PRIMARY KEY,
  incarnation TEXT NOT NULL,
  from_company TEXT NOT NULL,
  from_incarnation TEXT NOT NULL,
  at INTEGER NOT NULL
)`;
/** SQL: from when the crons of app `a` may run (0: any time) */
export const MOVE_IN_WAITS_SQL = `COALESCE((SELECT m.at + ${MOVE_LIMITS.staleMs} FROM app_move_in m WHERE m.app = a.name AND m.incarnation = a.created_at), 0)`;

/** Apps on their way out (MoveOut.moving), kept: a company with nothing to do
 *  is put to sleep after seconds, also while a move waits for the edge. */
export const APP_MOVE_OUT_SQL = `CREATE TABLE IF NOT EXISTS app_move_out (
  app TEXT PRIMARY KEY,
  until INTEGER NOT NULL
)`;

export type Err = { error: string };
export const err = (error: string): Err => ({ error });

/** The source company's half. */
export class MoveOut {
  /** Apps on their way out: name -> until (ms). Deploys, scripts and new
   *  objects wait (refused) meanwhile. Read once from app_move_out. */
  private kept: Map<string, number> | null = null;
  constructor(readonly p: MovePort) {}

  get moving(): Map<string, number> {
    return (this.kept ??= new Map(([...this.p.sql.exec("SELECT app, until FROM app_move_out")] as any[]).map((r) => [String(r.app), Number(r.until)])));
  }

  keep(name: string, ms: number): void {
    const until = Date.now() + ms;
    this.p.sql.exec("INSERT OR REPLACE INTO app_move_out (app, until) VALUES (?, ?)", name, until);
    this.moving.set(name, until);
  }

  release(name: string): void {
    if (this.moving.delete(name)) this.p.sql.exec("DELETE FROM app_move_out WHERE app = ?", name);
  }

  /** Moving: its data is being copied (the freeze), or a background
   *  move holds it. Deploys, rollbacks, scripts and imports wait. */
  isMoving(name: string): boolean {
    return this.copying(name) || this.jobHolds(name);
  }

  /** Its data is copied or frozen for the switch now: no new objects, its
   *  crons wait (a background move before its end lets the app run). */
  copying(name: string): boolean {
    const until = this.moving.get(name);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.release(name);
    return false;
  }

  /** A background move (app-move-job.ts) runs, or stopped on an error and
   *  can go on (its table is made by the first one). */
  jobHolds(name: string): boolean {
    if (!this.hasJobs()) return false;
    try {
      return [...this.p.sql.exec("SELECT 1 FROM app_move_job WHERE app = ? AND status IN ('running', 'paused') LIMIT 1", name)].length > 0;
    } catch {
      return false;
    }
  }

  /** Whether this company ever started a background move (its table is
   *  there), read once: the others never ask its table. jobs: set when
   *  one starts (move-steps.ts). */
  jobs?: boolean;
  hasJobs(): boolean {
    return (this.jobs ??= [...this.p.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'app_move_job'")].length > 0);
  }

  /** When a running background move has its next step (ms), or null. */
  jobNextAt(): number | null {
    if (!this.hasJobs()) return null;
    try {
      return ([...this.p.sql.exec("SELECT MIN(next_at) AS at FROM app_move_job WHERE status = 'running'")][0] as any).at;
    } catch {
      return null;
    }
  }

  has(name: string, incarnation: string): boolean {
    return this.p.app(name)?.created_at === incarnation;
  }

  async unfreeze(name: string, row?: MoveAppRow): Promise<void> {
    this.release(name);
    const a = row || this.p.app(name);
    if (!a) return;
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[];
    await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).unfreeze().catch(() => {})));
  }

}

/** The target company's half. */
export class MoveIn {
  constructor(readonly p: MovePort) {}

  private cameIn(a: MoveAppRow): { from_company: string; from_app: string | null; from_incarnation: string; at: number } | undefined {
    return [...this.p.sql.exec("SELECT * FROM app_move_in WHERE app = ? AND incarnation = ?", a.name, a.created_at)][0] as any;
  }

  /** The numbers or an own domain go to the app here: it is the one in use */
  private async inUse(name: string): Promise<boolean> {
    return !!(await this.p.env.DB.prepare(
      `SELECT 1 AS x FROM phone_number WHERE company_id = ?1 AND app = ?2 AND released_at IS NULL UNION ALL SELECT 1 FROM custom_domain WHERE company_id = ?1 AND app_name = ?2 LIMIT 1`
    )
      .bind(await this.p.companyId(), name)
      .first());
  }

  /** Whether the app's crons and alarms wait: it came in, and the old copy
   *  isn't put away as far as we know. After staleMs the old company is
   *  asked (a move that was cut off): gone there, or in use here, it is
   *  done; else asked again after that long. How long until it is worth
   *  another look (ms), 0: they run. */
  async waits(name: string): Promise<number> {
    const a = this.p.app(name);
    const m = a && this.cameIn(a);
    if (!m) return 0;
    const age = Date.now() - Number(m.at);
    if (age < MOVE_LIMITS.staleMs) return age < 5 * 60_000 ? 60_000 : MOVE_LIMITS.staleMs;
    try {
      const { DB } = this.p.env;
      const there = async () => {
        if (!(await DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(m.from_company).first())) return false;
        const r = await (companyDo(this.p.env, m.from_company) as unknown as { moveStep(c: string, s: string, a: Record<string, unknown>): Promise<any> }).moveStep(m.from_company, "outHas", { name: m.from_app || name, incarnation: m.from_incarnation });
        if (typeof r?.here !== "boolean") throw new Error(String(r?.error || "no answer"));
        return r.here as boolean;
      };
      if ((await this.inUse(name)) || !(await there())) {
        this.done(name);
        return 0;
      }
    } catch (e) {
      console.error("move: the old company not asked", String(e).slice(0, 200));
    }
    this.p.sql.exec("UPDATE app_move_in SET at = ? WHERE app = ? AND incarnation = ?", Date.now(), name, a.created_at);
    return MOVE_LIMITS.staleMs;
  }

  came(name: string): boolean {
    const a = this.p.app(name);
    return !!a && !!this.cameIn(a);
  }

  /** A step of a move came for the copy of `name` here (incarnation: the
   *  copy's, when the step names it): its record is fresh again. from: the
   *  move says whose it is (the copy's start, and every step of a
   *  background move: one from before the record gets one this way). */
  beat(name: string, o: { incarnation?: string; from?: string; fromApp?: string; job?: string } = {}): void {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move" || (o.incarnation && o.incarnation !== a.created_at)) return;
    const now = Date.now();
    if (!o.from) {
      this.p.sql.exec("UPDATE app_move_copy SET beat = ? WHERE app = ? AND incarnation = ?", now, name, a.created_at);
      return;
    }
    // (Another incarnation's row is a copy replaced since: all of it new)
    const same = (col: string) => `CASE WHEN incarnation = excluded.incarnation THEN COALESCE(excluded.${col}, ${col}) ELSE excluded.${col} END`;
    this.p.sql.exec(
      `INSERT INTO app_move_copy (app, incarnation, from_company, from_app, job, beat) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(app) DO UPDATE SET from_company = ${same("from_company")}, from_app = ${same("from_app")}, job = ${same("job")}, incarnation = excluded.incarnation, beat = excluded.beat`,
      name,
      a.created_at,
      o.from,
      o.fromApp ?? null,
      o.job ?? null,
      now
    );
  }

  /** The copy of `name` coming in here (turned off, "move"), or null: alive
   *  while its move sends steps (copyBeatMs) or a background move in the old
   *  company holds it (running or paused: it goes on with this copy); else
   *  left over by a move that stopped, and the next move replaces it. A
   *  copy from before its record: as before, an hour from its start. */
  async copyState(name: string): Promise<CopyState | null> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return null;
    const r = [...this.p.sql.exec("SELECT * FROM app_move_copy WHERE app = ? AND incarnation = ?", name, a.created_at)][0] as
      | { from_company: string | null; from_app: string | null; job: string | null; beat: number }
      | undefined;
    if (!r) {
      const until = Date.parse(a.created_at) + MOVE_LIMITS.staleMs;
      return { alive: Date.now() < until, until };
    }
    const base: CopyState = { alive: true, ...(r.from_company ? { from: r.from_company } : {}), ...(r.from_app ? { fromApp: r.from_app } : {}), ...(r.job ? { job: r.job } : {}) };
    const until = Number(r.beat) + MOVE_LIMITS.copyBeatMs;
    if (Date.now() < until) return { ...base, until };
    if (!r.job || !r.from_company) return { ...base, alive: false };
    // A background move: asked in the old company (gone: nothing holds it;
    // this one, a new name inside it: its own table)
    try {
      const here = await this.p.companyId();
      let j: { status?: string; to?: string; error?: unknown } | null;
      if (r.from_company === here) {
        const row = [...this.p.sql.exec("SELECT status, to_company FROM app_move_job WHERE id = ?", r.job)][0] as { status: string; to_company: string } | undefined;
        j = row ? { status: row.status, to: row.to_company } : null;
      } else {
        if (!(await this.p.env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(r.from_company).first())) return { ...base, alive: false };
        // (A short wait: listApps and the move ask this; one that hangs is no answer)
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          j = await Promise.race([
            (companyDo(this.p.env, r.from_company) as unknown as { moveStep(c: string, s: string, a: Record<string, unknown>): Promise<any> }).moveStep(r.from_company, "jobStatus", { job: r.job }),
            new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(`no answer within ${MOVE_LIMITS.copyAskMs} ms`)), MOVE_LIMITS.copyAskMs)))
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (j && typeof j.error === "string") throw new Error(j.error);
      return { ...base, alive: !!j && (j.status === "running" || j.status === "paused") && j.to === here };
    } catch (e) {
      // Not known now: kept (a running move's copy is never taken)
      console.error("move: the old company not asked about its copy", String(e).slice(0, 200));
      return base;
    }
  }

  /** The old copy is put away: the crons start at their next time. */
  done(name: string): { ok: true } {
    this.p.sql.exec("DELETE FROM app_move_copy WHERE app = ? AND NOT EXISTS (SELECT 1 FROM app WHERE name = ? AND disabled_by = 'move')", name, name);
    if ([...this.p.sql.exec("DELETE FROM app_move_in WHERE app = ? RETURNING app", name)].length && this.p.app(name)) this.p.afterEnable(name);
    return { ok: true };
  }
}
