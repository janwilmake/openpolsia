// Each company DO's steps of a move (app-move.ts has the overview, and what
// the rest of the company needs of a move; move-steps.ts runs these): the
// old company's half (MoveOutSteps: the plan, the hold, its rows, secrets
// and objects page by page, the freeze, the switch) and the new company's
// (MoveInSteps: the checks, the app made there, its rows, secrets and
// objects, alarms, turned on, or taken away again). Here apart from
// app-move.ts so they load behind late(), not in every server's start.
import { APP_CPU_MAX_MS, MAIN_CLASS, MAIN_OBJECT, type AppEnv, type HostSpec, type SandboxCode } from "./app-serve";
import { hostOp, usageOfAnswer } from "./app-host";
import { STORE_RUNTIME, storeSandbox } from "./app-stores";
import { BASELINE_RUNTIME } from "./runtimes/index";
import { DB_BYTES_HEADER, USAGE_HEADER, EXC_HEADER, MOVE_COUNTS_OP, MOVE_EXPORT_OP, MOVE_IMPORT_OP, D1_CLASS, KV_CLASS, OP_HEADER, SCRIPT_OP, WRAPPER_MODULE } from "./runtime-api";
import { decodeHeaderText } from "./app-logs";
import { appLevel, forgetAppSecrets, openAt, resolveSecrets, sealAt, secretCount, MAX_SECRETS } from "../../platform/secrets";
import { TRASH_DAYS, addTrash, inTrash } from "../../platform/trash";
import { listDocFiles, trashFolder } from "../files/doc-files";
import { ensureAnalytics } from "../analytics/analytics";
import { STATIC_SIGNUP_SQL } from "./static-signups";
import { b64url } from "../../platform/encode";
import { companyDo } from "../../platform/company-region";
import { MOVE_LIMITS, err, type Err, type MoveAppRow, type MoveAs, type MoveIn, type MoveObject, type MoveOut, type MoveOutPlan, type MovePort, type MoveSecret, type MoveVersionRow } from "./app-move";
import { copyBeat, copyState } from "./app-move-copy";
import { errorKind } from "../../platform/log-text";

/** Whether an app that came in is the one in use: the numbers or an own
 *  domain go to it here, or the old copy is gone (its company too). Throws
 *  when the old company doesn't answer (app-move.ts MoveIn.waits). */
export async function cameForGood(env: MovePort["env"], companyId: string, name: string, m: { from_company: string; from_app: string | null; from_incarnation: string }): Promise<boolean> {
  const inUse = await env.DB.prepare(
    `SELECT 1 AS x FROM phone_number WHERE company_id = ?1 AND app = ?2 AND released_at IS NULL UNION ALL SELECT 1 FROM custom_domain WHERE company_id = ?1 AND app_name = ?2 UNION ALL SELECT 1 FROM domain_catchall WHERE company_id = ?1 AND app_name = ?2 AND state != 'removing' LIMIT 1`
  )
    .bind(companyId, name)
    .first();
  if (inUse || !(await env.DB.prepare(`SELECT 1 AS x FROM "company" WHERE id = ?`).bind(m.from_company).first())) return true;
  const r = await (companyDo(env, m.from_company) as unknown as { moveStep(c: string, s: string, a: Record<string, unknown>): Promise<any> }).moveStep(m.from_company, "outHas", { name: m.from_app || name, incarnation: m.from_incarnation });
  if (typeof r?.here !== "boolean") throw new Error(String(r?.error || "no answer"));
  return !r.here;
}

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

/** What a move says of a copy left over in the target, which it replaces */
const LEFT_OVER = (name: string) => `An incomplete copy of "${name}" in the target, left by a move that stopped (it never served), is replaced by this one.`;

/** The runtime of an object of the app's own class (a store's has every fix
 *  of a move's copy: STORE_RUNTIME, app-stores.ts), else null */
const ownRuntime = (cls: string, v: MoveVersionRow): string | null => (cls === KV_CLASS || cls === D1_CLASS ? null : String(v.runtime || BASELINE_RUNTIME));
/** ... one that loads 500 rows of it at once, whatever their size, and
 *  rounds whole numbers over 2^53: r44 (not r45) */
const olderCopy = (cls: string, v: MoveVersionRow): boolean => ownRuntime(cls, v) === "r44";
/** ... one whose counts read every value (before r46) */
const slowCounts = (cls: string, v: MoveVersionRow): boolean => Object.hasOwn(STORE_RUNTIME, ownRuntime(cls, v) ?? "");

