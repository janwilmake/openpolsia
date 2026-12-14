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
import { MAIN_CLASS, MAIN_OBJECT, type AppEnv, type HostSpec, type SandboxCode, type Tier } from "./app-serve";
import type { AppHostStub } from "./app-host";
import { hostOp } from "./app-host";
import { MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP, OP_HEADER } from "./runtime-api";
import { appLevel, forgetAppSecrets, openAt, resolveSecrets, sealAt, secretCount, MAX_SECRETS, type AccountSecrets } from "../../platform/secrets";
import { TRASH_DAYS, addTrash, inTrash, trashDocuments } from "../../platform/trash";
import { ensureAnalytics } from "../analytics/analytics";
import { STATIC_SIGNUP_SQL } from "./static-signups";

/** What a move may take at once: the objects' data (their last reported
 *  sizes), objects, a page between the DOs, the freeze. */
export const MOVE_LIMITS = {
  objectBytes: 200 * 1024 * 1024,
  objects: 200,
  pageBytes: 2_000_000,
  rowsPage: 200,
  freezeMs: 10 * 60_000,
  /** From the start of the copy to the switch: no deploys, scripts or new objects */
  holdMs: 30 * 60_000,
  /** The old copy's objects stay read-only this long after the switch */
  afterMs: 5 * 60_000,
  /** A target app left "moving" by an interrupted move is cleared after this */
  staleMs: 60 * 60_000
};

/** A short hash of a text (the plan's fingerprint). */
function hashText(t: string): string {
  let h1 = 0xdeadbeef ^ t.length;
  let h2 = 0x41c6ce57 ^ t.length;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
}

/** The app's tables that move with it (company DO), with the column that
 *  names the app; their rows are copied as they are (document: by folder). */
const ROW_TABLES = ["app_version", "app_file", "document", "static_signup", "an_day", "an_dim", "an_dims"] as const;
const isAnalytics = (t: RowTable) => t === "an_day" || t === "an_dim" || t === "an_dims";
type RowTable = (typeof ROW_TABLES)[number];

interface MoveAppRow {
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
interface MoveVersionRow {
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

type Err = { error: string };
const err = (error: string): Err => ({ error });

/** The source company's half. */
export class MoveOut {
  /** Apps on their way out: name -> until (ms). Deploys, scripts and new
   *  objects wait (refused) meanwhile. Read once from app_move_out. */
  private kept: Map<string, number> | null = null;
  constructor(private p: MovePort) {}

  private get moving(): Map<string, number> {
    return (this.kept ??= new Map(([...this.p.sql.exec("SELECT app, until FROM app_move_out")] as any[]).map((r) => [String(r.app), Number(r.until)])));
  }

  private keep(name: string, ms: number): void {
    const until = Date.now() + ms;
    this.p.sql.exec("INSERT OR REPLACE INTO app_move_out (app, until) VALUES (?, ?)", name, until);
    this.moving.set(name, until);
  }

  private release(name: string): void {
    if (this.moving.delete(name)) this.p.sql.exec("DELETE FROM app_move_out WHERE app = ?", name);
  }

  isMoving(name: string): boolean {
    const until = this.moving.get(name);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.release(name);
    return false;
  }

  has(name: string, incarnation: string): boolean {
    return this.p.app(name)?.created_at === incarnation;
  }

  private objectsOf(a: MoveAppRow): { objects: MoveObject[]; orphans: MoveObject[] } {
    const rows = [...this.p.sql.exec("SELECT env, cls, name, bytes FROM app_object WHERE app = ? AND incarnation = ? ORDER BY env, cls, name", a.name, a.created_at)] as any[];
    const objects: MoveObject[] = [];
    const orphans: MoveObject[] = [];
    for (const r of rows) {
      const env: AppEnv = r.env === "preview" ? "preview" : "production";
      const v = this.p.version(env === "preview" ? a.preview_version : a.production_version);
      const o = { env, cls: String(r.cls), name: String(r.name), bytes: Number(r.bytes) || 0 };
      (v && v.kind === "worker" && this.p.classesOf(v).includes(o.cls) ? objects : orphans).push(o);
    }
    return { objects, orphans };
  }

  private versionsOf(name: string): MoveVersionRow[] {
    return [...this.p.sql.exec("SELECT * FROM app_version WHERE app = ? ORDER BY created_at", name)] as MoveVersionRow[];
  }