/** Whether an older runtime's page (its JSON) has a number that may be a
 *  rounded one: in its rows, its rowids or sqlite_sequence. A real number
 *  that large looks the same there: it is refused too. */
function roundedIn(text: string): boolean {
  if (!/\d{16}/.test(text)) return false;
  const page = JSON.parse(text) as { rows?: { rows: unknown[][] }[]; schema?: { seq?: { seq: unknown }[] } };
  const big = (x: unknown) => typeof x === "number" && Math.abs(x) >= 2 ** 53 && Math.abs(x) <= 2 ** 63;
  return !!page.rows?.some((t) => t.rows.some((r) => r.some(big))) || !!page.schema?.seq?.some((s) => big(s.seq));
}

/** A page after which the copy is where it was: it would go on for ever,
 *  putting in the same rows */
export function stuckPage(before: unknown, after: unknown): string | null {
  return after && JSON.stringify(after) === JSON.stringify(before) ? "the copy doesn't get further: a page ended where it began." : null;
}

/** From this size on an object of an app's own class on an older runtime
 *  may stop its copy: half of its 128 MB of memory (text can take twice
 *  its size) */
const LARGE_OBJECT = 64 * 1024 * 1024;

/** The old company's half. */
export class MoveOutSteps {
  constructor(readonly o: MoveOut) {}
  get p(): MovePort {
    return this.o.p;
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
  async plan(name: string): Promise<MoveOutPlan | Err> {
    const a = this.p.app(name);
    if (!a) {
      const t = inTrash(this.p.sql, "app", name);
      return err(t ? `${name} is in the trash (id ${t.id}): restoreFromTrash it first.` : `No app named "${name}" here (listApps).`);
    }
    if (a.disabled_at && a.disabled_by !== "founder") return err(`${name} was turned off by OpenPolsia${a.disabled_reason ? ` (${a.disabled_reason})` : ""}: it can't move. Write to support.`);
    if (this.p.scriptBusy(name)) return err(`A script runs on ${name} right now: move it after the script is done.`);
    // (How many objects and how much data decide how it moves: mcp-move.ts)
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
      deployFirst: objects
        .filter((o) => {
          const v = o.bytes >= LARGE_OBJECT ? this.p.version(o.env === "preview" ? a.preview_version : a.production_version) : null;
          return !!v && olderCopy(o.cls, v);
        })
        .map((o) => ({ env: o.env, cls: o.cls, name: o.name, bytes: o.bytes })),
      repos,
      fingerprint: await this.fingerprint(a)
    };
  }

  /** Versions, live and preview, objects, the folder's documents and its
   *  images, fonts, PDFs and audio (company files: doc-files.ts) as they
   *  are now: a deploy, a rollback, a new object, a document edited or a
   *  file uploaded during the copy changes it. */
  async fingerprint(a: MoveAppRow): Promise<string> {
    const prefix = a.folder + "/";
    const parts = [
      [a.created_at, a.preview_version, a.production_version, a.disabled_at],
      [...this.p.sql.exec("SELECT id FROM app_version WHERE app = ? ORDER BY id", a.name)].map((r: any) => r.id),
      [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ? ORDER BY env, cls, name", a.name, a.created_at)].map((r: any) => `${r.env}/${r.cls}/${r.name}`),
      [...this.p.sql.exec("SELECT id, created_at, length(content) AS n, substr(content, 1, 64) AS head, substr(content, -64) AS tail FROM document WHERE substr(title, 1, ?) = ? ORDER BY id", prefix.length, prefix)].map(
        (r: any) => `${r.id}/${r.created_at}/${r.n}/${hashText(String(r.head) + String(r.tail))}`
      ),
      (await listDocFiles(this.p.env?.FILES, await this.p.companyId(), a.folder)).files.map((f) => `${f.path}/${f.size}/${f.etag}`)
    ];
    return hashText(JSON.stringify(parts));
  }

  /** The copy starts: no deploys, rollbacks, scripts or new objects until
   *  the switch (or the abort's unfreeze). Refused when it changed since
   *  the plan. */
  async hold(name: string, incarnation: string, fingerprint: string): Promise<{ ok: true } | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    if (this.o.copying(name)) return err(`${name} is being moved already. If that stopped half-way, try again after ${new Date(this.o.moving.get(name)!).toISOString().slice(11, 16)} UTC.`);
    if (this.o.jobHolds(name)) return err(`${name} is being moved in the background.`);
    if ((await this.fingerprint(a)) !== fingerprint) return err(`${name} changed since the plan (a deploy, a document or a new object): try again.`);
    if (this.p.scriptBusy(name)) return err(`A script runs on ${name} right now: move it after the script is done.`);
    this.o.keep(name, MOVE_LIMITS.holdMs);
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
    if (!this.o.copying(name)) return err(`${name} isn't held for a move (it took too long): try again.`);
    this.o.keep(name, MOVE_LIMITS.freezeMs);
    const companyId = await this.p.companyId();
    const rows = [...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[];
    let waitedMs = 0;
    const results = await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).freeze(a.created_at, MOVE_LIMITS.freezeMs).catch((e) => ({ error: String((e as Error)?.message || e) }))));
    const bad = results.find((r) => "error" in r) as Err | undefined;
    for (const r of results) if ("waitedMs" in r) waitedMs = Math.max(waitedMs, r.waitedMs);
    if (bad) {
      await this.o.unfreeze(name);
      return err(`Couldn't freeze ${name}'s data for the copy: ${bad.error.slice(0, 200)} Nothing moved; try again in a minute.`);
    }
    // What was copied so far is still what it is (and no object came meanwhile)
    if ((await this.fingerprint(a)) !== fingerprint) {
      await this.o.unfreeze(name);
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

  /** One operation on one of the app's objects here (counts or a page of
   *  the export), as the object's JSON answer. */
  async objectOp(name: string, incarnation: string, o: { env: AppEnv; cls: string; name: string }, op: "counts" | "export", cursor: unknown): Promise<string | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile: try again.`);
    if (!this.o.isMoving(name)) return err(`${name} isn't frozen for a move (it took too long): try again.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    if (!v) return err(`${name} has no ${o.env} version.`);
    let out = await objectRequest(this.p, a, v, o, op === "counts" ? MOVE_COUNTS_OP : MOVE_EXPORT_OP, op === "counts" ? {} : { cursor, maxBytes: MOVE_LIMITS.pageBytes });
    // A page that stopped the object (its CPU or memory: the app's own
    // limits, the app's live work beside it) is asked again smaller: the
    // same rows, fewer at once (the cursor says where it goes on)
    for (let bytes = MOVE_LIMITS.pageBytes / 8; op === "export" && cursor && isErr(out) && STOPPED.test(out.error) && bytes >= MOVE_LIMITS.minPageBytes; bytes /= 8) {
      out = await objectRequest(this.p, a, v, o, MOVE_EXPORT_OP, { cursor, maxBytes: Math.round(bytes) });
    }
    // Its own class on an older runtime: what that can't copy, and what to
    // do first (the app is held, no deploy, until the move is cancelled)
    const first = `Cancel this move, deploy ${name} again${o.env === "production" ? " and put it live" : ""}, then move it: ${o.cls} "${o.name}" (${o.env}) has`;
    if (op === "counts" && isErr(out) && /CPU limit/i.test(out.error) && slowCounts(o.cls, v)) {
      out = err(`${first} much data, and the app's older runtime reads all of it to check the copy (it stopped at the CPU limit).`);
    } else if (olderCopy(o.cls, v)) {
      if (isErr(out)) {
        if (/memory limit/i.test(out.error)) out = err(`${first} large rows, and the app's older runtime copies too many at once (it stopped at the memory limit).`);
      } else if (op === "export" && roundedIn(out)) {
        return err(`${first} whole numbers over 2^53 (9007199254740992), and the app's older runtime would round them in the copy.`);
      }
    }
    if (op !== "counts" || typeof out !== "string") return out;
    // Its alarm (kept by its AppHost, not in its storage): set again there
    try {
      const companyId = await this.p.companyId();
      const alarm = await this.p.host(a, o.env, companyId, o.cls, o.name).alarmOp(await this.p.specFor(a, o.env, v, o.cls, o.name), "get", null, true);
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
    renamed?: { name: string; folder: string },
    /** A background move: its objects are read-only for long enough already */
    frozenAlready = false
  ): Promise<Finished | Err> {
    const ok = await this.finishable(name, incarnation, fingerprint);
    if (isErr(ok)) return ok;
    const taken = this.take(ok, to, signupsAfter, renamed);
    if (!frozenAlready) await this.refreeze(ok.a);
    return this.finished(taken, to);
  }

  /** The switch of several apps at once (a group of background moves):
   *  every check first, then all of them go with nothing waited for in
   *  between: all or none. rest: those left of one that was cut off (the
   *  others are in the trash): they go without the checks. */
  async finishAll(list: { name: string; incarnation: string; to: { slug: string; name: string }; signupsAfter: number; fingerprint: string }[], rest = false): Promise<{ done: Finished[] } | Err> {
    const all = await Promise.all(list.map((x) => this.finishable(x.name, x.incarnation, rest ? null : x.fingerprint)));
    const bad = all.find(isErr);
    if (bad) return bad;
    const ready = all as { a: MoveAppRow; plan: MoveOutPlan | Err }[];
    // (Once more, now that all were read: none changed or was let go while another was checked)
    for (const [i, x] of list.entries()) {
      if (this.p.app(x.name)?.created_at !== x.incarnation) return err(`${x.name} changed meanwhile.`);
      if (!rest && !this.o.copying(x.name)) return err(`${x.name}: the copy took longer than the freeze.`);
      ready[i].a = this.p.app(x.name)!;
    }
    const taken = ready.map((r, i) => this.take(r, list[i].to, list[i].signupsAfter));
    return { done: await Promise.all(taken.map((t, i) => this.finished(t, list[i].to))) };
  }

  /** Asked right before the switch: whether finish would take it (null: yes) */
  async refusal(name: string, incarnation: string, fingerprint: string): Promise<Err | { ok: true }> {
    const r = await this.finishable(name, incarnation, fingerprint);
    return isErr(r) ? r : { ok: true };
  }

  /** Whether the app may go now: it is the one that was copied, still held
   *  and unchanged (fingerprint null: not asked) */
  private async finishable(name: string, incarnation: string, fingerprint: string | null): Promise<{ a: MoveAppRow; plan: MoveOutPlan | Err } | Err> {
    const a = this.p.app(name);
    if (!a || a.created_at !== incarnation) return err(`${name} changed meanwhile.`);
    // The freeze ended (too long): writes since then aren't in the copy
    if (fingerprint !== null && !this.o.copying(name)) return err(`the copy took longer than the freeze (${MOVE_LIMITS.freezeMs / 60_000} minutes).`);
    if (fingerprint !== null && (await this.fingerprint(a)) !== fingerprint) return err(`${name} changed during the copy (a document or a file was changed).`);
    return { a, plan: await this.plan(name) };
  }

  /** The app out, into the trash (nothing waited for in here) */
  private take({ a, plan }: { a: MoveAppRow; plan: MoveOutPlan | Err }, to: { slug: string; name: string }, signupsAfter: number, renamed?: { name: string; folder: string }): { a: MoveAppRow; plan: MoveOutPlan | Err; trashId: string; late: Record<string, unknown>[] } {
    const name = a.name;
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
    this.o.release(name);
    return { a, plan, trashId: item.id, late };
  }

  /** ... and its folder's documents after it */
  private async finished({ a, plan, trashId, late }: ReturnType<MoveOutSteps["take"]>, to: { slug: string; name: string }): Promise<Finished> {
    let documentsTrashId: string | undefined;
    if (!("error" in plan) && !plan.folderShared) {
      // (with its images, fonts, PDFs and audio: company files, doc-files.ts)
      const d = await trashFolder({ sql: this.p.sql, env: this.p.env, companyId: await this.p.companyId() }, a.folder, { by: "move", name: `${a.folder}/ (moved to ${to.name})` }).catch(() => null);
      if (d && !("error" in d)) documentsTrashId = d.id;
    }
    return { trashId, ...(documentsTrashId ? { documentsTrashId } : {}), lateRows: JSON.stringify({ rows: late.length ? [{ table: "static_signup", rows: late }] : [] }) };
  }
}