  /** What would move, or why it can't. */
  plan(name: string): MoveOutPlan | Err {
    const a = this.p.app(name);
    if (!a) {
      const t = inTrash(this.p.sql, "app", name);
      return err(t ? `${name} is in the trash (id ${t.id}): restoreFromTrash it first.` : `No app named "${name}" here (listApps).`);
    }
    if (a.disabled_at && a.disabled_by !== "founder") return err(`${name} was turned off by OpenPolsia${a.disabled_reason ? ` (${a.disabled_reason})` : ""}: it can't move. Write to support.`);
    if (this.p.scriptBusy(name)) return err(`A script runs on ${name} right now: move it after the script is done.`);
    const count = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)][0] as any).n) || 0;
    if (count > MOVE_LIMITS.objects) return err(`${name} has ${count} Durable Objects; a move takes at most ${MOVE_LIMITS.objects}. Write to support to move it.`);
    const versions = this.versionsOf(name);
    const { objects, orphans } = this.objectsOf(a);
    const secrets = new Set<string>();
    let worker = false;
    let payments = false,
      email = false,
      auth = false;
    for (const v of versions) {
      if (v.kind === "worker") worker = true;
      for (const s of this.p.secretsOf(v)) secrets.add(s);
      const st = this.p.settingsOf(v);
      payments ||= st.payments;
      email ||= st.email;
      auth ||= st.auth;
    }
    const live = this.p.version(a.production_version);
    const prefix = a.folder + "/";
    const documents = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix)][0] as any).n) || 0;
    const folderShared = ([...this.p.sql.exec("SELECT folder FROM app WHERE name != ?", name)] as { folder: string }[]).some(
      (o) => o.folder === a.folder || o.folder.startsWith(prefix) || a.folder.startsWith(o.folder + "/")
    );
    let signups = 0;
    try {
      signups = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM static_signup WHERE app = ?", name)][0] as any).n) || 0;
    } catch {}
    const subscribers = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM list_subscriber WHERE app = ? AND env = 'production' AND status != 'unsubscribed'", name)][0] as any).n) || 0;
    let repos: string[] = [];
    try {
      repos = ([...this.p.sql.exec("SELECT name, folder FROM repo ORDER BY name")] as { name: string; folder: string }[])
        .filter((r) => r.folder && (r.folder === a.folder || r.folder.startsWith(prefix) || a.folder.startsWith(r.folder + "/")))
        .map((r) => r.name);
    } catch {}
    return {
      name,
      folder: a.folder,
      incarnation: a.created_at,
      worker,
      live: !!a.production_version,
      preview: !!a.preview_version,
      versions: versions.length,
      objects,
      orphans,
      objectBytes: objects.reduce((n, o) => n + o.bytes, 0),
      secrets: [...secrets].sort(),
      crons: live ? this.p.cronsOf(live) : [],
      documents,
      folderShared,
      signups,
      subscribers,
      payments,
      email,
      auth,
      off: !!a.disabled_at,
      repos,
      fingerprint: this.fingerprint(a)
    };
  }

  /** Versions, live and preview, objects and the folder's documents as they
   *  are now: a deploy, a rollback, a new object or a document edited
   *  during the copy changes it. */
  fingerprint(a: MoveAppRow): string {
    const prefix = a.folder + "/";
    const parts = [
      [a.created_at, a.preview_version, a.production_version, a.disabled_at],
      [...this.p.sql.exec("SELECT id FROM app_version WHERE app = ? ORDER BY id", a.name)].map((r: any) => r.id),
      [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ? ORDER BY env, cls, name", a.name, a.created_at)].map((r: any) => `${r.env}/${r.cls}/${r.name}`),
      [...this.p.sql.exec("SELECT id, created_at, length(content) AS n, substr(content, 1, 64) AS head, substr(content, -64) AS tail FROM document WHERE substr(title, 1, ?) = ? ORDER BY id", prefix.length, prefix)].map(
        (r: any) => `${r.id}/${r.created_at}/${r.n}/${hashText(String(r.head) + String(r.tail))}`
      )
    ];
    return hashText(JSON.stringify(parts));
  }

  /** The copy starts: no deploys, rollbacks, scripts or new objects until
   *  the switch (or the abort's unfreeze). Refused when it changed since
   *  the plan. */
  hold(name: string, incarnation: string, fingerprint: string): { ok: true } | Err {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    if (this.isMoving(name)) return err(`${name} is being moved already. If that stopped half-way, try again after ${new Date(this.moving.get(name)!).toISOString().slice(11, 16)} UTC.`);
    if (this.fingerprint(a) !== fingerprint) return err(`${name} changed since the plan (a deploy, a document or a new object): try again.`);
    if (this.p.scriptBusy(name)) return err(`A script runs on ${name} right now: move it after the script is done.`);
    this.keep(name, MOVE_LIMITS.holdMs);
    return { ok: true };
  }

  /** The app row and one page of its rows (versions, files, documents,
   *  sign-ups, analytics), as JSON text. cursor: [table index, rowid].
   *  Each as it is there (as). */
  rowsPage(name: string, incarnation: string, cursor: [number, number] | null, as: MoveAs): string | Err {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    let [t, after] = cursor || [0, 0];
    const out: { app?: MoveAppRow; rows: { table: RowTable; rows: Record<string, unknown>[] }[]; cursor: [number, number] | null } = { rows: [], cursor: null };
    const id = (v: unknown) => (v ? `${String(v).slice(0, 36)}-${as.tag}` : null);
    const folder = as.folder || a.folder;
    if (!cursor) out.app = { ...a, name: as.name, folder, preview_version: id(a.preview_version), production_version: id(a.production_version) };
    let bytes = 0;
    const prefix = a.folder + "/";
    const there = (table: RowTable, row: Record<string, unknown>) => {
      if (table === "app_version") return { ...row, id: id(row.id), source_version: id(row.source_version), app: as.name };
      if (table === "app_file") return { ...row, version_id: id(row.version_id) };
      if (table === "document") return { ...row, title: folder + "/" + String(row.title).slice(prefix.length) };
      return { ...row, app: as.name };
    };
    while (t < ROW_TABLES.length && bytes < MOVE_LIMITS.pageBytes) {
      const table = ROW_TABLES[t];
      const where =
        table === "app_file"
          ? "version_id IN (SELECT id FROM app_version WHERE app = ?1)"
          : table === "document"
            ? "substr(title, 1, ?2) = ?3"
            : "app = ?1";
      let list: any[] = [];
      try {
        list = [...this.p.sql.exec(`SELECT rowid AS _move_rid, * FROM ${table} WHERE ${where} AND rowid > ?4 ORDER BY rowid LIMIT ${MOVE_LIMITS.rowsPage}`, name, prefix.length, prefix, after)];
      } catch {
        // A table this company doesn't have yet (analytics): nothing to move
        list = [];
      }
      const page: Record<string, unknown>[] = [];
      for (const r of list) {
        const { _move_rid, ...row } = r;
        page.push(there(table, row));
        after = Number(_move_rid);
        bytes += JSON.stringify(row).length;
        if (bytes >= MOVE_LIMITS.pageBytes) break;
      }
      if (page.length) out.rows.push({ table, rows: page });
      if (list.length < MOVE_LIMITS.rowsPage && page.length === list.length) {
        t++;
        after = 0;
      }
    }
    out.cursor = t < ROW_TABLES.length ? [t, after] : null;
    return JSON.stringify(out);
  }

  /** The secrets the app's versions list, each as the app gets it here
   *  (secrets.ts resolveSecrets), sealed for the new company at the same
   *  level (app: true for the app's own; never in the clear outside this
   *  DO). Missing ones are named; the owner's account secrets (account)
   *  aren't copied: they stay in the account. as: the app's name there. */
  async secrets(names: string[], toCompanyId: string, app: string, as: string): Promise<{ sealed: MoveSecret[]; missing: string[]; account: string[] } | Err> {
    const secret = this.p.authSecret();
    if (!secret) return err("Secrets aren't available right now.");
    const companyId = await this.p.companyId();
    const accountSecrets = await this.p.accountSecrets();
    const resolved = resolveSecrets(this.p.sql, accountSecrets, app || null, names);
    const sealed: MoveSecret[] = [];
    const missing: string[] = [];
    const account: string[] = [];
    for (const name of names) {
      const r = resolved.get(name);
      if (r?.level === "account") {
        account.push(name);
        continue;
      }
      const value = r ? await openAt(secret, r.level, companyId, null, name, r.value_enc) : null;
      if (value === null) missing.push(name);
      else if (r!.level === "company") sealed.push({ name, sealed: (await sealAt(secret, "company", toCompanyId, null, name, value))! });
      else sealed.push({ name, sealed: (await sealAt(secret, appLevel(as), toCompanyId, null, name, value))!, app: true });
    }
    return { sealed, missing, account };
  }

  /** Freeze the app's objects (read-only) for the copy, and hold deploys,
   *  scripts and new objects. Unfrozen again when one can't be frozen. */
  async freeze(name: string, incarnation: string, fingerprint: string): Promise<{ ok: true; objects: number; waitedMs: number } | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    if (!this.isMoving(name)) return err(`${name} isn't held for a move (it took too long): try again.`);
    this.keep(name, MOVE_LIMITS.freezeMs);
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[];
    let waitedMs = 0;
    const results = await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).freeze(a.created_at, MOVE_LIMITS.freezeMs).catch((e) => ({ error: String((e as Error)?.message || e) }))));
    const bad = results.find((r) => "error" in r) as Err | undefined;
    for (const r of results) if ("waitedMs" in r) waitedMs = Math.max(waitedMs, r.waitedMs);
    if (bad) {
      await this.unfreeze(name);
      return err(`Couldn't freeze ${name}'s data for the copy: ${bad.error.slice(0, 200)} Nothing moved; try again in a minute.`);
    }
    // What was copied so far is still what it is (and no object came meanwhile)
    if (this.fingerprint(a) !== fingerprint) {
      await this.unfreeze(name);
      return err(`${name} changed during the copy (a deploy, a document or a new object). Nothing moved; try again.`);
    }
    return { ok: true, objects: rows.length, waitedMs };
  }

  /** Writes work again (the move stopped, or is done). */
  /** The old copy's objects read-only for a while longer (past the edge's
   *  cached records), from the switch on. */
  private async refreeze(a: MoveAppRow): Promise<void> {
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", a.name, a.created_at)] as any[];
    await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).freeze(a.created_at, MOVE_LIMITS.afterMs).catch(() => {})));
  }

  async unfreeze(name: string, row?: MoveAppRow): Promise<void> {
    this.release(name);
    const a = row || this.p.app(name);
    if (!a) return;
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[];
    await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).unfreeze().catch(() => {})));
  }

  /** One operation on one of the app's objects here (counts or a page of
   *  the export), as the object's JSON answer. */
  async objectOp(name: string, incarnation: string, o: { env: AppEnv; cls: string; name: string }, op: "counts" | "export", cursor: unknown): Promise<string | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    if (!this.isMoving(name)) return err(`${name} isn't frozen for a move (it took too long): try again.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    if (!v) return err(`${name} has no ${o.env} version.`);
    const out = await objectRequest(this.p, a, v, o, op === "counts" ? MOVE_COUNTS_OP : MOVE_EXPORT_OP, op === "counts" ? {} : { cursor, maxBytes: MOVE_LIMITS.pageBytes });
    if (op !== "counts" || typeof out !== "string") return out;
    // Its alarm (kept by its AppHost, not in its storage): set again there
    try {
      const companyId = await this.p.companyId();
      const alarm = await this.p.host(a, o.env, companyId, o.cls, o.name).alarmOp(await this.p.specFor(a, o.env, v, o.cls, o.name), "get", null);
      return JSON.stringify({ ...JSON.parse(out), alarm: typeof alarm === "number" ? alarm : null });
    } catch (e) {
      return err(`${o.cls} "${o.name}" (${o.env}): its alarm couldn't be read (${String((e as Error)?.message || e).slice(0, 160)}).`);
    }
  }

  /** The switch, on this side: the app goes to the trash (as deleteApp,
   *  with where it went), its folder's documents too unless another app
   *  uses them. The trash keeps everything 7 days. renamed: the app is in
   *  this company still, under that name: what is the company's own follows
   *  (the repos of its folder, the newsletter list's app). */
  async finish(
    name: string,
    incarnation: string,
    to: { slug: string; name: string },
    signupsAfter: number,
    fingerprint: string,
    renamed?: { name: string; folder: string }
  ): Promise<{ trashId: string; documentsTrashId?: string; lateRows: string } | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile.`);
    // The freeze ended (too long): writes since then aren't in the copy
    if (!this.isMoving(name)) return err(`the copy took longer than the freeze (${MOVE_LIMITS.freezeMs / 60_000} minutes).`);
    if (this.fingerprint(a) !== fingerprint) return err(`${name} changed during the copy (a document was edited).`);
    const plan = this.plan(name);
    this.p.takeOut(a);
    // Its own secrets are the new company's now (kept masked here a while)
    forgetAppSecrets(this.p.sql, name);
    if (renamed) {
      this.p.sql.exec("UPDATE list_subscriber SET app = ? WHERE app = ?", renamed.name, name);
      if (!("error" in plan) && plan.repos.length && !plan.folderShared) this.p.sql.exec("UPDATE repo SET folder = ? WHERE folder = ?", renamed.folder, a.folder);
    }
    const item = addTrash(this.p.sql, { kind: "app", name, data: { row: a, liveUrl: null, movedTo: to.slug }, by: "move" });
    // Sign-ups saved after its rows were copied (none come after this: the
    // app is out), for the new company too
    let late: Record<string, unknown>[] = [];
    try {
      late = [...this.p.sql.exec("SELECT * FROM static_signup WHERE app = ? AND id > ? ORDER BY id", name, signupsAfter)] as Record<string, unknown>[];
    } catch {}
    // Its objects stay read-only: for a minute the edge may still send a
    // visitor here (its cached record of the app), and a write then would
    // be in the old copy only. A restore from the trash unfreezes them.
    this.release(name);
    await this.refreeze(a);
    let documentsTrashId: string | undefined;
    if (!("error" in plan) && plan.documents && !plan.folderShared) {
      const d = trashDocuments(this.p.sql, { folder: a.folder }, "move", { name: `${a.folder}/ (moved to ${to.name})` });
      if (!("error" in d)) documentsTrashId = d.trashed[0]?.id;
    }
    return { trashId: item.id, ...(documentsTrashId ? { documentsTrashId } : {}), lateRows: JSON.stringify({ rows: late.length ? [{ table: "static_signup", rows: late }] : [] }) };
  }
}

/** One internal operation on an object's AppHost (with the version's code,
 *  so a turned-off app's objects answer too), as the JSON text. */
async function objectRequest(p: MovePort, a: MoveAppRow, v: MoveVersionRow, o: { env: AppEnv; cls: string; name: string }, op: string, body: unknown): Promise<string | Err> {
  const companyId = await p.companyId();
  const spec = await p.specFor(a, o.env, v, o.cls, o.name);
  const code = await p.codeFor(a, o.env, v);
  const req = new Request("https://openpolsia.internal/__openpolsia/move", {
    method: "POST",
    headers: { [OP_HEADER]: op, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const res = await hostOp(p.host(a, o.env, companyId, o.cls, o.name), spec, req, { code });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (!parsed || parsed.ok !== true) {
    const why = parsed?.error ? String(parsed.error) : `HTTP ${res.status} ${text.slice(0, 200)}`;
    return err(`${o.cls} "${o.name}" (${o.env}): ${why.replace(/^NO_MOVE: /, "").slice(0, 400)}`);
  }
  return text;
}

/** The target company's half. */
export class MoveIn {
  constructor(private p: MovePort) {}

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
      const { COMPANY_DO, DB } = this.p.env;
      const there = async () => {
        if (!(await DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(m.from_company).first())) return false;
        const r = await COMPANY_DO.get(COMPANY_DO.idFromName(m.from_company)).moveStep(m.from_company, "outHas", { name: m.from_app || name, incarnation: m.from_incarnation });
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

  /** The old copy is put away: the crons start at their next time. */
  done(name: string): { ok: true } {
    if ([...this.p.sql.exec("DELETE FROM app_move_in WHERE app = ? RETURNING app", name)].length && this.p.app(name)) this.p.afterEnable(name);
    return { ok: true };
  }

  /** Whether the app can come here: a free name (no app, nothing in the
   *  trash under it, no documents in its folder, no stored files), the plan and the limits,
   *  and no secret of the same name with another value. plan: with its name
   *  and folder here; renamed: it is in this company already, under another
   *  name (its place counts once); taken: another name would do. */
  async check(plan: MoveOutPlan, sealed: MoveSecret[], renamed = false): Promise<{ ok: true; secretsNew: string[]; secretsSame: string[]; free: boolean } | (Err & { taken?: true })> {
    const name = plan.name;
    const there = this.p.app(name);
    if (there && !this.stale(there)) {
      if (there.disabled_by === "move") {
        // Or a move that was cut off: cleared by the next one, from then on (stale)
        const until = new Date(Date.parse(there.created_at) + MOVE_LIMITS.staleMs).toISOString().slice(11, 16);
        return err(`"${name}" is being moved into the target company already. If that stopped half-way, try again after ${until} UTC.`);
      }
      return {
        ...err(`The target company already has an app named "${name}", maybe from a move that stopped halfway. Move to another company, or delete that one there first (it goes to the trash, and the name is free again after ${TRASH_DAYS} days).`),
        taken: true
      };
    }
    const t = inTrash(this.p.sql, "app", name);
    if (t) return { ...err(`An app named "${name}" is in the target company's trash: the name is free again on ${t.purge_at.slice(0, 10)}.`), taken: true };
    if (await this.p.filesCleanupPending(name)) return err(`The files of an earlier app named "${name}" are still being deleted in the target company. Try again in a few minutes.`);
    const prefix = plan.folder + "/";
    const docs = there ? 0 : Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix)][0] as any).n) || 0;
    if (docs) return { ...err(`The target company already has ${docs} document${docs === 1 ? "" : "s"} in ${plan.folder}/. Moves never mix folders: move or delete those there first.`), taken: true };
    // A move that fails clears the name's files again
    const files = there ? 0 : await this.p.filesOf(name);
    if (files) return { ...err(`The target company already stores ${files} file${files === 1 ? "" : "s"} for an app named "${name}". Moves never mix files: delete those there first.`), taken: true };
    const tier = await this.p.tier();
    if (plan.worker && tier !== "paid") return err(`${name} runs worker code, which needs the founder's saved card with a monthly top-up or auto-recharge in the target company (its owner has none). Add one first (whoami autoCharge says how), then move.`);
    const count = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM app")][0] as any).n) || 0;
    const max = this.p.maxApps(tier);
    if (!renamed && count >= max) return err(`The target company has ${count} apps, its plan's most (${max}). Delete one there first.`);
    const extra = plan.objects.filter((o) => !(o.cls === MAIN_CLASS && o.name === MAIN_OBJECT)).length;
    if (extra) {
      const have = Number(([...this.p.sql.exec("SELECT COUNT(*) AS n FROM app_object WHERE NOT (cls = ? AND name = ?)", MAIN_CLASS, MAIN_OBJECT)][0] as any).n) || 0;
      if (have + extra > this.p.objectLimit(tier)) return err(`The target company would have more than ${this.p.objectLimit(tier)} Durable Objects. Delete data there first.`);
      if (this.p.objectsFull(tier)) return err("The target company's Durable Objects are full. Delete data there first.");
    }
    const secret = this.p.authSecret();
    const companyId = await this.p.companyId();
    const secretsNew: string[] = [];
    const secretsSame: string[] = [];
    for (const s of sealed) {
      const level = s.app ? appLevel(name) : "company";
      const r = (s.app ? [...this.p.sql.exec("SELECT value_enc FROM app_secret WHERE app = ? AND name = ?", name, s.name)][0] : [...this.p.sql.exec("SELECT value_enc FROM company_secret WHERE name = ?", s.name)][0]) as
        | { value_enc: string }
        | undefined;
      if (!r) {
        secretsNew.push(s.name);
        continue;
      }
      const [mine, theirs] = await Promise.all([openAt(secret, level, companyId, null, s.name, String(r.value_enc)), openAt(secret, level, companyId, null, s.name, s.sealed)]);
      if (mine === null || theirs === null || mine !== theirs) {
        return err(`The target company has a secret ${s.name}${s.app ? ` (app ${name})` : ""} with another value. Secrets are never overwritten by a move: give one of them another name (and the app's openpolsia.json), or delete it there (manageSecret delete) if it is unused.`);
      }
      secretsSame.push(s.name);
    }
    const isNew = (app: boolean) => sealed.filter((s) => !!s.app === app && secretsNew.includes(s.name)).length;
    if (secretCount(this.p.sql) + isNew(false) > MAX_SECRETS || secretCount(this.p.sql, appLevel(name)) + isNew(true) > MAX_SECRETS) {
      return err(`The target company would have more than ${MAX_SECRETS} secrets. Delete unused ones there first.`);
    }
    return { ok: true, secretsNew, secretsSame, free: tier !== "paid" };
  }

  /** The app's row here, turned off until the switch; a new incarnation
   *  (its objects here start empty). */
  /** An app left half-moved here by a move that was interrupted (the worker
   *  restarted): turned off, never served, cleared by the next move. */
  private stale(a: MoveAppRow): boolean {
    return a.disabled_by === "move" && Date.parse(a.created_at) < Date.now() - MOVE_LIMITS.staleMs;
  }

  async begin(app: MoveAppRow, incarnation: string): Promise<{ ok: true } | Err> {
    const left = this.p.app(app.name);
    if (left && this.stale(left)) {
      this.p.removeAppData(left);
      const prefix = left.folder + "/";
      this.p.sql.exec("DELETE FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix);
    }
    if (this.p.app(app.name)) return err(`The target company has an app named "${app.name}" now.`);
    const have = new Set<string>(this.p.sql.exec("SELECT * FROM app LIMIT 0").columnNames || []);
    const row: Record<string, unknown> = {
      ...app,
      created_at: incarnation,
      facet_key: this.p.freeFacetKey(app.name),
      disabled_at: new Date().toISOString(),
      disabled_reason: "Moving here from another company",
      disabled_by: "move",
      last_error: null,
      last_error_at: null,
      last_error_env: null,
      db_bytes_preview: 0,
      db_bytes_production: 0,
      auth_epoch_preview: 0,
      auth_epoch_production: 0
    };
    const cols = Object.keys(row).filter((c) => have.has(c));
    this.p.sql.exec(`INSERT INTO app (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => (row[c] ?? null) as any));
    return { ok: true };
  }

  /** One page of rows (rowsPage's JSON text). Documents get new ids
   *  (returned, for an abort). */
  rows(name: string, text: string, late = false): { ok: true; documents: string[] } | Err {
    const a = this.p.app(name);
    // late: the sign-ups saved in the old company during the copy, after the switch
    if (!a || (!late && a.disabled_by !== "move")) return err(`${name} isn't being moved here.`);
    let page: { rows: { table: RowTable; rows: Record<string, unknown>[] }[] };
    try {
      page = JSON.parse(text);
    } catch {
      return err("A page of the move couldn't be read.");
    }
    if (late && page.rows.some((g) => g.table !== "static_signup")) return err("Only sign-ups come late.");
    if (page.rows.some((g) => isAnalytics(g.table))) {
      try {
        ensureAnalytics(this.p.sql);
      } catch {}
    }
    // Made on a company's first sign-up
    if (page.rows.some((g) => g.table === "static_signup")) for (const q of STATIC_SIGNUP_SQL) this.p.sql.exec(q);
    const documents: string[] = [];
    const prefix = a.folder + "/";
    for (const g of page.rows || []) {
      if (!(ROW_TABLES as readonly string[]).includes(g.table)) return err(`Unknown table ${String(g.table).slice(0, 40)}.`);
      const have = new Set<string>(this.p.sql.exec(`SELECT * FROM ${g.table} LIMIT 0`).columnNames || []);
      for (const r of g.rows) {
        const row: Record<string, unknown> = { ...r };
        if (g.table === "app_version" || g.table === "static_signup" || isAnalytics(g.table)) row.app = name;
        if (g.table === "static_signup") delete row.id;
        if (g.table === "document") {
          if (typeof row.title !== "string" || !row.title.startsWith(prefix)) continue;
          row.id = crypto.randomUUID();
          documents.push(String(row.id));
        }
        const cols = Object.keys(row).filter((c) => have.has(c));
        this.p.sql.exec(
          `INSERT ${isAnalytics(g.table) || g.table === "static_signup" ? "OR IGNORE " : ""}INTO ${g.table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
          ...cols.map((c) => (row[c] ?? null) as any)
        );
      }
    }
    return { ok: true, documents };
  }

  /** The secrets, sealed for this company by the old one: new ones saved,
   *  the same values left (check made sure no other value is overwritten).
   *  The app's own get its created_at, the move's start: how a move that
   *  fails knows them from the founder's (removeAppData). */
  async secrets(sealed: MoveSecret[], app: string): Promise<{ ok: true; added: string[] } | Err> {
    const secret = this.p.authSecret();
    const companyId = await this.p.companyId();
    const added: string[] = [];
    const now = new Date().toISOString();
    for (const s of sealed) {
      if (s.app && !app) return err(`The secret ${s.name} is the app's own, but no app was named.`);
      if ((await openAt(secret, s.app ? appLevel(app) : "company", companyId, null, s.name, s.sealed)) === null) return err(`The secret ${s.name} couldn't be read here.`);
      if (s.app) {
        const a = this.p.app(app);
        if (!a || a.disabled_by !== "move") return err(`${app} isn't being moved here.`);
        if ([...this.p.sql.exec("SELECT 1 FROM app_secret WHERE app = ? AND name = ?", app, s.name)][0]) continue;
        this.p.sql.exec("INSERT INTO app_secret (app, name, value_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", app, s.name, s.sealed, a.created_at, now);
        continue;
      }
      const r = [...this.p.sql.exec("SELECT 1 FROM company_secret WHERE name = ?", s.name)][0];
      if (r) continue;
      this.p.sql.exec("INSERT INTO company_secret (name, value_enc, created_at, updated_at) VALUES (?, ?, ?, ?)", s.name, s.sealed, now, now);
      added.push(s.name);
    }
    return { ok: true, added };
  }

  /** One import phase on one of the new app's objects here. */
  async objectOp(name: string, o: { env: AppEnv; cls: string; name: string }, body: Record<string, unknown>): Promise<string | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    if (!v) return err(`${name} has no ${o.env} version here.`);
    return objectRequest(this.p, a, v, o, MOVE_IMPORT_OP, body);
  }

  /** One object's alarm here, as it was set there: after its data is in,
   *  each in a step of its own (every object's in the switch's one request
   *  hit Cloudflare's subrequest depth limit). The same time set again
   *  changes nothing: a retry is harmless. Until the switch the app is
   *  off, so an alarm that fires meanwhile comes back later (AppHost.alarm). */
  async alarm(name: string, o: { env: AppEnv; cls: string; name: string }, at: number): Promise<{ ok: true } | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    if (!v || !Number.isFinite(at)) return { ok: true };
    try {
      const companyId = await this.p.companyId();
      await this.p.host(a, o.env, companyId, o.cls, o.name).alarmOp(await this.p.specFor(a, o.env, v, o.cls, o.name), "set", at);
      return { ok: true };
    } catch (e) {
      return err(`The alarm of ${o.cls} "${o.name}" couldn't be set here (${String((e as Error)?.message || e).slice(0, 160)}).`);
    }
  }

  /** The copy is in: the objects start again from their data (their
   *  constructors run again), the app turns on (unless it came turned off:
   *  then it stays off, the founder's). Its crons and alarms (set before,
   *  alarm) wait until the old copy is put away (done, waits). alarms: only
   *  from a worker from before the alarm step (a deploy during a move). */
  async enable(name: string, off: boolean, alarms: { env: AppEnv; cls: string; name: string; at: number }[], source: { company: string; app: string; incarnation: string }): Promise<{ ok: true } | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[];
    await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).abortApp("The app moved here.").catch(() => {})));
    for (const al of alarms) {
      const set = await this.alarm(name, al, al.at);
      if ("error" in set) return set;
    }
    if (off) this.p.sql.exec("UPDATE app SET disabled_reason = NULL, disabled_by = 'founder' WHERE name = ?", name);
    else this.p.sql.exec("UPDATE app SET disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL WHERE name = ?", name);
    this.p.sql.exec(
      "INSERT OR REPLACE INTO app_move_in (app, incarnation, from_company, from_app, from_incarnation, at) VALUES (?, ?, ?, ?, ?, ?)",
      name,
      a.created_at,
      source.company,
      source.app,
      source.incarnation,
      Date.now()
    );
    this.p.afterEnable(name);
    return { ok: true };
  }

  /** The move stopped before the switch: everything it put here goes
   *  (the app, its versions, objects and their data, the documents and
   *  secrets it added). removed: its app was there; anything else with the
   *  name (another move's copy, an app deployed meanwhile) stays. */
  abort(name: string, o: { incarnation?: string; documents?: string[]; secrets?: string[] }): { ok: true; removed: boolean } {
    const a = this.p.app(name);
    const removed = !!a && !!o.incarnation && a.created_at === o.incarnation;
    if (removed) {
      this.p.removeAppData(a);
      this.p.sql.exec("DELETE FROM app_move_in WHERE app = ?", name);
      try {
        this.p.sql.exec("DELETE FROM an_day WHERE app = ?", name);
        this.p.sql.exec("DELETE FROM an_dim WHERE app = ?", name);
        this.p.sql.exec("DELETE FROM an_dims WHERE app = ?", name);
      } catch {}
    }
    for (const id of o.documents || []) this.p.sql.exec("DELETE FROM document WHERE id = ?", id);
    for (const s of o.secrets || []) this.p.sql.exec("DELETE FROM company_secret WHERE name = ?", s);
    return { ok: true, removed };
  }
}