type Finished = { trashId: string; documentsTrashId?: string; lateRows: string };

/** An object stopped by Cloudflare (its CPU or memory limit, app-serve.ts
 *  plainStop), not an error of the operation itself */
const STOPPED = /Stopped by the (CPU|memory) limit|exceeded (its )?(CPU time|memory) limit|isolate exceeded/i;

const isErr = (v: unknown): v is Err => !!v && typeof v === "object" && typeof (v as Err).error === "string";

/** A version's sandbox code for a while (the steps of one object come in a
 *  row, and a background move asks for many objects of one version), by
 *  its sandbox id: what changes the code (a secret, the plan) changes the
 *  id, so a sandbox is never made from code that isn't its own */
const CODE_KEEP_MS = 60_000;
const codeKept = new WeakMap<MovePort, Map<string, { at: number; code: Promise<SandboxCode> }>>();
function codeOf(p: MovePort, a: MoveAppRow, env: AppEnv, v: MoveVersionRow, loaderId: string): Promise<SandboxCode> {
  let m = codeKept.get(p);
  if (!m) codeKept.set(p, (m = new Map()));
  const key = `${loaderId}|${a.name}|${a.created_at}|${env}|${v.id}`;
  const hit = m.get(key);
  if (hit && Date.now() - hit.at < CODE_KEEP_MS) return hit.code;
  for (const [k, x] of m) if (Date.now() - x.at >= CODE_KEEP_MS) m.delete(k);
  const code = p.codeFor(a, env, v);
  m.set(key, { at: Date.now(), code });
  code.catch(() => m!.delete(key));
  return code;
}

/** The sandbox an import into the new company runs in: the version's own
 *  wrapper (its runtime: the move's operations as that runtime has them),
 *  but none of the app's code. Its classes are empty Durable Objects, so
 *  no constructor of the app runs there while its data comes in (a
 *  constructor's CREATE INDEX IF NOT EXISTS, run by a restart between two
 *  pages, made the index the import makes at its end, and its migrations
 *  ran on half the rows). Its own sandbox id (a running facet of the app's
 *  code is restarted into it, and back at the app's first request after
 *  the switch), with the most CPU an app may have: the index of a large
 *  table is made in one request. null: a wrapper this doesn't know. */
export function importSandbox(code: SandboxCode, spec: HostSpec): { code: SandboxCode; spec: HostSpec } | null {
  const wrapper = (code.modules as Record<string, any>)?.[WRAPPER_MODULE]?.js;
  if (typeof wrapper !== "string") return null;
  const entry = /import \* as user from "\.\/([^"]+)";/.exec(wrapper)?.[1];
  if (!entry || !(entry in code.modules)) return null;
  const classes = [...new Set([...wrapper.matchAll(/__wrapObject\(user\.([A-Za-z_$][A-Za-z0-9_$]*),/g)].map((m) => m[1]))];
  const stub =
    `import { DurableObject } from "cloudflare:workers";\n` +
    classes.map((c) => `export class ${c} extends DurableObject {}\n`).join("") +
    `export default { fetch() { return new Response("This app is moving here.", { status: 503 }); } };\n`;
  const { cut: _cut, cpuWaits: _waits, ...rest } = spec;
  return {
    code: { ...code, modules: { ...code.modules, [entry]: { js: stub } } as SandboxCode["modules"] },
    spec: { ...rest, loaderId: `${spec.loaderId}~import`, cpuMs: APP_CPU_MAX_MS }
  };
}

/** One internal operation on an object's AppHost (with the version's code,
 *  so a turned-off app's objects answer too), as the JSON text. import:
 *  in the import's own sandbox (importSandbox), not the app's code. A
 *  store's (a KV namespace, a D1 database) other operations run where its
 *  requests do (app-stores.ts), so the two don't restart it in turns. Quiet
 *  (app-host.ts HostOpOptions): the AppHost calls this company DO back for
 *  nothing, here is where the object is registered (an import's: a new
 *  object), its usage counted and its size noted. An
 *  answer that isn't the operation's (the object stopped, or threw before
 *  it answered: "This app ran into an error.") says what the AppHost found
 *  (EXC_HEADER), and on which side. */
export async function objectRequest(
  p: MovePort,
  a: MoveAppRow,
  v: MoveVersionRow,
  o: { env: AppEnv; cls: string; name: string },
  op: string,
  body: unknown,
  opts: { import?: boolean } = {}
): Promise<string | Err> {
  const companyId = await p.companyId();
  let spec = await p.specFor(a, o.env, v, o.cls, o.name);
  let code = !opts.import && storeSandbox(spec) ? undefined : await codeOf(p, a, o.env, v, spec.loaderId);
  if (opts.import && code) {
    // A store's import runs the runtime its export does (STORE_RUNTIME)
    const store = storeSandbox(spec);
    const own = importSandbox(store?.code ?? code, spec);
    if (own) ({ code, spec } = own);
    // (another code than its app's classes', and than another release's: another sandbox)
    if (own && store) spec = { ...spec, loaderId: `${spec.loaderId}-store-${store.shape}` };
  }
  const req = new Request("https://openpolsia.internal/__openpolsia/move", {
    method: "POST",
    headers: { [OP_HEADER]: op, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (opts.import) {
    const reg = await p.apps.registerObject(a.name, o.env, o.cls, o.name, spec.incarnation);
    if (isErr(reg)) return err(`${o.cls} "${o.name}" (${o.env}): ${reg.error}`);
  }
  const began = Date.now();
  let res: Response | null = null;
  try {
    res = await hostOp(p.host(a, o.env, companyId, o.cls, o.name), spec, req, { code, quiet: true, registered: !!opts.import });
  } finally {
    // (also one that threw: its request)
    quietAfter(p, a, o, res, Date.now() - began);
  }
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {}
  if (!parsed || parsed.ok !== true) {
    let why = parsed?.error ? String(parsed.error) : `HTTP ${res.status} ${text.slice(0, 200)}`;
    const exc = res.headers.get(EXC_HEADER);
    if (!parsed?.error && exc) {
      // The exception itself: its first lines (where it was), not the page
      const real = decodeHeaderText(exc).split("\n").slice(0, 3).join(" | ");
      why = `${opts.import ? "in the new company" : "in the old company"}, ${op === MOVE_IMPORT_OP ? `the import's ${String((body as { phase?: unknown })?.phase ?? "")}` : op}: ${real}`;
      // (its kind only: the exception's text is the app's, in the answer)
      console.error("move: an object stopped", o.cls, o.name, o.env, errorKind(real));
    }
    return err(`${o.cls} "${o.name}" (${o.env}): ${why.replace(/^NO_MOVE: /, "").slice(0, 600)}`);
  }
  return text;
}

/** The usage of the move's operations here, per app environment, until
 *  the step ends (moveUsageReport) */
const opUsage = new WeakMap<MovePort, Map<string, Record<string, number>>>();

/** A quiet operation (AppHost.op quiet) metered here as its AppHost would
 *  (the request, its time, what its answer says the facet read and wrote),
 *  added up until the step ends; the object's size noted when it changed
 *  (the move reads thousands of objects as they are). Never in the way of
 *  the move: an error is only logged. */
function quietAfter(p: MovePort, a: MoveAppRow, o: { env: AppEnv; cls: string; name: string }, res: Response | null, ms: number): void {
  try {
    const all = opUsage.get(p) ?? new Map<string, Record<string, number>>();
    opUsage.set(p, all);
    const key = JSON.stringify([a.name, o.env]);
    const m = all.get(key) ?? {};
    for (const [k, v] of Object.entries({ do_requests: 1, ...(res ? { do_ms: ms } : {}), ...usageOfAnswer(res?.headers.get(USAGE_HEADER)) })) if (v > 0) m[k] = (m[k] || 0) + v;
    all.set(key, m);
    const bytes = Number(res?.headers.get(DB_BYTES_HEADER));
    if (!res?.headers.has(DB_BYTES_HEADER) || !(bytes >= 0)) return;
    const had = [...p.sql.exec("SELECT bytes FROM app_object WHERE app = ? AND env = ? AND cls = ? AND name = ?", a.name, o.env, o.cls, o.name)][0] as { bytes: number } | undefined;
    if (!had || Number(had.bytes) !== Math.round(bytes)) p.apps.noteObjectSize(a.name, o.env, o.cls, o.name, bytes);
  } catch (e) {
    console.error("move: usage or size not noted", String(e).slice(0, 200));
  }
}

/** The step's operations' usage, one report (as an AppHost's: held, then
 *  written); move-steps.ts runMoveStep after each step */
export async function moveUsageReport(p: MovePort): Promise<void> {
  const all = opUsage.get(p);
  if (!all?.size) return;
  opUsage.delete(p);
  const usage = [...all].map(([k, m]) => {
    const [app, env] = JSON.parse(k) as [string, AppEnv];
    return { app, env, m };
  });
  await p.apps.edgeReport({ requests: 0, logs: [], errors: [], hits: [], usage }).catch((e) => console.error("move: usage not reported", String(e).slice(0, 200)));
}

/** An identifier in SQL */
const quoteId = (n: string) => `"${String(n).replace(/"/g, '""')}"`;

/** The new company's half. */
export class MoveInSteps {
  constructor(readonly o: MoveIn) {}
  get p(): MovePort {
    return this.o.p;
  }

  /** Whether the app can come here: a free name (no app, nothing in the
   *  trash under it, no documents in its folder, no stored files), the plan and the limits,
   *  and no secret of the same name with another value. plan: with its name
   *  and folder here; renamed: it is in this company already, under another
   *  name (its place counts once); taken: another name would do. */
  async check(plan: MoveOutPlan, sealed: MoveSecret[], renamed = false): Promise<{ ok: true; secretsNew: string[]; secretsSame: string[]; free: boolean; replaces?: string } | (Err & { taken?: true })> {
    const name = plan.name;
    const there = this.p.app(name);
    // A copy of another move coming in: alive, or left over (replaced)
    const copy = there ? await copyState(this.o.p, name) : null;
    // (left over: begin clears it)
    const leftOver = !!copy && !copy.alive;
    if (there && !leftOver) {
      if (copy) {
        const until = copy.until ? new Date(copy.until).toISOString().slice(11, 16) : "";
        return err(
          copy.job
            ? `"${name}" is being moved into the target company already, in the background (job ${copy.job}${copy.fromApp ? ` of ${copy.fromApp}` : ""}): moveToCompany with that app and its company says how far it is, and cancel: true stops it.`
            : `"${name}" is being moved into the target company already. If that move stopped, its copy there is replaced from ${until} UTC (${MOVE_LIMITS.copyBeatMs / 60_000} minutes after its last step): try again then.`
        );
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
    // ... nor its images, fonts, PDFs and audio (company files at their paths: doc-files.ts)
    const bins = there ? 0 : (await listDocFiles(this.p.env?.FILES, await this.p.companyId(), plan.folder, 1)).files.length;
    if (bins) return { ...err(`The target company already has images, fonts, PDFs or audio files in ${plan.folder}/. Moves never mix folders: move or delete those there first.`), taken: true };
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
    return { ok: true, secretsNew, secretsSame, free: tier !== "paid", ...(leftOver ? { replaces: LEFT_OVER(name) } : {}) };
  }

  /** The app's row here, turned off until the switch; a new incarnation
   *  (its objects here start empty). A copy left over by a move that
   *  stopped (copyState: its move silent, no background move holding it)
   *  is replaced: turned off, it never served. from: whose move this is
   *  (the copy's record, app_move_copy). */
  async begin(app: MoveAppRow, incarnation: string, from: { company?: string; app?: string; job?: string } = {}): Promise<{ ok: true; replaced?: string } | Err> {
    const left = this.p.app(app.name);
    let replaced: string | undefined;
    if (left && left.disabled_by === "move") {
      const state = await copyState(this.o.p, app.name);
      // Replaceable: left over, or an earlier copy of this same background
      // move (a try cut off before it recorded that copy: its own, never alive)
      const mine = !!from.job && state?.job === from.job;
      if (state && (!state.alive || mine)) {
        // Asked across an await: only the copy it asked about goes (another
        // move's begin may have put its own there meanwhile: then refused below)
        const now = this.p.app(app.name);
        if (now?.created_at === left.created_at && now.disabled_by === "move") {
          this.p.removeAppData(now);
          const prefix = now.folder + "/";
          this.p.sql.exec("DELETE FROM document WHERE substr(title, 1, ?) = ?", prefix.length, prefix);
          this.p.sql.exec("DELETE FROM app_move_copy WHERE app = ?", app.name);
          replaced = LEFT_OVER(app.name);
        }
      }
    }
    // (From here to the insert nothing waits: no other begin comes between)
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
      auth_epoch_production: 0,
      // Its keys here are its own (another company's anyway; a new salt too)
      auth_salt: b64url(crypto.getRandomValues(new Uint8Array(12)))
    };
    const cols = Object.keys(row).filter((c) => have.has(c));
    this.p.sql.exec(`INSERT INTO app (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => (row[c] ?? null) as any));
    if (from.company) copyBeat(this.o.p, app.name, { incarnation, from: from.company, fromApp: from.app, job: from.job });
    return { ok: true, ...(replaced ? { replaced } : {}) };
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

  /** One import phase on one of the new app's objects here, in the
   *  import's own sandbox (importSandbox: none of the app's code runs).
   *  The schema's phases may come twice (a step cut off and sent again, a
   *  restart of the object between them): what they make is taken away
   *  first if it is there (the tables right after begin, still empty; the
   *  indexes, views and triggers of finish), so a second one makes the same
   *  again instead of failing on "already exists". Here, in front of every
   *  runtime's import (the runtimes' own code never changes). */
  async objectOp(name: string, o: { env: AppEnv; cls: string; name: string }, body: Record<string, unknown>): Promise<string | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    if (!v) return err(`${name} has no ${o.env} version here.`);
    const drops: string[] = [];
    if (body.phase === "tables" && Array.isArray(body.tables)) {
      for (const t of body.tables as { name?: unknown }[]) if (typeof t?.name === "string") drops.push(`DROP TABLE IF EXISTS ${quoteId(t.name)}`);
    }
    if (body.phase === "finish" && Array.isArray(body.others)) {
      for (const x of body.others as { type?: unknown; name?: unknown }[]) {
        const kind = x?.type === "index" ? "INDEX" : x?.type === "view" ? "VIEW" : x?.type === "trigger" ? "TRIGGER" : null;
        if (kind && typeof x.name === "string") drops.push(`DROP ${kind} IF EXISTS ${quoteId(x.name)}`);
      }
    }
    if (drops.length) {
      const r = await objectRequest(this.p, a, v, o, SCRIPT_OP, { kind: "sql", statements: drops }, { import: true });
      if (isErr(r)) return r;
    }
    return objectRequest(this.p, a, v, o, MOVE_IMPORT_OP, body, { import: true });
  }

  /** One object's alarm here, as it was set there: after its data is in,
   *  each in a step of its own (every object's in the switch's one request
   *  hit Cloudflare's subrequest depth limit). The same time set again
   *  changes nothing: a retry is harmless. Until the switch the app is
   *  off, so an alarm that fires meanwhile comes back later (AppHost.alarm).
   *  null: none any more (one an earlier try set). */
  async alarm(name: string, o: { env: AppEnv; cls: string; name: string }, at: number | null): Promise<{ ok: true } | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const v = this.p.version(o.env === "preview" ? a.preview_version : a.production_version);
    try {
      if (v && at === null) await this.p.host(a, o.env, await this.p.companyId(), o.cls, o.name).alarmOp(await this.p.specFor(a, o.env, v, o.cls, o.name), "delete", null, true);
      else if (v && Number.isFinite(at)) await this.p.host(a, o.env, await this.p.companyId(), o.cls, o.name).alarmOp(await this.p.specFor(a, o.env, v, o.cls, o.name), "set", at, true);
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
  async enable(
    name: string,
    off: boolean,
    alarms: { env: AppEnv; cls: string; name: string; at: number }[],
    source: { company: string; app: string; incarnation: string },
    /** A background move restarted its objects already, a batch at a time */
    restarted = false
  ): Promise<{ ok: true } | Err> {
    const a = this.p.app(name);
    if (!a || a.disabled_by !== "move") return err(`${name} isn't being moved here.`);
    const companyId = await this.p.companyId();
    const rows = restarted ? [] : ([...this.p.sql.exec("SELECT env, cls, name FROM app_object WHERE app = ? AND incarnation = ?", name, a.created_at)] as any[]);
    await Promise.all(rows.map((r) => this.p.host(a, r.env, companyId, String(r.cls), String(r.name)).abortApp("The app moved here.").catch(() => {})));
    for (const al of alarms) {
      const set = await this.alarm(name, al, al.at);
      if ("error" in set) return set;
    }
    if (off) this.p.sql.exec("UPDATE app SET disabled_reason = NULL, disabled_by = 'founder' WHERE name = ?", name);
    else this.p.sql.exec("UPDATE app SET disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL WHERE name = ?", name);
    // (A switch undone turns it off again, the record kept: undoSwitch)
    this.p.sql.exec(
      "INSERT OR REPLACE INTO app_move_in (app, incarnation, from_company, from_app, from_incarnation, at) VALUES (?, ?, ?, ?, ?, ?)",
      name,
      a.created_at,
      source.company,
      source.app,
      source.incarnation,
      Date.now()
    );
    // Versions not judged yet: by the history of where they were made (app-trust.ts)
    for (const v of [...this.p.sql.exec("SELECT id, created_at, made FROM app_version WHERE app = ? AND by_role IS NULL", name)] as any[])
      this.p.sql.exec("UPDATE app_version SET made = ? WHERE id = ?", JSON.stringify({ at: v.created_at, in: source.company, app: source.app, ...JSON.parse(v.made || "{}") }), v.id);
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
      this.p.sql.exec("DELETE FROM app_move_copy WHERE app = ?", name);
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
